import * as vscode from 'vscode';
import type { Repo } from '../git';
import type { Host } from '../host';
import { mountView } from '../view';
import { diffSides, graph, page, selectCommit, snapshot } from './history';
import type { Selection, Snapshot } from './history';
import { instructions, LogOperations, prepareRebase } from './operations';
import type { Outcome, Plan, Simple } from './operations';
import { guardBuffers } from '../branch/buffers';
import { HEAD_SCOPE, panelRequest, type PanelReply, type PanelRequest, type PanelState } from './panel';
import { PAGE, type Action, type ChoiceRequest, type Commit, type Recovery, type Row } from './protocol';
import { datePresets, EMPTY_FILTERS, filteredHistory, presetRange, type LogFilters } from './filters';
import { SnapshotChoices } from './choices';

const ID = 'branchwork.log';
const abbrev = (id: string) => id.slice(0, 12);
const shortBranch = (ref: string) => ref.replace(/^refs\/heads\//, '') || '(detached HEAD)';
const clipped = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 16000);
async function confirm(title: string, detail: string, button: string): Promise<boolean> {
  return await vscode.window.showWarningMessage(title, { modal: true, detail }, button) === button;
}
function filename(name: string): string {
  // textUri needs a display name/extension, never a path to open from the working tree.
  return (name.split('/').pop() || 'file').replace(/[^\p{L}\p{N}._-]/gu, '_').slice(-120) || 'file';
}
function guardEditors(repo: Repo): void {
  // Git status cannot see in-memory edits, including custom editors and notebooks.
  const dirty = new Set<vscode.Uri>();
  for (const doc of [...vscode.workspace.textDocuments, ...vscode.workspace.notebookDocuments]) if (doc.isDirty && !doc.isClosed) dirty.add(doc.uri);
  for (const group of vscode.window.tabGroups.all) for (const tab of group.tabs) {
    if (!tab.isDirty || !tab.input || typeof tab.input !== 'object') continue;
    for (const key of ['uri', 'modified', 'result']) {
      const uri: unknown = (tab.input as Record<string, unknown>)[key];
      if (uri instanceof vscode.Uri) dirty.add(uri);
    }
  }
  if ([...dirty].some(uri => uri.scheme === 'untitled')) throw new Error('Save or close unsaved untitled editors first; their repository cannot be determined.');
  const paths = [...dirty].filter(uri => ['file', 'vscode-remote', 'vscode-notebook-cell'].includes(uri.scheme)).map(uri => uri.fsPath);
  try { guardBuffers(repo.root, paths); }
  catch (cause) { throw new Error('Cannot proceed with unsaved editor changes. Save or close dirty editors in this repository and try again.', { cause }); }
}
function resolveLog(host: Host, operations: LogOperations, view: vscode.WebviewView, onDispose: () => void): () => Promise<void> {
  mountView(view.webview, host.context.extensionUri, 'log', 'Git Log');
  let revision = 0, ref = '', search = '', filters: LogFilters = EMPTY_FILTERS;
  let commits: Commit[] = [], displayed: Row[] = [], more = false, capped = false;
  let repo: Repo | undefined, snap: Snapshot | undefined, selected: Selection | undefined, plan: Plan | undefined;
  let recovery: Recovery = { label: '' }, ready = false, disposed = false, writing = false;
  let tail = Promise.resolve();
  let choiceCache: SnapshotChoices | undefined, choiceEpoch = 0, waiting: { m: ChoiceRequest; epoch: number } | undefined;
  const send = (m: PanelReply) => { if (!disposed) void view.webview.postMessage(m); };
  const notice = (text: string, error = false) => send({ type: 'notice', rev: revision, text: text.slice(0, 16000), error });
  const queue = (fn: () => Promise<void>) => tail = tail.then(async () => { if (!disposed) await fn(); }).catch((e: unknown) => notice(clipped(e), true));
  const assertCurrent = (target: Repo) => { if (disposed || target !== host.repo || target !== repo) throw new Error('The active repository changed; no action was taken.'); };
  const emit = (queryId?: number) => {
    const now = new Date(), datePreset = datePresets.find(p => { const range = presetRange(p, now); return filters.since === range.since && filters.until === range.until; });
    const state: PanelState = { type: 'state', rev: revision, repo: repo?.root ?? '', head: snap?.head ?? '', branch: snap?.branch ?? '', refs: snap?.refs ?? [], ref, search, filters, datePreset, queryId, rows: displayed, more, capped, recovery, planToken: plan?.token ?? null };
    send(state);
  };
  const emitPlan = () => { if (plan) send({ type: 'plan', rev: revision, token: plan.token, branch: shortBranch(plan.anchor.branch), commits: plan.commits }); };
  const resetRows = () => { revision++; commits = []; displayed = []; more = false; capped = false; selected = undefined; };
  const load = async () => {
    if (!repo || !snap) return;
    const p = await page(repo, snap, ref, search, commits.length, PAGE, filters);
    assertCurrent(repo);
    // Validate lane bounds before committing the new page to view state.
    const next = [...commits, ...p.commits]; displayed = graph(next, filteredHistory(search, filters));
    commits = next; more = p.more; capped = p.capped;
  };
  const refresh = async () => {
    if (repo !== host.repo) { ref = ''; search = ''; filters = EMPTY_FILTERS; plan = undefined; choiceCache = undefined; choiceEpoch++; }
    repo = host.repo; snap = undefined; recovery = { label: '' }; resetRows();
    try {
      if (repo) {
        [snap, recovery] = await Promise.all([snapshot(repo), operations.status(repo)]);
        assertCurrent(repo); await load();
      }
    } finally { if (repo === host.repo) emit(); }
  };
  const write = async (target: Repo, kind: Simple['kind'] | 'rebase' | 'recover', prompt: [string, string, string], job: () => Promise<Outcome>) => {
    const draft = plan;
    const check = () => {
      assertCurrent(target);
      if (kind === 'rebase' && (!draft || plan !== draft)) throw new Error('This rebase plan has expired.');
      if (kind !== 'branch') guardEditors(target);
    };
    check(); if (!await confirm(...prompt)) return;
    let outcome: Outcome; writing = true;
    try { outcome = await host.runWrite(target, async () => { check(); return job(); }); }
    catch (e) { try { await refresh(); } catch (readError) { host.log(`Git Log refresh: ${clipped(readError)}`); } throw e; }
    finally { writing = false; }
    if (kind === 'rebase') plan = undefined; // Success or an owned pause. A rejected apply keeps the draft editable.
    try { await refresh(); } catch (readError) { notice(`${outcome.message}\nCould not refresh Git Log: ${clipped(readError)}`, true); return; }
    notice(outcome.message, outcome.paused);
    if (outcome.paused) void vscode.window.showWarningMessage('Git paused. Inspect the conflict, then use Continue or Abort in Git Log.');
  };
  const act = async (target: Repo, commit: Commit, action: Action) => {
    const expected = { head: snap!.head, branch: snap!.branch }, on = shortBranch(expected.branch), id = commit.oid;
    if (action === 'rebase') {
      if (plan) throw new Error('Apply or cancel the open rebase plan before starting another.');
      const candidate = await prepareRebase(target, id, expected); assertCurrent(target); plan = candidate; emitPlan(); return;
    }
    let op: Simple; let title: string, detail: string, label: string;
    switch (action) {
      case 'branch': {
        const name = await vscode.window.showInputBox({ title: `New local branch at ${abbrev(id)}`, prompt: 'Branch name (does not change your checkout)', ignoreFocusOut: true, validateInput: s => !s.trim() || s.length > 240 ? 'Enter a branch name of 1–240 characters.' : undefined });
        if (!name) return;
        op = { kind: 'branch', name, oid: id }; title = `Create local branch ${name}?`; detail = 'Creates a branch at this commit without switching branches.'; label = 'Create Branch'; break;
      }
      case 'checkout': op = { kind: 'checkout', oid: id }; title = `Detach HEAD at ${abbrev(id)}?`; detail = `Leaves ${on} without moving its tip. New commits will not belong to a branch.`; label = 'Checkout Detached'; break;
      case 'cherry-pick': case 'revert': {
        let mainline: number | undefined;
        if (commit.parents.length > 1) {
          const parent = await vscode.window.showQuickPick(commit.parents.map((oid, i) => ({ label: `Parent ${i + 1}: ${abbrev(oid)}`, index: i + 1 })), { title: 'Choose the merge mainline', placeHolder: 'Use changes relative to this parent', ignoreFocusOut: true });
          if (!parent) return; mainline = parent.index;
        }
        op = { kind: action, oid: id, mainline }; label = action === 'revert' ? 'Revert' : 'Cherry-Pick'; title = `${label} ${abbrev(id)} on ${on}?`; detail = `${action === 'revert' ? 'Apply the inverse change' : 'Replay this change'} as a new commit${mainline ? ` relative to parent ${mainline}` : ''}. Git may pause for conflicts.`; break;
      }
      case 'reset-soft': case 'reset-mixed': case 'reset-hard': {
        const mode = action === 'reset-soft' ? 'soft' : action === 'reset-mixed' ? 'mixed' : 'hard';
        op = { kind: 'reset', mode, oid: id }; title = `Reset ${on} to ${abbrev(id)} (${mode})?`;
        detail = `Moves the current branch tip. ${mode === 'soft' ? 'Leaves the index and working tree unchanged.' : mode === 'mixed' ? 'Resets the index and leaves the working files unchanged.' : 'Replaces the index and tracked working files. Obstructing ignored files may also be lost.'}`;
        label = `Reset ${mode}`; break;
      }
    }
    await write(target, op.kind, [title, `${target.root}\n${id}\n${detail}`, label], () => operations.execute(target, expected, op));
  };
  const readChoices = async (m: ChoiceRequest, epoch: number) => {
    const target = repo, captured = snap;
    const current = () => ready && !disposed && view.visible && target === host.repo && target === repo && captured === snap &&
      m.repo === target?.root && m.rev === revision && epoch === choiceEpoch;
    if (!target || !captured || !current()) return;
    const stamp = { rev: m.rev, repo: m.repo, requestId: m.requestId };
    if (!vscode.workspace.isTrusted) { send({ type: 'choiceError', ...stamp, text: 'Trust this workspace to browse repository choices.' }); return; }
    try {
      if (choiceCache?.repo !== target) choiceCache = new SnapshotChoices(target);
      const list = await choiceCache.get(captured, ref, m, () => {
        if (!current() || !vscode.workspace.isTrusted) throw new Error('This picker request has expired.');
      });
      if (current() && vscode.workspace.isTrusted) send({ type: 'choices', ...stamp, ...list });
    } catch (e) {
      if (current() && vscode.workspace.isTrusted) send({ type: 'choiceError', ...stamp, text: clipped(e).replaceAll('\0', '').slice(0, 1024) });
    }
  };
  // A rapidly changed picker may have one running and one pending read, never a backlog per click.
  const requestChoices = (m: ChoiceRequest) => {
    const scheduled = !!waiting; waiting = { m, epoch: choiceEpoch };
    if (!scheduled) return queue(async () => { const next = waiting; waiting = undefined; if (next) await readChoices(next.m, next.epoch); });
  };
  const receive = async (m: Exclude<PanelRequest, ChoiceRequest>) => {
    if (m.type === 'ready') { ready = true; await refresh(); emitPlan(); return; }
    if (m.type === 'repository') { await host.selectRepo(); if (repo !== host.repo) await refresh(); return; }
    if (m.type === 'refresh') {
      if (m.rev !== revision || repo !== host.repo) throw new Error('The log changed. Refresh the current view instead.');
      const draft = plan;
      if (draft && !await confirm('Discard this rebase plan and refresh?', 'The pending steps and edited commit messages will be lost. Cancel to keep editing.', 'Discard Plan and Refresh')) return;
      if (repo !== host.repo || plan !== draft) return;
      plan = undefined; await refresh(); return;
    }
    const target = repo;
    if (!target) throw new Error('Select a Git repository first.');
    assertCurrent(target);
    if (m.type === 'apply' || m.type === 'cancelPlan') {
      // A focus/save may have advanced the graph revision while the user was typing.
      // Bind these two commands to the worktree and the original plan, not a page of rows.
      const p = plan; if (!p || p.token !== m.token || m.rev > revision) throw new Error('This rebase plan has expired.');
      if (m.type === 'cancelPlan') { plan = undefined; await refresh(); return; }
      instructions(p, m.steps);
      const summary = m.steps.map(s => `${s.verb} ${abbrev(s.oid)}${s.verb === 'reword' ? ': ' + s.message!.split('\n')[0].slice(0, 100) : ''}`).join('\n');
      await write(target, 'rebase', [`Rewrite ${m.steps.length} commits on ${shortBranch(p.anchor.branch)}?`, `${target.root}\nRewrites commit IDs. Do not rebase shared history without coordinating. No push will be performed.\n\n${summary}`, 'Rebase'], () => operations.rebase(target, p, m.steps));
      return;
    }
    if (!('rev' in m) || m.rev !== revision || !snap) throw new Error('The log changed. Review the current view before trying again.');
    if (m.type === 'query') {
      if (!vscode.workspace.isTrusted || (m.repo !== undefined && m.repo !== target.root)) throw new Error('This query is not for the current trusted repository.');
      if (m.ref && m.ref !== HEAD_SCOPE && !snap.refs.some(r => r.name === m.ref)) throw new Error('Unknown ref.');
      ref = m.ref; search = m.search; filters = m.filters ?? EMPTY_FILTERS;
      if (m.datePreset) filters = { ...filters, ...presetRange(m.datePreset) };
      resetRows(); try { await load(); } finally { if (repo === host.repo && vscode.workspace.isTrusted) emit(m.queryId); } return;
    }
    if (m.type === 'more') { if (more) { await load(); emit(); } return; }
    if (m.type === 'recover') {
      if (!recovery.id || recovery.id !== m.id) throw new Error('This operation is not owned by Branchwork.');
      const label = m.mode === 'abort' ? 'Abort' : 'Continue';
      await write(target, 'recover', [`${label} the paused Git operation?`, `${target.root}\n${m.mode === 'abort' ? 'Restore the original branch tip. Conflict resolutions and in-progress changes may be lost.' : 'Commit the staged resolution and resume the confirmed operation.'}`, label], () => operations.recover(target, m.id, m.mode));
      return;
    }
    if (!('oid' in m)) return;
    const commit = commits.find(c => c.oid === m.oid); if (!commit) throw new Error('Commit is outside this log view.');
    if (m.type === 'copyRevision') { await vscode.env.clipboard.writeText(commit.oid); notice('Full revision number copied.'); return; }
    if (m.type === 'act') { await act(target, commit, m.action); return; }
    if (m.type === 'select') { const s = await selectCommit(target, m.oid, m.parent); assertCurrent(target); selected = s; send({ type: 'detail', rev: revision, detail: s.detail }); return; }
    if (m.type === 'diff') {
      if (!selected || selected.detail.oid !== m.oid || selected.detail.parent !== m.parent || !selected.entries[m.file]) throw new Error('Select the displayed file again.');
      const entry = selected.entries[m.file]; const [left, right] = await diffSides(target, selected, m.file); assertCurrent(target);
      await vscode.commands.executeCommand('vscode.diff', host.textUri(filename(entry.previous), left), host.textUri(filename(entry.path), right), `${entry.path} (${abbrev(selected.detail.parents[m.parent] ?? 'empty tree')} ↔ ${abbrev(m.oid)})`, { preview: true });
    }
  };
  let refreshQueued = false, hiddenChange = false;
  const subscriptions = [
    view.webview.onDidReceiveMessage((m: unknown) => {
      if (!panelRequest(m)) return notice('Unsupported Git Log request.', true);
      return m.type === 'choices' ? requestChoices(m) : queue(() => receive(m));
    }),
    (host.onDidChangeHistory ?? host.onDidChange)(() => {
      if (repo !== host.repo) { plan = undefined; choiceEpoch++; choiceCache = undefined; } // Invalidate even a switch away and back mid-request.
      if (!view.visible) { hiddenChange = true; return; }
      if (ready && (!writing || repo !== host.repo) && !refreshQueued) { refreshQueued = true; return queue(async () => { refreshQueued = false; await refresh(); }); }
    }),
    view.onDidChangeVisibility(() => {
      if (ready && view.visible) return queue(async () => { if (hiddenChange || repo !== host.repo) { hiddenChange = false; await refresh(); } else emit(); emitPlan(); });
    })
  ];
  view.onDidDispose(() => { disposed = true; for (const sub of subscriptions) sub.dispose(); onDispose(); });
  // Explicit Show Log can revisit an already-mounted startup view. Its ordinary refresh
  // preserves the same-repository draft; neither this callback nor passive refresh opens a view.
  return () => ready && !disposed ? queue(refresh) : Promise.resolve();
}
export function registerLog(host: Host): void {
  const operations = new LogOperations();
  let revisit: (() => Promise<void>) | undefined;
  host.context.subscriptions.push(vscode.window.registerWebviewViewProvider(ID, { resolveWebviewView: view => {
    const reload: () => Promise<void> = resolveLog(host, operations, view, () => { if (revisit === reload) revisit = undefined; });
    revisit = reload;
  } }, { webviewOptions: { retainContextWhenHidden: true } }), vscode.commands.registerCommand('branchwork.showLog', async () => {
    const mounted = revisit; await vscode.commands.executeCommand(`${ID}.focus`); await mounted?.();
  }));
  // Registration runs once, after repository discovery. Never subscribe to focus/save/repo changes to open a panel.
  if (vscode.workspace.isTrusted && host.repo && vscode.workspace.getConfiguration('branchwork.log').get('openOnStartup', true)) {
    void vscode.commands.executeCommand(`${ID}.focus`, { preserveFocus: true }).then(undefined, e => host.log(`Could not reveal Git Log: ${clipped(e)}`));
  }
}
