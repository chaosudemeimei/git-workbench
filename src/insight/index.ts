import { realpathSync } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { Host } from '../host';
import { defaults, eligible, HistoryOptions, LocalHistory, Snapshot } from './history';
import { registerInline } from './inline';
import { fileWithin, localAbsolute } from './paths';

const prefix = 'branchwork.insight.';
function options(uri: vscode.Uri): HistoryOptions {
  const c = vscode.workspace.getConfiguration('branchwork.localHistory', uri);
  const exclude = c.get<unknown>('exclude', []);
  return { enabled: c.get('enabled', defaults.enabled), exclude: Array.isArray(exclude) ? exclude : [],
    maxFileBytes: c.get('maxFileBytes', defaults.maxFileBytes), maxVersions: c.get('maxVersions', defaults.maxVersions),
    maxTotalBytes: c.get('maxTotalBytes', defaults.maxTotalBytes) };
}
function target(doc?: vscode.TextDocument) {
  if (!doc || doc.isClosed || doc.uri.scheme !== 'file' || doc.uri.authority || !vscode.workspace.isTrusted) return;
  const folder = vscode.workspace.getWorkspaceFolder(doc.uri);
  if (folder?.uri.scheme !== 'file' || folder.uri.authority) return;
  const root = folder.uri.fsPath, file = fileWithin(root, doc.uri.fsPath), policy = options(doc.uri);
  if (file && eligible(root, file, policy)) return { doc, root, file, policy };
}
type Target = NonNullable<ReturnType<typeof target>>;
interface Selection { t: Target; epoch: number; version: number; snapshot: Snapshot }
interface Item extends vscode.QuickPickItem { snapshot: Snapshot }
function pick(entries: Snapshot[], file: string, restoring: boolean): Promise<{ entry: Snapshot; restore: boolean } | undefined> {
  const picker = vscode.window.createQuickPick<Item>();
  const restore = { iconPath: new vscode.ThemeIcon('history'), tooltip: 'Restore this snapshot…' };
  picker.title = `Local History: ${file}`;
  picker.placeholder = restoring ? 'Choose the version to restore…' : 'Choose a version to compare, or use its restore button…';
  picker.items = entries.map((snapshot, i) => ({ label: new Date(snapshot.time).toLocaleString(),
    description: `${snapshot.size} bytes${i === 0 ? ' · newest' : ''}`, snapshot, buttons: restoring ? [] : [restore] }));
  return new Promise(resolve => {
    const finish = (item: Item | undefined, apply: boolean) => {
      resolve(item && { entry: item.snapshot, restore: apply }); picker.hide();
    };
    const events = [picker.onDidAccept(() => finish(picker.selectedItems[0], restoring)),
      picker.onDidTriggerItemButton(e => finish(e.item, true)),
      picker.onDidHide(() => { resolve(undefined); events.forEach(e => e.dispose()); picker.dispose(); })];
    picker.show();
  });
}

export function registerInsight(host: Host): void {
  registerInline(host);
  const subscriptions = host.context.subscriptions, storage = host.context.storageUri;
  const history = storage?.scheme === 'file' && !storage.authority && localAbsolute(storage.fsPath)
    ? new LocalHistory(path.join(storage.fsPath, 'insight-history-v1'), () => [
      ...(vscode.workspace.workspaceFolders ?? []).filter(f => f.uri.scheme === 'file').map(f => f.uri.fsPath), ...host.repos.map(r => r.root)
    ]) : undefined;
  let epoch = 0, reportedStorage = false;
  const comparisons = new Map<string, Selection>();
  function diffKey(input: unknown) {
    return input instanceof vscode.TabInputTextDiff ? input.original.toString() + '\0' + input.modified.toString() : '';
  }
  function activeComparison() { return comparisons.get(diffKey(vscode.window.tabGroups.activeTabGroup.activeTab?.input)); }
  function updateContext() { void vscode.commands.executeCommand('setContext', prefix + 'historyComparison', !!activeComparison()); }
  function valid(t: Target, started: number) {
    return epoch === started && vscode.workspace.isTrusted && vscode.workspace.getWorkspaceFolder(t.doc.uri)?.uri.fsPath === t.root;
  }
  async function restore(s: Selection) {
    if (!history) return;
    const { t, snapshot } = s, { doc, root, file, policy } = t;
    const canonical = realpathSync.native(doc.uri.fsPath);
    const clean = () => valid(t, s.epoch) && !doc.isClosed && !doc.isDirty && doc.version === s.version && !vscode.workspace.textDocuments.some(other => {
      if (!other.isDirty || other.uri.scheme !== 'file' || other.uri.authority || !localAbsolute(other.uri.fsPath)) return false;
      try { return path.relative(realpathSync.native(other.uri.fsPath), canonical) === ''; } catch { return true; }
    });
    if (!clean()) { void vscode.window.showWarningMessage('Restore canceled: save or discard pending changes, then reopen local history.'); return; }
    const plan = await history.prepareRestore(root, file, snapshot.id, policy);
    if (!clean() || doc.getText() !== plan.currentText) throw new Error('The editor no longer matches disk.');
    const repo = host.repos.filter(r => fileWithin(r.root, doc.uri.fsPath)).sort((a, b) => b.root.length - a.root.length)[0];
    const confirm = 'Restore Snapshot';
    const answer = await vscode.window.showWarningMessage(`Restore ${file} from ${new Date(snapshot.time).toLocaleString()}?`,
      { modal: true, detail: 'This replaces the file on disk after keeping its current contents in local history. Pause other programs writing this file first.' }, confirm);
    if (answer !== confirm) return;
    const apply = () => history.restore(plan, policy, clean);
    const changed = repo ? await host.runWrite(repo, apply) : await apply();
    void vscode.window.showInformationMessage(changed ? 'Snapshot restored. The previous contents are in local history.' : 'The snapshot already matches the file.');
  }
  async function show(restoring: boolean) {
    try {
      const comparison = restoring && activeComparison();
      if (comparison) { await restore(comparison); return; }
      const t = target(vscode.window.activeTextEditor?.document), started = epoch;
      if (!history || !t) { void vscode.window.showInformationMessage('Local history requires an eligible local workspace file and enabled history.'); return; }
      const { doc, root, file, policy } = t, version = doc.version;
      const available = () => !doc.isClosed && valid(t, started);
      const entries = await history.list(root, file, policy);
      if (!available()) return;
      if (!entries.length) { void vscode.window.showInformationMessage('No saved snapshots for this file.'); return; }
      const choice = await pick(entries, file, restoring);
      if (!choice || !available()) return;
      const selection = { t, snapshot: choice.entry, epoch: started, version };
      if (choice.restore) { await restore(selection); return; }
      const image = await history.prepareRestore(root, file, choice.entry.id, policy);
      if (!available()) return;
      if (doc.offsetAt(doc.lineAt(doc.lineCount - 1).range.end) > policy.maxFileBytes) throw new Error('Editor exceeds size limit.');
      const after = doc.getText(); // Both sides are immutable; the right side includes unsaved edits.
      if (Buffer.byteLength(after) > policy.maxFileBytes) throw new Error('Editor exceeds size limit.');
      // VS Code hides BOMs in the text model. Give byte-order-mark-only changes a visible, explicitly labeled row.
      const metadata = (withBom: boolean) => image.snapshotBom === image.currentBom ? '' : `[File encoding: UTF-8 ${withBom ? 'with' : 'without'} BOM · comparison metadata]\n`;
      const name = path.basename(file), left = host.textUri(`snapshot-${choice.entry.id}-${name}`, metadata(image.snapshotBom) + image.snapshotText);
      const right = host.textUri('editor-' + name, metadata(image.currentBom) + after), key = left.toString() + '\0' + right.toString();
      comparisons.set(key, { ...selection, version: doc.version });
      try { await vscode.commands.executeCommand('vscode.diff', left, right,
        `${name}: ${new Date(choice.entry.time).toLocaleString()} ↔ ${doc.isDirty ? 'unsaved editor (last saved encoding)' : 'current editor'}`, { preview: false }); }
      catch (error) { comparisons.delete(key); throw error; }
      updateContext();
    } catch { void vscode.window.showWarningMessage('Could not complete the local history action. Check for changes, file limits, or unavailable storage and reopen history.'); }
  }
  async function toggle(key: string) {
    const uri = activeComparison()?.t.doc.uri ?? vscode.window.activeTextEditor?.document.uri;
    const cfg = vscode.workspace.getConfiguration('branchwork', uri), level = cfg.inspect<boolean>(key);
    const scope = level?.workspaceFolderValue !== undefined ? vscode.ConfigurationTarget.WorkspaceFolder :
      level?.workspaceValue !== undefined ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
    try { await cfg.update(key, !cfg.get(key, true), scope); }
    catch { void vscode.window.showWarningMessage('Could not update the Branchwork setting.'); }
  }
  function invalidate() { epoch++; comparisons.clear(); updateContext(); }
  subscriptions.push(vscode.commands.registerCommand(prefix + 'showLocalHistory', () => show(false)),
    vscode.commands.registerCommand(prefix + 'restoreSnapshot', () => show(true)),
    vscode.commands.registerCommand(prefix + 'toggleLocalHistory', () => toggle('localHistory.enabled')),
    vscode.commands.registerCommand(prefix + 'toggleInlineBlame', () => toggle('inlineBlame.enabled')),
    vscode.workspace.onDidChangeConfiguration(e => { if (e.affectsConfiguration('branchwork.localHistory')) invalidate(); }),
    vscode.workspace.onDidChangeWorkspaceFolders(invalidate), { dispose: invalidate },
    vscode.window.tabGroups.onDidChangeTabs(e => { for (const tab of e.closed) comparisons.delete(diffKey(tab.input)); updateContext(); }),
    vscode.window.tabGroups.onDidChangeTabGroups(updateContext),
    vscode.workspace.onDidSaveTextDocument(doc => {
      const t = target(doc), started = epoch;
      if (!history || !t || doc.offsetAt(doc.lineAt(doc.lineCount - 1).range.end) > Math.min(t.policy.maxFileBytes, 4 * 1024 * 1024)) return;
      void history.capture(t.root, t.file, t.policy, () => valid(t, started), doc.getText()).catch(() => {
        if (!reportedStorage) { reportedStorage = true; host.log('Local history could not retain a snapshot. Check private workspace storage and limits.'); }
      });
    }));
  updateContext();
}
