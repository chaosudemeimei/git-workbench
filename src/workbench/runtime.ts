import * as vscode from 'vscode';
import * as path from 'node:path';
import { realpath } from 'node:fs/promises';
import { watch, type FSWatcher } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';
import type { Host } from '../host';
import type { Repo } from '../git';
import { discoverRoots, identity, within, Worktrees } from './roots';

const scheme = 'branchwork-snapshot';
const ignore = /(?:^|[\\/])\.git(?:$|[\\/])/;
export class Runtime implements Host, vscode.Disposable {
  private readonly trees = new Worktrees();
  private readonly change = new vscode.EventEmitter<void>();
  readonly onDidChange = this.change.event;
  private readonly historyChange = new vscode.EventEmitter<void>();
  readonly onDidChangeHistory = this.historyChange.event;
  private historyPending = false;
  private readonly fileChange = new vscode.EventEmitter<Repo>();
  readonly onDidChangeFiles = this.fileChange.event;
  private readonly dirtyRoots = new Set<Repo>();
  private fileTimer?: ReturnType<typeof setTimeout>;
  private readonly output = vscode.window.createOutputChannel('Branchwork Git');
  private readonly cache = new Map<string, string>();
  private readonly listeners: vscode.Disposable[] = [];
  private watchers: FSWatcher[] = [];
  private debounce?: ReturnType<typeof setTimeout>;
  private generation = 0; private watched = 0; private closed = false;
  private manual: string[];
  get repo() { return this.trees.active; }
  get repos() { return this.trees.repos; }
  constructor(readonly context: vscode.ExtensionContext) {
    this.manual = context.workspaceState.get<string[]>('extraRoots', []);
    this.listeners.push(vscode.workspace.registerTextDocumentContentProvider(scheme, {
      provideTextDocumentContent: uri => { const text = this.cache.get(uri.toString()); if (text === undefined) throw new Error('This comparison expired. Reopen it from Branchwork.'); return text; }
    }), vscode.workspace.onDidChangeWorkspaceFolders(() => { void this.discover().catch(e => this.log(String(e))); }),
    vscode.workspace.onDidSaveTextDocument(doc => this.workingChange(doc.uri)),
    vscode.window.onDidChangeWindowState(state => { if (state.focused) this.schedule(); }));
    // Listen to editor operations, not a recursive filesystem subscription over every build in the workspace.
    this.listeners.push(vscode.workspace.onDidCreateFiles(e => e.files.forEach(u => this.workingChange(u))),
      vscode.workspace.onDidDeleteFiles(e => e.files.forEach(u => this.workingChange(u))),
      vscode.workspace.onDidRenameFiles(e => e.files.forEach(({oldUri,newUri}) => { this.workingChange(oldUri); this.workingChange(newUri); })));
  }
  private workingChange(uri: vscode.Uri) {
    if (this.closed || uri.scheme !== 'file') return;
    let owner: Repo | undefined;
    for (const r of this.repos) if ((!owner || r.root.length > owner.root.length) && within(r.root, uri.fsPath)) owner = r;
    if (!owner || ignore.test(path.relative(owner.root, uri.fsPath))) return;
    this.dirtyRoots.add(owner); clearTimeout(this.fileTimer);
    this.fileTimer = setTimeout(() => {
      for (const r of this.dirtyRoots) if (this.repos.includes(r)) {
        if (r === this.repo) this.schedule(false); else this.fileChange.fire(r);
      }
      this.dirtyRoots.clear();
    }, 220);
  }
  private schedule(history = true) {
    if (this.closed) return;
    this.historyPending ||= history;
    clearTimeout(this.debounce); this.debounce = setTimeout(() => {
      const moved = this.historyPending; this.historyPending = false;
      this.change.fire(); if (moved) this.historyChange.fire();
    }, 450);
  }
  private async watchActive() {
    const id = ++this.watched, repo = this.repo;
    this.watchers.forEach(w => w.close()); this.watchers = [];
    if (!repo) return;
    try {
      const dirs = new Set((await repo.run(['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'])).trimEnd().split(/\r?\n/));
      if (id !== this.watched || this.closed) return;
      // Watch a few Git metadata directories, not an entire checkout. Includes linked worktrees.
      for (const dir of dirs) for (const tail of ['', 'refs/heads', 'refs/remotes', 'refs/tags']) {
        try { const w = watch(path.join(dir, tail), { persistent: false }, (_, name) => {
          if (tail || !name || /^(HEAD|index|packed-refs|MERGE_HEAD|CHERRY_PICK_HEAD|REVERT_HEAD|rebase-merge|rebase-apply|sequencer|refs)$/.test(String(name))) this.schedule(!!tail || String(name) !== 'index');
        }); w.on('error', () => w.close()); this.watchers.push(w); } catch { /* refresh/focus also handles absent or unwatched ref directories */ }
      }
    } catch (e) { this.log(`Cannot watch Git metadata: ${e instanceof Error ? e.message : String(e)}`); }
  }
  async discover() {
    const id = ++this.generation;
    const folders = (vscode.workspace.workspaceFolders ?? []).filter(f => f.uri.scheme === 'file' && !f.uri.authority).map(f => f.uri.fsPath);
    const roots = vscode.workspace.isTrusted ? await discoverRoots(folders, this.manual) : [];
    if (this.closed || id !== this.generation) return;
    this.trees.update(roots, this.context.workspaceState.get<string>('selectedRoot'));
    await vscode.commands.executeCommand('setContext','branchwork.hasRepo',!!this.repo);
    this.refresh(); await this.watchActive();
  }
  async selectRepo(target?: Repo): Promise<Repo | undefined> {
    if (!vscode.workspace.isTrusted) return;
    if (target) return this.activateRepo(target);
    const choices: (vscode.QuickPickItem & { repo?: Repo })[] = this.repos.map(repo => ({ label: path.basename(repo.root), description: repo === this.repo ? 'Active' : undefined, detail: repo.root, repo }));
    choices.push({ label: '$(folder-opened) Choose repository folder…', detail: 'Select a Git worktree inside this workspace' });
    const choice = await vscode.window.showQuickPick(choices, { title: 'Branchwork · Select Repository', matchOnDetail: true });
    if (!choice) return;
    let repo = choice.repo;
    if (!repo) {
      const [uri] = await vscode.window.showOpenDialog({ canSelectFiles:false, canSelectFolders:true, canSelectMany:false, openLabel:'Use Git Worktree' }) ?? [];
      if (!uri) return;
      if (uri.scheme !== 'file' || uri.authority || !vscode.workspace.getWorkspaceFolder(uri)) throw new Error('Open this local repository as a trusted workspace folder first.');
      const dir = await realpath(uri.fsPath); const folders = (vscode.workspace.workspaceFolders ?? []).filter(f => f.uri.scheme === 'file').map(f => f.uri.fsPath);
      const roots = await discoverRoots(folders, [dir]); if (!roots.some(r => identity(r) === identity(dir))) throw new Error('Choose a repository root containing a .git directory or worktree file.');
      this.manual = [...new Set([dir, ...this.manual])].slice(0,64); await this.context.workspaceState.update('extraRoots', this.manual);
      await this.discover(); repo = this.repos.find(r => identity(r.root) === identity(dir));
    }
    return repo && this.activateRepo(repo);
  }
  private async activateRepo(repo: Repo): Promise<Repo> {
    this.trees.select(repo); await this.context.workspaceState.update('selectedRoot', repo.root);
    this.refresh(); await this.watchActive(); return repo;
  }
  refresh() { if (!this.closed) { this.change.fire(); this.historyChange.fire(); } }
  async runWrite<T>(repo: Repo, job: () => Promise<T>): Promise<T> {
    if (!vscode.workspace.isTrusted || this.closed) throw new Error('A trusted, open workspace is required.');
    try { return await this.trees.write(repo, job); } finally { this.schedule(); }
  }
  textUri(filename: string, text: string) {
    // Never reuse a URI: the editor may cache earlier document contents. Open tabs keep their own text models.
    const uri = vscode.Uri.from({ scheme, path:`/${randomUUID()}/${stripVTControlCharacters(path.basename(filename)).replace(/\p{Cc}/gu, '_') || 'file'}` });
    this.cache.set(uri.toString(), text);
    while (this.cache.size > 32) this.cache.delete(this.cache.keys().next().value!);
    return uri;
  }
  log(message: string) { this.output.appendLine(message); }
  dispose() { this.closed = true; this.generation++; this.watched++; clearTimeout(this.debounce); clearTimeout(this.fileTimer); this.dirtyRoots.clear(); this.fileChange.dispose(); this.historyChange.dispose(); this.watchers.forEach(w => w.close()); this.listeners.forEach(l => l.dispose()); this.change.dispose(); this.output.dispose(); this.cache.clear(); }
}
