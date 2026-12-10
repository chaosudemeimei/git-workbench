import { isUtf8 } from 'node:buffer';
import type { Repo } from '../git';
import { current, readBranches, recovery, selected, short, type Branch, type Branches } from './refs';
import { display, fetchTracking, sameUpstream, upstream } from './upstream';

export interface Approval { title: string; detail: string; button: string }
export interface Controls {
  guard(): void; // Active repository and unsaved editors, including after waiting for the writer.
  confirm(p: Approval): Promise<boolean>;
  write(repo: Repo, job: () => Promise<void>): Promise<void>;
  refresh(): void;
}
export type Action = { kind: 'create'; name: string } | { kind: 'switch' | 'merge' | 'rebase'; ref: string };

function sameCheckout(s: Branches, live: Branches): void {
  if (live.operation) throw new Error(recovery(live.operation));
  if (s.repo !== live.repo || s.head !== live.head || s.branch !== live.branch) throw new Error('Repository, HEAD or current branch changed. Reopen Branches and review the new state.');
}
/** Refs and index flags only. Local changes are allowed and handled by {@link planLocal}. */
async function checkState(s: Branches, target?: Branch): Promise<Branches> {
  const [live, index] = await Promise.all([readBranches(s.repo), s.repo.runBytes(['ls-files', '--cached', '--sparse', '-v', '-z'])]);
  sameCheckout(s, live);
  if (target && !live.refs.some(b => b.ref === target.ref && b.oid === target.oid)) throw new Error('Selected branch changed or disappeared. Reopen Branches and review its new tip.');
  // Porcelain intentionally hides edits under these index flags. Do not clear the user's flags to inspect them.
  if (index.toString('latin1').split('\0').some(record => /^[a-zS] /.test(record))) throw new Error('Cannot verify local changes with assume-unchanged or skip-worktree index entries. Inspect them with native Git.');
  return live;
}

const preview = (paths: string[]) => paths.slice(0, 8).map(display).join(', ') + (paths.length > 8 ? `, … (${paths.length} files)` : '');
/** Paths are compared case-insensitively except on Linux, like the rest of this module. */
const key = (p: string) => process.platform === 'linux' ? p : p.toLowerCase();
interface LocalChanges { tracked: string[]; staged: boolean; untracked: string[] }
/** Tracked (staged or unstaged) and untracked changes. Untracked directories end with '/'. */
async function localChanges(repo: Repo): Promise<LocalChanges> {
  const raw = await repo.runBytes(['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignore-submodules=none'], { maxBytes: 8 << 20 });
  if (!isUtf8(raw)) throw new Error('Cannot safely check local changes with non-UTF-8 paths. Inspect them with native Git.');
  const tokens = raw.toString('utf8').split('\0'), out: LocalChanges = { tracked: [], staged: false, untracked: [] };
  for (let i = 0; i < tokens.length; i++) {
    const record = tokens[i]; if (!record) continue;
    const xy = record.slice(0, 2), file = record.slice(3);
    if (xy === '??') { out.untracked.push(file); continue; }
    if (xy === '!!') continue;
    out.tracked.push(file); if (xy[0] !== ' ') out.staged = true;
    if (/[RC]/.test(xy) && tokens[i + 1]) out.tracked.push(tokens[++i]); // the original path of a rename or copy
  }
  return out;
}
/** Paths of `local` that equal, contain or lie inside a path of `incoming` (a file can replace a directory). Linear time. */
export function overlapping(local: string[], incoming: string[]): string[] {
  const norm = (p: string) => key(p).replace(/\/$/, '');
  const parents = (p: string) => { const out: string[] = []; for (let i = p.lastIndexOf('/'); i > 0; i = p.lastIndexOf('/', i - 1)) out.push(p.slice(0, i)); return out; };
  const exact = new Set<string>(), ancestors = new Set<string>();
  for (const q of incoming.map(norm)) { exact.add(q); for (const a of parents(q)) ancestors.add(a); }
  return local.filter(raw => { const p = norm(raw); return exact.has(p) || ancestors.has(p) || parents(p).some(a => exact.has(a)); });
}
type Kind = 'fast-forward' | 'merge' | 'rebase' | 'switch' | 'create';
interface LocalPlan { autostash: boolean; local: number; overlap: string[]; note: string }
/**
 * Decide how to treat local changes, like IntelliJ IDEA's "Update Project":
 * - changes in files the operation does not touch stay exactly where they are (staging included);
 * - tracked changes in files the operation does touch are stashed first and re-applied afterwards (Git `--autostash`);
 * - untracked files the operation would create are never overwritten: stop before changing anything.
 * Git itself performs the same checks atomically, so these are early, readable explanations, not the only guard.
 */
async function planLocal(s: Branches, target: Branch | undefined, kind: Kind): Promise<LocalPlan> {
  const local = await localChanges(s.repo), count = local.tracked.length + local.untracked.length;
  if (!count || kind === 'create' || !target || !s.head) return { autostash: false, local: count, overlap: [], note: count ? `${count} local change(s) stay as they are.` : '' };
  const options = ['--name-only', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', '-z'];
  const reads = [s.repo.runBytes(['diff', ...options, kind === 'merge' ? `${s.head}...${target.oid}` : s.head, ...(kind === 'merge' ? [] : [target.oid]), '--'], { maxBytes: 8 << 20 })];
  if (kind === 'rebase') reads.push(s.repo.runBytes(['log', '--format=', '--no-notes', '--diff-merges=first-parent', ...options, `${target.oid}..${s.head}`, '--'], { maxBytes: 8 << 20 }));
  const incoming = (await Promise.all(reads)).flatMap(nulPaths);
  const blocked = overlapping(local.untracked, incoming);
  if (blocked.length) throw new Error(`Stopped before changing anything: untracked file(s) would be overwritten by the incoming changes: ${preview(blocked)}. Move, rename or commit them, then try again.`);
  const overlap = overlapping(local.tracked, incoming);
  if (kind === 'switch' && overlap.length) throw new Error(`Stopped before changing anything: switching would overwrite your local changes in ${preview(overlap)}. Commit, shelve or stash them first; unrelated changes can stay.`);
  // A merge commit must not absorb staged work, and a rebase replays onto a clean tree: Git requires both to start clean.
  const autostash = kind !== 'switch' && (overlap.length > 0 || (kind === 'merge' && local.staged) || (kind === 'rebase' && local.tracked.length > 0));
  const note = autostash
    ? `${local.tracked.length} local change(s)${overlap.length ? `, including ${preview(overlap)},` : ''} will be stashed, then re-applied after the ${kind} (Git --autostash). If re-applying conflicts, your changes stay safe in the stash list.`
    : `${count} local change(s) are in files this ${kind} does not touch and stay as they are.`;
  return { autostash, local: count, overlap, note };
}
const stashCount = async (repo: Repo) => (await repo.run(['stash', 'list', '--format=%H'], { maxBytes: 1 << 20 })).split('\n').filter(Boolean).length;
/** Run a Git write that may use --autostash and explain an autostash that could not be re-applied. */
async function withAutostash(repo: Repo, plan: LocalPlan, run: () => Promise<unknown>): Promise<string> {
  if (!plan.autostash) { await run(); return ''; }
  const before = await stashCount(repo);
  let kept = false;
  try { await run(); }
  finally {
    // Git keeps the stash entry when re-applying conflicts, and reports success for the update itself.
    kept = await stashCount(repo).then(n => n > before, () => false);
  }
  return kept ? ' Your local changes conflicted with the update and were kept in the stash (stash@{0}). Open Git → Git Stashes… to apply them after resolving.' : ' Your local changes were re-applied.';
}
/** Never hold the host write lock while a confirmation is on screen. A queued
 * writer may have changed either ref (or the worktree) before this job starts. */
async function confirmed(s: Branches, ui: Controls, prompt: Approval, verify: () => Promise<void>, run: () => Promise<unknown>): Promise<boolean> {
  ui.guard(); await verify(); ui.guard();
  if (!await ui.confirm({ ...prompt, detail: `${display(s.repo.root)}\n${prompt.detail}` })) return false;
  try {
    await ui.write(s.repo, async () => { ui.guard(); await verify(); ui.guard(); await run(); });
    return true;
  } finally { ui.refresh(); } // Includes hook failures, merge conflicts and a partially completed rebase.
}
function named(s: Branches): Branch {
  if (s.operation) throw new Error(recovery(s.operation));
  if (!s.head || !s.branch.startsWith('refs/heads/')) throw new Error('Check out a local branch with an initial commit first.');
  return selected(s, s.branch);
}
async function branchName(repo: Repo, value: string): Promise<void> {
  if (!value || value.length > 240 || value.startsWith('-') || value === 'HEAD' || value === '@' || value.includes('@{') || value.includes('\0')) throw new Error('Invalid local branch name. Enter a literal name, not a revision or an option.');
  const result = await repo.result(['check-ref-format', '--branch', value], { accept: [1, 128] });
  if (result.code || result.stdout.toString('utf8').replace(/\r?\n$/, '') !== value) throw new Error('Invalid local branch name.');
}
function merge(s: Branches, target: Branch, ffOnly: boolean, autostash = false): Promise<string> {
  // --config-env (unlike -c key=value) supports literal '=' inside a branch name.
  // Ignore per-branch mergeOptions; never bypass hooks or accept extra heads/strategies.
  return s.repo.run([`--config-env=branch.${current(s)}.mergeOptions=BRANCHWORK_MERGE_DEFAULTS`, '-c', 'submodule.recurse=false', 'merge', ffOnly ? '--ff-only' : '--ff', '--no-edit', autostash ? '--autostash' : '--no-autostash', '--no-overwrite-ignore', '--verify',
    ...(ffOnly ? [] : ['-m', `Merge ${target.ref} into ${s.branch}`]), '--', target.oid], { env: { BRANCHWORK_MERGE_DEFAULTS: '--verify' } });
}
function nulPaths(bytes: Buffer): string[] {
  if (!isUtf8(bytes)) throw new Error('Cannot safely check non-UTF-8 paths for ignored-file collisions.');
  return bytes.toString('utf8').split('\0').filter(Boolean).map(p => process.platform === 'linux' ? p : p.toLowerCase());
}
/** A divergent merge need not obey --no-overwrite-ignore; a rebase can also
 * overwrite an ignored path during an intermediate replay. Preflight both. */
async function protectIgnored(s: Branches, target: Branch, replay: boolean): Promise<void> {
  const ignored = nulPaths(await s.repo.runBytes(['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z']));
  if (!ignored.length) return;
  const options = ['--name-only', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', '-z'];
  const paths = [s.repo.runBytes(['diff', ...options, s.head, target.oid, '--'])];
  if (replay) paths.push(s.repo.runBytes(['log', '--format=', '--no-notes', '--no-show-signature', '--diff-merges=first-parent', ...options, `${target.oid}..${s.head}`, '--']));
  const names = new Set((await Promise.all(paths)).flatMap(nulPaths));
  // A tracked file can replace an ignored directory and vice versa. Grouped
  // ignored directories avoid enumerating e.g. every file under node_modules.
  const roots = new Set(ignored.map(p => p.replace(/\/$/, '')));
  const overlaps = (name: string, paths: Set<string>) => {
    for (let p = name; p; p = p.slice(0, Math.max(0, p.lastIndexOf('/')))) if (paths.has(p)) return true;
    return false;
  };
  if ([...names].some(p => overlaps(p, roots)) || [...roots].some(p => overlaps(p, names))) throw new Error('This operation could overwrite an ignored file or directory. Move it to safety and try again.');
}
/** The approved plan must still hold inside the write gate; a newly overlapping edit needs a fresh approval. */
function samePlan(approved: LocalPlan, live: LocalPlan): void {
  if (approved.autostash !== live.autostash) throw new Error('Your local changes changed while the confirmation was open. Review the operation again.');
}
const withNote = (detail: string, plan: LocalPlan) => plan.note ? `${detail}\n\n${plan.note}` : detail;

export async function changeBranch(s: Branches, action: Action, ui: Controls): Promise<string | undefined> {
  if (s.operation) throw new Error(recovery(s.operation));
  const repo = s.repo, at = `${current(s)}${s.head ? ` @ ${short(s.head)}` : ''}`;
  if (action.kind === 'create') {
    if (!s.head) throw new Error('Make an initial commit before creating a branch from HEAD.');
    await branchName(repo, action.name);
    const check = async () => {
      const live = await checkState(s);
      if (live.refs.some(b => b.ref === `refs/heads/${action.name}`)) throw new Error('A local branch with that name already exists.');
    };
    // A new branch at HEAD never changes files, so local changes always come along.
    if (await confirmed(s, ui, { title: `Create and switch to ${action.name}?`, detail: `Create a new local branch at ${at}. No existing branch will be reset. Local changes come along unchanged.`, button: 'Create and Switch' }, check,
      () => repo.run(['switch', '--no-track', '--no-recurse-submodules', '--no-overwrite-ignore', '-c', action.name, '--', s.head]))) return `Switched to new local branch ${action.name}.`;
    return;
  }
  const target = selected(s, action.ref), dest = `${target.ref} @ ${short(target.oid)}`;
  if (target.ref === s.branch) throw new Error('Select a branch other than the current branch.');
  const kind: Kind = action.kind;
  if (kind !== 'switch') named(s); // merge and rebase need a checked-out local branch before any diff is read
  let plan = await planLocal(s, target, kind);
  let prompt: Approval, run: () => Promise<string>, extra: (() => Promise<void>) | undefined;
  switch (action.kind) {
    case 'switch':
      if (target.kind !== 'local') throw new Error('Switch requires an advertised local branch. Remote-tracking refs are not local checkouts.');
      await branchName(repo, target.name);
      extra = async () => {
        const full = await repo.run(['-c', 'core.warnAmbiguousRefs=true', 'rev-parse', '--symbolic-full-name', '--verify', '--end-of-options', target.name], { accept: [1, 128] });
        if (full.replace(/\r?\n$/, '') !== target.ref) throw new Error('Selected branch changed, disappeared, or has an ambiguous short name.');
        if (s.head) await protectIgnored(s, target, false); // explain before asking, not after Git refuses
      };
      prompt = { title: `Switch to ${target.name}?`, detail: withNote(`Leave ${at} and check out ${dest}.${s.branch ? '' : ' Create a branch first if you want to retain your detached commits.'}`, plan), button: 'Switch Branch' };
      run = () => repo.run(['switch', '--no-guess', '--no-overwrite-ignore', '--no-recurse-submodules', '--', target.name]); break;
    case 'merge':
      named(s); extra = () => protectIgnored(s, target, false);
      prompt = { title: `Merge ${target.name} into ${current(s)}?`, detail: withNote(`${at}\nMerge ${dest}. Git may fast-forward, create a merge commit, or pause for conflicts. No push.`, plan), button: 'Merge' };
      run = () => merge(s, target, false, plan.autostash); break;
    case 'rebase':
      named(s); extra = () => protectIgnored(s, target, true);
      prompt = { title: `Rebase ${current(s)} onto ${target.name}?`, detail: withNote(`Replay commits from ${at} onto ${dest}. This rewrites local commit IDs and may pause for conflicts. Do not rewrite shared history without coordinating. No push.`, plan), button: 'Rebase' };
      run = () => repo.run(['-c', 'submodule.recurse=false', 'rebase', '--merge', '--rebase-merges', plan.autostash ? '--autostash' : '--no-autostash', '--no-update-refs', '--no-autosquash', '--no-fork-point', '--verify', '--', target.oid]); break;
    default: throw new Error('Unsupported branch operation.');
  }
  const approved = plan;
  const check = async () => { if (extra) await extra(); await checkState(s, target); const live = await planLocal(s, target, kind); samePlan(approved, live); plan = live; };
  let note = '';
  if (await confirmed(s, ui, prompt, check, async () => { note = await withAutostash(repo, plan, run); })) return `${prompt.button} completed in ${repo.root}.${note}`;
}

const ancestor = async (repo: Repo, a: string, b: string) => (await repo.result(['merge-base', '--is-ancestor', a, b], { accept: [1] })).code === 0;

export async function updateProject(s: Branches, ui: Controls, mode: 'update' | 'pull' = 'update'): Promise<string | undefined> {
  ui.guard(); const repo = s.repo, u = await upstream(s, mode === 'pull' ? 'fetch' : 'update');
  const verify = async (tip: Branch) => {
    const live = await checkState(s, tip);
    sameUpstream(u, await upstream(live, mode === 'pull' ? 'fetch' : 'update'));
  };
  const fetch = u.remote !== '.';
  let tip = u.target;
  if (fetch && !await confirmed(s, ui, { title: `Fetch the upstream for ${display(current(s))}?`, detail: `Fetch only ${display(u.source)} from ${display(u.remote)} into ${display(u.ref)}. This updates the remote-tracking ref, not the checked-out branch. Any fast-forward needs separate approval. No push.`, button: 'Fetch Upstream' },
    () => verify(u.target), async () => { tip = await fetchTracking(repo, u); })) return;
  // Fetch is a separate transaction. Only its exact reported result can become
  // the target, even if another client updates the tracking ref just afterwards.
  ui.guard(); await verify(tip); ui.guard();
  const name = display(current(s)), ref = display(tip.ref);
  if (s.head === tip.oid || await ancestor(repo, tip.oid, s.head)) return `${name} already contains ${ref} @ ${short(tip.oid)}. Local branch unchanged.`;
  if (!await ancestor(repo, s.head, tip.oid)) throw new Error('Update stopped: the branches have diverged. A fast-forward is not possible. The local branch was not moved. Use Git → Merge into Current… or Rebase Current onto… with the upstream branch.');
  const approved = await planLocal(s, tip, 'fast-forward');
  let plan = approved, note = '';
  const prompt = { title: `Fast-forward ${name} to ${short(tip.oid)}?`, detail: withNote(`${display(s.branch)} @ ${short(s.head)} → ${ref} @ ${short(tip.oid)}\nUpdate to that commit. No merge commit, rebase, or push.`, approved), button: 'Fast-Forward' };
  const check = async () => { await protectIgnored(s, tip, false); await verify(tip); const live = await planLocal(s, tip, 'fast-forward'); samePlan(approved, live); plan = live; };
  if (await confirmed(s, ui, prompt, check, async () => { note = await withAutostash(repo, plan, () => merge(s, tip, true, plan.autostash)); })) return `Fast-forwarded ${name} to ${short(tip.oid)}.${note}`;
  return fetch ? `Upstream fetched. ${name} was not moved.` : undefined;
}
