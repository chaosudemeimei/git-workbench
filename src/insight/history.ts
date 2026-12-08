import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, ftruncateSync, lstatSync, openSync, readSync, realpathSync, writeSync } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rename, unlink } from 'node:fs/promises';
import * as path from 'node:path';
import { checkedFile, contains, localAbsolute, openChecked, safeRelative, sameVersion, utf8Text } from './paths';

export interface HistoryOptions { enabled: boolean; maxFileBytes: number; maxVersions: number; maxTotalBytes: number; exclude: readonly string[] }
export const defaults: HistoryOptions = { enabled: true, maxFileBytes: 1024 * 1024, maxVersions: 20, maxTotalBytes: 32 * 1024 * 1024, exclude: [] };
const MAX_ENTRIES = 512;
const number = (v: number, fallback: number, max: number) => Number.isSafeInteger(v) ? Math.max(1, Math.min(max, v)) : fallback;
function limits(p: HistoryOptions) {
  return { file: number(p.maxFileBytes, defaults.maxFileBytes, 4 * 1024 * 1024), versions: number(p.maxVersions, defaults.maxVersions, 100),
    total: number(p.maxTotalBytes, defaults.maxTotalBytes, 256 * 1024 * 1024) };
}
const ignoredDirs = new Set(['.git', '.hg', '.svn', '.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', '.m2', '.config', '.vscode', '.idea',
  'node_modules', 'vendor', 'bower_components', '.venv', 'venv', 'site-packages', '.gradle', '.terraform', '.yarn', '.pnpm', '.next', 'target', 'dist', 'build', 'out', '__pycache__']);
const sensitive = /^(?:\.env(?:$|[.\-_]|rc)|\.?(?:netrc|npmrc|pypirc|yarnrc|git-credentials|htpasswd|pgpass|passwd|shadow|boto)(?:\.|$)|id_(?:rsa|dsa|ecdsa|ed25519)|kubeconfig(?:\.|$))|(?:^|[._-])(?:credentials?|secrets?|passwords?|tokens?|auth|service[-_]?account|client[-_]?secret)(?:[._-]|$)|\.(?:pem|key|pfx|p12|jks|keystore|kdbx?|pkcs12|der|crt|cer|tfvars|tfstate)(?:\.|$)/i;
const binaryName = /\.(?:png|jpe?g|gif|webp|ico|pdf|zip|gz|7z|rar|tar|jar|class|exe|dll|so|dylib|bin|wasm|woff2?|ttf|mp[34]|mov|sqlite3?|db)$/i;

export function eligible(root: string, file: string, options: HistoryOptions): boolean {
  try { safeRelative(file); } catch { return false; }
  if (options.enabled !== true || !localAbsolute(root) || binaryName.test(file)) return false;
  if ([...path.resolve(root).split(path.sep), ...file.split('/')].some(part => ignoredDirs.has(part.toLowerCase()) || sensitive.test(part))) return false;
  const lower = file.toLowerCase();
  return !options.exclude.some(item => {
    if (typeof item !== 'string') return false;
    const rule = item.replace(/\\/g, '/').replace(/^(?:\.\/|\/)+|\/+$/g, '').toLowerCase();
    return rule && (lower === rule || lower.startsWith(rule + '/'));
  });
}

const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const fileKey = (root: string, file: string) => digest(path.resolve(root) + '\0' + safeRelative(file));
export interface Snapshot { id: string; time: number; size: number }
interface Entry extends Snapshot { key: string; hash: string }
const entry = (id: string): Entry | undefined => {
  const m = /^([a-f0-9]{64})\.(\d{13})\.(\d{1,7})\.([a-f0-9]{64})\.snap$/.exec(id);
  if (m) return { id, key: m[1], time: Number(m[2]), size: Number(m[3]), hash: m[4] };
};
const bom = Buffer.from([0xef, 0xbb, 0xbf]);
const hasBom = (bytes: Buffer) => bytes.subarray(0, 3).equals(bom);
function historyText(bytes: Buffer) {
  const text = utf8Text(bytes);
  if (/^-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----\r?$/m.test(text)) throw new Error('Private key material is excluded.');
  return text;
}
async function read(root: string, file: string, limit: number) {
  const { handle, bytes, stat } = await openChecked(root, file, limit);
  try { return { bytes, stat, text: historyText(bytes) }; } finally { await handle.close(); }
}
/** Pin the bounded save-event image before yielding. Only snapshot publication and retention are queued. */
function savedBytes(root: string, file: string, limit: number, eventText?: string): Buffer | undefined {
  const absolute = path.join(root, safeRelative(file));
  if (path.relative(absolute, realpathSync.native(absolute)) !== '') return;
  const stat = lstatSync(absolute, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || stat.size > BigInt(limit)) return;
  const fd = openSync(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (!sameVersion(stat, fstatSync(fd, { bigint: true }))) return;
    const bytes = Buffer.alloc(Number(stat.size));
    for (let off = 0; off < bytes.length;) { const n = readSync(fd, bytes, off, bytes.length - off, off); if (!n) return; off += n; }
    if (!sameVersion(stat, fstatSync(fd, { bigint: true })) || !sameVersion(stat, lstatSync(absolute, { bigint: true })) || path.relative(absolute, realpathSync.native(absolute)) !== '') return;
    const diskText = historyText(bytes);
    if (eventText === undefined || diskText === eventText) return bytes;
    // If a later save already reached disk, retain the immutable event text rather than relabeling the later text.
    if (Buffer.byteLength(eventText) + (hasBom(bytes) ? 3 : 0) > limit) return;
    const pinned = Buffer.from((hasBom(bytes) ? '\ufeff' : '') + eventText);
    return historyText(pinned) === eventText ? pinned : undefined;
  } finally { closeSync(fd); }
}
type Image = Awaited<ReturnType<typeof read>>;
export interface RestorePlan {
  readonly root: string; readonly file: string; readonly id: string; readonly currentText: string;
  readonly snapshotText: string; readonly snapshotBom: boolean; readonly currentBom: boolean;
}
interface Prepared { current: Image; selected: Image }

/** No path manifest or workspace backups in the working tree. Only our own entries are pruned. */
export class LocalHistory {
  private tail: Promise<unknown> = Promise.resolve();
  private readonly prepared = new WeakMap<RestorePlan, Prepared>();
  constructor(readonly directory: string, private readonly protectedRoots: () => readonly string[] = () => []) {}
  private serial<T>(job: () => Promise<T>): Promise<T> {
    const next = this.tail.then(job); this.tail = next.catch(() => {}); return next;
  }
  private async storage(root: string, create: boolean): Promise<boolean> {
    if (!localAbsolute(this.directory)) throw new Error('Private local storage is unavailable.');
    const dir = path.resolve(this.directory), roots = [root, ...this.protectedRoots()];
    for (const workspace of roots) if (contains(workspace, dir)) throw new Error('History storage is inside a working tree.');
    const missing: string[] = [];
    let ancestor = dir;
    while (true) {
      try { if (!(await lstat(ancestor)).isDirectory()) throw new Error('Unsafe storage directory.'); break; }
      catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
        if (!create) return false;
        missing.unshift(path.basename(ancestor)); ancestor = path.dirname(ancestor);
      }
    }
    let canonical = await realpath(ancestor);
    if (path.relative(ancestor, canonical) !== '') throw new Error('Redirected storage is not supported.');
    for (const workspace of roots) {
      const real = await realpath(workspace);
      if (contains(real, path.join(canonical, ...missing))) throw new Error('History storage overlaps a working tree.');
    }
    for (const part of missing) {
      canonical = path.join(canonical, part);
      try { await mkdir(canonical, { mode: 0o700 }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
      if (!(await lstat(canonical)).isDirectory() || path.relative(canonical, await realpath(canonical)) !== '') throw new Error('Unsafe storage directory.');
    }
    const info = await lstat(dir);
    if (!info.isDirectory() || (process.platform !== 'win32' && ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()))) throw new Error('History storage is not private.');
    return true;
  }
  private async entries(): Promise<Entry[]> {
    const items = await readdir(this.directory, { withFileTypes: true });
    for (const item of items) {
      const pending = /^(?:(\d{1,10})-)?[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.pending$/.exec(item.name);
      if (!item.isFile() || !pending) continue;
      const file = path.join(this.directory, item.name);
      try {
        let stale = Date.now() - (await lstat(file)).mtimeMs > 3600_000;
        if (!stale && pending[1]) {
          try { process.kill(Number(pending[1]), 0); } catch (e) { stale = (e as NodeJS.ErrnoException).code === 'ESRCH'; }
        }
        if (stale) await unlink(file);
      } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    }
    return items.flatMap(item => { const value = item.isFile() && entry(item.name); return value ? [value] : []; })
      .sort((a, b) => b.time - a.time || b.id.localeCompare(a.id));
  }
  private async load(root: string, file: string, id: string, options: HistoryOptions): Promise<Image> {
    const e = entry(id), lim = limits(options);
    if (!eligible(root, file, options) || !e || e.key !== fileKey(root, file) || e.size > lim.file || !(await this.storage(root, false))) throw new Error('Snapshot is unavailable for this file.');
    const image = await read(this.directory, e.id, lim.file);
    if (image.bytes.length !== e.size || digest(image.bytes) !== e.hash) throw new Error('Snapshot failed its integrity check.');
    return image;
  }
  private async keep(root: string, file: string, bytes: Buffer, options: HistoryOptions, allowed: () => boolean): Promise<Entry> {
    const lim = limits(options);
    if (!eligible(root, file, options) || bytes.length > Math.min(lim.total, lim.file) || !allowed()) throw new Error('History capture is disabled or limited.');
    await this.storage(root, true);
    const all = await this.entries(), key = fileKey(root, file), hash = digest(bytes);
    let latest = all.find(e => e.key === key);
    if (!allowed()) throw new Error('History settings changed.');
    if (latest?.hash !== hash) {
      const time = Math.max(Date.now(), (all[0]?.time ?? 0) + 1);
      const id = `${key}.${time}.${bytes.length}.${hash}.snap`;
      latest = entry(id);
      if (!latest) throw new Error('Invalid snapshot identifier.');
      const temp = path.join(this.directory, `${process.pid}-${randomUUID()}.pending`);
      const handle = await open(temp, 'wx', 0o600);
      try {
        try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
        if (!allowed() || !(await this.storage(root, false))) throw new Error('History capture canceled.');
        await rename(temp, path.join(this.directory, id));
      } finally { await unlink(temp).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'ENOENT') throw e; }); }
    } else { await this.load(root, file, latest.id, options); }
    let count = 1, own = 1, total = bytes.length;
    for (const e of all) {
      if (e.id === latest.id) continue;
      if (count >= MAX_ENTRIES || total + e.size > lim.total || (e.key === key && own >= lim.versions)) {
        await unlink(path.join(this.directory, e.id)).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
      } else { count++; total += e.size; if (e.key === key) own++; }
    }
    return latest;
  }
  async capture(root: string, file: string, options: HistoryOptions, allowed = () => true, eventText?: string): Promise<Snapshot | undefined> {
    if (!eligible(root, file, options) || !allowed()) return;
    const lim = limits(options);
    let bytes: Buffer | undefined;
    try { bytes = savedBytes(root, file, Math.min(lim.file, lim.total), eventText); } catch { return; }
    if (!bytes) return;
    const pinned = bytes;
    return this.serial(async () => allowed() ? this.keep(root, file, pinned, options, allowed) : undefined);
  }
  list(root: string, file: string, options: HistoryOptions): Promise<Snapshot[]> {
    return this.serial(async () => {
      if (!eligible(root, file, options)) return [];
      await checkedFile(root, file);
      if (!(await this.storage(root, false))) return [];
      const key = fileKey(root, file);
      return (await this.entries()).filter(e => e.key === key && e.size <= limits(options).file);
    });
  }
  async snapshotText(root: string, file: string, id: string, options: HistoryOptions): Promise<string> {
    return this.serial(async () => { await checkedFile(root, file); return (await this.load(root, file, id, options)).text; });
  }
  prepareRestore(root: string, file: string, id: string, options: HistoryOptions): Promise<RestorePlan> {
    return this.serial(async () => {
      const selected = await this.load(root, file, id, options);
      const lim = limits(options), current = await read(root, file, Math.min(lim.total, lim.file));
      const plan = Object.freeze({ root, file, id, currentText: current.text, snapshotText: selected.text, snapshotBom: hasBom(selected.bytes), currentBom: hasBom(current.bytes) });
      this.prepared.set(plan, { selected, current }); return plan;
    });
  }
  /** One-use plan. The UI guard checks the original document/version, trust, settings and dirty aliases. */
  restore(plan: RestorePlan, options: HistoryOptions, allowed: () => boolean): Promise<boolean> {
    return this.serial(async () => {
      const images = this.prepared.get(plan); this.prepared.delete(plan);
      const { root, file } = plan, lim = limits(options);
      if (!images || !eligible(root, file, options) || !allowed() || images.selected.bytes.length > lim.file) throw new Error('Restore canceled.');
      const { current, selected } = images;
      const live = await openChecked(root, file, Math.min(lim.total, lim.file), true);
      try {
        if (!sameVersion(current.stat, live.stat) || !current.bytes.equals(live.bytes) || !allowed()) throw new Error('File changed before restore.');
        if (current.bytes.equals(selected.bytes)) return false;
        await this.keep(root, file, live.bytes, options, allowed);
        const named = (await checkedFile(root, file)).stat;
        let checked = 0;
        while (checked < live.bytes.length) {
          const n = readSync(live.handle.fd, live.bytes, checked, live.bytes.length - checked, checked);
          if (!n) throw new Error('File changed during restore.');
          checked += n;
        }
        if (!sameVersion(live.stat, named) || !sameVersion(live.stat, fstatSync(live.handle.fd, { bigint: true })) ||
          !live.bytes.equals(current.bytes) || !allowed()) throw new Error('File changed during restore.');
        // No path reopening or editor reload. A preimage remains if I/O fails. Node has no portable mandatory writer lock.
        let offset = 0;
        while (offset < selected.bytes.length) {
          const n = writeSync(live.handle.fd, selected.bytes, offset, selected.bytes.length - offset, offset);
          if (!n) throw new Error('Incomplete restore.');
          offset += n;
        }
        if (offset < live.bytes.length) {
          if (fstatSync(live.handle.fd, { bigint: true }).size !== live.stat.size) throw new Error('File grew during restore; not truncating it.');
          ftruncateSync(live.handle.fd, offset);
        }
        return true;
      } finally { await live.handle.close(); }
    });
  }
}
