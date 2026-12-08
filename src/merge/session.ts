import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { assertOid, assertRelativePath, type Repo } from '../git';
import { planMerge } from './plan';
import { MAX_TEXT, type MergeModel } from './protocol';

interface Stage { mode: string; oid: string }
export interface Conflict { file: string; stages: Partial<Record<1 | 2 | 3, Stage>> }
const unsupported = (what: string) => new Error(`${what} is not supported by this text merge editor. Resolve the path with Git; it has not been changed.`);
function utf8(bytes: Buffer): string {
  const text = bytes.toString('utf8');
  if (text.includes('\0') || !Buffer.from(text).equals(bytes)) throw unsupported('Binary or non-UTF-8 content');
  return text; // Buffer.toString retains a UTF-8 BOM, unlike a default TextDecoder.
}
export async function conflicts(repo: Repo, file?: string): Promise<Conflict[]> {
  const bytes = await repo.runBytes(['ls-files', '--unmerged', '-z', '--', ...(file === undefined ? [] : [assertRelativePath(file)])]);
  const paths = new Map<string, Conflict>();
  for (const raw of bytes.toString('binary').split('\0')) {
    if (!raw) continue;
    const tab = raw.indexOf('\t'); const meta = /^(\d{6}) ([a-f\d]+) ([123])$/.exec(raw.slice(0, tab));
    if (tab < 0 || !meta) throw new Error('Unexpected Git index entry.');
    const name = assertRelativePath(utf8(Buffer.from(raw.slice(tab + 1), 'binary')));
    const item = paths.get(name) ?? { file: name, stages: {} } as Conflict;
    item.stages[Number(meta[3]) as 1 | 2 | 3] = { mode: meta[1], oid: assertOid(meta[2]) }; paths.set(name, item);
  }
  return [...paths.values()];
}
export function unsupportedStages(c: Conflict): string | undefined {
  const ss = Object.values(c.stages);
  if (ss.some(s => !['100644', '100755'].includes(s.mode))) return 'Symlink, submodule or other non-regular conflict';
  if (!c.stages[2] || !c.stages[3]) return 'Delete/modify, rename/delete or missing-side conflict';
  if (ss.some(s => s.mode !== c.stages[2]!.mode)) return 'File mode conflict';
  return undefined;
}

const samePath = (a: string, b: string) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
export async function regularParents(repo: Repo, file: string): Promise<void> {
  const abs = repo.workPath(file);
  if (process.platform === 'win32' && file.split('/').some(p => /[:\\]|[ .]$|^(?:con|prn|aux|nul|(?:com|lpt)[1-9])(?:\.|$)/i.test(p))) throw unsupported('Special Windows path');
  const parent = path.dirname(abs);
  if (!samePath(await realpath(parent), path.resolve(parent))) throw unsupported('A symbolic link or junction in the working path');
}
const identity = (s: BigIntStats) => `${s.dev}:${s.ino}:${s.mode}:${s.size}:${s.mtimeNs}`;
export interface Image { bytes: Buffer; stamp: string; permissions: number; dev: bigint }
/** lstat/open/fstat prevents following a replaced symlink; bounded handle reads also detect in-place writes. */
export async function image(file: string, limit: number): Promise<Image> {
  const initial = await lstat(file, { bigint: true });
  if (!initial.isFile() || initial.isSymbolicLink()) throw unsupported('Symlink, directory or other special file');
  if (initial.size > BigInt(limit)) throw unsupported('A file above the size limit');
  const handle = await open(file, constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK));
  try {
    const before = await handle.stat({ bigint: true });
    if (identity(initial) !== identity(before) || !before.isFile()) throw new Error('File changed while opening it. Reopen the conflict.');
    const bytes = Buffer.alloc(Number(before.size)); let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break; offset += bytesRead;
    }
    const after = await handle.stat({ bigint: true });
    if (offset !== bytes.length || identity(before) !== identity(after) || before.ctimeNs !== after.ctimeNs ||
      identity(after) !== identity(await lstat(file, { bigint: true }))) throw new Error('File changed while reading it. Reopen the conflict.');
    return { bytes, stamp: identity(after) + ':' + createHash('sha256').update(bytes).digest('hex'), permissions: Number(after.mode & 0o777n), dev: after.dev };
  } finally { await handle.close(); }
}
export const INDEX_LIMIT = 128 * 1024 * 1024;
export const gitPath = async (repo: Repo, ...args: string[]) => (await repo.run(['rev-parse', '--path-format=absolute', ...args])).replace(/\r?\n$/, '');
export async function attributes(repo: Repo, file: string) {
  const raw = await repo.run(['check-attr', '-z', 'binary', 'filter', 'merge', 'diff', 'working-tree-encoding', 'ident', 'conflict-marker-size', 'text', 'eol', '--', file]);
  const fields = raw.split('\0'), attrs = new Map<string, string>();
  for (let i = 0; i + 2 < fields.length; i += 3) attrs.set(fields[i + 1], fields[i + 2]);
  const ordinary = (k: string) => ['unspecified', 'unset'].includes(attrs.get(k) ?? '');
  if (!ordinary('binary') || !ordinary('filter') || !ordinary('working-tree-encoding') || !ordinary('ident') ||
      !['unspecified', 'set', 'text'].includes(attrs.get('merge') ?? '') || attrs.get('diff') === 'unset') throw unsupported('Binary attributes, a custom merge driver, filter or encoding');
  const size = ordinary('conflict-marker-size') ? 7 : Number(attrs.get('conflict-marker-size'));
  if (!Number.isInteger(size) || size < 1 || size > 128) throw unsupported('Custom conflict marker size outside 1–128');
  return { raw, size, eol: attrs.get('eol') };
}
function normalized(bytes: Buffer) {
  if (bytes.some(b => (b < 32 && b !== 9 && b !== 10 && b !== 13) || b === 127)) throw unsupported('Binary control bytes');
  const text = utf8(bytes), lf = text.replace(/\r\n/g, '\n');
  if (lf.includes('\r') || (text.includes('\r\n') && /(?<!\r)\n/.test(text))) throw unsupported('Mixed or CR-only line endings');
  return { text: lf, crlf: text.includes('\r\n') };
}
export interface Session {
  repo: Repo; file: string; mode: string; indexFile: string; indexStamp: string; work: Image;
  attrs: string; markerSize: number; crlf: boolean; model: MergeModel;
}
export async function openConflict(repo: Repo, file: string): Promise<Session> {
  const indexFile = await gitPath(repo, '--git-path', 'index');
  const indexStamp = (await image(indexFile, INDEX_LIMIT)).stamp;
  const [c] = await conflicts(repo, file);
  if (!c || c.file !== file) throw new Error('This path no longer has unmerged index stages.');
  const reason = unsupportedStages(c); if (reason) throw unsupported(reason);
  await regularParents(repo, file);
  const attrs = await attributes(repo, file);
  const work = await image(repo.workPath(file), MAX_TEXT), current = normalized(work.bytes);
  const readStage = async (s?: Stage) => s ? normalized(await repo.runBytes(['cat-file', 'blob', s.oid], { maxBytes: MAX_TEXT })) : normalized(Buffer.alloc(0));
  const [base, ours, theirs] = await Promise.all([readStage(c.stages[1]), readStage(c.stages[2]), readStage(c.stages[3])]);
  const model = await planMerge(repo, file, { yours: ours.text, theirs: theirs.text, base: base.text }, current.text, attrs.size);
  const session = { repo, file, mode: c.stages[2]!.mode, indexFile, indexStamp, work, attrs: attrs.raw, markerSize: attrs.size,
    crlf: current.crlf || (!current.text.includes('\n') && (attrs.eol === 'crlf' || ours.crlf)), model };
  await checkWork(session); await checkIndex(session);
  return session;
}
export async function checkWork(s: Session): Promise<void> {
  await regularParents(s.repo, s.file);
  if ((await image(s.repo.workPath(s.file), MAX_TEXT)).stamp !== s.work.stamp) throw new Error('Working file changed. Your draft was not applied. Reopen the conflict.');
}
export async function checkIndex(s: Session): Promise<Image> {
  const index = await image(s.indexFile, INDEX_LIMIT);
  if (index.stamp !== s.indexStamp) throw new Error('Git index or conflict stages changed. Reopen the conflict; nothing was staged.');
  return index;
}
