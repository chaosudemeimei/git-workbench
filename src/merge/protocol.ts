/** Shared with the webview. No Node or VS Code imports in this module. */
export const MAX_TEXT = 2 * 1024 * 1024;
export const MAX_REGIONS = 2001;
export type Region =
  | { kind: 'text'; initial: string; automatic?: string }
  | { kind: 'conflict'; initial: string; yours: string; theirs: string };
export interface MergeModel {
  file: string;
  yours: string;
  theirs: string;
  regions: Region[];
  note: string;
}
export type FromView = { type: 'ready' } | { type: 'resolve'; parts: string[] };
export type ToView = { type: 'model'; model: MergeModel } | { type: 'notice'; message: string };
const record = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === 'string' && v.length <= MAX_TEXT && !v.includes('\0');
export function isFromView(v: unknown): v is FromView {
  if (!record(v)) return false;
  if (v.type === 'ready') return true;
  return v.type === 'resolve' && Array.isArray(v.parts) && v.parts.length > 0 && v.parts.length <= MAX_REGIONS &&
    v.parts.every(text) && v.parts.reduce((n, part: string) => n + part.length, 0) <= MAX_TEXT;
}
export function isToView(v: unknown): v is ToView {
  if (!record(v)) return false;
  if (v.type === 'notice') return text(v.message);
  if (v.type !== 'model' || !record(v.model)) return false;
  const m = v.model;
  return text(m.file) && text(m.yours) && text(m.theirs) && text(m.note) && Array.isArray(m.regions) &&
    m.regions.length > 0 && m.regions.length <= MAX_REGIONS && m.regions.every((r: unknown) => record(r) && text(r.initial) &&
      ((r.kind === 'text' && (r.automatic === undefined || text(r.automatic))) ||
       (r.kind === 'conflict' && text(r.yours) && text(r.theirs))));
}

/** Each editor owns a stable region. A clean merge never replaces a hand edit or hunk decision. */
export class Draft {
  readonly parts: string[];
  private readonly touched = new Set<number>();
  private readonly pending = new Set<number>();
  constructor(readonly regions: Region[]) {
    this.parts = regions.map((r, i) => { if (r.kind === 'conflict') this.pending.add(i); return r.initial; });
  }
  get remaining(): number { return this.pending.size; }
  unresolved(i: number): boolean { return this.pending.has(i); }
  edit(i: number, value: string): void { this.touched.add(i); this.parts[i] = value; }
  accept(i: number, side: 'yours' | 'theirs' | 'edited'): void {
    const r = this.regions[i]; if (r.kind !== 'conflict') return;
    if (side !== 'edited') this.parts[i] = r[side];
    this.touched.add(i); this.pending.delete(i);
  }
  mergeClean(): number[] {
    const changed: number[] = [];
    this.regions.forEach((r, i) => {
      if (r.kind === 'text' && !this.touched.has(i) && r.automatic !== undefined && this.parts[i] !== r.automatic) {
        this.parts[i] = r.automatic; changed.push(i);
      }
    });
    return changed;
  }
}
