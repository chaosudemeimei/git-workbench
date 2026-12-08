/** Rows and repositories are handles into a host snapshot, never paths or Git arguments from the webview. */
export const messageLimit = 32768;
export type ComposerRequest = { type: 'ready' } | { type: 'dialog' } |
  { type: 'draft'; scope: string; edit: number; draftVersion: number; text: string } |
  { type: 'toggle'; frame: number; file: number; checked: boolean; op: number } |
  { type: 'repo'; revision: number; repo: number; op: number } |
  { type: 'submit'; revision: number; text: string; push: boolean; op: number } |
  { type: 'diff'; frame: number; file: number };
/** Display language of the webview's own labels. Repository text is never translated. */
export type ComposerLocale = 'en' | 'zh-cn';
export interface ComposerFile { id: number; name: string; status: string; color: string; untracked: boolean }
interface Draft { scope: string; draft: string; draftVersion: number; editAck: number }
export interface ComposerState extends Draft {
  type: 'state'; revision: number; frame: number; surface: 'sidebar' | 'dialog'; version: string;
  repos: readonly string[]; activeRepo: number | null; root: string; list: string; branch: string; slot?: number;
  /** Sent on first display and inventory changes, not on each check or keystroke. */
  files?: readonly ComposerFile[]; checked: readonly number[]; busy: boolean; notice: string; ack: number; locale?: ComposerLocale;
}
export type ComposerReply = ComposerState | ({ type: 'draft' } & Draft) | { type: 'focus' };
const obj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const num = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;
const seq = (x: unknown): x is number => num(x) && x > 0;
export const validText = (x: unknown): x is string => typeof x === 'string' && x.length <= messageLimit && !x.includes('\0');
export function isRequest(x: unknown): x is ComposerRequest {
  if (!obj(x)) return false;
  switch (x.type) {
    case 'ready': case 'dialog': return true;
    case 'draft': return typeof x.scope === 'string' && x.scope.length <= 120000 && seq(x.edit) && num(x.draftVersion) && validText(x.text);
    case 'toggle': return seq(x.op) && num(x.frame) && num(x.file) && typeof x.checked === 'boolean';
    case 'repo': return seq(x.op) && num(x.revision) && num(x.repo);
    case 'submit': return seq(x.op) && num(x.revision) && validText(x.text) && !!x.text.trim() && typeof x.push === 'boolean';
    case 'diff': return num(x.frame) && num(x.file);
    default: return false;
  }
}
const colors = new Set(['charts.blue', 'charts.green', 'charts.red', 'charts.purple', 'charts.orange', 'descriptionForeground', 'editorError.foreground', 'foreground']);
function file(x: unknown): x is ComposerFile {
  return obj(x) && num(x.id) && typeof x.name === 'string' && typeof x.status === 'string' &&
    typeof x.color === 'string' && colors.has(x.color) && typeof x.untracked === 'boolean';
}
export function isReply(x: unknown): x is ComposerReply {
  if (!obj(x)) return false;
  if (x.type === 'focus') return true;
  if (typeof x.scope !== 'string' || !validText(x.draft) || !num(x.draftVersion) || !num(x.editAck)) return false;
  return x.type === 'draft' || (x.type === 'state' && num(x.revision) && num(x.frame) && num(x.ack) &&
    (x.surface === 'sidebar' || x.surface === 'dialog') && typeof x.version === 'string' && typeof x.root === 'string' &&
    typeof x.branch === 'string' && typeof x.list === 'string' && (x.slot === undefined || num(x.slot)) &&
    Array.isArray(x.repos) && x.repos.every(r => typeof r === 'string') &&
    (x.activeRepo === null || (num(x.activeRepo) && x.activeRepo < x.repos.length)) &&
    (x.files === undefined || (Array.isArray(x.files) && x.files.every(file))) && Array.isArray(x.checked) && x.checked.every(num) &&
    typeof x.busy === 'boolean' && typeof x.notice === 'string' && (x.locale === undefined || x.locale === 'en' || x.locale === 'zh-cn'));
}
