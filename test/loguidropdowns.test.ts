import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import * as path from 'node:path';
import { runInNewContext } from 'node:vm';
import { EMPTY_FILTERS, presetRange } from '../src/log/filters';
import { panelRequest, type PanelRequest, type PanelState } from '../src/log/panel';

// The same IIFE VS Code loads. Only DOM primitives and the message port are mocked;
// rendering, focus management, candidate validation and filter event handlers are production code.
async function logView() {
  type Ev = { target: Element; key: string; preventDefault(): void };
  type Fn = (e: Ev) => void;
  const docListeners = new Map<string, Fn[]>(); let active: Element | null = null;
  const setActive = (element: Element) => { active = element; };
  class Element {
    children: Element[] = []; parent: Element | null = null; textContent = ''; value = ''; id = ''; title = ''; type = ''; className = '';
    hidden = false; disabled = false; open = false; scrollTop = 0; validity = { valid: true };
    dataset: Record<string, string> = {}; attrs: Record<string, string> = {}; listeners = new Map<string, Fn[]>();
    classes = new Set<string>(); classList = { add: (c: string) => this.classes.add(c), contains: (c: string) => this.classes.has(c),
      toggle: (c: string, force = !this.classes.has(c)) => { if (force) this.classes.add(c); else this.classes.delete(c); return force; } };
    constructor(readonly tag: string) {}
    set innerHTML(_markup: string) { throw new Error('Repository text must never be rendered as markup.'); }
    append(...nodes: Element[]) { for (const n of nodes) { if (n.tag === '#fragment') this.append(...n.children); else { this.children.push(n); n.parent = this; } } }
    replaceChildren(...nodes: Element[]) { for (const n of this.children) n.parent = null; this.children = []; this.append(...nodes); }
    contains(n: Element | null): boolean { return !!n && (n === this || this.contains(n.parent)); }
    closest(tag: string): Element | null { return this.tag === tag ? this : this.parent?.closest(tag) ?? null; }
    all(): Element[] { return this.children.flatMap(n => [n, ...n.all()]); }
    querySelectorAll(tag: string) { return this.all().filter(n => n.tag === tag); }
    querySelector(tag: string) { return this.querySelectorAll(tag)[0]; }
    setAttribute(key: string, value: string) { this.attrs[key] = value; }
    removeAttribute(key: string) { delete this.attrs[key]; }
    addEventListener(type: string, fn: Fn) { this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]); }
    emit(type: string, key = '') {
      let prevented = false; const e = { key, target: this, preventDefault: () => { prevented = true; } };
      for (const f of this.listeners.get(type) ?? []) f(e);
      for (let n = this.parent; n; n = n.parent) for (const f of n.listeners.get(type) ?? []) f(e);
      for (const f of docListeners.get(type) ?? []) f(e); return !prevented;
    }
    focus() { setActive(this); this.emit('focusin'); }
    get rows() { return this.children.filter(n => n.tag === 'tr'); }
    click() { if (!this.disabled) this.emit('click'); }
    key(key: string) { if (this.emit('keydown', key) && ['Enter', ' '].includes(key) && this.tag === 'button') this.click(); }
    change(value: string) { this.value = value; this.emit('change'); }
  }
  class Button extends Element {}
  const root = new Element('main'), create = (tag: string) => tag === 'button' ? new Button(tag) : new Element(tag);
  const document = { getElementById: () => root, hasFocus: () => true, get activeElement() { return active; },
    createElement: create, createElementNS: (_namespace: string, tag: string) => create(tag), createDocumentFragment: () => create('#fragment'),
    addEventListener: (type: string, fn: Fn) => docListeners.set(type, [...(docListeners.get(type) ?? []), fn]) };
  let receive!: (e: { data: unknown }) => void;
  const requests: PanelRequest[] = [];
  const code = await readFile(path.join(__dirname, '../web/log.js'), 'utf8');
  runInNewContext(code, { document, window: { addEventListener: (_name: string, fn: typeof receive) => { receive = fn; } },
    HTMLElement: Element, HTMLButtonElement: Button, Node: Element, acquireVsCodeApi: () => ({ postMessage: (m: unknown) => {
      assert.ok(panelRequest(m), 'shipped renderer must send a valid request'); requests.push(structuredClone(m));
    } }) });
  const get = (p: (v: Element) => boolean) => { const found = root.all().find(p); assert.ok(found, 'expected a rendered control'); return found; };
  const button = (name: string) => get(n => n.tag === 'button' && n.textContent === name);
  const trigger = (key: string) => get(n => n.attrs['aria-haspopup'] === 'menu' && n.textContent.startsWith(`${key}:`));
  const post = (data: unknown) => receive({ data });
  const queries = () => requests.filter((r): r is Extract<PanelRequest, { type: 'query' }> => r.type === 'query');
  const query = () => { const q = queries().at(-1); assert.ok(q); return q; };
  const listing = () => { const m = requests.at(-1); assert.ok(m?.type === 'choices'); return m; };
  const state: PanelState = { type: 'state', rev: 1, repo: '/fixture', head: 'a'.repeat(40), branch: 'refs/heads/main', refs: [], ref: 'HEAD', search: 'applied message',
    filters: { ...EMPTY_FILTERS, path: 'base [1]' }, datePreset: 'all', rows: [], more: false, capped: false, recovery: { label: '' }, planToken: null };
  const ack = () => {
    const q = query(); assert.equal(q.rev, state.rev); assert.equal(q.repo, state.repo); assert.ok(q.filters);
    const range = q.datePreset ? presetRange(q.datePreset, new Date(2024, 2, 10, 12)) : undefined;
    Object.assign(state, { rev: state.rev + 1, ref: q.ref, search: q.search, filters: { ...q.filters, ...range }, datePreset: q.datePreset, queryId: q.queryId }); post({ ...state });
  };
  post({ ...state });
  return { state, post, button, trigger, get, root, queries, query, listing, requests, ack, focused: (): Element | null => active };
}

test('shipped commit detail distinguishes subject/body/MR/identity/local time/parent and the changed file, preserving parent-specific diff and copy', async () => {
  const v = await logView(), oid = v.state.head, parents = ['b'.repeat(40), 'c'.repeat(40)];
  const date = '2026-12-08T16:34:10+08:00', title = "Merge branch 'topic' into 'main'";
  const file = 'client/src/demo/Parser.java', text = ' 保留中文、空格和 <img> 原文';
  v.post({ ...v.state, rev: 2, rows: [{oid,parents,author:'示例作者',date,subject:title,lane:0,width:1,color:3,lines:[]}] });
  const detail = {oid, parents, parent:0, author:'示例作者 <author@example.test>', date,
    message:`${title}\r\n\r\nfix(parser):${text}\r\n\r\nSee merge request group/demo!42\r\n`, files:[{path:file,previous:file,status:'M'}], truncated:false};
  v.post({type:'detail',rev:2,detail});
  const find = (klass: string) => v.get(n => n.className === klass);
  assert.equal(find('bw-detail-subject').tag,'h2'); assert.equal(find('bw-detail-subject').textContent,title);
  assert.equal(find('bw-detail-prefix').textContent,'fix(parser):'); assert.equal(find('bw-detail-body').children[1].textContent,text);
  assert.equal(find('bw-detail-reference').textContent,'group/demo!42'); assert.ok(!v.root.all().some(n=>n.tag==='img'));
  assert.equal(find('bw-detail-author').tag,'strong'); assert.equal(find('bw-detail-email').textContent,'<author@example.test>');
  assert.equal(find('bw-detail-time').tag,'time'); assert.equal(find('bw-detail-time').textContent,'2026-12-08 16:34:10'); assert.equal(find('bw-detail-zone').textContent,'UTC+08:00');
  assert.equal(find('bw-detail-badge').textContent,'M'); assert.equal(find('bw-detail-name').textContent,'Parser.java'); assert.equal(find('bw-detail-directory').textContent,'client/src/demo/');
  assert.equal(find('bw-detail-file').dataset.status,'modified'); find('bw-detail-file').click(); assert.deepEqual(v.requests.at(-1),{type:'diff',rev:2,oid,parent:0,file:0});
  find('bw-detail-revision').click(); assert.deepEqual(v.requests.at(-1),{type:'copyRevision',rev:2,oid});
  v.get(n=>n.attrs['aria-label']==='Comparison parent').change('1'); assert.deepEqual(v.requests.at(-1),{type:'select',rev:2,oid,parent:1});
  v.post({type:'detail',rev:2,detail:{...detail,parent:1,files:[]}}); assert.equal(v.get(n=>n.textContent==='No files changed relative to this parent.').tag,'p');
});

test('shipped Author and Path dropdowns load on opening, reject stale replies and immediately apply literal selections', async () => {
  const v = await logView(), { state } = v;
  v.post({ ...state }); v.post({ ...state, rev: ++state.rev }); assert.deepEqual(v.requests, [{ type: 'ready' }]);
  const draft = v.get(n => n.tag === 'input' && n.type === 'search'); draft.value = 'not submitted'; draft.emit('input');
  const author = v.trigger('Author'); author.key('ArrowDown'); const a = v.listing(); assert.equal(a.picker, 'author'); assert.equal(author.attrs['aria-expanded'], 'true');
  assert.equal(v.focused()?.textContent, 'All authors');
  const name = 'Developer [Ops].* <dev+qa@example.test>', reply = { ...a, items: [name], limited: false };
  for (const bad of [{ repo: '/other' }, { rev: state.rev - 1 }, { requestId: a.requestId + 1 }]) v.post({ ...reply, ...bad });
  assert.ok(!v.root.all().some(n => n.textContent === name)); v.post(reply);
  assert.equal(v.button(name).attrs.role, 'menuitemradio'); v.focused()!.key('End'); assert.equal(v.focused(), v.button(name));
  v.focused()!.key('Enter'); assert.equal(v.queries().length, 1); assert.equal(v.focused(), author); assert.equal(author.attrs['aria-expanded'], 'false');
  assert.deepEqual(v.query().filters, { ...state.filters, author: name }); assert.equal(v.query().ref, 'HEAD'); assert.equal(v.query().search, 'applied message');
  v.ack(); assert.equal(draft.value, 'not submitted');
  const pick = v.trigger('Path'); pick.click(); const root = v.listing(), dir = '--[dir]', leaf = '<button> literal [*]';
  const rootReply = { ...root, items: [{ name: dir, directory: true }], limited: true };
  v.post(rootReply); assert.ok(!v.get(n => n.id === 'log-choice-hint').textContent.includes('Loading'));
  const staleButton = v.button(`Directory: ${dir}`); v.button(`Browse ${dir}/`).click(); const sub = v.listing();
  assert.ok(sub.picker === 'path' && sub.directory === dir); v.post(rootReply); assert.ok(!v.root.all().some(n => n.textContent === `Directory: ${dir}`));
  v.post({ ...sub, directory: '', items: [{ name: leaf, directory: false }], limited: false }); assert.ok(!v.root.all().some(n => n.textContent === `File: ${leaf}`));
  v.post({ ...sub, items: [{ name: leaf, directory: false }], limited: false }); staleButton.click(); assert.equal(v.queries().length, 1);
  v.button(`File: ${leaf}`).click(); assert.deepEqual(v.query().filters, { ...state.filters, path: `${dir}/${leaf}` }); v.ack();
  pick.click(); v.post({ ...v.listing(), items: rootReply.items, limited: false }); v.button(`Directory: ${dir}`).click(); assert.equal(v.query().filters?.path, dir); v.ack();
  pick.click(); v.focused()!.key('Escape'); assert.equal(v.focused(), pick); assert.equal(pick.attrs['aria-expanded'], 'false');
  pick.click(); const old = v.listing(); v.post({ ...state, repo: '/different', rev: ++state.rev, search: '', filters: { ...EMPTY_FILTERS } });
  v.post({ ...old, items: rootReply.items, limited: false }); assert.equal(pick.attrs['aria-expanded'], 'false'); assert.equal(draft.value, '');
  assert.ok(!v.root.all().some(n => n.textContent === `Directory: ${dir}`));
});

test('shipped Date presets, custom calendars, manual fallback and reset use the actual form events', async () => {
  const v = await logView(), date = v.get(n => n.attrs['aria-label'] === 'Date filter');
  assert.deepEqual(date.children.map(o => o.textContent), ['All dates', 'Today', 'Yesterday', 'Last 7 days', 'Last 30 days', 'Custom dates…']);
  for (const preset of ['today', 'yesterday', 'last7', 'last30', 'all'] as const) {
    const before = v.queries().length; date.change(preset); assert.equal(v.queries().length, before + 1);
    assert.equal(v.query().datePreset, preset); assert.equal(v.query().filters?.path, 'base [1]'); v.ack(); assert.equal(date.value, preset);
  }
  assert.ok(!v.requests.some(m => m.type === 'choices'), 'date presets do not read Git candidates');
  date.change('custom'); const [from, through] = v.root.querySelectorAll('input').filter(i => i.type === 'date');
  assert.equal(v.focused(), from); assert.equal(from.parent?.hidden, false); assert.equal(through.parent?.hidden, false);
  from.change('2024-02-29'); assert.deepEqual(v.query().filters, { ...v.state.filters, since: '2024-02-29' });
  const before = v.queries().length; through.change('2024-02-28'); assert.equal(through.attrs['aria-invalid'], 'true'); assert.equal(v.queries().length, before);
  through.change('2024-03-03'); assert.equal(v.queries().length, before, 'second bound waits for the first query revision');
  v.ack(); assert.equal(v.query().rev, v.state.rev); assert.deepEqual(v.query().filters, { ...v.state.filters, until: '2024-03-03' }); v.ack();
  v.trigger('Path').click(); const p = v.listing(); v.post({ type: 'choiceError', repo: p.repo, rev: p.rev, requestId: p.requestId, text: 'Read limit' });
  v.button('Enter a literal path…').click(); const manual = v.focused()!; assert.equal(manual.tag, 'input'); assert.equal(manual.parent?.hidden, false);
  const form = v.get(n => n.tag === 'form'); manual.value = '../invalid'; const n = v.queries().length; form.emit('submit'); assert.equal(v.queries().length, n);
  manual.value = '--gone/[1]'; form.emit('submit'); assert.deepEqual(v.query().filters, { ...v.state.filters, path: manual.value }); v.ack();
  v.trigger('Author').click(); v.button('Custom name or email…').click(); const who = v.focused()!; who.value = 'alias [1]'; form.emit('submit'); v.ack();
  assert.equal(v.state.filters.author, who.value); assert.equal(v.state.filters.path, manual.value);
  v.trigger('Author').click(); v.button('All authors').click(); assert.deepEqual(v.query().filters, { ...v.state.filters, author: '' }); v.ack();
  v.trigger('Path').click(); v.button('All paths').click(); assert.deepEqual(v.query().filters, { ...v.state.filters, path: '' }); v.ack();
  v.button('Clear all').click(); assert.deepEqual(v.query().filters, EMPTY_FILTERS); assert.equal(v.query().search, ''); assert.equal(v.query().ref, ''); v.ack();
  assert.ok(from.parent?.hidden && through.parent?.hidden && manual.parent?.hidden); assert.equal(date.value, 'all');
});
