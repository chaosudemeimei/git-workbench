import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import type { Controls } from '../branch/operations';
import { inProgress } from '../branch/refs';
import { changes, fields, leaf, parts, printable } from '../commit/repository';
import { assertOid, type Repo } from '../git';
import { anchor, type Anchor } from '../log/history';
import { confirmed, sameCheckout } from './actions';

export interface Stash { index: number; oid: string; subject: string }
export interface Stashes { repo: Repo; at: Anchor; version: string; entries: Stash[] }
const stackChanged = () => new Error('The stash stack changed. Reopen Git Stashes; the old position is not safe to use.');
const slot = (i: number) => `refs/stash@{${i}}`;
export async function listStashes(repo: Repo): Promise<Stashes> {
  // Use reflog subjects, not commit subjects: a user may have stored a named
  // copy of an existing stash. Raw-date selectors contribute to the version.
  const [at, raw] = await Promise.all([anchor(repo), repo.runBytes(['stash', 'list', '--no-color', '--no-notes', '--no-show-signature', '--no-decorate', '--date=raw', '-z', '--format=%H%x00%gD%x00%gs'], { maxBytes: 4 << 20 })]);
  const values = fields(raw), entries: Stash[] = [];
  if (values.length % 3) throw new Error('Incomplete stash reflog. Inspect it with native Git.');
  for (let i = 0; i < values.length; i += 3) entries.push({ index: entries.length, oid: assertOid(values[i]), subject: values[i + 2] });
  return { repo, at, entries, version: createHash('sha256').update(raw).digest('hex') };
}
function entry(s: Stashes, index: number, unique: boolean): Stash {
  const item = s.entries[index];
  if (!Number.isSafeInteger(index) || !item || index !== item.index) throw new Error('Choose a stash from this repository’s displayed list.');
  if (unique && s.entries.filter(other => other.oid === item.oid).length !== 1) throw new Error('Ambiguous stash: multiple reflog entries name this commit. Inspect them with native Git.');
  return item;
}
async function verifyStack(s: Stashes, target?: Stash): Promise<void> {
  const live = await listStashes(s.repo); sameCheckout(s.at, live.at);
  if (s.version !== live.version) throw stackChanged();
  // Do not mutate through an unusual symbolic refs/stash alias.
  const sym = await s.repo.result(['symbolic-ref', '--quiet', '--no-recurse', 'refs/stash'], { accept: [1, 128] });
  if (!sym.code) throw new Error('refs/stash is a symbolic ref. Inspect it with native Git.');
  if (target) {
    const id = await s.repo.run(['rev-parse', '--verify', '--quiet', '--end-of-options', slot(target.index)], { accept: [1] });
    if (id.trim() !== target.oid) throw stackChanged();
  }
}

const diffOpts = ['--no-color', '--no-ext-diff', '--no-textconv', '--no-renames'];
export async function inspectStash(s: Stashes, index: number): Promise<string> {
  const item = entry(s, index, false); await verifyStack(s, item);
  // The index can differ from BOTH base and final working tree. Show it rather
  // than claiming a stash is empty when a staged edit was undone only on disk.
  const [work, staged] = await Promise.all([
    s.repo.run(['stash', 'show', '--include-untracked', '--stat', '--patch', ...diffOpts, item.oid], { maxBytes: 2 << 20 }),
    s.repo.run(['diff', '--stat', '--patch', ...diffOpts, `${item.oid}^1`, `${item.oid}^2`, '--'], { maxBytes: 2 << 20 })
  ]);
  return `Git stash: ${slot(index)}\nCommit: ${item.oid}\n${printable(item.subject)}\n\nBase → stashed working tree (including captured untracked files)\n${work || '(no changes)\n'}\nBase → stashed index\n${staged || '(no changes)\n'}`;
}

// A reset/checkout inside Git can replace a directory with a file or vice
// versa. Protect ignored data too, without reading its contents.
function protect(names: readonly string[], untouched: readonly string[]): void {
  const keys = (list: readonly string[]) => new Set(list.map(p => p.replace(/\/$/, '').normalize('NFC').toLowerCase()));
  const a = keys(names), b = keys(untouched);
  const hits = (key: string, set: Set<string>) => {
    for (let p = key; p; p = p.slice(0, Math.max(0, p.lastIndexOf('/')))) if (set.has(p)) return true;
    return false;
  };
  if ([...a].some(p => hits(p, b)) || [...b].some(p => hits(p, a))) throw new Error('An ignored or excluded untracked path could be overwritten. Move it to safety first.');
}
async function workingVersion(repo: Repo, mode: 'tracked' | 'untracked' | 'apply', target?: Stash) {
  const [status, index, op, ignored] = await Promise.all([
    changes(repo), repo.runBytes(['ls-files', '--cached', '--sparse', '-v', '--stage', '-z']), inProgress(repo),
    repo.runBytes(['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'])
  ]);
  if (op) throw new Error(`Finish the active Git ${op} before changing the stash or worktree.`);
  if (fields(index).some(row => !/^H (?:100644|100755|120000|160000) [a-f0-9]+ 0\t/.test(row))) throw new Error('Unmerged, sparse, assume-unchanged or skip-worktree index entries cannot be safely stashed or applied.');
  const selected = status.filter(c => mode === 'untracked' || c.xy !== '??');
  if (mode === 'apply') {
    if (!target || status.length) throw new Error('Apply requires a clean working tree and index, including untracked files. The stash was kept.');
    if (ignored.length) {
      const touched = await repo.runBytes(['stash', 'show', '--include-untracked', '--name-only', '-z', ...diffOpts, target.oid]);
      protect(fields(touched), fields(ignored));
    }
  } else {
    if (!selected.length) throw new Error('No changes in the selected stash scope.');
    if (selected.some(c => c.xy === ' A' || c.xy === 'DD' || c.xy === 'AA' || c.xy.includes('U'))) throw new Error('Resolve intent-to-add or unmerged paths in Git before stashing.');
    protect(selected.flatMap(parts), [...fields(ignored), ...(mode === 'tracked' ? status.filter(c => c.xy === '??').map(c => c.path) : [])]);
  }
  const hash = createHash('sha256').update(index).update(JSON.stringify(selected));
  // Porcelain alone misses an edit that is still " M" or "??" after the
  // confirmation. Hash actual changed bytes, never ignored or external files.
  const paths = [...new Set(selected.flatMap(parts))]; let total = 0;
  if (paths.length > 4096) throw new Error('More than 4096 changed paths. Use native Git for this stash.');
  for (const file of paths) {
    const stat = await leaf(repo, file);
    if (!stat) { hash.update('absent\0'); continue; }
    const limit = 64 << 20;
    if (stat.size + total > limit) throw new Error('Changed files exceed the 64 MiB stash review limit. Use native Git.');
    const digest = createHash('sha256');
    for await (const chunk of createReadStream(repo.workPath(file))) {
      total += chunk.length; if (total > limit) throw new Error('Changed files exceed the 64 MiB stash review limit.');
      digest.update(chunk);
    }
    hash.update(`${stat.mode}\0`).update(digest.digest());
  }
  return { version: hash.digest('hex'), paths };
}
function requireHead(s: Stashes): void {
  if (!s.at.head) throw new Error('Create an initial commit before stashing or applying changes.');
}
export async function createStash(s: Stashes, includeUntracked: boolean, message: string, ui: Controls): Promise<boolean> {
  ui.guard(); requireHead(s);
  if (message.includes('\0') || message.length > 320 || /[\r\n]/.test(message)) throw new Error('Enter a single-line stash message of at most 320 characters.');
  await verifyStack(s);
  const mode = includeUntracked ? 'untracked' : 'tracked', before = await workingVersion(s.repo, mode);
  const scope = includeUntracked ? 'tracked and non-ignored untracked' : 'tracked only';
  return confirmed(s.repo, ui, { title: 'Create a native Git stash?', button: 'Create Stash',
    detail: `Save and clear changes (${scope}) at ${s.at.head}. Ignored files are not included. This is not a Branchwork Shelf.\n${before.paths.length} path(s): ${before.paths.slice(0, 8).map(printable).join(', ')}${before.paths.length > 8 ? ', …' : ''}` }, async () => {
    if ((await workingVersion(s.repo, mode)).version !== before.version) throw new Error('Working files or staged versions changed. Review the stash again; nothing was stashed.');
    await verifyStack(s);
  }, async () => {
    // Git's stash internally passes its own pathspecs to clean. Global --literal-pathspecs can silently
    // leave untracked files on disk even on exit 0. This whole-worktree command accepts NO path arguments.
    await s.repo.run(['--no-literal-pathspecs', '-c', 'submodule.recurse=false', 'stash', 'push', ...(includeUntracked ? ['--include-untracked'] : []), ...(message ? ['--message', message] : []), '--']);
    const reviewedPaths = new Set(before.paths);
    if ((await changes(s.repo)).some(c => parts(c).some(p => reviewedPaths.has(p)))) {
      throw new Error('A reviewed path still has changes after Git created the stash. The stash and working files were kept. Inspect both before retrying.');
    }
    const live = await listStashes(s.repo);
    if (live.entries.length !== s.entries.length + 1 || s.entries.some((v, i) => v.oid !== live.entries[i + 1].oid)) throw new Error('Git finished but did not report the expected new stash stack. Inspect Git Stashes and the worktree before retrying.');
  });
}
export async function applyStash(s: Stashes, index: number, ui: Controls): Promise<boolean> {
  ui.guard(); requireHead(s); const item = entry(s, index, true); await verifyStack(s, item);
  const before = await workingVersion(s.repo, 'apply', item);
  return confirmed(s.repo, ui, { title: 'Apply this Git stash and keep it?', button: 'Apply and Keep',
    detail: `${slot(index)} · ${printable(item.subject)}\n${item.oid}\nApply to the working tree without restoring staging. Conflicts can require resolution. The stash will not be popped or dropped.` }, async () => {
    if ((await workingVersion(s.repo, 'apply', item)).version !== before.version) throw new Error('The index changed. Review the stash again.');
    await verifyStack(s, item);
  }, async () => {
    // Git accepts an immutable stash-shaped commit for apply (but NOT for drop).
    try { await s.repo.run(['-c', 'submodule.recurse=false', '-c', 'stash.index=false', 'stash', 'apply', item.oid]); }
    catch (error) { throw new Error(`Apply did not complete. The stash was kept; inspect Git status for conflicts before retrying. ${error instanceof Error ? error.message : String(error)}`); }
  });
}
/** `stash drop` only accepts a moving reflog position; checking an OID and
 * spawning it still races other clients. Use the files backend's actual ref
 * lock, ask Git to rewrite a private copy, then install only the verified
 * result under that same lock. Never guess how to update another backend. */
async function dropLocked(s: Stashes, item: Stash, guard: () => void): Promise<void> {
  const fs = await import('node:fs/promises'), path = await import('node:path');
  const r = s.repo, index = item.index, last = s.entries.length === 1;
  const line = (text: string) => text.replace(/\r?\n$/, '');
  const [format, directory, objectPath, hookPath] = await Promise.all([
    r.run(['rev-parse', '--show-ref-format']), r.run(['rev-parse', '--path-format=absolute', '--git-common-dir']),
    r.run(['rev-parse', '--path-format=absolute', '--git-path', 'objects']), r.run(['rev-parse', '--path-format=absolute', '--git-path', 'hooks/reference-transaction'])
  ]);
  const unsupported = () => new Error('Cannot guarantee an identity-checked drop with this ref layout or reference-transaction hook. The stash was kept; use native Git.');
  if (line(format) !== 'files') throw unsupported();
  const stat = async (p: string) => { try { return await fs.lstat(p); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; } };
  const common = await fs.realpath(line(directory)), ref = path.join(common, 'refs', 'stash'), log = path.join(common, 'logs', 'refs', 'stash');
  for (const p of [path.dirname(ref), path.dirname(log)]) if (path.relative(p, await fs.realpath(p))) throw unsupported();
  if (await stat(line(hookPath))) throw unsupported(); // Never bypass a configured hook.
  const packed = path.join(common, 'packed-refs'), limit = 8 << 20;
  let ownRef = false, ownLog = false, ownPacked = false, scratch: string | undefined, recovery = false;
  const lock = async (p: string) => {
    try { const f = await fs.open(p, 'wx', 0o600); await f.close(); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('Another Git writer holds a ref lock. No entry was dropped.'); throw e; }
  };
  try {
    await lock(ref + '.lock'); ownRef = true;
    // Native reflog writers take refs/stash.lock. Check the full list again
    // *after* acquiring it, including changes since the host's last guard.
    await verifyStack(s, item); guard();
    const rs = await stat(ref), ls = await stat(log);
    if (!rs?.isFile() || rs.size > 256 || !ls?.isFile() || ls.size > limit || (await fs.readFile(ref, 'utf8')).trim() !== s.entries[0].oid) throw unsupported();
    if (last) {
      // Never let deleting a loose ref expose an older packed refs/stash.
      await lock(packed + '.lock'); ownPacked = true;
      const ps = await stat(packed);
      if (ps && (!ps.isFile() || ps.size > (32 << 20) || (await fs.readFile(packed, 'latin1')).includes(' refs/stash\n'))) throw unsupported();
    }
    await lock(log + '.lock'); ownLog = true;
    scratch = await fs.mkdtemp(path.join(common, 'branchwork-stash-'));
    const privateRef = path.join(scratch, 'refs', 'stash'), privateLog = path.join(scratch, 'logs', 'refs', 'stash'), backup = path.join(scratch, 'original-reflog');
    const env = { GIT_DIR: scratch, GIT_COMMON_DIR: scratch, GIT_OBJECT_DIRECTORY: path.join(scratch, 'objects'), GIT_NO_LAZY_FETCH: '1' };
    await r.run(['init', '--bare', '--quiet', '--template=', '--ref-format=files', `--object-format=${item.oid.length === 64 ? 'sha256' : 'sha1'}`], { env });
    await fs.mkdir(path.dirname(privateLog), { recursive: true }); await fs.copyFile(ref, privateRef);
    await fs.copyFile(log, backup); await fs.copyFile(backup, privateLog);
    env.GIT_OBJECT_DIRECTORY = line(objectPath); // Read Git objects; only the private reflog/ref may be rewritten.
    await r.run(['reflog', 'delete', '--rewrite', '--updateref', slot(index)], { env });
    // Validate every surviving entry (including committer, date and message),
    // ignoring only the predecessor OID that Git legitimately rewrites.
    const records = (raw: Buffer) => {
      if (!raw.length) return [];
      if (raw.at(-1) !== 10) throw unsupported();
      return raw.toString('latin1', 0, raw.length - 1).split('\n').reverse().map(v => {
        const n = item.oid.length; assertOid(v.slice(0, n)); assertOid(v.slice(n + 1, 2 * n + 1));
        if (v[n] !== ' ' || v[2 * n + 1] !== ' ') throw unsupported(); return v.slice(n + 1);
      });
    };
    const original = records(await fs.readFile(backup));
    if (original.length !== s.entries.length || original.some((row, i) => !row.startsWith(s.entries[i].oid + ' '))) throw stackChanged();
    const candidate = await fs.readFile(privateLog), result = records(candidate), expected = original.filter((_, i) => i !== index);
    if (result.length !== expected.length || expected.some((v, i) => result[i] !== v)) throw unsupported();
    if (!last) {
      await fs.writeFile(log + '.lock', candidate); await fs.chmod(log + '.lock', ls.mode & 0o777);
      if (index === 0) {
        const newRef = await fs.readFile(privateRef); if (line(newRef.toString()) !== s.entries[1].oid) throw unsupported();
        await fs.writeFile(ref + '.lock', newRef); await fs.chmod(ref + '.lock', rs.mode & 0o777);
      }
    }
    await verifyStack(s, item); guard();
    if (last) await fs.unlink(log); else { await fs.rename(log + '.lock', log); ownLog = false; }
    if (index === 0) {
      try { if (last) await fs.unlink(ref); else { await fs.rename(ref + '.lock', ref); ownRef = false; } }
      catch (error) {
        try { await fs.rename(backup, log); } catch { recovery = true; throw new Error(`Could not restore the reflog. Left the ref lock and original reflog at ${backup} for recovery. Do not retry.`); }
        throw error;
      }
    }
  } finally {
    // Remove only locks successfully acquired here. Release the shared lock
    // before sweeping the private Git directory, which can take time on Windows.
    if (ownLog) await fs.unlink(log + '.lock');
    if (ownPacked) await fs.unlink(packed + '.lock');
    if (ownRef && !recovery) await fs.unlink(ref + '.lock');
    if (scratch && !recovery) await fs.rm(scratch, { recursive: true, force: true, maxRetries: 3 });
  }
}
export async function dropStash(s: Stashes, index: number, ui: Controls): Promise<boolean> {
  ui.guard(); const item = entry(s, index, true); await verifyStack(s, item);
  return confirmed(s.repo, ui, { title: 'Drop this Git stash without applying it?', button: 'Drop This Stash',
    detail: `${slot(index)} · ${printable(item.subject)}\n${item.oid}\nThis removes the recovery entry. If Git cannot lock and verify this exact entry, it will be kept.` },
  () => verifyStack(s, item), () => dropLocked(s, item, () => ui.guard()));
}
