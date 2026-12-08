import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import * as path from 'node:path';
import Module from 'node:module';
import type * as vscode from 'vscode';
import { Repo } from '../src/git';
import type { Host } from '../src/host';
import type { Change } from '../src/commit/repository';
import type { ComposerScope } from '../src/commit/composer';
import { isRequest, isReply, type ComposerReply, type ComposerState } from '../src/commit/composerProtocol';
import { ComposerBrowser } from './helpers/composerBrowser';

const turn = () => new Promise<void>(resolve => setImmediate(resolve));
const modified = { xy: ' M', path: 'nested/<file>.ts' }, added = { xy: 'A ', path: 'new.ts' }, loose = { xy: '??', path: 'out.log' };
const longMessage = 'Fix checkout selection\n\nKeep the worktree and message together.\n保留这一行。';
class Signal<T> {
  private readonly listeners = new Set<(event: T) => void>();
  readonly event = (listener: (event: T) => void) => { this.listeners.add(listener); return { dispose: () => this.listeners.delete(listener) }; };
  fire(value: T) { for (const fn of this.listeners) fn(value); }
}
/** The two VS Code endpoints have different lifecycles, but load exactly the same shipped bundle. */
class Dock {
  visible = true; reveals = 0; browser!: ComposerBrowser; outbound: ComposerReply[] = [];
  readonly input = new Signal<unknown>(); readonly visibility = new Signal<void>(); private readonly closed = new Signal<void>();
  readonly onDidDispose = this.closed.event; readonly onDidChangeVisibility = this.visibility.event; readonly onDidChangeViewState = this.visibility.event;
  constructor(private readonly bundle: string) {}
  readonly webview = { onDidReceiveMessage: this.input.event, mount: (asset: string) => {
    assert.equal(asset, 'commit'); this.browser = new ComposerBrowser(this.bundle, request => queueMicrotask(() => this.input.fire(request)));
  }, postMessage: (m: ComposerReply) => { this.outbound.push(m); queueMicrotask(() => this.browser.receive(m)); return Promise.resolve(true); } };
  setVisible(visible: boolean) { this.visible = visible; this.visibility.fire(); }
  reveal() { this.reveals++; this.setVisible(true); }
  dispose() { this.visible = false; this.closed.fire(); }
  get state() { const s = this.outbound.filter((m): m is ComposerState => m.type === 'state').at(-1); assert.ok(s); return s; }
}
const vscodeStub = { __esModule: true };
async function fixture(t: TestContext, initial = [modified, added, loose] as Change[]) {
  const bundle = await readFile(path.join(__dirname, '../web/commit.js'), 'utf8');
  const one = new Repo('/work/one'), two = new Repo('/elsewhere/one');
  const diffs: string[] = [];
  const model = { active: one as Repo | undefined, repos: [one, two], presentation: 'sidebar', language: 'auto', reads: 0,
    outcome: 'commit' as 'commit' | 'cancel' | 'dirty', hold: undefined as Promise<void> | undefined, readError: '' };
  const work = new Map([one, two].map((r, i) => [r, { branch: i ? 'topic' : 'main', list: 'Default', rows: [...initial], checks: new Set<string>() }]));
  const panels: Dock[] = [], side = new Dock(bundle), commands: string[] = [], choices: Repo[] = [], log: string[] = [];
  const attempts: { root: string; files: string[]; message: string; push: boolean }[] = [], toggles: string[] = [];
  const subscriptions: vscode.Disposable[] = []; let provider!: vscode.WebviewViewProvider;
  Object.assign(vscodeStub, { env: { language: 'en' }, workspace: { getConfiguration: () => ({ get: (key: string, fallback?: unknown) =>
    key === 'presentation' ? model.presentation : key === 'language' ? model.language : fallback }) }, ViewColumn: { Active: -1 },
    commands: { executeCommand: async (cmd: string) => { commands.push(cmd); } }, window: {
      registerWebviewViewProvider: (id: string, p: vscode.WebviewViewProvider) => { assert.equal(id, 'branchwork.composer'); provider = p; return { dispose() {} }; },
      createWebviewPanel: () => { const panel = new Dock(bundle); panels.push(panel); return panel; }
    } });
  const original = Module.prototype.require, hook = t.mock.method(Module.prototype, 'require', function(this: NodeJS.Module, name: string) {
    if (name === 'vscode') return vscodeStub;
    if (name === '../view') return { mountView: (view: Dock['webview'], _uri: unknown, asset: string) => view.mount(asset) };
    return original.call(this, name);
  });
  const { registerComposer } = await import('../src/commit/composer').finally(() => hook.mock.restore());
  const host = { get repo() { return model.active; }, get repos() { return model.repos; }, log: (text: string) => log.push(text),
    context: { subscriptions, extension: { packageJSON: { version: '7.2.4-fixture' } } },
    async selectRepo(r: Repo) { assert.ok(model.repos.includes(r)); choices.push(r); model.active = r; composer.refresh(); return r; } } as unknown as Host;
  const composer = registerComposer(host, {
    async read() {
      model.reads++; if (model.readError) throw new Error(model.readError);
      const repo = model.active; if (!repo) return;
      const w = work.get(repo)!, checked = [...new Set(w.rows.filter(c => w.checks.has(c.path)).map(c => c.path))];
      return { repo, list: w.list, branch: w.branch, slot: repo === one ? 2 : 5, rows: w.rows, checked };
    },
    toggle(scope, row, checked) {
      assert.equal(scope.repo, model.active); const w = work.get(scope.repo)!; assert.equal(scope.rows, w.rows); assert.ok(w.rows.includes(row));
      if (checked) w.checks.add(row.path); else w.checks.delete(row.path); toggles.push(row.path); composer.refresh();
    },
    async submit(scope: ComposerScope, rows, message, push) {
      assert.equal(scope.repo, model.active); attempts.push({ root: scope.repo.root, files: rows.map(r => r.path), message, push });
      if (model.hold) await model.hold;
      if (model.outcome === 'dirty') throw new Error('Save the selected dirty editor buffers before changing these files.');
      if (model.outcome === 'cancel') return false;
      for (const r of rows) work.get(scope.repo)!.checks.delete(r.path); composer.refresh(); return true;
    },
    async diff(scope, row) { assert.equal(scope.repo, model.active); assert.ok(work.get(scope.repo)!.rows.includes(row)); diffs.push(`${scope.repo.root}:${row.path}`); }
  });
  provider.resolveWebviewView(side as unknown as vscode.WebviewView, {} as vscode.WebviewViewResolveContext, {} as vscode.CancellationToken);
  t.after(() => { side.dispose(); for (const s of subscriptions) s.dispose(); }); await turn();
  return { model, work, side, panels, one, two, composer, commands, choices, attempts, toggles, log, diffs };
}

test('composer protocol accepts bounded text and snapshot handles, not paths or commands', () => {
  for (const request of [{ type: 'ready' }, { type: 'dialog' }, { type: 'toggle', frame: 1, file: 0, checked: false, op: 1 },
    { type: 'repo', revision: 2, repo: 0, op: 1 }, { type: 'submit', revision: 0, text: longMessage, push: true, op: 2 }]) assert.ok(isRequest(request));
  for (const request of [{ type: 'exec', command: 'other' }, { type: 'choose', revision: 1 }, { type: 'toggle', file: '../x', frame: 1, checked: true, op: 1 },
    { type: 'submit', text: 'x', push: true, op: 1 }, { type: 'submit', revision: 1, text: 'x', op: 1 }, { type: 'repo', repo: '/elsewhere', revision: 0, op: 1 },
    { type: 'draft', scope: 'A', text: 'x'.repeat(32769), edit: 1 }, { type: 'submit', revision: 0, text: 'x\0y', push: false, op: 1 }]) assert.ok(!isRequest(request));
  assert.ok(!isReply({ type: 'state' })); assert.ok(!isReply({ type: 'cmd' }));
});

test('shipped sidebar and reusable dialog commit checked files with exact multiline text, locally or with push', async t => {
  const { side, model, work, one, composer, panels, commands, attempts } = await fixture(t), ui = side.browser;
  assert.ok(isReply(side.state)); assert.ok(ui.app.textContent.includes('Branchwork Git v7.2.4-fixture'));
  assert.ok(ui.app.textContent.includes('Worktree #3 · Branch: main · Changelist: Default')); assert.ok(ui.app.textContent.includes(one.root));
  const fields = ui.message.parent!; assert.ok(fields.children.indexOf(ui.at('section')) < fields.children.indexOf(ui.message));
  assert.equal(ui.box(modified.path).checked, false); assert.ok(ui.commit.disabled && ui.push.disabled); assert.match(ui.hint, /Check.*enter/i);
  await composer.open(); await turn(); assert.deepEqual(commands, ['branchwork.composer.focus']); assert.equal(ui.doc.active, ui.box(modified.path));
  ui.box(modified.path).click(); ui.message.fill(longMessage); await turn();
  assert.equal(ui.commit.disabled, false); assert.ok(work.get(one)!.checks.has(modified.path), 'same selection model as Changes');
  ui.commit.click(); ui.push.click(); await turn(); // a second button cannot dispatch another write
  assert.deepEqual(attempts, [{ root: one.root, files: [modified.path], message: longMessage, push: false }]);
  assert.equal(ui.message.value, ''); assert.equal(ui.box(modified.path).checked, false);

  ui.at('button', 'Open Commit Dialog…').click(); await turn(); const panel = panels[0], popup = panel.browser;
  model.presentation = 'dialog'; await composer.open(); await composer.open(true); await turn();
  assert.equal(panels.length, 1); assert.equal(panel.reveals, 2); assert.equal(panel.state.surface, 'dialog');
  assert.ok(popup.at('button', 'Open Commit Dialog…').hidden); assert.equal(popup.at('details').open, true);
  assert.equal(popup.app.all('details')[1].open, false); popup.at('summary', 'Untracked files (1)').click();
  popup.box(loose.path).click(); popup.message.fill(longMessage + '\nPush this one.'); await turn();
  ui.at('summary', 'Untracked files (1)').click(); assert.ok(ui.box(loose.path).checked); assert.equal(ui.message.value, popup.message.value);
  work.get(one)!.checks.add(added.path); composer.refresh(); await turn(); assert.ok(popup.box(added.path).checked && ui.box(added.path).checked);
  popup.push.click(); await turn(); assert.deepEqual(attempts.at(-1), { root: one.root, files: [added.path, loose.path], message: longMessage + '\nPush this one.', push: true });
  assert.equal(ui.message.value, ''); assert.equal(popup.message.value, ''); assert.ok(popup.push.disabled && ui.commit.disabled);
  panel.dispose(); await composer.open(true); await turn(); assert.equal(panels.length, 2, 'a closed dialog can be reopened');
  panels[1].setVisible(false); side.setVisible(false); const before = model.reads; composer.refresh(); await turn(); assert.equal(model.reads, before);
});

test('worktree picker and changelists isolate drafts and checks; obsolete submit, repository and file handles cannot retarget', async t => {
  const { model, work, side, one, two, composer, choices, attempts, toggles } = await fixture(t), ui = side.browser, picker = ui.at('select');
  assert.deepEqual(picker.all('option').map(o => o.textContent), [one.root, two.root]);
  ui.box(modified.path).click(); ui.message.fill(longMessage); await turn(); const first = side.state;
  picker.fill('1'); ui.commit.click(); await turn(); assert.equal(model.active, two); assert.deepEqual(choices, [two]);
  assert.equal(ui.box(modified.path).checked, false); assert.equal(ui.message.value, ''); assert.ok(ui.app.textContent.includes('Branch: topic'));
  ui.message.fill('Second worktree'); await turn(); const count = toggles.length;
  side.input.fire({ type: 'toggle', frame: first.frame, file: 0, checked: true, op: 3 });
  side.input.fire({ type: 'submit', revision: first.revision, text: longMessage, push: true, op: 4 });
  side.input.fire({ type: 'repo', revision: first.revision, repo: 0, op: 5 }); await turn();
  assert.equal(toggles.length, count); assert.deepEqual(attempts, []); assert.deepEqual(choices, [two]); assert.equal(ui.message.value, 'Second worktree');
  // Deliver new documents for both scopes (a hidden panel may be recreated by VS Code).
  side.webview.mount('commit'); await turn(); const fresh = side.browser;
  fresh.at('select').fill('0'); await turn(); assert.equal(model.active, one); assert.ok(fresh.box(modified.path).checked); assert.equal(fresh.message.value, longMessage);
  const w = work.get(one)!; w.list = 'Separate fix'; w.rows = [added]; composer.refresh(); await turn();
  assert.equal(fresh.message.value, ''); assert.ok(fresh.commit.disabled); fresh.message.fill('Other list draft'); await turn();
  w.list = 'Default'; w.rows = [modified, added, loose]; composer.refresh(); await turn(); assert.equal(fresh.message.value, longMessage);
  fresh.at('select').fill('1'); await turn(); assert.equal(fresh.message.value, 'Second worktree');
});

test('rapid checks coalesce without crossing an inventory change, and stale native selection is never submitted', async t => {
  const { work, side, one, composer, attempts } = await fixture(t), ui = side.browser, w = work.get(one)!;
  ui.box(modified.path).click(); ui.box(added.path).click(); ui.box(modified.path).click(); ui.message.fill(longMessage);
  assert.equal(ui.box(modified.path).checked, false); assert.equal(ui.box(added.path).checked, true); assert.ok(ui.commit.disabled);
  await turn(); assert.deepEqual([...w.checks], [added.path]); assert.equal(ui.commit.disabled, false);
  w.checks.add(modified.path); // native tree click between render and submit, even without an intervening paint
  ui.commit.click(); await turn(); assert.equal(attempts.length, 0); assert.match(ui.notice, /selection changed/i); assert.ok(ui.box(modified.path).checked);
  ui.box(modified.path).click(); ui.box(added.path).click(); w.rows = [loose, added]; composer.refresh(); await turn();
  assert.ok(w.checks.has(added.path), 'queued deselection must not run on the replacement inventory'); assert.equal(attempts.length, 0);
  assert.equal(ui.message.value, longMessage); assert.ok(ui.box(added.path).checked);
});

test('dirty or cancelled submissions keep the shared draft, and an in-flight confirmation locks both surfaces', async t => {
  const { model, side, composer, panels, attempts } = await fixture(t), ui = side.browser;
  await composer.open(true); await turn(); const popup = panels[0].browser;
  ui.box(modified.path).click(); ui.message.fill(longMessage); await turn(); model.outcome = 'dirty';
  popup.push.click(); await turn(); assert.match(popup.notice, /Save the selected dirty editor/); assert.equal(ui.message.value, longMessage); assert.ok(popup.box(modified.path).checked);
  model.outcome = 'cancel'; let release!: () => void; model.hold = new Promise<void>(resolve => { release = resolve; });
  ui.message.fire('keydown', { key: 'Enter', ctrlKey: true }); await turn();
  assert.ok(ui.commit.disabled && popup.push.disabled && popup.message.disabled && popup.at('select').disabled); assert.match(popup.hint, /Waiting/);
  popup.commit.click(); release(); await turn(); assert.equal(attempts.length, 2); assert.equal(ui.message.value, longMessage); assert.equal(popup.message.value, longMessage);
  assert.equal(ui.commit.disabled, false); assert.ok(ui.box(modified.path).checked);
  const reads = model.reads; ui.message.fill('New draft'); await turn(); assert.equal(popup.message.value, 'New draft'); assert.equal(model.reads, reads, 'typing does not re-read status');
});

test('large inventories page by group and color both filename and status with the native theme tokens', async t => {
  const deleted = { xy: ' D', path: 'gone' }, conflict = { xy: 'UU', path: 'merge' }, renamed = { xy: 'R ', path: 'new-name', from: 'old-name' };
  const tracked = Array.from({ length: 600 }, (_, i) => ({ xy: ' M', path: `tracked/${i}` }));
  const extra = Array.from({ length: 1200 }, (_, i) => ({ xy: '??', path: `loose/${i}` }));
  const { side, work, one } = await fixture(t, [modified, added, deleted, conflict, renamed, loose, ...tracked, ...extra]), ui = side.browser;
  assert.equal(ui.app.all('input').length, 40); assert.equal(ui.app.all('img').length, 0);
  ui.at('summary', 'Untracked files (1201)').click(); assert.equal(ui.app.all('input').length, 80);
  const css = await readFile(path.join(__dirname, '../../media/commit.css'), 'utf8');
  assert.match(css, /\.bw-file-name,\s*\.bw-file-status\s*\{\s*color:\s*inherit/);
  for (const [name, token, status] of [[modified.path, 'charts.blue', '[M] Worktree: modified'], [added.path, 'charts.green', '[A] Index: added'],
    [loose.path, 'charts.red', '[?] Untracked'], [deleted.path, 'descriptionForeground', '[D] Worktree: deleted'],
    [conflict.path, 'editorError.foreground', '[!] Conflict (UU)'], ['old-name → new-name', 'charts.purple', '[R] Index: renamed']]) {
    const box = ui.box(name), label = box.parent!; assert.equal(label.attrs.get('data-color'), token); assert.equal(box.type, 'checkbox');
    assert.deepEqual(label.all('span').map(n => n.className), ['bw-file-name', 'bw-file-status']); assert.ok(label.all('span')[1].textContent.startsWith(status));
    assert.ok(box.attrs.get('aria-label')?.includes(name)); assert.ok(css.includes(`[data-color="${token}"] { color: var(--vscode-${token.replace('.', '-')});`));
  }
  ui.at('button', 'Next').click(); assert.equal(ui.app.all('input').length, 80); ui.box('tracked/35').click(); await turn();
  assert.deepEqual([...work.get(one)!.checks], ['tracked/35']); assert.equal(side.state.files, undefined, 'a checkbox ack need not resend thousands of filenames');
  ui.at('button', 'Previous').click(); ui.at('button', 'Next').click(); assert.ok(ui.box('tracked/35').checked);
});

test('a hidden form acknowledges rejected checks and saves a late draft only to its original worktree', async t => {
  const { side, model, two, one, work, composer } = await fixture(t), ui = side.browser;
  const deliver = side.input.fire.bind(side.input); let lastEdit: unknown;
  side.input.fire = request => { if (isRequest(request) && request.type === 'draft') lastEdit = request; else deliver(request); };
  ui.message.fill(longMessage); ui.box(modified.path).click(); side.setVisible(false); await turn();
  assert.equal(work.get(one)!.checks.size, 0); model.active = two; composer.refresh(); side.setVisible(true); await turn();
  assert.ok(!ui.at('select').disabled); assert.equal(ui.message.value, ''); assert.equal(ui.box(modified.path).checked, false);
  side.input.fire = deliver; assert.ok(lastEdit); deliver(lastEdit); await turn(); assert.equal(ui.message.value, '');
  ui.message.fill('Only in the second worktree'); await turn(); ui.at('select').fill('0'); await turn();
  assert.equal(ui.message.value, longMessage); assert.equal(ui.box(modified.path).checked, false);
  ui.at('select').fill('1'); await turn(); assert.equal(ui.message.value, 'Only in the second worktree');
});

test('an unreadable or missing worktree leaves both actions visible, disabled and explained', async t => {
  const { model, side, composer, choices, two } = await fixture(t, []), ui = side.browser;
  assert.match(ui.hint, /No changed files/); model.readError = 'Cannot read status'; composer.refresh(); await turn();
  assert.equal(ui.notice, 'Cannot read status'); assert.equal(ui.at('select').disabled, false); ui.at('select').fill('1'); await turn(); assert.deepEqual(choices, [two]);
  model.readError = ''; model.active = undefined; model.repos = []; composer.refresh(); await turn();
  assert.ok(ui.commit.disabled && ui.push.disabled && ui.message.disabled); assert.ok(!ui.commit.hidden && !ui.push.hidden); assert.match(ui.hint, /Open a trusted local Git worktree/);
});

test('double-click or Enter on a file name opens its diff without toggling; stale handles are ignored', async t => {
  const { side, work, one, two, model, composer, diffs, toggles } = await fixture(t), ui = side.browser;
  ui.name(modified.path).fire('dblclick'); await turn();
  assert.deepEqual(diffs, [`${one.root}:${modified.path}`]); assert.equal(ui.box(modified.path).checked, false); assert.deepEqual(toggles, []);
  ui.name(added.path).fire('keydown', { key: 'Enter' }); await turn(); assert.equal(diffs.at(-1), `${one.root}:${added.path}`);
  const old = side.state; model.active = two; work.get(two)!.rows = [loose]; composer.refresh(); await turn();
  side.input.fire({ type: 'diff', frame: old.frame, file: 0 }); await turn(); assert.equal(diffs.length, 2, 'an old frame handle cannot open a diff in another worktree');
  assert.ok(!isRequest({ type: 'diff', frame: 1, file: '../secret' }));
});

test('the form follows branchwork.language (and the editor language on auto) without losing the draft', async t => {
  const { side, model, composer } = await fixture(t), ui = side.browser;
  assert.ok(ui.app.textContent.includes('Commit message')); ui.message.fill('草稿保留'); await turn();
  model.language = 'zh-cn'; composer.refresh(); await turn();
  assert.equal(side.state.locale, 'zh-cn'); assert.equal(ui.at('button', '提交').textContent, '提交'); assert.ok(ui.at('button', '提交并推送…'));
  assert.ok(ui.app.textContent.includes('提交说明')); assert.ok(ui.app.textContent.includes('分支: main')); assert.equal(ui.message.value, '草稿保留');
  model.language = 'en'; composer.refresh(); await turn(); assert.ok(ui.at('button', 'Commit and Push…')); assert.equal(ui.message.value, '草稿保留');
});
