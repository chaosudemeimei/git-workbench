import { assertOid, type Repo } from '../git';
import type { Controls } from './operations';
import { readBranches, short, type Branches } from './refs';
import { display, fetchTracking, sameUpstream, upstream, type Binding } from './upstream';

export interface PushRequest { root: string; oid: string }
/** A malformed/missing composer argument is never interpreted as a standalone push. */
export function pushRequest(args: readonly unknown[]): PushRequest | undefined {
  if (!args.length) return;
  const [root, oid] = args;
  if (args.length !== 2 || typeof root !== 'string' || !root || typeof oid !== 'string') throw new Error('Push after commit requires the original repository and the full successful commit ID.');
  return { root, oid: assertOid(oid) };
}
function expectCommit(s: Branches, expected?: PushRequest): void {
  if (!expected) return;
  if (expected.root !== s.repo.root || expected.oid !== s.head) throw new Error('The repository or committed tip changed. Nothing was pushed. Open Push in the intended checkout.');
  // A (root, oid) handoff carries no branch name. Do not resolve a tie by picking today's branch.
  if (s.refs.filter(b => b.kind === 'local' && b.oid === expected.oid).length !== 1) throw new Error('The committed tip does not identify one local branch. Open Push on the intended branch and review it explicitly.');
}
async function recheck(s: Branches, u: Binding, mode: 'push' | 'fetch', ui: Controls, expected?: PushRequest): Promise<void> {
  ui.guard(); const live = await readBranches(s.repo);
  if (live.branch !== s.branch || live.head !== s.head) throw new Error('The local branch or its tip changed. Review the operation again.');
  expectCommit(live, expected);
  const v = await upstream(live, mode); sameUpstream(u, v);
  if (v.target.oid !== u.target.oid) throw new Error('The upstream tracking tip changed. Review the operation again.');
  ui.guard();
}
/** Fetch only the direct tracking ref. No checkout, clean-worktree requirement, or implicit pull. */
export async function fetchUpstream(s: Branches, ui: Controls): Promise<string | undefined> {
  ui.guard(); const u = await upstream(s, 'fetch'); ui.guard();
  if (!await ui.confirm({ title: `Fetch ${display(u.remote)} / ${display(u.source.slice('refs/heads/'.length))}?`, button: 'Fetch Upstream',
    detail: `${display(s.repo.root)}\n${display(s.branch)} @ ${short(s.head)}\nFetch only ${display(u.source)} from ${display(u.remote)} into ${display(u.ref)}. The local branch, index and working files will not move.` })) return;
  let oid = u.target.oid;
  try { await ui.write(s.repo, async () => { await recheck(s, u, 'fetch', ui); oid = (await fetchTracking(s.repo, u)).oid; }); }
  finally { ui.refresh(); }
  return `Fetched ${display(u.ref)} @ ${short(oid)}. Local branch unchanged.`;
}

async function advertised(repo: Repo, u: Binding): Promise<void> {
  // Do not fetch, create a branch, or present a cached tracking tip as the server's tip.
  const result = await repo.result(['ls-remote', '--symref', '--refs', '--exit-code', '--', u.remote, u.source], { accept: [2], maxBytes: 65536 }).catch(() => {
    throw new Error('Could not read the upstream branch. Check remote access and Git credentials. Nothing was pushed.');
  });
  if (result.code === 2) throw new Error('The upstream branch does not exist on the remote. Push will not create it. Check the configured destination with Git.');
  if (result.stdout.toString('utf8').replace(/\r?\n$/, '') !== `${u.target.oid}\t${u.source}`) throw new Error('The remote branch no longer matches its tracking ref. Run Fetch and review the outgoing commits again.');
}
const previewLimit = 100;
async function outgoing(s: Branches, u: Binding): Promise<string[]> {
  const base = u.target.oid;
  if (s.head === base) return [];
  const local = { env: { GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' }, maxBytes: 16384 };
  const git = ['--no-replace-objects'];
  const ff = await s.repo.result([...git, 'merge-base', '--is-ancestor', base, s.head], { ...local, accept: [1] });
  if (ff.code) throw new Error('The upstream is ahead or the branches have diverged. Fetch and compare them first. Push will not force or overwrite remote history.');
  const raw = await s.repo.run([...git, 'rev-list', '--topo-order', `--max-count=${previewLimit + 1}`, `${base}..${s.head}`, '--'], local);
  const commits = raw.trimEnd().split('\n').map(assertOid);
  if (commits.length > previewLimit) throw new Error(`More than ${previewLimit} outgoing commits. Review the full range and push with Git; Branchwork will not ask you to approve an incomplete list.`);
  return commits;
}
export interface PushReport { pushed: boolean; message: string }
export async function pushUpstream(s: Branches, ui: Controls, expected?: PushRequest): Promise<PushReport | undefined> {
  ui.guard(); expectCommit(s, expected);
  const u = await upstream(s, 'push'); ui.guard();
  await advertised(s.repo, u);
  const commits = await outgoing(s, u); ui.guard();
  const destination = `${display(u.remote)} / ${display(u.source.slice('refs/heads/'.length))}`;
  const unchanged = { pushed: false, message: `Nothing to push: ${destination} already points to ${short(s.head)}.` };
  if (!commits.length) return unchanged;
  // Use IDs, not arbitrary subjects, URLs or transport output, in a credential-safe modal.
  const rows: string[] = [];
  for (let i = 0; i < commits.length; i += 4) rows.push(commits.slice(i, i + 4).map(short).join('   '));
  const approved = await ui.confirm({ title: `Push to ${destination}?`, button: 'Push', detail: [display(s.repo.root),
    `Local: ${display(s.branch)} @ ${short(s.head)}`, `Remote: ${display(u.remote)} · ${display(u.source)} @ ${short(u.target.oid)}`,
    `Outgoing: ${commits.length} commit${commits.length === 1 ? '' : 's'} (newest first)`, ...rows,
    'Only this branch will be pushed. No force, tags or submodule pushes. Git hooks run normally.'
  ].join('\n') });
  if (!approved) return;
  let pushed = false;
  try {
    await ui.write(s.repo, async () => {
      await recheck(s, u, 'push', ui, expected); await advertised(s.repo, u);
      // The remote read can block. Re-pin the local state after it, immediately before the write.
      await recheck(s, u, 'push', ui, expected);
      // Never push HEAD, a configurable default refspec, or a '+' refspec. The immutable source
      // also bounds the write if another Git client advances the local branch during transport.
      // The peel expression cannot be the name of a ref, even if a branch or tag is named after the OID.
      const output = await s.repo.run(['--no-replace-objects', '-c', 'push.pushOption=', 'push', '--porcelain', '--no-progress', '--no-follow-tags', '--recurse-submodules=no', '--verify', '--', u.remote, `${s.head}^{commit}:${u.source}`], { maxBytes: 65536 }).catch(() => {
        throw new Error('Push was rejected or did not complete. Check branch protection, Git hooks and remote access. Fetch and review before retrying; no force push was attempted.');
      });
      const records = output.split(/\r?\n/).filter(line => /^[ =*+!-]\t/.test(line)).map(line => line.split('\t'));
      if (records.length !== 1 || ![' ', '='].includes(records[0][0]) || records[0][1]?.split(':')[1] !== u.source) throw new Error('Git did not report the reviewed single-branch fast-forward. Inspect the remote branch before retrying.');
      pushed = records[0][0] === ' ';
    });
  } finally { ui.refresh(); }
  return pushed ? { pushed, message: `Pushed ${short(s.head)} to ${destination}.` } : unchanged;
}
