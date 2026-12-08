import { assertOid, type Repo } from '../git';
import type { Anchor } from '../log/history';

export interface BranchStatus extends Anchor {
  upstream?: string;
  counts?: { ahead: number; behind: number; limited: boolean };
}
const limit = 1000;
/** Read only the active ref and a bounded slice of its local tracking graph. A partial
 * clone must not contact its promisor on activation. Missing/slow history is not 0/0. */
export async function branchStatus(repo: Repo): Promise<BranchStatus> {
  const read = (args: string[], accept: number[] = []) => repo.run(['--no-optional-locks', '--no-replace-objects', ...args], {
    accept, maxBytes: 8192, timeoutMs: 3000, env: { GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' }
  });
  const branch = (await read(['symbolic-ref', '--quiet', 'HEAD'], [1])).replace(/\r?\n$/, '');
  if (!branch) return { branch, head: assertOid((await read(['rev-parse', '--verify', 'HEAD^{commit}'])).trim()) };
  if (!branch.startsWith('refs/heads/')) throw new Error('Unsupported HEAD namespace.');
  const row = await read(['for-each-ref', '--count=1', '--format=%(refname)%00%(objectname)%00%(upstream)', '--', branch]);
  const [name, oid, upstream] = row.replace(/\r?\n$/, '').split('\0');
  if (name !== branch) return { branch, head: '' }; // Unborn (the filter could also match a child ref).
  const state: BranchStatus = { branch, head: assertOid(oid), upstream: upstream || undefined };
  if (upstream && (upstream.startsWith('refs/remotes/') || upstream.startsWith('refs/heads/'))) {
    const raw = await read(['rev-list', '--left-right', '--count', `--max-count=${limit + 1}`, `${oid}...${upstream}`, '--']).catch(() => '');
    const match = /^(\d+)\s+(\d+)$/.exec(raw.trim());
    if (match) { const ahead = Number(match[1]), behind = Number(match[2]); state.counts = { ahead, behind, limited: ahead + behind > limit }; }
  }
  return state;
}
