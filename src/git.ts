import { spawn } from 'node:child_process';
import * as path from 'node:path';

export interface RunOptions {
  input?: string | Buffer;
  env?: NodeJS.ProcessEnv;
  /** Expected nonzero statuses, e.g. 1 for merge-file conflicts. */
  accept?: readonly number[];
  maxBytes?: number;
  timeoutMs?: number;
}
export class GitError extends Error {
  constructor(readonly code: number, readonly stderr: string) {
    super(stderr.trim() || `Git exited with status ${code}`);
  }
}
export function assertOid(value: string): string {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(value)) throw new Error('Expected a full commit or object ID.');
  return value;
}
/** Slash-separated paths from Git, not shell syntax or process paths. */
export function assertRelativePath(value: string): string {
  if (!value || value.includes('\0') || path.isAbsolute(value) || path.win32.isAbsolute(value) || /^[A-Za-z]:/.test(value) || (process.platform === 'win32' && value.includes('\\')) || value.split('/').some(p => !p || p === '.' || p === '..' || p.toLowerCase() === '.git')) throw new Error('Invalid repository-relative path.');
  return value;
}
// All panels share these slots. Restoring a multi-root window must not fan out into one OS process per view and root.
export class GitSlots {
  private free = 2;
  private readonly waiters: (() => void)[] = [];
  async run<T>(job: () => Promise<T>): Promise<T> {
    if (this.free) this.free--; else await new Promise<void>(resolve => this.waiters.push(resolve));
    try { return await job(); } finally { const next = this.waiters.shift(); if (next) next(); else this.free++; }
  }
}
const slots = new GitSlots();
const diagnostics = new Set(['status', 'rev-parse', 'for-each-ref', 'log', 'ls-tree', 'ls-files', 'cat-file', 'rev-list']);
export class Repo {
  constructor(readonly root: string, readonly gitPath = 'git') {}
  workPath(file: string): string { return path.join(this.root, assertRelativePath(file)); }
  async run(args: readonly string[], options: RunOptions = {}): Promise<string> {
    return (await this.runBytes(args, options)).toString('utf8');
  }
  async runBytes(args: readonly string[], options: RunOptions = {}): Promise<Buffer> {
    return (await this.result(args, options)).stdout;
  }
  async result(args: readonly string[], options: RunOptions = {}): Promise<{ code: number; stdout: Buffer; stderr: string }> {
    if (args.some(a => a.includes('\0'))) throw new Error('Invalid argument to Git.');
    // A wrapper or hook can propagate a child process's exit status after performing a write.
    // Never retry commits, pushes or other mutations based on that status.
    const retryRead = process.platform === 'win32' && diagnostics.has(args[0]);
    for (let attempt = 0; ; attempt++) {
      try { return await slots.run(() => this.once(args, options)); }
      catch (error) {
        if (!retryRead || attempt >= 2 || !(error instanceof GitError) || error.code !== 0xC0000142 || error.stderr) throw error;
        await new Promise(r => setTimeout(r, 100 * (attempt + 1)));
      }
    }
  }
  private once(args: readonly string[], options: RunOptions): Promise<{ code: number; stdout: Buffer; stderr: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.gitPath, ['--no-pager', '--literal-pathspecs', '-c', 'color.ui=false', ...args], { cwd: this.root, shell: false, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...options.env }, stdio: 'pipe' });
      const out: Buffer[] = [], errs: Buffer[] = []; let size = 0; let failure: Error | undefined;
      const timer = setTimeout(() => { failure = new Error('Git timed out; inspect repository status before retrying.'); child.kill(); }, options.timeoutMs ?? 120000);
      const collect = (store: Buffer[], chunk: Buffer) => {
        size += chunk.length;
        if (size > (options.maxBytes ?? 32 * 1024 * 1024)) {
          if (!failure) { failure = new Error('Git output exceeds the size limit; narrow your query.'); child.kill(); }
        } else store.push(chunk);
      };
      child.stdout.on('data', chunk => collect(out, chunk)); child.stderr.on('data', chunk => collect(errs, chunk));
      child.on('error', error => { clearTimeout(timer); reject(error); });
      child.on('close', code => {
        clearTimeout(timer); const stderr = Buffer.concat(errs).toString('utf8');
        if (failure) reject(failure);
        else if (code === 0 || (code !== null && options.accept?.includes(code))) resolve({ code: code!, stdout: Buffer.concat(out), stderr });
        else reject(new GitError(code ?? -1, stderr));
      });
      child.stdin.on('error', () => { /* A child can exit before it reads stdin. Its exit status is authoritative. */ });
      child.stdin.end(options.input);
    });
  }
}
