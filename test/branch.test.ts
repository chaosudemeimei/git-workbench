import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { compileFunction } from 'node:vm';
import type { Host } from '../src/host';
import { Repo } from '../src/git';
import { anchor } from '../src/log/history';
import { guardBuffers } from '../src/branch/buffers';
import { compare, comparisonSides } from '../src/branch/compare';
import { changeBranch, updateProject, type Approval, type Controls } from '../src/branch/operations';
import { current, inProgress, pinRepository, readBranches, recovery, selected } from '../src/branch/refs';
import { fixture, put } from './fixture';

const ref = (name: string) => `refs/heads/${name}`;
const oid = async (r: Repo, name = 'HEAD') => (await r.run(['rev-parse', '--verify', '--end-of-options', name])).trim();
const parents = async (r: Repo) => (await r.run(['show', '-s', '--format=%P', 'HEAD'])).trim().split(' ');
async function commit(r: Repo, subject: string, file = 'shared', data = subject) {
  await put(r, file, data); await r.run(['add', '--', file]); await r.run(['commit', '-qm', subject]); return oid(r);
}
async function hook(r: Repo, name: string, body: string): Promise<void> {
  const dir = path.join(r.root, '.git', 'test-hooks'); await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, name), '#!/bin/sh\n' + body + '\n', { mode: 0o755 }); await r.run(['config', 'core.hooksPath', dir]);
}
class Dialogs implements Controls {
  prompts: Approval[] = []; writes = 0; refreshes = 0;
  guard = () => {}; beforeWrite = async () => {}; afterWrite = async () => {};
  constructor(readonly repo: Repo, readonly answer: (p: Approval) => boolean | Promise<boolean> = () => true) {}
  async confirm(p: Approval) { this.prompts.push(p); return this.answer(p); }
  async write(repo: Repo, job: () => Promise<void>) { assert.equal(repo, this.repo); this.writes++; await this.beforeWrite(); await job(); await this.afterWrite(); }
  refresh() { this.refreshes++; }
}

test('enumerates direct local/remote commit refs, keeps current identity, confirms create and switch, never guesses refs', async t => {
  const r = await fixture(t); let s = await readBranches(r);
  assert.equal(current(s), 'main (unborn)'); await assert.rejects(changeBranch(s, { kind: 'create', name: 'new' }, new Dialogs(r)), /initial commit/);
  const base = await commit(r, 'base'), other = "topic/'literal;$";
  await r.run(['branch', other]); const main = await commit(r, 'main tip');
  await r.run(['update-ref', 'refs/remotes/origin/topic', base]); await r.run(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/topic']);
  await r.run(['tag', 'only-a-tag', base]); s = await readBranches(r);
  assert.deepEqual([s.branch, s.head], [ref('main'), main]);
  assert.deepEqual(s.refs.map(b => [b.kind, b.name, b.oid]), [['local', 'main', main], ['local', other, base], ['remote', 'origin/topic', base]]);
  const no = new Dialogs(r, () => false);
  await changeBranch(s, { kind: 'switch', ref: ref(other) }, no); await changeBranch(s, { kind: 'create', name: 'never-created' }, no);
  assert.equal(no.writes, 0); assert.equal(no.prompts.length, 2); assert.ok(no.prompts.every(p => p.detail.includes(r.root)));
  assert.equal((await anchor(r)).head, main); assert.ok(!(await readBranches(r)).refs.some(b => b.name === 'never-created'));
  const yes = new Dialogs(r);
  for (const value of ['--detach', 'HEAD^', 'refs/tags/only-a-tag', 'refs/remotes/origin/HEAD', 'refs/heads/missing']) {
    await assert.rejects(changeBranch(s, { kind: 'merge', ref: value }, yes), /advertised/);
  }
  await assert.rejects(changeBranch(s, { kind: 'switch', ref: 'refs/remotes/origin/topic' }, yes), /local branch/);
  for (const name of ['-C', '@{-1}', '@', 'HEAD', 'bad..name', 'main']) await assert.rejects(changeBranch(s, { kind: 'create', name }, yes), /Invalid|already exists/);
  assert.equal(yes.prompts.length, 0);
  await changeBranch(s, { kind: 'switch', ref: ref(other) }, yes); assert.deepEqual(await anchor(r), { head: base, branch: ref(other) });
  const name = "work/another'$;"; await changeBranch(await readBranches(r), { kind: 'create', name }, yes);
  assert.deepEqual(await anchor(r), { head: base, branch: ref(name) }); assert.equal(await oid(r, ref('main')), main);
  await r.run(['tag', 'main', base]); await assert.rejects(changeBranch(await readBranches(r), { kind: 'switch', ref: ref('main') }, yes), /ambiguous/);
  await r.run(['switch', '-q', '--detach', main]); const detached = await readBranches(r); assert.match(current(detached), /detached HEAD/);
  await assert.rejects(changeBranch(detached, { kind: 'rebase', ref: ref(other) }, yes), /local branch/);
  await changeBranch(detached, { kind: 'create', name: 'rescued' }, yes); assert.deepEqual(await anchor(r), { head: main, branch: ref('rescued') });
});

test('compares divergent commit tips and reads immutable A/D/M/R blobs in the displayed left/right order', async t => {
  const r = await fixture(t), before = "dir/旧 [1] '-.txt", after = '改名.txt';
  await put(r, before, 'rename only\n'); await r.run(['add', '--', before]); await commit(r, 'base');
  await r.run(['switch', '-qc', 'topic']); await r.run(['mv', '--', before, after]); await commit(r, 'right edit', 'shared', 'right\n');
  await put(r, 'binary', Buffer.from([0, 65])); await r.run(['add', '--', 'binary']); const right = await commit(r, 'right only', 'new', 'new data');
  await r.run(['switch', '-q', 'main']); await commit(r, 'left edit', 'shared', 'left\n'); const left = await commit(r, 'left only', 'old', 'old data');
  await r.run(['update-ref', 'refs/remotes/origin/topic', right]); const s = await readBranches(r);
  const c = await compare(s, 'refs/remotes/origin/topic'); assert.deepEqual([c.left, c.right], [left, right]);
  assert.deepEqual(c.changes.map(f => [f.status, f.before, f.after]).sort(), [['A', 'binary', 'binary'], ['A', 'new', 'new'], ['D', 'old', 'old'], ['M', 'shared', 'shared'], ['R100', before, after]].sort());
  await r.run(['update-ref', 'refs/remotes/origin/topic', left, right]); await put(r, 'shared', 'not either side'); await r.run(['add', '--', 'shared']);
  const sides = (name: string) => comparisonSides(c, c.changes.findIndex(f => f.after === name));
  assert.deepEqual(await sides('shared'), ['left\n', 'right\n']); assert.deepEqual(await sides(after), ['rename only\n', 'rename only\n']);
  assert.deepEqual(await sides('old'), ['old data', '']); assert.deepEqual(await sides('new'), ['', 'new data']);
  await assert.rejects(sides('binary'), /Binary/); await assert.rejects(comparisonSides(c, -1), /Select a file/); await assert.rejects(compare(s, '--all'), /advertised/);
});

async function fork(t: TestContext, conflict = false) {
  const r = await fixture(t), base = await commit(r, 'base'); await r.run(['switch', '-qc', 'topic']);
  const theirs = await commit(r, 'topic change', conflict ? 'shared' : 'theirs'); await r.run(['switch', '-q', 'main']);
  const ours = await commit(r, 'main change', conflict ? 'shared' : 'ours'); return { r, base, ours, theirs };
}
test('merge incorporates exactly the selected remote commit into the current local branch', async t => {
  const { r, ours, theirs } = await fork(t); await r.run(['switch', '-qc', 'work=literal']); await r.run(['update-ref', 'refs/remotes/team/main', theirs]);
  await hook(r, 'pre-merge-commit', 'echo checked > "$(git rev-parse --git-path merge-hook-seen)"');
  await r.run(['config', 'branch.work=literal.mergeOptions', '--squash --no-verify']);
  const s = await readBranches(r), ui = new Dialogs(r);
  await changeBranch(s, { kind: 'merge', ref: 'refs/remotes/team/main' }, ui);
  assert.deepEqual(await parents(r), [ours, theirs]); assert.equal((await anchor(r)).branch, ref('work=literal')); assert.equal(await oid(r, ref('main')), ours); assert.equal(await oid(r, 'refs/remotes/team/main'), theirs);
  assert.equal(await fs.readFile(path.join(r.root, '.git', 'merge-hook-seen'), 'utf8'), 'checked\n');
  assert.equal(await r.run(['show', 'HEAD:theirs']), 'topic change'); assert.equal(ui.prompts[0].button, 'Merge'); assert.equal(ui.refreshes, 1);
});
test('rebase honors hook veto, moves only current, retains other branch tips and unrelated ignored files', async t => {
  const { r, ours, theirs } = await fork(t); await r.run(['branch', 'keep-original', ours]);
  await r.run(['config', 'rebase.updateRefs', 'true']); await r.run(['config', 'rebase.autoStash', 'true']);
  await fs.appendFile(path.join(r.root, '.git', 'info', 'exclude'), '\ncache/\n'); await put(r, 'cache/local-only', 'keep');
  await hook(r, 'pre-rebase', 'echo "veto from fixture hook" >&2; exit 19');
  const s = await readBranches(r), op = { kind: 'rebase', ref: ref('topic') } as const, ui = new Dialogs(r);
  await assert.rejects(changeBranch(s, op, ui), /hook/); assert.deepEqual(await anchor(r), { head: ours, branch: ref('main') });
  await fs.unlink(path.join(r.root, '.git', 'test-hooks', 'pre-rebase')); await changeBranch(s, op, ui);
  assert.equal((await anchor(r)).branch, ref('main')); assert.notEqual(await oid(r), ours); assert.deepEqual(await parents(r), [theirs]);
  assert.equal(await oid(r, ref('keep-original')), ours); assert.equal(await oid(r, ref('topic')), theirs); assert.equal(await r.run(['show', 'HEAD:ours']), 'main change');
  assert.equal(await fs.readFile(r.workPath('cache/local-only'), 'utf8'), 'keep'); assert.equal(ui.refreshes, 2);
});
for (const kind of ['merge', 'rebase'] as const) test(`${kind} conflicts refresh, expose recovery steps, and block new mutations`, async t => {
  const { r } = await fork(t, true), s = await readBranches(r), ui = new Dialogs(r);
  await assert.rejects(changeBranch(s, { kind, ref: ref('topic') }, ui)); assert.equal(ui.refreshes, 1);
  assert.ok((await r.run(['ls-files', '--unmerged'])).includes('shared')); assert.equal(await inProgress(r), kind);
  const live = await readBranches(r); assert.equal(live.operation, kind);
  const help = recovery(kind); assert.ok(help.includes('Resolve Conflicts') && help.includes(`git ${kind} --continue`) && help.includes(`git ${kind} --abort`));
  await assert.rejects(changeBranch(live, { kind: 'create', name: 'no' }, ui), /in progress/); await assert.rejects(updateProject(live, ui), /in progress/);
  assert.equal(ui.prompts.length, 1); assert.equal(await inProgress(r), kind);
});

const stashes = async (r: Repo) => (await r.run(['stash', 'list', '--format=%H'])).split('\n').filter(Boolean).length;
const exclude = (r: Repo, rules: string) => fs.writeFile(path.join(r.root, '.git', 'info', 'exclude'), rules);
test('hidden, untracked and ignored files that an operation would overwrite stop it before anything changes', async t => {
  const { r, ours } = await fork(t), ui = new Dialogs(r), op = { kind: 'rebase', ref: ref('topic') } as const;
  await r.run(['update-index', '--assume-unchanged', '--', 'shared']); await put(r, 'shared', 'hidden edit');
  assert.equal(await r.run(['status', '--porcelain']), ''); await assert.rejects(changeBranch(await readBranches(r), op, ui), /assume-unchanged/);
  assert.equal(await fs.readFile(r.workPath('shared'), 'utf8'), 'hidden edit'); await r.run(['update-index', '--no-assume-unchanged', '--', 'shared']); await r.run(['restore', '--', 'shared']);
  // 'theirs' is created by topic. An untracked draft at that path must never be overwritten.
  await put(r, 'theirs', 'my untracked draft');
  for (const kind of ['rebase', 'merge', 'switch'] as const) await assert.rejects(changeBranch(await readBranches(r), { kind, ref: ref('topic') }, ui), /untracked file.*theirs/);
  assert.equal(await fs.readFile(r.workPath('theirs'), 'utf8'), 'my untracked draft');
  await exclude(r, 'theirs\n'); await put(r, 'theirs', 'ignored but valuable');
  await assert.rejects(changeBranch(await readBranches(r), op, ui), /ignored/);
  for (const kind of ['switch', 'merge'] as const) await assert.rejects(changeBranch(await readBranches(r), { kind, ref: ref('topic') }, ui));
  assert.equal(await fs.readFile(r.workPath('theirs'), 'utf8'), 'ignored but valuable'); assert.equal(await oid(r), ours); assert.equal(ui.prompts.length, 0);
});
test('unrelated local changes stay in place; tracked changes Git must move are autostashed and re-applied', async t => {
  const { r, ours, theirs } = await fork(t);
  // Switch keeps an unrelated edit, and refuses (before any change) when the target would overwrite an edited file.
  await put(r, 'shared', 'unrelated edit'); await put(r, 'notes.txt', 'untracked notes');
  const sw = new Dialogs(r); await changeBranch(await readBranches(r), { kind: 'switch', ref: ref('topic') }, sw);
  assert.deepEqual(await anchor(r), { head: theirs, branch: ref('topic') }); assert.match(sw.prompts[0].detail, /stay as they are/);
  assert.equal(await fs.readFile(r.workPath('shared'), 'utf8'), 'unrelated edit'); assert.equal(await fs.readFile(r.workPath('notes.txt'), 'utf8'), 'untracked notes');
  await r.run(['switch', '-q', 'main']); await put(r, 'ours', 'edited on main');
  await assert.rejects(changeBranch(await readBranches(r), { kind: 'switch', ref: ref('topic') }, sw), /would overwrite your local changes in ours/);
  assert.equal(await fs.readFile(r.workPath('ours'), 'utf8'), 'edited on main'); await r.run(['restore', '--', 'ours']);
  // Merge: an unstaged unrelated edit needs no stash and is not committed.
  const mergeUi = new Dialogs(r); await changeBranch(await readBranches(r), { kind: 'merge', ref: ref('topic') }, mergeUi);
  assert.deepEqual(await parents(r), [ours, theirs]); assert.doesNotMatch(mergeUi.prompts[0].detail, /autostash/);
  assert.equal(await r.run(['show', 'HEAD:shared']), 'base'); assert.equal(await fs.readFile(r.workPath('shared'), 'utf8'), 'unrelated edit');
  assert.equal(await stashes(r), 0);
});
test('rebase and a merge with staged work autostash, keep every byte of local work, and leave no stash behind', async t => {
  const { r, theirs } = await fork(t);
  await put(r, 'shared', 'staged edit'); await r.run(['add', '--', 'shared']); await put(r, 'notes.txt', 'untracked notes');
  const rebaseUi = new Dialogs(r); const done = await changeBranch(await readBranches(r), { kind: 'rebase', ref: ref('topic') }, rebaseUi);
  assert.match(rebaseUi.prompts[0].detail, /autostash/); assert.match(done!, /re-applied/); assert.deepEqual(await parents(r), [theirs]);
  assert.equal(await fs.readFile(r.workPath('shared'), 'utf8'), 'staged edit'); assert.equal(await fs.readFile(r.workPath('notes.txt'), 'utf8'), 'untracked notes');
  assert.equal(await r.run(['show', 'HEAD:shared']), 'base'); assert.equal(await stashes(r), 0);
  const fresh = await fork(t); await put(fresh.r, 'shared', 'staged edit'); await fresh.r.run(['add', '--', 'shared']);
  const mergeUi = new Dialogs(fresh.r); assert.match((await changeBranch(await readBranches(fresh.r), { kind: 'merge', ref: ref('topic') }, mergeUi))!, /re-applied/);
  assert.match(mergeUi.prompts[0].detail, /autostash/); assert.deepEqual(await parents(fresh.r), [fresh.ours, fresh.theirs]);
  assert.equal(await fresh.r.run(['show', 'HEAD:shared']), 'base', 'staged work must not leak into the merge commit');
  assert.equal(await fs.readFile(fresh.r.workPath('shared'), 'utf8'), 'staged edit'); assert.equal(await stashes(fresh.r), 0);
});
test('rebase protects an ignored file that an intermediate replay, but neither tip tree, would introduce', async t => {
  const { r, ours } = await fork(t); await commit(r, 'temporarily tracked', 'transient', 'committed content');
  await r.run(['rm', '--', 'transient']); await r.run(['commit', '-qm', 'remove transient']);
  await fs.appendFile(path.join(r.root, '.git', 'info', 'exclude'), '\ntransient\n'); await put(r, 'transient', 'private draft');
  const s = await readBranches(r), ui = new Dialogs(r); assert.notEqual(s.head, ours);
  await assert.rejects(changeBranch(s, { kind: 'rebase', ref: ref('topic') }, ui), /ignored file/);
  assert.equal(ui.prompts.length, 0); assert.equal(await oid(r), s.head); assert.equal(await fs.readFile(r.workPath('transient'), 'utf8'), 'private draft');
});
test('after approval and writer queuing, rechecks selected ref, current branch/commit, dirty paths and create collisions', async t => {
  const { r, base, ours, theirs } = await fork(t), s = await readBranches(r), op = { kind: 'merge', ref: ref('topic') } as const;
  const moved = new Dialogs(r); moved.beforeWrite = async () => { await r.run(['update-ref', ref('topic'), base, theirs]); };
  await assert.rejects(changeBranch(s, op, moved), /Selected branch changed/); assert.equal(await oid(r), ours); await r.run(['update-ref', ref('topic'), theirs, base]);
  const switched = new Dialogs(r, async () => { await r.run(['switch', '-qc', 'same-commit']); return true; });
  await assert.rejects(changeBranch(s, op, switched), /current branch changed/); assert.deepEqual(await anchor(r), { head: ours, branch: ref('same-commit') }); await r.run(['switch', '-q', 'main']);
  // A file created during the confirmation at a path the merge needs is re-checked inside the write gate.
  const dirty = new Dialogs(r); dirty.beforeWrite = () => put(r, 'theirs', 'outside draft'); await assert.rejects(changeBranch(s, op, dirty), /untracked file/);
  assert.equal(await fs.readFile(r.workPath('theirs'), 'utf8'), 'outside draft'); assert.equal(await oid(r), ours); await fs.unlink(r.workPath('theirs'));
  // An edit that newly needs an autostash after approval needs a fresh review.
  const staged = new Dialogs(r); staged.beforeWrite = async () => { await put(r, 'shared', 'staged during dialog'); await r.run(['add', '--', 'shared']); };
  await assert.rejects(changeBranch(s, op, staged), /changed while the confirmation was open/); assert.equal(await oid(r), ours);
  await r.run(['restore', '--source=HEAD', '--staged', '--worktree', '--', 'shared']);
  const collision = new Dialogs(r, async () => { await r.run(['branch', 'raced', base]); return true; });
  await assert.rejects(changeBranch(s, { kind: 'create', name: 'raced' }, collision), /already exists/); assert.equal(await oid(r, ref('raced')), base);
  const advanced = new Dialogs(r, async () => { await commit(r, 'external advance'); return true; }); await assert.rejects(changeBranch(s, op, advanced), /HEAD or current branch changed/);
  assert.deepEqual(await parents(r), [ours]); assert.equal(await oid(r, ref('topic')), theirs);
});
test('a newly dirty buffer or repository switch (including switching away and back) invalidates the queued write', async t => {
  const { r, ours } = await fork(t), other = await fixture(t), s = await readBranches(r), op = { kind: 'merge', ref: ref('topic') } as const;
  let dirty: string[] = [other.workPath('unrelated'), r.root + '-sibling/draft'];
  guardBuffers(r.root, dirty); const blocked = new Dialogs(r); blocked.guard = () => guardBuffers(r.root, dirty);
  blocked.beforeWrite = async () => { dirty = [r.workPath('new/unsaved.txt')]; };
  await assert.rejects(changeBranch(s, op, blocked), /unsaved editor/); assert.equal(await oid(r), ours);
  let notify = () => {}, disposed = false;
  const host = { repo: r, onDidChange: (listen: () => void) => { notify = listen; return { dispose: () => { disposed = true; } }; } };
  const pin = pinRepository(host, r), stale = new Dialogs(r); stale.guard = pin.check;
  stale.beforeWrite = async () => { host.repo = other; notify(); host.repo = r; notify(); };
  await assert.rejects(changeBranch(s, op, stale), /active repository changed/); assert.equal(await oid(r), ours); assert.equal((await anchor(other)).head, '');
  pin.dispose(); assert.ok(disposed);
});

/** A publisher and a client with different branch names. Every transport is a
 * local path inside fixture(t); even advancing the bare upstream uses no push. */
async function upstream(t: TestContext) {
  const publisher = await fixture(t), root = await fixture(t), r = await fixture(t);
  const bare = new Repo(path.join(root.root, 'server.git')), base = await commit(publisher, 'initial upstream');
  await root.run(['clone', '-q', '--bare', '--no-local', '--', publisher.root, bare.root]);
  await r.run(['remote', 'add', 'team', bare.root]); await r.run(['fetch', '-q', 'team']); await r.run(['switch', '-qc', 'client', '--track', 'team/main']);
  const tip = await commit(publisher, 'published change', 'incoming'); await publisher.run(['branch', 'other']); await publisher.run(['tag', 'unrequested-tag']);
  await bare.run(['fetch', '-q', '--no-tags', '--', publisher.root, 'refs/heads/main:refs/heads/main', 'refs/heads/other:refs/heads/other', 'refs/tags/unrequested-tag:refs/tags/unrequested-tag']);
  return { r, bare, base, tip, tracking: 'refs/remotes/team/main' };
}
test('Update fetches only the configured local bare upstream, asks twice, and fast-forwards to exactly the approved commit', async t => {
  const { r, bare, base, tip, tracking } = await upstream(t), s = await readBranches(r);
  assert.equal(s.branch, ref('client')); assert.deepEqual(selected(s, s.branch).upstream, { ref: tracking, remote: 'team', source: ref('main') });
  const stopped = new Dialogs(r, () => false); await updateProject(s, stopped); assert.equal(stopped.writes, 0); assert.equal(await oid(r, tracking), base);
  const fetchOnly = new Dialogs(r, p => p.button === 'Fetch Upstream'); assert.match((await updateProject(s, fetchOnly))!, /not moved/);
  assert.deepEqual(fetchOnly.prompts.map(p => p.button), ['Fetch Upstream', 'Fast-Forward']); assert.equal(await oid(r, tracking), tip); assert.equal(await oid(r), base);
  await r.run(['config', 'branch.client.mergeOptions', '--no-ff']); await hook(r, 'post-merge', 'git rev-parse HEAD > "$(git rev-parse --git-path updated-tip)"');
  const yes = new Dialogs(r); assert.match((await updateProject(await readBranches(r), yes))!, /Fast-forwarded/);
  assert.deepEqual(yes.prompts.map(p => p.button), ['Fetch Upstream', 'Fast-Forward']); assert.ok(yes.prompts[1].detail.includes(tip.slice(0, 12)) && yes.prompts[1].detail.includes(base.slice(0, 12)));
  assert.deepEqual(await anchor(r), { head: tip, branch: ref('client') }); assert.deepEqual(await parents(r), [base]); assert.equal(await fs.readFile(r.workPath('incoming'), 'utf8'), 'published change');
  assert.equal((await fs.readFile(path.join(r.root, '.git', 'updated-tip'), 'utf8')).trim(), tip); assert.equal(await oid(bare, ref('main')), tip);
  assert.ok(!(await readBranches(r)).refs.some(b => b.name === 'team/other')); assert.equal(await r.run(['tag', '--list']), ''); assert.equal(yes.refreshes, 2);
  const equal = new Dialogs(r); assert.match((await updateProject(await readBranches(r), equal))!, /already contains/); assert.deepEqual(equal.prompts.map(p => p.button), ['Fetch Upstream']);
});
test('Update rejects divergence, reconfigured upstream and changes to the fetched tracking ref', async t => {
  const { r, base, tip, tracking } = await upstream(t); const s = await readBranches(r);
  const wrongRemote = new Dialogs(r, async () => { await r.run(['config', 'branch.client.merge', ref('other')]); return true; });
  await assert.rejects(updateProject(s, wrongRemote), /upstream/i); assert.equal(await oid(r, tracking), base); await r.run(['config', 'branch.client.merge', ref('main')]);
  const race = new Dialogs(r); race.afterWrite = async () => { await r.run(['update-ref', tracking, base, tip]); };
  await assert.rejects(updateProject(s, race), /Selected branch changed/); assert.equal(await oid(r), base); assert.equal(race.prompts.length, 1);
  const changed = new Dialogs(r, async p => { if (p.button === 'Fast-Forward') await r.run(['update-ref', tracking, base, tip]); return true; });
  await assert.rejects(updateProject(s, changed), /Selected branch changed/); assert.equal(await oid(r), base);
  const ours = await commit(r, 'diverged client', 'ours'), divergent = new Dialogs(r);
  await assert.rejects(updateProject(await readBranches(r), divergent), /diverged/); assert.deepEqual(divergent.prompts.map(p => p.button), ['Fetch Upstream']);
  assert.deepEqual(await anchor(r), { head: ours, branch: ref('client') }); assert.equal(await oid(r, tracking), tip); assert.equal(await inProgress(r), undefined);
});
test('Update Project with local changes: unrelated work stays, staged state included; an untracked file in the way stops it', async t => {
  const { r, tip } = await upstream(t);
  await put(r, 'shared', 'local staged'); await r.run(['add', '--', 'shared']); await put(r, 'scratch.txt', 'untracked scratch');
  const ui = new Dialogs(r); assert.match((await updateProject(await readBranches(r), ui))!, /Fast-forwarded/);
  assert.match(ui.prompts[1].detail, /stay as they are/); assert.equal(await oid(r), tip);
  assert.equal((await r.run(['diff', '--cached', '--name-only'])).trim(), 'shared', 'staged work is still staged');
  assert.equal(await fs.readFile(r.workPath('shared'), 'utf8'), 'local staged'); assert.equal(await fs.readFile(r.workPath('scratch.txt'), 'utf8'), 'untracked scratch');
  assert.equal(await stashes(r), 0);
  const blocked = await upstream(t); await put(blocked.r, 'incoming', 'my own file');
  await assert.rejects(updateProject(await readBranches(blocked.r), new Dialogs(blocked.r)), /untracked file.*incoming/);
  assert.equal(await oid(blocked.r), blocked.base); assert.equal(await fs.readFile(blocked.r.workPath('incoming'), 'utf8'), 'my own file');
});
test('Update Project re-applies an edit to a file the update changes, and keeps a conflicting one safe in the stash', async t => {
  async function setup(local: string) {
    const r = await fixture(t); await commit(r, 'base', 'lines', 'one\ntwo\nthree\n');
    await r.run(['switch', '-qc', 'source']); const next = await commit(r, 'upstream edit', 'lines', 'ONE\ntwo\nthree\n');
    await r.run(['switch', '-q', 'main']); await r.run(['branch', '--set-upstream-to=source', 'main']); await put(r, 'lines', local); return { r, next };
  }
  const clean = await setup('one\ntwo\nTHREE local\n'), ui = new Dialogs(clean.r);
  assert.match((await updateProject(await readBranches(clean.r), ui))!, /re-applied/); assert.match(ui.prompts[0].detail, /autostash/);
  assert.equal(await oid(clean.r), clean.next); assert.equal(await fs.readFile(clean.r.workPath('lines'), 'utf8'), 'ONE\ntwo\nTHREE local\n'); assert.equal(await stashes(clean.r), 0);
  const clash = await setup('one LOCAL\ntwo\nthree\n'), report = await updateProject(await readBranches(clash.r), new Dialogs(clash.r));
  assert.equal(await oid(clash.r), clash.next); assert.match(report!, /kept in the stash/);
  assert.equal(await stashes(clash.r), 1); assert.match(await clash.r.run(['show', 'stash@{0}:lines']), /one LOCAL/, 'the local edit is preserved byte for byte');
});
test('Update rejects missing upstream and detached HEAD; an expressly configured local branch needs no fetch', async t => {
  const r = await fixture(t), base = await commit(r, 'base'), ui = new Dialogs(r);
  await assert.rejects(updateProject(await readBranches(r), ui), /No upstream/);
  await r.run(['switch', '-qc', 'source']); const next = await commit(r, 'next'); await r.run(['switch', '-q', 'main']);
  await r.run(['branch', '--set-upstream-to=source', 'main']); assert.match((await updateProject(await readBranches(r), ui))!, /Fast-forwarded/);
  assert.deepEqual(ui.prompts.map(p => p.button), ['Fast-Forward']); assert.deepEqual(await anchor(r), { head: next, branch: ref('main') });
  await r.run(['switch', '-q', '--detach', base]); await assert.rejects(updateProject(await readBranches(r), ui), /local branch/);
});

// Exercise the actual registered handlers without a desktop or a global module-loader patch.
test('native command wiring: status item, branch tags, read-only diff sides, local menu and conflict handoff', { timeout: 30000 }, async t => {
  const { r, ours, theirs } = await fork(t, true); await r.run(['update-ref', 'refs/remotes/team/topic', theirs]);
  type Choice = { label: string; description?: string; value: unknown };
  const steps: ((rows: Choice[]) => Choice | undefined)[] = [], commands = new Map<string, () => Promise<void>>();
  const calls: { id: string; args: unknown[] }[] = [], errors: string[] = [], notices: string[] = [];
  const dirty: { uri: { scheme: string; fsPath: string }; isClosed: boolean; isDirty: boolean }[] = [];
  const subscriptions: { dispose(): void }[] = [], listeners = new Set<() => void>();
  let shown!: () => void; const ready = new Promise<void>(resolve => { shown = resolve; });
  const status = { text: '', command: '', tooltip: '', show: () => shown(), hide() {}, dispose() {} };
  const menuStatus = { text: '', command: '', tooltip: '', visible: false, show() { this.visible = true; }, hide() { this.visible = false; }, dispose() {} };
  const api = { StatusBarAlignment: { Left: 1 }, QuickPickItemKind: { Separator: -1 }, workspace: { textDocuments: dirty, notebookDocuments: [] },
    commands: { registerCommand: (id: string, job: () => Promise<void>) => { commands.set(id, job); return { dispose: () => commands.delete(id) }; },
      executeCommand: (id: string, ...args: unknown[]) => { calls.push({ id, args }); } },
    window: { tabGroups: { all: [] }, createStatusBarItem: (id: string) => id === 'branchwork.gitMenu' ? menuStatus : status, showErrorMessage: (msg: string) => errors.push(msg),
      showQuickPick: (rows: Choice[]) => { const step = steps.shift(); assert.ok(step, 'unexpected picker'); return step(rows); },
      showWarningMessage: (msg: string, options: string | { modal: boolean }, button?: string) => { notices.push(msg); if (typeof options === 'string') return options; assert.equal(options.modal, true); return button; } } };
  let writes = 0;
  const host = { repo: r, repos: [r], context: { subscriptions }, textUri: (file: string, text: string) => ({ file, text }),
    onDidChange: (fn: () => void) => { listeners.add(fn); return { dispose: () => listeners.delete(fn) }; }, refresh: () => listeners.forEach(fn => fn()),
    runWrite: async (repo: Repo, job: () => Promise<void>) => { assert.equal(repo, r); writes++; await job(); } };
  const entry = createRequire(__filename).resolve('../src/branch/index'), local = createRequire(entry), feature = {} as typeof import('../src/branch');
  // Load only this build's own entrypoint with a test-local vscode module. All Git calls remain real.
  compileFunction(await fs.readFile(entry, 'utf8'), ['exports', 'require'], { filename: entry })(feature, (id: string) => id === 'vscode' ? api : local(id));
  feature.registerBranches(host as unknown as Host); t.after(() => subscriptions.forEach(d => d.dispose()));
  const branch = 'branchwork.branches', menu = 'branchwork.gitMenu', update = 'branchwork.updateProject';
  assert.deepEqual([...commands.keys()].sort(), [branch, menu, update, 'branchwork.newBranch', 'branchwork.mergeBranch', 'branchwork.rebaseBranch', 'branchwork.push', 'branchwork.fetch', 'branchwork.pull'].sort());
  assert.equal(menuStatus.command, menu); assert.equal(menuStatus.visible, true); assert.match(menuStatus.text, /\bGit\b/);
  await ready; assert.equal(status.command, branch); assert.ok(status.text.includes('main') && status.text.includes(path.basename(r.root))); assert.ok(status.tooltip.includes(r.root));
  const target = (rows: Choice[]) => rows.find(x => x.label === 'team/topic');
  steps.push(rows => { assert.ok(rows.some(x => x.label.includes('main') && x.description?.includes('Current · Local'))); assert.match(target(rows)?.description ?? '', /Remote-tracking/); return target(rows); },
    rows => { assert.ok(!rows.some(x => x.value === 'switch')); return rows.find(x => x.value === 'compare'); }, rows => rows.find(x => x.label === 'shared'));
  await commands.get(branch)!(); const diff = calls.at(-1)!; assert.equal(diff.id, 'vscode.diff');
  assert.deepEqual(diff.args.slice(0, 2), [{ file: 'shared', text: 'main change' }, { file: 'shared', text: 'topic change' }]);
  assert.ok(String(diff.args[2]).includes(ours.slice(0, 12)) && String(diff.args[2]).includes(theirs.slice(0, 12)));
  for (const id of ['branchwork.showLog', 'branchwork.commit']) { steps.push(rows => rows.find(x => x.value === id)); await commands.get(menu)!(); assert.equal(calls.at(-1)?.id, id); }
  dirty.push({ uri: { scheme: 'file', fsPath: r.workPath('shared') }, isClosed: false, isDirty: true });
  steps.push(target, rows => rows.find(x => x.value === 'merge')); await commands.get(branch)!(); assert.match(errors.pop() ?? '', /unsaved editor/); assert.equal(writes, 0);
  dirty.pop(); steps.push(target, rows => rows.find(x => x.value === 'merge')); await commands.get(branch)!();
  assert.equal(writes, 1); assert.equal(await inProgress(r), 'merge'); assert.ok(notices.at(-1)?.includes('git merge --continue'));
  assert.equal(calls.at(-1)?.id, 'branchwork.resolveConflicts'); assert.deepEqual(errors, []); assert.deepEqual(steps, []);
});
