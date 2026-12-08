import test from 'node:test';
import assert from 'node:assert/strict';
import { Repo, type RunOptions } from '../src/git';
import { AUTHOR_SAMPLE, CHOICE_CACHE_SIZE, SnapshotChoices } from '../src/log/choices';
import { EMPTY_FILTERS, presetRange } from '../src/log/filters';
import { page, snapshot } from '../src/log/history';
import { panelReply, panelRequest } from '../src/log/panel';
import { MAX_CHOICES, PAGE } from '../src/log/protocol';
import { fixture, put } from './fixture';

const stamp = { type: 'choices', rev: 7, requestId: 2, repo: '/fixture' };
test('picker protocol accepts only bounded identities, literal children and stamped requests', () => {
  const author = { ...stamp, picker: 'author' }, path = { ...stamp, picker: 'path', directory: '-dir/[x]' };
  for (const m of [author, path, { ...path, directory: '' }]) assert.ok(panelRequest(m));
  for (const m of [{ ...author, repo: '' }, { ...path, rev: -1 }, { ...path, requestId: 1.1 }, { ...path, directory: '../tmp' },
    { ...path, directory: 'a/.GiT/b' }, { ...author, directory: '' }, { ...author, oid: '1'.repeat(40) }, { ...path, args: ['--all'] },
    { ...author, picker: 'other' }, { ...author, items: [] }]) assert.ok(!panelRequest(m));
  const authors = { ...author, items: ['A [x].* <dev+qa@example.test>'], limited: false };
  const paths = { ...path, items: [{ name: ' --[*] ', directory: true }], limited: true };
  assert.ok(panelReply(authors)); assert.ok(panelReply(paths));
  for (const m of [{ ...authors, items: Array(MAX_CHOICES + 1).fill('A') }, { ...paths, items: Array(1) }, { ...authors, items: ['A\nbad'] }, { ...authors, items: ['x'.repeat(257)] },
    { ...paths, items: [{ name: 'child/file', directory: false }] }, { ...paths, items: [{ name: '..', directory: true }] },
    { ...paths, items: [{ name: 'ok', directory: true, oid: 'untrusted' }] }, { ...paths, directory: 'd'.repeat(4095) }, { ...paths, limited: 0 }]) assert.ok(!panelReply(m));
  const q = { type: 'query', rev: 7, repo: stamp.repo, ref: 'HEAD', search: '', datePreset: 'last7' };
  assert.ok(panelRequest(q)); assert.ok(!panelRequest({ ...q, queryId: -1 })); assert.ok(!panelRequest({ ...q, datePreset: '--since=2.days' }));
  assert.ok(!panelRequest({ ...q, repo: '\0' })); assert.ok(panelReply({ ...stamp, type: 'choiceError', text: 'Limit reached' }));
});

test('real snapshot choices include off-page identities and browse literal trees rather than the checkout', async t => {
  const r = await fixture(t), other = 'Developer [Ops].* <older+1@example.test>', recent = 'Developer [Ops].* <newer@example.test>', side = 'Topic Author <topic@example.test>';
  const dir = '-project[1]', nested = `${dir}/ 子 [x]`, file = `${nested}/--all`, deleted = 'gone[1].txt';
  const data = (s: string) => `data ${Buffer.byteLength(s)}\n${s}\n`;
  const putBlob = (name: string, body: string, mode = '100644') => `M ${mode} inline ${name}\n${data(body)}`;
  const changes = (id: number, who: string, subject: string, parent: number, files = '', branch = 'main') =>
    `commit refs/heads/${branch}\nmark :${id}\nauthor ${who} 1700000000 +0000\ncommitter Builder <build@example.test> ${1700000000 + id} +0000\n${data(subject)}${parent ? `from :${parent}\n` : ''}${files}\n`;
  const records = [changes(1, other, 'needle root', 0, putBlob(file, 'one') + putBlob(deleted, 'past') + putBlob('link', dir, '120000'))];
  for (let id = 2; id <= PAGE + 3; id++) records.push(changes(id, recent, `new ${id}`, id - 1, id === 2 ? `D ${deleted}\n` : ''));
  records.push(changes(PAGE + 4, side, 'topic only', 1, putBlob('topic-only', 'side'), 'topic'));
  await r.run(['fast-import', '--quiet', '--done'], { input: records.join('') + 'done\n' });
  await put(r, 'untracked', 'not in snapshot');
  const snap = await snapshot(r), cache = new SnapshotChoices(r), ref = 'refs/heads/main';
  const front = await page(r, snap, ref, '', 0);
  assert.equal(front.commits.length, PAGE); assert.ok(front.more); assert.ok(!front.commits.some(c => c.subject === 'needle root'));
  const authors = await cache.get(snap, ref, { picker: 'author' });
  assert.deepEqual(authors, { picker: 'author', items: [recent, other].sort(), limited: false });
  assert.deepEqual((await cache.get(snap, '', { picker: 'author' })).items, [recent, other, side].sort());
  const paths = (directory: string, scope = ref) => cache.get(snap, scope, { picker: 'path', directory });
  assert.deepEqual((await paths('', '')).items, [{ name: dir, directory: true }, { name: 'link', directory: false }]);
  assert.deepEqual((await paths(dir)).items, [{ name: ' 子 [x]', directory: true }]);
  assert.deepEqual((await paths(nested)).items, [{ name: '--all', directory: false }]);
  assert.ok((await paths('', 'refs/heads/topic')).items.some(v => typeof v !== 'string' && v.name === 'topic-only'));
  for (const directory of ['link', file, '../elsewhere', '.git', 'not-in-tree']) await assert.rejects(paths(directory));
  const query = async (author: string, path: string, text = '') => (await page(r, snap, ref, text, 0, PAGE, { ...EMPTY_FILTERS, author, path })).commits.map(c => c.subject);
  for (const path of [dir, nested, file]) assert.deepEqual(await query(other, path, 'needle'), ['needle root']);
  assert.deepEqual(await query(recent, file), []); assert.deepEqual(await query('', deleted), ['new 2', 'needle root']);
  // Capture a different tip without updating any files. A previous snapshot and its cached lists stay frozen.
  await r.run(['update-ref', ref, snap.refs.find(x => x.name === 'refs/heads/topic')!.oid]);
  assert.strictEqual(await cache.get(snap, ref, { picker: 'author' }), authors);
  const advanced = await snapshot(r); assert.deepEqual((await cache.get(advanced, 'HEAD', { picker: 'author' })).items, [other, side].sort());
  assert.ok((await cache.get(advanced, 'HEAD', { picker: 'path', directory: '' })).items.some(v => typeof v !== 'string' && v.name === 'topic-only'));
});

test('choice budgets cap reads, replies and the snapshot cache; bad filenames are not lossy aliases', async () => {
  class MemoryRepo extends Repo {
    calls: { args: readonly string[]; opts: RunOptions }[] = []; boundary = false;
    override async runBytes(args: readonly string[], opts: RunOptions = {}) {
      this.calls.push({ args, opts });
      if (this.boundary && args[0] === 'log') return Buffer.from('A <a@example.test>\0'.repeat(AUTHOR_SAMPLE) + 'Beyond budget <b@example.test>\0');
      if (args[0] === 'log') return Buffer.from(Array.from({ length: MAX_CHOICES + 2 }, (_, i) => `Author ${i} <a${i}@example.test>\0`).join(''));
      const h = `100644 blob ${'c'.repeat(40)}\t`;
      if (this.boundary) return Buffer.from(Array.from({ length: MAX_CHOICES + 1 }, (_, i) => `${h}f${i}\0`).join(''));
      return Buffer.concat([Buffer.from(h), Buffer.from([0xff, 0]), Buffer.from(`${h}.git\0${h}valid [1]\0`)]);
    }
  }
  const repo = new MemoryRepo('/fake'), c = new SnapshotChoices(repo), snap = { refs: [], head: 'a'.repeat(40), branch: '' };
  const a = await c.get(snap, '', { picker: 'author' }); assert.equal(a.limited, true); assert.equal(a.items.length, MAX_CHOICES);
  assert.ok(repo.calls[0].args.includes(`--max-count=${AUTHOR_SAMPLE + 1}`)); assert.equal(repo.calls[0].opts.input, snap.head + '\n');
  const p = await c.get(snap, '', { picker: 'path', directory: '' }); assert.deepEqual(p.items, [{ name: 'valid [1]', directory: false }]); assert.ok(p.limited);
  assert.strictEqual(await c.get({ ...snap }, 'HEAD', { picker: 'path', directory: '' }), p); assert.equal(repo.calls.length, 2);
  assert.ok(repo.calls.every(x => x.opts.maxBytes === 256 * 1024 && x.opts.timeoutMs === 5000 && x.opts.env?.GIT_NO_LAZY_FETCH === '1' && x.opts.env.GIT_ALLOW_PROTOCOL === ''));
  assert.ok(!repo.calls[1].args.includes('-r')); assert.deepEqual(repo.calls[1].args.slice(-2), [snap.head, '--']);
  for (let i = 0; i < CHOICE_CACHE_SIZE; i++) await c.get({ ...snap, head: i.toString(16).padStart(40, '0') }, '', { picker: 'path', directory: '' });
  const n = repo.calls.length; await c.get(snap, '', { picker: 'author' }); assert.equal(repo.calls.length, n + 1, 'evict old snapshot results');
  repo.boundary = true; const other = { ...snap, head: 'f'.repeat(40) };
  assert.deepEqual(await c.get(other, '', { picker: 'author' }), { picker: 'author', items: ['A <a@example.test>'], limited: true });
  const crowded = await c.get(other, 'HEAD', { picker: 'path', directory: '' }); assert.equal(crowded.items.length, MAX_CHOICES); assert.ok(crowded.limited);
  await assert.rejects(c.get(snap, '--all', { picker: 'author' }), /snapshot/);
});

test('date presets use inclusive host-local days across midnight, DST, leap day and New Year', () => {
  const prev = process.env.TZ;
  try {
    process.env.TZ = 'America/New_York'; const now = new Date('2024-03-11T03:30:00Z'); // still March 10 locally
    assert.deepEqual(presetRange('all', now), { since: '', until: '' });
    assert.deepEqual(presetRange('today', now), { since: '2024-03-10', until: '2024-03-10' });
    assert.deepEqual(presetRange('yesterday', now), { since: '2024-03-09', until: '2024-03-09' });
    assert.deepEqual(presetRange('last7', now), { since: '2024-03-04', until: '2024-03-10' });
    assert.deepEqual(presetRange('last30', now), { since: '2024-02-10', until: '2024-03-10' });
    assert.deepEqual(presetRange('last7', new Date(2025, 0, 2)), { since: '2024-12-27', until: '2025-01-02' });
  } finally { if (prev === undefined) delete process.env.TZ; else process.env.TZ = prev; }
});
