import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { compileFunction } from 'node:vm';
import type { Host } from '../src/host';
import { Repo } from '../src/git';
import { anchor } from '../src/log/history';
import type { Approval, Controls } from '../src/branch/operations';
import { createTag } from '../src/tools/actions';
import { applyStash, createStash, dropStash, inspectStash, listStashes } from '../src/tools/stashes';
import { listWorktrees, openableRoot, parseWorktrees, verifyWorktree } from '../src/tools/worktrees';
import { cleanup, fixture, put } from './fixture';

async function base(t: TestContext) {
  const repo = await fixture(t); await put(repo, 'tracked', 'base\n'); await put(repo, '.gitignore', 'cache/\n');
  await repo.run(['add', '--', '.gitignore', 'tracked']); await repo.run(['commit', '-qm', 'base']); return repo;
}
const content = (r: Repo, file: string) => fs.readFile(r.workPath(file), 'utf8');
async function nativeStash(r: Repo, text: string) {
  await put(r, 'tracked', text); await r.run(['stash', 'push', '-qm', text]); return (await listStashes(r)).entries[0].oid;
}
class ApprovalUI implements Controls {
  prompts: Approval[] = []; writes = 0; refreshes = 0; allow = true;
  guard = () => {}; beforeWrite = async () => {};
  constructor(readonly repo: Repo) {}
  async confirm(p: Approval) { this.prompts.push(p); return this.allow; }
  async write(r: Repo, job: () => Promise<void>) { assert.equal(r, this.repo); this.writes++; await this.beforeWrite(); await job(); }
  refresh() { this.refreshes++; }
}

test('native tracked/untracked stashes, staged and working previews, apply/keep, confirmed non-top drop', async t => {
  const r = await base(t), ui = new ApprovalUI(r); let s = await listStashes(r); assert.deepEqual(s.entries, []);
  await put(r, 'tracked', 'index version\n'); await r.run(['add', '--', 'tracked']); await put(r, 'tracked', 'working version\n');
  await put(r, 'loose file', 'untracked version\n'); await put(r, 'cache/excluded', 'ignored version\n');
  ui.allow = false; assert.equal(await createStash(s, false, 'first', ui), false); assert.equal(ui.writes, 0);
  assert.equal(await content(r, 'tracked'), 'working version\n'); ui.allow = true;
  assert.equal(await createStash(s, false, '-literal ; $first', ui), true); s = await listStashes(r);
  const first = s.entries[0].oid; assert.equal(s.entries.length, 1); assert.match(s.entries[0].subject, /-literal ; \$first/);
  assert.equal(await content(r, 'tracked'), 'base\n'); assert.equal(await content(r, 'loose file'), 'untracked version\n');
  const firstPatch = await inspectStash(s, 0); assert.ok(firstPatch.includes(first)); assert.match(firstPatch, /\+working version/); assert.match(firstPatch, /\+index version/);
  assert.doesNotMatch(firstPatch, /untracked version|ignored version/);
  await assert.rejects(applyStash(s, 0, ui), /clean/);
  assert.equal(await createStash(s, true, 'second', ui), true); s = await listStashes(r);
  const second = s.entries[0].oid; assert.deepEqual(s.entries.map(e => e.oid), [second, first]);
  await assert.rejects(content(r, 'loose file'), { code: 'ENOENT' }); assert.equal(await content(r, 'cache/excluded'), 'ignored version\n');
  assert.match(await inspectStash(s, 0), /\+untracked version/);
  assert.equal(await applyStash(s, 0, ui), true); assert.equal(await content(r, 'loose file'), 'untracked version\n');
  assert.deepEqual((await listStashes(r)).entries.map(e => e.oid), [second, first]);
  ui.allow = false; assert.equal(await dropStash(s, 1, ui), false); assert.equal((await listStashes(r)).entries.length, 2);
  ui.allow = true; assert.equal(await dropStash(s, 1, ui), true);
  assert.deepEqual((await listStashes(r)).entries.map(e => e.oid), [second]);
  assert.ok(ui.prompts.at(-1)!.detail.includes(first)); assert.match(ui.prompts.at(-1)!.detail, /refs\/stash@\{1\}/);
  assert.equal(await r.run(['for-each-ref', 'refs/branchwork/shelves/']), '');
  assert.equal(await dropStash(await listStashes(r), 0, ui), true); assert.equal((await listStashes(r)).entries.length, 0);
});

test('revalidates full stash stack, refuses duplicate identities and does not chase shifted slots', async t => {
  const r = await base(t), a = await nativeStash(r, 'a'), b = await nativeStash(r, 'b'); let s = await listStashes(r);
  const ui = new ApprovalUI(r); ui.beforeWrite = async () => { await nativeStash(r, 'c'); };
  await assert.rejects(dropStash(s, 1, ui), /stack changed/); const [c, ...rest] = (await listStashes(r)).entries.map(x => x.oid); assert.deepEqual(rest, [b, a]);
  ui.beforeWrite = async () => {}; await assert.rejects(applyStash(s, 0, ui), /stack changed/); assert.equal(await content(r, 'tracked'), 'base\n');
  await r.run(['stash', 'store', '-m', 'second entry for a', a]); s = await listStashes(r);
  assert.deepEqual(s.entries.map(x => x.oid), [a, c, b, a]); const count = ui.prompts.length;
  await assert.rejects(dropStash(s, 3, ui), /Ambiguous/); await assert.rejects(applyStash(s, 0, ui), /Ambiguous/);
  await assert.rejects(dropStash(s, -1, ui), /Choose/); assert.equal(ui.prompts.length, count);
});

test('a native writer racing the final drop check never loses the unconfirmed entry', async t => {
  const r = await base(t), oldest = await nativeStash(r, 'oldest'), target = await nativeStash(r, 'confirmed');
  const s = await listStashes(r), ui = new ApprovalUI(r), git = r.run.bind(r);
  let phase = 'before lock', incoming = '', blocked = false;
  r.run = async (args, options) => {
    if (phase === 'before lock' && args.includes('--show-ref-format')) {
      // The modal and final host-side OID check have both completed. A native
      // writer now occupies the approved index before the actual ref lock.
      phase = ''; await put(r, 'tracked', 'new stash'); await git(['stash', 'push', '-qm', 'new stash']);
      incoming = (await git(['rev-parse', '--verify', 'refs/stash'])).trim();
    }
    if (phase === 'under lock' && args[0] === 'reflog' && args[1] === 'delete') {
      phase = ''; assert.ok(options?.env?.GIT_DIR, 'Git must rewrite a private copy, not the live reflog');
      await assert.rejects(git(['-c', 'core.filesRefLockTimeout=0', 'stash', 'store', '-m', 'competing writer', oldest]), /lock|update refs\/stash/i); blocked = true;
    }
    return git(args, options);
  };
  await assert.rejects(dropStash(s, 0, ui), /stack changed/); assert.ok(incoming);
  const fresh = await listStashes(r); assert.deepEqual(fresh.entries.map(x => x.oid), [incoming, target, oldest]);
  phase = 'under lock'; assert.equal(await dropStash(fresh, 1, ui), true); assert.equal(blocked, true);
  assert.deepEqual((await listStashes(r)).entries.map(x => x.oid), [incoming, oldest]);
  await nativeStash(r, 'another explicit selection'); assert.equal(await dropStash(await listStashes(r), 0, ui), true);
  assert.deepEqual((await listStashes(r)).entries.map(x => x.oid), [incoming, oldest]);
});

test('stash creation detects same-status disk/index edits and refuses unsafe hidden or colliding paths', async t => {
  const r = await base(t), s = await listStashes(r), ui = new ApprovalUI(r);
  await put(r, 'tracked', 'one'); ui.beforeWrite = () => put(r, 'tracked', 'two');
  await assert.rejects(createStash(s, false, '', ui), /versions changed/); assert.equal(await content(r, 'tracked'), 'two');
  await put(r, 'new', 'one'); ui.beforeWrite = () => put(r, 'new', 'two');
  await assert.rejects(createStash(s, true, '', ui), /versions changed/); assert.equal(await content(r, 'new'), 'two');
  await r.run(['add', '--', 'tracked']); await put(r, 'tracked', 'disk');
  ui.beforeWrite = async () => { await put(r, 'tracked', 'other staged'); await r.run(['add', '--', 'tracked']); await put(r, 'tracked', 'disk'); };
  await assert.rejects(createStash(s, false, '', ui), /versions changed/); assert.equal(await r.run(['show', ':tracked']), 'other staged');
  ui.beforeWrite = async () => {}; await r.run(['update-index', '--assume-unchanged', '--', 'tracked']);
  await assert.rejects(createStash(s, true, '', ui), /assume-unchanged/); await r.run(['update-index', '--no-assume-unchanged', '--', 'tracked']);
  await r.run(['rm', '--cached', '-f', '--', 'tracked']); await assert.rejects(createStash(s, false, '', ui), /untracked path could be overwritten/);
  assert.equal(await content(r, 'tracked'), 'disk'); assert.equal((await listStashes(r)).entries.length, 0);
});

test('apply keeps a conflicting stash and refuses a clean-looking ignored obstruction', async t => {
  const r = await base(t), ui = new ApprovalUI(r); await put(r, 'fresh', 'captured'); await r.run(['stash', 'push', '-qu', '-m', 'captured']);
  await fs.appendFile(path.join(r.root, '.git', 'info', 'exclude'), '\nfresh\n'); await put(r, 'fresh', 'ignored, keep me');
  await assert.rejects(applyStash(await listStashes(r), 0, ui), /ignored/); assert.equal(await content(r, 'fresh'), 'ignored, keep me');
  const target = await nativeStash(r, 'stashed edit'); await put(r, 'tracked', 'conflicting edit'); await r.run(['commit', '-qam', 'diverge']);
  const s = await listStashes(r); await assert.rejects(applyStash(s, 0, ui), /kept.*conflicts/);
  assert.ok((await r.run(['ls-files', '-u'])).includes('tracked')); assert.equal((await listStashes(r)).entries[0].oid, target);
});

test('tags are local, explicitly confirmed, lightweight even under signing config, and pinned to HEAD', async t => {
  const r = await fixture(t), ui = new ApprovalUI(r);
  await assert.rejects(createTag(r, await anchor(r), 'unborn', ui), /initial commit/);
  await put(r, 'file', 'one'); await r.run(['add', '--', 'file']); await r.run(['commit', '-qm', 'one']);
  const at = await anchor(r), tag = "release/1'-$"; await r.run(['config', 'tag.gpgSign', 'true']);
  for (const value of ['', '-f', 'HEAD', '@', 'a b', 'bad..name', 'v@{0}', 'refs/tags/nested']) await assert.rejects(createTag(r, at, value, ui), /Invalid tag/);
  assert.equal(ui.prompts.length, 0); ui.allow = false; assert.equal(await createTag(r, at, tag, ui), false); assert.equal(ui.writes, 0);
  assert.equal(await r.run(['tag', '-l']), ''); ui.allow = true;
  assert.equal(await createTag(r, at, tag, ui), true); assert.ok(ui.prompts.at(-1)!.detail.includes(at.head));
  assert.equal((await r.run(['cat-file', '-t', `refs/tags/${tag}`])).trim(), 'commit'); assert.equal((await r.run(['rev-parse', `refs/tags/${tag}`])).trim(), at.head);
  await assert.rejects(createTag(r, at, tag, ui), /already exists/);
  ui.beforeWrite = async () => { await put(r, 'file', 'two'); await r.run(['commit', '-qam', 'two']); };
  await assert.rejects(createTag(r, at, 'moved', ui), /HEAD.*changed/); assert.equal(await r.run(['tag', '-l', 'moved']), '');
  const now = await anchor(r); ui.beforeWrite = async () => { await r.run(['update-ref', 'refs/tags/occupied', at.head]); };
  await assert.rejects(createTag(r, now, 'occupied', ui), /already exists/); assert.equal((await r.run(['rev-parse', 'refs/tags/occupied'])).trim(), at.head);
});

async function linked(t: TestContext, repo: Repo) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'branchwork-test-linked with space-'))); t.after(() => cleanup(root));
  await repo.run(['worktree', 'add', '-q', '--detach', root, 'HEAD']); return new Repo(await fs.realpath(root));
}
test('worktree porcelain keeps literal paths, detached/bare/locked/prunable states and trust boundaries', async t => {
  const r = await base(t), other = await linked(t, r); await r.run(['worktree', 'lock', '--reason', 'keep mounted', other.root]);
  const rows = await listWorktrees(r); assert.equal(rows.length, 2); const local = rows.find(w => w.branch === 'refs/heads/main')!, external = rows.find(w => !w.branch)!;
  assert.equal(local.head, (await anchor(r)).head); assert.equal(external.locked, true); assert.equal(path.resolve(external.path), path.resolve(other.root));
  assert.equal(await openableRoot(external, [r], [r.root]), undefined); assert.equal(await openableRoot(external, [r, other], [r.root]), undefined);
  assert.equal(await openableRoot(external, [r, other], [other.root]), other.root);
  await r.run(['worktree', 'unlock', other.root]); await assert.rejects(verifyWorktree(r, external), /worktree changed/);
  const literal = path.join(r.root, 'with\na tab\tand space'), block = `worktree ${literal}\0HEAD ${local.head}\0detached\0prunable reason\nline\0\0`;
  const [missing, bare] = parseWorktrees(Buffer.from(block + `worktree ${r.root}\0bare\0\0`)); assert.equal(missing.path, literal); assert.equal(missing.prunable, true); assert.equal(bare.bare, true);
  assert.equal(await openableRoot(bare, [r], [r.root]), undefined); assert.throws(() => parseWorktrees(Buffer.from(block + block)), /ambiguous/);
  assert.throws(() => parseWorktrees(Buffer.from(block.slice(0, -1))), /Unexpected/);
});

// Exercise registered commands against real Git, replacing only the VS Code UI
// for this compiled entrypoint. Nothing opens a GUI, a terminal or the network.
class FakeUri { constructor(readonly fsPath: string, readonly scheme = 'file', readonly authority = '') {} static file(p: string) { return new FakeUri(p); } }
type Choice = { label: string; value: unknown };
async function harness(t: TestContext, active?: Repo, repos: Repo[] = active ? [active] : []) {
  const handlers = new Map<string, (...args: unknown[]) => Promise<void>>(), calls: { id: string; args: unknown[] }[] = [], errors: string[] = [], copied: string[] = [];
  const steps: ((rows: Choice[]) => Choice | undefined)[] = [], listeners = new Set<() => void>(); const dirt: { uri: FakeUri; isDirty: boolean; isClosed: boolean }[] = [];
  const subscriptions: { dispose(): void }[] = [];
  const state = { active, count: 0, builtins: [] as string[], noticeAction: '', notices: [] as string[], input: undefined as string | undefined, confirm: false, beforeWrite: async () => {} };
  const workspace = { isTrusted: true, workspaceFolders: repos.map(r => ({ uri: FakeUri.file(r.root) })), textDocuments: dirt, notebookDocuments: [] };
  const api = { Uri: FakeUri, workspace, env: { clipboard: { writeText: (v: string) => copied.push(v) } },
    commands: { getCommands: () => { state.count++; return state.builtins; }, executeCommand: (id: string, ...args: unknown[]) => calls.push({ id, args }),
      registerCommand: (id: string, fn: (...args: unknown[]) => Promise<void>) => { handlers.set(id, fn); return { dispose: () => handlers.delete(id) }; } },
    window: { tabGroups: { all: [] }, showQuickPick: (rows: Choice[]) => { const step = steps.shift(); assert.ok(step, 'unexpected picker'); return step(rows); },
      showInputBox: () => state.input, showErrorMessage: (s: string) => errors.push(s),
      showWarningMessage: (_: string, options: { modal: boolean }, button: string) => { assert.equal(options.modal, true); return state.confirm ? button : undefined; },
      showInformationMessage: (s: string) => { state.notices.push(s); return state.noticeAction; } } };
  const host = { get repo() { return state.active; }, repos, context: { subscriptions }, selectRepo: async () => undefined,
    onDidChange: (fn: () => void) => { listeners.add(fn); return { dispose: () => listeners.delete(fn) }; }, refresh: () => listeners.forEach(fn => fn()),
    runWrite: async (repo: Repo, job: () => Promise<void>) => { assert.equal(repo, state.active); await state.beforeWrite(); await job(); } };
  const entry = createRequire(__filename).resolve('../src/tools/index'), local = createRequire(entry), tools = {} as typeof import('../src/tools');
  compileFunction(await fs.readFile(entry, 'utf8'), ['exports', 'require'], { filename: entry })(tools, (id: string) => id === 'vscode' ? api : local(id));
  tools.registerTools(host as unknown as Host); t.after(() => subscriptions.forEach(x => x.dispose()));
  return { state, workspace, calls, steps, errors, copied, dirt, handlers, host, run: (id: string, ...args: unknown[]) => handlers.get(`branchwork.${id}`)!(...args) };
}

test('registration is passive; clone delegates without arguments only on request, fallback does not clone', async t => {
  const h = await harness(t); assert.equal(h.state.count, 0); assert.deepEqual(h.calls, []);
  assert.deepEqual([...h.handlers.keys()].sort(), ['branchwork.clone', 'branchwork.createTag', 'branchwork.stashes', 'branchwork.worktrees']);
  h.state.builtins = ['git.clone']; await h.run('clone', 'ignored URL', 'ignored directory'); assert.deepEqual(h.calls, [{ id: 'git.clone', args: [] }]);
  h.state.builtins = []; await h.run('clone'); assert.match(h.state.notices.at(-1)!, /No clone was started/); assert.equal(h.calls.length, 1);
  h.state.noticeAction = 'Show Built-in Git Extension'; await h.run('clone'); assert.deepEqual(h.calls.at(-1), { id: 'workbench.extensions.search', args: ['@builtin git'] });
  h.workspace.isTrusted = false; h.state.builtins = ['git.clone']; await h.run('clone'); assert.match(h.errors.pop()!, /trusted/); assert.equal(h.calls.length, 2);
});

test('only an explicit action opens a known workspace worktree in a new window; outside selection is copy-only', async t => {
  const r = await base(t), other = await linked(t, r), h = await harness(t, r);
  const selected = (rows: Choice[]) => rows.find(x => x.label === '(detached HEAD)');
  h.steps.push(() => undefined); await h.run('worktrees'); assert.deepEqual(h.calls, []); assert.deepEqual(h.copied, []);
  h.steps.push(selected, rows => { assert.deepEqual(rows.map(x => x.value), ['copy']); return rows[0]; }); await h.run('worktrees');
  assert.equal(path.resolve(h.copied[0]), other.root); assert.deepEqual(h.calls, []);
  h.host.repos.push(other); h.workspace.workspaceFolders.push({ uri: FakeUri.file(other.root) });
  h.steps.push(selected, () => undefined); await h.run('worktrees'); assert.deepEqual(h.calls, []);
  h.steps.push(selected, rows => rows.find(x => x.value === 'open')); await h.run('worktrees');
  assert.deepEqual(h.calls, [{ id: 'vscode.openFolder', args: [FakeUri.file(other.root), { forceNewWindow: true }] }]); assert.deepEqual(h.errors, []);
});

test('a repository switch (even away and back), untitled editor, or newly dirty in-scope buffer cancels the write', async t => {
  const r = await base(t), other = await fixture(t), h = await harness(t, r, [r, other]); await nativeStash(r, 'kept');
  const stored = (rows: Choice[]) => rows.find(x => x.label.startsWith('stash@{0}')), drop = (rows: Choice[]) => rows.find(x => x.value === 'drop');
  h.steps.push(rows => { h.state.active = other; h.host.refresh(); h.state.active = r; h.host.refresh(); return stored(rows); });
  await h.run('stashes'); assert.match(h.errors.pop()!, /repository changed/); assert.equal((await listStashes(r)).entries.length, 1);
  h.dirt.push({ uri: new FakeUri('unsaved', 'untitled'), isDirty: true, isClosed: false }); h.steps.push(stored, drop);
  await h.run('stashes'); assert.match(h.errors.pop()!, /untitled/); h.dirt.pop();
  h.dirt.push({ uri: FakeUri.file(other.workPath('unrelated')), isDirty: true, isClosed: false }); h.state.confirm = true;
  h.state.beforeWrite = async () => { h.dirt.push({ uri: FakeUri.file(r.workPath('tracked')), isDirty: true, isClosed: false }); };
  h.steps.push(stored, drop); await h.run('stashes'); assert.match(h.errors.pop()!, /unsaved editors/); assert.equal((await listStashes(r)).entries.length, 1);
  h.dirt.pop(); h.state.beforeWrite = async () => {}; h.steps.push(stored, drop); await h.run('stashes');
  assert.equal((await listStashes(r)).entries.length, 0); assert.deepEqual(h.errors, []); assert.deepEqual(h.steps, []);
});
