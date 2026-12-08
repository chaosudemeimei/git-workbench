import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { link, lstat, mkdir, mkdtemp, open, realpath, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { assertOid, assertRelativePath, Repo } from '../git';
import { boundedStatus, canRevert, isUntracked, sameChange } from './changesTree';
import { fields, inspect, leaf, parts, printable, validatePath, withIndex } from './repository';
import type { Change } from './repository';

const ignoreFile = '.gitignore';
const local = { GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' };
const noFollow = (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const staleFile = () => new Error('The file, index or ignore rules changed. Select the file again.');
const stamp = (s?: Stats) => s && JSON.stringify([s.dev, s.ino, s.mode, s.nlink, s.size, s.ctimeMs, s.mtimeMs]);
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
// Renaming a file into recovery can update ctime. Its identity, mode, mtime and exact bytes must still match.
const claimedVersion = (s: Stats, hash: string) => JSON.stringify([s.dev, s.ino, s.mode, s.nlink, s.size, s.mtimeMs, hash]);
type Kind = 'revert' | 'ignore';

/** One literal path in the root .gitignore, never a glob or a second rule supplied by a filename. */
export function ignorePattern(file: string): string {
  assertRelativePath(file);
  if ([...file].some(c => c.charCodeAt(0) < 32) || /[\u007f-\u009f\u2028-\u202e\u2066-\u2069]/u.test(file)) throw new Error('This filename cannot safely be represented as one visible ignore rule.');
  if (file.toLowerCase() === ignoreFile) throw new Error('Cannot add the root .gitignore to itself.');
  return '/' + Array.from(file, c => '\\*?[]#! '.includes(c) ? '\\' + c : c).join('');
}

async function readRegular(repo: Repo, file: string, before: Stats, limit: number): Promise<Buffer> {
  if (!before.isFile() || before.nlink !== 1) throw new Error(`Expected a regular, non-hardlinked file: ${printable(file)}`);
  if (!Number.isSafeInteger(before.size) || before.size > limit) throw new Error(`File too large for this action: ${printable(file)}`);
  const handle = await open(repo.workPath(file), constants.O_RDONLY | noFollow);
  try {
    if (stamp(before) !== stamp(await handle.stat())) throw staleFile();
    const data = Buffer.alloc(before.size); let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
      if (!bytesRead) throw staleFile(); offset += bytesRead;
    }
    if (stamp(before) !== stamp(await handle.stat()) || stamp(before) !== stamp(await leaf(repo, file))) throw staleFile();
    return data;
  } finally { await handle.close(); }
}

/** Match the literal index pathname, mode, flags and stage, not just a porcelain XY code. */
async function indexEntry(repo: Repo, file: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const rows = fields(await repo.runBytes(['ls-files', '-v', '--stage', '-z', '--', file], { env, maxBytes: 65536 }));
  if (!rows.length) return undefined;
  const tab = rows[0].indexOf('\t'), [tag, mode, oid, stage] = rows[0].slice(0, tab).split(' ');
  if (rows.length !== 1 || tab < 0 || rows[0].slice(tab + 1) !== file || tag !== 'H' || stage !== '0' || !['100644', '100755'].includes(mode)) {
    throw new Error(`Not an ordinary stage-zero regular file: ${printable(file)}`);
  }
  return `${mode} ${assertOid(oid)}`;
}
function appendRule(bytes: Buffer, rule: string): string {
  if (!isUtf8(bytes) || bytes.includes(0) || /\r(?!\n)/.test(bytes.toString('utf8'))) throw new Error('The root .gitignore must be ordinary UTF-8 text with LF or CRLF line endings.');
  const last = bytes.lastIndexOf(10), eol = last > 0 && bytes[last - 1] === 13 ? '\r\n' : '\n';
  const separator = !bytes.length || bytes.at(-1) === 10 || bytes.equals(Buffer.from([0xef, 0xbb, 0xbf])) ? '' : eol;
  return separator + rule + eol;
}
export interface FileActionPlan {
  readonly kind: Kind; readonly repo: Repo; readonly change: Change; readonly fingerprint: string; readonly original?: string;
  readonly pattern?: string; readonly append?: string; readonly ignoreStamp?: string;
}

/** Capture before asking for consent, then capture again inside the write gate. Same-status edits still go stale. */
export async function prepareFileAction(repo: Repo, change: Change, kind: Kind, indexEnv?: NodeJS.ProcessEnv): Promise<FileActionPlan> {
  const file = change.path, env = { ...local, ...indexEnv };
  validatePath(file);
  if (kind === 'revert' && !canRevert(change)) throw new Error('Revert requires an unstaged modification or deletion of one tracked regular file. Staged-only, untracked, renamed and conflicted paths are not reverted.');
  if (kind === 'ignore' && (!isUntracked(change) || change.from !== undefined)) throw new Error('Only a single untracked file can be added to .gitignore.');
  const root = await lstat(repo.root);
  if (!root.isDirectory() || root.isSymbolicLink() || path.relative(repo.root, await realpath(repo.root)) ||
      path.relative(repo.root, (await repo.run(['rev-parse', '--show-toplevel'], { env })).replace(/\r?\n$/, ''))) throw new Error('Select a regular, open worktree root.');
  const live = await boundedStatus(repo, env), matches = live.filter(c => parts(c).includes(file));
  if (matches.length !== 1 || !sameChange(change, matches[0])) throw staleFile(); // Also catches staged deletion + untracked recreation.
  const entry = await indexEntry(repo, file, env), disk = await leaf(repo, file);
  if (disk && disk.nlink !== 1) throw new Error(`Hardlinked files are not supported: ${printable(file)}`);
  const identity = [root.dev, root.ino, entry, stamp(disk)];
  if (kind === 'revert') {
    if (!entry || (change.xy[1] === 'D' ? !!disk : !disk)) throw staleFile();
    const original = disk && claimedVersion(disk, digest(await readRegular(repo, file, disk, 16 << 20)));
    return { kind, repo, change: { ...change }, original, fingerprint: JSON.stringify([...identity, original]) };
  }
  if (entry || !disk) throw staleFile();
  const pattern = ignorePattern(file), rules = await leaf(repo, ignoreFile), rulesEntry = await indexEntry(repo, ignoreFile, env);
  if ((!rules && rulesEntry) || live.some(c => parts(c).includes(ignoreFile) && !['??', ' M', 'M ', 'MM', 'A ', 'AM'].includes(c.xy))) {
    throw new Error('The root .gitignore has an unsupported change; resolve it in Git first.');
  }
  const bytes = rules ? await readRegular(repo, ignoreFile, rules, 1 << 20) : Buffer.alloc(0);
  return { kind, repo, change: { ...change }, pattern, append: appendRule(bytes, pattern), ignoreStamp: stamp(rules),
    fingerprint: JSON.stringify([...identity, rulesEntry, stamp(rules), digest(bytes)]) };
}

/** The caller owns host.runWrite. A returned path is the displaced regular file, preserved outside the working tree. */
export async function applyFileAction(plan: FileActionPlan, guard: () => void): Promise<string | undefined> {
  const { repo, change, kind } = plan;
  const check = async (env?: NodeJS.ProcessEnv) => {
    guard(); const now = await prepareFileAction(repo, change, kind, env);
    if (now.fingerprint !== plan.fingerprint) throw staleFile(); guard(); return now;
  };
  guard();
  if (kind === 'revert') {
    return withIndex(repo, async ({ env, scratch }) => {
      // Git handles index mode, EOL and checkout filters in private storage, never by force-checking out over a live file.
      await inspect(repo, [change.path], env);
      const dir = path.join(scratch, 'checkout'), staged = path.join(dir, change.path), target = repo.workPath(change.path);
      await mkdir(dir, { mode: 0o700 });
      await repo.run(['checkout-index', `--prefix=${dir.split(path.sep).join('/')}/`, '--', change.path], { env: { ...local, ...env } });
      if (!(await lstat(staged)).isFile()) throw new Error('The staged checkout is not a regular file.');
      // Test no-replace publication support before moving anything. No fallback to a force-overwrite.
      await link(staged, path.join(scratch, 'link-check'));
      const now = await check(env);
      if (!now.original) {
        await mkdir(path.dirname(target), { recursive: true });
        if (await leaf(repo, change.path)) throw staleFile(); guard(); await link(staged, target); return;
      }
      // Claim the old inode first, then compare it *after* the move. Any simultaneous replacement at target wins.
      // Recovery is outside withIndex's temporary directory. Even an editor holding the old inode can still save there.
      const recovery = await mkdtemp(path.join(path.dirname(scratch), 'branchwork-revert-')), held = path.join(recovery, 'original');
      try { guard(); await rename(target, held); } catch (e) { await rmdir(recovery); throw e; }
      try {
        const original = await lstat(held), bytes = await readRegular(new Repo(recovery), 'original', original, 16 << 20);
        if (claimedVersion(original, digest(bytes)) !== now.original || await leaf(repo, change.path)) throw staleFile();
        guard(); await link(staged, target); return held;
      } catch (e) {
        // Roll back without replacing a newer save. Never recursively remove an unexpected directory or unlink a user path.
        try {
          if (!(await lstat(held)).isFile() || await leaf(repo, change.path)) throw staleFile();
          await link(held, target); await unlink(held); await rmdir(recovery);
        } catch { throw new Error(`Revert stopped. No newer working path was overwritten. The displaced path is kept at ${held.split(path.sep).map(printable).join(path.sep)}.`); }
        throw e;
      }
    });
  }
  const now = await check(), target = repo.workPath(ignoreFile), data = Buffer.from(now.append!);
  if (now.ignoreStamp === undefined) {
    // All guards precede exclusive creation. A newly appearing file/link wins, and a rejected guard creates nothing.
    guard(); await writeFile(target, data, { flag: 'wx', mode: 0o666 }); return;
  }
  const handle = await open(target, constants.O_WRONLY | constants.O_APPEND | noFollow);
  try {
    const s = await handle.stat();
    if (!s.isFile() || s.nlink !== 1 || stamp(s) !== now.ignoreStamp || stamp(s) !== stamp(await leaf(repo, ignoreFile))) throw staleFile();
    guard(); if ((await handle.write(data)).bytesWritten !== data.length) throw new Error('Incomplete .gitignore append. Inspect the file before retrying.');
  } finally { await handle.close(); }
  return undefined;
}
