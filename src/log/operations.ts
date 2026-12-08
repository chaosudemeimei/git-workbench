import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { assertOid, Repo } from '../git';
import { anchor, parents, pretty } from './history';
import type { Anchor } from './history';
import { checkTodo, shQuote, smallFile } from './editor';
import type { EditorData, Instruction } from './editor';
import { MAX_MESSAGE, MAX_PLAN, validStep } from './protocol';
import type { PlanItem, Recovery, Step } from './protocol';

export type Simple = { kind: 'checkout'; oid: string } | { kind: 'branch'; oid: string; name: string } | { kind: 'cherry-pick' | 'revert'; oid: string; mainline?: number } | { kind: 'reset'; oid: string; mode: 'soft' | 'mixed' | 'hard' };
export interface Plan { token: string; anchor: Anchor; base: string; commits: PlanItem[] }
export interface Outcome { paused: boolean; message: string }
interface Checkpoint { marker: string; head: string; onto: string; completed: number }
interface Pending { id: string; kind: 'rebase' | 'cherry-pick' | 'revert'; anchor: Anchor; target: string; base: string; editor: EditorData; checkpoint?: Checkpoint }
const markers = ['rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'sequencer', 'BISECT_START'] as const;
const random = () => randomBytes(16).toString('hex');
const rebaseConfig = ['-c', 'core.commentChar=#', '-c', 'rebase.instructionFormat=%s', '-c', 'rebase.abbreviateCommands=false', '-c', 'rebase.updateRefs=false', '-c', 'rebase.autoSquash=false', '-c', 'rebase.autoStash=false', '-c', 'commit.cleanup=verbatim'];
async function gitDir(repo: Repo): Promise<string> { return fs.realpath((await repo.run(['rev-parse', '--absolute-git-dir'])).trimEnd()); }
async function active(dir: string): Promise<string[]> {
  const found = await Promise.all(markers.map(async name => {
    try { await fs.lstat(path.join(dir, name)); return true; } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false; throw e; }
  }));
  return markers.filter((_, i) => found[i]);
}
function same(a: Anchor, b: Anchor): void {
  if (a.head !== b.head || a.branch !== b.branch) throw new Error('HEAD or the current branch changed. Refresh and review the operation again.');
}
async function guard(repo: Repo, expected: Anchor, named: boolean, clean: boolean): Promise<string> {
  if ((await repo.run(['rev-parse', '--is-inside-work-tree'])).trim() !== 'true') throw new Error('This operation requires a working tree.');
  same(expected, await anchor(repo));
  if (named && (!expected.head || !expected.branch.startsWith('refs/heads/'))) throw new Error('Check out a local branch before changing its history.');
  const dir = await gitDir(repo), busy = await active(dir);
  if (busy.length) throw new Error(`A Git operation is already in progress (${busy.join(', ')}).`);
  if (clean && (await repo.runBytes(['status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignore-submodules=none'])).length) throw new Error('A clean index and working tree (including untracked files) are required.');
  return dir;
}
export async function commitParents(repo: Repo, target: string): Promise<string[]> {
  if ((await repo.run(['cat-file', '-t', assertOid(target)])).trim() !== 'commit') throw new Error('Target must be a commit object.');
  const [id, ...rest] = (await repo.run(['rev-list', '--parents', '--max-count=1', target, '--'])).trim().split(' ');
  if (id !== target) throw new Error('Commit identity mismatch.');
  return rest.map(assertOid);
}
export async function prepareRebase(repo: Repo, selected: string, expected: Anchor): Promise<Plan> {
  assertOid(selected); await guard(repo, expected, true, true);
  if ((await repo.run(['rev-parse', '--is-shallow-repository'])).trim() !== 'false') throw new Error('Interactive rebase requires complete, non-shallow history.');
  const ancestry = (await repo.run(['rev-list', '--first-parent', `--max-count=${MAX_PLAN}`, expected.head, '--'])).trim().split('\n');
  const index = ancestry.indexOf(selected);
  if (index < 0) throw new Error(`Select a commit in the most recent ${MAX_PLAN} first-parent commits of the current branch.`);
  const source = ancestry.slice(0, index + 1).reverse();
  const raw = await repo.run(['log', ...pretty, '--first-parent', `--max-count=${source.length}`, '--reverse', '-z', '--format=%H%x00%P%x00%B', expected.head, '--'], { maxBytes: 8 << 20 });
  const f = raw.split('\0');
  if (f.pop() !== '' || f.length !== source.length * 3) throw new Error('Unexpected rebase range.');
  let base = ''; const commits: PlanItem[] = [];
  for (const [i, id] of source.entries()) {
    const ps = parents(f[i * 3 + 1]), message = f[i * 3 + 2];
    if (id !== f[i * 3] || ps.length > 1 || (i > 0 && ps[0] !== source[i - 1])) throw new Error('This editor rewrites only a linear range; it never flattens merges.');
    if (message.length > MAX_MESSAGE) throw new Error('A commit message exceeds the rebase editor limit.');
    if (!i) base = ps[0] || '';
    commits.push({ oid: assertOid(id), message });
  }
  return { token: random(), anchor: expected, base, commits };
}
export function instructions(plan: Plan, steps: Step[]): Instruction[] {
  if (!Array.isArray(steps) || !steps.length || steps.length > MAX_PLAN || steps.length !== plan.commits.length || !steps.every(validStep)) throw new Error('Invalid rebase steps.');
  const left = new Map(plan.commits.map(c => [c.oid, c.message]));
  let group: string | undefined;
  const rows = steps.map(s => {
    const original = left.get(s.oid);
    if (original === undefined || !left.delete(s.oid)) throw new Error('Every original commit must appear exactly once.');
    if (s.verb === 'pick' || s.verb === 'reword') group = s.verb === 'reword' ? (s.message!.replace(/\r\n/g, '\n').replace(/\n*$/, '') + '\n') : original;
    else if (s.verb === 'fixup' || s.verb === 'squash') {
      if (group === undefined) throw new Error('Fixup and Squash need a preceding kept commit in this plan.');
      if (s.verb === 'squash') group = group.replace(/\n+$/, '') + '\n\n' + original;
    }
    if ((group?.length ?? 0) > MAX_MESSAGE) throw new Error('Combined message exceeds the rebase editor limit.');
    return { oid: s.oid, verb: s.verb, result: group ?? '' };
  });
  if (group === undefined) throw new Error('Dropping the entire range is not supported.');
  return rows;
}
async function withEditor<T>(data: EditorData, run: (env: NodeJS.ProcessEnv) => Promise<T>): Promise<T> {
  const tmp = await fs.mkdtemp(path.join(await fs.realpath(tmpdir()), 'branchwork-log-'));
  const state = path.join(tmp, 'plan.json');
  try {
    await fs.writeFile(state, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
    const helper = `${shQuote(process.execPath)} ${shQuote(path.join(__dirname, 'editor.js'))}`;
    return await run({ BRANCHWORK_LOG_EDITOR: state, ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '', NODE_PATH: '', GIT_SEQUENCE_EDITOR: `${helper} sequence`, GIT_EDITOR: `${helper} message` });
  } finally {
    await fs.rm(state, { force: true }); await fs.rmdir(tmp);
  }
}

/** In-memory ownership is per worktree, not per visible view. After an extension-host
 * restart leave recovery to native Git rather than adopting untrusted sequencer state. */
export class LogOperations {
  private readonly pending = new Map<string, Pending>();
  private async verify(repo: Repo, p: Pending, justRan = false): Promise<Checkpoint> {
    const dir = await gitDir(repo), found = await active(dir);
    if (dir !== p.editor.gitDir) throw new Error('Worktree identity changed.');
    const marker = p.kind === 'rebase' ? 'rebase-merge' : p.kind === 'cherry-pick' ? 'CHERRY_PICK_HEAD' : 'REVERT_HEAD';
    if (!found.includes(marker) || found.some(m => m !== marker && !(p.kind === 'rebase' && m === 'CHERRY_PICK_HEAD'))) throw new Error('Different Git operation in progress.');
    const st = await fs.lstat(path.join(dir, marker), { bigint: true });
    if (st.isSymbolicLink() || (p.kind === 'rebase' ? !st.isDirectory() : !st.isFile())) throw new Error('Unexpected Git operation marker.');
    const actual = await anchor(repo);
    const now: Checkpoint = { marker: `${st.dev}:${st.ino}:${st.birthtimeNs}`, head: actual.head, onto: '', completed: 0 };
    if (p.kind === 'rebase') {
      const admin = path.join(dir, marker);
      // A linear plan never asks Git to update/delete other refs, autostash or use a custom strategy.
      const names = (await fs.readdir(admin)).map(n => n.toLowerCase());
      if (['autostash', 'update-refs', 'refs-to-delete', 'strategy', 'strategy_opts'].some(n => names.includes(n))) throw new Error('Unexpected extra rebase state. Inspect it with native Git.');
      const [origin, branch, onto, tip] = await Promise.all([smallFile(path.join(admin, 'orig-head')), smallFile(path.join(admin, 'head-name')), smallFile(path.join(admin, 'onto')), repo.run(['rev-parse', '--verify', p.anchor.branch])]);
      now.onto = assertOid(onto.trim());
      if (actual.branch || origin.trim() !== p.anchor.head || branch.replace(/\r?\n$/, '') !== p.anchor.branch || tip.trim() !== p.anchor.head || (p.base && now.onto !== p.base)) throw new Error('Rebase is no longer anchored to the confirmed branch and range.');
      now.completed = await checkTodo(p.editor);
    } else {
      if ((await smallFile(path.join(dir, marker))).trim() !== p.target) throw new Error('The single-commit sequencer state does not match the confirmed operation.');
      same(p.anchor, actual);
    }
    const saved = p.checkpoint;
    if (saved && (now.marker !== saved.marker || now.onto !== saved.onto || (justRan ? now.completed < saved.completed : now.head !== saved.head || now.completed !== saved.completed))) throw new Error('Paused Git state or HEAD changed outside Branchwork. Inspect it with native Git.');
    return now;
  }
  async status(repo: Repo): Promise<Recovery> {
    const found = await active(await gitDir(repo));
    if (!found.length) { this.pending.delete(repo.root); return { label: '' }; }
    const p = this.pending.get(repo.root);
    if (p) { try { await this.verify(repo, p); return { id: p.id, label: `Branchwork ${p.kind} paused. Resolve and stage conflicts before continuing.` }; } catch { /* Foreign or changed state: no executable recovery controls. */ } }
    return { label: `Git operation in progress (${found.join(', ')}). Inspect and finish it with native Git.` };
  }
  private async attempt(repo: Repo, p: Pending, args: string[], abort = false): Promise<Outcome> {
    let error: unknown;
    try { await withEditor(p.editor, env => repo.run(args, { env })); } catch (e) { error = e; }
    const found = await active(p.editor.gitDir);
    if (found.length) {
      try { p.checkpoint = await this.verify(repo, p, true); } catch (unverified) { throw new Error(`${error instanceof Error ? error.message + '\n' : ''}Operation state could not be verified: ${unverified instanceof Error ? unverified.message : 'inspect Git status'}`); }
      this.pending.set(repo.root, p);
      return { paused: true, message: `${p.kind} paused. ${error instanceof Error ? error.message : 'Inspect status and resolve conflicts.'}` };
    }
    this.pending.delete(repo.root);
    if (error) throw error;
    if (abort) same(p.anchor, await anchor(repo));
    return { paused: false, message: abort ? `${p.kind} aborted; original branch tip restored.` : `${p.kind} completed.` };
  }
  async execute(repo: Repo, expected: Anchor, op: Simple): Promise<Outcome> {
    const ps = await commitParents(repo, op.oid);
    const dir = await guard(repo, expected, op.kind !== 'checkout' && op.kind !== 'branch', op.kind !== 'branch');
    switch (op.kind) {
      case 'branch': {
        if (!op.name || op.name.length > 240 || op.name.startsWith('-') || op.name === 'HEAD' || op.name.includes('\0')) throw new Error('Invalid local branch name.');
        await repo.run(['check-ref-format', `refs/heads/${op.name}`]);
        await repo.run(['branch', '--', op.name, op.oid]); break;
      }
      case 'checkout': await repo.run(['checkout', '--no-overwrite-ignore', '--detach', op.oid]); break;
      case 'reset':
        if (!['soft', 'mixed', 'hard'].includes(op.mode)) throw new Error('Unknown reset mode.');
        await repo.run(['reset', `--${op.mode}`, op.oid, '--']); break;
      case 'cherry-pick': case 'revert': {
        if (ps.length > 1 ? (!Number.isInteger(op.mainline) || op.mainline! < 1 || op.mainline! > ps.length) : op.mainline !== undefined) throw new Error('Select a valid mainline parent for a merge commit.');
        const p: Pending = { kind: op.kind, id: random(), anchor: expected, target: op.oid, base: '', editor: { gitDir: dir, source: [], rows: [] } };
        return this.attempt(repo, p, [op.kind, '--no-edit', ...(op.mainline ? ['-m', String(op.mainline)] : []), op.oid]);
      }
      default: throw new Error('Unsupported commit operation.');
    }
    return { paused: false, message: `${op.kind} completed.` };
  }
  async rebase(repo: Repo, plan: Plan, steps: Step[]): Promise<Outcome> {
    const current = await prepareRebase(repo, plan.commits[0].oid, plan.anchor);
    if (current.base !== plan.base || current.commits.length !== plan.commits.length || current.commits.some((c, i) => c.oid !== plan.commits[i].oid)) throw new Error('Rebase range changed.');
    const data: EditorData = { gitDir: await gitDir(repo), source: current.commits.map(c => c.oid), rows: instructions(current, steps) };
    const p: Pending = { kind: 'rebase', id: random(), anchor: plan.anchor, target: current.commits[0].oid, base: current.base, editor: data };
    return this.attempt(repo, p, [...rebaseConfig, 'rebase', '--interactive', '--no-autosquash', '--no-autostash', '--no-rebase-merges', '--no-update-refs', '--reapply-cherry-picks', '--empty=ask', '--no-ff', ...(current.base ? [current.base] : ['--root'])]);
  }
  async recover(repo: Repo, id: string, mode: 'abort' | 'continue'): Promise<Outcome> {
    const p = this.pending.get(repo.root);
    if (!p || p.id !== id || (mode !== 'abort' && mode !== 'continue')) throw new Error('No matching Branchwork operation.');
    await this.verify(repo, p);
    if (mode === 'continue') {
      if ((await repo.runBytes(['ls-files', '--unmerged', '-z'])).length) throw new Error('Resolve and stage all conflicted paths before continuing.');
      if ((await repo.result(['diff', '--quiet', '--no-ext-diff', '--no-textconv', '--'], { accept: [1] })).code) throw new Error('Stage or set aside unstaged changes before continuing.');
    }
    return this.attempt(repo, p, [...(p.kind === 'rebase' ? rebaseConfig : []), p.kind, `--${mode}`], mode === 'abort');
  }
}
