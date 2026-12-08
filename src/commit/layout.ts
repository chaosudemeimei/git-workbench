import type { Repo } from '../git';
import type { Change } from './repository';
import { parts, printable } from './repository';

export type LayoutMode = 'flat' | 'tree';
export const layoutKey = 'branchwork.changes.layout';
interface Storage { get<T>(key: string): T | undefined; update(key: string, value: unknown): PromiseLike<void> }

/** Serialize clicks, including persistence. A failed save leaves the displayed mode unchanged. */
export class LayoutPreference {
  mode: LayoutMode;
  private pending = Promise.resolve();
  constructor(private readonly storage: Storage) { this.mode = storage.get(layoutKey) === 'tree' ? 'tree' : 'flat'; }
  toggle(): Promise<void> {
    const save = this.pending.then(async () => {
      const next = this.mode === 'flat' ? 'tree' : 'flat';
      await this.storage.update(layoutKey, next); this.mode = next;
    });
    this.pending = save.catch(() => {}); return save;
  }
}

/** A render owns its widgets; a check belongs to a worktree and a raw destination path, not a widget. */
export interface LayoutScope { readonly repo: Repo; readonly list: string; readonly mode: LayoutMode; readonly generation: number }
export class CheckedPaths {
  private readonly roots = new Map<string, Set<string>>();
  has(root: string, file: string): boolean { return this.roots.get(root)?.has(file) ?? false; }
  set(root: string, file: string, checked: boolean): void {
    let paths = this.roots.get(root);
    if (checked) { if (!paths) this.roots.set(root, paths = new Set()); paths.add(file); }
    else if (paths) { paths.delete(file); if (!paths.size) this.roots.delete(root); }
  }
  retain(root: string, all: readonly Change[]): void {
    const paths = this.roots.get(root); if (!paths) return;
    const live = new Set(all.map(c => c.path));
    for (const p of paths) if (!live.has(p)) this.set(root, p, false);
  }
}

export const fullLabel = (change: Change) => parts(change).map(printable).join(' → ');
const basename = (file: string) => file.slice(file.lastIndexOf('/') + 1);
export class FileNode {
  readonly id: string; readonly label: string;
  constructor(readonly view: LayoutScope, readonly change: Change, occurrence: number) {
    // VS Code routes delayed UI events by TreeItem.id. Never let an old handle resolve to a new file widget.
    this.id = JSON.stringify([view.repo.root, 'file', change.xy, change.path, occurrence, view.generation]);
    this.label = view.mode === 'flat' ? fullLabel(change) : printable(basename(change.path));
  }
}
export class DirectoryNode {
  readonly id: string; readonly label: string; readonly children: LayoutNode[] = [];
  constructor(readonly view: LayoutScope, readonly path: string, group: string) {
    this.id = JSON.stringify([view.repo.root, 'dir', group, path]); this.label = printable(view.mode === 'flat' ? path + '/' : basename(path));
  }
}
export type LayoutNode = FileNode | DirectoryNode;
const byPath = (a: LayoutNode, b: LayoutNode): number => {
  if ((a instanceof DirectoryNode) !== (b instanceof DirectoryNode)) return a instanceof DirectoryNode ? -1 : 1;
  const pa = a instanceof DirectoryNode ? a.path : a.change.path, pb = b instanceof DirectoryNode ? b.path : b.change.path;
  return pa < pb ? -1 : pa > pb ? 1 : 0;
};
export function buildLayout(view: LayoutScope, changes: readonly Change[], group = '') {
  const roots: LayoutNode[] = [], directories = new Map<string, DirectoryNode>(), files = new Map<string, FileNode[]>();
  function directory(prefix: string, siblings: LayoutNode[]) {
    let dir = directories.get(prefix);
    if (!dir) { dir = new DirectoryNode(view, prefix, group); directories.set(prefix, dir); siblings.push(dir); }
    return dir;
  }
  for (const change of changes) {
    let children = roots;
    if (view.mode === 'tree') {
      // Only directories share prefixes. A deleted file 'a' and the new directory 'a/' can coexist.
      for (let i = change.path.indexOf('/'); i !== -1; i = change.path.indexOf('/', i + 1)) {
        children = directory(change.path.slice(0, i), children).children;
      }
    }
    if (change.path.endsWith('/')) { // e.g. an untracked embedded repo: never invent a checkable, empty filename
      if (view.mode === 'flat') directory(change.path.slice(0, -1), roots);
      continue;
    }
    const peers = files.get(change.path) ?? [], file = new FileNode(view, change, peers.length);
    peers.push(file); files.set(change.path, peers); children.push(file);
  }
  roots.sort(byPath); for (const dir of directories.values()) dir.children.sort(byPath);
  return { roots, files };
}
