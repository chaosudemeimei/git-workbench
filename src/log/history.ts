import { isUtf8 } from 'node:buffer';
import { HEAD_SCOPE } from './panel';
import { Repo, assertOid } from '../git';
import { MAX_COMMITS, MAX_FILES, MAX_LANES, MAX_REFS, PAGE } from './protocol';
import { EMPTY_FILTERS, localDayStart, queryText, validFilters, type LogFilters } from './filters';
import type { Commit, Details, FileChange, Line, Ref, Row } from './protocol';

// Startup can request both a page and its first detail. A partial clone must not fetch
// missing objects just because a panel became visible (also block transports on older Git).
export const offline = { GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' };
export interface Snapshot { refs: Ref[]; head: string; branch: string }
export interface Anchor { head: string; branch: string }
export async function anchor(repo: Repo): Promise<Anchor> {
  const [head, branch] = await Promise.all([repo.run(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { accept: [1], env: offline }), repo.run(['symbolic-ref', '--quiet', 'HEAD'], { accept: [1], env: offline })]);
  return { head: head.trim() ? assertOid(head.trim()) : '', branch: branch.replace(/\r?\n$/, '') }; // Unicode whitespace can be part of a ref name.
}
export async function snapshot(repo: Repo): Promise<Snapshot> {
  const [current, output] = await Promise.all([anchor(repo), repo.run(['for-each-ref', `--count=${MAX_REFS + 1}`, '--sort=refname', '--format=%(refname)%00%(objectname)%00%(objecttype)%00%(*objectname)%00%(*objecttype)', 'refs/heads', 'refs/remotes', 'refs/tags'], { env: offline, maxBytes: 2 << 20 })]);
  const lines = output.split('\n').filter(Boolean);
  if (lines.length > MAX_REFS) throw new Error(`Log supports at most ${MAX_REFS} local, remote and tag refs per repository.`);
  const refs: Ref[] = [];
  for (const entry of lines) {
    const [name, object, type, peeled, peeledType] = entry.split('\0');
    if (name.length > 1024) throw new Error('Ref name exceeds the display limit.');
    let id = type === 'commit' ? object : peeledType === 'commit' ? peeled : '';
    if (peeledType === 'tag') id = (await repo.run(['rev-parse', '--quiet', '--verify', `${assertOid(object)}^{commit}`], { accept: [1], env: offline })).trim();
    if (id) refs.push({ name, oid: assertOid(id) }); // A tag can also name a blob/tree.
  }
  return { ...current, refs };
}
export function parents(raw: string): string[] {
  const ids = raw ? raw.split(' ').map(assertOid) : [];
  if (ids.length > MAX_LANES) throw new Error('Too many parents to display this commit.');
  return ids;
}
function fields(raw: string, count: number): string[] {
  if (!raw) return [];
  if (!raw.endsWith('\0')) throw new Error('Incomplete Git record.');
  const values = raw.slice(0, -1).split('\0');
  if (values.length % count) throw new Error('Unexpected fields in Git output.');
  return values;
}
export const pretty = ['--encoding=UTF-8', '--no-notes', '--no-show-signature', '--no-decorate', '--no-patch'];
const commitFormat = '--format=%H%x00%P%x00%an%x00%ct%x00%s';
function instant(seconds: string): Date {
  const d = new Date(Number(seconds) * 1000);
  if (!seconds || !Number.isFinite(d.getTime())) throw new Error('Commit timestamp is outside the supported calendar.');
  return d;
}
const two = (n: number) => String(n).padStart(2, '0');
function commitFields(raw: string): string[] {
  const f = fields(raw, 5);
  // Use the same host calendar for list rows, details and membership, independent of Git's C runtime/locale.
  for (let i = 3; i < f.length; i += 5) {
    const d = instant(f[i]), offset = -d.getTimezoneOffset();
    f[i] = `${String(d.getFullYear()).padStart(4, '0')}-${two(d.getMonth() + 1)}-${two(d.getDate())}T${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}${offset < 0 ? '-' : '+'}${two(Math.floor(Math.abs(offset) / 60))}:${two(Math.abs(offset) % 60)}`;
  }
  return f;
}
function readCommits(raw: string): Commit[] {
  const f = commitFields(raw), commits: Commit[] = [];
  for (let i = 0; i < f.length; i += 5) commits.push({ oid: assertOid(f[i]), parents: parents(f[i + 1]), author: f[i + 2].slice(0, 1024), date: f[i + 3], subject: f[i + 4].slice(0, 4096) });
  return commits;
}
export function scopeTips(snap: Snapshot, ref: string): string[] {
  if (ref === HEAD_SCOPE) return snap.head ? [snap.head] : [];
  if (!ref) return [...new Set([...snap.refs.map(r => r.oid), snap.head].filter(Boolean))];
  const chosen = snap.refs.find(r => r.name === ref);
  if (!chosen) throw new Error('The selected ref is not part of this repository snapshot.');
  return [chosen.oid];
}
export async function page(repo: Repo, snap: Snapshot, ref: string, search: string, skip: number, count = PAGE, filters: LogFilters = EMPTY_FILTERS): Promise<{ commits: Commit[]; more: boolean; capped: boolean }> {
  if (!queryText(search) || !validFilters(filters) || !Number.isInteger(count) || count < 1 || count > PAGE || !Number.isInteger(skip) || skip < 0 || skip >= MAX_COMMITS) throw new Error('Invalid history query or page.');
  const tips = scopeTips(snap, ref);
  const size = Math.min(count, MAX_COMMITS - skip);
  const { author, since, until, path } = filters;
  // Turns across midnight (even date-line jumps) can make a local day discontinuous.
  // Epoch bounds are only a coarse Git pruning aid; never use them alone for membership.
  const margin = 2 * 86400, start = since ? localDayStart(since) - margin : 0, end = until ? localDayStart(until, true) + margin : Infinity;
  if (!tips.length || end <= 0) return { commits: [], more: false, capped: false };
  const log = ['log', ...pretty, '--no-use-mailmap', '-z'];
  const input = (ids: string[]) => ({ env: offline, input: ids.map(assertOid).join('\n') + '\n', maxBytes: 4 << 20, timeoutMs: 15000 });
  const walk = (format: string, offset: number, limit: number) => repo.run([...log, '--topo-order', format,
    `--skip=${offset}`, `--max-count=${limit}`, '--fixed-strings', '--regexp-ignore-case',
    ...(search ? [`--grep=${search}`] : []), ...(author ? [`--author=${author}`] : []),
    ...(start > 0 ? [`--since-as-filter=@${start} +0000`] : []), ...(until ? [`--until=@${end - 1} +0000`] : []),
    // Repo supplies global --literal-pathspecs. Neither a path nor user text can become an option.
    ...(path ? ['--no-follow'] : []), '--stdin', '--', ...(path ? [path] : [])], input(tips));
  // A complete recorded identity is a choice, not a substring: Ann <a> is distinct from JoAnn <a>.
  // Partial manual names/emails retain Git's case-insensitive fixed-string search.
  const exactIdentity = author.endsWith('>') && author.includes(' <');
  let commits: Commit[], extra: boolean;
  if (since || until || path || exactIdentity) {
    let ids: string[];
    if (since || until || exactIdentity) {
      ids = []; let matched = 0;
      const from = since ? Number(since.replaceAll('-', '')) : -Infinity, through = until ? Number(until.replaceAll('-', '')) : Infinity;
      const width = exactIdentity ? 3 : 2, format = '--format=%H%x00%ct' + (exactIdentity ? '%x00%an <%ae>' : '');
      const batch = since || until ? MAX_COMMITS : PAGE * 4;
      // Only exact matches count towards skip, the page, or its lookahead. No whole commit bodies here.
      for (let offset = 0; ; offset += batch) {
        if (offset >= MAX_COMMITS * 32) throw new Error('History filtering reached the candidate budget. Narrow by branch, path, or author.');
        const f = fields(await walk(format, offset, batch), width);
        for (let i = 0; i < f.length && ids.length <= size; i += width) {
          if (exactIdentity && f[i + 2] !== author) continue;
          const d = instant(f[i + 1]), day = d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
          if (day >= from && day <= through && matched++ >= skip) ids.push(assertOid(f[i]));
        }
        if (ids.length > size || f.length < width * batch) break;
      }
    } else ids = fields(await walk('--format=%H', skip, size + 1), 1).map(assertOid);
    extra = ids.length > size;
    const visible = ids.slice(0, size), byId = new Map<string, Commit>();
    // Path simplification selects rows but must not rewrite comparison parents or graph edges.
    if (visible.length) {
      const objects = await repo.run([...log, '--no-walk=unsorted', commitFormat, '--stdin', '--'], input(visible));
      for (const c of readCommits(objects)) byId.set(c.oid, c);
    }
    commits = visible.map(id => { const c = byId.get(id); if (!c) throw new Error('Missing commit in history snapshot.'); return c; });
  } else {
    commits = readCommits(await walk(commitFormat, skip, size + 1)); extra = commits.length > size; commits = commits.slice(0, size);
  }
  return { commits, more: extra && skip + size < MAX_COMMITS, capped: extra && skip + size === MAX_COMMITS };
}

/** Each live lane names a real, not-yet-rendered parent. Multiple children targeting
 * the same parent converge on its existing lane. A new tip has no incoming edge. */
export function graph(commits: readonly Commit[], filtered = false): Row[] {
  const visible = filtered ? new Set(commits.map(c => c.oid)) : undefined;
  let lanes: { id: string; color: number }[] = [], nextColor = 0;
  const color = () => nextColor++ % 8;
  return commits.map(commit => {
    const before = lanes;
    let node = before.findIndex(l => l.id === commit.oid);
    const incoming = node !== -1;
    if (!incoming) node = before.length;
    const nodeColor = incoming ? before[node].color : color();
    lanes = before.filter(l => l.id !== commit.oid);
    const links = commit.parents.filter(p => !visible || visible.has(p));
    let insert = node;
    for (const [i, id] of links.entries()) if (!lanes.some(l => l.id === id)) lanes.splice(insert++, 0, { id, color: i === 0 ? nodeColor : color() });
    const width = Math.max(node + 1, before.length, lanes.length);
    if (width > MAX_LANES) throw new Error(`History exceeds ${MAX_LANES} simultaneous graph lanes. Narrow the ref or commit filters.`);
    const lines: Line[] = before.map((l, i) => i === node ? { kind: 'in', from: i, to: i, color: l.color } : { kind: 'through', from: i, to: lanes.findIndex(a => a.id === l.id), color: l.color });
    for (const p of links) { const to = lanes.findIndex(l => l.id === p); lines.push({ kind: 'out', from: node, to, color: lanes[to].color }); }
    return { ...commit, lane: node, color: nodeColor, width, lines };
  });
}

interface Side { mode: string; oid: string }
export interface Entry extends FileChange { old: Side; next: Side }
export interface Selection { detail: Details; entries: Entry[] }
export async function selectCommit(repo: Repo, id: string, parent = 0): Promise<Selection> {
  assertOid(id);
  const raw = await repo.run(['show', ...pretty, '--format=format:%H%x00%P%x00%an <%ae>%x00%ct%x00%B%x00', id, '--'], { env: offline, maxBytes: 512 * 1024 });
  const f = commitFields(raw);
  if (f.length !== 5 || f[0] !== id) throw new Error('Expected exactly the selected commit.');
  const ps = parents(f[1]);
  if (!Number.isInteger(parent) || parent < 0 || parent >= Math.max(1, ps.length)) throw new Error('Invalid comparison parent.');
  const bytes = await repo.runBytes(['diff-tree', '--no-commit-id', '--no-ext-diff', '--no-textconv', '--raw', '--no-abbrev', '--find-renames', '-l256', '-r', '-z', ...(ps.length ? [ps[parent], id] : ['--root', id]), '--'], { env: offline, maxBytes: 4 << 20 });
  if (!isUtf8(bytes)) throw new Error('This change contains a filename that is not UTF-8.');
  const tokens = fields(bytes.toString('utf8'), 1), entries: Entry[] = [];
  let pos = 0;
  while (pos < tokens.length && entries.length < MAX_FILES) {
    const m = /^:(\d{6}) (\d{6}) ([a-f0-9]+) ([a-f0-9]+) ([ACDMRT][0-9]*)$/.exec(tokens[pos++]);
    if (!m) throw new Error('Unexpected raw tree comparison.');
    const previous = tokens[pos++], name = /^[RC]/.test(m[5]) ? tokens[pos++] : previous;
    if (!name || !previous || name.length > 8192 || previous.length > 8192) throw new Error('Unsupported change path.');
    entries.push({ path: name, previous, status: m[5], old: { mode: m[1], oid: assertOid(m[3]) }, next: { mode: m[2], oid: assertOid(m[4]) } });
  }
  return { entries, detail: { oid: id, parents: ps, parent, author: f[2].slice(0, 4096), date: f[3], message: f[4], files: entries.map(({ path, previous, status }) => ({ path, previous, status })), truncated: pos < tokens.length } };
}
export async function diffSides(repo: Repo, selection: Selection, index: number): Promise<[string, string]> {
  const entry = selection.entries[index];
  if (!Number.isInteger(index) || !entry) throw new Error('Select a file from the displayed commit.');
  const content = async (side: Side) => {
    if (side.mode === '000000') return '';
    if (side.mode === '160000') return `Subproject commit ${side.oid}\n`;
    const size = Number((await repo.run(['cat-file', '-s', assertOid(side.oid)], { env: offline })).trim());
    if (!Number.isSafeInteger(size) || size < 0 || size > 1 << 20) throw new Error('Text diffs are limited to 1 MiB per blob.');
    const data = await repo.runBytes(['cat-file', 'blob', side.oid], { env: offline, maxBytes: 1 << 20 });
    if (data.includes(0) || !isUtf8(data)) throw new Error('Binary or non-UTF-8 blob: text diff is not available.');
    return data.toString('utf8');
  };
  return Promise.all([content(entry.old), content(entry.next)]);
}
