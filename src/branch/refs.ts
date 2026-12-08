import { isUtf8 } from 'node:buffer';
import { lstat } from 'node:fs/promises';
import * as path from 'node:path';
import { assertOid, type Repo } from '../git';
import type { Host } from '../host';
import { anchor, type Anchor } from '../log/history';

export interface Upstream { ref: string; remote: string; source: string }
export interface Branch { ref: string; name: string; kind: 'local' | 'remote'; oid: string; upstream?: Upstream }
export interface Branches extends Anchor { repo: Repo; refs: Branch[]; operation?: Operation }
const heads = 'refs/heads/', remotes = 'refs/remotes/';
const markers = ['rebase-apply/applying', 'rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'sequencer', 'BISECT_START'] as const;
const operations = ['am', 'rebase', 'rebase', 'merge', 'cherry-pick', 'revert', 'sequencer', 'bisect'] as const;
export type Operation = typeof operations[number];

export async function inProgress(repo: Repo): Promise<Operation | undefined> {
  // The administrative directory belongs to this worktree, not necessarily <root>/.git.
  const dir = (await repo.run(['rev-parse', '--absolute-git-dir'])).replace(/\r?\n$/, '');
  const found = await Promise.all(markers.map(async marker => {
    try { await lstat(path.join(dir, marker)); return true; }
    catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false; throw e; }
  }));
  return operations[found.indexOf(true)];
}
export function recovery(operation: Operation): string {
  const intro = `A Git ${operation} is in progress. Run git status in this repository.`;
  if (operation === 'bisect') return `${intro} Finish the bisect before changing branches.`;
  if (operation === 'sequencer') return `${intro} Finish the active operation using the instructions from Git.`;
  return `${intro} Use Resolve Conflicts to resolve and stage files, then run git ${operation} --continue. To cancel instead, inspect your work before git ${operation} --abort; abort can discard resolutions.`;
}
export async function readBranches(repo: Repo): Promise<Branches> {
  const format = '%(refname)%00%(objectname)%00%(objecttype)%00%(symref)%00%(upstream)%00%(upstream:remotename)%00%(upstream:remoteref)';
  const [at, raw, operation] = await Promise.all([anchor(repo), repo.runBytes(['for-each-ref', '--sort=refname', `--format=${format}`, heads, remotes], { maxBytes: 2 << 20 }), inProgress(repo)]);
  if (!isUtf8(raw)) throw new Error('Branch names must be UTF-8 to use the branch picker.');
  const refs: Branch[] = [];
  for (const line of raw.toString('utf8').split('\n')) {
    if (!line) continue;
    const [ref, id, type, symref, tracking, remote, source] = line.split('\0');
    if (symref || type !== 'commit') continue; // In particular, origin/HEAD is an alias, not a branch to operate on.
    const local = ref.startsWith(heads);
    if (!local && !ref.startsWith(remotes)) throw new Error('Unexpected Git branch namespace.');
    refs.push({ ref, name: ref.slice(local ? heads.length : remotes.length), kind: local ? 'local' : 'remote', oid: assertOid(id),
      upstream: tracking ? { ref: tracking, remote, source } : undefined });
  }
  if (at.head && at.branch && !refs.some(b => b.ref === at.branch && b.oid === at.head)) throw new Error('Current branch changed or is not a local branch. Reopen Branches.');
  return { ...at, repo, refs, operation };
}
export function pinRepository(host: Pick<Host, 'repo' | 'onDidChange'>, repo: Repo) {
  let changed = false;
  const sub = host.onDidChange(() => { if (host.repo !== repo) changed = true; });
  const active = () => !changed && host.repo === repo;
  return { active, check: () => { if (!active()) throw new Error('The active repository changed. Reopen the command in the intended repository.'); }, dispose: () => sub.dispose() };
}
export function selected(s: Branches, ref: string): Branch {
  const branch = s.refs.find(b => b.ref === ref);
  if (!branch) throw new Error('Select an advertised local or remote-tracking branch from this repository.');
  return branch;
}
export const short = (oid: string) => oid.slice(0, 12);
export const current = (a: Anchor) => a.branch ? a.branch.slice(heads.length) + (a.head ? '' : ' (unborn)') : `detached HEAD ${short(a.head)}`;
