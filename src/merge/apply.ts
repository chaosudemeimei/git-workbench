import { chmod, link, lstat, mkdtemp, open, rename, rm, unlink, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { assertOid } from '../git';
import { hasMarkers } from './plan';
import { MAX_TEXT } from './protocol';
import { attributes, checkIndex, checkWork, gitPath, image, regularParents, type Session } from './session';

export function resultBytes(s: Session, parts: string[]): Buffer {
  if (parts.length !== s.model.regions.length || parts.reduce((n, p) => n + p.length, 0) > MAX_TEXT) throw new Error('Invalid or oversized result.');
  const text = parts.join('');
  if (/[\r\0]/.test(text) || Buffer.from(text).toString('utf8') !== text) throw new Error('Invalid text in merge result.');
  if (hasMarkers(text, s.markerSize)) throw new Error('Remove the remaining Git conflict marker lines before marking this file resolved.');
  const bytes = Buffer.from(s.crlf ? text.replace(/\n/g, '\r\n') : text);
  if (bytes.length > MAX_TEXT) throw new Error('The result exceeds the text merge size limit.');
  return bytes;
}

/** Called only after confirmation, under Host.runWrite. All path/stage authority comes from the session, never from the webview.
 * Acquire Git's real index lock; Git edits that private index, not the live one. Never `git add` a possibly changed file.
 * Worktree publication is no-replace (hard link). Preserve the displaced inode in Git's private directory: even a writer
 * holding a pre-existing file handle cannot lose its later writes to an unlink. No code here commits or continues an operation.
 */
export async function applyConfirmed(s: Session, parts: string[], assertEditorSafe: () => void): Promise<{ backup?: string }> {
  const bytes = resultBytes(s, parts), repo = s.repo, target = repo.workPath(s.file), lock = s.indexFile + '.lock';
  const checkAttrs = async () => {
    if ((await attributes(repo, s.file)).raw !== s.attrs) throw new Error('Git attributes changed. Reopen the conflict.');
  };
  assertEditorSafe(); await checkWork(s); await checkAttrs();
  const idx = await checkIndex(s);
  const handle = await open(lock, 'wx', idx.permissions).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'EEXIST') throw new Error('Another Git operation holds the index lock. Nothing was staged.'); throw e;
  });
  let ownLock = true, scratch = '', displaced = false, installed = false;
  let backup = '', candidate = '';
  try {
    try { await handle.writeFile(idx.bytes); } finally { await handle.close(); }
    await checkIndex(s); // closes the race between the first snapshot check and acquiring index.lock
    const gitDir = await gitPath(repo, '--absolute-git-dir');
    scratch = await mkdtemp(path.join(gitDir, 'branchwork-merge-'));
    backup = path.join(scratch, 'original'); candidate = path.join(scratch, 'result');
    await checkAttrs();
    const oid = assertOid((await repo.run(['hash-object', '-w', `--path=${s.file}`, '--stdin'], { input: bytes })).trim());
    const input = Buffer.from(`0 ${'0'.repeat(oid.length)}\t${s.file}\0${s.mode} ${oid}\t${s.file}\0`);
    await repo.run(['-c', 'core.splitIndex=false', '-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${scratch}`, 'update-index', '-z', '--index-info'],
      { input, env: { GIT_INDEX_FILE: lock } });
    await chmod(lock, idx.permissions);
    let expected = s.work.stamp;
    if (!bytes.equals(s.work.bytes)) {
      if ((await lstat(scratch, { bigint: true })).dev !== s.work.dev) throw new Error('Worktree and Git directory are on different volumes. Use Git to resolve this path safely.');
      await writeFile(candidate, bytes, { flag: 'wx', mode: s.work.permissions }); await chmod(candidate, s.work.permissions);
      // Fail before moving the original on filesystems without hard links.
      const probe = path.join(scratch, 'link-test'); await link(candidate, probe); await unlink(probe);
      expected = (await image(candidate, MAX_TEXT)).stamp;
      await checkWork(s); await checkIndex(s); assertEditorSafe();
      await rename(target, backup); displaced = true;
      // A file replaced between the preflight and rename is never discarded or mistaken for the snapshot.
      if ((await image(backup, MAX_TEXT)).stamp !== s.work.stamp) throw new Error('Working file changed during resolution.');
      await regularParents(repo, s.file); assertEditorSafe();
      await link(candidate, target); installed = true; // EEXIST leaves a concurrent save untouched
    }
    await checkAttrs(); await checkIndex(s); await regularParents(repo, s.file);
    if ((displaced && (await image(backup, MAX_TEXT)).stamp !== s.work.stamp) || (await image(target, MAX_TEXT)).stamp !== expected) {
      throw new Error('Working file changed during resolution. Nothing was staged.');
    }
    assertEditorSafe();
    await rename(lock, s.indexFile); ownLock = false; // publish prepared bytes/stages as a single Git index transaction
    return displaced ? { backup } : {};
  } catch (error) {
    if (displaced && installed) {
      // Withdraw only our own unchanged publication. An editor may have written through its old
      // handle to `backup`; relinking that inode restores those exact edits at the working path.
      // If another save wins either race, keep it, never rename anything over it.
      const withdrawn = path.join(scratch, 'withdrawn');
      try {
        await regularParents(repo, s.file);
        const published = await image(candidate, MAX_TEXT);
        if (published.bytes.equals(bytes) && (await image(target, MAX_TEXT)).stamp === published.stamp) {
          await rename(target, withdrawn);
          let restore = withdrawn; // conservative if what we captured is different or no longer text
          try { if ((await image(withdrawn, MAX_TEXT)).stamp === published.stamp) restore = backup; } catch { /* preserve the competing entry */ }
          await regularParents(repo, s.file); await link(restore, target);
        }
      } catch { /* Keep both recovery inodes if the working path was recreated or cannot be restored. */ }
    } else if (displaced) {
      try { await regularParents(repo, s.file); await link(backup, target); displaced = false; }
      catch { /* Never replace a newly-created destination to roll back. Keep the displaced original for recovery. */ }
    }
    if (displaced) throw new Error(`${error instanceof Error ? error.message : String(error)} Index not updated. The displaced file is preserved at ${backup}.`);
    throw error;
  } finally {
    try {
      if (scratch) {
        if (displaced) await rm(candidate, { force: true }); // intentional recovery copy, not scratch, remains
        else await rm(scratch, { recursive: true, force: true });
      }
    } finally { if (ownLock) await unlink(lock); }
  }
}
