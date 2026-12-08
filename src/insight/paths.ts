import type { BigIntStats } from 'node:fs';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import * as path from 'node:path';
import { assertRelativePath } from '../git';

export function localAbsolute(value: string): boolean {
  return path.isAbsolute(value) && (process.platform !== 'win32' || /^[A-Za-z]:[\\/]/.test(value)) &&
    !/^(?:\\\\|\/\/)/.test(value) && !value.includes('\0');
}

/** Also reject Windows device names, ADS, short-name aliases and ambiguous trailing dots. */
export function safeRelative(value: string): string {
  assertRelativePath(value);
  if (/[\\:"<>|?*\p{Cc}\p{Cf}]/u.test(value) || value.split('/').some(part =>
    /[. ]$|~\d+(?:\.|$)|^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))) {
    throw new Error('Unsupported file path.');
  }
  return value;
}

export function fileWithin(root: string, absolute: string): string | undefined {
  if (!localAbsolute(root) || !localAbsolute(absolute)) return undefined;
  const rel = path.relative(root, absolute).split(path.sep).join('/');
  try { return safeRelative(rel); } catch { return undefined; }
}

export function contains(root: string, absolute: string): boolean {
  const rel = path.relative(root, absolute);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

export function sameVersion(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs && a.nlink === 1n && b.nlink === 1n && a.isFile() && b.isFile();
}

/** Reject symlinks/junctions in or at the root, including links that lead back inside. */
export async function checkedFile(root: string, relative: string): Promise<{ absolute: string; stat: BigIntStats }> {
  const parts = safeRelative(relative).split('/');
  if (!localAbsolute(root) || !(await lstat(root)).isDirectory()) throw new Error('Not a local directory.');
  const base = await realpath(root);
  if (path.relative(path.resolve(root), base) !== '') throw new Error('Redirected workspace root.');
  let absolute = base;
  for (const part of parts.slice(0, -1)) {
    absolute = path.join(absolute, part);
    if (!(await lstat(absolute)).isDirectory()) throw new Error('Linked or non-directory ancestor.');
  }
  absolute = path.join(absolute, parts[parts.length - 1]);
  const stat = await lstat(absolute, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || path.relative(absolute, await realpath(absolute)) !== '') {
    throw new Error('Not a regular, unlinked file.');
  }
  return { absolute, stat };
}

export async function openChecked(root: string, relative: string, limit: number, writable = false, prefixBytes = limit) {
  const { absolute, stat } = await checkedFile(root, relative);
  if (stat.size > BigInt(limit)) throw new Error('File exceeds the size limit.');
  const handle = await open(absolute, (writable ? constants.O_RDWR : constants.O_RDONLY) |
    (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (!sameVersion(stat, await handle.stat({ bigint: true }))) throw new Error('File changed while opening.');
    const bytes = Buffer.alloc(Math.min(Number(stat.size), prefixBytes));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error('File changed while reading.');
      offset += bytesRead;
    }
    if (!sameVersion(stat, (await checkedFile(root, relative)).stat) || !sameVersion(stat, await handle.stat({ bigint: true }))) {
      throw new Error('File changed while reading.');
    }
    return { handle, bytes, stat };
  } catch (error) { await handle.close(); throw error; }
}

/** Local history and text diffs intentionally do not guess encodings or decode corrupt bytes. */
export function utf8Text(bytes: Buffer): string {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  for (const char of text) {
    const code = char.charCodeAt(0);
    if ((code < 32 && code !== 9 && code !== 10 && code !== 13) || (code >= 127 && code <= 159)) {
      throw new Error('Not a UTF-8 text file.');
    }
  }
  return text;
}
