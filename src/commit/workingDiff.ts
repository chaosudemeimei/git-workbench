import { isUtf8 } from 'node:buffer';
import { constants, type Stats } from 'node:fs';
import { open } from 'node:fs/promises';
import { assertOid, type Repo } from '../git';
import { changes, existingHeadTree, fields, leaf, parts, printable, validatePath, type Change } from './repository';

export const diffByteLimit = 1 << 20;
const local = { GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' };
function bounded(size: number): void {
  if (!Number.isSafeInteger(size) || size < 0 || size > diffByteLimit) throw new Error('Working diffs are limited to 1 MiB per side.');
}
function text(bytes: Buffer, file: string): string {
  if (!isUtf8(bytes) || bytes.some(b => b === 127 || (b < 32 && b !== 9 && b !== 10 && b !== 13))) {
    throw new Error(`Binary or non-UTF-8 file: no text diff for ${printable(file)}.`);
  }
  return bytes.toString('utf8'); // Preserve BOM, line endings and the final newline on both sides.
}
async function headText(repo: Repo, file: string): Promise<string> {
  const tree = await existingHeadTree(repo, local); if (!tree) return '';
  // ls-tree resolves a literal path in the pinned HEAD, including mode and size, without reading other blobs.
  const rows = fields(await repo.runBytes(['ls-tree', '--full-tree', '-zl', tree, '--', file], { env: local, maxBytes: 65536 }));
  if (!rows.length) return '';
  const tab = rows[0].indexOf('\t');
  if (rows.length !== 1 || tab < 0 || rows[0].slice(tab + 1) !== file) throw new Error('Unexpected HEAD path in working diff.');
  const [mode, type, oid, size] = rows[0].slice(0, tab).split(/\s+/);
  if (type === 'tree') return ''; // A file replaced a directory of the same name.
  if (type !== 'blob' || !['100644', '100755'].includes(mode)) throw new Error('Working diffs require regular files, not symlinks or submodules.');
  bounded(Number(size));
  return text(await repo.runBytes(['cat-file', 'blob', assertOid(oid)], { env: local, maxBytes: diffByteLimit }), file);
}
const sameFile = (a: Stats, b?: Stats) => b?.isFile() && a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.ctimeMs === b.ctimeMs && a.mtimeMs === b.mtimeMs;
async function diskText(repo: Repo, file: string): Promise<string> {
  const s = await leaf(repo, file, true); if (!s) return '';
  bounded(s.size);
  const changed = () => new Error('Working file changed while reading it. Reopen the diff.');
  const handle = await open(repo.workPath(file), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (!sameFile(s, await handle.stat())) throw changed();
    // readFile after a size check is unbounded if the file grows. Read only this snapshot's size.
    const bytes = Buffer.alloc(s.size); let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw changed(); offset += bytesRead;
    }
    if (!sameFile(s, await handle.stat()) || !sameFile(s, await leaf(repo, file, true))) throw changed();
    return text(bytes, file);
  } finally { await handle.close(); }
}
/** Both sides are immutable text snapshots. Neither the index nor a dirty editor supplies the working side. */
export async function workingDiff(repo: Repo, change: Change) {
  for (const file of parts(change)) validatePath(file);
  if (!(await changes(repo, local)).some(c => c.path === change.path && c.from === change.from && c.xy === change.xy)) {
    throw new Error('This change is no longer current. Select the file again.');
  }
  const previous = change.from ?? change.path;
  const before = await headText(repo, previous), after = await diskText(repo, change.path);
  return { previous, path: change.path, before, after };
}
