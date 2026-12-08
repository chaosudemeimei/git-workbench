import * as path from 'node:path';
import type { Change } from './repository';
import { parts, validatePath } from './repository';

interface Storage { get<T>(key: string): T | undefined; update(key: string, value: unknown): PromiseLike<void> }
interface State { names: string[]; active: string; assignment: [string, string][] }
export const defaultList = 'Default';
const empty = (): State => ({ names: [defaultList], active: defaultList, assignment: [] });
const validName = (s: unknown): s is string => typeof s === 'string' && !!s.trim() && s === s.trim() && s.length <= 80 && !/[\r\n\0]/.test(s);

/** Lists are a local view over paths, not Git staging areas. Switching never reassigns unseen or unchecked files. */
export class Changelists {
  constructor(private readonly storage: Storage) {}
  private key(root: string): string {
    const dir = path.resolve(root);
    return 'branchwork.changelists.v1:' + (process.platform === 'win32' ? dir.toLowerCase() : dir);
  }
  state(root: string): State {
    const s = this.storage.get<State>(this.key(root));
    if (!s) return empty();
    if (!Array.isArray(s.names) || !s.names.includes(defaultList) || !s.names.every(validName) || !s.names.includes(s.active) || !Array.isArray(s.assignment) || !s.assignment.every(a => Array.isArray(a) && a.length === 2 && typeof a[0] === 'string' && s.names.includes(a[1]))) throw new Error('Invalid saved changelist metadata.');
    return { names: [...s.names], active: s.active, assignment: [...s.assignment] };
  }
  files(root: string, changes: readonly Change[]): Change[] {
    const s = this.state(root), map = new Map(s.assignment);
    return changes.filter(c => (map.get(c.path) ?? (c.from && map.get(c.from)) ?? defaultList) === s.active);
  }
  async create(root: string, input: string): Promise<void> {
    const name = input.trim(), s = this.state(root);
    if (!validName(name) || s.names.includes(name)) throw new Error('Use a unique, non-empty changelist name of up to 80 characters on one line.');
    s.names.push(name); s.active = name; await this.storage.update(this.key(root), s);
  }
  async switchTo(root: string, name: string): Promise<void> {
    const s = this.state(root); if (!s.names.includes(name)) throw new Error('Unknown changelist.');
    s.active = name; await this.storage.update(this.key(root), s);
  }
  async move(root: string, changes: readonly Change[], target: string): Promise<void> {
    const s = this.state(root), map = new Map(s.assignment);
    if (!s.names.includes(target) || !changes.length) throw new Error('Choose files and a destination changelist.');
    for (const file of changes.flatMap(parts)) { validatePath(file); if (target === defaultList) map.delete(file); else map.set(file, target); }
    s.assignment = [...map]; await this.storage.update(this.key(root), s);
  }
}
