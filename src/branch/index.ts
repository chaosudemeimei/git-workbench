import * as vscode from 'vscode';
import * as path from 'node:path';
import type { Host } from '../host';
import { GitError, type Repo } from '../git';
import { gitSections } from './menu';
import { fetchUpstream, pushRequest, pushUpstream } from './remote';
import { branchStatus } from './status';
import { display } from './upstream';
import { guardBuffers } from './buffers';
import { compare, comparisonSides } from './compare';
import { changeBranch, updateProject, type Controls } from './operations';
import { current, inProgress, pinRepository, readBranches, recovery, short, type Branch, type Branches, type Operation } from './refs';

const branchesId = 'branchwork.branches', updateId = 'branchwork.updateProject', menuId = 'branchwork.gitMenu', resolveId = 'branchwork.resolveConflicts';
const label = display;
const filename = (value: string) => (value.split('/').pop() || 'file').replace(/[^\p{L}\p{N}._-]/gu, '_').slice(-120) || 'file';
const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 8000);
const title = (s: Branches) => `${path.basename(s.repo.root)} · ${current(s)}`;
type Item<K> = vscode.QuickPickItem & { value: K };
function pick<K>(items: Item<K>[], heading: string, hint: string) {
  return vscode.window.showQuickPick(items, { title: heading, placeHolder: hint, matchOnDescription: true, matchOnDetail: true, ignoreFocusOut: true });
}
function checkEditors(repo: Repo): void {
  const dirty = new Set<vscode.Uri>();
  for (const doc of [...vscode.workspace.textDocuments, ...vscode.workspace.notebookDocuments]) if (doc.isDirty && !doc.isClosed) dirty.add(doc.uri);
  for (const group of vscode.window.tabGroups.all) for (const tab of group.tabs) {
    if (!tab.isDirty || !tab.input || typeof tab.input !== 'object') continue;
    for (const key of ['uri', 'modified', 'result']) {
      const uri: unknown = (tab.input as Record<string, unknown>)[key];
      if (uri instanceof vscode.Uri) dirty.add(uri);
    }
  }
  if ([...dirty].some(uri => uri.scheme === 'untitled')) throw new Error('Save or close unsaved untitled editors first; their worktree cannot be determined.');
  guardBuffers(repo.root, [...dirty].filter(uri => ['file', 'vscode-remote', 'vscode-notebook-cell'].includes(uri.scheme)).map(uri => uri.fsPath));
}
interface Session { host: Host; repo: Repo; check(): void; ui: Controls }
async function showRecovery(session: Session, op: Operation, error?: string): Promise<void> {
  session.check();
  const open = 'Resolve Conflicts';
  const answer = await vscode.window.showWarningMessage(`${error ? error + '\n' : ''}${session.repo.root}\n${recovery(op)}`, open);
  if (answer === open) { session.check(); await vscode.commands.executeCommand(resolveId); }
}
async function interact<T>(host: Host, task: (session: Session) => Promise<T>, options: { root?: string; refsOnly?: boolean; remote?: boolean } = {}): Promise<T | undefined> {
  if (options.root !== undefined && host.repo?.root !== options.root) throw new Error('The active repository is not the one that was committed. Nothing was pushed.');
  const repo = host.repo ?? await host.selectRepo(); if (!repo) return;
  const pin = pinRepository(host, repo), check = pin.check;
  const ui: Controls = {
    guard: () => { check(); if (!options.refsOnly) checkEditors(repo); }, write: (r, job) => host.runWrite(r, job), refresh: () => host.refresh(),
    confirm: async p => await vscode.window.showWarningMessage(p.title, { modal: true, detail: p.detail }, p.button) === p.button
  };
  const session = { host, repo, check, ui };
  try { check(); return await task(session); }
  catch (e) {
    host.refresh();
    const op = pin.active() ? await inProgress(repo).catch(() => undefined) : undefined;
    const detail = options.remote && e instanceof GitError ? 'Git could not verify or complete the operation. Check the repository, upstream configuration and Git hooks before retrying.' : message(e);
    if (op && pin.active()) await showRecovery(session, op, detail === recovery(op) ? undefined : detail);
    else void vscode.window.showErrorMessage(detail);
  } finally { pin.dispose(); }
}
async function showComparison(ctx: Session, s: Branches, target: Branch): Promise<void> {
  const c = await compare(s, target.ref); ctx.check();
  const direction = `${current(s)} @ ${short(c.left)} → ${target.name} @ ${short(c.right)}`;
  if (!c.changes.length) { void vscode.window.showInformationMessage(`No changed files: ${direction}.`); return; }
  const file = await pick(c.changes.map((f, index) => ({ label: label(f.after), description: f.status, detail: f.before === f.after ? undefined : `From ${label(f.before)}`, value: index })),
    `Compare: ${direction}`, `${c.changes.length} changed paths · choose one to open its commit-to-commit diff`);
  if (!file) return;
  ctx.check(); const [left, right] = await comparisonSides(c, file.value); ctx.check();
  const f = c.changes[file.value];
  await vscode.commands.executeCommand('vscode.diff', ctx.host.textUri(filename(f.before), left), ctx.host.textUri(filename(f.after), right), `${label(f.after)} (${direction})`, { preview: true });
}
function inform(result: string | undefined): void { if (result) void vscode.window.showInformationMessage(result); }
async function update(ctx: Session, s: Branches, mode: 'pull' | 'update' = 'update'): Promise<void> {
  inform(await updateProject(s, ctx.ui, mode));
}
async function create(ctx: Session, s: Branches): Promise<void> {
  ctx.check(); if (s.operation) throw new Error(recovery(s.operation));
  const name = await vscode.window.showInputBox({ title: `Create and switch: ${title(s)}`, prompt: 'New local branch name', ignoreFocusOut: true });
  if (!name) return; ctx.check(); inform(await changeBranch(s, { kind: 'create', name }, ctx.ui));
}
async function chooseTarget(ctx: Session, kind: 'merge' | 'rebase'): Promise<void> {
  const s = await readBranches(ctx.repo); ctx.check();
  if (s.operation) throw new Error(recovery(s.operation));
  if (!s.branch || !s.head) throw new Error('Check out a local branch with an initial commit first.');
  const targets = s.refs.filter(b => b.ref !== s.branch).map(b => ({ label: label(b.name), description: `${b.kind === 'local' ? 'Local' : 'Remote-tracking'} · ${short(b.oid)}`, detail: display(b.ref), value: b.ref }));
  if (!targets.length) throw new Error('No other local or remote-tracking branch is available. Create a branch or fetch the intended ref with Git first.');
  const choice = await pick(targets, `${kind === 'merge' ? 'Merge into' : 'Rebase'} ${title(s)}`, kind === 'merge' ? 'Choose the branch to merge into current' : 'Choose the base onto which to replay current');
  if (!choice) return; ctx.check(); inform(await changeBranch(s, { kind, ref: choice.value }, ctx.ui));
}
async function branchPicker(ctx: Session): Promise<void> {
  const s = await readBranches(ctx.repo); ctx.check();
  const items: Item<'create' | 'update' | 'recovery' | Branch>[] = s.operation ? [
    { label: `$(warning) Git ${s.operation} in progress…`, description: 'Recovery steps and Resolve Conflicts', value: 'recovery' }
  ] : [
    { label: '$(add) New Branch and Switch…', description: 'Create at the displayed HEAD', value: 'create' },
    { label: '$(arrow-down) Update Project…', description: 'Configured upstream · fast-forward only', value: 'update' }
  ];
  for (const b of s.refs) {
    const here = b.ref === s.branch;
    items.push({ label: `${here ? '$(check) ' : ''}${label(b.name)}`, description: `${here ? 'Current · ' : ''}${b.kind === 'local' ? 'Local' : 'Remote-tracking'} · ${short(b.oid)}`, value: b });
  }
  const choice = await pick(items, `Branches: ${title(s)}`, 'Choose a branch to compare or act on, or select a project action');
  if (!choice) return; ctx.check();
  const b = choice.value;
  if (b === 'recovery') { await showRecovery(ctx, s.operation!); return; }
  if (b === 'update') { await update(ctx, s); return; }
  if (b === 'create') { await create(ctx, s); return; }
  if (b.ref === s.branch) { await vscode.commands.executeCommand('branchwork.showLog'); return; }
  const actions: Item<'switch' | 'compare' | 'merge' | 'rebase'>[] = [];
  if (!s.operation && b.kind === 'local') actions.push({ label: 'Switch to This Local Branch…', value: 'switch' });
  if (s.head) actions.push({ label: 'Compare with Current…', detail: `${current(s)} (left) → ${b.name} (right)`, value: 'compare' });
  if (!s.operation && s.branch && s.head) actions.push({ label: 'Merge into Current…', detail: `${b.name} into ${current(s)}`, value: 'merge' },
    { label: 'Rebase Current onto This Branch…', detail: `${current(s)} onto ${b.name}`, value: 'rebase' });
  if (!actions.length) { void vscode.window.showInformationMessage('No action is available for this branch until HEAD has a commit.'); return; }
  const action = await pick(actions, `${b.ref} @ ${short(b.oid)}`, `Current checkout: ${title(s)}`);
  if (!action) return; ctx.check();
  if (action.value === 'compare') { await showComparison(ctx, s, b); return; }
  const result = await changeBranch(s, { kind: action.value, ref: b.ref }, ctx.ui); if (result) void vscode.window.showInformationMessage(result);
}
async function gitMenu(host: Host): Promise<void> {
  const repo = host.repo, pin = repo && pinRepository(host, repo);
  try {
    const items: Item<string>[] = [];
    for (const section of gitSections(!!repo, process.platform === 'darwin')) {
      items.push({ label: section.label, kind: vscode.QuickPickItemKind.Separator, value: '' }, ...section.actions);
    }
    const action = await pick(items, repo ? `Git: ${display(repo.root)}` : 'Git', repo ? 'Choose a Git action' : 'Select or clone a repository');
    if (!action?.value) return; pin?.check();
    await vscode.commands.executeCommand(action.value);
  } finally { pin?.dispose(); }
}

export function registerBranches(host: Host): void {
  const status = vscode.window.createStatusBarItem(branchesId, vscode.StatusBarAlignment.Left, 50);
  status.name = 'Branchwork Current Branch and Repository'; status.command = branchesId;
  const menu = vscode.window.createStatusBarItem(menuId, vscode.StatusBarAlignment.Left, 51);
  menu.name = 'Branchwork Git Menu'; menu.text = '$(source-control) Git'; menu.command = menuId;
  menu.tooltip = 'Open Git Menu'; menu.accessibilityInformation = { label: 'Open Git Menu' }; menu.show();

  let generation = 0, previous: Repo | undefined, running = false, disposed = false, timer: ReturnType<typeof setTimeout> | undefined;
  // Coalesce host events, including events during a slow read. Never poll or paint a previous worktree.
  const schedule = () => { clearTimeout(timer); timer = setTimeout(() => { timer = undefined; void paint(); }, 160); };
  async function paint() {
    const epoch = generation, repo = host.repo;
    if (running || disposed || !repo) return;
    running = true;
    try {
      const a = await branchStatus(repo);
      if (epoch !== generation || repo !== host.repo || disposed) return;
      const c = a.counts, prefix = c?.limited ? '≥' : '';
      const counts = c ? ` ↑${prefix}${c.ahead} ↓${prefix}${c.behind}` : a.upstream ? ' ↑? ↓?' : '';
      const tracking = a.upstream ? `${display(a.upstream)} · ${c ? `${prefix}${c.ahead} ahead, ${prefix}${c.behind} behind${c.limited ? ' (bounded estimate)' : ''}` : 'counts unavailable'}` : 'No upstream';
      status.text = `$(git-branch) ${label(current(a))}${counts} · ${label(path.basename(repo.root))}`;
      status.tooltip = `${display(repo.root)}\n${display(a.branch) || 'Detached HEAD'} @ ${a.head || 'no commits'}\n${tracking} (local tracking data)\nOpen Branches`;
      status.accessibilityInformation = { label: `${display(current(a))}, ${tracking}, open branches` }; status.show();
    } catch { if (epoch === generation && !disposed) status.hide(); }
    finally { running = false; if (!disposed && epoch !== generation && host.repo && !timer) schedule(); }
  }
  const refresh = () => {
    generation++; clearTimeout(timer); timer = undefined;
    if (!host.repo || previous !== host.repo) status.hide(); previous = host.repo;
    if (host.repo) schedule();
  };
  const subs = host.context.subscriptions;
  subs.push(status, menu, (host.onDidChangeHistory ?? host.onDidChange)(refresh), { dispose: () => { disposed = true; generation++; clearTimeout(timer); } });
  function register<T>(id: string, task: (...args: unknown[]) => Promise<T>, failure?: T) {
    subs.push(vscode.commands.registerCommand(id, (...args: unknown[]) => task(...args).catch(e => { void vscode.window.showErrorMessage(message(e)); return failure; })));
  }
  register(menuId, () => gitMenu(host));
  register(branchesId, () => interact(host, branchPicker));
  register('branchwork.newBranch', () => interact(host, async ctx => create(ctx, await readBranches(ctx.repo))));
  register('branchwork.mergeBranch', () => interact(host, ctx => chooseTarget(ctx, 'merge')));
  register('branchwork.rebaseBranch', () => interact(host, ctx => chooseTarget(ctx, 'rebase')));
  register(updateId, () => interact(host, async ctx => update(ctx, await readBranches(ctx.repo)), { remote: true }));
  register('branchwork.pull', () => interact(host, async ctx => update(ctx, await readBranches(ctx.repo), 'pull'), { remote: true }));
  register('branchwork.fetch', () => interact(host, async ctx => inform(await fetchUpstream(await readBranches(ctx.repo), ctx.ui)), { refsOnly: true, remote: true }));
  register('branchwork.push', async (...args) => {
    const expected = pushRequest(args);
    return await interact(host, async ctx => {
      const report = await pushUpstream(await readBranches(ctx.repo), ctx.ui, expected);
      inform(report?.message); return report?.pushed === true;
    }, { root: expected?.root, refsOnly: true, remote: true }) ?? false;
  }, false);
  refresh();
}
