import test from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import * as path from 'node:path';
import type { Host } from '../src/host';
import type { Repo, RunOptions } from '../src/git';
import { activeScopes, clearedQuery, panelReply, panelRequest, retainedDraft, scopeGroups, type PanelReply, type PanelRequest } from '../src/log/panel';
import { EMPTY_FILTERS, presetRange, type LogFilters } from '../src/log/filters';
import type { Action } from '../src/log/protocol';
import { fixture, put } from './fixture';

test('rail and compact picker share exact identities, including HEAD, clear and unavailable refs', () => {
  const head = '1'.repeat(40), names = ['refs/heads/<b>topic', 'refs/remotes/origin/topic', 'refs/tags/<b>topic'];
  const s = { head, branch: '', refs: names.map(name => ({ name, oid: head })), ref: 'refs/heads/gone' };
  const groups = scopeGroups(s);
  assert.deepEqual(groups.map(g => [g.label, g.choices.map(c => c.value)]), [
    ['', ['', 'HEAD']], ['Local branches', [names[0], s.ref]], ['Remote branches', [names[1]]], ['Tags', [names[2]]]
  ]);
  assert.deepEqual(groups[1].choices.map(c => c.label), ['<b>topic', 'gone (unavailable)']);
  assert.equal(groups[1].choices[1].unavailable, true); assert.equal(groups[0].choices[1].label, 'HEAD · 1111111111');
  assert.equal(scopeGroups({ ...s, branch: 'refs/heads/main' })[0].choices[1].label, 'HEAD · main');
  assert.equal(scopeGroups({ ...s, head: '' })[0].choices[1].label, 'HEAD (unborn)');
  const query = { type: 'query', rev: 1, ref: 'HEAD', search: '' };
  for (const ref of ['', 'HEAD', ...names]) assert.ok(panelRequest({ ...query, ref }));
  for (const ref of ['HEAD^', '--all', head]) assert.ok(!panelRequest({ ...query, ref }));
  assert.ok(!panelRequest({ ...query, rev: -1 })); assert.ok(!panelRequest({ ...query, search: '\0' }));
  assert.ok(!panelRequest({ type: 'cancelPlan', token: 'bad', rev: 1 })); assert.ok(!panelRequest({ type: 'refresh' }));
});

function event<T>() {
  let fn: ((v: T) => unknown) | undefined;
  return { listen: (f: (v: T) => unknown) => { fn = f; return { dispose: () => { fn = undefined; } }; }, fire: (v: T) => fn?.(v) };
}
class Uri {
  constructor(readonly fsPath: string, readonly scheme = 'file') {}
  static joinPath(base: Uri, ...parts: string[]) { return new Uri(path.join(base.fsPath, ...parts)); }
}
const headOf = async (repo: Repo) => (await repo.run(['rev-parse', 'HEAD'])).trim();

test('registered Log host: scope, draft lifetime and dirty editor checks', async t => {
  const a = await fixture(t), b = await fixture(t);
  await put(a, 'work', 'one'); await a.run(['add', 'work']); await a.run(['commit', '-qm', 'first']); const first = await headOf(a);
  await put(a, 'work', 'two'); await a.run(['commit', '-qam', 'second']); const tip = await headOf(a);
  await a.run(['tag', 'release', first]); await a.run(['update-ref', 'refs/remotes/origin/base', first]);
  await a.run(['checkout', '-q', '--detach', first]);
  const changed = event<void>(), received = event<unknown>(), visibility = event<void>(), disposed = event<void>();
  const out: PanelReply[] = [], prompts: string[] = [], copied: string[] = [];
  const focusCalls: unknown[][] = []; let manualShow: (() => Promise<void>) | undefined, startup: boolean | undefined;
  const view = { visible: true, onDidDispose: disposed.listen, onDidChangeVisibility: visibility.listen, webview: {
    onDidReceiveMessage: received.listen, asWebviewUri: (u: Uri) => u.fsPath, cspSource: 'fixture',
    postMessage: (m: unknown) => { assert.ok(panelReply(m), 'host reply must pass the browser boundary'); out.push(m); }
  } };
  const doc = (uri: Uri) => ({ uri, isDirty: true, isClosed: false });
  const docs: ReturnType<typeof doc>[] = [], notes: ReturnType<typeof doc>[] = [], tabs: { isDirty: boolean; input: { modified: Uri } }[] = [];
  let approve = true, beforeWrite: (() => void) | undefined, writes = 0, choice: Repo | undefined, mount!: (v: typeof view) => void;
  const host = { repo: a, context: { extensionUri: new Uri(a.root), subscriptions: [] }, onDidChange: changed.listen,
    selectRepo: async () => { if (choice) host.repo = choice; return choice; },
    runWrite: async (repo: Repo, job: () => Promise<unknown>) => { assert.equal(repo, host.repo); writes++; beforeWrite?.(); return job(); }, log: () => {} };
  const api = { Uri, env: { clipboard: { writeText: async (id: string) => { copied.push(id); } } }, workspace: { isTrusted: true,
    getConfiguration: (section: string) => ({ get: (key: string, fallback: boolean) => {
      assert.equal(section + '.' + key, 'branchwork.log.openOnStartup'); assert.equal(fallback, true); return startup ?? fallback;
    } }), textDocuments: docs, notebookDocuments: notes }, window: { tabGroups: { all: [{ tabs }] },
    registerWebviewViewProvider: (_id: string, provider: { resolveWebviewView: typeof mount }, options: { webviewOptions: { retainContextWhenHidden: boolean } }) => {
      assert.ok(options.webviewOptions.retainContextWhenHidden); mount = provider.resolveWebviewView;
    }, showWarningMessage: (_title: string, _options: unknown, button: string) => { prompts.push(button); return approve ? button : undefined; },
    showInputBox: () => 'created-with-dirty-editor' }, commands: {
    registerCommand: (id: string, job: () => Promise<void>) => { assert.equal(id, 'branchwork.showLog'); manualShow = job; },
    executeCommand: async (...args: unknown[]) => { focusCalls.push(args); } } };
  const original = Module.prototype.require;
  const shim = t.mock.method(Module.prototype, 'require', function(this: NodeJS.Module, id: string) { return id === 'vscode' ? api : original.call(this, id); });
  try {
    const { registerLog } = await import('../src/log'); const register = (h: unknown) => registerLog(h as Host);
    api.workspace.isTrusted = false; register(host); api.workspace.isTrusted = true; register({ ...host, repo: undefined });
    startup = false; register(host); assert.deepEqual(focusCalls, []);
    startup = undefined; register(host); assert.deepEqual(focusCalls, [['branchwork.log.focus', { preserveFocus: true }]]);
  } finally { shim.mock.restore(); }
  mount(view); t.after(() => { disposed.fire(); });
  const last = <T extends PanelReply['type']>(type: T) => {
    const m = out.slice().reverse().find((v): v is Extract<PanelReply, { type: T }> => v.type === type); assert.ok(m); return m;
  };
  const state = () => last('state');
  const send = async (m: PanelRequest) => { assert.ok(panelRequest(m)); await received.fire(m); };
  const query = async (ref: string, search = '', filters?: LogFilters) => { await send({ type: 'query', rev: state().rev, ref, search, filters }); return state().rows.map(r => r.oid); };
  const act = (oid: string, action: Action) => send({ type: 'act', rev: state().rev, oid, action });
  const choiceReads: string[] = [], bytes = a.runBytes;
  let pauseChoice: (() => Promise<void>) | undefined;
  t.mock.method(a, 'runBytes', async (args: readonly string[], opts: RunOptions = {}) => {
    if (args[0] === 'ls-tree' || args.includes('--format=%an <%ae>')) { choiceReads.push(args[0]); await pauseChoice?.(); }
    return bytes.call(a, args, opts);
  });
  await send({ type: 'ready' });

  await t.test('HEAD uses only the detached snapshot tip; clear, local, remote and tag select the right rows', async () => {
    for (const [ref, rows] of [['HEAD', [first]], ['refs/heads/main', [tip, first]], ['refs/remotes/origin/base', [first]], ['refs/tags/release', [first]], ['', [tip, first]]] as const) {
      assert.deepEqual(await query(ref), rows); assert.equal(state().ref, ref);
    }
    assert.ok(!panelReply({ ...state(), ref: 'HEAD^' })); assert.ok(!panelReply({ ...state(), planToken: 'not a token' }));
    await a.run(['checkout', '-q', 'main']); await changed.fire(); assert.equal(state().head, tip);
  });

  await t.test('picker reads are lazy, cached and gated by revision, worktree, visibility and trust', async () => {
    assert.deepEqual(choiceReads, [], 'ready, scope queries and refresh did not list candidates');
    const author = () => ({ type: 'choices' as const, picker: 'author' as const, repo: a.root, rev: state().rev, requestId: 1 });
    await send(author()); const names = last('choices'); assert.ok(names.picker === 'author'); assert.deepEqual(names.items, ['Test Author <author@example.test>']);
    await visibility.fire(); await changed.fire(); await send({ ...author(), requestId: 2 });
    assert.deepEqual(choiceReads, ['log']); assert.equal(last('choices').requestId, 2, 'immutable tips can serve a new revision from cache');
    const count = () => out.filter(m => m.type === 'choices').length, n = count();
    const p = { ...author(), picker: 'path' as const, directory: '' };
    await send({ ...p, rev: p.rev - 1 }); await send({ ...p, repo: b.root });
    view.visible = false; await send(p); view.visible = true; api.workspace.isTrusted = false; await send(p);
    assert.equal(count(), n); assert.equal(last('choiceError').requestId, p.requestId); assert.deepEqual(choiceReads, ['log']);
    await send({ type: 'query', rev: p.rev, repo: a.root, ref: '', search: 'forbidden', datePreset: 'today' }); assert.equal(state().rev, p.rev);
    api.workspace.isTrusted = true;
    let begin!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { begin = resolve; });
    pauseChoice = () => new Promise<void>(resolve => { release = resolve; begin(); });
    const inFlight = send(p); await started; api.workspace.isTrusted = false; release(); await inFlight;
    assert.equal(count(), n, 'trust lost during the Git read must suppress its payload'); api.workspace.isTrusted = true; pauseChoice = undefined;
    await send(p); assert.deepEqual(last('choices').items, [{ name: 'work', directory: false }]);
    const filters = { author: names.items[0], since: '2000-01-01', until: '2000-01-01', path: 'work' };
    const windowBefore = presetRange('last7');
    await send({ type: 'query', rev: state().rev, repo: a.root, queryId: 42, ref: 'HEAD', search: 'second', filters, datePreset: 'last7' });
    assert.equal(state().queryId, 42);
    const range = state().filters.since === windowBefore.since ? windowBefore : presetRange('last7'); // May cross local midnight.
    assert.deepEqual(state().filters, { ...filters, ...range }); assert.equal(state().datePreset, 'last7'); assert.deepEqual(state().rows.map(r => r.oid), [tip]);
    const before = state().rev; await send({ type: 'query', rev: before, repo: b.root, ref: '', search: '' }); assert.equal(state().rev, before);
    const reads = choiceReads.length; await changed.fire(); await send({ type: 'more', rev: state().rev }); assert.equal(choiceReads.length, reads);
    await query('');
  });

  await t.test('applied scopes intersect, clear independently and cannot be changed by stale requests', async () => {
    const filters = { ...EMPTY_FILTERS, path: 'work', author: 'author@example.test' };
    assert.deepEqual(await query('HEAD', 'second', filters), [tip]);
    assert.deepEqual(activeScopes(state()).map(s => [s.key, s.value]), [['ref', 'HEAD'], ['search', 'second'], ['author', filters.author], ['path', 'work']]);
    const rev = state().rev; await send({ type: 'copyRevision', rev, oid: tip });
    await send({ type: 'copyRevision', rev, oid: first }); assert.match(last('notice').text, /outside this log view/); assert.deepEqual(copied, [tip]);
    await changed.fire(); assert.deepEqual(state().filters, filters); assert.ok(state().rev > rev);
    await send({ type: 'copyRevision', rev, oid: tip }); assert.match(last('notice').text, /log changed/); assert.deepEqual(copied, [tip]);
    await send({ type: 'query', rev, ref: '', search: '' }); assert.match(last('notice').text, /log changed/);
    await send({ type: 'more', rev }); assert.match(last('notice').text, /log changed/); assert.deepEqual(state().rows.map(r => r.oid), [tip]);
    const q = clearedQuery(state(), 'search'); assert.deepEqual(await query(q.ref, q.search, q.filters), [tip, first]); assert.equal(state().filters.path, 'work');
    assert.deepEqual(await query('refs/tags/release', '', { ...filters, path: 'no such file' }), []); assert.equal(state().more, false);
    const clear = clearedQuery(state()); assert.deepEqual(await query(clear.ref, clear.search, clear.filters), [tip, first]); assert.deepEqual(activeScopes(state()), []);
    assert.deepEqual(focusCalls, [['branchwork.log.focus', { preserveFocus: true }]], 'refresh and queries must not reveal a panel');
    await manualShow!(); assert.deepEqual(focusCalls.at(-1), ['branchwork.log.focus'], 'only explicit Show requests focus');
  });

  await t.test('focus/save, hidden view, empty search, picker cancellation and declined Refresh preserve the edited plan', async () => {
    await act(tip, 'rebase'); const p = last('plan');
    const draft = { repo: a.root, token: p.token, steps: [{ oid: tip, verb: 'reword' as const, message: 'typed title\n\nbody <b>not markup</b>' }] };
    const apply = () => send({ type: 'apply', rev: p.rev, token: p.token, steps: draft.steps });
    await changed.fire(); await changed.fire(); await visibility.fire(); assert.ok(state().rev > p.rev);
    assert.equal(last('plan').token, p.token); assert.strictEqual(retainedDraft(draft, state()), draft);
    assert.deepEqual(await query('HEAD', 'no such commit', { ...EMPTY_FILTERS, path: 'work', author: 'someone else' }), []); assert.strictEqual(retainedDraft(draft, state()), draft);
    await send({ type: 'repository' }); approve = false; await send({ type: 'refresh', rev: state().rev });
    assert.deepEqual(prompts, ['Discard Plan and Refresh']); await apply(); assert.equal(writes, 0);
    await changed.fire(); assert.strictEqual(retainedDraft(draft, state()), draft); approve = true;
    // A clean `git status` is not enough: an edit may appear AFTER the modal approval.
    beforeWrite = () => docs.push(doc(new Uri(a.workPath('work')))); await apply(); beforeWrite = undefined;
    assert.match(last('notice').text, /unsaved editor/); assert.equal(await headOf(a), tip); assert.strictEqual(retainedDraft(draft, state()), draft);
    // An unrelated dirty worktree must not block the retry. Apply still targets the ORIGINAL token and steps.
    docs.splice(0, docs.length, doc(new Uri(b.workPath('other')))); await apply();
    assert.equal(state().planToken, null); assert.equal(retainedDraft(draft, state()), undefined);
    assert.equal(await a.run(['show', '-s', '--format=format:%B', 'HEAD']), draft.steps[0].message + '\n'); await query('');
  });

  await t.test('unsaved repo text, notebook and diff tabs veto writes; branch creation does not change checkout', async () => {
    const head = await headOf(a), before = writes; docs.push(doc(new Uri(a.workPath('not-yet-created'))));
    for (const action of ['checkout', 'reset-soft', 'reset-mixed', 'reset-hard', 'cherry-pick', 'revert'] as const) {
      await act(first, action); assert.match(last('notice').text, /unsaved editor/); assert.equal(writes, before);
    }
    await act(first, 'branch'); assert.equal(await headOf(a), head); assert.equal((await a.run(['rev-parse', 'refs/heads/created-with-dirty-editor'])).trim(), first);
    docs.length = 0; notes.push(doc(new Uri(a.workPath('test.ipynb')))); await act(first, 'reset-hard'); assert.equal(writes, before + 1);
    notes.length = 0; tabs.push({ isDirty: true, input: { modified: new Uri(a.workPath('work')) } }); await act(first, 'checkout'); assert.equal(writes, before + 1);
    tabs.length = 0; docs.push(doc(new Uri('Untitled-1', 'untitled'))); await act(first, 'reset-hard'); assert.match(last('notice').text, /untitled/); docs.length = 0;
  });

  await t.test('keeping the draft across a refresh never re-anchors it or bypasses the clean-worktree check', async () => {
    const originalHead = await headOf(a); await act(originalHead, 'rebase'); const p = last('plan');
    const apply = () => send({ type: 'apply', rev: p.rev, token: p.token, steps: [{ oid: originalHead, verb: 'reword', message: 'still editing' }] });
    await a.run(['checkout', '-q', '--detach', first]); await changed.fire(); await apply();
    assert.match(last('notice').text, /HEAD or the current branch changed/); assert.equal(await headOf(a), first); assert.equal(state().planToken, p.token);
    await a.run(['checkout', '-q', 'main']); const saved = await a.run(['show', 'HEAD:work']); await put(a, 'work', 'unstaged');
    await changed.fire(); await apply(); assert.match(last('notice').text, /clean index and working tree/);
    assert.equal(await headOf(a), originalHead); assert.equal(state().planToken, p.token);
    await put(a, 'work', saved); await send({ type: 'cancelPlan', rev: p.rev, token: p.token });
  });

  await t.test('confirmed Refresh, explicit cancellation and a different repository expire only the old token', async () => {
    const head = await headOf(a), start = async () => { await act(head, 'rebase'); return last('plan'); };
    const p = await start(); await send({ type: 'refresh', rev: state().rev }); assert.equal(state().planToken, null);
    const q = await start(); assert.notEqual(q.token, p.token); await changed.fire();
    await send({ type: 'cancelPlan', rev: state().rev, token: p.token }); assert.match(last('notice').text, /expired/); assert.equal(state().planToken, q.token);
    await send({ type: 'cancelPlan', rev: q.rev, token: q.token }); assert.equal(state().planToken, null);
    const r = await start(); await query('HEAD', 'typed', { ...EMPTY_FILTERS, path: 'work', since: '2024-03-10' }); choice = b; await send({ type: 'repository' });
    assert.equal(state().repo, b.root); assert.equal(state().ref, ''); assert.equal(state().search, ''); assert.deepEqual(state().filters, EMPTY_FILTERS); assert.equal(state().planToken, null);
    assert.equal(retainedDraft({ repo: a.root, token: r.token }, { ...state(), planToken: r.token }), undefined);
    const count = writes; await send({ type: 'apply', rev: state().rev, token: r.token, steps: [{ oid: head, verb: 'drop' }] });
    assert.match(last('notice').text, /expired/); assert.equal(writes, count);
  });
});
