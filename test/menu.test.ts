import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { compileFunction } from 'node:vm';
import { Repo, type RunOptions } from '../src/git';
import type { Host } from '../src/host';
import { gitSections } from '../src/branch/menu';
import { fixture } from './fixture';

type Row = { label: string; kind?: number; value: string; description?: string };
type Prompt = { title: string; detail: string; button: string };
async function desktop(t: TestContext, initial?: Repo) {
  let repo = initial, writes = 0, selections = 0, shown!: () => void;
  const ready = new Promise<void>(resolve => { shown = resolve; });
  const commands = new Map<string, (...args: unknown[]) => Promise<unknown>>(), calls: string[] = [], errors: string[] = [], prompts: Prompt[] = [];
  const items = new Map<string, { text: string; tooltip: string; command: string; visible: boolean }>();
  const steps: ((rows: Row[]) => Row | undefined)[] = [], answers: ((p: Prompt) => string | undefined)[] = [];
  const input: (string | undefined)[] = [], listeners = new Set<() => void>(), subscriptions: { dispose(): void }[] = [];
  const api = { StatusBarAlignment: { Left: 1 }, QuickPickItemKind: { Separator: -1 }, workspace: { textDocuments: [], notebookDocuments: [] },
    commands: { registerCommand(id: string, fn: (...args: unknown[]) => Promise<unknown>) { commands.set(id, fn); return { dispose: () => commands.delete(id) }; },
      async executeCommand(id: string, ...args: unknown[]) { calls.push(id); await commands.get(id)?.(...args); } },
    window: { tabGroups: { all: [] }, createStatusBarItem(id: string) {
      const item = { text: '', tooltip: '', command: '', visible: false, show() { this.visible = true; if (id === 'branchwork.branches') shown(); }, hide() { this.visible = false; }, dispose() {} };
      items.set(id, item); return item;
    }, showQuickPick(rows: Row[]) { const next = steps.shift(); assert.ok(next, 'unexpected picker'); return next(rows); },
    showInputBox() { assert.ok(input.length, 'unexpected input'); return input.shift(); }, showErrorMessage: (s: string) => { errors.push(s); }, showInformationMessage() {},
    showWarningMessage(title: string, opts: { modal: boolean; detail: string }, button: string) {
      assert.equal(opts.modal, true); const prompt = { title, detail: opts.detail, button }; prompts.push(prompt);
      const answer = answers.shift(); assert.ok(answer, 'unexpected approval'); return answer(prompt);
    } } };
  const refresh = () => listeners.forEach(fn => fn());
  const host = { get repo() { return repo; }, get repos() { return repo ? [repo] : []; }, context: { subscriptions }, refresh,
    selectRepo: async () => { selections++; return repo; }, onDidChange(fn: () => void) { listeners.add(fn); return { dispose: () => listeners.delete(fn) }; },
    runWrite: async (r: Repo, job: () => Promise<void>) => { assert.equal(r, repo); writes++; await job(); } };
  const entry = createRequire(__filename).resolve('../src/branch/index'), local = createRequire(entry), feature = {} as typeof import('../src/branch');
  compileFunction(await fs.readFile(entry, 'utf8'), ['exports', 'require'], { filename: entry })(feature, (id: string) => id === 'vscode' ? api : local(id));
  feature.registerBranches(host as unknown as Host); t.after(() => subscriptions.forEach(d => d.dispose()));
  const run = (id: string, ...args: unknown[]) => { const fn = commands.get(`branchwork.${id}`); assert.ok(fn); return fn(...args); };
  return { ready, items, steps, input, answers, prompts, calls, errors, run, refresh, get writes() { return writes; }, get selections() { return selections; }, setRepo(r?: Repo) { repo = r; refresh(); } };
}

class StatusOnly extends Repo {
  args: string[][] = [];
  override async run(args: readonly string[], o: RunOptions = {}): Promise<string> {
    this.args.push([...args]); assert.equal(o.env?.GIT_NO_LAZY_FETCH, '1'); assert.equal(o.env?.GIT_ALLOW_PROTOCOL, '');
    assert.ok(o.timeoutMs && o.timeoutMs <= 5000 && o.maxBytes && o.maxBytes <= 16384);
    if (args.includes('symbolic-ref')) return 'refs/heads/main\n';
    if (args.includes('for-each-ref') && args.includes('--count=1')) return `refs/heads/main\0${'a'.repeat(40)}\0refs/remotes/team/published\n`;
    if (args.includes('rev-list') && args.includes('--left-right') && args.some(a => /^--max-count=\d+$/.test(a))) return '2\t1\n';
    throw new Error('Unexpected status operation');
  }
  override async result(): Promise<never> { throw new Error('No Git process or transport is available in this status mock'); }
}

test('persistent Git button, grouped menu and shortcut hints; a burst of host events causes one bounded local status read', { timeout: 12000 }, async t => {
  const ui = await desktop(t), menu = ui.items.get('branchwork.gitMenu')!;
  assert.equal(menu.command, 'branchwork.gitMenu'); assert.ok(menu.visible && menu.text.includes('Git'));
  ui.steps.push(rows => { assert.deepEqual(rows.filter(r => r.value).map(r => r.value), ['branchwork.selectRepository', 'branchwork.clone']); return rows.at(-1); });
  await ui.run('gitMenu'); assert.deepEqual(ui.calls, ['branchwork.clone']); assert.equal(ui.selections, 0);
  const r = new StatusOnly(path.resolve('fixture-only')); ui.setRepo(r); for (let i = 0; i < 20; i++) ui.refresh();
  await ui.ready; assert.equal(r.args.length, 3); const status = ui.items.get('branchwork.branches')!;
  assert.ok(status.visible && status.text.includes('↑2 ↓1') && status.tooltip.includes('2 ahead, 1 behind') && status.tooltip.includes('local tracking data'));
  ui.steps.push(rows => {
    const sections = rows.filter(x => x.kind === -1); assert.ok(sections.length >= 5 && sections.every(x => !x.value));
    const values = new Set(rows.filter(r => r.kind !== -1).map(r => r.value));
    for (const id of ['commit', 'openCommitDialog', 'push', 'updateProject', 'pull', 'fetch', 'mergeBranch', 'rebaseBranch', 'newBranch', 'branches', 'showLog', 'shelves.focus', 'openWorkingDiff', 'insight.showLocalHistory', 'resolveConflicts', 'selectRepository', 'stashes', 'worktrees', 'createTag', 'clone']) assert.ok(values.has(`branchwork.${id}`), id);
    assert.equal(rows.find(r => r.value === 'branchwork.push')?.description, process.platform === 'darwin' ? 'Cmd+Shift+K' : 'Ctrl+Shift+K');
    return rows.find(r => r.value === 'branchwork.openCommitDialog');
  }); await ui.run('gitMenu'); assert.equal(ui.calls.at(-1), 'branchwork.openCommitDialog');
  for (const mac of [true, false]) assert.equal(gitSections(true, mac).flatMap(g => g.actions).find(x => x.value === 'branchwork.push')?.description, mac ? 'Cmd+Shift+K' : 'Ctrl+Shift+K');
  const contributions = JSON.parse(await fs.readFile(path.resolve(__dirname, '../../src/branch/contributions.json'), 'utf8'));
  assert.ok(contributions.menus['view/title'].some((x: { command: string; when: string; group: string }) => x.command === menu.command && x.when.includes('branchwork.changes') && x.group.startsWith('navigation')));
  ui.steps.push(rows => { ui.setRepo(undefined); ui.setRepo(r); return rows.find(x => x.value === 'branchwork.stashes'); }); await ui.run('gitMenu');
  assert.match(ui.errors.pop() ?? '', /active repository changed/); assert.ok(!ui.calls.includes('branchwork.stashes'));
  ui.setRepo(undefined); assert.equal(status.visible, false); assert.equal(menu.visible, true); assert.deepEqual(ui.errors, []);
});

test('Git menu opens real merge, rebase and new branch flows; cancelling their native approvals does not write', async t => {
  const r = await fixture(t); await r.run(['commit', '-q', '--allow-empty', '-m', 'base']); await r.run(['branch', 'topic']); const ui = await desktop(t, r);
  for (const [cmd, button] of [['mergeBranch', 'Merge'], ['rebaseBranch', 'Rebase'], ['newBranch', 'Create and Switch']]) {
    ui.steps.push(rows => rows.find(x => x.value === `branchwork.${cmd}`));
    if (cmd === 'newBranch') ui.input.push('proposed'); else ui.steps.push(rows => rows.find(x => x.value === 'refs/heads/topic'));
    ui.answers.push(p => { assert.equal(p.button, button); assert.ok(p.detail.includes(r.root)); return undefined; });
    await ui.run('gitMenu'); assert.equal(ui.prompts.at(-1)?.button, button);
  }
  assert.equal(ui.writes, 0); assert.deepEqual(ui.errors, []); assert.equal((await r.run(['branch', '--show-current'])).trim(), 'main'); assert.equal(await r.run(['branch', '--list', 'proposed']), '');
});

test('registered push rejects an invalid composer handoff before selection, shows the native preview and checks the pinned repo after it', async t => {
  const r = await fixture(t), holder = await fixture(t), bare = new Repo(path.join(holder.root, 'private-transport.git'));
  await r.run(['commit', '-q', '--allow-empty', '-m', 'base']); const base = (await r.run(['rev-parse', 'HEAD'])).trim();
  await holder.run(['clone', '--bare', '-q', '--no-local', '--', r.root, bare.root]); await r.run(['remote', 'add', 'team', bare.root]);
  await r.run(['fetch', '-q', '--no-tags', 'team']); await r.run(['branch', '--set-upstream-to=team/main']); await r.run(['commit', '-q', '--allow-empty', '-m', 'outgoing']);
  const head = (await r.run(['rev-parse', 'HEAD'])).trim(), ui = await desktop(t);
  await ui.run('push', r.root, head); assert.match(ui.errors.pop() ?? '', /active repository/); assert.equal(ui.selections, 0);
  ui.setRepo(r); await ui.run('push', holder.root, head); assert.match(ui.errors.pop() ?? '', /active repository/);
  await ui.run('push', r.root, undefined); assert.match(ui.errors.pop() ?? '', /successful commit ID/);
  await ui.run('push', r.root, base); assert.match(ui.errors.pop() ?? '', /committed tip changed/); assert.equal(ui.prompts.length, 0);
  ui.answers.push(p => { assert.match(p.title, /team.*main/); assert.ok(p.detail.includes('Outgoing: 1 commit') && p.detail.includes(head.slice(0, 12)) && !p.detail.includes('private-transport')); return undefined; });
  assert.equal(await ui.run('push', r.root, head), false); assert.equal(ui.writes, 0);
  ui.answers.push(p => { ui.setRepo(holder); ui.setRepo(r); return p.button; }); assert.equal(await ui.run('push'), false);
  assert.match(ui.errors.pop() ?? '', /active repository changed/); assert.equal((await bare.run(['rev-parse', 'refs/heads/main'])).trim(), base);
  ui.answers.push(p => p.button); assert.equal(await ui.run('push', r.root, head), true); assert.equal((await bare.run(['rev-parse', 'refs/heads/main'])).trim(), head);
  assert.equal(await ui.run('push'), false); assert.equal(ui.prompts.length, 3); assert.deepEqual(ui.errors, []);
});
