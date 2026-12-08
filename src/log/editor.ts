// Compiled alongside the extension. Invoked by Git via ELECTRON_RUN_AS_NODE.
// Repository text and messages are data, never part of an executable command or script.
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { MAX_MESSAGE, MAX_PLAN, oid, verbs } from './protocol';
import type { Verb } from './protocol';

export interface Instruction { oid: string; verb: Verb; result: string }
export interface EditorData { gitDir: string; source: string[]; rows: Instruction[] }
export function shQuote(value: string): string {
  if (value.includes('\0') || /[\r\n]/.test(value)) throw new Error('Invalid editor executable path.');
  return "'" + (process.platform === 'win32' ? value.replace(/\\/g, '/') : value).replace(/'/g, "'\\''") + "'";
}
export async function smallFile(filename: string, limit = 1 << 20): Promise<string> {
  // Administrative paths should not be links into a worktree or an unrelated directory.
  if (path.relative(path.resolve(filename), await fs.realpath(filename)) !== '') throw new Error('Unexpected linked Git state file.');
  const f = await fs.open(filename, 'r');
  try {
    const st = await f.stat();
    if (!st.isFile() || st.size > limit) throw new Error('Unexpected Git state file size or type.');
    return await f.readFile({ encoding: 'utf8' });
  } finally { await f.close(); }
}
function instructions(value: string): { verb: string; id: string }[] {
  return value.split(/\r?\n/).filter(l => l.trim() && !l.startsWith('#')).map(l => {
    const m = /^(pick|reword|squash|fixup|drop) ([a-f0-9]{4,64})(?:[ \t].*)?$/.exec(l);
    if (!m) throw new Error('Unexpected instruction in the Git rebase plan; refusing to execute it.');
    return { verb: m[1], id: m[2] };
  });
}
/** Validate both halves, including the already-run prefix. Never continue an
 * external or modified todo (in particular exec, break, update-ref or merge). */
export async function checkTodo(data: EditorData): Promise<number> {
  const dir = path.join(data.gitDir, 'rebase-merge');
  const done = instructions(await smallFile(path.join(dir, 'done')));
  const todo = instructions(await smallFile(path.join(dir, 'git-rebase-todo')));
  const all = [...done, ...todo];
  if (all.length !== data.rows.length || all.some((line, i) => line.verb !== data.rows[i].verb || line.id !== data.rows[i].oid)) throw new Error('Git rebase plan differs from the confirmed plan. Use native Git to inspect it.');
  return done.length;
}
async function editor(mode: string, filename: string): Promise<void> {
  const statePath = process.env.BRANCHWORK_LOG_EDITOR;
  if (!statePath || !filename) throw new Error('Missing Branchwork editor state.');
  const data: EditorData = JSON.parse(await smallFile(statePath, 12 << 20));
  if (!path.isAbsolute(data.gitDir) || !Array.isArray(data.source) || data.source.length > MAX_PLAN || !data.source.every(oid) || !Array.isArray(data.rows) || data.rows.length !== data.source.length || !data.rows.every(r => oid(r.oid) && verbs.includes(r.verb) && typeof r.result === 'string' && r.result.length <= MAX_MESSAGE)) throw new Error('Invalid editor state.');
  const actual = await fs.realpath(path.resolve(filename));
  const expected = path.join(data.gitDir, mode === 'sequence' ? 'rebase-merge/git-rebase-todo' : 'COMMIT_EDITMSG');
  if (path.relative(expected, actual) || path.relative(expected, path.resolve(filename))) throw new Error('Git requested an unexpected editor file.');
  const st = await fs.lstat(actual);
  if (!st.isFile() || st.nlink !== 1) throw new Error('Unexpected Git editor file type.');
  if (mode === 'sequence') {
    const original = instructions(await smallFile(actual));
    // Git itself may abbreviate IDs in the initial buffer. Demand a unique match in exact oldest-first order.
    if (!data.rows.length || original.length !== data.source.length || original.some((l, i) => l.verb !== 'pick' || !data.source[i].startsWith(l.id) || data.source.filter(h => h.startsWith(l.id)).length !== 1)) throw new Error('Git generated a different range from the one confirmed.');
    await fs.writeFile(actual, data.rows.map(r => `${r.verb} ${r.oid}\n`).join(''), 'utf8');
  } else if (mode === 'message') {
    if (!data.rows.length) return; // Ordinary single cherry-pick/revert: accept Git's prepared message.
    const count = await checkTodo(data);
    if (!count || data.rows[count - 1].verb === 'drop') throw new Error('Cannot identify the commit being edited.');
    await fs.writeFile(actual, data.rows[count - 1].result, 'utf8');
  } else throw new Error('Unknown editor mode.');
}
if (require.main === module) {
  editor(process.argv[2], process.argv[3]).catch((e: unknown) => { process.stderr.write(`${e instanceof Error ? e.message : 'Git editor failed.'}\n`); process.exitCode = 1; });
}
