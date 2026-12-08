import * as vscode from 'vscode';
import { realpathSync } from 'node:fs';
import * as path from 'node:path';
import type { Host } from '../host';
import type { Repo } from '../git';
import { mountView } from '../view';
import { applyConfirmed, resultBytes } from './apply';
import { isFromView, type ToView } from './protocol';
import { conflicts, openConflict, unsupportedStages } from './session';

const commandId = 'branchwork.resolveConflicts';
const describe = (error: unknown) => error instanceof Error ? error.message : String(error);
function pathKey(file: string): string {
  let resolved = path.resolve(file);
  try { resolved = realpathSync.native(resolved); } catch { /* A file can briefly be absent during a safe handoff. */ }
  return process.platform === 'linux' ? resolved : resolved.toLowerCase();
}
function editorGuard(target: string) {
  const key = pathKey(target);
  const matches = (uri: vscode.Uri) => (uri.scheme === 'file' || uri.scheme === 'vscode-remote') && pathKey(uri.fsPath) === key;
  let edited = false;
  const changes = vscode.workspace.onDidChangeTextDocument(e => { if (e.contentChanges.length && matches(e.document.uri)) edited = true; });
  return {
    dispose: () => changes.dispose(),
    check: () => {
      if (edited) throw new Error('An editor modified this file after the merge preview opened. Your draft is retained. Reopen the conflict to use the new snapshot.');
      const doc = vscode.workspace.textDocuments.find(d => !d.isClosed && matches(d.uri));
      const tab = vscode.window.tabGroups.all.some(group => group.tabs.some(t => {
        const input = t.input;
        return !!input && typeof input === 'object' && ['uri', 'original', 'modified', 'base', 'input1', 'input2', 'result'].some(k => {
          const value: unknown = (input as Record<string, unknown>)[k]; return value instanceof vscode.Uri && matches(value);
        });
      }));
      if (doc || tab) throw new Error(`The working file is open${doc?.isDirty ? ' with unsaved edits' : ''}. Save or discard edits yourself, close its editors, then reopen the conflict.`);
    }
  };
}

export function registerMerge(host: Host): void {
  const panels = new Map<string, vscode.WebviewPanel>(), opening = new Set<string>();
  const status = vscode.window.createStatusBarItem('branchwork.merge', vscode.StatusBarAlignment.Left, 49);
  status.name = 'Branchwork Merge Conflicts'; status.command = commandId;
  let generation = 0, timer: ReturnType<typeof setTimeout> | undefined, previous: Repo | undefined;
  const refresh = () => {
    const id = ++generation, repo = host.repo;
    if (timer) clearTimeout(timer);
    if (!repo || previous !== repo) status.hide(); previous = repo;
    if (!repo) return;
    timer = setTimeout(() => { void conflicts(repo).then(paths => {
      if (id !== generation || host.repo !== repo) return;
      if (!paths.length) { status.hide(); return; }
      status.text = `$(git-merge) ${paths.length} conflict${paths.length === 1 ? '' : 's'}`;
      status.tooltip = 'Open the three-pane conflict editor'; status.show();
    }, () => { if (id === generation) status.hide(); }); }, 180);
  };
  const show = async () => {
    const repo = host.repo ?? await host.selectRepo(); if (!repo) return;
    const entries = await conflicts(repo);
    if (!entries.length) { void vscode.window.showInformationMessage('No unmerged index paths in this repository.'); return; }
    const selected = entries.length === 1 ? entries[0] : (await vscode.window.showQuickPick(entries.map(c => ({ label: c.file, description: unsupportedStages(c), conflict: c })),
      { title: 'Resolve Git Conflicts', placeHolder: 'Select an unmerged path', matchOnDescription: true }))?.conflict;
    if (!selected) return;
    const file = selected.file, key = repo.root + '\0' + file;
    const existing = panels.get(key); if (existing) { existing.reveal(); return; }
    if (opening.has(key)) return; opening.add(key);
    const guard = editorGuard(repo.workPath(file)); let transferred = false;
    try {
      const session = await openConflict(repo, file);
      // An open editor may still inspect/copy a disk-based preview. Never save or close that editor for the user.
      try { guard.check(); } catch (e) { session.model.note += ` Preview uses the saved file only. ${describe(e)}`; }
      const panel = vscode.window.createWebviewPanel('branchwork.merge', `Merge: ${file}`, vscode.ViewColumn.Active, { retainContextWhenHidden: true });
      panels.set(key, panel); let closed = false, busy = false;
      const check = () => { if (closed) throw new Error('The merge preview was closed.'); guard.check(); };
      const send = (m: ToView) => { if (!closed) void panel.webview.postMessage(m); };
      const listener = panel.webview.onDidReceiveMessage(async (raw: unknown) => {
        if (closed) return;
        if (!isFromView(raw)) { send({ type: 'notice', message: 'Invalid or oversized draft. Nothing was written.' }); return; }
        if (raw.type === 'ready') { send({ type: 'model', model: session.model }); return; }
        if (busy) return; busy = true;
        try {
          check(); resultBytes(session, raw.parts);
          const yes = 'Mark Resolved';
          const answer = await vscode.window.showWarningMessage(`Mark ${file} as resolved?`, { modal: true,
            detail: 'Write the displayed result to the working file and stage only this path. This does not continue, commit, or finish the Git operation.' }, yes);
          if (answer !== yes || closed) { send({ type: 'notice', message: 'Cancelled. The draft is unchanged.' }); return; }
          const applied = await host.runWrite(repo, () => applyConfirmed(session, raw.parts, check));
          if (applied.backup) host.log(`Merge recovery copy for ${file}: ${applied.backup}`);
          host.refresh(); panel.dispose(); void vscode.window.showInformationMessage(`Marked ${file} resolved. No commit or continue was run.`);
        } catch (e) { host.refresh(); send({ type: 'notice', message: describe(e) }); }
        finally { busy = false; }
      });
      panel.onDidDispose(() => { closed = true; panels.delete(key); listener.dispose(); guard.dispose(); });
      transferred = true; mountView(panel.webview, host.context.extensionUri, 'merge', 'Resolve Conflicts');
    } finally { opening.delete(key); if (!transferred) guard.dispose(); }
  };
  host.context.subscriptions.push(status, host.onDidChange(refresh), vscode.commands.registerCommand(commandId, () => show().catch(e => vscode.window.showErrorMessage(describe(e)))),
    { dispose: () => { ++generation; if (timer) clearTimeout(timer); for (const panel of panels.values()) panel.dispose(); } });
  refresh();
}
