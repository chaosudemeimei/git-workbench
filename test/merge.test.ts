import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { readFile, symlink, unlink } from 'node:fs/promises';
import type { Repo } from '../src/git';
import { applyConfirmed } from '../src/merge/apply';
import { Draft, isFromView, isToView, MAX_TEXT } from '../src/merge/protocol';
import { conflicts, openConflict, unsupportedStages } from '../src/merge/session';
import { fixture, put } from './fixture';

const file = 'folder/price [list].txt';
const guard = () => {};
type Value = string | Buffer | null;
type Operation = 'merge' | 'rebase' | 'cherry-pick';
/** Import a tiny divergent history into the test's private fixture. No commits, hooks or writes in the project checkout. */
async function stopped(t: TestContext, base: Value, left: Value, right: Value, operation: Operation = 'merge', attrs?: string): Promise<Repo> {
  const repo = await fixture(t), stream: Buffer[] = [];
  const line = (s: string) => stream.push(Buffer.from(s + '\n'));
  const data = (s: string | Buffer) => { const b = Buffer.from(s); line(`data ${b.length}`); stream.push(b); line(''); };
  const entry = (name: string, v: Value) => {
    if (v === null) line('D ' + JSON.stringify(name));
    else { line('M 100644 inline ' + JSON.stringify(name)); data(v); }
  };
  for (const [i, ref, v] of [[1, 'main', base], [2, 'main', left], [3, 'other', right]] as const) {
    line('commit refs/heads/' + ref); line('mark :' + i); line(`committer Fixture <fixture@example.test> ${1000000000 + i} +0000`); data(ref + i);
    if (i > 1) line('from :1');
    if (i === 1 && attrs) entry('.gitattributes', attrs);
    entry(file, v); line('');
  }
  line('done'); await repo.run(['fast-import', '--quiet'], { input: Buffer.concat(stream) });
  await repo.run(['read-tree', 'HEAD']); await repo.run(['checkout-index', '-a']);
  assert.deepEqual(await conflicts(repo), []);
  const args = operation === 'merge' ? ['merge', '--no-commit', 'other'] : [operation, 'other'];
  const stop = await repo.result(['-c', 'rerere.enabled=false', ...args], { accept: [1] });
  assert.equal(stop.code, 1, 'real Git operation must stop, not fast-forward');
  return repo;
}
const spacer = (key: string) => Array.from({ length: 8 }, (_, i) => key + i).join('\n');
const version = (header: string, one: string, two: string, tail: string) => [header, spacer('a'), one, spacer('b'), two, spacer('c'), tail, ''].join('\n');
const base = version('header', 'one', 'two', 'tail');
const left = version('left clean', 'left one', 'left two', 'tail');
const right = version('header', 'right one', 'right two', 'right clean');
const bytes = (repo: Repo) => readFile(repo.workPath(file));
const index = (repo: Repo) => repo.runBytes(['ls-files', '--stage', '-z']);

test('draft choices are per hunk; bulk clean merge cannot overwrite an edited region', () => {
  const d = new Draft([{ kind: 'text', initial: 'old\n', automatic: 'new\n' },
    { kind: 'conflict', initial: 'a\n', yours: 'a\n', theirs: 'b\n' }, { kind: 'text', initial: 'c\n', automatic: 'C\n' },
    { kind: 'conflict', initial: 'x', yours: 'x', theirs: 'y' }]);
  d.edit(0, '<literal>\n'); d.accept(1, 'theirs'); d.edit(3, 'manual'); d.accept(3, 'edited');
  assert.deepEqual(d.mergeClean(), [2]); assert.deepEqual(d.mergeClean(), []); assert.equal(d.remaining, 0);
  assert.equal(d.parts.join(''), '<literal>\nb\nC\nmanual'); d.accept(1, 'yours'); assert.equal(d.parts.join(''), '<literal>\na\nC\nmanual');
});

test('message boundaries reject malformed, oversized and unrelated requests', () => {
  assert.ok(isFromView({ type: 'ready' })); assert.ok(isFromView({ type: 'resolve', parts: [''] }));
  for (const v of [null, [], { type: 'continue' }, { type: 'resolve', parts: [] }, { type: 'resolve', parts: [7] },
    { type: 'resolve', parts: ['a'.repeat(MAX_TEXT), 'b'] }, { type: 'resolve', parts: ['\0'] }]) assert.equal(isFromView(v), false);
  assert.equal(isToView({ type: 'model', model: { file: 'x', yours: '', theirs: '', note: '', regions: [{ kind: 'conflict', initial: '', yours: '' }] } }), false);
  assert.equal(isToView({ type: 'notice', message: 5 }), false);
});

for (const op of ['merge', 'rebase', 'cherry-pick'] as const) test(`detect and resolve genuine ${op} stages without continuing`, async t => {
  const repo = await stopped(t, base, left, right, op), head = await repo.run(['rev-parse', 'HEAD']);
  assert.deepEqual((await conflicts(repo)).map(c => c.file), [file]);
  const before = await bytes(repo), stages = await index(repo), s = await openConflict(repo, file);
  assert.ok(isToView({ type: 'model', model: s.model }));
  assert.equal(s.model.yours, op === 'rebase' ? right : left); assert.equal(s.model.theirs, op === 'rebase' ? left : right);
  const d = new Draft(s.model.regions), hunks = s.model.regions.flatMap((r, i) => r.kind === 'conflict' ? [i] : []);
  assert.equal(hunks.length, 2); d.accept(hunks[0], 'yours'); d.accept(hunks[1], 'theirs'); d.mergeClean();
  assert.deepEqual(await bytes(repo), before); assert.deepEqual(await index(repo), stages, 'preview never stages');
  const expected = version('left clean', op === 'rebase' ? 'right one' : 'left one', op === 'rebase' ? 'left two' : 'right two', 'right clean');
  assert.equal(d.parts.join(''), expected);
  const saved = await applyConfirmed(s, d.parts, guard);
  assert.deepEqual(await bytes(repo), Buffer.from(expected)); assert.deepEqual(await readFile(saved.backup!), before);
  assert.equal(await repo.run(['cat-file', 'blob', ':' + file]), expected); assert.deepEqual(await conflicts(repo), []);
  assert.equal(await repo.run(['rev-parse', 'HEAD']), head);
  const state = op === 'merge' ? 'MERGE_HEAD' : op === 'cherry-pick' ? 'CHERRY_PICK_HEAD' : 'rebase-merge';
  assert.ok(existsSync((await repo.run(['rev-parse', '--path-format=absolute', '--git-path', state])).trim()), 'operation remains in progress');
});

test('Git applies non-conflicting changes to a stage-2 starting result without dropping manual edits or choices', async t => {
  const repo = await stopped(t, base, left, right); await put(repo, file, left);
  const [originalConflict] = await conflicts(repo);
  const other = 'another conflict.txt', kept = 'already staged.txt';
  await put(repo, kept, 'unrelated staged content'); await repo.run(['add', '--', kept]);
  await repo.run(['update-index', '-z', '--index-info'], { input: Object.entries(originalConflict.stages).map(([n, stage]) => `${stage.mode} ${stage.oid} ${n}\t${other}\0`).join('') });
  const unchanged = () => repo.runBytes(['ls-files', '--stage', '-z', '--', other, kept]), before = await unchanged();
  assert.deepEqual((await conflicts(repo)).map(c => c.file), [other, file]);
  const s = await openConflict(repo, file), d = new Draft(s.model.regions);
  const hunks = s.model.regions.flatMap((r, i) => r.kind === 'conflict' ? [i] : []);
  assert.equal(d.parts.join(''), left); assert.equal(hunks.length, 2);
  d.edit(0, 'manual prefix\n' + d.parts[0]); d.accept(hunks[0], 'theirs'); d.edit(hunks[1], 'manual two\n'); d.accept(hunks[1], 'edited');
  assert.equal(d.mergeClean().length, 1); assert.equal(d.parts.join(''), 'manual prefix\n' + version('left clean', 'right one', 'manual two', 'right clean'));
  await applyConfirmed(s, d.parts, guard); assert.equal(await repo.run(['cat-file', 'blob', ':' + file]), d.parts.join(''));
  assert.deepEqual(await unchanged(), before); assert.deepEqual((await conflicts(repo)).map(c => c.file), [other]);
});

test('partially hand-resolved checkout keeps custom text and offers the remaining real hunk', async t => {
  const repo = await stopped(t, base, left, right);
  const edited = (await bytes(repo)).toString().replace(/^<<<<<<< [^\n]*\nleft one\n=======\nright one\n>>>>>>> [^\n]*\n/m, 'kept manual one\n').replace('left clean', 'hand-edited header');
  await put(repo, file, edited); const s = await openConflict(repo, file), d = new Draft(s.model.regions);
  assert.equal(d.remaining, 1); const i = s.model.regions.findIndex(r => r.kind === 'conflict'); d.accept(i, 'theirs'); d.mergeClean();
  assert.equal(d.parts.join(''), version('hand-edited header', 'kept manual one', 'right two', 'right clean'));
});

for (const side of ['yours', 'theirs'] as const) test(`preserve CRLF, BOM and ${side === 'yours' ? 'missing' : 'present'} final newline for ${side}`, async t => {
  const repo = await stopped(t, '\uFEFFfirst\nold', '\uFEFFfirst\nleft', '\uFEFFfirst\nright\n', 'merge', '*.txt text eol=crlf\n');
  const s = await openConflict(repo, file), d = new Draft(s.model.regions);
  assert.equal(s.crlf, true); assert.equal(d.remaining, 1); d.accept(s.model.regions.findIndex(r => r.kind === 'conflict'), side);
  await applyConfirmed(s, d.parts, guard);
  const content = side === 'yours' ? '\uFEFFfirst\nleft' : '\uFEFFfirst\nright\n';
  assert.deepEqual(await bytes(repo), Buffer.from(content.replace(/\n/g, '\r\n'))); assert.deepEqual(await repo.runBytes(['cat-file', 'blob', ':' + file]), Buffer.from(content));
});

test('later filesystem edits, changed conflict stages and foreign index locks are never overwritten', async t => {
  const repo = await stopped(t, 'base\n', 'left\n', 'right\n'); let s = await openConflict(repo, file);
  const before = await index(repo), original = await bytes(repo); await put(repo, file, 'later editor save');
  await assert.rejects(applyConfirmed(s, new Draft(s.model.regions).parts, guard), /Working file changed/);
  assert.equal((await bytes(repo)).toString(), 'later editor save'); assert.deepEqual(await index(repo), before);
  await put(repo, file, original); s = await openConflict(repo, file);
  const lock = s.indexFile + '.lock'; await put(repo, '.keep', 'unrelated'); await repo.run(['add', '--', '.keep']);
  const oid = (await repo.run(['hash-object', '-w', '--stdin'], { input: 'new stage 3' })).trim();
  await repo.run(['update-index', '-z', '--index-info'], { input: `100644 ${oid} 3\t${file}\0` }); const changed = await index(repo);
  await assert.rejects(applyConfirmed(s, new Draft(s.model.regions).parts, guard), /index or conflict stages changed/);
  assert.deepEqual(await index(repo), changed); assert.deepEqual(await bytes(repo), original);
  s = await openConflict(repo, file); writeFileSync(lock, 'another git writer', { flag: 'wx' });
  await assert.rejects(applyConfirmed(s, new Draft(s.model.regions).parts, guard), /conflict marker/);
  await assert.rejects(applyConfirmed(s, s.model.regions.map((_, i) => i === 0 ? 'manual resolution' : ''), guard), /index lock/);
  assert.equal(await readFile(lock, 'utf8'), 'another git writer'); assert.deepEqual(await index(repo), changed);
});

test('an editor that becomes unsafe during preparation aborts without writing or staging', async t => {
  const repo = await stopped(t, base, left, right), s = await openConflict(repo, file);
  const before = await bytes(repo), stages = await index(repo);
  await assert.rejects(applyConfirmed(s, new Draft(s.model.regions).parts, () => {
    if (existsSync(s.indexFile + '.lock')) throw new Error('editor is dirty');
  }), /editor is dirty/);
  assert.deepEqual(await bytes(repo), before); assert.deepEqual(await index(repo), stages); assert.equal(existsSync(s.indexFile + '.lock'), false);
});

test('a writer creating the destination during handoff wins; the displaced file is recoverable', async t => {
  const repo = await stopped(t, base, left, right), s = await openConflict(repo, file), stages = await index(repo);
  let raced = false;
  await assert.rejects(applyConfirmed(s, new Draft(s.model.regions).parts, () => {
    if (!existsSync(repo.workPath(file))) { writeFileSync(repo.workPath(file), 'newer result', { flag: 'wx' }); raced = true; }
  }), /preserved at/);
  assert.ok(raced); assert.equal((await bytes(repo)).toString(), 'newer result'); assert.deepEqual(await index(repo), stages);
});

test('binary and delete conflicts are reported without modifying bytes or the index', async t => {
  const binary = await stopped(t, Buffer.from([0, 1]), Buffer.from([0, 2]), Buffer.from([0, 3]));
  const stages = await index(binary), raw = await bytes(binary); await assert.rejects(openConflict(binary, file), /Binary|non-UTF-8/);
  assert.deepEqual(await bytes(binary), raw); assert.deepEqual(await index(binary), stages);
  const deleted = await stopped(t, 'base\n', null, 'changed\n'); const [c] = await conflicts(deleted);
  assert.match(unsupportedStages(c)!, /missing-side|Delete/); const dStages = await index(deleted), survivor = await bytes(deleted);
  await assert.rejects(openConflict(deleted, file), /not supported/); assert.deepEqual(await index(deleted), dStages); assert.deepEqual(await bytes(deleted), survivor);
});

test('symlink index modes are never treated as editable blobs', async t => {
  const repo = await stopped(t, 'base\n', 'left\n', 'right\n'); const [c] = await conflicts(repo);
  await repo.run(['update-index', '-z', '--index-info'], { input: `120000 ${c.stages[3]!.oid} 3\t${file}\0` });
  const before = await index(repo), raw = await bytes(repo); await assert.rejects(openConflict(repo, file), /Symlink/);
  assert.deepEqual(await bytes(repo), raw); assert.deepEqual(await index(repo), before);
});

test('a worktree symlink substituted after preview is never followed', async t => {
  const repo = await stopped(t, base, left, right), s = await openConflict(repo, file), before = await index(repo);
  await put(repo, 'sentinel', 'unchanged'); await unlink(repo.workPath(file));
  try { await symlink(repo.workPath('sentinel'), repo.workPath(file), 'file'); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EPERM') { t.skip('Windows account cannot create file symlinks'); return; } throw e;
  }
  await assert.rejects(applyConfirmed(s, new Draft(s.model.regions).parts, guard), /Symlink/);
  assert.equal(await readFile(repo.workPath('sentinel'), 'utf8'), 'unchanged'); assert.deepEqual(await index(repo), before);
});
