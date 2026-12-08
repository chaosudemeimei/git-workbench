// Optional real-browser typography check. Use a fresh profile, no live worktree, no network or editor process.
/* eslint-disable @typescript-eslint/no-require-imports -- Standalone Node CLI, like launcherChecks.cjs. */
'use strict';
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const {spawnSync} = require('node:child_process'), {pathToFileURL} = require('node:url');
const {randomBytes} = require('node:crypto'), assert = require('node:assert/strict');
const [browser, extension] = process.argv.slice(2);
assert.ok(browser && extension && path.isAbsolute(browser) && path.isAbsolute(extension), 'Pass absolute browser and installed extension paths');
const read = p => fs.readFileSync(path.join(extension,p),'utf8');
assert.equal(JSON.parse(read('package.json')).name,'branchwork-git');
const bundle=read('out/web/log.js'); const sheet=read('media/base.css').replace(/@import url\('\.\/([a-z]+\.css)'\);/g,(_m,f)=>read('media/'+f));
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'bw-detail-render-')), nonce=randomBytes(18).toString('hex');
const theme=`:root { --vscode-font-size:13px; --vscode-font-family:'Segoe UI',system-ui,sans-serif; --vscode-editor-font-family:Consolas,monospace; --vscode-editor-background:#252526; --vscode-foreground:#dedede; --vscode-editor-foreground:#dedede; --vscode-descriptionForeground:#aaa; --vscode-charts-blue:#55aaff; --vscode-panel-border:#555; --vscode-textLink-foreground:#70b8ff; --vscode-symbolIcon-functionForeground:#cfb3ef; } :root[data-palette='light'] { --vscode-editor-background:#fff; --vscode-foreground:#222; --vscode-editor-foreground:#333; --vscode-descriptionForeground:#575757; --vscode-charts-blue:#145ba7; --vscode-textLink-foreground:#125898; }`;
// The renderer gets the same messages as in an extension host. It must request details for the selected revision itself.
const fixture=`const oid='a'.repeat(40), parents=['b'.repeat(40),'c'.repeat(40)], subject="Merge branch 'topic' into 'main'", date='2026-12-08T16:34:10+08:00';
const reply=data=>queueMicrotask(()=>window.dispatchEvent(new MessageEvent('message',{data})));
window.acquireVsCodeApi=()=>({postMessage:m=>{if(m.type==='ready')reply({type:'state',rev:1,repo:'/fixture',head:oid,branch:'refs/heads/main',refs:[],ref:'',search:'',filters:{author:'',since:'',until:'',path:''},rows:[{oid,parents,author:'示例作者',date,subject,lane:0,width:1,color:0,lines:[]}],more:false,capped:false,recovery:{label:''},planToken:null});
if(m.type==='select')reply({type:'detail',rev:1,detail:{oid,parents,parent:m.parent,author:'示例作者 <author@example.test>',date,message:subject+'\\n\\nfix(parser): 保留中文提交说明\\n\\nSee merge request demo/client!42\\n',files:[{path:'src/parsers/Parser.java',previous:'src/parsers/Parser.java',status:'M'}],truncated:false}});}});`;
const checks=`window.addEventListener('load',()=>{try{ const need=x=>{if(!x) throw Error('missing rendered detail or distinction');return x;}, q=s=>need(document.querySelector('.bw-detail '+s)),style=s=>getComputedStyle(q(s));
const out=[];for(const palette of ['dark','light']){document.documentElement.dataset.palette=palette;
const title=style('.bw-detail-subject'), body=style('.bw-detail-body'),meta=style('.bw-detail-email'), name=style('.bw-detail-name');
need(q('h2').textContent===subject && q('.bw-detail-prefix').textContent==='fix(parser):' && q('.bw-detail-reference').textContent==='demo/client!42'); need(q('time').dateTime===date && q('.bw-detail-zone').textContent==='UTC+08:00');
need(parseFloat(title.fontSize)>parseFloat(body.fontSize) && parseFloat(body.fontSize)>parseFloat(meta.fontSize));need(Number(title.fontWeight)>Number(body.fontWeight));need(meta.color!==body.color);
need(style('.bw-detail-revision').fontFamily!==title.fontFamily && name.color===style('.bw-detail-badge').color && name.color!==style('.bw-detail-directory').color);
need(q('.bw-detail-file').getBoundingClientRect().width>40 && q('.bw-detail-name').textContent==='Parser.java');out.push([palette,title.fontSize,title.fontWeight,body.fontSize,meta.fontSize,name.color].join(' / '));}
document.documentElement.setAttribute('data-bw-evidence',out.join('; '));document.documentElement.setAttribute('data-bw-result','pass');}catch(e){document.documentElement.setAttribute('data-bw-error',String(e));}});`;
const page=path.join(tmp,'fixture.html');
try {fs.writeFileSync(page,`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'none'"><style nonce="${nonce}">${theme}\n${sheet}</style></head><body><main id="app"></main><script nonce="${nonce}">${fixture}</script><script nonce="${nonce}">${bundle.replace(/<\/script/gi,'<\\/script')}</script><script nonce="${nonce}">${checks}</script></body></html>`);
  const r=spawnSync(browser,['--headless','--disable-gpu','--renderer-process-limit=1','--no-first-run','--no-default-browser-check','--disable-extensions','--disable-sync','--disable-background-networking','--disable-component-update','--disable-crash-reporter','--no-pings','--proxy-server=http://127.0.0.1:9','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost',`--user-data-dir=${path.join(tmp,'profile')}`,'--window-size=1220,820','--virtual-time-budget=1200','--dump-dom',pathToFileURL(page).href],{encoding:'utf8',windowsHide:true,timeout:20000,maxBuffer:3<<20});
  assert.ifError(r.error);assert.equal(r.status,0,'Headless renderer did not exit cleanly');const tag=/<html\b[^>]*>/i.exec(r.stdout)?.[0]||'No rendered document';assert.ok(tag.includes('data-bw-result="pass"'),tag);
  console.log('Installed webview rendered correctly (palette / title / weight / body / metadata / filename): '+/data-bw-evidence="([^"]+)/.exec(tag)[1]);
} finally {fs.rmSync(tmp,{force:true,recursive:true,maxRetries:4,retryDelay:200});}
