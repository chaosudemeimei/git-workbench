import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { link, readFile, realpath, symlink, unlink } from 'node:fs/promises';
import { Repo, type RunOptions } from '../src/git';
import { boundedStatus, branchLabel, canRevert, groupChanges, statusAppearance, statusLimit, WorktreeNode } from '../src/commit/changesTree';
import { applyFileAction, ignorePattern, prepareFileAction } from '../src/commit/fileActions';
import { DirectoryNode, type LayoutNode } from '../src/commit/layout';
import { type Change, nul } from '../src/commit/repository';
import { fixture, put } from './fixture';

// Tests use only the runner's isolated Git identity/config and disposable worktrees (including on Windows).
async function sandbox(t: TestContext) { const r = await fixture(t); return new Repo(await realpath(r.root)); }
async function row(repo: Repo, file: string, xy?: string): Promise<Change> {
  const found = (await boundedStatus(repo)).find(c => c.path === file && (!xy || c.xy === xy));
  assert.ok(found, `expected ${xy ?? 'a change'} for ${file}`); return found;
}
const stage = (repo: Repo) => repo.runBytes(['ls-files', '--stage', '-z']);
const ids = (nodes: LayoutNode[]): string[] => nodes.flatMap(n => [n.id, ...(n instanceof DirectoryNode ? ids(n.children) : [])]);
const guard = () => {};

test('root metadata reports branch, unborn and detached HEAD without needing a status inventory', async t => {
  const repo = await sandbox(t); assert.equal(await branchLabel(repo), 'main (unborn)');
  await put(repo, 'a', 'one'); await repo.run(['add', '--', 'a']); await repo.run(['commit', '-qm', 'base']);
  assert.equal(await branchLabel(repo), 'main'); const oid = (await repo.run(['rev-parse', 'HEAD'])).trim();
  await repo.run(['checkout', '--detach', '-q', oid]); assert.equal(await branchLabel(repo), `Detached HEAD @ ${oid.slice(0, 12)}`);
});

test('even workspaces larger than the theme palette have distinct root accents and explicit identities', () => {
  const roots = Array.from({ length: 64 }, (_, i) => new WorktreeNode(new Repo(`project/${i}/same`), i));
  assert.equal(new Set(roots.map(r => JSON.stringify(r.accent))).size, roots.length);
  assert.equal(new Set(roots.map(r => r.id)).size, roots.length);
});

test('Git alone determines ignored paths; groups keep tracked logs, untracked logs and both rows for a recreation', async t => {
  const repo = await sandbox(t);
  await put(repo, '.gitignore', '/ignored.log\n'); await put(repo, 'dir/tracked.log', 'base'); await put(repo, 'dir/recreated', 'keep');
  await repo.run(['add', '--', '.gitignore', 'dir/tracked.log', 'dir/recreated']); await repo.run(['commit', '-qm', 'base']);
  await put(repo, 'dir/tracked.log', 'modified'); await put(repo, 'dir/loose.log', 'untracked'); await put(repo, 'ignored.log', 'ignored');
  await repo.run(['rm', '--cached', '--', 'dir/recreated']); const rows = await boundedStatus(repo);
  assert.ok(!rows.some(c => c.path === 'ignored.log'));
  for (const mode of ['flat', 'tree'] as const) {
    const s = groupChanges({ repo, mode, list: 'Default', generation: 1 }, rows), [tracked, unversioned] = s.groups;
    assert.deepEqual([tracked.count, unversioned.count], [2, 2]);
    assert.deepEqual(s.files.get('dir/recreated')!.map(f => f.change.xy), ['D ', '??']);
    assert.equal(s.files.get('dir/tracked.log')![0].change.xy, ' M'); assert.equal(s.files.get('dir/loose.log')![0].change.xy, '??');
    const handles = s.groups.flatMap(g => [g.id, ...ids(g.children)]); assert.equal(new Set(handles).size, handles.length);
  }
  await assert.rejects(prepareFileAction(repo, await row(repo, 'dir/recreated', '??'), 'ignore'), /changed/);
  await assert.rejects(prepareFileAction(repo, await row(repo, 'dir/recreated', 'D '), 'revert'), /requires an unstaged/);
  assert.equal(await readFile(repo.workPath('dir/recreated'), 'utf8'), 'keep');
});

test('all primary statuses have text, badges and theme icons; conflicts are not reported as simple additions/deletions', () => {
  for (const [xy, badge, icon, color, text] of [
    [' M', 'M', 'diff-modified', 'charts.blue', 'Worktree: modified'], ['AM', 'A', 'diff-added', 'charts.green', 'Index: added; Worktree: modified'],
    ['??', '?', 'question', 'charts.red', 'Untracked'], [' D', 'D', 'diff-removed', 'descriptionForeground', 'Worktree: deleted'],
    ['R ', 'R', 'diff-renamed', 'charts.purple', 'Index: renamed']
  ]) assert.deepEqual(statusAppearance(xy), { badge, text, icon, color });
  for (const xy of ['AA', 'DD', 'AU', 'UA', 'DU', 'UD', 'UU']) {
    const s = statusAppearance(xy); assert.equal(s.badge, '!'); assert.equal(s.icon, 'warning'); assert.match(s.text, /Conflict/);
  }
  for (const xy of ['??', 'A ', 'M ', 'R ', 'RM', 'C ', 'UU', 'AA', 'DD', ' T', 'Tm']) assert.equal(canRevert({ path: 'a', xy }), false);
  for (const xy of [' M', ' D', 'MM', 'AM', 'MD', 'AD']) assert.equal(canRevert({ path: 'a', xy }), true);
});

test('a bounded status request rejects too many rows instead of silently offering a partial worktree', async () => {
  class Noisy extends Repo {
    override async runBytes(args: readonly string[], options?: RunOptions) {
      assert.ok(args.includes('--untracked-files=all') && args.includes('--no-optional-locks'));
      assert.ok(options?.maxBytes && options.maxBytes <= 2 << 20); assert.ok(options?.timeoutMs && options.timeoutMs <= 15000);
      return nul(Array.from({ length: statusLimit + 1 }, (_, i) => `?? ${i}.log`));
    }
  }
  await assert.rejects(boundedStatus(new Noisy('unused')), /More than 10000 changes/);
});

test('reverting a modification or deletion restores only the staged working copy, never HEAD or other index entries', async t => {
  const repo = await sandbox(t), file = 'dir/-- name[1].txt';
  await put(repo, file, 'HEAD\n'); await put(repo, 'other', 'base'); await repo.run(['add', '--', file, 'other']); await repo.run(['commit', '-qm', 'base']);
  const head = await repo.run(['rev-parse', 'HEAD']);
  await put(repo, file, 'staged\n'); await put(repo, 'other', 'other staged'); await repo.run(['add', '--', file, 'other']);
  await put(repo, file, 'disk only'); await put(repo, 'other', 'other disk'); await put(repo, 'loose.log', 'never delete');
  const index = await stage(repo);
  for (const xy of ['MM', 'MD']) {
    if (xy === 'MD') await unlink(repo.workPath(file));
    const plan = await prepareFileAction(repo, await row(repo, file, xy), 'revert'); await applyFileAction(plan, guard);
    assert.equal(await readFile(repo.workPath(file), 'utf8'), 'staged\n'); assert.deepEqual(await stage(repo), index);
    assert.equal(await readFile(repo.workPath('other'), 'utf8'), 'other disk'); assert.equal(await repo.run(['rev-parse', 'HEAD']), head);
    await row(repo, file, 'M ');
  }
  await assert.rejects(prepareFileAction(repo, await row(repo, file, 'M '), 'revert'), /Staged-only/);
  await assert.rejects(prepareFileAction(repo, await row(repo, 'loose.log', '??'), 'revert'), /untracked/);
  assert.equal(await readFile(repo.workPath('loose.log'), 'utf8'), 'never delete');
  await unlink(repo.workPath(file)); await put(repo, file + '/precious.log', 'do not remove this directory');
  await assert.rejects(prepareFileAction(repo, await row(repo, file), 'revert'), /regular file|requires an unstaged|changed/);
  assert.equal(await readFile(repo.workPath(file + '/precious.log'), 'utf8'), 'do not remove this directory');
});

test('same XY does not authorize discarding a newer edit or using a different staged blob', async t => {
  const repo = await sandbox(t), file = 'one'; await put(repo, file, 'base'); await repo.run(['add', '--', file]); await repo.run(['commit', '-qm', 'base']);
  await put(repo, file, 'index one'); await repo.run(['add', '--', file]); await put(repo, file, 'disk one');
  const capture = async () => prepareFileAction(repo, await row(repo, file, 'MM'), 'revert');
  const first = await capture(); await put(repo, file, 'disk two'); await assert.rejects(applyFileAction(first, guard), /changed/);
  assert.equal(await readFile(repo.workPath(file), 'utf8'), 'disk two');
  const next = await capture(); await put(repo, file, 'index two'); await repo.run(['add', '--', file]); await put(repo, file, 'disk two');
  await assert.rejects(applyFileAction(next, guard), /changed/); assert.equal(await repo.run(['show', ':one']), 'index two');
  const pinned = await capture(); await assert.rejects(applyFileAction(pinned, () => { throw Error('unsaved editor'); }), /unsaved editor/);
  assert.equal(await readFile(repo.workPath(file), 'utf8'), 'disk two');
});

test('literal ignore rules escape Git syntax and never accept a second line, root metadata or a traversal', () => {
  assert.equal(ignorePattern('dir/!#a [*]?z'), String.raw`/dir/\!\#a\ \[\*\]\?z`);
  assert.equal(ignorePattern('trailing  '), '/trailing\\ \\ ');
  if (process.platform !== 'win32') assert.equal(ignorePattern('a\\b'), String.raw`/a\\b`);
  for (const file of ['.gitignore', '../x', './x', '.git/config', 'x\r\n!everything', 'x\nfoo', '/abs', 'dir/', '']) assert.throws(() => ignorePattern(file));
});

test('root ignore append preserves existing bytes, CRLF, the index and similar filenames in other directories', async t => {
  const repo = await sandbox(t), old = Buffer.from('\ufeff# keep\r\n/previous.log'), file = 'cache/[a] #!.log';
  await put(repo, '.gitignore', old); await put(repo, 'tracked.log', 'base'); await repo.run(['add', '--', '.gitignore', 'tracked.log']); await repo.run(['commit', '-qm', 'base']);
  await put(repo, 'tracked.log', 'changed'); for (const f of [file, 'cache/a #!.log', 'other/' + file]) await put(repo, f, 'keep');
  const index = await stage(repo), before = await row(repo, file, '??'), plan = await prepareFileAction(repo, before, 'ignore');
  assert.equal(plan.pattern, String.raw`/cache/\[a\]\ \#\!.log`); await applyFileAction(plan, guard);
  assert.deepEqual(await readFile(repo.workPath('.gitignore')), Buffer.concat([old, Buffer.from(`\r\n${plan.pattern}\r\n`)]));
  assert.deepEqual(await stage(repo), index); assert.equal(await readFile(repo.workPath(file), 'utf8'), 'keep');
  const after = await boundedStatus(repo); assert.ok(!after.some(c => c.path === file));
  for (const f of ['cache/a #!.log', 'other/' + file, 'tracked.log']) assert.ok(after.some(c => c.path === f));
  await assert.rejects(prepareFileAction(repo, await row(repo, 'tracked.log', ' M'), 'ignore'), /Only a single untracked/);
  await assert.rejects(applyFileAction(plan, guard), /changed/);
});

test('ignore creates a missing rules file exclusively and refuses concurrently edited or binary rules', async t => {
  const repo = await sandbox(t), file = 'build.log'; await put(repo, file, 'do not delete');
  const target = await row(repo, file, '??'), plan = await prepareFileAction(repo, target, 'ignore');
  await put(repo, '.gitignore', '# new file'); await assert.rejects(applyFileAction(plan, guard), /changed/);
  assert.equal(await readFile(repo.workPath('.gitignore'), 'utf8'), '# new file');
  const edited = await prepareFileAction(repo, target, 'ignore'); await put(repo, '.gitignore', '# newer edit');
  await assert.rejects(applyFileAction(edited, guard), /changed/); assert.equal(await readFile(repo.workPath('.gitignore'), 'utf8'), '# newer edit');
  const binary = Buffer.from([0xff, 0]); await put(repo, '.gitignore', binary); await assert.rejects(prepareFileAction(repo, target, 'ignore'), /UTF-8/);
  assert.deepEqual(await readFile(repo.workPath('.gitignore')), binary);
  await unlink(repo.workPath('.gitignore')); await applyFileAction(await prepareFileAction(repo, target, 'ignore'), guard);
  assert.equal(await readFile(repo.workPath('.gitignore'), 'utf8'), '/build.log\n'); assert.equal(await readFile(repo.workPath(file), 'utf8'), 'do not delete');
});

test('hardlinked rules and untracked symlinks are not followed', async t => {
  const repo = await sandbox(t); await put(repo, 'sentinel', '# keep this exactly'); await put(repo, 'one.log', 'keep file');
  const target = await row(repo, 'one.log', '??'); await link(repo.workPath('sentinel'), repo.workPath('.gitignore'));
  await assert.rejects(prepareFileAction(repo, target, 'ignore'), /hardlinked/); await unlink(repo.workPath('.gitignore'));
  try { await symlink(repo.workPath('sentinel'), repo.workPath('.gitignore'), 'file'); }
  catch (e) { if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes((e as NodeJS.ErrnoException).code ?? '')) { t.diagnostic('File symlinks unavailable; hardlink rejection was checked.'); return; } throw e; }
  await assert.rejects(prepareFileAction(repo, target, 'ignore'), /regular file/); await unlink(repo.workPath('.gitignore'));
  await symlink(repo.workPath('sentinel'), repo.workPath('pointer'), 'file'); await assert.rejects(prepareFileAction(repo, await row(repo, 'pointer', '??'), 'ignore'), /regular file/);
  assert.equal(await readFile(repo.workPath('sentinel'), 'utf8'), '# keep this exactly');
});
