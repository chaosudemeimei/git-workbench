import { copyFile, lstat, mkdtemp, open, rename, rm } from 'node:fs/promises';
import * as path from 'node:path';
import { assertOid, assertRelativePath, Repo } from '../git';

export interface Change { path: string; from?: string; xy: string }
export interface Entry { mode: '100644' | '100755'; oid: string }
export type Entries = Map<string, Entry>;
export type Env = NodeJS.ProcessEnv;
export const parts = (c: Change): string[] => c.from === undefined ? [c.path] : [c.from, c.path];
export const same = (a?: Entry, b?: Entry): boolean => a?.mode === b?.mode && a?.oid === b?.oid;
export const nul = (items: string[]): Buffer => Buffer.from(items.map(s => s + '\0').join(''));
export function fields(data: Buffer): string[] {
  if (!data.length) return [];
  if (data[data.length - 1] !== 0) throw new Error('Incomplete Git path list.');
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data.subarray(0, -1)).split('\0'); }
  catch { throw new Error('Non-UTF-8 Git paths are not supported. No paths were substituted.'); }
}
export function printable(value: string): string {
  return JSON.stringify(value).slice(1, -1).replace(/[\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}
export function validatePath(file: string): void {
  assertRelativePath(file);
  if (process.platform === 'win32' && file.split('/').some(s => /[<>:"|?*]|[. ]$|^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)|^git~\d+$/i.test(s) || [...s].some(c => c.charCodeAt(0) < 32))) throw new Error(`Unsupported Windows path: ${printable(file)}`);
}
const missing = (e: unknown): boolean => (e as NodeJS.ErrnoException).code === 'ENOENT';
export async function stat(file: string) {
  try { return await lstat(file); } catch (e) { if (!missing(e)) throw e; return undefined; }
}
/** A text preview may treat a file/directory replacement as an absent file; writes must reject it. */
export async function leaf(repo: Repo, file: string, directorySwapIsAbsent = false) {
  validatePath(file);
  let dir = repo.root;
  for (const p of file.split('/').slice(0, -1)) {
    dir = path.join(dir, p); const s = await stat(dir);
    if (!s || (directorySwapIsAbsent && s.isFile())) return undefined;
    if (!s.isDirectory() || s.isSymbolicLink() || await stat(path.join(dir, '.git'))) throw new Error(`Unsafe parent directory: ${printable(file)}`);
  }
  const s = await stat(repo.workPath(file));
  if (directorySwapIsAbsent && s?.isDirectory()) return undefined;
  if (s && !s.isFile()) throw new Error(`Not a regular file: ${printable(file)}`);
  return s;
}
export async function changes(repo: Repo, env?: Env): Promise<Change[]> {
  const list = fields(await repo.runBytes(['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--find-renames', '--untracked-files=all', '--ignore-submodules=none'], { env }));
  const result: Change[] = [];
  for (let i = 0; i < list.length; i++) {
    const row = list[i], xy = row.slice(0, 2);
    if (row[2] !== ' ' || row.length < 4) throw new Error('Invalid Git status record.');
    const from = /[RC]/.test(xy) ? list[++i] : undefined;
    if (/[RC]/.test(xy) && !from) throw new Error('Missing original path in Git status.');
    result.push({ path: row.slice(3), from, xy });
  }
  return result;
}
export async function selectedPaths(repo: Repo, expected: readonly Change[], env: Env): Promise<string[]> {
  if (!expected.length) throw new Error('Check at least one changed file.');
  const live = await changes(repo, env), byName = new Map(live.map(c => [c.path, c]));
  const used = new Set<string>();
  for (const old of expected) {
    const c = byName.get(old.path);
    if (!c || c.xy !== old.xy || c.from !== old.from) throw new Error(`Selection changed; refresh ${printable(old.path)} and try again.`);
    if (c.xy.includes('C') || c.xy.includes('U') || c.xy === 'DD' || c.xy === 'AA') throw new Error('Copied or unmerged entries are not supported.');
    for (const p of parts(c)) { validatePath(p); if (used.has(p)) throw new Error('Overlapping changes; resolve the path ambiguity in Git.'); used.add(p); }
  }
  if (live.flatMap(parts).filter(p => used.has(p)).length !== used.size) throw new Error('A path is part of more than one change. Resolve it in Git first.');
  return [...used];
}

/** Git needs explicit literal pathspecs. Batch commands without stdin pathspec support below the Windows argument limit. */
export function batches(names: string[]): string[][] {
  const result: string[][] = []; let batch: string[] = [], chars = 0;
  for (const name of names) {
    if (batch.length && chars + 2 * name.length > 12000) { result.push(batch); batch = []; chars = 0; }
    batch.push(name); chars += 2 * name.length + 4;
  }
  if (batch.length) result.push(batch);
  return result;
}
function entry(mode: string, oid: string, file: string): Entry {
  if (mode !== '100644' && mode !== '100755') throw new Error(`Symlinks, submodules and non-regular entries are not supported: ${printable(file)}`);
  return { mode, oid: assertOid(oid) };
}
export async function treeEntries(repo: Repo, tree: string): Promise<Entries> {
  const out: Entries = new Map();
  for (const row of fields(await repo.runBytes(['ls-tree', '-rz', assertOid(tree)]))) {
    const tab = row.indexOf('\t'), [mode, type, oid] = row.slice(0, tab).split(' '), file = row.slice(tab + 1);
    if (tab < 0 || type !== 'blob' || out.has(file)) throw new Error('Invalid shelf tree.');
    validatePath(file); out.set(file, entry(mode, oid, file));
  }
  return out;
}
export async function existingHeadTree(repo: Repo, env?: Env): Promise<string | undefined> {
  const head = await repo.result(['rev-parse', '--verify', '-q', 'HEAD^{tree}'], { accept: [1], env });
  if (!head.code) return assertOid(head.stdout.toString().trim());
  const branch = (await repo.run(['symbolic-ref', 'HEAD'], { env })).trim();
  if (!(await repo.result(['show-ref', '--verify', '--quiet', branch], { accept: [1], env })).code) throw new Error('Cannot read the current HEAD tree.');
  return undefined; // unborn branch: a preview has no left side and must not write an empty tree
}
export async function headTree(repo: Repo): Promise<string> {
  return await existingHeadTree(repo) ?? assertOid((await repo.run(['mktree'])).trim());
}
function ancestors(file: string): string[] {
  const result: string[] = [];
  for (let i = file.indexOf('/'); i >= 0; i = file.indexOf('/', i + 1)) result.push(file.slice(0, i));
  return result;
}
async function boolConfig(repo: Repo, name: string, fallback: boolean): Promise<boolean> {
  const r = await repo.result(['config', '--bool', '--get', name], { accept: [1] });
  return r.code === 1 ? fallback : r.stdout.toString().trim() === 'true';
}
/** Inspect path ancestors and descendants too. Adding a single leaf must never stage a directory or evict another index entry. */
export async function inspect(repo: Repo, files: string[], env: Env) {
  const head = await headTree(repo), fold = await boolConfig(repo, 'core.ignorecase', false) || process.platform === 'win32' || process.platform === 'darwin';
  const key = (s: string) => fold ? s.normalize('NFC').toLowerCase() : s;
  const names = new Map(files.map(p => [key(p), p])), parents = new Set([...names.keys()].flatMap(ancestors));
  if (names.size !== files.length || [...parents].some(p => names.has(p))) throw new Error('Overlapping, case-only or file/directory changes are not supported.');
  const wanted = (p: string) => {
    const k = key(p);
    if (parents.has(k) || ancestors(k).some(a => names.has(a)) || (names.has(k) && names.get(k) !== p)) throw new Error(`Path collision at ${printable(p)}; use Git to resolve it first.`);
    return names.has(k);
  };
  for (const p of files) await leaf(repo, p);
  const base: Entries = new Map(), index: Entries = new Map();
  // Use top-level pathspecs so a tracked ancestor hidden by a working directory cannot be missed.
  const tops = Array.from(new Set(files.map(p => p.split('/')[0])));
  // Literal pathspecs may miss a differently cased ancestor on a folding filesystem.
  for (const batch of fold ? [[]] : batches(tops)) {
    for (const row of fields(await repo.runBytes(['ls-tree', '-rz', head, '--', ...batch]))) {
      const tab = row.indexOf('\t'), p = row.slice(tab + 1); if (!wanted(p)) continue;
      const [mode, , oid] = row.slice(0, tab).split(' '); base.set(p, entry(mode, oid, p));
    }
    for (const row of fields(await repo.runBytes(['ls-files', '-v', '--stage', '-z', '--', ...batch], { env }))) {
      const tab = row.indexOf('\t'), p = row.slice(tab + 1); if (!wanted(p)) continue;
      const [tag, mode, oid, stage] = row.slice(0, tab).split(' ');
      if (tag !== 'H' || stage !== '0') throw new Error(`Unmerged, assume-unchanged or skip-worktree path: ${printable(p)}`);
      index.set(p, entry(mode, oid, p));
    }
  }
  for (const batch of batches(files)) {
    // A previously tracked intent-to-add path appears in BOTH name lists (modification vs deletion).
    const args = ['diff', '--cached', '--raw', '--no-abbrev', '-z', '--no-renames', '--no-ext-diff'];
    const visible = await repo.runBytes([...args, '--ita-visible-in-index', head, '--', ...batch], { env });
    const invisible = await repo.runBytes([...args, '--ita-invisible-in-index', head, '--', ...batch], { env });
    if (!visible.equals(invisible)) throw new Error('Selected intent-to-add entries are not supported; resolve them in Git first.');
  }
  return { head, base, index };
}

class IndexRecoveryRequired extends Error {}
export interface Transaction { env: Env; scratch: string; realIndex: string }
async function copyIndex(repo: Repo, index: string, target: string, scratch: string): Promise<void> {
  if (await stat(index)) return copyFile(index, target);
  const empty = path.join(scratch, 'empty');
  await repo.run(['read-tree', '--empty'], { env: { GIT_INDEX_FILE: empty } }); await copyFile(empty, target);
}
/** Hold Git's real index.lock against other writers. Commands edit only our copy; publish with one rename on success. */
export async function withIndex<T>(repo: Repo, fn: (tx: Transaction) => Promise<T>): Promise<T> {
  if ((await repo.run(['rev-parse', '--show-prefix'])) !== '\n') throw new Error('Select a repository worktree root.');
  const gitDir = (await repo.run(['rev-parse', '--absolute-git-dir'])).replace(/\n$/, '');
  const index = (await repo.run(['rev-parse', '--path-format=absolute', '--git-path', 'index'])).replace(/\n$/, '');
  const lock = index + '.lock';
  const handle = await open(lock, 'wx').catch(e => { if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('The Git index is locked. Wait for the other Git operation; no changes were made.'); throw e; });
  let ownLock = true, scratch: string | undefined;
  try {
    await handle.close();
    for (const mark of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'sequencer', 'rebase-apply', 'rebase-merge']) {
      if (await stat(path.join(gitDir, mark))) throw new Error('Finish the merge, rebase, cherry-pick or revert before using checkbox commits or shelves.');
    }
    if ((await repo.runBytes(['ls-files', '-u', '-z'])).length) throw new Error('Resolve unmerged index entries first.');
    if (await boolConfig(repo, 'core.sparseCheckout', false) || (await repo.run(['rev-parse', '--shared-index-path'])).trim()) throw new Error('Sparse checkouts and split indexes are not supported.');
    scratch = await mkdtemp(path.join(gitDir, 'branchwork-'));
    const env = { GIT_INDEX_FILE: lock };
    await copyIndex(repo, index, lock, scratch);
    const result = await fn({ env, scratch, realIndex: index });
    try { await rename(lock, index); } catch {
      throw new IndexRecoveryRequired(`Git completed the operation, but the index could not be installed. Do not retry. The completed index is at ${lock}; inspect it before recovery.`);
    }
    ownLock = false; // a different Git process may already own index.lock
    return result;
  } catch (e) { if (e instanceof IndexRecoveryRequired) ownLock = false; throw e; }
  finally {
    try { if (ownLock) await rm(lock, { force: true }); }
    finally { if (scratch) await rm(scratch, { recursive: true, force: true, maxRetries: 3 }); }
  }
}
async function revision(repo: Repo, rev: string): Promise<string | undefined> {
  const r = await repo.result(['rev-parse', '--verify', '-q', rev], { accept: [1] });
  return r.code ? undefined : assertOid(r.stdout.toString().trim());
}

/** Only prime truly new paths in our locked index. Native --only handles the two sides of a rename and runs normal commit hooks. */
export async function commitFiles(repo: Repo, expected: readonly Change[], message: string): Promise<string> {
  if (!message.trim() || message.includes('\0')) throw new Error('Enter a non-empty commit message without NUL.');
  let lateError: string | undefined;
  await withIndex(repo, async ({ env, scratch, realIndex }) => {
    const files = await selectedPaths(repo, expected, env), { base, index } = await inspect(repo, files, env);
    const fresh = files.filter(p => !base.has(p) && !index.has(p));
    if (fresh.length) {
      await repo.run(['add', '--intent-to-add', '--pathspec-from-file=-', '--pathspec-file-nul'], { env, input: nul(fresh) });
      // A new path could have become a directory while the dialog/filters ran.
      // --only can commit only paths known to HEAD or this locked index; verify the newly primed names are exact.
      const allowed = new Set(fresh);
      for (const batch of batches(fresh)) {
        const added = fields(await repo.runBytes(['ls-files', '-z', '--', ...batch], { env }));
        if (added.length !== batch.length || added.some(p => !allowed.has(p))) throw new Error('Selected paths changed while preparing the commit. No commit was made.');
      }
    }
    const before = await revision(repo, 'HEAD'), input = nul(files);
    try { await repo.run(['commit', '--only', '-m', message, '--pathspec-from-file=-', '--pathspec-file-nul'], { env, input }); }
    catch (e) {
      // A timeout or noisy post-commit hook can fail AFTER Git has advanced HEAD. Never stage the reverse of that commit.
      try {
        const after = await revision(repo, 'HEAD');
        if (after !== before) {
          if (!after || await revision(repo, `${after}^`) !== before) throw new Error('Unexpected HEAD movement.');
          const recovered = path.join(scratch, 'recovered');
          await copyIndex(repo, realIndex, recovered, scratch);
          // Index-only path reset on a disposable copy: never move HEAD or touch working files.
          await repo.run(['reset', '--quiet', '--no-refresh', '--pathspec-from-file=-', '--pathspec-file-nul', after], { env: { GIT_INDEX_FILE: recovered }, input });
          await copyFile(recovered, realIndex + '.lock');
          lateError = `HEAD advanced to ${after}. The checked index entries were reconciled; do not retry the commit. Git reported: ${e instanceof Error ? e.message : e}`;
        }
      } catch (recovery) {
        throw new IndexRecoveryRequired(`Git may have committed. Do not retry. Inspect HEAD, the unchanged real index and ${realIndex}.lock before recovery: ${recovery instanceof Error ? recovery.message : recovery}`);
      }
      if (!lateError) throw e;
    }
  });
  if (lateError) throw new Error(lateError);
  return assertOid((await repo.run(['rev-parse', '--verify', 'HEAD'])).trim());
}

export async function setEntries(repo: Repo, env: Env, files: string[], entries: Entries, oidLength: number): Promise<void> {
  const rows = files.map(p => { const e = entries.get(p); return `${e ? `${e.mode} ${e.oid}` : '0 ' + '0'.repeat(oidLength)}\t${p}`; });
  if (rows.length) await repo.run(['update-index', '-z', '--index-info'], { env, input: nul(rows) });
}
export const fileMode = (repo: Repo) => boolConfig(repo, 'core.filemode', true);
