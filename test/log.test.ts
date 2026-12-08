import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { Repo } from '../src/git';
import { fixture, put } from './fixture';
import { anchor, diffSides, graph, page, selectCommit, snapshot } from '../src/log/history';
import { instructions, LogOperations, prepareRebase } from '../src/log/operations';
import { fromHost, fromView, MAX_COMMITS, PAGE } from '../src/log/protocol';
import type { Row, Step } from '../src/log/protocol';
import { EMPTY_FILTERS, MAX_QUERY_PATH, MAX_QUERY_TEXT, localDayStart, validFilters } from '../src/log/filters';
import { shQuote } from '../src/log/editor';

const head = async (r: Repo) => (await r.run(['rev-parse', 'HEAD'])).trim();
const message = async (r: Repo, id: string) => r.run(['show', '-s', '--encoding=UTF-8', '--format=format:%B', id]);
const tree = async (r: Repo) => (await r.run(['ls-tree', '-r', '--name-only', 'HEAD'])).trim().split('\n');
async function commit(r: Repo, name: string, file = 'file', content = name): Promise<string> {
  await put(r, file, content); await r.run(['add', '--', file]); await r.run(['commit', '-q', '--cleanup=verbatim', '-F', '-'], { input: name + '\n' }); return head(r);
}
function follow(rows: Row[], i: number): string[] {
  return rows[i].lines.filter(l => l.kind === 'out').map(edge => {
    let lane = edge.to;
    for (const r of rows.slice(i + 1)) {
      const line = r.lines.find(l => l.kind !== 'out' && l.from === lane);
      assert.ok(line, 'a real parent lane cannot disappear');
      if (line.kind === 'in') { assert.equal(line.to, r.lane); return r.oid; }
      lane = line.to;
    }
    throw new Error('edge never reached a visible parent');
  });
}

test('immutable ref scope, annotated tags, literal UTF-8 body search, pagination and actual graph edges', async t => {
  const r = await fixture(t); assert.deepEqual((await page(r, await snapshot(r), '', '', 0)).commits, []);
  const root = await commit(r, '共同起点', 'base'); await r.run(['branch', 'side']);
  const main = await commit(r, 'main title\n\n房态 [one].*', 'main');
  await r.run(['tag', '-a', 'release', '-m', 'annotated release', main]);
  await r.run(['checkout', '-q', 'side']); const side = await commit(r, 'side title\n\n房态 [one].*', 'side');
  await r.run(['checkout', '-q', 'main']); await r.run(['merge', '--no-ff', '-m', 'merge side', 'side']); const merge = await head(r);
  const s = await snapshot(r); assert.equal(s.refs.find(x => x.name === 'refs/tags/release')?.oid, main);
  const a = await page(r, s, '', '', 0, 2); assert.equal(a.more, true);
  await commit(r, 'later than snapshot', 'later');
  const b = await page(r, s, '', '', 2, 2); assert.equal(b.more, false);
  const rows = graph([...a.commits, ...b.commits]); assert.equal(rows.length, 4); assert.equal(rows[0].oid, merge); assert.equal(rows.at(-1)?.oid, root);
  for (const [i, row] of rows.entries()) assert.deepEqual(follow(rows, i), row.parents);
  assert.equal(new Set(rows[0].lines.filter(l => l.kind === 'out').map(l => l.color)).size, 2);
  for (const [ref, expected] of [['refs/tags/release', main], ['refs/heads/side', side]]) {
    const filtered = await page(r, s, ref, '房态 [ONE].*', 0); assert.deepEqual(filtered.commits.map(c => c.oid), [expected]);
  }
  assert.deepEqual((await page(r, s, 'refs/tags/release', '', 0)).commits.map(c => c.oid), [main, root]);
  const matching = (await page(r, s, '', '[one].*', 0)).commits;
  assert.equal(matching.length, 2); assert.ok(graph(matching, true).every(row => !row.lines.length));
  assert.deepEqual((await page(r, s, '', '[one]wildcard', 0)).commits, []);
  assert.equal((await page(r, await snapshot(r), '', '', 0, 1)).commits[0].subject, 'later than snapshot');
  await assert.rejects(page(r, s, '--all', '', 0), /ref/); await assert.rejects(page(r, s, '', '', MAX_COMMITS)); await assert.rejects(page(r, s, '', '', 0, PAGE + 1));
  const mp = await selectCommit(r, merge), sp = await selectCommit(r, merge, 1);
  assert.deepEqual(mp.detail.files.map(f => f.path), ['side']); assert.deepEqual(sp.detail.files.map(f => f.path), ['main']);
  assert.deepEqual(await diffSides(r, sp, 0), ['', 'main title\n\n房态 [one].*']);
  await assert.rejects(selectCommit(r, merge, 2));
});

test('page cap is explicit in a real history larger than the view limit', async t => {
  const r = await fixture(t); const input: string[] = [];
  for (let i = 1; i <= MAX_COMMITS + 1; i++) input.push(`commit refs/heads/main\nmark :${i}\ncommitter Test <author@example.test> ${i} +0000\ndata 1\nc\n${i > 1 ? `from :${i - 1}\n` : ''}\n`);
  await r.run(['fast-import', '--quiet', '--done'], { input: input.join('') + 'done\n' });
  const result = await page(r, await snapshot(r), 'refs/heads/main', '', MAX_COMMITS - 2);
  assert.equal(result.commits.length, 2); assert.equal(result.more, false); assert.equal(result.capped, true);
});

test('root, rename and deletion diffs use exact immutable blobs, not pathspecs or working files', async t => {
  const r = await fixture(t), from = "商店 [1] '-.txt", to = '改名.txt';
  const root = await commit(r, '原始消息\n\n保留正文', from, 'héllo\n二\n');
  const initial = await selectCommit(r, root); assert.deepEqual(initial.detail.parents, []); assert.equal(initial.detail.message, '原始消息\n\n保留正文\n');
  assert.deepEqual(await diffSides(r, initial, 0), ['', 'héllo\n二\n']);
  await r.run(['mv', '--', from, to]); await r.run(['commit', '-qm', 'rename']);
  const rename = await selectCommit(r, await head(r)); assert.deepEqual(rename.detail.files, [{ path: to, previous: from, status: 'R100' }]);
  await r.run(['rm', '--', to]); await r.run(['commit', '-qm', 'delete']); await put(r, from, 'working tree is irrelevant');
  assert.deepEqual(await diffSides(r, rename, 0), ['héllo\n二\n', 'héllo\n二\n']);
  assert.deepEqual(await diffSides(r, await selectCommit(r, await head(r)), 0), ['héllo\n二\n', '']);
  await put(r, 'binary', Buffer.from([255, 0, 1])); await r.run(['add', 'binary']); await r.run(['commit', '-qm', 'binary']);
  const binary = await selectCommit(r, await head(r)); await assert.rejects(diffSides(r, binary, 0), /Binary/); await assert.rejects(diffSides(r, binary, 1));
  await r.run(['config', 'log.follow', 'true']); // Query the historical name even though it no longer exists on disk.
  const s = await snapshot(r);
  assert.deepEqual((await page(r, s, '', '', 0, PAGE, { ...EMPTY_FILTERS, path: to })).commits.map(c => c.subject), ['delete', 'rename']);
  assert.deepEqual((await page(r, s, '', '', 0, PAGE, { ...EMPTY_FILTERS, path: from })).commits.map(c => c.subject), ['rename', '原始消息']);
});

test('validated commit operations create a branch, cherry-pick and revert; checkout explicitly detaches', async t => {
  const r = await fixture(t), ops = new LogOperations(); const root = await commit(r, 'root', 'base');
  await r.run(['checkout', '-qb', 'side']); const pick = await commit(r, 'change', 'work'); await r.run(['checkout', '-q', 'main']);
  const a = await anchor(r); const branchName = "topic/'safe;$";
  await ops.execute(r, a, { kind: 'branch', oid: pick, name: branchName }); assert.equal((await r.run(['rev-parse', `refs/heads/${branchName}`])).trim(), pick); assert.deepEqual(await anchor(r), a);
  await assert.rejects(ops.execute(r, a, { kind: 'branch', oid: pick, name: '-force' }));
  await commit(r, 'advance main', 'ours'); const expected = await anchor(r);
  await assert.rejects(ops.execute(r, a, { kind: 'checkout', oid: root }), /changed/);
  assert.equal((await ops.execute(r, expected, { kind: 'cherry-pick', oid: pick })).paused, false);
  const copied = await anchor(r); assert.notEqual(copied.head, pick); assert.equal((await r.run(['rev-parse', 'HEAD^'])).trim(), expected.head); assert.equal(await message(r, copied.head), 'change\n');
  assert.equal((await ops.execute(r, copied, { kind: 'revert', oid: copied.head })).paused, false); assert.deepEqual(await tree(r), ['base', 'ours']);
  assert.match(await message(r, await head(r)), /Revert "change"/);
  await ops.execute(r, await anchor(r), { kind: 'checkout', oid: root }); assert.deepEqual(await anchor(r), { branch: '', head: root });
  await assert.rejects(ops.execute(r, await anchor(r), { kind: 'reset', mode: 'hard', oid: pick }), /local branch/);
});
for (const mode of ['soft', 'mixed', 'hard'] as const) test(`reset ${mode} produces the expected HEAD, index and worktree`, async t => {
  const r = await fixture(t), ops = new LogOperations(); const a = await commit(r, 'first'), b = await commit(r, 'second');
  await put(r, 'untracked', 'keep me'); await assert.rejects(ops.execute(r, await anchor(r), { kind: 'reset', mode, oid: a }), /clean/); assert.equal(await head(r), b);
  await fs.unlink(r.workPath('untracked')); await ops.execute(r, await anchor(r), { kind: 'reset', mode, oid: a });
  assert.equal(await head(r), a); assert.equal(await r.run(['show', ':file']), mode === 'soft' ? 'second' : 'first');
  assert.equal(await fs.readFile(r.workPath('file'), 'utf8'), mode === 'hard' ? 'first' : 'second');
});

test('interactive rebase really reorders, squashes, fixes up, rewords and drops; assert messages, tree and parent chain', async t => {
  const r = await fixture(t), ops = new LogOperations(); const base = await commit(r, 'base', 'base');
  const [a, b, c, d, e, f] = await (async () => { const ids: string[] = []; for (const name of ['A', 'B', 'C', 'D', 'E', 'F']) ids.push(await commit(r, name, name)); return ids; })();
  const plan = await prepareRebase(r, a, await anchor(r)); assert.equal(plan.base, base); assert.deepEqual(plan.commits.map(x => x.oid), [a, b, c, d, e, f]);
  const changed = "重写 'quoted' $HOME\n\n# literal, not a comment\n第二行";
  const steps: Step[] = [{ oid: f, verb: 'pick' }, { oid: a, verb: 'pick' }, { oid: b, verb: 'squash' }, { oid: c, verb: 'fixup' }, { oid: d, verb: 'reword', message: changed }, { oid: e, verb: 'drop' }];
  assert.deepEqual((await ops.rebase(r, plan, steps)).paused, false);
  const chain = (await r.run(['rev-list', '--reverse', '--parents', 'HEAD'])).trim().split('\n').map(line => line.split(' '));
  assert.equal(chain.length, 4); assert.deepEqual(chain[0], [base]);
  for (let i = 1; i < chain.length; i++) assert.deepEqual(chain[i].slice(1), [chain[i - 1][0]]);
  assert.deepEqual(await Promise.all(chain.map(x => message(r, x[0]))), ['base\n', 'F\n', 'A\n\nB\n', changed + '\n']);
  assert.deepEqual(await tree(r), ['A', 'B', 'C', 'D', 'F', 'base']);
  assert.deepEqual(await ops.status(r), { label: '' });
});

test('root rebase, safeguards, and real pre-rebase hook veto', async t => {
  const r = await fixture(t), ops = new LogOperations(); const a = await commit(r, 'root', 'a'), b = await commit(r, 'child', 'b');
  const plan = await prepareRebase(r, a, await anchor(r)); assert.equal(plan.base, '');
  const steps: Step[] = [{ oid: a, verb: 'reword', message: 'new root' }, { oid: b, verb: 'fixup' }];
  assert.throws(() => instructions(plan, [{ oid: a, verb: 'drop' }, { oid: b, verb: 'drop' }]));
  assert.throws(() => instructions(plan, [{ oid: a, verb: 'fixup' }, { oid: b, verb: 'pick' }]));
  assert.throws(() => instructions(plan, [{ oid: a, verb: 'pick' }, { oid: a, verb: 'drop' }]));
  const hooks = path.join(r.root, '.git', 'fixture-hooks'); await fs.mkdir(hooks);
  await fs.writeFile(path.join(hooks, 'pre-rebase'), '#!/bin/sh\nexit 17\n', { mode: 0o755 }); await r.run(['config', 'core.hooksPath', hooks]);
  await assert.rejects(ops.rebase(r, plan, steps), /hook/); assert.equal(await head(r), b);
  await fs.unlink(path.join(hooks, 'pre-rebase')); await put(r, 'dirty', 'keep'); await assert.rejects(ops.rebase(r, plan, steps), /clean/);
  await fs.unlink(r.workPath('dirty')); assert.equal((await ops.rebase(r, plan, steps)).paused, false);
  assert.equal((await r.run(['rev-list', '--count', 'HEAD'])).trim(), '1'); assert.equal(await message(r, await head(r)), 'new root\n'); assert.deepEqual(await tree(r), ['a', 'b']);
});

test('rejects off-branch/merged ranges and requires a valid mainline for merge commits', async t => {
  const r = await fixture(t), ops = new LogOperations(); const a = await commit(r, 'root', 'base'); await r.run(['checkout', '-qb', 'side']); const side = await commit(r, 'side', 'side');
  await r.run(['checkout', '-q', 'main']); const main = await commit(r, 'main', 'main'); await assert.rejects(prepareRebase(r, side, await anchor(r)), /first-parent/);
  await r.run(['merge', '--no-ff', '-m', 'merge', 'side']); const merge = await head(r); await assert.rejects(prepareRebase(r, a, await anchor(r)), /linear/);
  await assert.rejects(ops.execute(r, await anchor(r), { kind: 'revert', oid: merge }), /mainline/);
  await ops.execute(r, await anchor(r), { kind: 'revert', oid: merge, mainline: 1 }); assert.equal((await r.run(['rev-parse', 'HEAD^{tree}'])).trim(), (await r.run(['rev-parse', `${main}^{tree}`])).trim());
});

for (const mode of ['continue', 'abort'] as const) test(`rebase conflict ${mode}: only the exact owned todo can resume`, async t => {
  const r = await fixture(t), ops = new LogOperations(); const base = await commit(r, 'base'), a = await commit(r, 'first'), b = await commit(r, 'second');
  const plan = await prepareRebase(r, a, await anchor(r)); const result = await ops.rebase(r, plan, [{ oid: a, verb: 'drop' }, { oid: b, verb: 'reword', message: 'resolved message\n\n内容' }]);
  assert.equal(result.paused, true); const id = (await ops.status(r)).id; assert.ok(id); assert.equal((await new LogOperations().status(r)).id, undefined);
  await assert.rejects(ops.recover(r, id, 'continue'), /Resolve and stage/);
  if (mode === 'abort') {
    const todo = path.join(r.root, '.git', 'rebase-merge', 'git-rebase-todo'); const before = await fs.readFile(todo);
    // An otherwise valid operation no longer belongs to us if someone edits its executable plan.
    await fs.appendFile(todo, '\nbreak\n'); assert.equal((await ops.status(r)).id, undefined); await assert.rejects(ops.recover(r, id, 'continue'), /instruction/); await fs.writeFile(todo, before);
    const detached = await head(r); await r.run(['update-ref', '--no-deref', 'HEAD', a, detached]);
    assert.equal((await ops.status(r)).id, undefined); await assert.rejects(ops.recover(r, id, 'continue'), /HEAD changed/);
    await r.run(['update-ref', '--no-deref', 'HEAD', detached, a]);
  } else { await put(r, 'file', 'resolved'); await r.run(['add', '--', 'file']); }
  assert.equal((await ops.recover(r, id, mode)).paused, false); assert.deepEqual(await ops.status(r), { label: '' });
  const final = await anchor(r); assert.equal(final.branch, 'refs/heads/main');
  if (mode === 'abort') { assert.equal(final.head, b); assert.equal(await r.run(['show', 'HEAD:file']), 'second'); }
  else { assert.equal((await r.run(['rev-parse', 'HEAD^'])).trim(), base); assert.equal(await message(r, final.head), 'resolved message\n\n内容\n'); assert.equal(await r.run(['show', 'HEAD:file']), 'resolved'); }
});

for (const kind of ['cherry-pick', 'revert'] as const) test(`${kind} conflict is verifiable, resumable, and cannot be adopted by another session`, async t => {
  const r = await fixture(t), ops = new LogOperations(); await commit(r, 'base'); await r.run(['checkout', '-qb', 'side']); const target = await commit(r, 'side');
  await r.run(['checkout', '-q', 'main']); const ours = await commit(r, 'ours');
  const outcome = await ops.execute(r, await anchor(r), { kind, oid: target }); assert.equal(outcome.paused, true);
  const s = await ops.status(r); assert.ok(s.id); await assert.rejects(new LogOperations().recover(r, s.id, 'abort')); await assert.rejects(ops.recover(r, s.id, 'continue'), /stage/);
  await put(r, 'file', 'resolved'); await r.run(['add', '--', 'file']); assert.equal((await ops.recover(r, s.id, 'continue')).paused, false);
  assert.equal((await r.run(['rev-parse', 'HEAD^'])).trim(), ours); assert.equal(await r.run(['show', 'HEAD:file']), 'resolved'); assert.deepEqual(await ops.status(r), { label: '' });
});

test('Log query boundaries reject malformed dates and non-normal paths without normalizing literal data', () => {
  const id = 'a'.repeat(40), good = { ...EMPTY_FILTERS, author: '余 A[.*+]', path: '-dir/ :(glob)[x]* ', since: '2024-02-29', until: '2024-02-29' };
  const request = { type: 'query', rev: 2, ref: '', search: '--all' };
  const reply = { type: 'state', rev: 2, repo: 'fixture', head: id, branch: '', refs: [], ref: '', search: '', rows: [], more: false, capped: false, recovery: { label: '' } };
  for (const f of [good, EMPTY_FILTERS, { ...good, path: ':(exclude)name' }, { ...good, path: '--all' }]) {
    assert.ok(validFilters(f)); assert.ok(fromView({ ...request, filters: f })); assert.ok(fromHost({ ...reply, filters: f }));
  }
  assert.ok(fromView(request), 'old ref/message query means no additional filters'); assert.ok(!fromHost(reply), 'a state always declares its applied filters');
  for (const filters of [null, [], {}, { ...good, since: undefined }, { ...good, rawArgs: [] }, { ...good, since: '2023-02-29' }, { ...good, until: '2024-02-28' },
    { ...good, until: '2024-2-29' }, { ...good, since: '0000-01-01' }, { ...good, until: 'yesterday' }, { ...good, author: ['me'] },
    { ...good, author: 'name\nnext' }, { ...good, author: 'a'.repeat(MAX_QUERY_TEXT + 1) }, ...[
      '/absolute', 'c:relative', 'D:/absolute', '\\\\server\\share', 'a\\b', './a', 'a/../b', '..', '.', 'a//b', 'a/', 'a/.GiT/index', 'zero\0byte', 'new\nline', 'x'.repeat(MAX_QUERY_PATH + 1)
    ].map(path => ({ ...good, path }))]) {
    assert.ok(!validFilters(filters)); assert.ok(!fromView({ ...request, filters })); assert.ok(!fromHost({ ...reply, filters }));
  }
  assert.ok(!fromView({ ...request, author: 7 }), 'misspelled or misplaced filters must not silently broaden a query');
  assert.ok(fromView({ type: 'copyRevision', rev: 1, oid: id })); assert.ok(!fromView({ type: 'copyRevision', rev: 1, oid: 'HEAD' }));
  assert.throws(() => localDayStart('2024-02-30'));
});

test('structured request boundary rejects arbitrary commands, paths, IDs, and plans', () => {
  const id = 'a'.repeat(40), token = 'd'.repeat(32);
  assert.ok(fromView({ type: 'act', rev: 1, oid: id, action: 'reset-soft' }));
  assert.ok(!fromView({ type: 'act', rev: 1, oid: id, action: 'exec' })); assert.ok(!fromView({ type: 'act', rev: 1, oid: 'HEAD^', action: 'checkout' }));
  assert.ok(!fromView({ type: 'diff', rev: 1, oid: id, parent: 0, file: '../secrets' })); assert.ok(!fromView({ type: 'query', rev: 1, ref: '--all', search: '' }));
  assert.ok(!fromView({ type: 'apply', rev: 0, token, steps: [{ oid: id, verb: 'exec', message: 'anything' }] }));
  assert.ok(!fromView({ type: 'apply', rev: 0, token, steps: [{ oid: id, verb: 'reword', message: 'x\0' }] }));
  assert.ok(!fromHost({ type: 'detail', rev: 1, detail: { oid: id, files: [] } }));
  assert.equal(shQuote("C:/spaces and 'quote'/node"), "'C:/spaces and '\\''quote'\\''/node'");
});
