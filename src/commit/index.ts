import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { Repo } from '../git';
import type { Host } from '../host';
import { Changelists } from './changelists';
import { boundedStatus, canRevert, ChangesTree, type ChangesNode, GroupNode, isUntracked, sameChange, statusAppearance, WorktreeNode } from './changesTree';
import { registerComposer, type ComposerScope } from './composer';
import { ChangesDecorations } from './decorations';
import { applyFileAction, prepareFileAction } from './fileActions';
import { CheckedPaths, DirectoryNode, FileNode, fullLabel, LayoutPreference, type LayoutScope } from './layout';
import { type Change, commitFiles, parts, printable, selectedPaths } from './repository';
import { type Shelf, dropShelf, restoreShelf, shelveFiles, shelfPaths, shelves } from './shelves';
import { workingDiff } from './workingDiff';

const changesId = 'branchwork.changes', shelvesId = 'branchwork.shelves';
const stale = () => new Error('The view changed. Select the file, worktree or shelf again.');
const docName = (file: string) => (file.split('/').pop() || 'file').replace(/[^\p{L}\p{N}._-]/gu, '_').slice(-120);
const preview = (paths: string[]) => paths.slice(0, 10).map(printable).join('\n') + (paths.length > 10 ? `\n…and ${paths.length - 10} more` : '');
const errorText = (e: unknown) => e instanceof Error ? e.message : String(e);
// Preserve native separators in visible and confirmed worktree paths (including Windows drive and UNC roots).
const visiblePath = (p: string) => p.split(path.sep).map(printable).join(path.sep);
const rootPath = (repo: Repo) => visiblePath(repo.root);

function treeItem(node: Exclude<ChangesNode, WorktreeNode>, checks: CheckedPaths, decorations: ChangesDecorations): vscode.TreeItem {
  const state = vscode.TreeItemCollapsibleState;
  if (node instanceof GroupNode) {
    const item = new vscode.TreeItem(node.label, !node.children.length ? state.None : node.unversioned ? state.Collapsed : state.Expanded);
    item.id = node.id; item.description = String(node.count); item.contextValue = 'branchworkChangeGroup';
    item.iconPath = new vscode.ThemeIcon(node.unversioned ? 'files' : 'source-control');
    item.accessibilityInformation = { label: `${node.label}, ${node.count} changes in ${rootPath(node.view.repo)}` }; return item;
  }
  if (node instanceof DirectoryNode) {
    const item = new vscode.TreeItem(node.label, node.children.length ? state.Collapsed : state.None);
    item.id = node.id; item.contextValue = 'branchworkChangeDirectory'; item.iconPath = vscode.ThemeIcon.Folder;
    item.tooltip = printable(node.path); item.accessibilityInformation = { label: `Directory ${item.tooltip}` }; return item;
  }
  const item = new vscode.TreeItem(node.label, state.None), row = node.change, label = fullLabel(row), look = statusAppearance(row.xy);
  item.id = node.id; item.description = `[${look.badge}] ${look.text}`;
  item.contextValue = isUntracked(row) ? 'branchworkFileUntracked' : canRevert(row) ? 'branchworkFileRevertible' : 'branchworkFileTracked';
  decorations.file(item, look);
  item.checkboxState = checks.has(node.view.repo.root, row.path) ? vscode.TreeItemCheckboxState.Checked : vscode.TreeItemCheckboxState.Unchecked;
  item.tooltip = `${label}\n${look.text}\n${rootPath(node.view.repo)}\nOpen Working Diff (HEAD ↔ disk). Check to include the full working version.`;
  item.accessibilityInformation = { label: `${label}, ${look.text}, worktree ${rootPath(node.view.repo)}` };
  item.command = { command: 'branchwork.openWorkingDiff', title: 'Open Working Diff', arguments: [node] }; return item;
}
class ShelfItem extends vscode.TreeItem {
  constructor(readonly repo: Repo, readonly shelf: Shelf, readonly version: number) {
    super(printable(shelf.label)); this.id = JSON.stringify([repo.root, shelf.ref]); this.contextValue = 'branchworkShelf';
    this.iconPath = new vscode.ThemeIcon('archive'); this.description = `${shelf.count} paths · ${new Date(shelf.created).toLocaleString()}`;
    this.tooltip = `${printable(shelf.label)}\n${this.description}\n${shelf.ref}`;
    this.accessibilityInformation = { label: `${printable(shelf.label)}, ${this.description}` };
  }
}
/** Only resolve dirty editor paths. Discovered roots are canonical; supported Git targets cannot traverse symlinks. */
function editorPath(p: string, budget = 64): string {
  if (!budget) throw new Error('Cannot safely resolve a dirty editor path. Save or close that editor first.');
  try { return realpathSync.native(p); } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT' || path.dirname(p) === p) throw e;
    // A deleted file may still have a dirty model under a junction or a dangling symlink.
    const dir = path.dirname(p);
    if (lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) return editorPath(path.resolve(dir, readlinkSync(p)), budget - 1);
    return path.join(editorPath(dir, budget - 1), path.basename(p));
  }
}
function guardSaved(repo: Repo, files: string[]): void {
  const norm = (p: string) => process.platform === 'win32' || process.platform === 'darwin' ? p.normalize('NFC').toLowerCase() : p;
  const targets = new Set(files.map(p => norm(repo.workPath(p)))), seen = new Set<string>();
  function check(uri?: vscode.Uri) {
    if (!uri || !['file', 'vscode-remote', 'vscode-notebook-cell'].includes(uri.scheme)) return;
    const p = path.resolve(uri.fsPath); if (seen.has(p)) return; seen.add(p);
    if (targets.has(norm(p)) || targets.has(norm(editorPath(p)))) throw new Error('Save the selected dirty editor buffers before changing these files.');
  }
  for (const d of [...vscode.workspace.textDocuments, ...vscode.workspace.notebookDocuments]) if (d.isDirty) check(d.uri);
  for (const group of vscode.window.tabGroups.all) for (const tab of group.tabs) {
    if (!tab.isDirty || !tab.input || typeof tab.input !== 'object') continue;
    for (const key of ['uri', 'modified', 'result']) {
      const uri: unknown = (tab.input as Record<string, unknown>)[key]; if (uri instanceof vscode.Uri) check(uri);
    }
  }
}
async function confirm(repo: Repo, action: string, detail: string): Promise<boolean> {
  return await vscode.window.showWarningMessage(`${action}?`, { modal: true, detail: `Worktree: ${rootPath(repo)}\n\n${detail}` }, action) === action;
}
const sameStrings = (a: readonly string[], b: readonly string[]) => {
  if (a.length !== b.length) return false;
  const right = [...b].sort(); return [...a].sort().every((s, i) => s === right[i]);
};
const sameRows = (a: readonly Change[], b: readonly Change[]) => {
  const key = (c: Change) => JSON.stringify([c.path, c.from, c.xy]); return sameStrings(a.map(key), b.map(key));
};

export function registerCommit(host: Host): void {
  const subs = host.context.subscriptions, lists = new Changelists(host.context.globalState);
  const checks = new CheckedPaths(), preference = new LayoutPreference(host.context.workspaceState);
  const tree = new ChangesTree(host, lists, checks, preference), updates = new vscode.EventEmitter<ChangesNode | undefined>();
  const decorations = new ChangesDecorations(vscode);
  subs.push(decorations, vscode.window.registerFileDecorationProvider(decorations));
  let shelfVersion = 0, previous = host.repo, inventory = host.repos;
  function describe() {
    const repo = host.repo;
    changesView.description = repo && `Active: ${printable(path.basename(repo.root) || repo.root)} · ${printable(lists.state(repo.root).active)} · ${preference.mode === 'flat' ? 'Flat List' : 'Directory Tree'}`;
  }
  async function rootItem(node: WorktreeNode) {
    const branch = printable(await tree.branch(node)), active = node.repo === host.repo;
    const item = new vscode.TreeItem(`${printable(node.name)} · ${branch}`, active ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed);
    item.id = node.id; item.contextValue = active ? 'branchworkActiveWorktree' : 'branchworkWorktree';
    item.description = `${active ? 'Active · ' : ''}#${node.slot + 1} · ${rootPath(node.repo)}`;
    decorations.worktree(item, node.accent);
    item.tooltip = `${item.label}\n${item.description}\nChangelist: ${printable(lists.state(node.repo.root).active)}`;
    item.accessibilityInformation = { label: `Worktree ${node.slot + 1}, ${item.label}, ${rootPath(node.repo)}${active ? ', active for commit' : ''}` }; return item;
  }
  const changesView: vscode.TreeView<ChangesNode> = vscode.window.createTreeView<ChangesNode>(changesId, {
    canSelectMany: true, manageCheckboxStateManually: true, treeDataProvider: {
      onDidChangeTreeData: updates.event,
      getTreeItem: node => node instanceof WorktreeNode ? rootItem(node) : treeItem(node, checks, decorations),
      async getChildren(node) {
        if (!node) { describe(); return tree.roots(); }
        if (node instanceof WorktreeNode) {
          // A collapsed inactive checkout isn't watched. Re-read its branch alongside its first fresh inventory.
          const relabel = node.repo !== host.repo && !node.frame;
          if (relabel) node.branch = undefined;
          const [snapshot] = await Promise.all([tree.snapshot(node), relabel ? tree.branch(node) : undefined]);
          if (relabel && snapshot && tree.current(snapshot.view)) updates.fire(node);
          return snapshot?.groups ?? [];
        }
        return (node instanceof GroupNode || node instanceof DirectoryNode) && tree.current(node.view) ? node.children : [];
      }
    }
  });
  const shelfView = vscode.window.createTreeView<ShelfItem>(shelvesId, {
    treeDataProvider: { onDidChangeTreeData: host.onDidChange, getTreeItem: item => item, async getChildren(item) {
      const repo = host.repo; if (item || !repo) return [];
      const version = ++shelfVersion, found = await shelves(repo);
      return version === shelfVersion && host.repo === repo ? found.map(s => new ShelfItem(repo, s, version)) : [];
    } }
  });
  function active(repo: Repo) {
    if (host.repo !== repo || !host.repos.includes(repo)) throw new Error(`Select ${rootPath(repo)} as the active worktree first.`);
  }
  function setCheck(view: LayoutScope, row: Change, checked: boolean, fromTree: boolean): boolean {
    const peers = tree.published(view)?.files.get(row.path);
    if (!peers?.some(n => sameChange(n.change, row)) || checks.has(view.repo.root, row.path) === checked) return false;
    checks.set(view.repo.root, row.path, checked);
    if (!fromTree || peers.length > 1) for (const node of peers) updates.fire(node);
    return true;
  }
  function clear(repo: Repo, rows: Change[]) { for (const c of rows) checks.set(repo.root, c.path, false); }
  const sessions = new WeakMap<ComposerScope, LayoutScope>(), submitting = new Set<Repo>();
  const selected = (repo: Repo, rows: readonly Change[]) => rows.filter(row => checks.has(repo.root, row.path));
  function session(scope: ComposerScope) {
    active(scope.repo);
    const view = sessions.get(scope), snapshot = view && tree.published(view);
    if (!snapshot || snapshot.view.repo !== scope.repo || snapshot.view.list !== scope.list || snapshot.rows !== scope.rows) throw stale();
    return snapshot;
  }
  const composer = registerComposer(host, {
    async read() {
      const repo = host.repo, root = tree.roots().find(n => n.repo === repo); if (!repo || !root) return;
      const [snapshot, branch] = await Promise.all([tree.snapshot(root, () => host.repo === repo), tree.branch(root)]);
      if (!snapshot || host.repo !== repo || !tree.current(snapshot.view)) return;
      const scope = { repo, list: snapshot.view.list, branch, slot: root.slot, rows: snapshot.rows, checked: [...new Set(selected(repo, snapshot.rows).map(c => c.path))] };
      sessions.set(scope, snapshot.view); return scope;
    },
    toggle(scope, row, checked) {
      const snapshot = session(scope);
      if (!snapshot.files.get(row.path)?.some(n => sameChange(row, n.change))) throw stale();
      if (setCheck(snapshot.view, row, checked, false)) composer.refresh();
    },
    async diff(scope, row) {
      const snapshot = session(scope);
      if (!snapshot.files.get(row.path)?.some(n => sameChange(row, n.change))) throw stale();
      const d = await workingDiff(scope.repo, row); session(scope);
      await vscode.commands.executeCommand('vscode.diff', host.textUri(`HEAD-${docName(d.previous)}`, d.before),
        host.textUri(`disk-${docName(d.path)}`, d.after), `${fullLabel(row)} (HEAD ↔ Working Tree)`, { preview: true });
    },
    async submit(scope, rows, message, push) {
      const { repo, list } = scope;
      if (submitting.has(repo)) throw new Error('A commit is already in progress for this worktree.');
      const expected = rows.map(c => ({ ...c }));
      if (!expected.length) throw new Error('Check files in the active changelist first.');
      if (!message.trim() || message.includes('\0')) throw new Error('Enter a non-empty commit message without NUL.');
      const files = expected.flatMap(parts);
      function guard() {
        const now = selected(repo, session(scope).rows);
        if (!sameRows(now, expected) || !sameStrings([...new Set(now.map(c => c.path))], scope.checked)) throw stale();
        guardSaved(repo, files);
      }
      submitting.add(repo);
      try {
        guard();
        // The explicit Commit button is confirmation for ordinary edits. Do not silently replace a
        // different staged version when both sides of the index/worktree boundary have changes.
        const partial = expected.filter(c => c.xy !== '??' && c.xy[0] !== ' ' && c.xy[1] !== ' ');
        if (partial.length && !await confirm(repo, 'Commit Checked Files', `Changelist: ${printable(list)}\n${partial.length} selected path(s) have both staged and unstaged changes. Commit their full on-disk versions instead of the staged versions? Unchecked files stay as they are.\n\n${preview(partial.flatMap(parts))}`)) return false;
        let oid: string;
        try {
          oid = await host.runWrite(repo, async () => {
            guard(); const live = lists.files(repo.root, await boundedStatus(repo)).filter(row => !row.path.endsWith('/'));
            guard(); if (!sameRows(live, scope.rows) || !sameRows(selected(repo, live), expected)) throw stale();
            const result = await commitFiles(repo, expected, message); clear(repo, expected); return result;
          });
        } finally { host.refresh(); }
        const summary = `Committed ${expected.length} checked change(s) in ${rootPath(repo)}: ${oid.slice(0, 12)}`;
        if (!push) void vscode.window.showInformationMessage(summary);
        else {
          // Never nest the push in runWrite or retry the commit. The push handler checks this exact worktree and HEAD.
          try {
            const pushed = await vscode.commands.executeCommand<boolean>('branchwork.push', repo.root, oid);
            if (pushed === true) void vscode.window.showInformationMessage(`${summary}. Push completed.`);
            else void vscode.window.showWarningMessage(`${summary}. The local commit is kept; no successful push was confirmed.`);
          } catch (e) { void vscode.window.showWarningMessage(`${summary}. The local commit is kept. Push did not complete: ${errorText(e)}`); }
        }
        return true; // success is the local commit, including when the separate push was cancelled
      } finally { submitting.delete(repo); }
    }
  });
  subs.push(updates, changesView, shelfView, changesView.onDidChangeCheckboxState(({ items }) => {
    let changed = false;
    for (const [node, state] of items) if (node instanceof FileNode && setCheck(node.view, node.change, state === vscode.TreeItemCheckboxState.Checked, true)) changed = true;
    if (changed) composer.refresh();
  }), changesView.onDidCollapseElement(({ element }) => {
    if (element instanceof WorktreeNode && element.repo !== host.repo) tree.collapse(element);
  }), host.onDidChange(() => {
    shelfVersion++; const roots = tree.roots(), rescan = inventory !== host.repos;
    // Runtime save/focus/Git events concern the active checkout. Keep inactive expanded trees cached.
    for (const root of roots) if (rescan || root.repo === host.repo || root.repo === previous) {
      tree.invalidate(root, true); if (!rescan) updates.fire(root);
    }
    if (rescan) updates.fire(undefined);
    previous = host.repo; inventory = host.repos; describe(); composer.refresh();
  }));

  if (host.onDidChangeFiles) subs.push(host.onDidChangeFiles(repo => {
    const root = tree.roots().find(n => n.repo === repo);
    if (root) { tree.invalidate(root, false); updates.fire(root); }
  }));
  type Item = FileNode | ShelfItem;
  type Write = (job: () => Promise<unknown>) => Promise<void>;
  function assertCurrent(item: Item | DirectoryNode) {
    if (item instanceof ShelfItem ? item.version !== shelfVersion || host.repo !== item.repo : !tree.current(item.view)) throw stale();
  }
  function register(id: string, fn: (arg?: unknown, multi?: unknown) => Promise<void>) {
    subs.push(vscode.commands.registerCommand(`branchwork.${id}`, async (...args: [unknown?, unknown?]) => {
      try { await fn(...args); } catch (e) { const s = errorText(e); host.log(s); void vscode.window.showErrorMessage(s); }
    }));
  }
  register('commit', () => composer.open()); register('openCommitDialog', () => composer.open(true));
  register('activateCommitRepository', async (...args) => {
    if (!args.length) { await host.selectRepo(); return; }
    const node = args[0]; if (!(node instanceof WorktreeNode) || !tree.open(node)) throw stale();
    await host.selectRepo(node.repo);
  });
  register('toggleChangesLayout', async () => {
    await preference.toggle(); for (const root of tree.roots()) tree.invalidate(root, false);
    describe(); updates.fire(undefined); composer.refresh();
  });
  function singleFile(args: [unknown?, unknown?], action: string, singleOnly = false) {
    // An unresolved old context handle is not a palette invocation. Never substitute a highlighted file for it.
    const file = args.length ? args[0] : changesView.selection.length === 1 ? changesView.selection[0] : undefined;
    if (!(file instanceof FileNode)) throw new Error(`Select a changed file to ${action}.`);
    if (singleOnly && Array.isArray(args[1]) && args[1].length && (args[1].length !== 1 || args[1][0] !== file)) throw new Error('Select exactly one file for this action.');
    assertCurrent(file); return file;
  }
  register('openWorkingDiff', async (...args) => {
    const file = singleFile(args, 'open its working diff');
    const d = await workingDiff(file.view.repo, file.change); assertCurrent(file);
    await vscode.commands.executeCommand('vscode.diff', host.textUri(`HEAD-${docName(d.previous)}`, d.before),
      host.textUri(`disk-${docName(d.path)}`, d.after), `${fullLabel(file.change)} (HEAD ↔ Working Tree)`, { preview: true });
  });
  for (const [id, kind, action] of [['revertLocalChanges', 'revert', 'Revert Local Changes'], ['addToGitignore', 'ignore', 'Add to .gitignore']] as const) {
    register(id, async (...args) => {
      const file = singleFile(args, action, true), repo = file.view.repo;
      const guard = () => { assertCurrent(file); active(repo); guardSaved(repo, kind === 'ignore' ? [file.change.path, '.gitignore'] : [file.change.path]); };
      guard(); const plan = await prepareFileAction(repo, file.change, kind); guard();
      const name = printable(file.change.path), detail = kind === 'revert'
        ? `Path: ${name}\n\n${file.change.xy[1] === 'D' ? 'Recreate this missing file' : 'Replace the unstaged working version of this file'} using its current staged (index) version, not HEAD. Staged content and other working paths are kept.${plan.original ? '\n\nKeep the displaced file for recovery in this worktree’s Git directory (branchwork-revert-*/original). It is not staged or pushed. Its location will be shown; it stays there until you remove it.' : ''}`
        : `Path: ${name}\n\nAppend the literal rule ${plan.pattern!} to the worktree’s root .gitignore. This does not delete or stage either file.`;
      if (!await confirm(repo, action, detail)) return;
      let recovery: string | undefined;
      try { recovery = await host.runWrite(repo, () => applyFileAction(plan, guard)); } finally { host.refresh(); }
      void vscode.window.showInformationMessage(kind === 'revert' ? `Restored ${name} from the index.${recovery ? ` Previous working file: ${visiblePath(recovery)}` : ''}` : `Added ${name} to the root .gitignore.`);
    });
  }
  function command(id: string, fn: (repo: Repo, write: Write, item?: Item, multi?: unknown) => Promise<void>) {
    register(id, async (arg, multi) => {
      if (arg instanceof DirectoryNode || arg instanceof GroupNode || arg instanceof WorktreeNode) throw new Error('Select a file, not a directory, group or worktree.');
      const item = arg instanceof FileNode || arg instanceof ShelfItem ? arg : undefined;
      if (!item && Array.isArray(multi)) throw stale();
      if (item) assertCurrent(item);
      const repo = (item instanceof FileNode ? item.view.repo : item?.repo) ?? host.repo ?? await host.selectRepo(); if (!repo) return;
      active(repo); const list = lists.state(repo.root).active;
      const write: Write = async job => {
        try { await host.runWrite(repo, () => {
          active(repo); if (lists.state(repo.root).active !== list) throw stale();
          if (item) assertCurrent(item); return job();
        }); } finally { host.refresh(); }
      };
      await fn(repo, write, item, multi);
    });
  }
  async function checkedRows(repo: Repo) {
    const list = lists.state(repo.root).active, all = await boundedStatus(repo);
    active(repo); if (lists.state(repo.root).active !== list) throw stale();
    return selected(repo, lists.files(repo.root, all));
  }
  async function focusChecks() {
    await vscode.commands.executeCommand(`${changesId}.focus`);
    void vscode.window.showInformationMessage('Check files in the active changelist first. Highlighting a row does not check it.');
  }
  command('createChangelist', async (repo, write) => {
    const name = await vscode.window.showInputBox({ title: 'Create and switch to changelist', prompt: 'Unassigned files stay in Default. Move files to this list explicitly.' });
    if (name !== undefined) await write(() => lists.create(repo.root, name));
  });
  command('switchChangelist', async (repo, write) => {
    const s = lists.state(repo.root), pick = await vscode.window.showQuickPick(s.names.map(n => ({ label: printable(n), description: n === s.active ? 'Active' : undefined, name: n })), { title: 'Switch changelist' });
    if (pick) await write(() => lists.switchTo(repo.root, pick.name));
  });
  command('moveToChangelist', async (repo, write, item, multi) => {
    let rows: Change[];
    if (item instanceof FileNode) {
      const selectedNodes = Array.isArray(multi) ? multi : changesView.selection;
      const context = selectedNodes.includes(item) ? selectedNodes : [item];
      for (const v of context) {
        if (!(v instanceof FileNode || v instanceof DirectoryNode) || v.view !== item.view) throw stale();
        assertCurrent(v);
      }
      rows = context.filter((v): v is FileNode => v instanceof FileNode).map(v => v.change);
    } else rows = await checkedRows(repo);
    if (!rows.length) return focusChecks();
    const s = lists.state(repo.root), dest = s.names.filter(n => n !== s.active);
    if (!dest.length) { void vscode.window.showInformationMessage('Create another changelist first.'); return; }
    const pick = await vscode.window.showQuickPick(dest.map(n => ({ label: printable(n), name: n })), { title: `Move ${rows.length} change(s) to changelist` });
    if (pick) await write(async () => {
      await selectedPaths(repo, rows, {});
      if (repo !== host.repo || lists.state(repo.root).active !== s.active) throw stale();
      if (item) assertCurrent(item);
      await lists.move(repo.root, rows, pick.name);
    });
  });
  async function shelve(repo: Repo, write: Write, all: boolean) {
    const rows = all ? await boundedStatus(repo) : await checkedRows(repo);
    if (!rows.length) { if (!all) return focusChecks(); void vscode.window.showInformationMessage('No changes to shelve.'); return; }
    const files = rows.flatMap(parts);
    const name = await vscode.window.showInputBox({ title: all ? 'Shelve all changelists' : 'Shelve checked files', prompt: 'Shelf name', validateInput: s => s.trim() && s.length <= 200 ? undefined : 'Enter 1 to 200 characters.' });
    if (!name || !await confirm(repo, all ? 'Shelve All Changes' : 'Shelve Checked Files', `Save the index and working versions to “${printable(name)}”, then return these paths to HEAD. Includes selected untracked files.\n\n${preview(files)}`)) return;
    await write(async () => { guardSaved(repo, files); await shelveFiles(repo, rows, name); clear(repo, rows); });
  }
  command('shelveSelected', (repo, write) => shelve(repo, write, false));
  command('shelveAll', (repo, write) => shelve(repo, write, true));
  async function chooseShelf(repo: Repo, item?: Item): Promise<Shelf | undefined> {
    if (item instanceof ShelfItem) return item.shelf;
    const options = (await shelves(repo)).map(s => ({ label: printable(s.label), description: new Date(s.created).toLocaleString(), shelf: s }));
    if (!options.length) { void vscode.window.showInformationMessage('No Branchwork shelves in this repository.'); return; }
    return (await vscode.window.showQuickPick(options, { title: 'Choose a Branchwork shelf' }))?.shelf;
  }
  command('restoreShelf', async (repo, write, item) => {
    const shelf = await chooseShelf(repo, item); if (!shelf) return;
    const files = await shelfPaths(repo, shelf);
    if (await confirm(repo, 'Restore Shelf', `Restore staged and working versions from “${printable(shelf.label)}”. Conflicting paths will not be overwritten. The shelf is kept.\n\n${preview(files)}`)) await write(async () => { guardSaved(repo, files); await restoreShelf(repo, shelf); });
  });
  command('deleteShelf', async (repo, write, item) => {
    const shelf = await chooseShelf(repo, item); if (!shelf) return;
    if (await confirm(repo, 'Delete Shelf', `Permanently remove the saved copy “${printable(shelf.label)}” (${shelf.count} paths)? This does not change any working files or Git stashes.`)) await write(() => dropShelf(repo, shelf));
  });
}
