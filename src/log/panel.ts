import { EMPTY_FILTERS, isDatePreset, type DatePreset, type LogFilters } from './filters';
import { fromHost, fromView } from './protocol';
import type { State, ToHost, ToView } from './protocol';

// HEAD is a panel scope, not an arbitrary revision expression. The host resolves it
// to the immutable head of the displayed snapshot, including in detached worktrees.
export const HEAD_SCOPE = 'HEAD';
export type PanelRequest = ToHost | { type: 'refresh'; rev: number } | { type: 'cancelPlan'; rev: number; token: string };
export interface PanelState extends State { planToken: string | null; datePreset?: DatePreset; queryId?: number }
export type PanelReply = Exclude<ToView, State> | PanelState;
const record = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === 'object' && !Array.isArray(x);
const token = (x: unknown): x is string => typeof x === 'string' && /^[0-9a-f]{32}$/.test(x);
export function panelRequest(x: unknown): x is PanelRequest {
  if (!record(x)) return false;
  if (x.type === 'refresh' || x.type === 'cancelPlan') return typeof x.rev === 'number' && Number.isSafeInteger(x.rev) && x.rev >= 0 && (x.type === 'refresh' || token(x.token));
  return fromView(x.type === 'query' && x.ref === HEAD_SCOPE ? { ...x, ref: '' } : x);
}
export function panelReply(x: unknown): x is PanelReply {
  if (!record(x) || x.type !== 'state') return fromHost(x);
  if (x.queryId !== undefined && (typeof x.queryId !== 'number' || !Number.isSafeInteger(x.queryId) || x.queryId < 0)) return false;
  return (x.datePreset === undefined || isDatePreset(x.datePreset)) && (x.planToken === null || token(x.planToken)) && fromHost(x.ref === HEAD_SCOPE ? { ...x, ref: '' } : x);
}

export type AppliedQuery = Pick<State, 'ref' | 'search' | 'filters'>;
export type ScopeKey = 'ref' | 'search' | keyof LogFilters;
const scopeLabels: Record<ScopeKey, string> = { ref: 'Ref', search: 'Message', author: 'Author', since: 'From', until: 'Through', path: 'Path' };
export function activeScopes(q: AppliedQuery): { key: ScopeKey; label: string; value: string }[] {
  return (Object.keys(scopeLabels) as ScopeKey[]).map(key => ({ key, label: scopeLabels[key], value: key === 'ref' || key === 'search' ? q[key] : q.filters[key] })).filter(s => s.value !== '');
}
/** Remove one applied constraint, or return to All refs with no constraints. Never mutate a snapshot. */
export function clearedQuery(q: AppliedQuery, key?: ScopeKey): AppliedQuery {
  if (!key) return { ref: '', search: '', filters: EMPTY_FILTERS };
  return { ref: key === 'ref' ? '' : q.ref, search: key === 'search' ? '' : q.search,
    filters: key === 'ref' || key === 'search' ? q.filters : { ...q.filters, [key]: '' } };
}

export interface ScopeChoice { value: string; label: string; unavailable?: boolean }
export interface ScopeGroup { label: string; choices: ScopeChoice[] }
/** Both controls use the same raw ref identity; labels are display text only. */
export function scopeGroups(s: Pick<State, 'branch' | 'head' | 'refs' | 'ref'>): ScopeGroup[] {
  const tip = s.branch.replace(/^refs\/heads\//, '') || s.head.slice(0, 10);
  const groups: ScopeGroup[] = [{ label: '', choices: [{ value: '', label: 'All refs' }, { value: HEAD_SCOPE, label: tip ? `HEAD · ${tip}` : 'HEAD (unborn)' }] }];
  for (const [prefix, label] of [['refs/heads/', 'Local branches'], ['refs/remotes/', 'Remote branches'], ['refs/tags/', 'Tags']]) {
    const choices: ScopeChoice[] = s.refs.filter(r => r.name.startsWith(prefix)).map(r => ({ value: r.name, label: r.name.slice(prefix.length) }));
    if (s.ref.startsWith(prefix) && !choices.some(c => c.value === s.ref)) choices.push({ value: s.ref, label: `${s.ref.slice(prefix.length)} (unavailable)`, unavailable: true });
    groups.push({ label, choices });
  }
  return groups;
}

/** Revisions describe the graph; only the owning repository and plan token own a draft. */
export function retainedDraft<T extends { repo: string; token: string }>(draft: T | undefined, state: PanelState): T | undefined {
  return draft && draft.repo === state.repo && draft.token === state.planToken ? draft : undefined;
}
