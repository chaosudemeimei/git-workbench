import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { cleanup, fixture as createFixture, put } from './fixture';
import { Repo } from '../src/git';
import { BLAME_BYTES, blameLine, commitDiff, commitInfo } from '../src/insight/blame';
import { defaults, eligible, LocalHistory } from '../src/insight/history';
import { fileWithin, safeRelative } from '../src/insight/paths';

// macOS temp directories can be reached through a system-level alias; fixtures use the actual local root.
async function fixture(t: TestContext) {
  const r = await createFixture(t); return new Repo(await realpath(r.root), r.gitPath);
}
async function privateDir(t: TestContext) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'branchwork-insight-')));
  t.after(() => cleanup(root));
  return realpath(root);
}
async function historyFixture(t: TestContext) {
  const repo = await fixture(t), external = await privateDir(t);
  const history = new LocalHistory(path.join(external, 'history'), () => [repo.root]);
  return { repo, external, history, root: repo.root };
}

test('porcelain attribution, complete commit metadata and actual root/renamed-blob diffs', async t => {
  const repo = await fixture(t), old = '-draft [一].txt', file = 'new [二] #.txt';
  const original = 'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\n';
  const edited = original.replace('seven', 'seven changed');
  await put(repo, old, original); await repo.run(['add', '--', old]);
  await repo.run(['commit', '-qm', 'Initial subject', '-m', 'Body with [text](command:unrelated).\nMore details.']);
  const first = (await repo.run(['rev-parse', 'HEAD'])).trim();
  const line = await blameLine(repo, old, 1, original);
  assert.equal(line?.oid, first); assert.equal(line.file, old); assert.equal(line.author, 'Test Author');
  const info = await commitInfo(repo, first);
  assert.deepEqual(info.parents, []); assert.equal(info.author.email, 'author@example.test');
  assert.equal(info.committer.name, 'Test Author'); assert.ok(info.author.date.startsWith(new Date(line.time).toISOString()));
  assert.equal(info.message, 'Initial subject\n\nBody with [text](command:unrelated).\nMore details.\n');
  assert.deepEqual(await commitDiff(repo, first, old), { before: '', after: original, beforeFile: old, afterFile: old, parent: undefined });
  await repo.run(['mv', '--', old, file]); await put(repo, file, edited); await repo.run(['commit', '-qam', 'Rename and change line 7']);
  const second = (await repo.run(['rev-parse', 'HEAD'])).trim();
  const inherited = await blameLine(repo, file, 1, edited);
  assert.equal(inherited?.file, old); assert.equal(inherited.oid, first);
  assert.equal((await blameLine(repo, file, 7, edited))?.oid, second);
  await put(repo, file, 'working tree is unrelated to the commit diff\n');
  assert.deepEqual(await commitDiff(repo, second, file), { before: original, after: edited, beforeFile: old, afterFile: file, parent: first });
  await assert.rejects(commitDiff(repo, '--all', file)); await assert.rejects(commitDiff(repo, second, '../other'));
});

test('dirty editor and working/index lines never borrow blame from their old line number', async t => {
  const repo = await fixture(t), file = 'notes.txt', original = 'first\nsecond\nthird\n';
  await put(repo, file, original); await repo.run(['add', '.']); await repo.run(['commit', '-qm', 'base']);
  const head = (await repo.run(['rev-parse', 'HEAD'])).trim();
  const disk = 'first is staged\nsecond\nthird\n'; await put(repo, file, disk); await repo.run(['add', '--', file]);
  assert.equal(await blameLine(repo, file, 1, disk), undefined);
  const editor = 'inserted in editor\n' + disk;
  assert.equal(await blameLine(repo, file, 1, editor), undefined); assert.equal(await blameLine(repo, file, 2, editor), undefined);
  assert.equal((await blameLine(repo, file, 3, editor))?.oid, head);
  assert.equal(await blameLine(repo, file, 5, editor), undefined);
  assert.equal(await blameLine(repo, file, 0, editor), undefined);
  assert.equal(await blameLine(repo, file, 1, editor, () => false), undefined);
  assert.equal(await blameLine(repo, file, 1, 'a'.repeat(BLAME_BYTES + 1)), undefined);
  await repo.run(['rm', '--cached', '--', file]); // Still on disk and in HEAD, no longer tracked in the index.
  assert.equal(await blameLine(repo, file, 2, original), undefined);
  await put(repo, 'new.txt', 'untracked\n'); assert.equal(await blameLine(repo, 'new.txt', 1, 'untracked\n'), undefined);
  await repo.run(['add', '--', 'new.txt']); assert.equal(await blameLine(repo, 'new.txt', 1, 'untracked\n'), undefined);
  await put(repo, 'bom.txt', '\ufefffirst\r\nsecond\r\n'); await repo.run(['add', '--', 'bom.txt']); await repo.run(['commit', '-qm', 'UTF-8 BOM']);
  assert.equal((await blameLine(repo, 'bom.txt', 1, 'first\r\nsecond\r\n'))?.oid, (await repo.run(['rev-parse', 'HEAD'])).trim());
});

test('private snapshots compare the selected version, restore exact bytes and keep the preimage', async t => {
  const { repo, history, root } = await historyFixture(t), file = 'src/note.txt';
  const initial = Buffer.from('\ufeffα\r\nline\r\n'), next = 'short\n', beforeRestore = 'unsnapshotted longer text on disk\n';
  await put(repo, file, initial);
  const first = await history.capture(root, file, defaults); assert.ok(first);
  assert.equal((await history.capture(root, file, defaults))?.id, first.id);
  await put(repo, file, next); const second = await history.capture(root, file, defaults); assert.ok(second);
  await put(repo, file, beforeRestore);
  assert.equal(await history.snapshotText(root, file, first.id, defaults), 'α\r\nline\r\n');
  assert.equal(await history.snapshotText(root, file, second.id, defaults), next);
  const plan = await history.prepareRestore(root, file, first.id, defaults); assert.equal(plan.currentText, beforeRestore);
  assert.equal(await history.restore(plan, defaults, () => true), true);
  assert.deepEqual(await readFile(repo.workPath(file)), initial); // EOL and BOM preserved; shorter restore truncated correctly.
  const all = await history.list(root, file, defaults); assert.equal(all.length, 3);
  assert.equal(await history.snapshotText(root, file, all[0].id, defaults), beforeRestore);
  await assert.rejects(history.restore(plan, defaults, () => true));
  assert.equal(await history.restore(await history.prepareRestore(root, file, first.id, defaults), defaults, () => true), false);
  assert.equal(await repo.run(['status', '--short', '--untracked-files=all']), '?? src/note.txt\n');
  assert.ok((await readdir(history.directory)).every(n => !n.includes('note') && n.endsWith('.snap')));
  if (process.platform !== 'win32') {
    assert.equal((await lstat(history.directory)).mode & 0o077, 0);
    assert.equal((await lstat(path.join(history.directory, first.id))).mode & 0o077, 0);
  }
});

test('per-file retention, shared byte quota and scoped IDs across roots with the same relative file', async t => {
  const { repo: a, history } = await historyFixture(t), b = await fixture(t), f = 'same.txt';
  const opts = { ...defaults, maxVersions: 2, maxTotalBytes: 9 };
  async function save(repo: typeof a, value: string) { await put(repo, f, value); const s = await history.capture(repo.root, f, opts); assert.ok(s); return s; }
  const a1 = await save(a, '111'), a2 = await save(a, '222'), a3 = await save(a, '333');
  assert.deepEqual((await history.list(a.root, f, opts)).map(e => e.id), [a3.id, a2.id]);
  await assert.rejects(history.snapshotText(a.root, f, a1.id, opts));
  const b1 = await save(b, '333'); assert.notEqual(b1.id, a3.id);
  await assert.rejects(history.snapshotText(a.root, f, b1.id, opts));
  await assert.rejects(history.prepareRestore(b.root, f, a3.id, opts));
  await save(b, '44'); await save(b, '55555');
  const entries = [...await history.list(a.root, f, opts), ...await history.list(b.root, f, opts)];
  assert.ok(entries.reduce((size, e) => size + e.size, 0) <= 9);
  assert.deepEqual(await history.list(a.root, f, opts), []);
  assert.equal((await history.list(b.root, f, opts)).length, 2);
});

test('ignore policy, credentials, binary contents, oversized files and disabled history never get stored', async t => {
  const { repo, history, root } = await historyFixture(t), opts = { ...defaults, maxFileBytes: 6, exclude: ['private/', './docs/omit.txt'] };
  for (const f of ['.git/config', '.env', '.ENV.production', '.envrc', '.ssh/config', 'src/id_ed25519', '.netrc', '.npmrc', '.aws/config',
    'config/credentials.json', 'client_secret_example.json', 'app/secrets.yaml', 'prod.pem', 'keystore.jks', 'sub/node_modules/pkg/x',
    'vendor/lib', '.venv/x', 'PRIVATE/file', 'docs/omit.txt', 'images/p.png', '../outside', 'C:/external', 'x:stream', 'x/.Git /config']) {
    assert.equal(eligible(root, f, opts), false, f);
    assert.equal(await history.capture(root, f, opts), undefined);
  }
  assert.equal(eligible(path.join(root, 'node_modules', 'pkg'), 'index.ts', opts), false);
  assert.equal(eligible(root, 'privateer/a', opts), true);
  for (const body of [Buffer.from([0x61, 0, 0x62]), Buffer.from([0xff, 0xfe]), Buffer.from([7]), Buffer.from('1234567')]) {
    await put(repo, 'odd.txt', body); assert.equal(await history.capture(root, 'odd.txt', opts), undefined);
  }
  await put(repo, 'odd.txt', '-----BEGIN OPENSSH PRIVATE KEY-----\nplaceholder only\n');
  assert.equal(await history.capture(root, 'odd.txt', defaults), undefined);
  await put(repo, 'odd.txt', 'ok');
  assert.equal(await history.capture(root, 'odd.txt', { ...opts, enabled: false }), undefined);
  assert.equal(await history.capture(root, 'odd.txt', opts, () => false), undefined);
  await assert.rejects(lstat(history.directory), { code: 'ENOENT' });
  const saved = await history.capture(root, 'odd.txt', opts); assert.ok(saved);
  assert.deepEqual(await history.list(root, 'odd.txt', { ...opts, enabled: false }), []);
  await assert.rejects(history.snapshotText(root, 'odd.txt', saved.id, { ...opts, exclude: ['odd.txt'] }));
});

test('restore refuses stale disk bytes, dirty/changed editor and late changes after backup', async t => {
  const { repo, history, root } = await historyFixture(t), f = 'doc.txt';
  await put(repo, f, 'old'); const saved = await history.capture(root, f, defaults); assert.ok(saved);
  await put(repo, f, 'now'); const prepare = () => history.prepareRestore(root, f, saved.id, defaults);
  let plan = await prepare(); await put(repo, f, 'new'); // Same byte length, different contents.
  await assert.rejects(history.restore(plan, defaults, () => true));
  plan = await prepare(); await assert.rejects(history.restore(plan, defaults, () => false));
  plan = await prepare(); await assert.rejects(history.restore(plan, { ...defaults, enabled: false }, () => true));
  plan = await prepare();
  const hash = createHash('sha256').update('new').digest('hex');
  await assert.rejects(history.restore(plan, defaults, () => !readdirSync(history.directory).some(n => n.includes(hash))));
  assert.equal(await readFile(repo.workPath(f), 'utf8'), 'new');
  // A byte-identical replacement during confirmation is a different target and must not be overwritten either.
  plan = await prepare(); await rename(repo.workPath(f), repo.workPath('previous.txt')); await put(repo, f, 'new');
  await assert.rejects(history.restore(plan, defaults, () => true)); assert.equal(await readFile(repo.workPath(f), 'utf8'), 'new');
});

test('containment rejects directory junctions/symlinks, hardlinks, redirected stores and snapshot ID tampering', async t => {
  const { repo, root, history, external } = await historyFixture(t), f = 'ordinary/file.txt';
  await put(repo, f, 'safe'); const saved = await history.capture(root, f, defaults); assert.ok(saved);
  for (const unsafe of ['../sibling', 'a/../b', 'something\\bad', 'file:ads', 'con.txt', 'GIT~1/config', '/outside', '.git/config', 'bad\0name']) {
    assert.throws(() => safeRelative(unsafe));
  }
  assert.equal(fileWithin(root, path.join(root + '-other', 'f')), undefined);
  assert.equal(fileWithin(root, repo.workPath(f)), f);
  await assert.rejects(history.snapshotText(root, f, '../' + saved.id, defaults));
  await assert.rejects(new LocalHistory(repo.workPath('nested/storage')).capture(root, f, defaults));
  await assert.rejects(lstat(repo.workPath('nested')), { code: 'ENOENT' });
  const redirected = path.join(external, 'redirected');
  await symlink(root, redirected, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(new LocalHistory(path.join(redirected, 'ordinary', 'store')).capture(root, f, defaults));
  await assert.rejects(lstat(repo.workPath('ordinary/store')), { code: 'ENOENT' });
  const other = path.join(external, 'other'); await mkdir(other); await writeFile(path.join(other, 'file.txt'), 'outside');
  await symlink(other, repo.workPath('linked'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(await history.capture(root, 'linked/file.txt', defaults), undefined);
  await assert.rejects(new LocalHistory(path.join(repo.workPath('linked'), 'storage')).capture(root, f, defaults));
  await link(path.join(other, 'file.txt'), repo.workPath('hard.txt'));
  assert.equal(await history.capture(root, 'hard.txt', defaults), undefined);
  await put(repo, f, 'current'); const plan = await history.prepareRestore(root, f, saved.id, defaults);
  await rename(repo.workPath('ordinary'), repo.workPath('previous'));
  await symlink(other, repo.workPath('ordinary'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(history.restore(plan, defaults, () => true)); assert.equal(await readFile(path.join(other, 'file.txt'), 'utf8'), 'outside');
  await put(repo, 'normal.txt', 'same size'); const s = await history.capture(root, 'normal.txt', defaults); assert.ok(s);
  await writeFile(path.join(history.directory, s.id), 'bad bytes');
  await assert.rejects(history.prepareRestore(root, 'normal.txt', s.id, defaults));
});
