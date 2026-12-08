import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { Repo, type RunOptions } from '../src/git';
import { updateProject, type Approval, type Controls } from '../src/branch/operations';
import { readBranches } from '../src/branch/refs';
import { fetchUpstream, pushRequest, pushUpstream } from '../src/branch/remote';
import { branchStatus } from '../src/branch/status';
import { fixture, put } from './fixture';

class LocalRepo extends Repo {
  calls: string[][] = [];
  override result(args: readonly string[], options: RunOptions = {}) {
    this.calls.push([...args]);
    return super.result(args, { ...options, env: { GIT_ALLOW_PROTOCOL: 'file', ...options.env } });
  }
  get pushes() { return this.calls.filter(a => a.includes('push')); }
}
const source = 'refs/heads/published', tracking = 'refs/remotes/team/published';
const tip = async (r: Repo, ref = 'HEAD') => (await r.run(['rev-parse', '--verify', '--end-of-options', ref])).trim();
async function commit(r: Repo, subject: string) { await r.run(['commit', '-q', '--allow-empty', '-m', subject]); return tip(r); }
async function server(t: TestContext) {
  const r = new LocalRepo((await fixture(t)).root), holder = await fixture(t), bare = new LocalRepo(path.join(holder.root, 'private-endpoint.git'));
  const base = await commit(r, 'base'); await holder.run(['init', '-q', '--bare', '-b', 'published', bare.root]);
  await bare.run(['fetch', '-q', '--no-tags', '--', r.root, `refs/heads/main:${source}`, 'refs/heads/main:refs/heads/keep']);
  await r.run(['remote', 'add', 'team', bare.root]); await r.run(['fetch', '-q', '--no-tags', 'team']);
  await r.run(['branch', '--set-upstream-to=team/published', 'main']); r.calls = [];
  return { r, bare, base };
}
class Decisions implements Controls {
  prompts: Approval[] = []; writes = 0; refreshes = 0;
  guard = () => {}; beforeWrite = async () => {};
  constructor(readonly repo: Repo, readonly answer = true) {}
  async confirm(prompt: Approval) { this.prompts.push(prompt); return this.answer; }
  async write(repo: Repo, job: () => Promise<void>) { assert.equal(repo, this.repo); this.writes++; await this.beforeWrite(); await job(); }
  refresh() { this.refreshes++; }
}

test('confirmed push sends the approved OID to its differently named upstream, runs hooks, sends no tags or other refs', async t => {
  const { r, bare, base } = await server(t), a = await commit(r, 'private subject not for the modal'), b = await commit(r, 'second');
  await r.run(['tag', '-a', 'must-not-travel', '-m', 'annotated', a]); await r.run(['branch', 'keep', a]);
  await r.run(['update-ref', `refs/tags/${b}`, base]); // Literal refname equal to the approved OID must not shadow it.
  await r.run(['config', 'remote.team.pushurl', bare.root]);
  await r.run(['config', 'push.default', 'matching']); await r.run(['config', 'push.followTags', 'true']);
  await r.run(['config', 'push.recurseSubmodules', 'on-demand']); await r.run(['config', 'push.pushOption', 'not-for-this-operation']);
  const hooks = path.join(r.root, '.git', 'test-hooks'); await fs.mkdir(hooks);
  await fs.writeFile(path.join(hooks, 'pre-push'), '#!/bin/sh\nprintf "%s\\n" "$1" > "$(git rev-parse --git-path push-hook-ran)"\n', { mode: 0o755 });
  await r.run(['config', 'core.hooksPath', hooks]); await put(r, 'draft', 'not committed');
  const ui = new Decisions(r), report = await pushUpstream(await readBranches(r), ui, pushRequest([r.root, b]));
  assert.equal(report?.pushed, true); assert.match(report?.message ?? '', /Pushed/);
  assert.equal(ui.prompts.length, 1); assert.equal(ui.prompts[0].button, 'Push'); const detail = ui.prompts[0].detail;
  for (const value of [r.root, 'refs/heads/main', 'team', source, base.slice(0, 12), 'Outgoing: 2 commits', a.slice(0, 12), b.slice(0, 12)]) assert.ok(detail.includes(value));
  assert.ok(!detail.includes('private subject') && !detail.includes('private-endpoint') && !detail.includes(bare.root));
  assert.equal(await tip(bare, source), b); assert.equal(await tip(bare, 'refs/heads/keep'), base); assert.equal(await bare.run(['tag', '--list']), '');
  assert.deepEqual((await bare.run(['for-each-ref', '--format=%(refname)', 'refs/heads/'])).trim().split('\n'), ['refs/heads/keep', source]);
  assert.equal((await fs.readFile(path.join(r.root, '.git', 'push-hook-ran'), 'utf8')).trim(), 'team');
  assert.equal(await fs.readFile(r.workPath('draft'), 'utf8'), 'not committed'); assert.equal(ui.refreshes, 1);
  assert.equal(r.pushes.length, 1); const args = r.pushes[0];
  assert.deepEqual(args.slice(args.indexOf('--') + 1), ['team', `${b}^{commit}:${source}`]);
  assert.ok(args.includes('--verify') && args.includes('--no-follow-tags') && args.includes('--recurse-submodules=no'));
  assert.ok(!args.some(v => /^(?:\+|-f$|--force|--mirror|--all|--tags|--no-verify)/.test(v)));
});

test('empty, declined, malformed and stale composer pushes perform no write and never fall back to HEAD', async t => {
  const { r, bare, base } = await server(t), empty = new Decisions(r);
  const report = await pushUpstream(await readBranches(r), empty); assert.equal(report?.pushed, false); assert.match(report?.message ?? '', /Nothing to push/); assert.equal(empty.prompts.length, 0); assert.equal(empty.writes, 0);
  const head = await commit(r, 'outgoing'), s = await readBranches(r), no = new Decisions(r, false);
  assert.equal(await pushUpstream(s, no), undefined); assert.equal(no.prompts.length, 1); assert.equal(no.writes, 0);
  assert.equal(pushRequest([]), undefined);
  for (const args of [[r.root], [r.root, undefined], [r.root, 'HEAD'], [r.root, head.slice(0, 12)], [r.root, head, 'extra']]) assert.throws(() => pushRequest(args));
  for (const request of [{ root: r.root + '-other', oid: head }, { root: r.root, oid: base }]) await assert.rejects(pushUpstream(s, empty, request), /repository or committed tip changed/i);
  await r.run(['branch', 'same-tip', head]); await assert.rejects(pushUpstream(await readBranches(r), empty, { root: r.root, oid: head }), /one local branch/);
  await r.run(['switch', '-q', '--detach', head]); await assert.rejects(pushUpstream(await readBranches(r), empty), /local branch/);
  assert.equal(empty.prompts.length, 0); assert.equal(await tip(bare, source), base); assert.equal(r.pushes.length, 0);
});

test('queued push catches a different branch at the same OID, moved HEAD, changed endpoint and changed server tip', async t => {
  const { r, bare, base } = await server(t), head = await commit(r, 'outgoing'), s = await readBranches(r), ui = new Decisions(r);
  ui.beforeWrite = async () => { await r.run(['switch', '-qc', 'same-tip']); };
  await assert.rejects(pushUpstream(s, ui), /branch or its tip changed/); await r.run(['switch', '-q', 'main']);
  ui.beforeWrite = async () => { await commit(r, 'externally committed'); };
  await assert.rejects(pushUpstream(s, ui), /branch or its tip changed/);
  const live = await readBranches(r);
  ui.beforeWrite = async () => { await r.run(['config', 'remote.team.url', r.root]); };
  await assert.rejects(pushUpstream(live, ui), /upstream configuration changed/); await r.run(['config', 'remote.team.url', bare.root]);
  ui.beforeWrite = async () => { await bare.run(['fetch', '-q', '--no-tags', '--', r.root, `${head}:${source}`]); };
  await assert.rejects(pushUpstream(live, ui), /Run Fetch/); assert.equal(await tip(r, tracking), base); assert.equal(await tip(bare, source), head);
  const stale = new Decisions(r); await assert.rejects(pushUpstream(live, stale), /Run Fetch/); assert.equal(stale.prompts.length, 0);
  assert.equal(r.pushes.length, 0);
});

test('ambiguous destinations, mirror/refspec overrides, URL rewrites and missing upstream fail before transport', async t => {
  const { r, bare, base } = await server(t); await commit(r, 'outgoing'); const ui = new Decisions(r);
  const nested = new LocalRepo(path.join(r.root, 'lost-checkout')); await fs.mkdir(nested.root);
  await assert.rejects(pushUpstream(await readBranches(nested), new Decisions(nested)), /selected worktree/); assert.ok(!nested.calls.some(a => a.includes('ls-remote')));
  // Each case is local config in this fixture. Even a regression cannot use an internet transport.
  for (const [key, value] of [
    ['branch.main.merge', 'refs/heads/keep'], ['branch.main.remote', 'team'], ['branch.main.pushRemote', 'unreviewed'], ['remote.pushDefault', 'other'],
    ['remote.team.mirror', 'true'], ['remote.team.push', '+refs/heads/*:refs/heads/*'], ['remote.team.fetch', '+refs/heads/*:refs/remotes/team/else/*'],
    ['remote.team.url', bare.root], ['remote.team.pushurl', r.root], [`url.${r.root}.pushInsteadOf`, bare.root]
  ]) {
    await r.run(['config', '--add', key, value]);
    await assert.rejects(pushUpstream(await readBranches(r), ui), /upstream|destination|push remote|refspec|mirror|URL/i, key);
    // Restore only the last test value; duplicate identical entries need their original single value reinstated.
    await r.run(['config', '--fixed-value', '--unset-all', key, value]);
    if (key === 'branch.main.remote' || key === 'remote.team.url') await r.run(['config', key, value]);
  }
  await r.run(['config', '--add', 'remote.team.pushurl', bare.root]); await r.run(['config', '--add', 'remote.team.pushurl', bare.root]);
  await assert.rejects(pushUpstream(await readBranches(r), ui), /URL/);
  await r.run(['branch', '--unset-upstream']); await assert.rejects(pushUpstream(await readBranches(r), ui), /set-upstream-to/);
  assert.equal(ui.writes, 0); assert.equal(ui.prompts.length, 0); assert.equal(r.pushes.length, 0); assert.ok(!r.calls.some(a => a.includes('ls-remote')));
  assert.equal(await tip(bare, source), base);
});

test('missing destination is never created; server-side rejection is not retried or leaked', async t => {
  const { r, bare, base } = await server(t), head = await commit(r, 'outgoing'), s = await readBranches(r), ui = new Decisions(r);
  await bare.run(['update-ref', '-d', source, base]); await assert.rejects(pushUpstream(s, ui), /will not create/);
  assert.equal(ui.prompts.length, 0); assert.equal(r.pushes.length, 0);
  await bare.run(['update-ref', source, base]); const hooks = path.join(bare.root, 'veto'); await fs.mkdir(hooks);
  await fs.writeFile(path.join(hooks, 'pre-receive'), '#!/bin/sh\necho PRIVATE_HOOK_DIAGNOSTIC >&2\nexit 1\n', { mode: 0o755 });
  await bare.run(['config', 'core.hooksPath', hooks]);
  await assert.rejects(pushUpstream(s, ui), (e: unknown) => e instanceof Error && /rejected/.test(e.message) && !/PRIVATE_HOOK|private-endpoint/.test(e.message));
  assert.equal(r.pushes.length, 1); assert.equal(ui.refreshes, 1); assert.equal(await tip(bare, source), base); assert.equal(await tip(r), head);
});

test('standalone Fetch moves only the configured tracking ref even with drafts; Pull is separately confirmed and FF only', async t => {
  const { r, bare, base } = await server(t); await r.run(['switch', '-qc', 'publisher']); const next = await commit(r, 'incoming');
  await r.run(['tag', 'unrequested', next]); await r.run(['switch', '-q', 'main']);
  await bare.run(['fetch', '-q', '--no-tags', '--', r.root, `refs/heads/publisher:${source}`, 'refs/heads/publisher:refs/heads/keep', 'refs/tags/unrequested:refs/tags/unrequested']);
  await r.run(['tag', '-d', 'unrequested']); await put(r, 'draft', 'draft');
  assert.deepEqual((await branchStatus(r)).counts, { ahead: 0, behind: 0, limited: false });
  const no = new Decisions(r, false); assert.equal(await fetchUpstream(await readBranches(r), no), undefined); assert.equal(no.writes, 0); assert.equal(await tip(r, tracking), base);
  const yes = new Decisions(r); assert.match((await fetchUpstream(await readBranches(r), yes))!, /Local branch unchanged/);
  assert.deepEqual(yes.prompts.map(p => p.button), ['Fetch Upstream']); assert.equal(await tip(r, tracking), next); assert.equal(await tip(r), base);
  assert.equal(await tip(r, 'refs/remotes/team/keep'), base); assert.equal(await r.run(['tag', '--list']), ''); assert.equal(await fs.readFile(r.workPath('draft'), 'utf8'), 'draft');
  assert.deepEqual((await branchStatus(r)).counts, { ahead: 0, behind: 1, limited: false });
  await fs.unlink(r.workPath('draft')); const pull = new Decisions(r);
  assert.match((await updateProject(await readBranches(r), pull, 'pull'))!, /Fast-forwarded/); assert.equal(await tip(r), next);
  assert.deepEqual(pull.prompts.map(p => p.button), ['Fetch Upstream', 'Fast-Forward']);
  await r.run(['switch', '-q', 'publisher']); const incoming = await commit(r, 'different incoming'); await r.run(['switch', '-q', 'main']);
  const mine = await commit(r, 'different outgoing'); await bare.run(['fetch', '-q', '--no-tags', '--', r.root, `refs/heads/publisher:${source}`]);
  const diverged = new Decisions(r); await assert.rejects(updateProject(await readBranches(r), diverged, 'pull'), /diverged/);
  assert.deepEqual(diverged.prompts.map(p => p.button), ['Fetch Upstream']); assert.equal(await tip(r), mine); assert.equal(await tip(r, tracking), incoming);
  assert.deepEqual((await branchStatus(r)).counts, { ahead: 1, behind: 1, limited: false });
  await assert.rejects(pushUpstream(await readBranches(r), new Decisions(r)), /will not force/); assert.equal(r.pushes.length, 0);
});
