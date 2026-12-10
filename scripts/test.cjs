// Run actual Git in private repositories without inheriting host hooks, filters, credentials or worktree overrides.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const root = path.resolve(__dirname, '..'), dir = path.join(root, 'out', 'test');
const only = process.argv.slice(2);
if (only.some(n => !/^[a-z]+$/i.test(n))) throw Error('Use module basenames only.');
const files = fs.readdirSync(dir).filter(n => n.endsWith('.test.js') && (!only.length || only.includes(n.split('.')[0]))).sort();
if (!files.length || only.some(n => !files.includes(n + '.test.js'))) throw Error('No matching compiled tests.');
// Canonical temp root (macOS /var symlink, Windows 8.3 short names) so fixture paths equal discovered real paths.
const home = fs.realpathSync.native(fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'branchwork-run-')));
try {
  const env = {...process.env}; for (const k of Object.keys(env)) if (/^git_/i.test(k)) delete env[k];
  const bareGit = process.platform === 'win32' && path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git','cmd');
  const key = Object.keys(env).find(k => k.toLowerCase() === 'path') || 'PATH';
  if (bareGit && fs.existsSync(path.join(bareGit,'git.exe'))) env[key] = bareGit + path.delimiter + env[key];
  // Place every child fixture inside this unique run. Never sweep another process's temp files.
  const temp = path.join(home, 'tmp'); fs.mkdirSync(temp);
  Object.assign(env,{TMP:temp,TEMP:temp,TMPDIR:temp,HOME:home,USERPROFILE:home,XDG_CONFIG_HOME:home,GIT_CONFIG_GLOBAL:path.join(home,'.gitconfig'),GIT_CONFIG_NOSYSTEM:'1',GIT_ATTR_NOSYSTEM:'1',GIT_CEILING_DIRECTORIES:home,GIT_ALLOW_PROTOCOL:'file',GIT_TERMINAL_PROMPT:'0',GIT_EDITOR:'true',LC_ALL:'C'});
  const result=spawnSync(process.execPath,['--test','--test-concurrency=1','--test-timeout=180000',...files.map(f=>path.join(dir,f))],{cwd:root,stdio:'inherit',env});
  if(result.error) throw result.error; process.exitCode=result.status ?? 1;
} finally {
  try { fs.rmSync(home,{recursive:true,force:true,maxRetries:5,retryDelay:200}); }
  catch (error) { console.warn(`Could not remove this run's private fixture directory: ${home} (${error.code || 'I/O error'})`); }
}
