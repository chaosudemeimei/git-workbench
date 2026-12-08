import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixture';
import type { Repo } from '../src/git';
import { EMPTY_FILTERS, localDayStart, type LogFilters } from '../src/log/filters';
import { graph, page, snapshot } from '../src/log/history';
import { PAGE } from '../src/log/protocol';

// Import exact trees, identities, dates and parents without depending on the host's clock or checkout rules.
const author = '林 [Ops].* <Dev+qa[1]@example.test>', marker = 'Room [X].+';
interface Change { subject: string; file?: string; at: number; parent?: string; merge?: string; branch?: string; who?: string; body?: string }
async function history(repo: Repo, changes: Change[]) {
  const data = (text: string) => `data ${Buffer.byteLength(text)}\n${text}\n`;
  const input = changes.map((c, i) => `commit refs/heads/${c.branch ?? 'main'}\nmark :${i + 1}\n` +
    `author ${c.who ?? author} 946684800 +1100\ncommitter Build Bot <bot@example.test> ${c.at} -0700\n` +
    data(c.subject + '\n\n' + (c.body ?? marker)) + (c.parent ? `from ${c.parent}\n` : '') + (c.merge ? `merge ${c.merge}\n` : '') +
    (c.file ? `M 100644 inline ${c.file}\n` + data(c.subject) : '') + '\n');
  await repo.run(['fast-import', '--quiet', '--done'], { input: input.join('') + 'done\n' });
}
const subjects = (p: Awaited<ReturnType<typeof page>>) => p.commits.map(c => c.subject);

test('real Git intersects immutable ref, literal name/email, body, local date bounds and file/directory before paging', async t => {
  const repo = await fixture(t), day = '2024-03-10', dir = '-项目[one]', file = `${dir}/data[1].txt`;
  const start = new Date(2024, 2, 10).getTime() / 1000, next = new Date(2024, 2, 11).getTime() / 1000;
  await history(repo, [
    { subject: 'too early', at: start - 1, file },
    { subject: 'opening', at: start, file, parent: ':1' },
    { subject: 'clock skew', at: start - 7200, file, parent: ':2' },
    { subject: 'wrong identity', at: start + 1, who: '林 OpsZZ <devvqa1@example.test>', file, parent: ':3' },
    { subject: 'wrong file', at: start + 2, file: `${dir}/data1.txt`, parent: ':4' },
    { subject: 'wrong message', at: start + 3, file, parent: ':5', body: 'Room XXX' },
    { subject: 'nested', at: start + 4, file: `${dir}/deeper/a b`, parent: ':6' },
    { subject: 'closing', at: next - 1, file, parent: ':7' },
    { subject: 'next midnight', at: next, file, parent: ':8' },
    { subject: 'option path', at: next + 1, file: '--all', parent: ':9' },
    { subject: 'other branch', at: start + 5, file, parent: ':2', branch: 'topic' }
  ]);
  const snap = await snapshot(repo), branch = 'refs/heads/main';
  const f = { author: '林 [ops].*', since: day, until: day, path: file };
  const query = (filters: LogFilters, ref = branch, search = 'ROOM [x].+', skip = 0, count = PAGE) => page(repo, snap, ref, search, skip, count, filters);
  const one = await query(f, branch, marker, 0, 1); assert.deepEqual(subjects(one), ['closing']); assert.ok(one.more); assert.ok(!one.capped);
  await history(repo, [{ subject: 'later import', at: start + 10, file, parent: snap.head }]);
  const two = await query(f, branch, marker, 1, 1); assert.deepEqual(subjects(two), ['opening']); assert.ok(!two.more); assert.ok(!two.capped);
  assert.ok([...one.commits, ...two.commits].every(c => c.date.slice(0, 10) === day), 'row dates use the local commit day, not the supplied author date/offset');
  assert.deepEqual(subjects(await page(repo, await snapshot(repo), branch, marker, 0, PAGE, f)), ['later import', 'closing', 'opening']);
  assert.deepEqual(subjects(await query({ ...f, author: 'dev+QA[1]@EXAMPLE.test' })), ['closing', 'opening']);
  assert.deepEqual(subjects(await query(f, 'refs/heads/topic')), ['other branch', 'opening']);
  assert.deepEqual(subjects(await query(f, '')).sort(), ['closing', 'opening', 'other branch']);
  assert.deepEqual(subjects(await query({ ...f, path: dir })), ['closing', 'nested', 'wrong file', 'opening']);
  assert.deepEqual(subjects(await query({ ...f, since: '' })), ['closing', 'clock skew', 'opening', 'too early']);
  assert.deepEqual(subjects(await query({ ...f, until: '' })), ['next midnight', 'closing', 'opening']);
  assert.deepEqual(subjects(await query({ ...EMPTY_FILTERS, path: '--all' })), ['option path']);
  for (const path of ['*', ':(exclude)unknown', '-项目o', 'missing']) {
    const p = await query({ ...EMPTY_FILTERS, path }); assert.deepEqual(subjects(p), []); assert.equal(p.more || p.capped, false);
  }
  for (const author of ['Build Bot', '--all', '.*NO_MATCH']) assert.deepEqual(subjects(await query({ ...f, author })), []);
  assert.equal((await query(EMPTY_FILTERS, '', '')).commits.length, 11, 'clear returns all captured refs and history, not the newly advanced tip');
  await assert.rejects(query({ ...f, path: 'a/../b' }), /Invalid history query/);
});

test('path-simplified merges never invent a direct parent; real merge parents survive hydration and paging', async t => {
  const repo = await fixture(t), at = 1700000000, file = 'tracked';
  await history(repo, [
    { subject: 'root', at, file }, { subject: 'gap', at, parent: ':1', file: 'other' },
    { subject: 'left', at, parent: ':2', file }, { subject: 'right', at, parent: ':2', file, branch: 'right' },
    { subject: 'visible merge', at, parent: ':3', merge: ':4', file },
    { subject: 'ignored side', at, parent: ':5', file, branch: 'discarded' },
    { subject: 'treesame merge', at, parent: ':5', merge: ':6' }, // first parent's tree: Git omits this merge in a path walk
    { subject: 'tip', at, parent: ':7', file }
  ]);
  const snap = await snapshot(repo), ref = 'refs/heads/main', f = { ...EMPTY_FILTERS, path: file };
  const all = (await page(repo, snap, ref, '', 0)).commits, byName = (s: string) => { const c = all.find(c => c.subject === s); assert.ok(c); return c; };
  const a = await page(repo, snap, ref, '', 0, 2, f), b = await page(repo, snap, ref, '', 2, PAGE, f);
  assert.equal(a.more, true); assert.equal(b.more, false);
  const rows = graph([...a.commits, ...b.commits], true);
  assert.deepEqual(rows.map(r => r.subject).sort(), ['left', 'right', 'root', 'tip', 'visible merge']);
  for (const row of rows) {
    assert.deepEqual(row.parents, byName(row.subject).parents, 'actions and comparisons need the original parent IDs');
    assert.equal(row.lines.filter(l => l.kind === 'out').length, row.subject === 'visible merge' ? 2 : 0);
  }
  assert.deepEqual(rows[0].parents, [byName('treesame merge').oid]); assert.deepEqual(byName('visible merge').parents, [byName('left').oid, byName('right').oid]);
  assert.ok(graph(a.commits, true).every(r => !r.lines.length), 'unloaded matching parents cannot be drawn as direct edges');
});

test('a rollback across midnight puts each commit on its displayed day, even across pages', async t => {
  const repo = await fixture(t), previous = process.env.TZ;
  try {
    process.env.TZ = 'America/St_Johns';
    const at = (hhmmss: string) => Date.parse(`2009-11-01T${hhmmss}Z`) / 1000;
    await history(repo, [
      { subject: 'last October minute', at: at('02:29:59'), file: 'f' },
      { subject: 'first November midnight', at: at('02:30:00'), parent: ':1', file: 'f' },
      { subject: 'October again', at: at('03:00:00'), parent: ':2', file: 'f' },
      { subject: 'second November midnight', at: at('03:30:00'), parent: ':3', file: 'f' }
    ]);
    const snap = await snapshot(repo), get = (day: string, skip = 0, count = PAGE) => page(repo, snap, '', '', skip, count, { ...EMPTY_FILTERS, since: day, until: day });
    const a = await get('2009-10-31', 0, 1), b = await get('2009-10-31', 1, 1), c = await get('2009-11-01');
    assert.deepEqual(subjects(a), ['October again']); assert.equal(a.more, true); assert.equal(a.commits[0].date.slice(0, 16), '2009-10-31T23:30');
    assert.deepEqual(subjects(b), ['last October minute']); assert.equal(b.more, false);
    assert.deepEqual(subjects(c), ['second November midnight', 'first November midnight']); assert.ok(c.commits.every(r => r.date.startsWith('2009-11-01T00:00')));
  } finally { if (previous === undefined) delete process.env.TZ; else process.env.TZ = previous; }
});

test('local day windows follow both DST transitions, not a fixed 86,400 seconds', () => {
  const previous = process.env.TZ;
  try {
    process.env.TZ = 'America/New_York';
    assert.equal(localDayStart('2024-03-10'), Date.UTC(2024, 2, 10, 5) / 1000);
    assert.equal(localDayStart('2024-03-10', true) - localDayStart('2024-03-10'), 23 * 3600);
    assert.equal(localDayStart('2024-11-03', true) - localDayStart('2024-11-03'), 25 * 3600);
  } finally { if (previous === undefined) delete process.env.TZ; else process.env.TZ = previous; }
});
