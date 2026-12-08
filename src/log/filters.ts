// Shared by the extension host and the sandboxed Log form. Empty strings mean no constraint.
export interface LogFilters { author: string; since: string; until: string; path: string }
export const EMPTY_FILTERS: Readonly<LogFilters> = Object.freeze({ author: '', since: '', until: '', path: '' });
export const MAX_QUERY_TEXT = 256, MAX_QUERY_PATH = 4096;
const singleLine = (s: unknown, max: number): s is string => typeof s === 'string' && s.length <= max && !/[\p{Cc}\p{Cs}]/u.test(s);
export const queryText = (s: unknown): s is string => singleLine(s, MAX_QUERY_TEXT);

/** Do not trim or canonicalize: spaces, Unicode, leading dashes and pathspec metacharacters are data. */
export function queryPath(s: unknown): s is string {
  return singleLine(s, MAX_QUERY_PATH) && (s === '' || (!s.includes('\\') && !/^[A-Za-z]:/.test(s) &&
    s.split('/').every(p => p !== '' && p !== '.' && p !== '..' && p.toLowerCase() !== '.git')));
}
export function calendarDay(s: unknown): s is string {
  if (s === '') return true;
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s) || s.startsWith('0000')) return false;
  // Validate Gregorian dates independently of either endpoint's time zone (no Feb 30 rollover).
  const date = new Date(`${s}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === s;
}
export function validFilters(x: unknown): x is LogFilters {
  if (!x || typeof x !== 'object' || Array.isArray(x)) return false;
  const f = x as Record<string, unknown>;
  const keys = Object.keys(f);
  return keys.length === 4 && keys.every(k => Object.hasOwn(EMPTY_FILTERS, k)) && queryText(f.author) && queryPath(f.path) &&
    calendarDay(f.since) && calendarDay(f.until) && (!f.since || !f.until || f.since <= f.until);
}
export const datePresets = ['all', 'today', 'yesterday', 'last7', 'last30'] as const;
export type DatePreset = typeof datePresets[number];
export const isDatePreset = (s: unknown): s is DatePreset => datePresets.some(p => p === s);
/** Resolve on the extension host, whose local calendar also labels and filters the commits. */
export function presetRange(preset: DatePreset, now = new Date()): Pick<LogFilters, 'since' | 'until'> {
  if (preset === 'all') return { since: '', until: '' };
  const day = (offset: number) => {
    // Do arithmetic on civil dates, not on instants that might cross DST or a month/year boundary.
    const d = new Date(0); d.setUTCFullYear(now.getFullYear(), now.getMonth(), now.getDate() + offset);
    return d.toISOString().slice(0, 10);
  };
  return { since: day(preset === 'last30' ? -29 : preset === 'last7' ? -6 : preset === 'yesterday' ? -1 : 0), until: day(preset === 'yesterday' ? -1 : 0) };
}
export function filteredHistory(search: string, f: LogFilters): boolean {
  return !!(search || f.author || f.since || f.until || f.path);
}
/** Unix seconds at local midnight. Advance the calendar, not the clock (DST days aren't always 24 hours). */
export function localDayStart(day: string, next = false): number {
  if (!day || !calendarDay(day)) throw new Error('Expected a calendar date in YYYY-MM-DD format.');
  const [year, month, date] = day.split('-').map(Number);
  const local = new Date(2000, 0, 15, 12); // setFullYear also handles years 0001–0099 without a 1900 offset.
  local.setFullYear(year, month - 1, date + Number(next)); local.setHours(0, 0, 0, 0);
  return local.getTime() / 1000;
}
