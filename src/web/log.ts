import { bridge, el } from './bridge';
import { commitDetail } from './commitDetail';
import { actions, childPath, MAX_COMMITS, MAX_MESSAGE, verbs } from '../log/protocol';
import type { Action, ChoiceReply, ChoiceRequest, ChoiceTarget, Details, PlanItem, Row, State, Step, Verb } from '../log/protocol';
import { MAX_QUERY_TEXT, MAX_QUERY_PATH, calendarDay, filteredHistory, isDatePreset, queryPath, queryText, type DatePreset } from '../log/filters';
import { activeScopes, clearedQuery, panelReply, retainedDraft, scopeGroups, type AppliedQuery, type PanelReply, type PanelRequest, type PanelState, type ScopeKey } from '../log/panel';

const port = bridge<PanelRequest, unknown>();
const root = document.getElementById('app')!; root.classList.add('bw-log');
const labels: Record<Action, string> = { checkout: 'Checkout (detach HEAD)…', branch: 'New Branch Here…', 'cherry-pick': 'Cherry-Pick…', revert: 'Revert Commit…', 'reset-soft': 'Reset: Soft…', 'reset-mixed': 'Reset: Mixed…', 'reset-hard': 'Reset: Hard…', rebase: 'Interactive Rebase From Here…' };
const makeButton = (label: string, click: () => void) => { const b = el('button', label); b.type = 'button'; b.addEventListener('click', click); return b; };
const heading = (text: string) => el('h2', text);
const abbrev = (hash: string) => hash.slice(0, 10);
const displayRef = (name: string) => name.replace(/^refs\/heads\//, 'branch: ').replace(/^refs\/remotes\//, 'remote: ').replace(/^refs\/tags\//, 'tag: ');
const option = (text: string, value: string) => { const o = el('option', text); o.value = value; return o; };
let state: PanelState | undefined, selected = '', parent = 0, detail: Details | undefined;
let plan: { repo: string; token: string; branch: string; rows: (PlanItem & { verb: Verb; edited: string })[] } | undefined;
let invoker: HTMLButtonElement | undefined;

const tools = el('form'); tools.className = 'log-tools'; tools.setAttribute('aria-label', 'Filter history');
const repository = makeButton('Repository…', () => port.send({ type: 'repository' }));
const rail = el('nav'); rail.id = 'log-scopes'; rail.className = 'log-scopes'; rail.setAttribute('aria-label', 'History scopes');
const toggle = makeButton('Scopes', () => {
  const collapsed = root.classList.toggle('scopes-collapsed'); toggle.setAttribute('aria-expanded', String(!collapsed));
}); toggle.className = 'log-scope-toggle'; toggle.setAttribute('aria-controls', rail.id); toggle.setAttribute('aria-expanded', 'true');
const scope = el('select'); scope.className = 'log-scope-select'; scope.setAttribute('aria-label', 'Branch or tag scope');
function field(label: string, type: string, hint: string, max = MAX_QUERY_TEXT) {
  const input = el('input'), wrap = el('label'); wrap.className = 'log-field';
  input.type = type; input.title = hint;
  if (type === 'date') { input.min = '0001-01-01'; input.max = '9999-12-31'; }
  else { input.placeholder = hint; input.maxLength = max; }
  input.addEventListener('input', () => input.removeAttribute('aria-invalid'));
  wrap.append(el('span', label), input); return { input, wrap };
}
const messageField = field('Message', 'search', 'Text in subject or body'), authorField = field('Custom author', 'text', 'Name or email');
const fromField = field('From (local)', 'date', 'First included commit date'), throughField = field('Through (local)', 'date', 'Last included commit date');
const pathField = field('Custom path', 'text', 'Literal repo-relative file or directory', MAX_QUERY_PATH);
const inputs = { search: messageField.input, author: authorField.input, since: fromField.input, until: throughField.input, path: pathField.input };
const dateLabel = el('label'), dateSelect = el('select'); dateLabel.className = 'log-field log-date-choice';
const dates: Record<DatePreset | 'custom', string> = { all: 'All dates', today: 'Today', yesterday: 'Yesterday', last7: 'Last 7 days', last30: 'Last 30 days', custom: 'Custom dates…' };
for (const [value, label] of Object.entries(dates)) dateSelect.append(option(label, value));
dateSelect.setAttribute('aria-label', 'Date filter'); dateLabel.append(el('span', 'Date'), dateSelect);
const filterBar = el('div'); filterBar.className = 'log-filter-bar';
const drop = el('div'); drop.className = 'log-choice-drop'; drop.hidden = true;
const choiceHint = el('div'); choiceHint.id = 'log-choice-hint'; choiceHint.setAttribute('role', 'status');
const choices = el('div'); choices.id = 'log-filter-choices'; choices.setAttribute('role', 'menu'); choices.setAttribute('aria-describedby', choiceHint.id);
drop.append(choiceHint, choices); filterBar.append(tools, drop);
let opened: ChoiceRequest | undefined, requestId = 0;
function trigger(title: string, target: ChoiceTarget) {
  const b = makeButton(title, () => opened?.picker === target.picker ? closeChoices(true) : openChoices(target));
  b.className = 'log-choice-trigger'; b.setAttribute('aria-haspopup', 'menu'); b.setAttribute('aria-expanded', 'false'); b.setAttribute('aria-controls', choices.id);
  b.addEventListener('keydown', e => { if (e.key === 'ArrowDown') { e.preventDefault(); openChoices(target); } }); return b;
}
const authorPick = trigger('Author: All authors ▾', { picker: 'author' }), pathPick = trigger('Path: All paths ▾', { picker: 'path', directory: '' });
const submit = el('button', 'Apply filters'); submit.type = 'submit';
const clear = makeButton('Clear all', () => removeScope()); clear.title = 'Clear every filter and show all refs';
const refresh = makeButton('Refresh', () => { if (state) port.send({ type: 'refresh', rev: state.rev }); });
tools.noValidate = true; // Report malformed or half-entered dates even if the browser exposes their value as ''.
tools.append(repository, toggle, scope, messageField.wrap, authorPick, authorField.wrap, dateLabel, fromField.wrap, throughField.wrap, pathPick, pathField.wrap, submit, clear, refresh);
authorField.wrap.hidden = pathField.wrap.hidden = fromField.wrap.hidden = throughField.wrap.hidden = true;

type FilterQuery = AppliedQuery & { datePreset?: DatePreset };
let sent: FilterQuery | undefined, next: FilterQuery | undefined, queryId = 0;
// Rapid selections (notably the two custom calendar bounds) compose instead of racing the same revision.
const currentQuery = (): FilterQuery => next ?? sent ?? { ref: state!.ref, search: state!.search, filters: state!.filters };
function sendQuery(q: FilterQuery): void {
  if (!state?.repo) return;
  if (sent) { next = q; return; }
  sent = q; port.send({ type: 'query', rev: state.rev, repo: state.repo, queryId: ++queryId, ref: q.ref, search: q.search, filters: q.filters, datePreset: q.datePreset });
}
const applyRef = (ref: string) => { if (state?.repo) sendQuery({ ...currentQuery(), ref }); };
function setDraft(q: AppliedQuery, only?: ScopeKey): void {
  for (const k of Object.keys(inputs) as (keyof typeof inputs)[]) if (!only || k === only) {
    inputs[k].value = k === 'search' ? q.search : q.filters[k]; inputs[k].removeAttribute('aria-invalid');
  }
}
function removeScope(key?: ScopeKey): void {
  if (!state?.repo) return;
  const base = currentQuery(), q = clearedQuery(base, key); setDraft(q, key); closeChoices();
  if (!key) {
    authorField.wrap.hidden = pathField.wrap.hidden = fromField.wrap.hidden = throughField.wrap.hidden = true;
    dateSelect.value = 'all';
  }
  sendQuery({ ...q, datePreset: key && key !== 'since' && key !== 'until' ? base.datePreset : undefined });
}
function invalid(input: HTMLInputElement, text: string): false {
  input.setAttribute('aria-invalid', 'true'); input.setAttribute('aria-errormessage', alert.id); input.focus(); announce(text, true); return false;
}
function validDates(): boolean {
  const { since, until } = inputs;
  for (const input of [since, until]) if (!input.validity.valid || !calendarDay(input.value)) return invalid(input, 'Enter a complete, valid calendar date (YYYY-MM-DD), or leave it empty.');
  if (since.value && until.value && since.value > until.value) return invalid(until, 'Through must be on or after From.');
  since.removeAttribute('aria-invalid'); until.removeAttribute('aria-invalid'); return true;
}
function closeChoices(focus = false): void {
  if (!opened) return;
  const b = opened.picker === 'author' ? authorPick : pathPick;
  opened = undefined; drop.hidden = true; choices.replaceChildren(); choiceHint.textContent = ''; b.setAttribute('aria-expanded', 'false');
  if (focus) b.focus();
}
function openChoices(target: ChoiceTarget): void {
  if (!state?.repo) return;
  closeChoices(); opened = { type: 'choices', rev: state.rev, repo: state.repo, requestId: ++requestId, ...target };
  const author = target.picker === 'author'; (author ? authorPick : pathPick).setAttribute('aria-expanded', 'true');
  choices.setAttribute('aria-label', author ? 'Author choices' : 'Path choices'); drop.hidden = false;
  drawChoices(opened); choices.querySelector('button')?.focus(); port.send(opened);
}
function drawChoices(m: ChoiceRequest, result?: ChoiceReply, error?: string): void {
  const author = m.picker === 'author', key = m.picker, field = author ? authorField : pathField;
  const focused = choices.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.choice : undefined;
  const location = m.picker === 'path' ? `Snapshot /${m.directory}${m.directory ? '/' : ''}. ` : '';
  choiceHint.textContent = location + (error ? `${error} Use the custom entry instead.` : !result ? 'Loading choices…' :
    result.limited ? 'Limited list. Use the custom entry for other values.' : !result.items.length ? 'No choices in this snapshot.' : `${result.items.length} ${author ? 'authors' : 'entries'}.`);
  choices.replaceChildren();
  function item(label: string, action: () => void, checked?: boolean) {
    const b = makeButton(label, () => { if (opened === m && state?.rev === m.rev && state.repo === m.repo) action(); });
    b.tabIndex = -1; b.dataset.choice = String(choices.children.length); b.title = label;
    b.setAttribute('role', checked === undefined ? 'menuitem' : 'menuitemradio');
    if (checked !== undefined) b.setAttribute('aria-checked', String(checked));
    choices.append(b); if (focused === b.dataset.choice) b.focus({ preventScroll: true });
  }
  const pick = (value: string) => {
    const q = currentQuery(); closeChoices(true); field.wrap.hidden = true; field.input.value = value; field.input.removeAttribute('aria-invalid');
    sendQuery({ ...q, filters: { ...q.filters, [key]: value } });
  };
  const active = currentQuery().filters[key];
  item(author ? 'All authors' : 'All paths', () => pick(''), !active);
  item(author ? 'Custom name or email…' : 'Enter a literal path…', () => { closeChoices(); field.wrap.hidden = false; field.input.focus(); });
  if (m.picker === 'path' && m.directory) {
    item('Up one directory', () => openChoices({ picker: 'path', directory: m.directory.split('/').slice(0, -1).join('/') }));
    item(`Use directory: ${m.directory}`, () => pick(m.directory), active === m.directory);
  }
  if (result?.picker === 'author') for (const identity of result.items) item(identity, () => pick(identity), active === identity);
  if (result?.picker === 'path') for (const entry of result.items) {
    const full = childPath(result.directory, entry.name);
    item(`${entry.directory ? 'Directory' : 'File'}: ${entry.name}`, () => pick(full), full === active);
    if (entry.directory) item(`Browse ${entry.name}/`, () => openChoices({ picker: 'path', directory: full }));
  }
}
choices.addEventListener('keydown', e => {
  const buttons = [...choices.querySelectorAll('button')], i = buttons.indexOf(document.activeElement as HTMLButtonElement);
  if (e.key === 'Escape' || e.key === 'Tab') { if (e.key === 'Escape') e.preventDefault(); closeChoices(true); return; }
  const n = e.key === 'Home' ? 0 : e.key === 'End' ? buttons.length - 1 : e.key === 'ArrowDown' ? (i + 1) % buttons.length : e.key === 'ArrowUp' ? (i - 1 + buttons.length) % buttons.length : -1;
  if (n >= 0) { e.preventDefault(); buttons[n].focus(); }
});
const outsideChoices = (e: Event) => { if (opened && e.target instanceof Node && !drop.contains(e.target) && !authorPick.contains(e.target) && !pathPick.contains(e.target)) closeChoices(); };
document.addEventListener('pointerdown', outsideChoices); document.addEventListener('focusin', outsideChoices);
document.addEventListener('visibilitychange', () => { if (document.hidden) closeChoices(); });
dateSelect.addEventListener('change', () => {
  if (!state?.repo) return;
  const value = dateSelect.value; fromField.wrap.hidden = throughField.wrap.hidden = value !== 'custom';
  if (value === 'custom') { inputs.since.focus(); return; }
  if (isDatePreset(value)) sendQuery({ ...currentQuery(), datePreset: value });
});
for (const input of [inputs.since, inputs.until]) input.addEventListener('change', () => {
  if (!state?.repo || fromField.wrap.hidden || !validDates()) return;
  const q = currentQuery(); sendQuery({ ...q, datePreset: undefined, filters: { ...q.filters, since: inputs.since.value, until: inputs.until.value } });
});
tools.addEventListener('submit', e => {
  e.preventDefault(); if (!state?.repo) return;
  const { search, author, since, until, path } = inputs, base = currentQuery();
  for (const input of [search, author]) if (!queryText(input.value)) return invalid(input, `Enter a single line of up to ${MAX_QUERY_TEXT} characters.`);
  if (!fromField.wrap.hidden && !validDates()) return;
  if (!queryPath(path.value)) return invalid(path, 'Use a literal repository-relative path with forward slashes. Do not use absolute paths, backslashes, empty segments, or components named ".", ".." or ".git".');
  sendQuery({ ref: base.ref, search: search.value, datePreset: fromField.wrap.hidden ? base.datePreset : undefined,
    filters: { author: author.value, since: fromField.wrap.hidden ? base.filters.since : since.value, until: throughField.wrap.hidden ? base.filters.until : until.value, path: path.value } });
});
scope.addEventListener('change', () => applyRef(scope.value));
rail.addEventListener('keydown', e => {
  if (e.key === 'Escape' && state?.ref) { e.preventDefault(); rail.querySelector<HTMLButtonElement>('button')?.focus(); applyRef(''); }
});
const applied = el('div'); applied.className = 'log-applied'; applied.setAttribute('role', 'group'); applied.setAttribute('aria-label', 'Active history filters');
const status = el('div'); status.className = 'log-status'; status.setAttribute('role', 'status');
const alert = el('div'); alert.id = 'log-error'; alert.className = 'log-alert'; alert.setAttribute('role', 'alert');
const recovery = el('div'); recovery.className = 'log-recovery';
const layout = el('div'); layout.className = 'log-layout';
const listing = el('section'); listing.className = 'log-list'; listing.setAttribute('aria-label', 'Commit history');
const scroll = el('div'); scroll.className = 'log-scroll';
const table = el('table'); table.setAttribute('aria-label', 'Commit history in topological order');
const top = el('thead'), columns = el('tr');
for (const name of ['Graph', 'Commit', 'Author', 'Committed (local)', 'Actions']) { const th = el('th', name); th.scope = 'col'; columns.append(th); }
top.append(columns); const body = el('tbody'); table.append(top, body); scroll.append(table);
const footer = el('div'); footer.className = 'log-footer';
const totals = el('span'); totals.setAttribute('role', 'status'); const more = makeButton('Load more', () => { if (state?.more) port.send({ type: 'more', rev: state.rev }); }); footer.append(totals, more); listing.append(scroll, footer);
const aside = el('section'); aside.className = 'log-details'; aside.setAttribute('aria-label', 'Commit details or rebase editor');
layout.append(rail, listing, aside);

function renderScopes(s: PanelState, previous?: PanelState): void {
  const repoChanged = s.repo !== previous?.repo;
  // Keep native disclosure, scroll and keyboard focus stable on ordinary log updates.
  const rebuild = !previous || repoChanged || s.ref !== previous.ref || s.head !== previous.head || s.branch !== previous.branch ||
    s.refs.length !== previous.refs.length || s.refs.some((r, i) => r.name !== previous.refs[i].name);
  if (rebuild) {
    const open = new Map([...rail.querySelectorAll('details')].map(d => [d.dataset.group, d.open]));
    const focus = document.hasFocus() && document.activeElement instanceof HTMLElement && rail.contains(document.activeElement) ? document.activeElement.dataset : undefined;
    const scrollTop = rail.scrollTop;
    rail.replaceChildren(heading('Scopes')); scope.replaceChildren();
    const restore = new Map<string, HTMLElement>();
    for (const group of scopeGroups(s)) {
      let parent: HTMLElement = rail, options: HTMLSelectElement | HTMLOptGroupElement = scope;
      if (group.label) {
        const d = el('details'), summary = el('summary', `${group.label} (${group.choices.length})`);
        d.dataset.group = summary.dataset.group = group.label;
        d.open = (!repoChanged ? open.get(group.label) : undefined) ?? (group.label === 'Local branches' || group.choices.some(c => c.value === s.ref));
        d.append(summary); rail.append(d); parent = d; restore.set(group.label, summary);
        options = el('optgroup'); options.label = group.label; scope.append(options);
      }
      for (const c of group.choices) {
        const b = makeButton(c.label, () => applyRef(c.value)); b.dataset.scope = c.value; b.title = c.value || 'Clear ref scope';
        b.disabled = !s.repo || !!c.unavailable; parent.append(b); restore.set(c.value, b);
        const o = option(c.label, c.value); o.disabled = !!c.unavailable; options.append(o);
      }
    }
    if (focus && !repoChanged) (restore.get(focus.scope ?? focus.group ?? '') ?? restore.get(''))?.focus({ preventScroll: true });
    rail.scrollTop = repoChanged ? 0 : scrollTop;
  }
  scope.value = s.ref;
  if (rebuild || s.ref !== previous?.ref) for (const b of rail.querySelectorAll('button')) {
    const active = b.dataset.scope === s.ref; b.setAttribute('aria-pressed', String(active));
    if (active && s.ref !== previous?.ref) { const group = b.closest('details'); if (group) group.open = true; }
  }
}
function renderApplied(s: PanelState, previous?: PanelState): void {
  if (previous && s.repo === previous.repo && s.ref === previous.ref && s.search === previous.search &&
    (Object.keys(s.filters) as (keyof typeof s.filters)[]).every(key => s.filters[key] === previous.filters[key])) return;
  const focused = document.hasFocus() && document.activeElement instanceof HTMLButtonElement && applied.contains(document.activeElement) ? document.activeElement.dataset.key : undefined;
  const scopes = activeScopes(s); applied.hidden = !s.repo;
  applied.replaceChildren(el('span', scopes.length ? 'Active filters:' : 'All refs · No active filters'));
  let restore: HTMLButtonElement | undefined;
  for (const { key, label, value } of scopes) {
    const text = `${label}: ${key === 'ref' ? displayRef(value) : value}`;
    const b = makeButton(`${text} ×`, () => removeScope(key)); b.title = `Remove ${text}`; b.setAttribute('aria-label', b.title); b.dataset.key = key;
    applied.append(b); if (key === focused) restore = b;
  }
  if (focused) (restore ?? clear).focus({ preventScroll: true });
}
const menu = el('div'); menu.hidden = true; menu.className = 'log-menu'; menu.setAttribute('role', 'menu');
root.replaceChildren(filterBar, applied, status, alert, recovery, layout, menu);
function closeMenu(focus = false): void {
  menu.hidden = true; menu.replaceChildren(); invoker?.setAttribute('aria-expanded', 'false'); if (focus && invoker?.isConnected) invoker.focus(); invoker = undefined;
}
function announce(text: string, error = false): void { status.textContent = error ? '' : text; alert.textContent = error ? text : ''; }
function choose(id: string, index = 0): void {
  if (!state) return;
  const changed = selected !== id || parent !== index;
  selected = id; parent = index;
  if (changed || !detail) {
    detail = undefined;
    for (const tr of body.rows) {
      const current = tr.dataset.oid === id; tr.classList.toggle('log-current', current);
      tr.querySelector('.log-subject')?.setAttribute('aria-current', String(current));
    }
    if (!plan) aside.replaceChildren(heading('Commit details'), el('p', 'Loading…'));
    port.send({ type: 'select', rev: state.rev, oid: id, parent });
  }
}
function openMenu(row: Row, trigger: HTMLButtonElement): void {
  if (!state) return;
  choose(row.oid); closeMenu(); invoker = trigger; trigger.setAttribute('aria-expanded', 'true');
  menu.setAttribute('aria-label', `Actions for commit ${abbrev(row.oid)}`); menu.append(el('p', `Commit ${abbrev(row.oid)}`));
  const copy = makeButton('Copy Revision Number', () => { closeMenu(true); if (state) port.send({ type: 'copyRevision', rev: state.rev, oid: row.oid }); });
  copy.setAttribute('role', 'menuitem'); copy.tabIndex = -1; menu.append(copy);
  for (const action of actions) {
    const b = makeButton(labels[action], () => { closeMenu(true); if (state) port.send({ type: 'act', rev: state.rev, oid: row.oid, action }); });
    b.setAttribute('role', 'menuitem'); b.tabIndex = -1; menu.append(b);
  }
  menu.hidden = false; menu.querySelector('button')?.focus();
}
menu.addEventListener('keydown', e => {
  const items = [...menu.querySelectorAll('button')], i = items.indexOf(document.activeElement as HTMLButtonElement);
  const n = e.key === 'ArrowDown' ? (i + 1) % items.length : e.key === 'ArrowUp' ? (i + items.length - 1) % items.length : e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : -1;
  if (n >= 0) { e.preventDefault(); items[n].focus(); } else if (e.key === 'Escape' || e.key === 'Tab') { if (e.key === 'Escape') e.preventDefault(); closeMenu(true); }
});
document.addEventListener('pointerdown', e => { if (e.target instanceof Node && !menu.contains(e.target) && !invoker?.contains(e.target)) closeMenu(); });
const ns = 'http://www.w3.org/2000/svg';
function draw(row: Row, width: number): SVGSVGElement {
  const svg = document.createElementNS(ns, 'svg'); svg.setAttribute('width', String(width * 14 + 2)); svg.setAttribute('height', '28'); svg.setAttribute('aria-hidden', 'true');
  const x = (lane: number) => 8 + 14 * lane;
  for (const l of row.lines) {
    const a = x(l.from), b = x(l.to), y = l.kind === 'out' ? 14 : 0, z = l.kind === 'in' ? 14 : 28;
    const p = document.createElementNS(ns, 'path'); p.setAttribute('d', `M${a} ${y} C${a} ${(y + z) / 2} ${b} ${(y + z) / 2} ${b} ${z}`); p.setAttribute('class', `log-line log-c${l.color}`); svg.append(p);
  }
  const dot = document.createElementNS(ns, 'circle'); dot.setAttribute('cx', String(x(row.lane))); dot.setAttribute('cy', '14'); dot.setAttribute('r', row.parents.length > 1 ? '4.8' : '3.8'); dot.setAttribute('class', `log-dot log-c${row.color}`); svg.append(dot); return svg;
}
function rows(s: State): void {
  const focused = document.hasFocus() && document.activeElement instanceof HTMLButtonElement && body.contains(document.activeElement) ? document.activeElement : null;
  const focusId = focused?.closest('tr')?.dataset.oid, focusActions = focused?.classList.contains('log-actions');
  const scrollTop = scroll.scrollTop; const width = Math.max(1, ...s.rows.map(r => r.width));
  const decorations = new Map<string, string[]>();
  for (const ref of s.refs) { const list = decorations.get(ref.oid) ?? []; list.push(displayRef(ref.name)); decorations.set(ref.oid, list); }
  const fragment = document.createDocumentFragment();
  let restore: HTMLButtonElement | undefined;
  for (const row of s.rows) {
    const tr = el('tr'); tr.dataset.oid = row.oid; tr.classList.toggle('log-current', row.oid === selected);
    const lane = el('td'); lane.className = 'log-graph'; lane.append(draw(row, width));
    const summary = el('td'); summary.className = 'log-summary';
    const select = makeButton(row.subject || '(no subject)', () => choose(row.oid)); select.className = 'log-subject';
    select.setAttribute('aria-current', String(row.oid === selected));
    select.setAttribute('aria-label', `${row.subject || '(no subject)'}, ${abbrev(row.oid)}, ${row.parents.length} parents`); select.title = `${row.oid}\n${row.subject}`;
    summary.append(select); const names = [...(row.oid === s.head ? ['HEAD'] : []), ...(decorations.get(row.oid) ?? [])];
    if (names.length) { const refs = el('span', names.join(' · ')); refs.className = 'log-refs'; refs.title = names.join('\n'); summary.append(refs); }
    const author = el('td', row.author), date = el('td', row.date.slice(0, 10)); date.title = row.date; author.title = row.author;
    const cell = el('td'), trigger = makeButton('⋯', () => openMenu(row, trigger)); trigger.className = 'log-actions'; trigger.setAttribute('aria-label', `Actions for ${abbrev(row.oid)}`); trigger.setAttribute('aria-haspopup', 'menu'); trigger.setAttribute('aria-expanded', 'false'); cell.append(trigger);
    tr.append(lane, summary, author, date, cell); fragment.append(tr);
    tr.addEventListener('contextmenu', e => { e.preventDefault(); openMenu(row, trigger); });
    tr.addEventListener('keydown', e => {
      if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) { e.preventDefault(); openMenu(row, trigger); }
      else if (e.target === select && ['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) {
        e.preventDefault(); const next = e.key === 'Home' ? body.firstElementChild : e.key === 'End' ? body.lastElementChild : e.key === 'ArrowUp' ? tr.previousElementSibling : tr.nextElementSibling;
        next?.querySelector<HTMLButtonElement>('.log-subject')?.focus();
      }
    });
    if (focusId === row.oid) restore = focusActions ? trigger : select;
  }
  body.replaceChildren(fragment); restore?.focus({ preventScroll: true }); scroll.scrollTop = scrollTop;
}
function showDetail(d: Details): void {
  const rev = state?.rev;
  const current = () => rev !== undefined && state?.rev === rev && selected === d.oid && parent === d.parent;
  aside.replaceChildren(commitDetail(d, {
    copy: () => { if (rev !== undefined && current()) port.send({ type: 'copyRevision', rev, oid: d.oid }); },
    parent: index => { if (current()) choose(d.oid, index); },
    diff: file => { if (rev !== undefined && current()) port.send({ type: 'diff', rev, oid: d.oid, parent: d.parent, file }); }
  }));
}
function showPlan(focus?: [number, string]): void {
  const p = plan; if (!p) return;
  const title = heading(`Rebase ${p.branch}`); title.tabIndex = -1;
  aside.replaceChildren(title, el('p', 'Oldest first. Fixup keeps the preceding message; Squash joins both messages. Drop removes the change. Reorder with Up and Down. Nothing runs until you confirm.'));
  const list = el('ol'); list.className = 'log-plan';
  const step = (r: typeof p.rows[number]): Step => r.verb === 'reword' ? { oid: r.oid, verb: r.verb, message: r.edited } : { oid: r.oid, verb: r.verb };
  const apply = makeButton('Review and rebase…', () => { if (state) port.send({ type: 'apply', rev: state.rev, token: p.token, steps: p.rows.map(step) }); });
  const hint = el('p'); hint.setAttribute('role', 'status');
  const validate = () => {
    const first = p.rows.find(r => r.verb !== 'drop');
    hint.textContent = !first ? 'Keep at least one commit.' : ['fixup', 'squash'].includes(first.verb) ? 'Fixup and Squash need a preceding kept commit.' : p.rows.some(r => r.verb === 'reword' && !r.edited.trim()) ? 'Enter a nonempty message for each Reword.' : '';
    apply.disabled = !!hint.textContent;
  };
  for (const [i, r] of p.rows.entries()) {
    const li = el('li'), name = `${abbrev(r.oid)} ${r.message.split('\n')[0]}`; li.append(el('span', name));
    const controls = el('div'); const action = el('select'); action.setAttribute('aria-label', `Rebase action for ${name}`); action.className = 'verb';
    for (const v of verbs) action.append(option(v[0].toUpperCase() + v.slice(1), v)); action.value = r.verb;
    action.addEventListener('change', () => { r.verb = action.value as Verb; showPlan([i, r.verb === 'reword' ? 'message' : 'verb']); }); controls.append(action);
    for (const delta of [-1, 1]) {
      const direction = delta < 0 ? 'Up' : 'Down', next = i + delta;
      const b = makeButton(direction, () => { [p.rows[i], p.rows[next]] = [p.rows[next], p.rows[i]]; showPlan([next, 'verb']); }); b.disabled = next < 0 || next >= p.rows.length; b.setAttribute('aria-label', `Move ${name} ${direction.toLowerCase()}`); controls.append(b);
    }
    li.append(controls);
    if (r.verb === 'reword') { const text = el('textarea'); text.className = 'message'; text.value = r.edited; text.maxLength = MAX_MESSAGE; text.rows = 3; text.setAttribute('aria-label', `New commit message for ${name}`); text.addEventListener('input', () => { r.edited = text.value; validate(); }); li.append(text); }
    list.append(li);
  }
  aside.append(list, hint, apply, makeButton('Cancel plan', () => { if (state) port.send({ type: 'cancelPlan', rev: state.rev, token: p.token }); })); validate();
  if (document.hasFocus()) {
    if (focus) list.children[focus[0]]?.querySelector<HTMLElement>(`.${focus[1]}`)?.focus(); else title.focus();
  }
}
function render(s: PanelState): void {
  const previous = state, changed = s.rev !== previous?.rev, switched = s.repo !== previous?.repo;
  const editing = document.hasFocus() && !!plan && aside.contains(document.activeElement);
  // Only replay the latest composed query after the expected state, never across a ref/worktree refresh.
  const again = changed && !switched && sent && s.queryId === queryId ? next : undefined;
  if (changed || switched) { sent = next = undefined; closeChoices(!switched && drop.contains(document.activeElement)); }
  plan = retainedDraft(plan, s); state = s; closeMenu();
  if (switched) { selected = ''; parent = 0; }
  if (changed) { detail = undefined; if (!plan) announce(''); }
  // Inputs are a local draft. A late Apply acknowledgement, paging, focus/save refresh,
  // or a plan reply must not replace text typed since the last Apply. Chips reflect only s.
  if (!previous || switched) {
    setDraft(s); authorField.wrap.hidden = pathField.wrap.hidden = fromField.wrap.hidden = throughField.wrap.hidden = true;
  }
  const desired = again ?? currentQuery();
  if (authorField.wrap.hidden) inputs.author.value = desired.filters.author;
  if (pathField.wrap.hidden) inputs.path.value = desired.filters.path;
  if (fromField.wrap.hidden) {
    setDraft(desired, 'since'); setDraft(desired, 'until');
    const { since, until } = desired.filters, sameDays = since === s.filters.since && until === s.filters.until;
    dateSelect.value = desired.datePreset ?? (sameDays ? s.datePreset : undefined) ?? (since || until ? 'custom' : 'all');
    if (dateSelect.value === 'custom') fromField.wrap.hidden = throughField.wrap.hidden = false;
  } else dateSelect.value = 'custom';
  authorPick.textContent = `Author: ${s.filters.author || 'All authors'} ▾`; authorPick.title = authorPick.textContent;
  pathPick.textContent = `Path: ${s.filters.path || 'All paths'} ▾`; pathPick.title = pathPick.textContent;
  renderScopes(s, previous); renderApplied(s, previous);
  repository.title = s.repo || 'Select repository'; authorPick.disabled = dateSelect.disabled = pathPick.disabled = scope.disabled = submit.disabled = clear.disabled = !s.repo;
  for (const input of Object.values(inputs)) input.disabled = !s.repo;
  recovery.replaceChildren(); if (s.recovery.label) recovery.append(el('span', s.recovery.label));
  if (s.recovery.id) { const id = s.recovery.id; for (const mode of ['continue', 'abort'] as const) recovery.append(makeButton(mode === 'abort' ? 'Abort…' : 'Continue…', () => port.send({ type: 'recover', rev: s.rev, id, mode }))); }
  rows(s); more.hidden = !s.more; totals.textContent = `${s.rows.length} commit${s.rows.length === 1 ? '' : 's'}${s.capped ? ` · ${MAX_COMMITS} limit; narrow your filter` : ''}${filteredHistory(s.search, s.filters) ? ' · graph connects matching direct parents only' : ''}`;
  if (!s.rows.length) { selected = ''; parent = 0; if (!plan) aside.replaceChildren(el('p', s.repo ? 'No matching commits.' : 'Select a Git repository to browse its history.')); }
  else if (changed) { const keep = s.rows.find(r => r.oid === selected); choose(keep?.oid ?? s.rows[0].oid, keep && parent < keep.parents.length ? parent : 0); }
  if (editing && !plan) (body.querySelector<HTMLButtonElement>('.log-current .log-subject') ?? repository).focus();
  if (again) sendQuery(again);
}
function receive(m: PanelReply): void {
  if (m.type === 'state') {
    if (state && (m.rev < state.rev || (m.rev === state.rev && m.repo !== state.repo))) return;
    if (state && m.repo === state.repo && m.rev > state.rev && m.queryId === queryId && sent?.datePreset && !fromField.wrap.hidden) {
      // Custom was opened before the host resolved the preset. Move untouched bounds (including a
      // queued message-only submission) to that range; never replace a newly edited calendar range.
      const prior = state.filters, unchanged = (since: string, until: string) => since === prior.since && until === prior.until;
      if (unchanged(inputs.since.value, inputs.until.value) && inputs.since.validity.valid && inputs.until.validity.valid) { setDraft(m, 'since'); setDraft(m, 'until'); }
      if (next && !next.datePreset && unchanged(next.filters.since, next.filters.until)) next = { ...next, filters: { ...next.filters, since: m.filters.since, until: m.filters.until } };
    }
    render(m); return;
  }
  if (!state || state.rev !== m.rev) return;
  if (m.type === 'choices' || m.type === 'choiceError') {
    if (!opened || m.repo !== state.repo || m.repo !== opened.repo || m.rev !== opened.rev || m.requestId !== opened.requestId) return;
    if (m.type === 'choiceError') drawChoices(opened, undefined, m.text);
    else if (m.picker === opened.picker && (m.picker === 'author' || (opened.picker === 'path' && m.directory === opened.directory))) drawChoices(opened, m);
    return;
  }
  if (m.type === 'detail' && m.detail.oid === selected && m.detail.parent === parent) { detail = m.detail; if (!plan) showDetail(detail); }
  if (m.type === 'notice') {
    // Notices (including failed detail reads) are not query acknowledgements. Only release a
    // rejected request here if its ref is demonstrably unavailable in the displayed snapshot.
    const ref = sent?.ref;
    if (m.error && ref?.startsWith('refs/') && !state.refs.some(r => r.name === ref)) {
      const retry = next; sent = next = undefined; if (retry && retry.ref !== ref) sendQuery(retry);
    }
    announce(m.text, m.error);
  }
  if (m.type === 'plan' && plan?.token !== m.token) { plan = { repo: state.repo, token: m.token, branch: m.branch, rows: m.commits.map(c => ({ ...c, verb: 'pick', edited: c.message })) }; showPlan(); }
}
port.listen(m => { if (panelReply(m)) receive(m); else announce('Unsupported response from Git Log.', true); });
port.send({ type: 'ready' });
