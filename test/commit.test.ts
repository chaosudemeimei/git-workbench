import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import type { Repo } from '../src/git';
import type { Change } from '../src/commit/repository';
import { changes, commitFiles, fields, validatePath } from '../src/commit/repository';
import { dropShelf, restoreShelf, shelveFiles, shelves } from '../src/commit/shelves';
import { Changelists } from '../src/commit/changelists';
import { fixture, put } from './fixture';

const odd = process.platform === 'win32' ? '--[literal] 雪 #!.bin' : ':(glob)*[x]\t"雪"\n.bin';
const bytes = Buffer.from([0, 255, 13, 10, 128, 1]);
const disk = (r: Repo, p: string) => readFile(r.workPath(p));
const realIndex = (r: Repo) => readFile(path.join(r.root, '.git', 'index'));
const tree = (r: Repo, name: string) => r.runBytes(['show', name]);
const absent = (r: Repo, p: string) => assert.rejects(disk(r, p), { code: 'ENOENT' });
async function seed(r: Repo, files: Record<string, string>) {
  for (const [p, data] of Object.entries(files)) await put(r, p, data);
  await r.run(['add', '-A']); await r.run(['commit', '-qm', 'base']);
}
async function pick(r: Repo, ...names: string[]) {
  const rows = await changes(r), picked = rows.filter(c => names.includes(c.path));
  assert.equal(picked.length, names.length, `Expected status entries for ${JSON.stringify(names)}; got ${JSON.stringify(rows)}`);
  return picked;
}
const staged = (r: Repo) => r.runBytes(['diff', '--cached', '--no-renames', '--binary']);

test('checkbox commit uses full working bytes, both rename paths, deletions and untracked files, not other staged changes', async t => {
  const r = await fixture(t);
  await seed(r, { edited: 'base', old: 'a distinct renamed file\n', gone: 'delete this', other: 'base other' });
  await r.run(['mv', '--', 'old', 'new']); await put(r, 'new', 'full working renamed contents');
  await put(r, 'edited', 'partially staged'); await put(r, 'other', 'other staged'); await r.run(['add', '--', 'edited', 'other']);
  await put(r, 'edited', 'full working'); await put(r, 'other', 'other working'); await rm(r.workPath('gone'));
  await put(r, odd, bytes); await put(r, 'unchecked', 'unchecked'); await put(r, 'unrelated-added', 'staged addition'); await r.run(['add', '--', 'unrelated-added']);
  const rows = await pick(r, 'edited', 'new', 'gone', odd); assert.equal(rows.find(c => c.path === 'new')?.from, 'old');
  const oid = await commitFiles(r, rows, 'checked files only'); assert.equal(oid, (await r.run(['rev-parse', 'HEAD'])).trim());
  assert.deepEqual(fields(await r.runBytes(['ls-tree', '-rz', '--name-only', 'HEAD'])).sort(), ['edited', 'new', odd, 'other'].sort());
  assert.equal((await tree(r, 'HEAD:edited')).toString(), 'full working'); assert.equal((await tree(r, 'HEAD:new')).toString(), 'full working renamed contents');
  assert.deepEqual(await tree(r, `HEAD:${odd}`), bytes); assert.equal((await tree(r, 'HEAD:other')).toString(), 'base other');
  assert.equal((await tree(r, ':other')).toString(), 'other staged'); assert.equal((await disk(r, 'other')).toString(), 'other working');
  assert.equal((await tree(r, ':unrelated-added')).toString(), 'staged addition');
  assert.deepEqual((await changes(r)).map(c => [c.path, c.xy]).sort(), [['other', 'MM'], ['unchecked', '??'], ['unrelated-added', 'A ']].sort());
});

test('empty and rejected commits leave the real index, HEAD and working files untouched; Git hooks execute', async t => {
  const r = await fixture(t); await seed(r, { other: 'unchanged' });
  await put(r, 'other', 'staged'); await r.run(['add', '--', 'other']); await put(r, 'other', 'working'); await put(r, odd, bytes);
  const rows = await pick(r, odd), index = await realIndex(r), head = await r.run(['rev-parse', 'HEAD']);
  const hooks = path.join(r.root, '.git', 'branchwork-test-hooks'); await mkdir(hooks); await r.run(['config', 'core.hooksPath', hooks]);
  const hook = path.join(hooks, 'commit-msg'); await writeFile(hook, '#!/bin/sh\necho "hook rejected message" >&2\nexit 1\n'); await chmod(hook, 0o755);
  await assert.rejects(commitFiles(r, rows, ' '), /message/i); await assert.rejects(commitFiles(r, [], 'message'), /check/i);
  await assert.rejects(commitFiles(r, rows, 'reject me'), /hook rejected message/);
  assert.deepEqual(await realIndex(r), index); assert.equal(await r.run(['rev-parse', 'HEAD']), head);
  assert.deepEqual(await disk(r, odd), bytes); assert.equal((await disk(r, 'other')).toString(), 'working');
  assert.deepEqual((await changes(r)).map(c => [c.path, c.xy]).sort(), [[odd, '??'], ['other', 'MM']].sort());
  await assert.rejects(readFile(path.join(r.root, '.git', 'index.lock')), { code: 'ENOENT' });
});

test('unborn partial commit never absorbs an already staged addition', async t => {
  const r = await fixture(t); await put(r, 'pre-staged', 'keep me staged'); await r.run(['add', '--', 'pre-staged']); await put(r, 'first', 'new');
  await commitFiles(r, await pick(r, 'first'), 'initial checked commit');
  assert.deepEqual(fields(await r.runBytes(['ls-tree', '-rz', '--name-only', 'HEAD'])), ['first']); assert.equal((await changes(r))[0].xy, 'A ');
});

test('commit and shelves refuse an in-progress merge even after conflicts are resolved', async t => {
  const r = await fixture(t); await seed(r, { a: 'base' }); await r.run(['switch', '-qc', 'side']); await put(r, 'a', 'side');
  await r.run(['commit', '-qam', 'side']); await r.run(['switch', '-q', 'main']); await r.run(['merge', '--no-ff', '--no-commit', 'side']);
  await put(r, 'new', 'new'); const row = await pick(r, 'new'), index = await realIndex(r), head = await r.run(['rev-parse', 'HEAD']);
  await assert.rejects(commitFiles(r, row, 'should fail'), /merge/i); await assert.rejects(shelveFiles(r, row, 'blocked'), /merge/i);
  assert.deepEqual(await realIndex(r), index); assert.equal(await r.run(['rev-parse', 'HEAD']), head); assert.deepEqual(await shelves(r), []);
  assert.equal((await disk(r, 'new')).toString(), 'new'); assert.ok((await readFile(path.join(r.root, '.git', 'MERGE_HEAD'))).length);
});

test('literal file selection rejects stale, traversal, directory replacements, invalid UTF-8 and foreign locks', async t => {
  const r = await fixture(t); await seed(r, { original: 'base' });
  for (const bad of ['../escape', '/escape', 'a//b', '.git/config', 'c:/file', 'x\0z']) assert.throws(() => validatePath(bad));
  assert.throws(() => fields(Buffer.from([0xff, 0])), /UTF-8/); assert.deepEqual(fields(Buffer.from('a\n\tb\0')), ['a\n\tb']);
  await put(r, 'original', 'updated'); const row = await pick(r, 'original'); await rm(r.workPath('original')); await put(r, 'original/child', 'do not include');
  await assert.rejects(commitFiles(r, row, 'stale'), /selection changed/i);
  const nested = await pick(r, 'original/child'); await assert.rejects(commitFiles(r, nested, 'no recursive staging'), /collision/i);
  await assert.rejects(shelveFiles(r, nested, 'no recursive cleanup'), /collision/i);
  assert.equal((await disk(r, 'original/child')).toString(), 'do not include');
  const lock = path.join(r.root, '.git', 'index.lock'); await writeFile(lock, 'foreign lock');
  await assert.rejects(commitFiles(r, nested, 'locked'), /locked/i); assert.equal(await readFile(lock, 'utf8'), 'foreign lock');
  assert.equal((await tree(r, 'HEAD:original')).toString(), 'base');
});

test('changelists survive reloads, are worktree-local, and move a rename without changing unrelated assignments', async t => {
  const a = await fixture(t), b = await fixture(t); const data = new Map<string, unknown>();
  const storage = { get: <T>(k: string) => data.get(k) as T | undefined, update: async (k: string, v: unknown) => { data.set(k, JSON.parse(JSON.stringify(v))); } };
  const lists = new Changelists(storage), proto: Change = { path: '__proto__', xy: ' M' }, renamed: Change = { path: 'new', from: '__proto__', xy: 'R ' }, other: Change = { path: 'keep', xy: '??' };
  await lists.create(a.root, 'Feature'); assert.equal(lists.state(a.root).active, 'Feature'); assert.deepEqual(lists.files(a.root, [proto, other]), []);
  await lists.move(a.root, [proto], 'Feature'); const reload = new Changelists(storage); assert.deepEqual(reload.files(a.root, [renamed, other]), [renamed]);
  assert.deepEqual(reload.files(b.root, [proto, other]), [proto, other]); await reload.switchTo(a.root, 'Default'); assert.deepEqual(lists.files(a.root, [renamed, other]), [other]);
  await reload.move(a.root, [renamed], 'Default'); assert.deepEqual(lists.files(a.root, [renamed, other]), [renamed, other]);
  await assert.rejects(lists.create(a.root, 'Feature')); await assert.rejects(lists.switchTo(a.root, 'missing')); await assert.rejects(lists.move(a.root, [proto], 'missing'));
});

test('selected shelf restores partial stages, deletion, rename and untracked binary while preserving unrelated partial staging and user stash', async t => {
  const r = await fixture(t); await seed(r, { selected: 'base', unrelated: 'base-other', old: 'rename payload', gone: 'delete payload' });
  await put(r, 'selected', 'user stash'); await r.run(['stash', 'push', '-qm', 'user stash']); const stash = await r.run(['stash', 'list', '--format=%H %gs']);
  await put(r, 'selected', 'saved stage'); await put(r, 'unrelated', 'other stage'); await r.run(['add', '--', 'selected', 'unrelated']);
  await put(r, 'selected', 'saved work'); await put(r, 'unrelated', 'other work'); await r.run(['mv', '--', 'old', 'renamed']);
  await put(r, 'renamed', 'edited after Git mv'); await rm(r.workPath('gone')); await put(r, odd, bytes); await put(r, 'outside', 'unrelated untracked');
  const rows = await pick(r, 'selected', 'renamed', 'gone', odd), initial = await staged(r);
  const s = await shelveFiles(r, rows, 'partial selection'); assert.deepEqual(await shelves(r), [s]);
  assert.equal((await tree(r, ':selected')).toString(), 'base'); assert.equal((await disk(r, 'selected')).toString(), 'base');
  assert.equal((await disk(r, 'old')).toString(), 'rename payload'); assert.equal((await disk(r, 'gone')).toString(), 'delete payload'); await absent(r, 'renamed'); await absent(r, odd);
  assert.equal((await tree(r, ':unrelated')).toString(), 'other stage'); assert.equal((await disk(r, 'unrelated')).toString(), 'other work');
  await put(r, 'unrelated', 'later unrelated edit'); await restoreShelf(r, s);
  assert.deepEqual(await staged(r), initial); assert.equal((await disk(r, 'selected')).toString(), 'saved work');
  assert.equal((await disk(r, 'renamed')).toString(), 'edited after Git mv'); assert.equal((await tree(r, ':renamed')).toString(), 'rename payload');
  await absent(r, 'old'); await absent(r, 'gone'); assert.deepEqual(await disk(r, odd), bytes); assert.equal((await disk(r, 'unrelated')).toString(), 'later unrelated edit');
  assert.equal((await disk(r, 'outside')).toString(), 'unrelated untracked'); assert.equal(await r.run(['stash', 'list', '--format=%H %gs']), stash);
  assert.deepEqual(await shelves(r), [s]); await dropShelf(r, s); assert.deepEqual(await shelves(r), []); assert.equal(await r.run(['stash', 'list', '--format=%H %gs']), stash);
});

test('shelve all on an unborn branch round-trips untracked binary, staged addition and index-only content without creating HEAD', async t => {
  const r = await fixture(t); await put(r, 'only-index', 'unique staged data'); await put(r, 'addition', 'staged addition'); await r.run(['add', '-A']); await rm(r.workPath('only-index')); await put(r, odd, bytes);
  const initial = await staged(r), s = await shelveFiles(r, await changes(r), 'all');
  assert.deepEqual(await changes(r), []); await absent(r, 'addition'); await absent(r, odd);
  await restoreShelf(r, s); assert.deepEqual(await staged(r), initial); assert.deepEqual(await disk(r, odd), bytes); await absent(r, 'only-index');
  assert.equal((await disk(r, 'addition')).toString(), 'staged addition'); assert.equal((await r.result(['rev-parse', '--verify', '-q', 'HEAD'], { accept: [1] })).code, 1);
});

test('restore conflicts never touch the other target, the real index, an ignored obstruction, or the shelf', async t => {
  const r = await fixture(t); await seed(r, { a: 'a-base', b: 'b-base' }); await put(r, 'a', 'a-shelf'); await put(r, 'b', 'b-shelf'); await put(r, 'new.bin', bytes);
  const s = await shelveFiles(r, await changes(r), 'all');
  await put(r, 'b', 'my conflicting edit'); const index = await realIndex(r);
  await assert.rejects(restoreShelf(r, s), /working|differ|conflict/i); assert.deepEqual(await realIndex(r), index); assert.equal((await disk(r, 'a')).toString(), 'a-base'); await absent(r, 'new.bin');
  assert.equal((await disk(r, 'b')).toString(), 'my conflicting edit'); await r.run(['add', '--', 'b']); await put(r, 'b', 'b-base'); const partial = await realIndex(r);
  await assert.rejects(restoreShelf(r, s), /index/i); assert.deepEqual(await realIndex(r), partial); assert.equal((await tree(r, ':b')).toString(), 'my conflicting edit');
  await r.run(['restore', '--staged', '--', 'b']); await put(r, '.gitignore', 'new.bin\n'); await put(r, 'new.bin', 'ignored but valuable');
  await assert.rejects(restoreShelf(r, s), /working|conflict/i); assert.equal((await disk(r, 'new.bin')).toString(), 'ignored but valuable'); assert.equal((await disk(r, 'a')).toString(), 'a-base');
  assert.deepEqual(await shelves(r), [s]); await assert.rejects(dropShelf(r, { ...s, ref: 'refs/stash' }), /not a managed/i);
  await assert.rejects(dropShelf(r, { ...s, oid: '0'.repeat(s.oid.length) }), /changed/i); assert.deepEqual(await shelves(r), [s]);
});

test('selected intent-to-add and lossy checkouts fail before shelving or committing any path', async t => {
  const r = await fixture(t); await seed(r, { a: 'base', '.gitattributes': '*.txt text eol=lf\n' }); await put(r, 'intent', 'new'); await r.run(['add', '-N', '--', 'intent']);
  await put(r, 'a', 'working'); const rows = await pick(r, 'a', 'intent'), index = await realIndex(r);
  await assert.rejects(shelveFiles(r, rows, 'reject ita'), /intent-to-add/i); await assert.rejects(commitFiles(r, rows, 'refuse ita'), /intent-to-add/i);
  assert.deepEqual(await realIndex(r), index); assert.equal((await disk(r, 'a')).toString(), 'working');
  await put(r, 'lossy.txt', Buffer.from('keep\r\nthese bytes\r\n')); await assert.rejects(shelveFiles(r, await pick(r, 'lossy.txt'), 'reject lossy'), /bytes|round-trip/i);
  assert.equal((await disk(r, 'lossy.txt')).toString(), 'keep\r\nthese bytes\r\n'); assert.deepEqual(await shelves(r), []);
});

test('cleanup failure retains the managed backup and does not install a prepared index', async t => {
  const r = await fixture(t); await seed(r, { a: 'base' }); await put(r, 'a', 'staged bytes'); await r.run(['add', '--', 'a']); await put(r, 'a', 'working bytes');
  const original = await realIndex(r), run = r.run.bind(r);
  t.mock.method(r, 'run', async (...args: Parameters<Repo['run']>) => {
    if (args[0][0] === 'read-tree' && args[0].includes('-u') && !args[0].includes('--dry-run')) throw new Error('simulated checkout I/O failure');
    return run(...args);
  });
  await assert.rejects(shelveFiles(r, await changes(r), 'backup first'), /Shelf saved.*cleanup did not complete/i);
  assert.equal((await shelves(r))[0]?.label, 'backup first'); assert.deepEqual(await realIndex(r), original); assert.equal((await disk(r, 'a')).toString(), 'working bytes');
});

test('a small working edit cannot clear a base too large for safe shelf restore', async t => {
  const r = await fixture(t); await put(r, 'large', Buffer.alloc(32 * 1024 * 1024 + 1)); await r.run(['add', '--', 'large']); await r.run(['commit', '-qm', 'large base']); await put(r, 'large', 'valuable small edit');
  const original = await realIndex(r); await assert.rejects(shelveFiles(r, await changes(r), 'too large'), /size limit/i);
  assert.equal((await disk(r, 'large')).toString(), 'valuable small edit'); assert.deepEqual(await realIndex(r), original); assert.deepEqual(await shelves(r), []);
});
