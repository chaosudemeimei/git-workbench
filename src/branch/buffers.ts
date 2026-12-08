import { realpathSync } from 'node:fs';
import * as path from 'node:path';

function real(file: string): string {
  try { return realpathSync.native(file); }
  catch (e) {
    if (!['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e;
    const parent = path.dirname(file); // A newly created buffer may not yet exist on disk.
    return parent === file ? file : path.join(real(parent), path.basename(file));
  }
}
function inside(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}
/** Check both the visible worktree and symlink aliases that point into it. */
export function guardBuffers(root: string, dirty: readonly string[]): void {
  if (!dirty.length) return;
  const canonical = real(root);
  for (const file of dirty) {
    if (inside(root, file) || inside(canonical, real(file))) throw new Error('Save or discard unsaved editor changes in this repository before changing branches.');
  }
}
