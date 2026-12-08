import { realpath } from 'node:fs/promises';
import * as path from 'node:path';
import { fields } from '../commit/repository';
import { assertOid, type Repo } from '../git';
import { identity, within } from '../workbench/roots';

export interface Worktree {
  path: string; head: string; branch: string; bare: boolean; locked: boolean; prunable: boolean;
}

/** Git's -z format keeps spaces, newlines and tabs in paths literal. A missing
 * record terminator or an unfamiliar checkout state is not an openable path. */
export function parseWorktrees(raw: Buffer): Worktree[] {
  const rows: Worktree[] = [], seen = new Set<string>(); let item: Worktree | undefined;
  let state = '', attributes = new Set<string>();
  const invalid = () => new Error('Unexpected or ambiguous Git worktree record. Reopen Worktrees or inspect it with Git.');
  for (const field of fields(raw)) {
    if (!item) {
      if (!field.startsWith('worktree ') || !path.isAbsolute(field.slice(9))) throw invalid();
      item = { path: field.slice(9), head: '', branch: '', bare: false, locked: false, prunable: false }; state = ''; attributes = new Set();
    } else if (!field) {
      const key = identity(item.path);
      if (seen.has(key) || !state || (item.bare ? !!item.head : !item.head)) throw invalid();
      seen.add(key); rows.push(item); item = undefined;
    } else {
      const space = field.indexOf(' '), key = space < 0 ? field : field.slice(0, space), value = space < 0 ? '' : field.slice(space + 1);
      if (attributes.has(key)) throw invalid(); attributes.add(key);
      if (key === 'HEAD') item.head = assertOid(value);
      else if (key === 'branch' || key === 'detached' || key === 'bare') {
        if (state || (key === 'branch' ? !value.startsWith('refs/heads/') || value.length === 11 : !!value)) throw invalid();
        state = key; item.branch = value; item.bare = key === 'bare';
      } else if (key === 'locked') item.locked = true;
      else if (key === 'prunable') item.prunable = true;
      else throw invalid();
    }
  }
  if (item) throw invalid();
  return rows;
}
export async function listWorktrees(repo: Repo): Promise<Worktree[]> {
  return parseWorktrees(await repo.runBytes(['worktree', 'list', '--porcelain', '-z'], { maxBytes: 2 << 20 }));
}
export async function verifyWorktree(repo: Repo, picked: Worktree): Promise<void> {
  const live = (await listWorktrees(repo)).find(w => w.path === picked.path);
  if (!live || live.head !== picked.head || live.branch !== picked.branch || live.bare !== picked.bare || live.prunable !== picked.prunable || live.locked !== picked.locked) {
    throw new Error('The selected worktree changed. Reopen Worktrees before acting.');
  }
}

/** Discovery supplies canonical repository roots. Merely appearing in a Git
 * worktree list grants no trust. Do not even stat an unrecognised path (UNC,
 * external drive, symlink, etc.). Open only the known, still-canonical root. */
export async function openableRoot(w: Worktree, known: readonly Repo[], folders: readonly string[]): Promise<string | undefined> {
  if (w.bare || w.prunable || !folders.length) return;
  const repo = known.find(r => identity(r.root) === identity(w.path));
  if (!repo || /^[/\\]{2}/.test(repo.root)) return;
  const root = await realpath(repo.root).catch(() => undefined);
  if (!root || identity(root) !== identity(repo.root)) return;
  for (const folder of folders) {
    const canonical = await realpath(folder).catch(() => undefined);
    if (canonical && within(canonical, root)) return root;
  }
  return undefined;
}
