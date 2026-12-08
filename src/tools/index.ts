import * as vscode from 'vscode';
import { stripVTControlCharacters } from 'node:util';
import { guardBuffers } from '../branch/buffers';
import type { Controls } from '../branch/operations';
import { pinRepository, short } from '../branch/refs';
import { printable } from '../commit/repository';
import type { Repo } from '../git';
import type { Host } from '../host';
import { anchor } from '../log/history';
import { identity } from '../workbench/roots';
import { createTag } from './actions';
import { applyStash, createStash, dropStash, inspectStash, listStashes, type Stash } from './stashes';
import { listWorktrees, openableRoot, verifyWorktree } from './worktrees';

interface Session { host: Host; repo: Repo; check(): void }
type Row<T> = vscode.QuickPickItem & { value: T };
const label = (value: string) => printable(value).replace(/\$\(/g, '\\$(');
function pick<T>(rows: Row<T>[], title: string, placeHolder: string) {
  return vscode.window.showQuickPick(rows, { title, placeHolder, ignoreFocusOut: true, matchOnDescription: true, matchOnDetail: true });
}
function trusted(): void { if (!vscode.workspace.isTrusted) throw new Error('Open this workspace in trusted mode first.'); }
async function scoped(host: Host, handler: (s: Session) => Promise<void>): Promise<void> {
  trusted(); const repo = host.repo ?? await host.selectRepo(); if (!repo) return;
  const pin = pinRepository(host, repo);
  const check = () => { trusted(); pin.check(); if (!host.repos.includes(repo)) throw new Error('This repository is no longer open.'); };
  try { check(); await handler({ host, repo, check }); } finally { pin.dispose(); }
}
function savedEditors(repo: Repo): void {
  const dirty = new Set<vscode.Uri>();
  for (const doc of [...vscode.workspace.textDocuments, ...vscode.workspace.notebookDocuments]) if (!doc.isClosed && doc.isDirty) dirty.add(doc.uri);
  for (const group of vscode.window.tabGroups.all) for (const tab of group.tabs) {
    if (!tab.isDirty) continue;
    const input = tab.input as Record<string, unknown> | undefined;
    const uris = ['uri', 'modified', 'result'].map(k => input?.[k]).filter((u): u is vscode.Uri => u instanceof vscode.Uri);
    if (!uris.length) throw new Error('Save or close the unidentified dirty editor before changing a stash.');
    for (const uri of uris) dirty.add(uri);
  }
  const paths: string[] = [];
  for (const u of dirty) {
    if (u.scheme === 'untitled') throw new Error('Save or close untitled editors first; their repository cannot be determined.');
    if (['file', 'vscode-remote', 'vscode-notebook-cell'].includes(u.scheme)) paths.push(u.fsPath);
  }
  try { guardBuffers(repo.root, paths); }
  catch { throw new Error('Save or close unsaved editors in this worktree before changing a stash.'); }
}
function controls(s: Session, checkBuffers: boolean): Controls {
  return {
    guard: () => { s.check(); if (checkBuffers) savedEditors(s.repo); },
    confirm: async p => await vscode.window.showWarningMessage(p.title, { modal: true, detail: p.detail }, p.button) === p.button,
    write: (repo, job) => s.host.runWrite(repo, job), refresh: () => s.host.refresh()
  };
}
async function stashPicker(s: Session): Promise<void> {
  const stack = await listStashes(s.repo); s.check();
  const rows: Row<'create' | Stash>[] = [{ label: 'Create Git Stash…', description: 'Tracked changes; opt in separately to untracked files', value: 'create' }];
  for (const entry of stack.entries) rows.push({ label: `stash@{${entry.index}} · ${label(entry.subject)}`, description: short(entry.oid), value: entry });
  const picked = await pick(rows, `Git Stashes · ${label(s.repo.root)}`, `${stack.entries.length} native Git stash entries · Branchwork Shelves are separate`);
  if (!picked) return; s.check();
  const entry = picked.value, ui = controls(s, true);
  if (entry === 'create') {
    ui.guard();
    const scope = await pick([{ label: 'Tracked Changes Only', description: 'Leave untracked files on disk', value: false },
      { label: 'Also Include Untracked Files', description: 'Save and remove non-ignored untracked files too', value: true }], 'Create Git Stash · Scope', 'Choose what Git saves and clears');
    if (!scope) return; ui.guard();
    const message = await vscode.window.showInputBox({ title: 'Create Git Stash · Message', prompt: 'Optional single-line message. Leave blank for Git’s default.', ignoreFocusOut: true });
    if (message === undefined) return;
    if (await createStash(stack, scope.value, message, ui)) void vscode.window.showInformationMessage('Created a native Git stash.');
    return;
  }
  const action = await pick([
    { label: 'Inspect Stash', description: 'Read-only patch and stashed index', value: 'inspect' },
    { label: 'Apply and Keep…', description: 'Apply to this worktree without dropping the stash', value: 'apply' },
    { label: 'Drop This Stash…', description: 'Remove this exact reflog entry without applying it', value: 'drop' }
  ], `stash@{${entry.index}} · ${short(entry.oid)}`, label(entry.subject));
  if (!action) return; s.check();
  if (action.value === 'inspect') {
    const text = await inspectStash(stack, entry.index); s.check();
    const doc = await vscode.workspace.openTextDocument(s.host.textUri(`stash-${short(entry.oid)}.diff`, text)); s.check();
    await vscode.window.showTextDocument(doc, { preview: true });
  } else if (action.value === 'apply') {
    if (await applyStash(stack, entry.index, ui)) void vscode.window.showInformationMessage('Applied the changes. The Git stash was kept.');
  } else if (action.value === 'drop' && await dropStash(stack, entry.index, ui)) void vscode.window.showInformationMessage('Dropped the selected Git stash.');
}
function folders() { return (vscode.workspace.workspaceFolders ?? []).filter(f => f.uri.scheme === 'file' && !f.uri.authority).map(f => f.uri.fsPath); }
async function worktreePicker(s: Session): Promise<void> {
  const trees = await listWorktrees(s.repo); s.check();
  const picked = await pick(trees.map(w => ({
    label: w.bare ? '(bare repository)' : w.branch ? label(w.branch.slice('refs/heads/'.length)) : '(detached HEAD)',
    description: [w.head && (/^0+$/.test(w.head) ? 'unborn HEAD' : short(w.head)), w.locked && 'locked', w.prunable && 'prunable'].filter(Boolean).join(' · '),
    detail: label(w.path), value: w
  })), `Git Worktrees · ${label(s.repo.root)}`, 'Select a worktree to see available actions. Listing never opens a folder.');
  if (!picked) return; s.check(); const w = picked.value;
  const eligible = await openableRoot(w, s.host.repos, folders()); s.check();
  const rows: Row<'open' | 'copy'>[] = [];
  if (eligible) rows.push({ label: 'Open in New Window', description: 'Already discovered in this trusted workspace', value: 'open' });
  rows.push({ label: 'Copy Worktree Path', description: eligible ? undefined : 'Path only; this entry will not be opened', value: 'copy' });
  const action = await pick(rows, label(w.path), eligible ? 'Choose an action' : 'Not an openable, known workspace worktree');
  if (!action) return; s.check(); await verifyWorktree(s.repo, w); s.check();
  if (action.value === 'copy') { await vscode.env.clipboard.writeText(w.path); return; }
  const scope = folders(), root = eligible && await openableRoot(w, s.host.repos, scope); s.check();
  if (!root || root !== eligible || !s.host.repos.some(r => identity(r.root) === identity(root)) || JSON.stringify(scope) !== JSON.stringify(folders())) throw new Error('Worktree trust or location changed. Reopen Worktrees.');
  await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(root), { forceNewWindow: true });
}
async function tagPicker(s: Session): Promise<void> {
  const at = await anchor(s.repo); s.check();
  if (!at.head) throw new Error('Create an initial commit before tagging HEAD.');
  const name = await vscode.window.showInputBox({ title: `Lightweight Tag · ${label(s.repo.root)}`, prompt: `Local tag name at ${at.head}`, ignoreFocusOut: true });
  if (name === undefined) return;
  if (await createTag(s.repo, at, name, controls(s, false))) void vscode.window.showInformationMessage(`Created local lightweight tag ${printable(name)}. Nothing was pushed.`);
}
async function clone(): Promise<void> {
  trusted(); const available = await vscode.commands.getCommands(true); trusted();
  if (available.includes('git.clone')) { await vscode.commands.executeCommand('git.clone'); return; }
  const action = 'Show Built-in Git Extension';
  if (await vscode.window.showInformationMessage('Git: Clone is unavailable. Enable the built-in Git extension and install Git, then retry. Alternatively, clone with your own Git client and use File → Open Folder. No clone was started.', action) === action) {
    trusted(); await vscode.commands.executeCommand('workbench.extensions.search', '@builtin git');
  }
}

/** Registers handlers only: no Git, clipboard, network, openFolder or clone on activation. */
export function registerTools(host: Host): void {
  const handlers: Record<string, () => Promise<void>> = {
    'branchwork.stashes': () => scoped(host, stashPicker), 'branchwork.worktrees': () => scoped(host, worktreePicker),
    'branchwork.createTag': () => scoped(host, tagPicker), 'branchwork.clone': clone
  };
  for (const [id, handler] of Object.entries(handlers)) host.context.subscriptions.push(vscode.commands.registerCommand(id, async () => {
    try { await handler(); } catch (error) { void vscode.window.showErrorMessage(stripVTControlCharacters(error instanceof Error ? error.message : String(error)).slice(0, 4000)); }
  }));
}
