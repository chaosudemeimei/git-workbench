import { bridge, el } from './bridge';
import { Draft, isFromView, isToView, type FromView, type MergeModel, type ToView } from '../merge/protocol';

const api = bridge<FromView, ToView>();
const root = document.getElementById('app')!;
root.classList.add('bw-merge');
let notify: ((message: string) => void) | undefined;
function button(label: string, action: () => void): HTMLButtonElement {
  const b = el('button', label); b.type = 'button'; b.addEventListener('click', action); return b;
}
function sidePane(title: string, text: string) {
  const pane = el('section'); pane.className = 'bw-merge-pane'; pane.setAttribute('aria-label', title);
  const h = el('h2', title), hint = el('p', text.endsWith('\n') ? 'Read-only · final newline' : 'Read-only · no final newline');
  const active = el('pre'); active.className = 'bw-merge-excerpt'; active.tabIndex = 0; active.hidden = true;
  const full = el('pre', text); full.className = 'bw-merge-source'; full.setAttribute('aria-label', title + ', full file'); full.tabIndex = 0;
  pane.append(h, hint, active, full);
  return { pane, showHunk: (number: number, value: string) => {
    active.hidden = false; active.setAttribute('aria-label', `${title}, hunk ${number}`);
    active.textContent = `Hunk ${number}\n` + (value || '(empty side)');
  } };
}
function mount(model: MergeModel) {
  const draft = new Draft(model.regions), editors: HTMLTextAreaElement[] = [], labels = new Map<number, HTMLElement>();
  const actions: HTMLButtonElement[] = []; let busy = false;
  const title = el('h1', 'Resolve conflicts'), name = el('p', model.file); name.className = 'bw-merge-path';
  const note = el('p', model.note), tools = el('div'); tools.className = 'bw-merge-tools';
  const status = el('span'); status.setAttribute('role', 'status'); const message = el('p'); message.setAttribute('role', 'status');
  message.className = 'bw-merge-message';
  const clean = button('Merge all non-conflicting changes', () => {
    const changed = draft.mergeClean(); for (const i of changed) setEditor(i);
    message.textContent = changed.length ? `Applied Git’s clean changes in ${changed.length} region(s). Edited regions were kept.` : 'No untouched clean changes to apply. Your edits and hunk choices were kept.';
    update();
  });
  const resolve = button('Mark resolved…', () => {
    if (busy || draft.remaining) return;
    const request: FromView = { type: 'resolve', parts: [...draft.parts] };
    if (!isFromView(request)) { message.textContent = 'The draft is too large or contains invalid text. Nothing was written.'; return; }
    busy = true; update(); message.textContent = 'Waiting for confirmation. Nothing has been staged by this action yet.';
    api.send(request);
  });
  function update() {
    for (const area of editors) area.readOnly = busy;
    for (const b of actions) b.disabled = busy;
    clean.disabled = busy; resolve.disabled = busy || draft.remaining > 0;
    status.textContent = `${draft.remaining} undecided hunk${draft.remaining === 1 ? '' : 's'}`;
    for (const [i, label] of labels) label.textContent = draft.unresolved(i) ? 'Undecided' : 'Chosen';
  }
  function setEditor(i: number) { editors[i].value = draft.parts[i]; }
  tools.append(clean, resolve, status);
  const grid = el('div'); grid.className = 'bw-merge-grid';
  const yours = sidePane('Yours · stage 2', model.yours), theirs = sidePane('Theirs · stage 3', model.theirs);
  const center = el('section'); center.className = 'bw-merge-pane bw-merge-result'; center.setAttribute('aria-label', 'Editable result');
  center.append(el('h2', 'Result'), el('p', 'Editable draft · nothing is saved until confirmed'));
  const body = el('div'); body.className = 'bw-merge-editors'; body.tabIndex = 0; body.setAttribute('aria-label', 'Result regions');
  let number = 0;
  model.regions.forEach((r, i) => {
    const block = el('section'); block.className = 'bw-merge-region';
    const area = el('textarea'); editors.push(area); area.textContent = r.initial; area.spellcheck = false; area.wrap = 'off';
    // Use the DOM rows attribute, not an inline style blocked by the webview CSP.
    area.rows = Math.max(1, Math.min(15, r.initial.split('\n', 16).length));
    area.addEventListener('input', () => draft.edit(i, area.value));
    if (r.kind === 'conflict') {
      const n = ++number, heading = el('div'); heading.className = 'bw-merge-hunk';
      const state = el('span'); labels.set(i, state); heading.append(el('h3', `Hunk ${n}`), state);
      const choices = el('div'); choices.className = 'bw-merge-choices'; const inspect = () => { yours.showHunk(n, r.yours); theirs.showHunk(n, r.theirs); };
      for (const [label, side] of [['Use Yours', 'yours'], ['Use Theirs', 'theirs'], ['Keep edited hunk', 'edited']] as const) {
        const pick = button(label, () => { inspect(); draft.accept(i, side); setEditor(i); update(); message.textContent = `Hunk ${n}: ${label}. The draft has not been staged.`; });
        pick.setAttribute('aria-label', `${label}, hunk ${n}`); choices.append(pick); actions.push(pick);
      }
      block.classList.add('bw-merge-conflict'); block.append(heading, choices); block.addEventListener('focusin', inspect);
      area.setAttribute('aria-label', `Editable result for conflict hunk ${n}`); if (n === 1) inspect();
    } else area.setAttribute('aria-label', `Editable result context ${i + 1}`);
    block.append(area); body.append(block);
  });
  center.append(body); grid.append(yours.pane, center, theirs.pane); root.replaceChildren(title, name, note, tools, message, grid);
  notify = msg => { busy = false; update(); message.textContent = msg; }; update();
}
api.listen(raw => {
  if (!isToView(raw)) return;
  if (raw.type === 'model') { if (!notify) mount(raw.model); } // refreshes must never reset a live draft
  else notify?.(raw.message);
});
api.send({ type: 'ready' });
