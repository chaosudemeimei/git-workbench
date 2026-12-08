import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import * as path from 'node:path';
import { assertOid, Repo } from '../git';
import type { Change, Entries, Env } from './repository';
import { fields, fileMode, headTree, inspect, leaf, nul, printable, same, selectedPaths, setEntries, treeEntries, validatePath, withIndex } from './repository';

const prefix = 'refs/branchwork/shelves/';
const managed = /^refs\/branchwork\/shelves\/[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const version = 'branchwork.shelf/1';
const byteLimit = 32 * 1024 * 1024;
interface Manifest { format: string; label: string; created: string; paths: string[]; raw: (string | null)[] }
export interface Shelf { ref: string; oid: string; label: string; created: string; count: number }
function checkLabel(label: string): void {
  if (!label.trim() || label.length > 200 || label.includes('\0')) throw new Error('Enter a shelf name of 1 to 200 characters.');
}
function parseManifest(data: Buffer): Manifest {
  const m = JSON.parse(data.toString('utf8')) as Manifest;
  if (m?.format !== version || typeof m.label !== 'string' || typeof m.created !== 'string' || !Number.isFinite(Date.parse(m.created)) || !Array.isArray(m.paths) || !m.paths.length || !Array.isArray(m.raw) || m.paths.length !== m.raw.length || new Set(m.paths).size !== m.paths.length) throw new Error('Unrecognized shelf format.');
  checkLabel(m.label);
  for (const p of m.paths) { if (typeof p !== 'string') throw new Error('Invalid shelf path.'); validatePath(p); }
  for (const hash of m.raw) if (hash !== null && (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash))) throw new Error('Invalid shelf fingerprint.');
  return m;
}
const readManifest = async (repo: Repo, oid: string) => parseManifest(await repo.runBytes(['cat-file', 'blob', `${assertOid(oid)}:manifest`], { maxBytes: 4 * 1024 * 1024 }));
const describe = (ref: string, oid: string, m: Manifest): Shelf => ({ ref, oid, label: m.label, created: m.created, count: m.paths.length });
export async function shelves(repo: Repo): Promise<Shelf[]> {
  const lines = await repo.run(['for-each-ref', '--format=%(objectname) %(objecttype) %(refname)', prefix]);
  const result: Shelf[] = [];
  for (const line of lines.split('\n')) {
    const [oid, type, ref] = line.split(' ');
    if (type !== 'tree' || !managed.test(ref || '')) continue;
    // Ignore foreign or damaged refs. Never offer to delete something we cannot identify.
    let m: Manifest;
    try { m = await readManifest(repo, oid); } catch { continue; }
    result.push(describe(ref, oid, m));
  }
  return result.sort((a, b) => b.created.localeCompare(a.created));
}
async function identify(repo: Repo, shelf: Shelf): Promise<Manifest> {
  if (!managed.test(shelf.ref)) throw new Error('Not a managed Branchwork shelf.');
  const live = (await repo.run(['rev-parse', '--verify', shelf.ref])).trim();
  if (live !== assertOid(shelf.oid)) throw new Error('Shelf changed; refresh before retrying.');
  return readManifest(repo, live);
}
export async function shelfPaths(repo: Repo, shelf: Shelf): Promise<string[]> {
  return (await identify(repo, shelf)).paths;
}
export async function dropShelf(repo: Repo, shelf: Shelf): Promise<void> {
  await identify(repo, shelf);
  await repo.run(['update-ref', '--no-deref', '-d', shelf.ref, shelf.oid]);
}
async function checkAttributes(repo: Repo, files: string[]) {
  if (files.some(p => p.split('/').at(-1)?.toLowerCase() === '.gitattributes')) throw new Error('Shelve .gitattributes changes separately with native Git; they can change checkout conversions.');
  const values = fields(await repo.runBytes(['check-attr', '-z', '--stdin', 'filter', 'working-tree-encoding', 'ident'], { input: nul(files) }));
  for (let i = 0; i < values.length; i += 3) if (values[i + 2] !== 'unspecified' && values[i + 2] !== 'unset') throw new Error(`Custom checkout conversion on ${printable(values[i])}; no files changed.`);
}
const digest = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const checkoutBytes = (repo: Repo, file: string, oid: string) => repo.runBytes(['cat-file', '--filters', `--path=${file}`, assertOid(oid)], { maxBytes: byteLimit });
/** A clean Git diff is not enough: ignored files, different EOL bytes and permission changes must not be overwritten. */
async function verifyWork(repo: Repo, files: string[], wanted: Entries, previous?: (string | null)[]): Promise<(string | null)[]> {
  const modes = await fileMode(repo), hashes: (string | null)[] = [];
  for (const p of files) {
    const s = await leaf(repo, p), e = wanted.get(p);
    if (!s && !e) { hashes.push(null); continue; }
    if (!s || !e || s.size > byteLimit || (modes && Boolean(s.mode & 0o100) !== (e.mode === '100755'))) throw new Error(`Working file conflicts or cannot round-trip: ${printable(p)}`);
    const hash = digest(await readFile(repo.workPath(p)));
    const expected = previous ? previous[hashes.length] : digest(await checkoutBytes(repo, p, e.oid));
    if (hash !== expected) throw new Error(`Working bytes differ from the expected checkout: ${printable(p)}. No overwrite attempted.`);
    hashes.push(hash);
  }
  return hashes;
}
const writeTree = async (repo: Repo, env: Env) => assertOid((await repo.run(['write-tree'], { env })).trim());
/** Only selected paths exist in these miniature trees. Two-tree read-tree (never --reset) also checks for local edits and obstructions. */
async function prepareCheckout(repo: Repo, env: Env, from: string, to: string): Promise<() => Promise<void>> {
  if (from === to) return async () => {};
  await repo.run(['read-tree', from], { env });
  await repo.run(['update-index', '--refresh'], { env });
  const args = ['-m', '-u', '--no-recurse-submodules', from, to];
  await repo.run(['read-tree', '--dry-run', ...args], { env });
  return async () => { await repo.run(['read-tree', ...args], { env }); };
}
async function save(repo: Repo, base: string, index: string, work: string, m: Manifest): Promise<Shelf> {
  const json = Buffer.from(JSON.stringify(m));
  if (json.length > 4 * 1024 * 1024) throw new Error('Shelf metadata exceeds 4 MiB; select fewer files.');
  const blob = assertOid((await repo.run(['hash-object', '-w', '--stdin'], { input: json })).trim());
  const oid = assertOid((await repo.run(['mktree', '-z'], { input: nul([`040000 tree ${base}\tbase`, `040000 tree ${index}\tindex`, `040000 tree ${work}\twork`, `100644 blob ${blob}\tmanifest`]) })).trim());
  const ref = prefix + randomUUID();
  await repo.run(['update-ref', '--no-deref', ref, oid, '0'.repeat(oid.length)]);
  return describe(ref, oid, m);
}
export async function shelveFiles(repo: Repo, expected: readonly Change[], label: string): Promise<Shelf> {
  checkLabel(label);
  return withIndex(repo, async ({ env, scratch }) => {
    const files = await selectedPaths(repo, expected, env), { head, base, index } = await inspect(repo, files, env);
    await checkAttributes(repo, files);
    const tmp = { GIT_INDEX_FILE: path.join(scratch, 'selected') };
    await repo.run(['read-tree', '--empty'], { env: tmp });
    await setEntries(repo, tmp, files, base, head.length); const bt = await writeTree(repo, tmp);
    await setEntries(repo, tmp, files, index, head.length); const it = await writeTree(repo, tmp);
    const add: string[] = [];
    for (const p of files) { const s = await leaf(repo, p); if (s && s.size > byteLimit) throw new Error(`Shelf file exceeds 32 MiB: ${printable(p)}`); if (s || index.has(p)) add.push(p); }
    if (add.length) await repo.run(['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], { env: tmp, input: nul(add) });
    const wt = await writeTree(repo, tmp), work = await treeEntries(repo, wt), allowed = new Set(files);
    if ([...work.keys()].some(p => !allowed.has(p))) throw new Error('Selection would include another path; no files changed.');
    if (bt === it && bt === wt) throw new Error('No shelfable changes in the selection.');
    const raw = await verifyWork(repo, files, work);
    // A small edit/deletion can hide a huge base. Refuse before clearing files if the clean baseline could not be verified on a later restore.
    for (const [p, e] of base) if (!same(e, work.get(p))) await checkoutBytes(repo, p, e.oid);
    const apply = await prepareCheckout(repo, tmp, wt, bt);
    await setEntries(repo, env, files, base, head.length); // still only our private copy of the real index
    if ((await headTree(repo)) !== head) throw new Error('HEAD changed. Refresh before retrying.');
    const shelf = await save(repo, bt, it, wt, { format: version, label: label.trim(), created: new Date().toISOString(), paths: files, raw });
    try {
      await verifyWork(repo, files, work, raw); await apply();
      // Windows Git can warn about a failed unlink but exit zero. Do not install the prepared index until the checkout actually matches.
      await verifyWork(repo, files, base);
    } catch (e) { throw new Error(`Shelf saved as ${shelf.ref}; cleanup did not complete. Inspect the worktree. ${e instanceof Error ? e.message : e}`); }
    return shelf;
  });
}
export async function restoreShelf(repo: Repo, shelf: Shelf): Promise<void> {
  await withIndex(repo, async ({ env, scratch }) => {
    const m = await identify(repo, shelf), files = m.paths, allowed = new Set(files);
    const get = async (key: string) => assertOid((await repo.run(['rev-parse', '--verify', `${shelf.oid}:${key}`])).trim());
    const [bt, it, wt] = await Promise.all(['base', 'index', 'work'].map(get));
    const [base, index, work] = await Promise.all([bt, it, wt].map(t => treeEntries(repo, t)));
    for (const tree of [base, index, work]) if ([...tree.keys()].some(p => !allowed.has(p))) throw new Error('Unlisted path in shelf; refusing to restore it.');
    const live = await inspect(repo, files, env); await checkAttributes(repo, files);
    for (let i = 0; i < files.length; i++) {
      const p = files[i];
      if (!same(base.get(p), live.base.get(p)) || !same(base.get(p), live.index.get(p))) throw new Error(`Shelf conflicts with HEAD or the index at ${printable(p)}. The shelf was kept.`);
      const e = work.get(p);
      if ((e ? digest(await checkoutBytes(repo, p, e.oid)) : null) !== m.raw[i]) throw new Error(`Checkout conversion changed for ${printable(p)}. The shelf was kept.`);
    }
    const original = await verifyWork(repo, files, base);
    const apply = await prepareCheckout(repo, { GIT_INDEX_FILE: path.join(scratch, 'restore') }, bt, wt);
    await setEntries(repo, env, files, index, live.head.length);
    if ((await headTree(repo)) !== live.head) throw new Error('HEAD changed; the shelf was kept.');
    await verifyWork(repo, files, base, original);
    try { await apply(); await verifyWork(repo, files, work, m.raw); }
    catch (e) { throw new Error(`Restore did not complete. The shelf was kept; inspect the worktree. ${e instanceof Error ? e.message : e}`); }
  });
}
