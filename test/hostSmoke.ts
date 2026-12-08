// Loaded by --extensionTestsPath, not node --test. Exercise the unmodified extension through the desktop host.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';

const id = 'branchwork.branchwork-git';
const commands = ['branchwork.showLog', 'branchwork.branches', 'branchwork.commit', 'branchwork.resolveConflicts', 'branchwork.insight.showLocalHistory'];
const trees = ['branchwork.changes', 'branchwork.shelves'];
interface Request { nonce: string; head: string; extension: string; app: string }
interface Contributions { commands?: { command: string }[]; views?: Record<string, { id: string; type?: string }[]> }
const real = fs.realpathSync.native;
const samePath = (a: string, b: string) => path.relative(real(a), real(b)) === '';
async function until(description: string, check: () => boolean, ms = 25000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() >= end) throw Error(`Timed out waiting for ${description}`);
    await new Promise(resolve => setTimeout(resolve, 125));
  }
}
function dirs(dir: string): fs.Dirent[] {
  try { return fs.readdirSync(dir, { withFileTypes: true }); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []; throw e; }
}
// Look ONLY in this editor profile's Branchwork workspace storage, never the fixture file, VS Code timeline,
// or a live workspaceStorage. Require the exact bytes, not just a filename, timestamp or a save event.
function hasSnapshot(root: string, text: string): boolean {
  const storage = path.join(root, 'profile', 'User', 'workspaceStorage');
  const bytes = Buffer.from(text), suffix = `.${createHash('sha256').update(bytes).digest('hex')}.snap`;
  for (const folder of dirs(storage)) {
    if (!folder.isDirectory()) continue;
    const dir = path.join(storage, folder.name, id, 'insight-history-v1');
    for (const entry of dirs(dir)) {
      if (!entry.isFile() || !entry.name.endsWith(suffix)) continue;
      const file = path.join(dir, entry.name);
      assert.equal(path.relative(file, real(file)), '', 'History store must not redirect elsewhere');
      const stat = fs.lstatSync(file);
      if (stat.nlink === 1 && stat.size === bytes.length && fs.readFileSync(file).equals(bytes)) return true;
    }
  }
  return false;
}
async function exerciseSave(root: string, nonce: string) {
  const uri = vscode.Uri.file(path.join(root, 'repo', 'notes.txt'));
  const doc = await vscode.workspace.openTextDocument(uri);
  const editor = await vscode.window.showTextDocument(doc, { preview: false });
  assert.equal(doc.getText(), 'fixture\n');
  const saves = [1, 2].map(n => `Branchwork smoke save ${n}: ${nonce}\n`);
  for (const text of saves) {
    assert.ok(!hasSnapshot(root, text), 'Snapshot must not predate its edit');
    const range = new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length));
    assert.ok(await editor.edit(edit => edit.replace(range, text))); assert.ok(doc.isDirty);
    assert.ok(await doc.save(), 'Editor save failed'); assert.equal(fs.readFileSync(uri.fsPath, 'utf8'), text);
    await until('Branchwork to persist this editor save', () => hasSnapshot(root, text));
  }
  assert.ok(saves.every(text => hasSnapshot(root, text)), 'Both saves must remain after the second replaces the working file');
  return saves.length;
}
interface GitEvent { event: string; sid: string; argv?: string[]; code?: number }
function gitEvents(root: string): GitEvent[] {
  const trace = path.join(root, 'git.jsonl');
  const st = fs.statSync(trace, { throwIfNoEntry: false });
  if (!st) return [];
  assert.ok(st.size < 16 * 1024 * 1024, 'Unexpected trace size in a one-commit repo');
  // Git writes one JSON object per line; the last line may still be in flight.
  return fs.readFileSync(trace, 'utf8').split('\n').slice(0, -1).filter(Boolean).map(line => JSON.parse(line));
}
function successfulGitCommands(root: string, from = 0): string[][] {
  const events = gitEvents(root).slice(from);
  const ok = new Set(events.filter(e => e.event === 'exit' && e.code === 0).map(e => e.sid));
  return events.filter(e => e.event === 'start' && ok.has(e.sid) && e.argv?.includes('--literal-pathspecs')).map(e => e.argv!);
}
function didRun(argv: string[][], ...args: string[]): boolean { return argv.some(a => args.every(s => a.includes(s))); }
async function exerciseViews(root: string, head: string) {
  for (const name of [...trees, 'branchwork.composer']) await vscode.commands.executeCommand(`${name}.focus`);
  await until('Changes and Shelves tree providers to query the fixture', () => {
    const argv = successfulGitCommands(root);
    return didRun(argv, 'status', '--porcelain=v1', '--find-renames') && didRun(argv, 'for-each-ref', 'refs/branchwork/shelves/');
  });
  // Do not synthesize Webview messages or call .log.focus ourselves: showLog must open the contributed view.
  // Its browser bundle sends ready, receives state, renders rows and selects the first commit. Only that
  // return message requests these detail queries for our exact fixture HEAD. This is not a pixel/DOM test.
  const beforeShowLog = gitEvents(root).length;
  await vscode.commands.executeCommand('branchwork.showLog');
  await until('the Git Log webview to request details for the fixture commit', () => {
    const argv = successfulGitCommands(root, beforeShowLog);
    return didRun(argv, 'log', '--topo-order', '--stdin') && didRun(argv, 'show', '--no-patch', head) &&
      didRun(argv, 'diff-tree', '--raw', '--root', head);
  });
}

/** VS Code's native test runner awaits this promise and exits the isolated desktop process. */
export async function run(): Promise<void> {
  const root = process.env.BRANCHWORK_SMOKE_ROOT, nonce = process.env.BRANCHWORK_SMOKE_NONCE;
  assert.ok(root && path.isAbsolute(root) && /^branchwork-host-[a-z0-9]+$/i.test(path.basename(root)), 'Use scripts/host-smoke.cjs');
  assert.ok(nonce && /^[\da-f-]{36}$/.test(nonce) && samePath(os.tmpdir(), path.join(root, 'tmp')), 'Not an isolated test environment');
  const request: Request = JSON.parse(fs.readFileSync(path.join(root, 'request.json'), 'utf8'));
  assert.equal(request.nonce, nonce); assert.match(request.head, /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
  const result = (fields: object) => fs.writeFileSync(path.join(root, 'result.json'), JSON.stringify({nonce, ...fields}), {flag: 'wx', mode: 0o600});
  let stage = 'fixture isolation';
  try {
    assert.equal(vscode.env.uiKind, vscode.UIKind.Desktop); assert.ok(!vscode.env.remoteName);
    assert.ok(samePath(vscode.env.appRoot, request.app), 'Unexpected editor binary');
    assert.equal(vscode.workspace.getConfiguration('window').inspect<string>('title')?.globalValue, `Branchwork Smoke ${nonce}`,
      'Effective user settings are not from this run. Do not edit any file.');
    const folders = vscode.workspace.workspaceFolders;
    assert.ok(folders?.length === 1 && folders[0].uri.scheme === 'file' && !folders[0].uri.authority &&
      samePath(folders[0].uri.fsPath, path.join(root, 'repo')), 'Refusing to test in a non-fixture workspace');
    assert.ok(vscode.workspace.isTrusted, 'Fixture workspace is not trusted');
    const ext = vscode.extensions.getExtension<unknown>(id);
    assert.ok(ext && ext.id === id && samePath(ext.extensionPath, request.extension), 'Wrong or missing extension under test');
    for (const other of vscode.extensions.all) {
      if (other.id === id) continue;
      const relative = path.relative(path.join(request.app, 'extensions'), real(other.extensionPath));
      assert.ok(relative && !relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative), `Non-bundled extension visible: ${other.id}`);
    }
    stage = 'activation and manifest';
    await ext.activate(); assert.ok(ext.isActive, 'Extension did not activate');
    const manifest: Contributions = ext.packageJSON.contributes;
    const available = new Set(await vscode.commands.getCommands(true));
    for (const cmd of commands) {
      assert.ok(manifest.commands?.some(c => c.command === cmd), `Manifest missing ${cmd}`);
      assert.ok(available.has(cmd), `Host command registry missing ${cmd}`);
    }
    const views = Object.values(manifest.views ?? {}).flat();
    for (const tree of trees) assert.ok(views.some(v => v.id === tree && (!v.type || v.type === 'tree')), `Missing tree ${tree}`);
    assert.ok(views.some(v => v.id === 'branchwork.log' && v.type === 'webview'), 'Missing Git Log webview contribution');
    stage = 'eligible editor save';
    const savedVersions = await exerciseSave(root, nonce);
    stage = 'view entrypoints and Git Log round-trip';
    await exerciseViews(root, request.head);
    result({status: 'passed', id, activated: ext.isActive, extension: real(ext.extensionPath), version: ext.packageJSON.version, editor: vscode.env.appName,
      vscode: vscode.version, commands, views: [...trees, 'branchwork.log'], logSelection: request.head, savedVersions});
  } catch (error) {
    result({status: 'failed', stage, error: error instanceof Error ? error.message : String(error)}); throw error;
  }
}
