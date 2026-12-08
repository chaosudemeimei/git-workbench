// Inspect the generated archive itself, without installing it or starting an editor.
'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const {inflateRawSync} = require('node:zlib'), {isBuiltin} = require('node:module');
const manifest = require('../package.json'), zip = fs.readFileSync(path.join(__dirname, '..', 'dist', `${manifest.name}-${manifest.version}.vsix`));
let end = zip.length - 22;
while (end >= Math.max(0, zip.length - 65557) && zip.readUInt32LE(end) !== 0x06054b50) end--;
assert.ok(end >= 0 && end + 22 + zip.readUInt16LE(end + 20) === zip.length, 'Missing end-of-central-directory record');
let offset = zip.readUInt32LE(end + 16); const entries = new Map();
for (let n = zip.readUInt16LE(end + 10); n > 0; n--) {
  assert.equal(zip.readUInt32LE(offset), 0x02014b50);
  const len = zip.readUInt16LE(offset + 28), filename = zip.toString('utf8', offset + 46, offset + 46 + len);
  const name = filename.toLowerCase(); assert.ok(!entries.has(name), `Duplicate entry: ${filename}`);
  assert.ok(!filename.includes('\\') && !filename.startsWith('/') && !filename.split('/').includes('..'), `Invalid name: ${filename}`);
  entries.set(name, {filename, method:zip.readUInt16LE(offset + 10), compressed:zip.readUInt32LE(offset + 20), size:zip.readUInt32LE(offset + 24), start:zip.readUInt32LE(offset + 42)});
  offset += 46 + len + zip.readUInt16LE(offset + 30) + zip.readUInt16LE(offset + 32);
}
function entry(name) { const e = entries.get(name.toLowerCase()); assert.ok(e, `Missing ${name}`); return e; }
function text(name) {
  const e = entry(name); assert.equal(zip.readUInt32LE(e.start), 0x04034b50); assert.ok(e.size <= 8 << 20);
  const begin = e.start + 30 + zip.readUInt16LE(e.start + 26) + zip.readUInt16LE(e.start + 28);
  const bytes = zip.subarray(begin, begin + e.compressed);
  assert.ok(e.method === 0 || e.method === 8); const data = e.method ? inflateRawSync(bytes, {maxOutputLength:8 << 20}) : bytes;
  assert.equal(data.length, e.size, `${name}: incorrect uncompressed length`); return data.toString('utf8');
}
for (const {filename} of entries.values()) if (filename.startsWith('extension/')) {
  const rel = filename.slice('extension/'.length);
  assert.ok(!/^(node_modules|src|test|scripts|\.github|\.vscode)\/|^out\/(test|src\/web)\/|(?:\.test\.js|\.ts|\.map)$/i.test(rel), `Unexpected payload: ${rel}`);
}
const pkg = JSON.parse(text('extension/package.json'));
for (const k of ['name','publisher','version','engines','main','contributes']) assert.deepEqual(pkg[k], manifest[k], `Packaged ${k} differs`);
assert.equal(pkg.engines.vscode, '^1.90.0'); assert.equal(pkg.enabledApiProposals, undefined); assert.equal(pkg.capabilities.untrustedWorkspaces.supported, false);
const c = pkg.contributes, titleKey = c.viewsContainers.activitybar.find(v => v.id === 'branchwork').title;
assert.equal(titleKey, '%branchwork.workbench.title%');
for (const [locale, title] of [['', 'Git Workbench'], ['.zh-cn', 'Git 工作台']]) assert.equal(JSON.parse(text(`extension/package.nls${locale}.json`))[titleKey.slice(1,-1)], title);
assert.ok(c.keybindings.filter(b => b.when.includes('config.branchwork.ideaShortcuts')).some(b => b.command === 'branchwork.push' && b.key === 'ctrl+shift+k' && b.mac === 'cmd+shift+k'));
const ids = new Set(c.commands.map(x=>x.command));
for (const menu of Object.values(c.menus)) for (const item of menu) assert.ok(ids.has(item.command), `Unregistered menu command: ${item.command}`);
for (const name of ['extension.vsixmanifest','[Content_Types].xml','extension/LICENSE.txt','extension/NOTICE','extension/README.md','extension/CHANGELOG.md','extension/media/branch.svg','extension/media/icon.png']) entry(name);
assert.equal(pkg.license, 'Apache-2.0'); assert.equal(pkg.icon, 'media/icon.png'); assert.match(pkg.repository.url, /^https:\/\/github\.com\//);
assert.match(text('extension/LICENSE.txt'), /Apache License\s+Version 2\.0, January 2004/);
assert.equal(c.viewsContainers.panel[0].title, titleKey, 'The bottom panel uses the same Git Workbench title as the sidebar');
// Selected design B: the branch starts on G's bar (12,12) and ends at (18.5,5.8), at the commit dot.
const logo = text('extension/media/branch.svg');
assert.match(logo, /M12 12c3-3 4-5 6\.5-6\.2/); assert.match(logo, /<circle cx="18\.5" cy="5\.8"/);
for (const name of ['log','merge','commit']) { assert.ok(text(`extension/out/web/${name}.js`).includes('acquireVsCodeApi')); entry(`extension/media/${name}.css`); }
const pathUI = path.posix;
for (const match of text('extension/media/base.css').matchAll(/@import\s+url\(['"]([^'"]+)['"]\)/g)) entry(pathUI.join('extension/media',match[1]));
// Resolve the entire CommonJS dependency graph with Linux case sensitivity, including on Windows.
const reached = new Set();
function walk(file) {
  assert.equal(entry(file).filename, file); if (reached.has(file)) return; reached.add(file);
  for (const [,ref] of text(file).matchAll(/\brequire\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    if (ref === 'vscode' || isBuiltin(ref)) continue;
    assert.ok(ref.startsWith('.'), `${file}: unexpected runtime dependency ${ref}`);
    const root = pathUI.join(pathUI.dirname(file), ref);
    const next = [root,root+'.js',root+'/index.js'].find(p=>entries.has(p.toLowerCase()));
    assert.ok(next && next.startsWith('extension/out/src/'), `${file}: unresolved ${ref}`); walk(next);
  }
}
walk(pathUI.join('extension',pkg.main));
require('./activate-package.cjs')(pkg, text, reached).then(registered => {
  console.log(`${pkg.name}-${pkg.version}.vsix: ${entries.size} entries, ${reached.size} reachable host modules, ${registered}, ${(zip.length/1024).toFixed(1)} KiB. VSIX contents OK.`);
}).catch(e => { console.error(e); process.exitCode = 1; });
