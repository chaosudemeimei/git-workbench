// Offline lifecycle controls, outside the unit-test glob. These do NOT test or start an editor.
// Run: node --test test/host/launcherChecks.cjs
/* eslint-disable @typescript-eslint/no-require-imports -- The Node --require lifecycle fixture is intentionally CommonJS. */
'use strict';
const a = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
function put(file, text) { fs.mkdirSync(path.dirname(file), {recursive: true}); fs.writeFileSync(file, text); }

if (require.main !== module) {
  // Preloaded in a throwaway copy of the CLI ONLY. The marked fake GUI is not an executable.
  a.ok(process.env.FIXTURE_GUI && fs.readFileSync(process.env.FIXTURE_GUI, 'utf8') === 'not an executable', 'Not a launcher fixture');
  const spawn = cp.spawn;
  cp.spawn = (binary, outerArgs, options) => {
    const env = options.env, root = env.BRANCHWORK_SMOKE_ROOT, win = process.platform === 'win32';
    const args = win ? JSON.parse(env.BRANCHWORK_JOB_ARGV) : outerArgs, arg = flag => args[args.indexOf(flag) + 1];
    a.equal(win ? env.BRANCHWORK_JOB_EXE : binary, fs.realpathSync.native(process.env.FIXTURE_GUI));
    a.equal(path.dirname(root), process.env.TEMP); a.equal(arg('--user-data-dir'), path.join(root, 'profile'));
    a.equal(arg('--extensions-dir'), path.join(root, 'extensions')); a.deepEqual(fs.readdirSync(arg('--extensions-dir')), []);
    a.equal(arg('--extensionDevelopmentPath'), process.env.FIXTURE_EXTENSION); a.equal(arg('--extensionTestsPath'), process.env.FIXTURE_SUITE);
    a.ok(args.includes('fixture.cloud') && !args.includes('vscode.git') && args.includes('--use-inmemory-secretstorage'));
    a.equal(options.cwd, path.join(root, 'repo')); a.equal(args.at(-1), options.cwd);
    a.equal(read(path.join(arg('--user-data-dir'), 'User', 'settings.json'))['window.title'], `Branchwork Smoke ${env.BRANCHWORK_SMOKE_NONCE}`);
    for (const name of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TMP', 'GIT_CONFIG_GLOBAL']) a.ok(env[name].startsWith(root + path.sep));
    for (const name of ['VSCODE_IPC_HOOK_CLI', 'GIT_DIR', 'GITHUB_TOKEN', 'SSH_AUTH_SOCK', 'NODE_OPTIONS', 'VSCODE_PORTABLE']) a.equal(env[name], undefined);
    const standIn = [__filename, '--stand-in', process.env.FIXTURE_CASE, process.env.FIXTURE_PIDS, ...args];
    // Replace only the GUI. Keep the real Windows job/process supervisor (or POSIX group) in the test.
    return win ? spawn(binary, outerArgs, {...options, env: {...env, BRANCHWORK_JOB_EXE: process.execPath, BRANCHWORK_JOB_ARGV: JSON.stringify(standIn)}}) :
      spawn(process.execPath, standIn, options);
  };
} else if (process.argv[2] === '--stand-in') {
  const mode = process.argv[3], root = process.env.BRANCHWORK_SMOKE_ROOT, req = read(path.join(root, 'request.json'));
  a.equal(process.argv[process.argv.indexOf('--extensionDevelopmentPath') + 1], req.extension, 'Path with spaces must survive the real supervisor');
  if (mode === 'no-result') process.exit(0);
  if (mode === 'timeout' || mode === 'early-exit') {
    const child = cp.spawn(process.execPath, ['-e', 'setTimeout(() => {}, 45000)'], {cwd: path.join(root, 'repo'), stdio: 'ignore', windowsHide: true});
    put(process.argv[4], JSON.stringify([process.pid, child.pid]));
    if (mode === 'early-exit') { child.unref(); process.exit(0); } // Helper still holds the fixture as cwd.
    if (process.platform !== 'win32') { process.on('SIGTERM', () => {}); child.on('exit', () => process.exit(0)); }
    setInterval(() => {}, 1000);
  } else {
    const result = {nonce: req.nonce, status: 'passed', activated: true, id: 'branchwork.branchwork-git', extension: req.extension,
      commands: ['showLog','branches','commit','resolveConflicts','insight.showLocalHistory'].map(k => 'branchwork.' + k),
      views: ['branchwork.changes','branchwork.shelves','branchwork.log'], logSelection: req.head, savedVersions: 2};
    if (mode === 'stale') result.nonce = 'another run';
    if (mode === 'failed') Object.assign(result, {status: 'failed', stage: 'fixture', error: 'expected error'});
    if (mode === 'no-log') result.logSelection = 'not the fixture HEAD';
    if (mode === 'no-history') result.savedVersions = 0;
    put(path.join(root, 'result.json'), JSON.stringify(result)); process.exitCode = mode === 'bad-exit' ? 2 : 0;
  }
} else {
  async function assertStopped(pid) {
    for (let i = 0; i < 20; i++) {
      try {
        process.kill(pid, 0);
        if (process.platform === 'linux' && /\) Z /.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'))) return; // Exited; awaiting its OS reaper.
      } catch (e) { if (e.code === 'ESRCH' || e.code === 'ENOENT') return; throw e; }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    a.fail(`Fixture process ${pid} is still running`);
  }
  require('node:test')('launcher isolation, evidence gates and cleanup (stand-ins, not a GUI smoke pass)', async t => {
    const base = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'branchwork-cli-check-'));
    t.after(() => fs.promises.rm(base, {recursive: true, force: true, maxRetries: 8, retryDelay: 100}));
    const mac = process.platform === 'darwin', install = path.join(base, mac ? 'Fixture.app/Contents' : 'install');
    const binary = path.join(install, mac ? 'MacOS/Fixture' : process.platform === 'win32' ? 'Fixture.exe' : 'fixture');
    const app = path.join(install, mac ? 'Resources/app' : 'resources/app');
    put(binary, 'not an executable'); fs.chmodSync(binary, 0o700); put(path.join(app, 'product.json'), '{"applicationName":"fixture"}');
    for (const [publisher,name] of [['fixture','cloud'],['vscode','git']]) put(path.join(app,'extensions',name,'package.json'), JSON.stringify({publisher,name}));
    const checkout = path.join(base, 'checkout'), extension = path.join(base, 'extracted package', 'extension');
    const launcher = path.join(checkout, 'scripts', 'host-smoke.cjs'), suite = path.join(checkout, 'out/test/hostSmoke.js');
    put(launcher, fs.readFileSync(path.resolve(__dirname, '../../scripts/host-smoke.cjs'))); put(suite, '');
    put(path.join(extension,'package.json'), JSON.stringify({publisher:'branchwork',name:'branchwork-git',main:'out/src/extension.js',contributes:{commands:[{command:'branchwork.showLog'}]}}));
    for (const name of ['out/src/extension.js','out/web/log.js','out/web/merge.js','out/web/commit.js']) put(path.join(extension,name), '');
    const pool = path.join(base, 'temp pool'), pids = path.join(base, 'pids'); put(path.join(pool, 'unrelated.keep'), 'untouched');
    for (const [name, failure] of [['no-result', /No extension-host sentinel/], ['stale', /Stale result/], ['failed', /Host failed at fixture/],
      ['no-log', /Missing fixture webview/], ['no-history', /Missing saved history/], ['bad-exit', /did not exit cleanly/],
      ['early-exit', /No extension-host sentinel/], ['timeout', /deadline/], ['positive-control', null]]) {
      await t.test(name, async () => {
        // The Windows supervisor compiles a small C# helper with Add-Type, which can take 20+ s on cold CI runners.
        const slow = process.platform === 'win32' ? 90000 : 20000;
        const r = cp.spawnSync(process.execPath, ['--require', __filename, launcher, '--binary', binary, '--extension-dir', extension,
          '--timeout-ms', String(name === 'timeout' ? (process.platform === 'win32' ? 45000 : 6000) : slow)], {cwd: checkout, encoding: 'utf8', timeout: slow + 30000,
          env: {...process.env, TEMP: pool, TMP: pool, TMPDIR: pool, FIXTURE_GUI: binary, FIXTURE_EXTENSION: extension, FIXTURE_SUITE: suite,
            FIXTURE_CASE: name, FIXTURE_PIDS: pids, VSCODE_IPC_HOOK_CLI: 'unused', GIT_DIR: 'must-not-inherit', GITHUB_TOKEN: 'dummy',
            SSH_AUTH_SOCK: 'unused', VSCODE_PORTABLE: 'unused'}});
        if (r.error) throw r.error;
        a.equal(r.status, failure ? 1 : 0, r.stderr);
        if (failure) { a.match(r.stderr, failure); a.doesNotMatch(r.stdout, /BRANCHWORK_HOST_SMOKE /); }
        else a.match(r.stdout, /BRANCHWORK_HOST_SMOKE /);
        a.deepEqual(fs.readdirSync(pool), ['unrelated.keep']); a.equal(fs.readFileSync(path.join(pool,'unrelated.keep'),'utf8'), 'untouched');
        if (name === 'timeout' || name === 'early-exit') for (const pid of read(pids)) await assertStopped(pid);
      });
    }
  });
}
