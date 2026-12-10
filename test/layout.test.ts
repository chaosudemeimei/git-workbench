import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { mkdtemp, readFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import type { TreeItem } from 'vscode';
import { Repo, type RunOptions } from '../src/git';
import type { Host } from '../src/host';
import { type ChangesNode, GroupNode, WorktreeNode } from '../src/commit/changesTree';
import type { ComposerScope } from '../src/commit/composer';
import { buildLayout, CheckedPaths, DirectoryNode, FileNode, layoutKey, LayoutPreference, type LayoutNode } from '../src/commit/layout';
import { type Change, nul } from '../src/commit/repository';
import { diffByteLimit, workingDiff } from '../src/commit/workingDiff';
import { cleanup, put } from './fixture';

const change = (path: string, xy = ' M', from?: string): Change => ({ path, from, xy });
const scope = (repo: Repo, mode: 'flat' | 'tree', generation = 1) => ({ repo, list: 'Default', mode, generation });
const labels = (nodes: LayoutNode[]): unknown[] => nodes.map(n => n instanceof DirectoryNode ? [n.label, labels(n.children)] : n.label);
class Memory {
  readonly data = new Map<string, unknown>();
  get<T>(key: string) { return this.data.get(key) as T | undefined; }
  async update(key: string, value: unknown) { this.data.set(key, value); }
}
function gate() { let release!: () => void; const wait = new Promise<void>(r => { release = r; }); return { wait, release }; }

test('flat lists full paths; tree groups only by destination directories, even when a file has the same name', () => {
  const repo = new Repo('one'), rows = [change('z/d/same', 'RM', 'old/same'), change('a/same'), change('a', 'D '), change('a', '??'), change('ab/same'), change('__proto__/constructor')];
  const flat = buildLayout(scope(repo, 'flat'), rows), tree = buildLayout(scope(repo, 'tree', 2), rows);
  assert.deepEqual(labels(flat.roots), ['__proto__/constructor', 'a', 'a', 'a/same', 'ab/same', 'old/same → z/d/same']);
  assert.deepEqual(labels(tree.roots), [['__proto__', ['constructor']], ['a', ['same']], ['ab', ['same']], ['z', [['d', ['same']]]], 'a', 'a']);
  const visit = (nodes: LayoutNode[]): string[] => nodes.flatMap(n => [n.id, ...(n instanceof DirectoryNode ? visit(n.children) : [])]);
  for (const nodes of [tree.roots, flat.roots]) { const ids = visit(nodes); assert.equal(ids.length, new Set(ids).size); }
  assert.equal(tree.files.get('a')?.length, 2); assert.equal(tree.files.get('z/d/same')?.[0].change.from, 'old/same');
  assert.deepEqual(labels(buildLayout(scope(repo, 'tree'), []).roots), []);
  const directoryOnly = [change('nested/embedded/', '??')];
  assert.deepEqual(labels(buildLayout(scope(repo, 'flat'), directoryOnly).roots), [['nested/embedded/', []]]);
  const embedded = buildLayout(scope(repo, 'tree'), directoryOnly);
  assert.deepEqual(labels(embedded.roots), [['nested', [['embedded', []]]]]); assert.equal(embedded.files.size, 0);
});

test('checks identify raw paths in one worktree, not a label, status, layout or widget handle', () => {
  const a = new Repo('one'), b = new Repo('two'), checks = new CheckedPaths();
  const rows = [change('x/same'), change('y/same')]; checks.set(a.root, rows[0].path, true);
  checks.retain(a.root, [change('x/same', 'MM'), rows[1]]);
  const flat = buildLayout(scope(a, 'flat'), rows), tree = buildLayout(scope(a, 'tree', 2), [change('x/same', 'MM'), rows[1]]);
  const selected = (repo: Repo, files: Map<string, FileNode[]>) => [...files.values()].flat().filter(n => checks.has(repo.root, n.change.path)).map(n => n.change.path);
  assert.deepEqual(selected(a, flat.files), ['x/same']); assert.deepEqual(selected(a, tree.files), ['x/same']);
  assert.notEqual(flat.files.get('x/same')![0].id, tree.files.get('x/same')![0].id);
  assert.deepEqual(selected(b, buildLayout(scope(b, 'tree'), rows).files), []);
  checks.set(b.root, 'x/same', true); checks.retain(a.root, [rows[1]]);
  assert.equal(checks.has(a.root, 'x/same'), false); assert.equal(checks.has(b.root, 'x/same'), true);
});

test('rapid layout toggles persist in click order; reloads use this workspace and failed saves can be retried', async () => {
  const storage = new Memory(), first = gate(), writes: unknown[] = [];
  storage.update = async (key, value) => { writes.push(value); if (writes.length === 1) await first.wait; storage.data.set(key, value); };
  const mode = new LayoutPreference(storage); assert.equal(mode.mode, 'flat');
  const p = mode.toggle(), q = mode.toggle(); await Promise.resolve(); assert.deepEqual(writes, ['tree']);
  first.release(); await Promise.all([p, q]); assert.deepEqual(writes, ['tree', 'flat']); assert.equal(storage.get(layoutKey), 'flat');
  await mode.toggle(); assert.equal(new LayoutPreference(storage).mode, 'tree'); assert.equal(new LayoutPreference(new Memory()).mode, 'flat');
  storage.update = async () => { throw Error('save failed'); }; await assert.rejects(mode.toggle(), /save failed/); assert.equal(mode.mode, 'tree');
  storage.update = Memory.prototype.update; await mode.toggle(); assert.equal(new LayoutPreference(storage).mode, 'flat');
});

// Only read operations exist in the fixture. HEAD and the optional stage-zero entry are immutable. A Git write or fetch fails the test.
// Disk contents are real, rooted in a disposable directory, independent from the simulated porcelain and HEAD blob.
class ReadRepo extends Repo {
  rows: Change[] = []; head?: { path: string; bytes: Buffer; size?: number; mode?: string }; unborn = false;
  pauseStatus?: Promise<void>; statusStarted?: () => void; blobReads = 0; statusReads = 0; indexReads = 0;
  override async result(args: readonly string[], options: RunOptions = {}) {
    const ok = (stdout: Buffer | string = '', code = 0) => ({ code, stdout: Buffer.from(stdout), stderr: '' });
    const tree = '1'.repeat(40), blob = '2'.repeat(40);
    if (args[0] === '--no-optional-locks' && args[1] === 'status') {
      this.statusReads++; const bytes = nul(this.rows.flatMap(c => [`${c.xy} ${c.path}`, ...(c.from ? [c.from] : [])]));
      const delay = this.pauseStatus; this.pauseStatus = undefined;
      if (delay) { this.statusStarted?.(); this.statusStarted = undefined; await delay; } return ok(bytes);
    }
    assert.equal(options.env?.GIT_NO_LAZY_FETCH, '1');
    if (args[0] === 'symbolic-ref' && args[1] === '--quiet') return ok('refs/heads/main\n');
    if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return ok(this.root + '\n');
    if (args[0] === 'ls-files') {
      this.indexReads++; const file = args.at(-1); assert.deepEqual(args, ['ls-files', '-v', '--stage', '-z', '--', file]);
      return this.rows.some(r => r.path === file && r.xy !== '??') ? ok(nul([`H 100644 ${blob} 0\t${file}`])) : ok();
    }
    if (args[0] === 'rev-parse') { assert.deepEqual(args.slice(0, 3), ['rev-parse', '--verify', '-q']); assert.ok(['HEAD', 'HEAD^{tree}'].includes(args[3])); return this.unborn ? ok('', 1) : ok(tree + '\n'); }
    if (this.unborn && args[0] === 'symbolic-ref') return ok('refs/heads/main\n');
    if (this.unborn && args[0] === 'show-ref') return ok('', 1);
    if (args[0] === 'ls-tree') {
      const file = args.at(-1); assert.deepEqual(args, ['ls-tree', '--full-tree', '-zl', tree, '--', file]);
      const h = this.head; return !h || file !== h.path ? ok() : ok(nul([`${h.mode ?? '100644 blob'} ${blob}   ${h.size ?? h.bytes.length}\t${h.path}`]));
    }
    if (args[0] === 'cat-file') {
      assert.deepEqual(args, ['cat-file', 'blob', blob]); assert.equal(options.maxBytes, diffByteLimit); assert.ok(this.head);
      this.blobReads++; return ok(this.head.bytes);
    }
    throw Error(`Unexpected Git operation: ${args.join(' ')}`);
  }
}
async function readRepo(t: TestContext) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'branchwork-preview-')));
  t.after(() => cleanup(root)); return new ReadRepo(await realpath(root));
}

test('working diff compares the original HEAD path with full disk bytes, not the index; missing sides are empty', async t => {
  const repo = await readRepo(t), before = 'old\r\n', after = '\uFEFFdisk\r\nnot the index';
  const target = 'dst/--[雪].txt', previous = 'src/old name.txt'; await put(repo, target, after);
  async function compare(row: Change, base: string | undefined, left: string, right: string) {
    repo.rows = [row]; repo.head = base === undefined ? undefined : { path: row.from ?? row.path, bytes: Buffer.from(base) };
    assert.deepEqual(await workingDiff(repo, row), { previous: row.from ?? row.path, path: row.path, before: left, after: right });
  }
  await compare(change(target, 'MM'), before, before, after); await compare(change(target, 'RM', previous), before, before, after);
  await compare(change(target, '??'), undefined, '', after); await compare(change(target, 'AM'), undefined, '', after);
  await compare(change(previous, ' D'), before, before, '');
  await compare(change(target, 'D '), before, before, after); // deleted from the index, recreated on disk
  // A directory now occupies the deleted file's path. Never recurse into its children for the right side.
  await compare(change('dst', ' D'), before, before, '');
  repo.unborn = true; await compare(change(target, 'A '), undefined, '', after);
  repo.rows = [change(target, '??')]; await assert.rejects(workingDiff(repo, change(target, 'A ')), /no longer current/);
  await assert.rejects(workingDiff(repo, change('../escape', '??')), /relative path/);
  assert.equal(repo.indexReads, 0, 'diffs never read the index');
});

test('both sides reject binary and oversized content, and oversized HEAD is rejected before reading its blob', async t => {
  const repo = await readRepo(t), row = change('file'); repo.rows = [row]; await put(repo, row.path, 'ok');
  repo.head = { path: row.path, bytes: Buffer.from('small'), size: diffByteLimit + 1 };
  await assert.rejects(workingDiff(repo, row), /1 MiB/); assert.equal(repo.blobReads, 0);
  for (const bytes of [Buffer.from([65, 0, 66]), Buffer.from([255])]) {
    repo.head = { path: row.path, bytes }; await assert.rejects(workingDiff(repo, row), /Binary or non-UTF-8/);
    repo.head = undefined; await put(repo, row.path, bytes); await assert.rejects(workingDiff(repo, row), /Binary or non-UTF-8/);
  }
  await put(repo, row.path, Buffer.alloc(diffByteLimit + 1, 65)); await assert.rejects(workingDiff(repo, row), /1 MiB/);
  repo.head = { path: row.path, bytes: Buffer.from('link'), mode: '120000 blob' }; await assert.rejects(workingDiff(repo, row), /regular files/);
});

class Emitter<T> {
  private listeners = new Set<(v: T) => void>();
  event = (fn: (v: T) => void) => { this.listeners.add(fn); return { dispose: () => this.listeners.delete(fn) }; };
  fire(value: T) { for (const fn of this.listeners) fn(value); }
  dispose() { this.listeners.clear(); }
}
type Provider = { getChildren(n?: ChangesNode): ChangesNode[] | Promise<ChangesNode[]>; getTreeItem(n: ChangesNode): TreeItem | Promise<TreeItem>; onDidChangeTreeData(fn: () => void): unknown };
type Callbacks = Parameters<typeof import('../src/commit/composer').registerComposer>[1];
class Uri {
  private constructor(readonly scheme: string, readonly path: string, readonly authority = '', readonly query = '', readonly fragment = '') {}
  get fsPath() { return this.path; }
  static file(p: string) { return new Uri('file', p); }
  static from({ scheme, path = '', authority, query, fragment }: { scheme: string; path?: string; authority?: string; query?: string; fragment?: string }) {
    return new Uri(scheme, path, authority, query, fragment);
  }
}
class Icon {
  static Folder = new Icon('folder'); constructor(readonly id: string, readonly color?: { id: string }) {}
}

test('registered worktrees, checkboxes, file commands and composer keep selections scoped across moves, late reads and writes', async t => {
  const a = await readRepo(t), b = await readRepo(t), file = 'nested/same.txt', noise = 'other.log';
  a.rows = [change(file, 'MM'), change(noise, '??')]; b.rows = [change(file, 'MM')];
  for (const [repo, name] of [[a, 'A'], [b, 'B']] as const) {
    repo.head = { path: file, bytes: Buffer.from('HEAD ' + name) }; await put(repo, file, 'disk ' + name);
  }
  await put(a, noise, 'keep me');
  const changes = new Emitter<void>(), boxes = new Emitter<{ items: [ChangesNode, number][] }>(), collapses = new Emitter<{ element: ChangesNode }>();
  const handlers = new Map<string, (...args: unknown[]) => Promise<void>>(), calls: unknown[][] = [], errors: string[] = [], warnings: string[] = [];
  const prompts: { action: string; detail: string }[] = [], opened: { separate?: boolean; scope?: ComposerScope }[] = [], selection: ChangesNode[] = [];
  const globalState = new Memory(), workspaceState = new Memory(), docs: { name: string; text: string }[] = [], dirty: { uri: Uri; isDirty: boolean }[] = [];
  let callbacks!: Callbacks, composerUpdates = 0, writeDepth = 0, commits = 0, modalPause: Promise<void> | undefined;
  let input: string | undefined, pick = '', consent = false, pushFailure = false; const oid = 'a'.repeat(40);
  const host = { repo: a, repos: [a, b], context: { subscriptions: [], globalState, workspaceState }, onDidChange: changes.event,
    refresh: () => changes.fire(), log: () => {}, async selectRepo(repo?: ReadRepo) { if (repo) { assert.ok(this.repos.includes(repo)); this.repo = repo; this.refresh(); } return repo; },
    async runWrite<T>(repo: Repo, job: () => Promise<T>) { assert.equal(repo, this.repo); assert.equal(writeDepth++, 0); try { return await job(); } finally { writeDepth--; } },
    textUri(name: string, text: string) { const doc = { name, text }; docs.push(doc); return doc; } };
  let provider!: Provider, decorations!: import('../src/commit/decorations').ChangesDecorations;
  const api = { EventEmitter: Emitter, Uri, TreeItem: class { constructor(readonly label: string, readonly collapsibleState: number) {} },
    ThemeIcon: Icon, ThemeColor: class { constructor(readonly id: string) {} }, TreeItemCollapsibleState: { Collapsed: 1, Expanded: 2, None: 0 }, TreeItemCheckboxState: { Unchecked: 0, Checked: 1 },
    workspace: { textDocuments: dirty, notebookDocuments: [] },
    commands: { registerCommand: (id: string, fn: (...args: unknown[]) => Promise<void>) => handlers.set(id, fn), executeCommand: (...args: unknown[]) => {
      calls.push(args); if (args[0] === 'branchwork.push') { assert.equal(writeDepth, 0); if (pushFailure) throw Error('push refused'); return false; }
    } }, window: { tabGroups: { all: [] }, registerFileDecorationProvider: (p: typeof decorations) => { decorations = p; return { dispose() {} }; },
      createTreeView: (id: string, options: { treeDataProvider: Provider; manageCheckboxStateManually: boolean }) => {
      if (id === 'branchwork.changes') { provider = options.treeDataProvider; assert.equal(options.manageCheckboxStateManually, true); }
      return { onDidChangeCheckboxState: boxes.event, onDidCollapseElement: collapses.event, selection };
    }, showErrorMessage: (s: string) => errors.push(s), showInformationMessage: () => {},
    async showWarningMessage(s: string, options?: { modal: boolean; detail: string }, action?: string) {
      if (!action) { warnings.push(s); return; } assert.ok(options?.modal); prompts.push({ action, detail: options.detail });
      if (modalPause) await modalPause; return consent ? action : undefined;
    }, showInputBox: () => input, showQuickPick: (items: { name: string }[]) => items.find(i => i.name === pick) } };
  // Exercise the real sidebar, guards and composer callbacks. The unrelated UI and the final native commit are test doubles.
  const requireModule = Module.prototype.require;
  const shim = t.mock.method(Module.prototype, 'require', function(this: NodeJS.Module, id: string) {
    if (id === 'vscode') return api;
    if (id === './composer') return { registerComposer: (_: Host, cb: Callbacks) => { callbacks = cb;
      return { open: async (separate?: boolean) => { opened.push({ separate, scope: await cb.read() }); }, refresh: () => { composerUpdates++; } }; } };
    const mod = requireModule.call(this, id);
    if (id === './repository' && this.filename.endsWith(path.join('commit', 'index.js'))) return { ...mod,
      commitFiles: async (repo: Repo, rows: Change[], msg: string) => {
        assert.equal(writeDepth, 1); assert.equal(repo, a); assert.deepEqual(rows, [change(file, commits >= 2 ? ' M' : 'MM')]); assert.equal(msg, 'selected only'); commits++; return oid;
      } };
    return mod;
  });
  try { const { registerCommit } = await import('../src/commit'); registerCommit(host as unknown as Host); } finally { shim.mock.restore(); }
  const run = (id: string, ...args: unknown[]) => handlers.get('branchwork.' + id)!(...args);
  const children = async (node?: ChangesNode) => provider.getChildren(node);
  const item = (node: ChangesNode) => { const i = provider.getTreeItem(node); assert.ok(!(i instanceof Promise)); return i; };
  function decoration(i: TreeItem) {
    assert.equal(i.resourceUri?.scheme, 'branchwork-changes');
    const d = decorations.provideFileDecoration(i.resourceUri!); assert.ok(d?.color);
    assert.equal(d.color, (i.iconPath as Icon).color); assert.equal(d.propagate, false); return d;
  }
  const box = (node: ChangesNode, state: number) => boxes.fire({ items: [[node, state]] });
  const roots = await children(); assert.equal(roots.length, 2); const [ra, rb] = roots; assert.ok(ra instanceof WorktreeNode && rb instanceof WorktreeNode);
  const [ia, ib] = await Promise.all(roots.map(n => provider.getTreeItem(n)));
  assert.match(String(ia.label), /main/); assert.ok(String(ia.description).includes(a.root)); assert.ok(String(ib.description).includes(b.root));
  assert.match(ia.accessibilityInformation!.label, /active for commit/); assert.notEqual((ia.iconPath as Icon).color?.id, (ib.iconPath as Icon).color?.id);
  assert.equal(decoration(ia).badge, undefined); assert.equal(decoration(ib).badge, undefined); assert.notEqual(ia.resourceUri!.path, ib.resourceUri!.path);
  assert.equal(ia.collapsibleState, 2); assert.equal(ib.collapsibleState, 1); assert.equal(a.statusReads + b.statusReads, 0, 'showing all named roots reads no status');
  async function groups(root = host.repo === a ? ra : rb) { const nodes = await children(root); assert.ok(nodes.every(n => n instanceof GroupNode)); return nodes as GroupNode[]; }
  async function contents(unversioned = false, root = host.repo === a ? ra : rb) {
    const g = (await groups(root)).find(n => n.unversioned === unversioned)!; return await children(g) as LayoutNode[];
  }
  async function nested(root = host.repo === a ? ra : rb) {
    const dir = (await contents(false, root))[0]; assert.ok(dir instanceof DirectoryNode); const node = (await children(dir))[0]; assert.ok(node instanceof FileNode); return node;
  }
  const [tracked, untracked] = await groups(ra); assert.deepEqual([tracked.label, untracked.label], ['Tracked Changes', 'Unversioned Files']);
  assert.equal(item(tracked).collapsibleState, 2); assert.equal(item(untracked).collapsibleState, 1); assert.equal(b.statusReads, 0);
  assert.equal(item(tracked).resourceUri, undefined); assert.equal(item(untracked).resourceUri, undefined);
  const log = (await contents(true))[0]; assert.equal(item(log).label, noise); assert.equal(item(log).checkboxState, 0); assert.equal(item(log).contextValue, 'branchworkFileUntracked');
  assert.equal((item(log).iconPath as Icon).color?.id, 'charts.red'); assert.equal(decoration(item(log)).badge, '?');
  assert.equal(item(log).description, '[?] Untracked'); assert.ok(!item(log).resourceUri!.path.includes(noise));
  await run('addToGitignore', log, [log]); assert.equal(prompts.at(-1)?.action, 'Add to .gitignore'); assert.ok(prompts.at(-1)?.detail.includes('/other.log'));
  await run('revertLocalChanges', log); assert.match(errors.pop()!, /untracked/);
  let refreshes = 0; provider.onDidChangeTreeData(() => { refreshes++; });
  const flat = (await contents())[0]; assert.equal(item(flat).label, file); assert.equal(item(flat).checkboxState, 0); box(flat, 1);
  const afterCheck = composerUpdates; assert.ok(afterCheck > 0); await callbacks.read(); assert.equal(composerUpdates, afterCheck, 'reading the composer must not refresh it');
  await run('toggleChangesLayout'); assert.equal(refreshes, 1); assert.equal(workspaceState.get(layoutKey), 'tree'); assert.equal(globalState.get(layoutKey), undefined);
  const dir = (await contents())[0]; assert.equal(item(dir).collapsibleState, 1); assert.equal(item(dir).checkboxState, undefined); assert.equal(item(dir).command, undefined);
  assert.equal(item(dir).resourceUri, undefined); assert.equal((item(dir).iconPath as Icon).color, undefined);
  const count = a.statusReads, treeFile = await nested(); assert.equal(a.statusReads, count, 'expansion uses the same status snapshot'); assert.equal(item(treeFile).label, 'same.txt');
  assert.equal(decoration(item(treeFile)).badge, 'M'); assert.equal((item(treeFile).iconPath as Icon).color?.id, 'charts.blue');
  assert.equal(item(treeFile).resourceUri, item(flat).resourceUri, 'the layout changes the file handle, not its semantic decoration');
  box(flat, 0); box(dir, 0); assert.equal(item(treeFile).checkboxState, 1); assert.notEqual(item(flat).id, item(treeFile).id);
  await run('openWorkingDiff', flat); assert.match(errors.pop()!, /view changed/); await run('moveToChangelist', dir); assert.match(errors.pop()!, /directory/); assert.equal(docs.length, 0);
  input = 'Review'; await run('createChangelist'); input = undefined; assert.deepEqual(await contents(), []); assert.deepEqual(await contents(true), []); assert.deepEqual(await children(dir), []);
  pick = 'Default'; await run('switchChangelist'); const fresh = await nested(); assert.equal(item(fresh).checkboxState, 1);
  pick = 'Review'; await run('moveToChangelist', fresh, [fresh, treeFile]); assert.match(errors.pop()!, /view changed/);
  await run('moveToChangelist', undefined, [fresh]); assert.match(errors.pop()!, /view changed/);
  await run('moveToChangelist', fresh, [fresh, undefined]); assert.match(errors.pop()!, /view changed/);
  const inactive = await nested(rb); await run('moveToChangelist', fresh, [fresh, inactive]); assert.match(errors.pop()!, /view changed/);
  await run('moveToChangelist', fresh); assert.deepEqual(await contents(), []); assert.deepEqual(labels(await contents(true)), [noise]);
  const inactiveReads = b.statusReads; host.refresh(); assert.equal(await nested(rb), inactive); assert.equal(b.statusReads, inactiveReads, 'active save does not poll an expanded sibling');
  collapses.fire({ element: rb }); const openedB = gate(), doneB = gate(); b.pauseStatus = doneB.wait; b.statusStarted = openedB.release;
  const abandoned = children(rb); await openedB.wait; collapses.fire({ element: rb }); doneB.release();
  assert.deepEqual(await abandoned, []); assert.equal(b.statusReads, inactiveReads + 1, 'a late read does not reopen/poll a collapsed sibling');
  await run('commit'); const hidden = opened.at(-1)!; assert.equal(hidden.separate, undefined); assert.deepEqual(hidden.scope!.checked, []);
  await assert.rejects(callbacks.submit(hidden.scope!, [fresh.change], 'hidden', false), /view changed/); assert.equal(commits, 0);
  await run('switchChangelist'); const moved = await nested(); assert.equal(item(moved).checkboxState, 1);
  await run('openCommitDialog'); const form = opened.at(-1)!; assert.equal(form.separate, true); assert.deepEqual(form.scope!.checked, [file]); const scopeA = form.scope!; assert.equal(scopeA.branch, 'main'); assert.equal(scopeA.slot, 0);
  assert.equal(await callbacks.submit(scopeA, [moved.change], 'cancel', false), false); assert.equal(prompts.at(-1)?.action, 'Commit Checked Files');
  assert.ok(prompts.at(-1)!.detail.includes(a.root)); assert.equal(commits, 0);
  callbacks.toggle(scopeA, moved.change, false); assert.equal(item(moved).checkboxState, 0);
  await assert.rejects(callbacks.submit(scopeA, [moved.change], 'unchecked', false), /view changed/);
  const empty = (await callbacks.read())!; callbacks.toggle(empty, moved.change, true); assert.equal(item(moved).checkboxState, 1);
  assert.throws(() => callbacks.toggle(scopeA, change('off-list'), true), /view changed/);
  await run('revertLocalChanges', moved, [moved]); const modal = prompts.at(-1)!;
  assert.equal(modal.action, 'Revert Local Changes'); assert.ok(modal.detail.includes(a.root) && modal.detail.includes(file)); assert.match(modal.detail, /staged \(index\) version, not HEAD/);
  assert.equal(await readFile(a.workPath(file), 'utf8'), 'disk A');
  await run('revertLocalChanges', moved, [moved, inactive]); assert.match(errors.pop()!, /exactly one/); assert.equal(prompts.at(-1), modal);
  dirty.push({ uri: Uri.file(a.workPath(file)), isDirty: true }); await run('revertLocalChanges', moved); assert.match(errors.pop()!, /dirty editor/);
  await assert.rejects(callbacks.submit(scopeA, [moved.change], 'unsaved', false), /dirty editor/); dirty.length = 0;
  const click = item(moved).command!; assert.equal(click.command, 'branchwork.openWorkingDiff'); await handlers.get(click.command)!(...click.arguments!);
  assert.deepEqual(docs, [{ name: 'HEAD-same.txt', text: 'HEAD A' }, { name: 'disk-same.txt', text: 'disk A' }]);
  assert.deepEqual(calls.pop(), ['vscode.diff', docs[0], docs[1], `${file} (HEAD ↔ Working Tree)`, { preview: true }]);
  const delay = gate(); a.pauseStatus = delay.wait; const late = run('openWorkingDiff', moved);
  await run('activateCommitRepository', rb); assert.equal(host.repo, b); const other = await nested(); assert.equal(item(other).checkboxState, 0); delay.release(); await late;
  assert.match(errors.pop()!, /view changed/); assert.equal(docs.length, 2); box(moved, 0); assert.equal(item(other).checkboxState, 0);
  await assert.rejects(callbacks.submit(scopeA, [moved.change], 'wrong repo', false), /active worktree/);
  selection.push(other); await run('openWorkingDiff', undefined); assert.match(errors.pop()!, /Select a changed file/); assert.equal(docs.length, 2);
  await run('openWorkingDiff'); assert.deepEqual(docs.slice(2).map(d => d.text), ['HEAD B', 'disk B']);
  await run('activateCommitRepository', ra); assert.equal(item(await nested()).checkboxState, 1);
  await assert.rejects(callbacks.submit(scopeA, [moved.change], 'switched back', false), /view changed/);
  const reload = gate(), started = gate(), saved = a.rows; a.rows = []; a.pauseStatus = reload.wait; a.statusStarted = started.release; host.refresh(); const obsolete = children(ra);
  await started.wait; a.rows = saved; host.refresh(); const latest = await children(ra); reload.release(); assert.strictEqual(await obsolete, latest); assert.equal(item(await nested()).checkboxState, 1);
  await run('toggleChangesLayout'); assert.deepEqual(labels(await contents()), [file]); assert.equal(item((await contents())[0]).checkboxState, 1);
  consent = true; const beforeStatusChange = (await callbacks.read())!; a.rows = [change(file, ' M'), change(noise, '??')];
  await assert.rejects(callbacks.submit(beforeStatusChange, [...beforeStatusChange.rows], 'stale status', false), /view changed/); assert.equal(commits, 0);
  a.rows = saved; host.refresh();
  const checking = gate(), resume = gate(), valid = (await callbacks.read())!; a.pauseStatus = resume.wait; a.statusStarted = checking.release;
  const lateDirty = callbacks.submit(valid, [...valid.rows], 'edited during status read', false);
  await checking.wait; dirty.push({ uri: Uri.file(a.workPath(file)), isDirty: true }); resume.release();
  await assert.rejects(lateDirty, /dirty editor/); dirty.length = 0; assert.equal(commits, 0);
  for (const throws of [false, true]) {
    pushFailure = throws; box((await contents())[0], 1); const scope = (await callbacks.read())!, wait = gate(); modalPause = wait.wait;
    const submit = () => callbacks.submit(scope, [...scope.rows], 'selected only', true); const pending = submit();
    await assert.rejects(submit(), /already in progress/); wait.release(); modalPause = undefined;
    assert.equal(await pending, true, 'push cancellation or failure does not undo or retry the local commit');
    assert.deepEqual(calls.pop(), ['branchwork.push', a.root, oid]); assert.match(warnings.pop()!, /local commit is kept/);
    assert.deepEqual((await callbacks.read())!.checked, []); await assert.rejects(submit(), /view changed/);
  }
  assert.equal(commits, 2); assert.deepEqual(errors, []);
  // With an ordinary on-disk change the explicit Commit click is sufficient (no wizard or duplicate modal).
  a.rows = [change(file, ' M')]; host.refresh(); box((await contents())[0], 1); const ordinary = (await callbacks.read())!;
  assert.equal(ordinary.rows[0].xy,' M'); const promptsBefore = prompts.length; consent = false;
  assert.ok(await callbacks.submit(ordinary, [...ordinary.rows], 'selected only', false)); assert.equal(prompts.length, promptsBefore); assert.equal(commits, 3);
  const manifest = JSON.parse(await readFile(path.resolve(__dirname, '../../src/commit/contributions.json'), 'utf8')) as {
    commands: { command: string }[]; menus: Record<string, { command: string; when: string }[]>; views: { branchwork: { id: string; type?: string }[] };
    configuration: { properties: Record<string, { enum: string[]; default: string }> } };
  const expected = ['commit', 'openCommitDialog', 'activateCommitRepository', 'createChangelist', 'switchChangelist', 'moveToChangelist', 'shelveSelected', 'shelveAll', 'restoreShelf', 'deleteShelf', 'toggleChangesLayout', 'openWorkingDiff', 'revertLocalChanges', 'addToGitignore'].map(id => 'branchwork.' + id);
  for (const id of expected) { assert.ok(handlers.has(id)); assert.ok(manifest.commands.some(c => c.command === id)); }
  assert.deepEqual(manifest.views.branchwork.map(v => v.id), ['branchwork.composer', 'branchwork.changes', 'branchwork.shelves']); assert.equal(manifest.views.branchwork[0].type, 'webview');
  const setting = manifest.configuration.properties['branchwork.commit.presentation']; assert.deepEqual(setting.enum, ['sidebar', 'dialog']); assert.equal(setting.default, 'sidebar');
  assert.ok(manifest.menus['view/title'].some(m => m.command === 'branchwork.toggleChangesLayout' && m.when === 'view == branchwork.changes'));
  assert.ok(manifest.menus['view/item/context'].some(m => m.command === click.command && m.when.includes('branchworkFile')));
});
