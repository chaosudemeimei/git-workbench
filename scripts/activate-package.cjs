// No Electron, fake GUI or editor install. Load CommonJS *from the VSIX*, with an intentionally
// narrow public API adapter. This verifies registration/lifecycle, not desktop rendering.
const assert = require('node:assert/strict');
const {isBuiltin} = require('node:module');
const {posix:path} = require('node:path');
const {Script} = require('node:vm');
const nop = () => ({dispose() {}});
class EventEmitter {
  constructor() {this.listeners=new Set(); this.event = f => {this.listeners.add(f); return {dispose:()=>this.listeners.delete(f)};};}
  fire(v) {for (const f of this.listeners) f(v);}
  dispose() {this.listeners.clear();}
}
module.exports = async function activatePackage(pkg, text, reached) {
  const commands = new Map(), views = new Map(), calls=[];
  const register = (map,id,v) => {assert.ok(!map.has(id),`Duplicate registration: ${id}`); map.set(id,v); return {dispose:()=>map.delete(id)};};
  const workspace={isTrusted:false,workspaceFolders:[],textDocuments:[],notebookDocuments:[],getConfiguration:()=>({get:(_k,v)=>v}),
    registerTextDocumentContentProvider:nop,onDidChangeWorkspaceFolders:nop,onDidSaveTextDocument:nop,onDidCreateFiles:nop,onDidRenameFiles:nop,
    onDidDeleteFiles:nop,onDidChangeTextDocument:nop,onDidChangeConfiguration:nop};
  const api={ EventEmitter, workspace, TreeItem:class {}, ThemeColor:class {}, TabInputTextDiff:class {}, DecorationRangeBehavior:{ClosedClosed:0}, StatusBarAlignment:{Left:1},
    commands:{registerCommand:(id,f)=>register(commands,id,f),executeCommand:async(id,...args)=>{calls.push(id);return commands.get(id)?.(...args);}},
    window:{registerFileDecorationProvider:nop,onDidChangeWindowState:nop,onDidChangeActiveTextEditor:nop,onDidChangeTextEditorSelection:nop,
      tabGroups:{all:[],activeTabGroup:{},onDidChangeTabs:nop,onDidChangeTabGroups:nop},
      createOutputChannel:()=>({appendLine(){},...nop()}),createTextEditorDecorationType:nop,createStatusBarItem:()=>({show(){},hide(){},...nop()}),
      createTreeView:(id,o)=>({...register(views,id,o),selection:[],onDidChangeCheckboxState:nop,onDidCollapseElement:nop}),
      registerWebviewViewProvider:(id,p)=>register(views,id,p)}};
  const memory={get:(_k,d)=>d,update:async()=>{}}, ctx={subscriptions:[],workspaceState:memory,globalState:memory};
  const modules=new Map();
  const run=file=>{
    if(modules.has(file)) return modules.get(file).exports;
    const mod={exports:{}}; modules.set(file,mod);
    const requireArchive=ref=>{
      if(ref==='vscode')return api;
      if(ref==='node:child_process')return {spawn(){throw Error('Packaged activation unexpectedly spawned a child in an empty workspace');}};
      if(isBuiltin(ref))return require(ref);
      const base=path.join(path.dirname(file),ref), target=[base,base+'.js',base+'/index.js'].find(f=>reached.has(f));
      assert.ok(target,`Unexpected dependency: ${file} -> ${ref}`);return run(target);
    };
    new Script('(function(require,module,exports,__filename,__dirname){\n'+text(file)+'\n})',{filename:file}).runInThisContext()(requireArchive,mod,mod.exports,file,path.dirname(file));
    return mod.exports;
  };
  const {activate}=run(path.join('extension',pkg.main)); await activate(ctx);
  assert.equal(ctx.subscriptions.length,0,'Untrusted workspace must not activate');
  workspace.isTrusted=true;
  try {
    await activate(ctx);
    assert.deepEqual([...commands.keys()].sort(),pkg.contributes.commands.map(c=>c.command).sort());
    assert.deepEqual([...views.keys()].sort(),Object.values(pkg.contributes.views).flat().map(v=>v.id).sort());
    assert.ok(!calls.includes('branchwork.log.focus'),'Empty workspace must not auto-open Git Log');
    await commands.get('branchwork.commit')(); assert.equal(calls.at(-1),'branchwork.composer.focus');
    const count=`${commands.size} commands, ${views.size} views`; return count;
  } finally {for(const item of ctx.subscriptions.reverse())item.dispose();}
};
