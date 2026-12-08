import { isUtf8 } from 'node:buffer';
import { assertOid, type Repo } from '../git';
import { MAX_FILES } from '../log/protocol';
import { selected, type Branches } from './refs';

interface BlobSide { oid: string; mode: string }
interface Change { status: string; before: string; after: string; left: BlobSide; right: BlobSide }
export interface Comparison { repo: Repo; left: string; right: string; changes: Change[] }

/** Direct tree-to-tree comparison, not a merge-base, parent, index or worktree diff. */
export async function compare(s: Branches, ref: string): Promise<Comparison> {
  if (!s.head) throw new Error('Make an initial commit before comparing branches.');
  const left = assertOid(s.head), right = assertOid(selected(s, ref).oid);
  const raw = await s.repo.runBytes(['diff-tree', '--no-commit-id', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', '--raw', '--no-abbrev', '--find-renames', '-l256', '-r', '-z', left, right, '--'], { maxBytes: 4 << 20 });
  if (!isUtf8(raw)) throw new Error('This comparison contains a filename that is not UTF-8.');
  const parts = raw.toString('utf8').split('\0'), changes: Change[] = [];
  if (parts.pop() !== '') throw new Error('Incomplete Git tree comparison.');
  for (let i = 0; i < parts.length;) {
    const m = /^:(\d{6}) (\d{6}) ([a-f0-9]+) ([a-f0-9]+) ([ACDMRT]\d*)$/.exec(parts[i++]);
    if (!m) throw new Error('Unexpected Git tree comparison.');
    const before = parts[i++], after = /^[RC]/.test(m[5]) ? parts[i++] : before;
    if (!before || !after) throw new Error('Missing path in Git tree comparison.');
    if (changes.length === MAX_FILES) throw new Error(`Branch comparison supports up to ${MAX_FILES} changed paths.`);
    changes.push({ status: m[5], before, after, left: { mode: m[1], oid: assertOid(m[3]) }, right: { mode: m[2], oid: assertOid(m[4]) } });
  }
  return { repo: s.repo, left, right, changes };
}
export async function comparisonSides(c: Comparison, index: number): Promise<[string, string]> {
  const file = c.changes[index];
  if (!Number.isInteger(index) || !file) throw new Error('Select a file from this branch comparison.');
  const read = async (side: BlobSide) => {
    if (side.mode === '000000') return '';
    if (side.mode === '160000') return `Subproject commit ${side.oid}\n`;
    const oid = assertOid(side.oid), limit = 1 << 20;
    if (Number((await c.repo.run(['cat-file', '-s', oid])).trim()) > limit) throw new Error('Text comparison is limited to 1 MiB per blob.');
    const bytes = await c.repo.runBytes(['cat-file', 'blob', oid], { maxBytes: limit });
    if (bytes.includes(0) || !isUtf8(bytes)) throw new Error('Binary or non-UTF-8 file: a native text diff is not available.');
    return bytes.toString('utf8');
  };
  return Promise.all([read(file.left), read(file.right)]);
}
