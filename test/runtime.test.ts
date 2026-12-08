import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import Module from 'node:module';
import type * as vscode from 'vscode';
import { GitSlots, Repo } from '../src/git';
import { cleanup } from './fixture';

class Event<T> {
  listeners = new Set<(v: T) => unknown>();
  event = (f: (v: T) => unknown) => { this.listeners.add(f); return {dispose: () => this.listeners.delete(f)}; };
  fire(v: T) { for (const f of this.listeners) f(v); }
  dispose() { this.listeners.clear(); }
}
const nop = () => ({dispose() {}});
const delay = (ms:number) => new Promise<void>(r=>setTimeout(r,ms));
async function until(f: () => boolean) { const end = Date.now()+5000; while (!f()) { if (Date.now()>end) throw Error('Expected event did not arrive'); await delay(25); } }

test('all repository panels share at most two direct Git subprocess slots, even when a queued task fails', async () => {
  const slots = new GitSlots(); let jobs=0, high=0; const order:number[]=[];
  const results=await Promise.allSettled(Array.from({length:9},(_,i)=>slots.run(async()=>{
    high=Math.max(high,++jobs); order.push(i);
    try { await delay(6); if (i===2) throw Error('test'); return i; } finally {jobs--;}
  })));
  assert.equal(high,2); assert.equal(results.filter(r=>r.status==='fulfilled').length,8); assert.deepEqual(order,[0,1,2,3,4,5,6,7,8]);
});

test('save events refresh only the owning worktree, not Git Log; switching roots keeps selection and metadata refresh explicit', async t => {
  const temp=await realpath(await mkdtemp(path.join(tmpdir(),'branchwork-runtime-'))); t.after(()=>cleanup(temp));
  const a=path.join(temp,'a'), b=path.join(temp,'b');
  for(const root of [a,b]) await mkdir(path.join(root,'.git'),{recursive:true});
  type UriStub = {scheme:string; fsPath:string}; const uri=(p:string):UriStub=>({scheme:'file',fsPath:p});
  const saves=new Event<{uri:UriStub}>(), selected:string[]=[]; let pickerCalls=0;
  const api={ EventEmitter: Event, workspace:{workspaceFolders:[a,b].map(p=>({uri:uri(p)})),isTrusted:true,
    onDidSaveTextDocument:saves.event,registerTextDocumentContentProvider:nop,onDidChangeWorkspaceFolders:nop,onDidCreateFiles:nop,onDidDeleteFiles:nop,onDidRenameFiles:nop},
    commands:{executeCommand:async()=>{}},window:{createOutputChannel:()=>({dispose(){},appendLine(){}}),onDidChangeWindowState:nop,
      showQuickPick:()=>{pickerCalls++; throw Error('Explicit root activation must not prompt for a second repository');}}};
  const original=Module.prototype.require;
  const shim=t.mock.method(Module.prototype,'require',function(this:NodeJS.Module,id:string){return id==='vscode'?api:original.call(this,id);});
  const {Runtime}=await import('../src/workbench/runtime'); shim.mock.restore();
  t.mock.method(Repo.prototype,'run',async function(this:Repo,args:readonly string[]){assert.ok(args.includes('--git-dir'));return path.join(this.root,'.git')+'\n';});
  const runtime=new Runtime({workspaceState:{get:(_k:string, value?:unknown)=>value,update:async(_k:string,value:string)=>{selected.push(value);}}} as unknown as vscode.ExtensionContext);
  try {
    await runtime.discover(); const [ra,rb]=runtime.repos; assert.equal(runtime.repo,ra);
    let changes=0,history=0; const files:Repo[]=[];
    runtime.onDidChange(()=>changes++); runtime.onDidChangeHistory(()=>history++); runtime.onDidChangeFiles(r=>files.push(r));
    saves.fire({uri:uri(path.join(b,'note.ts'))}); saves.fire({uri:uri(path.join(b,'other.ts'))});
    await until(()=>files.length>0); assert.deepEqual(files,[rb]); assert.deepEqual([changes,history],[0,0]);
    saves.fire({uri:uri(path.join(a,'.idea','tracked.xml'))}); await until(()=>changes>0); assert.deepEqual([changes,history],[1,0]);
    await runtime.selectRepo(rb); assert.equal(runtime.repo,rb); assert.equal(pickerCalls,0); assert.deepEqual(selected,[b]); assert.equal(history,1);
    await assert.rejects(runtime.selectRepo(new Repo(path.join(temp,'other'))),/no longer open/); assert.equal(runtime.repo,rb);
    saves.fire({uri:uri(path.join(b,'.git','HEAD'))}); await delay(700); assert.equal(changes,2,'editing internal Git files is not a worktree-save event');
  } finally {runtime.dispose();}
});
