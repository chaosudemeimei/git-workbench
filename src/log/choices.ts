import { isUtf8 } from 'node:buffer';
import { assertOid, type Repo } from '../git';
import { queryPath, queryText } from './filters';
import { offline, pretty, scopeTips, type Snapshot } from './history';
import { childPath, MAX_CHOICES, type ChoiceList, type ChoiceTarget, type PathChoice } from './protocol';

export const AUTHOR_SAMPLE = 1024, CHOICE_CACHE_SIZE = 12;
const read = { env: offline, timeoutMs: 5000, maxBytes: 256 * 1024 };
function* records(bytes: Buffer): Generator<Buffer> {
  for (let i = 0; i < bytes.length;) {
    const end = bytes.indexOf(0, i);
    if (end < 0) throw new Error('Incomplete Git picker record.');
    yield bytes.subarray(i, end); i = end + 1;
  }
}
async function authors(repo: Repo, tips: string[]): Promise<ChoiceList> {
  const seen = new Set<string>(); let count = 0, limited = false;
  if (tips.length) {
    // Do not derive the choices from displayed rows (which lack email and may already be filtered).
    const raw = await repo.runBytes(['log', ...pretty, '--no-follow', '--no-use-mailmap', '-z', '--format=%an <%ae>',
      `--max-count=${AUTHOR_SAMPLE + 1}`, '--stdin', '--'], { ...read, input: tips.map(assertOid).join('\n') + '\n' });
    for (const record of records(raw)) {
      if (++count > AUTHOR_SAMPLE) { limited = true; break; }
      const identity = record.toString('utf8');
      if (!identity || !isUtf8(record) || !queryText(identity)) { limited = true; continue; }
      if (seen.has(identity)) continue;
      if (seen.size === MAX_CHOICES) { limited = true; break; }
      seen.add(identity);
    }
  }
  return { picker: 'author', items: [...seen].sort(), limited };
}
function treeEntry(raw: Buffer) {
  if (!isUtf8(raw)) return undefined; // A replacement character would select a different literal path.
  const s = raw.toString('utf8'), header = /^([0-7]{6}) (tree|blob|commit) ([0-9a-f]{40}(?:[0-9a-f]{24})?)\t/.exec(s);
  if (!header) throw new Error('Unexpected Git tree entry.');
  return { name: s.slice(header[0].length), directory: header[1] === '040000' && header[2] === 'tree', oid: header[3] };
}
async function paths(repo: Repo, tip: string, directory: string, check: () => void): Promise<ChoiceList> {
  if (!queryPath(directory)) throw new Error('Invalid snapshot directory.');
  const items: PathChoice[] = []; let limited = false;
  if (tip) {
    let tree = assertOid(tip);
    if (directory) {
      // Resolve only a real tree in this captured tip. No rev:path expression, filesystem traversal,
      // symlink following, gitlink traversal or webview-provided object ID.
      const exact = await repo.runBytes(['ls-tree', '-d', '-z', '--full-tree', tree, '--', directory], read);
      const found = [...records(exact)].map(treeEntry).find(e => e?.directory && e.name === directory);
      if (!found) throw new Error('Directory is not in this snapshot. Enter a historical path manually instead.');
      tree = found.oid; check(); // Trust or worktree selection can change between these two reads.
    }
    const raw = await repo.runBytes(['ls-tree', '-z', '--full-tree', tree, '--'], read);
    for (const record of records(raw)) {
      const e = treeEntry(record);
      if (!e || !e.name || e.name.includes('/') || !queryPath(childPath(directory, e.name))) { limited = true; continue; }
      if (items.length === MAX_CHOICES) { limited = true; break; }
      items.push({ name: e.name, directory: e.directory }); // Gitlinks and symlinks are selectable leaves.
    }
    items.sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name));
  }
  return { picker: 'path', directory, items, limited };
}

/** Panel-local LRU. Immutable object IDs, not movable ref names or graph revisions, own these reads. */
export class SnapshotChoices {
  private readonly cache = new Map<string, Promise<ChoiceList>>();
  constructor(readonly repo: Repo) {}
  async get(snap: Snapshot, ref: string, target: ChoiceTarget, check = () => {}): Promise<ChoiceList> {
    check(); const tips = scopeTips(snap, ref), tip = (!ref && snap.head) || tips[0] || '';
    const key = JSON.stringify(target.picker === 'author' ? ['authors', ...tips] : ['dir', tip, target.directory]);
    let result = this.cache.get(key);
    if (result) this.cache.delete(key);
    else {
      const readList = target.picker === 'author' ? authors(this.repo, tips) : paths(this.repo, tip, target.directory, check);
      result = readList.then(list => { check(); return list; }); // Do not retain results of a revoked read.
      void result.catch(() => { if (this.cache.get(key) === result) this.cache.delete(key); });
      if (this.cache.size >= CHOICE_CACHE_SIZE) this.cache.delete(this.cache.keys().next().value!);
    }
    this.cache.set(key, result); return result;
  }
}
