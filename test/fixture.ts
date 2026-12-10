import { mkdtemp, realpath, rm, writeFile, mkdir } from 'node:fs/promises';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import type { TestContext } from 'node:test';
import { Repo } from '../src/git';
/**
 * Remove a temporary directory. On Windows, antivirus scanners and background Git tools can hold a
 * fresh repository open for a while; a leftover temp directory is harmless, so only warn.
 * scripts/test.cjs removes its private run directory after the child process exits.
 */
export async function cleanup(root: string): Promise<void> {
  try { await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EBUSY' && code !== 'EPERM' && code !== 'ENOTEMPTY') throw error;
    console.warn(`warning: could not remove ${root} (${code}); it will be swept after the run.`);
  }
}

/** The test runner isolates HOME, Git config and hooks. Never touch the user's checkout. */
export async function fixture(t: TestContext): Promise<Repo> {
  // Canonical path: macOS /var is a symlink to /private/var, and Windows runners use 8.3 short names.
  // The extension discovers repositories by real path, so tests must too.
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'branchwork-test-')));
  t.after(() => cleanup(root));
  const repo = new Repo(root); await repo.run(['init', '-q', '-b', 'main']);
  await repo.run(['config','user.name','Test Author']); await repo.run(['config','user.email','author@example.test']);
  await repo.run(['config','core.autocrlf','false']); await repo.run(['config','commit.gpgsign','false']);
  return repo;
}
export async function put(repo: Repo, file: string, body: string | Buffer): Promise<void> {
  const target = repo.workPath(file); await mkdir(path.dirname(target), { recursive: true }); await writeFile(target, body);
}
