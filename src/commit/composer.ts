import * as path from 'node:path';
import * as vscode from 'vscode';
import type { Host } from '../host';
import type { Repo } from '../git';
import { mountView } from '../view';
import { isUntracked, sameChange, statusAppearance } from './changesTree';
import { fullLabel } from './layout';
import { printable, type Change } from './repository';
import { isRequest, type ComposerFile, type ComposerLocale, type ComposerReply, type ComposerRequest, type ComposerState } from './composerProtocol';

const id = 'branchwork.composer';
export interface ComposerScope {
  repo: Repo; list: string; rows: readonly Change[]; checked: readonly string[];
  branch?: string; slot?: number; // Stable zero-based worktree slot shared with Changes.
}
export interface ComposerActions {
  read(): Promise<ComposerScope | undefined>;
  toggle(scope: ComposerScope, row: Change, checked: boolean): void;
  submit(scope: ComposerScope, rows: Change[], message: string, push: boolean): Promise<boolean>;
  /** Open the working-tree diff of one row from the reviewed scope (double-click in the form). */
  diff?(scope: ComposerScope, row: Change): Promise<void>;
}
/** `branchwork.language`: "auto" follows the editor display language; "en" / "zh-cn" force one. */
export function uiLocale(): ComposerLocale {
  const chosen = vscode.workspace.getConfiguration('branchwork').get<string>('language', 'auto');
  const language = chosen === 'auto' ? vscode.env?.language : chosen;
  return /^zh/i.test(language ?? '') ? 'zh-cn' : 'en';
}
const key = (s?: ComposerScope) => s ? JSON.stringify([s.repo.root, s.list]) : '';
const stale = () => new Error('The worktree, changelist or selection changed. Review the current files and try again.');
const errorText = (e: unknown) => e instanceof Error ? e.message : String(e);
const visiblePath = (s: string) => s.split(path.sep).map(printable).join(path.sep);
function sameInventory(a?: ComposerScope, b?: ComposerScope) {
  if (!a || !b) return a === b;
  return a.repo === b.repo && a.list === b.list && a.branch === b.branch && (a.rows === b.rows ||
    (a.rows.length === b.rows.length && a.rows.every((r, i) => sameChange(r, b.rows[i]))));
}
function inventory(scope?: ComposerScope) {
  const ids = new Map<string, number>(), files: ComposerFile[] = [];
  scope?.rows.forEach((row, i) => {
    if (row.path.endsWith('/')) return; // An embedded repository isn't a checkable file.
    const handle = ids.get(row.path) ?? i, look = statusAppearance(row.xy);
    ids.set(row.path, handle); // Git can report a tracked and an untracked entry at the same path. Both share one check.
    files.push({ id: handle, name: fullLabel(row), status: `[${look.badge}] ${look.text}`, color: look.color, untracked: isUntracked(row) });
  });
  return { ids, files, scope };
}
type Frame = ReturnType<typeof inventory> & { id: number };
interface Snapshot { revision: number; active?: Repo; repos: readonly Repo[]; scope?: ComposerScope; frame: Frame }
interface Surface {
  kind: ComposerState['surface']; target: vscode.WebviewView | vscode.WebviewPanel; ready: boolean; focus: boolean;
  last?: Snapshot; previousScope?: string; needsFiles: boolean; session: number; received: number; ack: number; editAck: number; notice: string;
}
type Operation = Extract<ComposerRequest, { op: number }>;
const documentScope = (s: Surface, k: string) => k ? `${s.session}:${k}` : '';

/** Both documents are projections of the Changes tree, never a second set of checked paths. */
export function registerComposer(host: Host, actions: ComposerActions) {
  let panel: vscode.WebviewPanel | undefined, sidebarFocus = false, disposed = false, busy = false, toggling = 0;
  let revision = 0, nextFrame = 0, nextDocument = 0, painting = false, queued = false, frame: Frame | undefined;
  let checkQueue = Promise.resolve();
  const surfaces = new Set<Surface>();
  const version: unknown = host.context.extension?.packageJSON?.version;
  const drafts = new Map<string, { draft: string; draftVersion: number; writer: number; base: number }>();
  let draftVersion = 0;
  const draft = (k: string) => drafts.get(k) ?? { draft: '', draftVersion: 0, writer: 0, base: 0 };
  const visible = (s: Surface) => !disposed && surfaces.has(s) && s.ready && s.target.visible;
  function post(s: Surface, reply: ComposerReply) {
    if (visible(s)) void Promise.resolve(s.target.webview.postMessage(reply)).catch(e => host.log(errorText(e)));
  }
  function save(k: string, text: string, writer = 0) {
    if (disposed) return;
    const old = draft(k);
    if (old.draft !== text) drafts.set(k, { draft: text, draftVersion: ++draftVersion, writer, base: old.writer === writer ? old.base : old.draftVersion });
    const d = draft(k);
    for (const s of surfaces) if (s.last && key(s.last.scope) === k) post(s, { type: 'draft', scope: documentScope(s, k), draft: d.draft, draftVersion: d.draftVersion, editAck: s.editAck });
  }
  function refresh() { revision++; schedule(); }
  function schedule() {
    if (queued || painting || ![...surfaces].some(visible)) return;
    queued = true; queueMicrotask(() => { queued = false; void paint(); });
  }
  async function paint() {
    if (![...surfaces].some(visible)) return;
    painting = true; const rev = revision, active = host.repo;
    try {
      let scope: ComposerScope | undefined, notice = '';
      try { scope = await actions.read(); } catch (e) { notice = errorText(e); }
      if (disposed || rev !== revision) return;
      if (host.repo !== active) { refresh(); return; }
      const repos = [...host.repos], index = active ? repos.indexOf(active) : -1;
      if (scope && (index < 0 || scope.repo !== active)) { scope = undefined; notice = stale().message; }
      if (!frame || !sameInventory(frame.scope, scope)) frame = { ...inventory(scope), id: ++nextFrame };
      const snapshot: Snapshot = { revision: rev, active, repos, scope, frame }, checked: number[] = [];
      for (const p of scope?.checked ?? []) { const file = frame.ids.get(p); if (file !== undefined) checked.push(file); }
      const k = key(scope), d = draft(k);
      const shared = { revision: rev, frame: frame.id, root: active ? visiblePath(active.root) : '',
        list: scope ? printable(scope.list) : '', branch: scope?.branch ? printable(scope.branch) : '', slot: scope?.slot,
        version: typeof version === 'string' ? version : '', repos: repos.map(r => visiblePath(r.root)), activeRepo: index < 0 ? null : index,
        checked, busy, draft: d.draft, draftVersion: d.draftVersion, locale: uiLocale() };
      for (const s of surfaces) if (visible(s)) {
        const files = !s.needsFiles && s.last?.frame === frame ? undefined : frame.files;
        if (s.last && key(s.last.scope) !== k) { s.previousScope = key(s.last.scope); s.notice = ''; }
        s.last = snapshot; s.needsFiles = false;
        post(s, { type: 'state', ...shared, scope: documentScope(s, k), surface: s.kind, files, ack: s.ack, editAck: s.editAck, notice: notice || s.notice });
        if (s.focus && !busy) { s.focus = false; post(s, { type: 'focus' }); }
      }
    } catch (e) { host.log(errorText(e)); }
    finally { painting = false; if (rev !== revision) schedule(); }
  }
  function reviewed(s: Surface, snapshot: Snapshot, session: number, next?: ComposerScope): ComposerScope {
    if (!visible(s) || s.session !== session || !next || next.repo !== host.repo || !host.repos.includes(next.repo) ||
        s.last?.frame !== snapshot.frame || !sameInventory(snapshot.scope, next)) throw stale();
    return next;
  }
  async function operate(s: Surface, input: Operation) {
    if (input.op !== s.received + 1 || s.received !== s.ack) return; // At most one outstanding operation per document.
    s.received = input.op; const snapshot = s.last, session = s.session;
    let ownsBusy = false, ownsToggle = false;
    try {
      if (!visible(s) || !snapshot || busy || snapshot.active !== host.repo) throw stale();
      s.notice = '';
      if (input.type === 'toggle') {
        if (input.frame !== snapshot.frame.id) throw stale();
        const row = snapshot.scope?.rows[input.file];
        if (!row || snapshot.frame.ids.get(row.path) !== input.file) throw stale();
        // Order clicks from both documents; resolve the handle against the freshly reviewed rows.
        toggling++; ownsToggle = true;
        const apply = checkQueue.then(async () => {
          const next = reviewed(s, snapshot, session, await actions.read()); actions.toggle(next, next.rows[input.file], input.checked);
        });
        checkQueue = apply.catch(() => {}); await apply; return;
      }
      // A submit/repo choice describes the *whole* last-reviewed state, not just a file handle.
      if (toggling || input.revision !== snapshot.revision || input.revision !== revision) throw stale();
      busy = ownsBusy = true; refresh();
      if (input.type === 'repo') {
        const repo = snapshot.repos[input.repo]; if (!repo || !host.repos.includes(repo)) throw stale();
        await host.selectRepo(repo); return;
      }
      const lockedAt = revision, next = reviewed(s, snapshot, session, await actions.read());
      const selected = new Set(next.checked), before = snapshot.scope!.checked;
      if (revision !== lockedAt || selected.size !== before.length || !before.every(p => selected.has(p))) throw stale();
      const rows = next.rows.filter(r => selected.has(r.path) && snapshot.frame.ids.has(r.path));
      if (!rows.length) throw new Error('Check at least one file in this changelist.');
      const k = key(next), d = draft(k);
      if (d.draft !== input.text) throw new Error('The commit message changed. Review it before committing.');
      // The parent owns dirty-buffer checks, the native confirmation, the Git transaction and any push review.
      if (await actions.submit(next, rows, input.text, input.push) && draft(k).draftVersion === d.draftVersion) save(k, '');
    } catch (e) { const text = errorText(e); if (s.session === session) s.notice = text; host.log(text); }
    finally {
      if (ownsBusy) busy = false;
      if (ownsToggle) toggling--;
      if (s.session === session) s.ack = Math.max(s.ack, input.op);
      refresh();
    }
  }
  function attach(kind: Surface['kind'], target: Surface['target'], visibility: (fn: () => void) => vscode.Disposable) {
    const s: Surface = { kind, target, ready: false, focus: kind === 'dialog' || sidebarFocus, needsFiles: true, session: 0, received: 0, ack: 0, editAck: 0, notice: '' };
    if (kind === 'sidebar') sidebarFocus = false;
    surfaces.add(s); let wasVisible = target.visible;
    const listeners = [visibility(() => {
      if (target.visible === wasVisible) return; // A panel changing focus need not recreate checkboxes.
      wasVisible = target.visible; s.needsFiles = true; if (wasVisible) refresh();
    }), target.webview.onDidReceiveMessage((input: unknown) => {
      if (disposed || !surfaces.has(s) || !isRequest(input)) return;
      if (input.type === 'ready') {
        // Retire even an as-yet undelivered operation from the previous document before issuing new handles.
        if (s.ready) s.ack = ++s.received;
        s.session = ++nextDocument; s.ready = s.needsFiles = true; s.last = undefined; s.previousScope = undefined;
        s.editAck = 0; refresh(); return;
      }
      if (!s.ready) return;
      if (input.type === 'dialog') { if (visible(s) && kind === 'sidebar') return open(true); return; }
      if (input.type === 'diff') {
        // Resolve the handle against the snapshot this document rendered; never a path from the webview.
        const snapshot = s.last, row = snapshot?.scope?.rows[input.file];
        if (!visible(s) || !snapshot?.scope || !row || snapshot.frame.id !== input.frame || snapshot.frame.ids.get(row.path) !== input.file || snapshot.active !== host.repo) return;
        const scope = snapshot.scope;
        return void Promise.resolve(actions.diff?.(scope, row)).catch(e => { s.notice = errorText(e); host.log(s.notice); refresh(); });
      }
      if (input.type === 'draft') {
        // Accept typing ahead of our own echo, but never overwrite another form's intervening edit or a completed commit.
        const k = [key(s.last?.scope), s.previousScope].find(k => k && input.scope === documentScope(s, k));
        if (!k || input.edit <= s.editAck) return;
        const d = draft(k), base = input.draftVersion;
        s.editAck = input.edit;
        if (base > d.draftVersion || base < (d.writer === s.session ? d.base : d.draftVersion)) {
          s.notice = 'The draft changed in another commit form. Its newer message was kept.'; refresh(); return;
        }
        save(k, input.text, s.session); return;
      }
      return operate(s, input); // Acknowledge a hidden document's rejected request too, in case VS Code retains it.
    })];
    target.onDidDispose(() => {
      surfaces.delete(s); s.session++; s.last = undefined; for (const l of listeners) l.dispose();
      if (target === panel) panel = undefined;
    });
    mountView(target.webview, host.context.extensionUri, 'commit', 'Commit');
  }
  async function open(separate?: boolean) {
    if (disposed) return;
    if (separate || vscode.workspace.getConfiguration('branchwork.commit').get<string>('presentation', 'sidebar') === 'dialog') {
      if (panel) { for (const s of surfaces) if (s.target === panel) s.focus = true; panel.reveal(); }
      else {
        const target = panel = vscode.window.createWebviewPanel('branchwork.commitDialog', 'Commit', vscode.ViewColumn.Active, {});
        attach('dialog', target, fn => target.onDidChangeViewState(fn));
      }
    } else {
      const s = [...surfaces].find(p => p.kind === 'sidebar'); if (s) s.focus = true; else sidebarFocus = true;
      await vscode.commands.executeCommand(`${id}.focus`);
    }
    refresh();
  }
  host.context.subscriptions.push(vscode.window.registerWebviewViewProvider(id, { resolveWebviewView(target) {
    attach('sidebar', target, fn => target.onDidChangeVisibility(fn));
  } }), { dispose() { disposed = true; panel?.dispose(); surfaces.clear(); drafts.clear(); frame = undefined; } });
  const config = vscode.workspace.onDidChangeConfiguration?.(e => { if (e.affectsConfiguration('branchwork.language')) refresh(); });
  if (config) host.context.subscriptions.push(config);
  return { open, refresh };
}
