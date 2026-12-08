import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import type { ComposerRequest } from '../../src/commit/composerProtocol';

interface Key { key?: string; ctrlKey?: boolean; metaKey?: boolean; isComposing?: boolean }
type MessageListener = (event: { data: unknown }) => void;
/** Minimal document surface for the actual esbuild IIFE. No copy of the composer or its state machine. */
export class Control {
  children: Control[] = []; parent?: Control; attrs = new Map<string, string>();
  value = ''; type = ''; className = ''; id = ''; checked = false; disabled = false; open = false; hidden = false;
  private text = '';
  private listeners = new Map<string, ((event: Key & { preventDefault(): void }) => void)[]>();
  constructor(readonly tag: string, private readonly doc: { active?: Control }) {}
  get textContent(): string { return this.text + this.children.map(c => c.textContent).join(''); }
  set textContent(s: string) { this.replaceChildren(); this.text = s; }
  append(...nodes: Control[]) { for (const n of nodes) { n.parent = this; this.children.push(n); } }
  replaceChildren(...nodes: Control[]) { for (const n of this.children) n.parent = undefined; this.text = ''; this.children = []; this.append(...nodes); }
  setAttribute(name: string, value: string) { this.attrs.set(name, value); }
  focus() { if (!this.disabled) this.doc.active = this; }
  addEventListener(name: string, cb: (event: Key & { preventDefault(): void }) => void) {
    const callbacks = this.listeners.get(name) ?? []; callbacks.push(cb); this.listeners.set(name, callbacks);
  }
  fire(name: string, key: Key = {}) {
    let prevented = false; for (const cb of this.listeners.get(name) ?? []) cb({ ...key, preventDefault() { prevented = true; } }); return prevented;
  }
  all(tag: string): Control[] { return this.children.flatMap(node => [...(node.tag === tag ? [node] : []), ...node.all(tag)]); }
  click() {
    if (this.disabled) return;
    if (this.tag === 'label') { this.all('input')[0]?.click(); return; }
    if (this.type === 'checkbox') this.checked = !this.checked;
    if (this.fire('click')) return;
    if (this.type === 'checkbox') this.fire('change');
    if (this.tag === 'summary' && this.parent) { this.parent.open = !this.parent.open; this.parent.fire('toggle'); }
    if (this.type === 'submit') { let node = this.parent; while (node && node.tag !== 'form') node = node.parent; node?.fire('submit'); }
  }
  fill(text: string) { assert.equal(this.disabled, false); this.value = text; this.fire(this.tag === 'select' ? 'change' : 'input'); }
}
export class ComposerBrowser {
  readonly doc: { active?: Control } = {};
  readonly app = new Control('main', this.doc); readonly sent: ComposerRequest[] = [];
  private listener!: MessageListener;
  constructor(bundle: string, send: (request: ComposerRequest) => void) {
    runInNewContext(bundle, { acquireVsCodeApi: () => ({ postMessage: (m: ComposerRequest) => {
      const request = structuredClone(m); this.sent.push(request); send(request);
    } }), document: { getElementById: () => this.app, createElement: (tag: string) => new Control(tag, this.doc) },
    window: { addEventListener: (_name: string, fn: MessageListener) => { this.listener = fn; } } });
  }
  receive(message: unknown) { this.listener({ data: structuredClone(message) }); }
  at(tag: string, text?: string) {
    const result = this.app.all(tag).find(c => text === undefined || c.textContent === text); assert.ok(result, `${tag}: ${text ?? '(first)'}`); return result;
  }
  box(file: string) {
    const row = this.app.all('div').find(l => l.className === 'bw-file' && l.children.some(c => c.className === 'bw-file-name' && c.textContent === file));
    assert.ok(row, `Visible checkbox row: ${file}`); return row.all('input')[0];
  }
  name(file: string) {
    const name = this.app.all('span').find(c => c.className === 'bw-file-name' && c.textContent === file);
    assert.ok(name, `Visible file name: ${file}`); return name;
  }
  get message() { return this.at('textarea'); }
  get commit() { return this.at('button', 'Commit'); }
  get push() { return this.at('button', 'Commit and Push…'); }
  get hint() { return this.app.all('p').find(p => p.attrs.get('role') === 'status')!.textContent; }
  get notice() { return this.app.all('p').find(p => p.attrs.get('role') === 'alert')!.textContent; }
}
