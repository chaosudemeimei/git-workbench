// Desktop extension-host test runner. No downloads, installs, shell launchers or shared editor profile.
'use strict';
const assert = require('node:assert/strict');
const {spawn, spawnSync} = require('node:child_process');
const {randomUUID} = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {parseArgs} = require('node:util');

const project = path.resolve(__dirname, '..'), id = 'branchwork.branchwork-git';
const win = process.platform === 'win32', mac = process.platform === 'darwin';
const help = `Usage: node scripts/host-smoke.cjs [--editor code|cursor|kiro | --binary <absolute GUI executable>]
          [--extension-dir <already extracted VSIX/extension directory>] [--git <absolute git executable>]
          [--timeout-ms <milliseconds, default 120000>]
Build the extension and out/test/hostSmoke.js first. Default target: the built project, using Code.
Use the actual desktop executable, not a bin/code script, .cmd, or CLI. A graphical session is required.
An extracted package is loaded directly, never installed. The tests still come from the built checkout.`;
const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const regular = file => !!file && fs.statSync(file, {throwIfNoEntry: false})?.isFile();
const real = file => fs.realpathSync.native(file);
function executable(file) {
  if (!file || !path.isAbsolute(file) || (win && !/\.exe$/i.test(file)) || !regular(file)) throw Error(`Expected an absolute executable path, got: ${file}`);
  fs.accessSync(file, fs.constants.X_OK); return real(file);
}
function findGui(name) {
  const products = {code: ['Code', 'Microsoft VS Code', 'Visual Studio Code'], cursor: ['Cursor', 'Cursor', 'Cursor'], kiro: ['Kiro', 'Kiro', 'Kiro']};
  if (!Object.hasOwn(products, name)) throw Error('Use --editor code|cursor|kiro, or --binary for another GUI executable.');
  const [exe, folder, bundle] = products[name];
  const places = win ? (process.env.PATH || '').split(path.delimiter).filter(p => path.isAbsolute(p)).flatMap(p =>
    [p, path.resolve(p, '..'), path.resolve(p, '../../..')].map(d => path.join(d, exe + '.exe'))).concat(
    [process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs'), process.env.ProgramFiles].filter(Boolean).map(d => path.join(d, folder, exe + '.exe'))) :
    mac ? [path.join('/Applications', bundle + '.app', 'Contents/MacOS/Electron'), path.join('/Applications', bundle + '.app', 'Contents/MacOS', exe)] :
    [path.join('/usr/share', name, name), path.join('/opt', exe, name), path.join('/opt', name, name)];
  const found = places.find(regular);
  if (!found) throw Error(`Cannot find ${name}'s desktop executable. Pass --binary with its absolute path.`);
  return executable(found);
}
function appInfo(binary) {
  const dir = path.dirname(binary);
  const app = real(mac ? path.resolve(dir, '../Resources/app') : path.join(dir, 'resources', 'app'));
  const product = json(path.join(app, 'product.json'));
  // Portable installations can override BOTH directory flags and reuse a live editor.
  const portable = mac ? path.resolve(dir, '../../..', product.portable || `${product.applicationName}-portable-data`) : path.join(dir, 'data');
  if (fs.existsSync(portable)) throw Error('Refusing a portable installation: use a desktop install that honors --user-data-dir.');
  // --disable-extensions exempts built-ins and overrides --disable-extension. Instead, start with an EMPTY
  // extensions-dir and explicitly disable bundled providers (including vendor AI/auth) other than these.
  const keep = new Set(['vscode.git', 'vscode.git-base', 'vscode.theme-defaults', 'vscode.theme-seti']);
  const disabled = [], builtins = path.join(app, 'extensions');
  for (const entry of fs.readdirSync(builtins, {withFileTypes: true})) {
    const manifest = path.join(builtins, entry.name, 'package.json');
    if (!entry.isDirectory() || !regular(manifest)) continue;
    const m = json(manifest), key = `${m.publisher || 'undefined_publisher'}.${m.name}`;
    if (m.name && !keep.has(key.toLowerCase())) disabled.push('--disable-extension', key);
  }
  return {app, disabled};
}
function findGit(supplied) {
  if (supplied) return executable(supplied);
  const choices = win ? [process.env.ProgramW6432, process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean).map(d => path.join(d, 'Git/cmd/git.exe')) :
    ['/usr/bin/git', '/opt/homebrew/bin/git', '/usr/local/bin/git'];
  const found = choices.find(regular);
  if (!found) throw Error('No stock Git found. Pass --git with the absolute Git executable (not a shell wrapper).');
  return executable(found);
}
function preflight(dir) {
  const manifest = json(path.join(dir, 'package.json'));
  assert.equal(`${manifest.publisher}.${manifest.name}`, id, 'Wrong extension ID');
  const tests = path.join(project, 'out/test/hostSmoke.js');
  if (!regular(tests)) throw Error(`Build first; missing ${tests}`);
  const needFiles = ['out/web/commit.js','out/web/log.js','out/web/merge.js'];
  for (const file of [path.resolve(dir, manifest.main), ...needFiles.map(f => path.join(dir, f))]) {
    if (!regular(file)) throw Error(`Build first; missing ${file}`);
    const rel = path.relative(dir, real(file));
    if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) throw Error(`Extension payload points outside its package: ${file}`);
  }
  if (!manifest.contributes?.commands?.some(c => c.command === 'branchwork.showLog')) throw Error('Wait for the integrated manifest before running this smoke test.');
  return tests;
}
function makeEnv(root, git) {
  const home = path.join(root, 'home'), tmp = path.join(root, 'tmp');
  // Allowlist rather than inheriting editor IPC, ELECTRON_RUN_AS_NODE, Git wrappers/config, SSH agents,
  // cloud tokens, preload modules, proxy credentials or portable mode from the invoking shell.
  const env = {};
  for (const k of ['SystemRoot', 'SystemDrive', 'WINDIR', 'ComSpec', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'PATHEXT',
    'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'XAUTHORITY', 'LANG']) if (process.env[k]) env[k] = process.env[k];
  const binPath = win ? [path.join(env.SystemRoot, 'System32'), env.SystemRoot] : ['/usr/bin', '/bin', '/usr/sbin', '/sbin'];
  const proxy = 'http://127.0.0.1:9';
  Object.assign(env, {PATH: [path.dirname(git), ...binPath].join(path.delimiter), HOME: home, USERPROFILE: home,
    APPDATA: path.join(home, 'roaming'), LOCALAPPDATA: path.join(home, 'local'), XDG_CONFIG_HOME: path.join(home, 'config'),
    XDG_DATA_HOME: path.join(home, 'data'), XDG_CACHE_HOME: path.join(home, 'cache'), XDG_STATE_HOME: path.join(home, 'state'),
    TMP: tmp, TEMP: tmp, TMPDIR: tmp, VSCODE_CLI: '1', GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never', GIT_ALLOW_PROTOCOL: 'file',
    GIT_CEILING_DIRECTORIES: root, LC_ALL: 'C', HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy, NO_PROXY: 'localhost,127.0.0.1,::1'});
  if (!win) env.SHELL = '/bin/sh';
  for (const dir of [home, tmp, env.APPDATA, env.LOCALAPPDATA, env.XDG_CONFIG_HOME, env.XDG_CACHE_HOME, env.XDG_DATA_HOME, env.XDG_STATE_HOME]) fs.mkdirSync(dir, {mode: 0o700});
  return env;
}
function prepare(root, git, env, extension, app) {
  const repo = path.join(root, 'repo'), profile = path.join(root, 'profile'), extensions = path.join(root, 'extensions');
  const user = path.join(profile, 'User'), nonce = randomUUID();
  for (const dir of [repo, extensions, user]) fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  fs.writeFileSync(path.join(user, 'settings.json'), JSON.stringify({
    'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'extensions.autoUpdate': false, 'extensions.autoCheckUpdates': false,
    'extensions.ignoreRecommendations': true, 'workbench.enableExperiments': false, 'workbench.startupEditor': 'none',
    'window.title': `Branchwork Smoke ${nonce}`, 'window.restoreWindows': 'none', 'window.confirmBeforeClose': 'never', 'workbench.localHistory.enabled': false,
    'files.autoSave': 'off', 'git.path': git, 'git.autofetch': false, 'git.openRepositoryInParentFolders': 'never',
    'git.terminalAuthentication': false, 'git.useIntegratedAskPass': false, 'http.proxy': env.HTTPS_PROXY
  }));
  function run(args) {
    const r = spawnSync(git, args, {cwd: repo, env, encoding: 'utf8', timeout: 10000, windowsHide: true});
    if (r.error || r.status !== 0) throw r.error || Error(`Fixture git ${args[0]} failed: ${r.stderr}`);
    return r.stdout.trim();
  }
  run(['init', '-q', '-b', 'main', '--template=']);
  fs.writeFileSync(path.join(repo, 'notes.txt'), 'fixture\n');
  run(['add', '--', 'notes.txt']);
  run(['-c', 'user.name=Smoke Fixture', '-c', 'user.email=smoke@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '-qm', `Fixture ${nonce}`]);
  const head = run(['rev-parse', 'HEAD']);
  Object.assign(env, {BRANCHWORK_SMOKE_ROOT: root, BRANCHWORK_SMOKE_NONCE: nonce, GIT_TRACE2_EVENT: path.join(root, 'git.jsonl').split(path.sep).join('/')});
  fs.writeFileSync(path.join(root, 'request.json'), JSON.stringify({nonce, head, extension, app}), {flag: 'wx'});
  return {repo, profile, extensions, nonce, head};
}
function stopTree(child, force, env) {
  if (!child.pid) return;
  // Never search by executable name/window title, or kill a Windows PID after its process exited.
  if (win) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    spawnSync(path.join(env.SystemRoot, 'System32/taskkill.exe'), ['/PID', String(child.pid), '/T', ...(force ? ['/F'] : [])],
      {env, windowsHide: true, stdio: 'ignore', timeout: 4000});
  } else {
    try { process.kill(-child.pid, force ? 'SIGKILL' : 'SIGTERM'); } catch (e) { if (e.code !== 'ESRCH') throw e; }
  }
}
function bounded(promise, ms, fallback) {
  let timer;
  return Promise.race([promise, new Promise(resolve => { timer = setTimeout(() => resolve(fallback), ms); })]).finally(() => clearTimeout(timer));
}
// Windows PPIDs stop describing the tree when a parent exits. Enter an unnamed kill-on-close Job BEFORE
// spawning the GUI: even an orphaned helper then belongs only to this run. The supervisor keeps the
// sole, non-inheritable job handle until it exits with the GUI's status (or is stopped at the deadline).
const windowsJob = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class SmokeJob {
  [StructLayout(LayoutKind.Sequential)] struct Limits {
    public long processTime, jobTime; public uint flags; public UIntPtr min, max; public uint active;
    public UIntPtr affinity; public uint priority, scheduling;
    public ulong read, write, other, readBytes, writeBytes, otherBytes;
    public UIntPtr processMemory, jobMemory, peakProcess, peakJob;
  }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr attrs, string name);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int kind, ref Limits limits, int size);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  public static void Enter() {
    IntPtr job = CreateJobObject(IntPtr.Zero, null); Limits l = new Limits(); l.flags = 0x2000; // KILL_ON_JOB_CLOSE
    if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, ref l, Marshal.SizeOf(l)) || !AssignProcessToJobObject(job, new IntPtr(-1)))
      throw new Win32Exception(Marshal.GetLastWin32Error()); // Fail closed: no GUI has been created.
  }
}
'@
[SmokeJob]::Enter()
$start = New-Object System.Diagnostics.ProcessStartInfo
$start.UseShellExecute = $false
$start.FileName = $env:BRANCHWORK_JOB_EXE
# Encode argv for CreateProcess, not for a shell. Neither paths nor arguments are PowerShell source.
$start.Arguments = (@(foreach ($arg in (ConvertFrom-Json $env:BRANCHWORK_JOB_ARGV)) {
  '"' + (($arg -replace '(\\*)"', '$1$1\"') -replace '(\\+)$', '$1$1') + '"'
}) -join ' ')
$start.EnvironmentVariables.Remove('BRANCHWORK_JOB_EXE'); $start.EnvironmentVariables.Remove('BRANCHWORK_JOB_ARGV')
$p = [Diagnostics.Process]::Start($start); $p.WaitForExit(); exit $p.ExitCode`;
async function launch(binary, args, cwd, env, timeout) {
  const options = {cwd, env, detached: !win, stdio: ['ignore', 'pipe', 'pipe']};
  const child = win ? spawn(path.join(env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(windowsJob, 'utf16le').toString('base64')],
    {...options, windowsHide: true, env: {...env, BRANCHWORK_JOB_EXE: binary, BRANCHWORK_JOB_ARGV: JSON.stringify(args)}}) : spawn(binary, args, options);
  let tail = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { tail = (tail + data.toString()).slice(-2500); });
  const closed = new Promise(resolve => {
    child.once('error', error => resolve({error})); child.once(win ? 'close' : 'exit', (code, signal) => resolve({code, signal}));
  });
  let cancel;
  const interrupted = new Promise(resolve => { cancel = () => resolve({stop: 'interrupted'}); });
  process.on('SIGINT', cancel); process.on('SIGTERM', cancel);
  try {
    const result = await bounded(Promise.race([closed, interrupted]), timeout, {stop: `deadline (${timeout} ms)`});
    if (result.stop) {
      stopTree(child, false, env);
      if (!await bounded(closed, 5000, null)) { stopTree(child, true, env); await bounded(closed, 5000, null); }
      throw Error(`Editor ${result.stop}; no pass. ${tail}`);
    }
    if (result.error) throw result.error;
    return {...result, tail};
  } finally {
    process.off('SIGINT', cancel); process.off('SIGTERM', cancel);
    child.stdout.destroy(); child.stderr.destroy(); child.unref();
    // POSIX process groups survive their leader. Also release helpers after a normal/early GUI exit.
    if (!win && child.pid) {
      try { process.kill(-child.pid, 'SIGTERM'); await new Promise(resolve => setTimeout(resolve, 500)); stopTree(child, true, env); }
      catch (e) { if (e.code !== 'ESRCH') throw e; }
    }
  }
}
async function main() {
  const {values: o} = parseArgs({options: {help: {type: 'boolean', short: 'h'}, editor: {type: 'string'}, binary: {type: 'string'},
    git: {type: 'string'}, 'extension-dir': {type: 'string'}, 'timeout-ms': {type: 'string'}}});
  if (o.help) return console.log(help);
  if (o.editor && o.binary) throw Error('Choose either --editor or --binary.');
  const timeout = Number(o['timeout-ms'] ?? 120000);
  if (!Number.isSafeInteger(timeout) || timeout < 1000 || timeout > 600000) throw Error('--timeout-ms must be 1000..600000.');
  const extension = real(o['extension-dir'] || project), tests = preflight(extension);
  const binary = o.binary ? executable(o.binary) : findGui(o.editor || 'code');
  const {app, disabled} = appInfo(binary), git = findGit(o.git);
  // The only recursive removal in this runner targets this invocation's mkdtemp return value.
  const root = fs.mkdtempSync(path.join(real(os.tmpdir()), 'branchwork-host-'));
  let report;
  try {
    const env = makeEnv(root, git), f = prepare(root, git, env, extension, app);
    const args = ['--new-window', '--user-data-dir', f.profile, '--extensions-dir', f.extensions, '--extensionDevelopmentPath', extension,
      '--extensionTestsPath', tests, '--disable-workspace-trust', '--use-inmemory-secretstorage', '--password-store=basic',
      '--disable-telemetry', '--disable-updates', '--disable-crash-reporter', '--disable-background-networking', '--disable-component-update',
      '--skip-welcome', '--skip-release-notes', '--sync', 'off', `--proxy-server=${env.HTTPS_PROXY}`, '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost', ...disabled, f.repo];
    const exit = await launch(binary, args, f.repo, env, timeout);
    const sentinel = path.join(root, 'result.json');
    if (!regular(sentinel)) throw Error(`No extension-host sentinel (exit ${exit.code ?? exit.signal}); launch is not a pass. ${exit.tail}`);
    report = json(sentinel);
    assert.equal(report.nonce, f.nonce, 'Stale result');
    if (report.status !== 'passed') throw Error(`Host failed at ${report.stage}: ${report.error}`);
    assert.equal(exit.code, 0, `Editor did not exit cleanly: ${exit.signal || exit.code}`);
    assert.equal(report.id, id); assert.equal(path.relative(extension, report.extension), ''); assert.equal(report.activated, true);
    assert.ok(Array.isArray(report.commands) && Array.isArray(report.views), 'Missing host registry evidence');
    for (const suffix of ['showLog', 'branches', 'commit', 'resolveConflicts', 'insight.showLocalHistory']) {
      assert.ok(report.commands?.includes(`branchwork.${suffix}`), `Missing command evidence: ${suffix}`);
    }
    for (const view of ['branchwork.changes', 'branchwork.shelves', 'branchwork.log']) assert.ok(report.views?.includes(view), `Missing view evidence: ${view}`);
    assert.equal(report.logSelection, f.head, 'Missing fixture webview round-trip');
    assert.equal(report.savedVersions, 2, 'Missing saved history evidence');
  } finally {
    // The async remover also handles Windows read-only loose Git objects; rmSync can return EPERM here.
    await fs.promises.rm(root, {recursive: true, force: true, maxRetries: 8, retryDelay: 200});
  }
  console.log('BRANCHWORK_HOST_SMOKE ' + JSON.stringify(report));
}
main().catch(error => { console.error('Host smoke failed: ' + error.message); process.exitCode = 1; });
