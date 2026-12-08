import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { discoverRoots, Worktrees, within } from '../src/workbench/roots';
import { cleanup } from './fixture';

test('discovery handles multi-root worktrees and selects deeper repositories only on request', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'branchwork-roots-')));
  t.after(() => cleanup(root));
  const group = path.join(root, 'group'), a = path.join(group,'a'), b = path.join(group,'b'), deep = path.join(group,'more','deep'), outside = path.join(root,'outside');
  for (const dir of [a,deep,outside,path.join(group,'node_modules','vendor')]) await mkdir(path.join(dir,'.git'),{recursive:true});
  await mkdir(b); await writeFile(path.join(b,'.git'),'gitdir: elsewhere');
  assert.deepEqual(await discoverRoots([group,a]), [a,b]);
  assert.deepEqual(await discoverRoots([group],[deep,outside]), [a,b,deep]);
  assert.equal(within(group,group+'-sibling'),false);
});
test('worktree switch pins write target, rejects overlapping writes and releases failures', async () => {
  const trees = new Worktrees(), a = path.resolve('repo-a'), b = path.resolve('repo-b');
  trees.update([a,b],b); const first=trees.repos[0], second=trees.repos[1]; assert.equal(trees.active,second);
  trees.update([b,a]); assert.equal(trees.active,second); assert.ok(trees.repos.includes(first));
  await assert.rejects(trees.write(first,async()=>42),/Select/);
  await trees.write(second,async()=>{ await assert.rejects(trees.write(second,async()=>0),/Another/); });
  await assert.rejects(trees.write(second,async()=>{throw new Error('test failure');}), /test failure/);
  assert.equal(await trees.write(second,async()=>7),7);
  trees.update([a]); assert.throws(()=>trees.select(second),/no longer/);
});
