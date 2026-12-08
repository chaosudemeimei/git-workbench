import { lstat, readdir, realpath } from 'node:fs/promises';
import * as path from 'node:path';
import { Repo } from '../git';

export const identity = (p: string) => process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
export function within(dir: string, child: string): boolean {
  const r = path.relative(identity(dir), identity(child));
  return r === '' || (r !== '..' && !r.startsWith(`..${path.sep}`) && !path.isAbsolute(r));
}
async function hasMarker(dir: string) {
  try { const s = await lstat(path.join(dir, '.git')); return s.isDirectory() || s.isFile(); } catch { return false; }
}
/** Never follow a workspace up into a parent checkout or crawl node_modules.
 * Worktrees have a .git FILE. Discovery is deliberately shallow; deeper repos
 * can be selected explicitly, but must reside in a trusted workspace folder. */
export async function discoverRoots(folders: readonly string[], extra: readonly string[] = []): Promise<string[]> {
  const found = new Map<string, string>(), trusted: string[] = [];
  for (const f of folders) { try { trusted.push(await realpath(f)); } catch { /* closed or missing workspace */ } }
  const check = async (dir: string) => {
    if (await hasMarker(dir)) { const r = await realpath(dir); if (trusted.some(f => within(f, r))) found.set(identity(r), r); }
  };
  for (const dir of trusted) {
    if (await hasMarker(dir)) { await check(dir); continue; }
    // Do not scan the entire home/disk recursively. Prefer opening repo roots as workspace folders.
    const dirs = (await readdir(dir, { withFileTypes: true }).catch(() => [])).filter(d => d.isDirectory() && !d.name.startsWith('.') && !['node_modules', 'target', 'build', 'dist', 'out', 'vendor'].includes(d.name)).slice(0, 128);
    for (let i = 0; i < dirs.length; i += 12) await Promise.all(dirs.slice(i, i + 12).map(d => check(path.join(dir, d.name))));
  }
  for (const dir of extra.slice(0, 64)) if (trusted.some(f => within(f, dir))) await check(dir);
  return [...found.values()].sort((a, b) => a.localeCompare(b));
}

/** Stable Repo objects across a rescan; a write can never silently retarget when a view changes selection. */
export class Worktrees {
  repos: Repo[] = []; active?: Repo;
  private busy = new Set<string>();
  update(roots: readonly string[], prefer?: string) {
    const old = new Map(this.repos.map(r => [identity(r.root), r]));
    this.repos = roots.map(root => old.get(identity(root)) ?? new Repo(root));
    const preferred = this.active?.root ?? prefer;
    this.active = this.repos.find(r => preferred && identity(r.root) === identity(preferred)) ?? this.repos[0];
  }
  select(repo: Repo) { if (!this.repos.includes(repo)) throw new Error('This repository is no longer open.'); this.active = repo; }
  async write<T>(repo: Repo, job: () => Promise<T>): Promise<T> {
    if (this.active !== repo || !this.repos.includes(repo)) throw new Error('Select this repository again before writing.');
    const k = identity(repo.root);
    if (this.busy.has(k)) throw new Error('Another Branchwork write is running in this worktree. Wait for it to finish.');
    this.busy.add(k); try { return await job(); } finally { this.busy.delete(k); }
  }
}
