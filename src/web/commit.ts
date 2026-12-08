import { isReply, messageLimit, validText, type ComposerFile, type ComposerLocale, type ComposerReply, type ComposerRequest, type ComposerState } from '../commit/composerProtocol';
import { bridge, el } from './bridge';

/** UI strings of the commit form. Repository data (paths, branch, list names) is never translated. */
const strings = {
  en: {
    worktree: 'Worktree', message: 'Commit message', placeholder: 'Summary, then an optional description',
    commit: 'Commit', push: 'Commit and Push…', dialog: 'Open Commit Dialog…', tracked: 'Tracked changes', untracked: 'Untracked files',
    previous: 'Previous', next: 'Next', loading: 'Loading changes…', pickWorktree: 'Select a worktree…', noWorktrees: 'No worktrees',
    noChanges: 'No changes.', noFiles: 'No files available.', worktreeNo: 'Worktree #', branch: 'Branch', list: 'Changelist',
    unavailable: 'Unavailable', noList: 'No active changelist', waiting: 'Waiting for the current action…',
    selectWorktree: 'Select a worktree with an available changelist.', openRepo: 'Open a trusted local Git worktree to commit.',
    emptyList: 'No changed files in this changelist.', updating: 'Updating file selection…',
    needBoth: 'Check at least one file and enter a commit message.', needFile: 'Check at least one file to commit.',
    needMessage: (n: number) => `${n} checked. Enter a commit message.`, tooLong: 'Use at most 32,768 characters and no NUL in the commit message.',
    ready: (n: number, t: number) => `${n} of ${t} files checked.`, commitTip: 'Commit the checked files locally (Ctrl+Enter or Cmd+Enter)',
    pushTip: 'Commit locally, then review the push', changed: 'Files changed. Review the current selection.',
    include: (f: string, s: string) => `Include ${f} in commit, ${s}`, diffTip: 'Double-click or press Enter to show the diff',
    pages: (t: string) => `${t} pages`, prevPage: (t: string) => `Previous page of ${t}`, nextPage: (t: string) => `Next page of ${t}`,
    files: 'Files to include in this commit'
  },
  'zh-cn': {
    worktree: '工作树', message: '提交说明', placeholder: '第一行写摘要，空一行后可写详细说明',
    commit: '提交', push: '提交并推送…', dialog: '在标签页中打开…', tracked: '已跟踪的改动', untracked: '未跟踪的文件',
    previous: '上一页', next: '下一页', loading: '正在读取改动…', pickWorktree: '选择工作树…', noWorktrees: '没有工作树',
    noChanges: '没有改动。', noFiles: '没有可提交的文件。', worktreeNo: '工作树 #', branch: '分支', list: '更改列表',
    unavailable: '不可用', noList: '没有活动的更改列表', waiting: '正在等待当前操作完成…',
    selectWorktree: '请选择一个有可用更改列表的工作树。', openRepo: '请打开受信任的本地 Git 工作树后再提交。',
    emptyList: '这个更改列表里没有改动的文件。', updating: '正在更新勾选…',
    needBoth: '请至少勾选一个文件，并填写提交说明。', needFile: '请至少勾选一个文件。',
    needMessage: (n: number) => `已勾选 ${n} 个，请填写提交说明。`, tooLong: '提交说明最多 32768 个字符，且不能包含 NUL。',
    ready: (n: number, t: number) => `已勾选 ${n} / ${t} 个文件。`, commitTip: '在本地提交勾选的文件（Ctrl+Enter 或 Cmd+Enter）',
    pushTip: '先在本地提交，再预览并确认推送', changed: '文件有变化，请重新检查勾选。',
    include: (f: string, s: string) => `提交时包含 ${f}，${s}`, diffTip: '双击或按回车显示差异',
    pages: (t: string) => `${t}分页`, prevPage: (t: string) => `${t}上一页`, nextPage: (t: string) => `${t}下一页`,
    files: '要包含在本次提交中的文件'
  }
} satisfies Record<ComposerLocale, Record<string, unknown>>;
let t: typeof strings.en = strings.en;

const channel = bridge<ComposerRequest, ComposerReply>(), app = document.getElementById('app')!;
app.className = 'bw-composer';
const form = el('form'), fields = el('div'), header = el('header'), version = el('small', 'Branchwork Git');
fields.className = 'bw-fields'; header.className = 'bw-heading'; version.className = 'bw-version';
function button(title: string, click?: () => void) {
  const b = el('button', title); b.type = click ? 'button' : 'submit'; if (click) b.addEventListener('click', click); return b;
}
const popup = button(t.dialog, () => channel.send({ type: 'dialog' })); popup.className = 'bw-link'; header.append(version, popup);
const repoLine = el('div'), repoLabel = el('label', t.worktree), repo = el('select');
repoLabel.htmlFor = repo.id = 'commit-worktree'; repoLine.className = 'bw-repo'; repoLine.append(repoLabel, repo);
const identity = el('p'), root = el('p'); identity.className = 'bw-identity'; root.className = 'bw-context';
const fileArea = el('section'); fileArea.className = 'bw-files'; fileArea.setAttribute('aria-label', t.files);
const messageLabel = el('label', t.message), message = el('textarea'); messageLabel.htmlFor = message.id = 'commit-message';
message.rows = 3; message.maxLength = messageLimit; message.placeholder = t.placeholder;
const footer = el('footer'), status = el('p'), notice = el('p'), buttons = el('div');
status.id = 'commit-hint'; status.setAttribute('role', 'status'); notice.className = 'bw-notice'; notice.setAttribute('role', 'alert'); notice.hidden = true;
buttons.className = 'bw-actions'; const commit = button(t.commit), push = button(t.push, () => submit(true)); commit.className = 'primary';
for (const b of [commit, push]) b.setAttribute('aria-describedby', status.id);
commit.setAttribute('aria-keyshortcuts', 'Control+Enter Meta+Enter'); buttons.append(commit, push);

let state: ComposerState | undefined, edit = 0, localEdit = 0, op = 0, draftVersion = 0, total = 0;
let checked = new Set<number>();
// Keep checkboxes usable during the round trip. Only one intent is in flight per document;
// later clicks (including a second click on the same file) apply to the same inventory or not at all.
let pending: Extract<ComposerRequest, { op: number }> | undefined;
const queued = new Map<number, boolean>();
function locked() { return !state?.scope || state.busy || pending?.type === 'repo' || pending?.type === 'submit'; }
function wanted(id: number) {
  return queued.get(id) ?? (pending?.type === 'toggle' && pending.frame === state?.frame && pending.file === id ? pending.checked : checked.has(id));
}
function nextOp(s: ComposerState) { return op = Math.max(op, s.ack) + 1; }
function sendNextCheck() {
  if (!state || locked() || pending) return;
  for (const [file, value] of queued) {
    queued.delete(file); if (checked.has(file) === value) continue;
    pending = { type: 'toggle', file, checked: value, op: nextOp(state), frame: state.frame };
    channel.send(pending); break;
  }
}
function submit(andPush: boolean) {
  if (!state || locked() || pending || queued.size || !checked.size || !validText(message.value) || !message.value.trim()) return;
  pending = { type: 'submit', op: nextOp(state), revision: state.revision, text: message.value, push: andPush };
  updateControls(); channel.send(pending);
}
form.addEventListener('submit', e => { e.preventDefault(); submit(false); });
repo.addEventListener('change', () => {
  if (!state || repo.disabled || repo.value === '') return;
  const index = Number(repo.value); if (index === state.activeRepo || !Number.isSafeInteger(index) || index < 0 || index >= state.repos.length) return;
  pending = { type: 'repo', op: nextOp(state), revision: state.revision, repo: index }; updateControls(); channel.send(pending);
});
message.addEventListener('input', () => {
  if (state?.scope && !locked() && validText(message.value)) {
    localEdit = ++edit;
    channel.send({ type: 'draft', scope: state.scope, text: message.value, edit: localEdit, draftVersion });
  }
  updateControls();
});
message.addEventListener('keydown', e => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.isComposing) { e.preventDefault(); submit(false); }
});

const pageSize = 40;
function group(untracked: boolean) {
  const details = el('details'), summary = el('summary'), rows = el('div'), pager = el('nav'), range = el('span');
  const title = () => untracked ? t.untracked : t.tracked;
  details.open = !untracked; details.hidden = true; details.className = 'bw-group'; summary.textContent = title(); rows.className = 'bw-rows';
  let files: readonly ComposerFile[] = [], page = 0;
  const controls = new Map<HTMLInputElement, number>();
  const previous = button(t.previous, () => move(-1)), next = button(t.next, () => move(1));
  pager.className = 'bw-pages'; range.setAttribute('aria-live', 'polite');
  pager.append(previous, range, next); details.append(summary, rows, pager); fileArea.append(details);
  function move(direction: number) {
    page = Math.max(0, Math.min(Math.ceil(files.length / pageSize) - 1, page + direction)); render();
    if ((direction > 0 ? next : previous).disabled) (direction > 0 ? previous : next).focus();
  }
  function sync() {
    for (const [box, id] of controls) { box.disabled = locked(); box.checked = wanted(id); }
  }
  function render() {
    controls.clear(); rows.replaceChildren(); pager.hidden = !details.open || files.length <= pageSize;
    summary.textContent = `${title()} (${files.length})`;
    previous.textContent = t.previous; next.textContent = t.next;
    pager.setAttribute('aria-label', t.pages(title())); previous.setAttribute('aria-label', t.prevPage(title())); next.setAttribute('aria-label', t.nextPage(title()));
    if (!details.open) return;
    const frame = state?.frame, start = page * pageSize, end = Math.min(files.length, start + pageSize);
    range.textContent = `${start + 1}–${end} / ${files.length}`; previous.disabled = page === 0; next.disabled = end === files.length;
    for (const file of files.slice(start, end)) {
      // The checkbox is the only toggle. Like IDEA, a double-click (or Enter) on the file name opens its diff.
      const row = el('div'), box = el('input'), name = el('span', file.name), status = el('span', file.status);
      row.className = 'bw-file'; row.setAttribute('data-color', file.color); row.title = `${file.name}\n${file.status}\n${t.diffTip}`;
      name.className = 'bw-file-name'; status.className = 'bw-file-status'; box.type = 'checkbox'; name.tabIndex = 0;
      name.setAttribute('role', 'button'); name.setAttribute('aria-label', `${file.name}: ${t.diffTip}`);
      box.setAttribute('aria-label', t.include(file.name, file.status)); controls.set(box, file.id);
      box.addEventListener('change', () => {
        if (locked() || frame !== state?.frame || !controls.has(box)) return;
        queued.set(file.id, box.checked); sendNextCheck(); updateControls();
      });
      const diff = () => { if (state && frame === state.frame) channel.send({ type: 'diff', frame: state.frame, file: file.id }); };
      name.addEventListener('dblclick', diff);
      name.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); diff(); } });
      row.append(box, name, status); rows.append(row);
    }
    sync();
  }
  details.addEventListener('toggle', render);
  return { sync, render, focus() { (controls.keys().next().value ?? summary).focus(); }, load(all: readonly ComposerFile[], reset: boolean) {
    files = all.filter(f => f.untracked === untracked); details.hidden = !files.length;
    if (reset) { page = 0; details.open = !untracked || all.every(f => f.untracked); }
    page = Math.min(page, Math.max(0, Math.ceil(files.length / pageSize) - 1)); summary.textContent = `${title()} (${files.length})`; render();
  }, get visible() { return !details.hidden; } };
}
const tracked = group(false), untracked = group(true);
const empty = el('p', t.loading); empty.className = 'bw-empty'; fileArea.append(empty);
fields.append(header, repoLine, identity, root, fileArea, messageLabel, message, notice); footer.append(status, buttons); form.append(fields, footer); app.append(form);
function updateControls() {
  const waiting = !!pending || !!queued.size, blank = !message.value.trim();
  repo.disabled = !state || state.busy || waiting || state.repos.length === 0 || (state.repos.length === 1 && state.activeRepo !== null);
  message.disabled = locked(); push.disabled = commit.disabled = locked() || waiting || !checked.size || blank || !validText(message.value);
  let hint: string;
  if (!state) hint = t.loading;
  else if (state.busy || pending?.type === 'submit' || pending?.type === 'repo') hint = t.waiting;
  else if (!state.scope) hint = state.repos.length ? t.selectWorktree : t.openRepo;
  else if (!total) hint = t.emptyList;
  else if (waiting) hint = t.updating;
  else if (!checked.size) hint = blank ? t.needBoth : t.needFile;
  else if (blank) hint = t.needMessage(checked.size);
  else if (!validText(message.value)) hint = t.tooLong;
  else hint = t.ready(checked.size, total);
  if (status.textContent !== hint) status.textContent = hint;
  commit.title = commit.disabled ? hint : t.commitTip;
  push.title = push.disabled ? hint : t.pushTip; tracked.sync(); untracked.sync();
}
/** Swap static labels when the host reports a different UI language. */
function applyLocale(locale: ComposerLocale | undefined) {
  const next = strings[locale ?? 'en'] ?? strings.en; if (next === t) return;
  t = next; document.documentElement?.setAttribute?.('lang', locale === 'zh-cn' ? 'zh-CN' : 'en');
  popup.textContent = t.dialog; repoLabel.textContent = t.worktree; messageLabel.textContent = t.message; message.placeholder = t.placeholder;
  commit.textContent = t.commit; push.textContent = t.push; fileArea.setAttribute('aria-label', t.files);
  tracked.render(); untracked.render();
}
function acceptDraft(input: Extract<ComposerReply, { type: 'state' | 'draft' }>, switched = false) {
  // A background refresh or echo of an earlier keystroke must not move the caret or undo typing.
  if (!switched && (input.scope !== state?.scope || input.editAck < localEdit || input.draftVersion < draftVersion)) return;
  if (switched) localEdit = 0;
  draftVersion = input.draftVersion; if (message.value !== input.draft) message.value = input.draft;
}
function updateRepos(s: ComposerState, old?: ComposerState) {
  if (!old || old.locale !== s.locale || old.repos.length !== s.repos.length || (old.activeRepo === null) !== (s.activeRepo === null) || old.repos.some((p, i) => p !== s.repos[i])) {
    const options = s.repos.map((p, i) => { const o = el('option', p); o.value = String(i); return o; });
    if (s.activeRepo === null) { const o = el('option', options.length ? t.pickWorktree : t.noWorktrees); o.value = ''; options.unshift(o); }
    repo.replaceChildren(...options);
  }
  repo.value = s.activeRepo === null ? '' : String(s.activeRepo);
}
channel.listen(input => {
  if (!isReply(input)) return;
  if (input.type === 'focus') {
    if (!state?.scope) { if (!repo.disabled) repo.focus(); }
    else if (checked.size || !total) message.focus(); else (tracked.visible ? tracked : untracked).focus();
    return;
  }
  if (input.type === 'draft') { acceptDraft(input); updateControls(); return; }
  const old = state, switched = old?.scope !== input.scope, newFrame = old?.frame !== input.frame;
  if ((old && input.revision < old.revision) || (newFrame && !input.files)) return;
  const discarded = newFrame && (!!queued.size || pending?.type === 'toggle');
  if (newFrame || (pending && input.ack >= pending.op && input.notice)) queued.clear();
  if (pending && input.ack >= pending.op) pending = undefined;
  state = input; checked = new Set(input.checked); acceptDraft(input, switched); applyLocale(input.locale);
  updateRepos(input, old); version.textContent = `Branchwork Git${input.version ? ` v${input.version}` : ''}`;
  popup.hidden = input.surface === 'dialog'; root.textContent = input.root;
  identity.textContent = input.scope ? [input.slot === undefined ? '' : `${t.worktreeNo}${input.slot + 1}`, `${t.branch}: ${input.branch || t.unavailable}`, `${t.list}: ${input.list}`].filter(Boolean).join(' · ') : t.noList;
  if (input.files) {
    total = new Set(input.files.map(f => f.id)).size; tracked.load(input.files, switched); untracked.load(input.files, switched);
    empty.hidden = total > 0; empty.textContent = input.scope ? t.noChanges : t.noFiles;
  }
  const feedback = input.notice || (discarded ? t.changed : '');
  if (notice.textContent !== feedback) notice.textContent = feedback; notice.hidden = !feedback;
  sendNextCheck(); updateControls();
});
updateControls(); channel.send({ type: 'ready' });
