import * as path from 'node:path';
import { assertOid, type Repo } from '../git';
import type { Host } from '../host';
import type { Changelists } from './changelists';
import { buildLayout, type CheckedPaths, type FileNode, type LayoutNode, type LayoutPreference, type LayoutScope } from './layout';
import { fields, type Change } from './repository';

const local = { GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' };
export const statusLimit = 10000;
/** Fail closed on a partial inventory. In particular, never prune checks using truncated status output. */
export async function boundedStatus(repo: Repo, env?: NodeJS.ProcessEnv): Promise<Change[]> {
  const bytes = await repo.runBytes(['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--find-renames', '--untracked-files=all', '--ignore-submodules=none'],
    { maxBytes: 2 << 20, timeoutMs: 15000, env: { ...local, ...env } });
  const tokens = fields(bytes), rows: Change[] = [];
  for (let i = 0; i < tokens.length; i++) {
    if (rows.length === statusLimit) throw new Error(`More than ${statusLimit} changes in this worktree. Narrow the worktree changes in Git before using this view.`);
    const record = tokens[i], xy = record.slice(0, 2), renamed = /[RC]/.test(xy);
    if (record[2] !== ' ' || record.length < 4 || (renamed && !tokens[i + 1])) throw new Error('Incomplete Git status record.');
    rows.push({ xy, path: record.slice(3), from: renamed ? tokens[++i] : undefined });
  }
  return rows;
}

/** A ref lookup, not another status/diff. Collapsed worktrees need names but never file inventories. */
export async function branchLabel(repo: Repo): Promise<string> {
  const options = { accept: [1], env: local, maxBytes: 8192, timeoutMs: 5000 };
  const ref = await repo.result(['symbolic-ref', '--quiet', 'HEAD'], options);
  const head = await repo.result(['rev-parse', '--verify', '-q', 'HEAD'], options);
  const oid = head.code ? undefined : assertOid(head.stdout.toString().trim());
  if (!ref.code) {
    const branch = ref.stdout.toString().trimEnd().replace(/^refs\/heads\//, '');
    return oid ? branch : `${branch} (unborn)`;
  }
  if (!oid) throw new Error('HEAD is neither a branch nor a detached commit.');
  return `Detached HEAD @ ${oid.slice(0, 12)}`;
}

export const isUntracked = (row: Change) => row.xy === '??';
export const canRevert = (row: Change) => row.from === undefined && /^[ MA][MD]$/.test(row.xy);
export const sameChange = (a: Change, b: Change) => a.path === b.path && a.from === b.from && a.xy === b.xy;
export function statusAppearance(xy: string) {
  const names: Record<string, string> = { A: 'added', M: 'modified', D: 'deleted', R: 'renamed', T: 'type changed', U: 'unmerged', C: 'copied' };
  const sides = [xy[0] !== ' ' && `Index: ${names[xy[0]] ?? xy[0]}`, xy[1] !== ' ' && `Worktree: ${names[xy[1]] ?? xy[1]}`].filter(Boolean).join('; ');
  if (xy === '??') return { badge: '?', text: 'Untracked', icon: 'question', color: 'charts.red' };
  if (xy.includes('U') || xy === 'AA' || xy === 'DD') return { badge: '!', text: `Conflict (${xy}); ${sides}`, icon: 'warning', color: 'editorError.foreground' };
  const tags: Record<string, [string, string]> = { M: ['diff-modified', 'charts.blue'], A: ['diff-added', 'charts.green'],
    D: ['diff-removed', 'descriptionForeground'], R: ['diff-renamed', 'charts.purple'], C: ['files', 'charts.purple'], T: ['diff-modified', 'charts.orange'] };
  // Use the destination's working state for a deletion; otherwise retain an addition/rename's identity.
  const badge = xy[1] === 'D' ? 'D' : xy.trim().charAt(0);
  if (!tags[badge]) return { badge: '·', text: sides || 'Changed', icon: 'file', color: 'foreground' };
  const [icon, color] = tags[badge];
  return { badge, text: sides, icon, color };
}

export class GroupNode {
  readonly id: string;
  readonly label: string;
  constructor(readonly view: LayoutScope, readonly unversioned: boolean, readonly count: number, readonly children: LayoutNode[]) {
    this.label = unversioned ? 'Unversioned Files' : 'Tracked Changes';
    this.id = JSON.stringify([view.repo.root, 'group', this.label]);
  }
}
export function groupChanges(view: LayoutScope, visible: readonly Change[]) {
  const files = new Map<string, FileNode[]>();
  const groups = [false, true].map(unversioned => {
    const rows = visible.filter(row => isUntracked(row) === unversioned);
    const layout = buildLayout(view, rows, unversioned ? 'unversioned' : 'tracked');
    for (const [name, peers] of layout.files) files.set(name, [...(files.get(name) ?? []), ...peers]);
    return new GroupNode(view, unversioned, rows.length, layout.roots);
  });
  // Embedded repositories can be directory-only rows. Neither surface may offer to commit a directory.
  return { view, groups, files, rows: visible.filter(row => !row.path.endsWith('/')) };
}
type Snapshot = ReturnType<typeof groupChanges>;
type Frame = { view: LayoutScope; request: Promise<Snapshot | undefined>; published?: Snapshot };
// Native label decorations accept registered theme colours, not arbitrary RGB values. Use foreground
// tokens for both label and icon. The visible #slot still distinguishes theme aliases and palette wraps.
const rootColors = ['charts.blue', 'charts.orange', 'charts.green', 'charts.purple', 'charts.yellow', 'charts.red',
  ...['Cyan', 'Magenta', 'BrightBlue', 'BrightGreen', 'BrightRed', 'BrightYellow', 'BrightCyan', 'BrightMagenta', 'Blue', 'Green', 'Red', 'Yellow'].map(c => `terminal.ansi${c}`),
  ...[1, 2, 3].map(n => `editorBracketHighlight.foreground${n}`),
  ...['name', 'string', 'boolean', 'number', 'error', 'value'].map(c => `debugTokenExpression.${c}`),
  ...['class', 'method', 'field', 'enumerator', 'constant', 'variable', 'event', 'function', 'interface', 'property', 'string', 'constructor',
    'module', 'struct', 'enumeratorMember', 'typeParameter'].map(c => `symbolIcon.${c}Foreground`),
  ...['Passed', 'Failed', 'Errored', 'Queued', 'Unset', 'Skipped'].map(c => `testing.icon${c}`),
  ...['start', 'pause', 'stop', 'restart', 'stepInto', 'breakpoint', 'breakpointDisabled', 'breakpointUnverified', 'breakpointCurrentStackframe', 'breakpointStackframe'].map(c => `debugIcon.${c}Foreground`),
  'textLink.foreground', 'list.highlightForeground', 'editorLightBulb.foreground', 'editorLightBulbAutoFix.foreground',
  'editorInfo.foreground', 'editorWarning.foreground', 'editorError.foreground'];
export class WorktreeNode {
  readonly id: string; readonly name: string; readonly accent: string;
  frame?: Frame; branch?: Promise<string>; collapseVersion = 0;
  constructor(readonly repo: Repo, readonly slot: number) {
    this.id = JSON.stringify([repo.root, 'worktree']); this.name = path.basename(repo.root) || repo.root;
    this.accent = rootColors[slot % rootColors.length];
  }
}
export type ChangesNode = WorktreeNode | GroupNode | LayoutNode;

/** Cap child processes even when the editor restores many expanded roots at startup. */
class ReadQueue {
  private available = 2;
  private readonly waiting: (() => void)[] = [];
  async run<T>(job: () => Promise<T>): Promise<T> {
    if (this.available) this.available--; else await new Promise<void>(resolve => this.waiting.push(resolve));
    try { return await job(); } finally { const next = this.waiting.shift(); if (next) next(); else this.available++; }
  }
}
export class ChangesTree {
  private readonly nodes = new Map<Repo, WorktreeNode>();
  private readonly metadata = new ReadQueue(); private readonly status = new ReadQueue();
  private generation = 0;
  constructor(private readonly host: Pick<Host, 'repos' | 'log'>, private readonly lists: Changelists,
    private readonly checks: CheckedPaths, private readonly preference: LayoutPreference) {}
  roots(): WorktreeNode[] {
    for (const repo of this.nodes.keys()) if (!this.host.repos.includes(repo)) { this.nodes.delete(repo); this.checks.retain(repo.root, []); }
    const used = new Set([...this.nodes.values()].map(r => r.slot)); let next = 0;
    return this.host.repos.map(repo => {
      let node = this.nodes.get(repo);
      if (!node) { while (used.has(next)) next++; node = new WorktreeNode(repo, next++); this.nodes.set(repo, node); }
      return node;
    });
  }
  open(node: WorktreeNode) { return this.host.repos.includes(node.repo) && this.nodes.get(node.repo) === node; }
  async branch(node: WorktreeNode): Promise<string> {
    while (this.open(node)) {
      const request: Promise<string> = node.branch ??= Promise.resolve().then(() => this.metadata.run(async () => {
        if (!this.open(node) || node.branch !== request) return 'Worktree closed';
        try { return await branchLabel(node.repo); }
        catch (e) { this.host.log(`Cannot read worktree HEAD: ${e instanceof Error ? e.message : String(e)}`); return 'Branch unavailable'; }
      }));
      const label = await request; if (node.branch === request) return label;
    }
    return 'Worktree closed';
  }
  current(view: LayoutScope): boolean {
    return this.host.repos.includes(view.repo) && this.nodes.get(view.repo)?.frame?.view === view &&
      this.preference.mode === view.mode && this.lists.state(view.repo.root).active === view.list;
  }
  published(view: LayoutScope) { return this.current(view) ? this.nodes.get(view.repo)?.frame?.published : undefined; }
  invalidate(node: WorktreeNode, metadata: boolean) { node.frame = undefined; if (metadata) node.branch = undefined; }
  collapse(node: WorktreeNode) { node.collapseVersion++; this.invalidate(node, true); }
  async snapshot(node: WorktreeNode, wanted: () => boolean = () => true): Promise<Snapshot | undefined> {
    const expanded = node.collapseVersion;
    while (expanded === node.collapseVersion && wanted() && this.open(node)) {
      const repo = node.repo, list = this.lists.state(repo.root).active, mode = this.preference.mode;
      let frame = node.frame;
      if (!frame || frame.view.list !== list || frame.view.mode !== mode) {
        const view = { repo, list, mode, generation: ++this.generation };
        // Defer until the frame is installed. Invalidated queued reads do not start a Git process.
        const request = Promise.resolve().then(() => this.status.run(async () => {
          if (!this.current(view)) return;
          const rows = await boundedStatus(repo); if (!this.current(view)) return;
          this.checks.retain(repo.root, rows); // prune against the whole worktree, never just one list/group
          return groupChanges(view, this.lists.files(repo.root, rows));
        }));
        node.frame = frame = { view, request };
      }
      try { const result = await frame.request; if (this.current(frame.view)) return frame.published = result; }
      catch (e) { if (this.current(frame.view)) { node.frame = undefined; throw e; } }
      // The old read finished last. Join its replacement rather than publishing stale/empty results.
    }
    return undefined;
  }
}
