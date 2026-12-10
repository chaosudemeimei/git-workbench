// Assemble package.json "contributes" from module-local contributions.json files.
// Visible strings (command titles, categories, view names, welcome text) are replaced by
// %key% references and collected into package.nls.json; package.nls.zh-cn.json must translate
// every key. `--check` verifies that package.json, package.nls.json and translations are current.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..'), file = path.join(root, 'package.json');
const p = JSON.parse(fs.readFileSync(file, 'utf8'));
const check = process.argv.includes('--check');
const keyboard = 'isWorkspaceTrusted && branchwork.hasRepo && config.branchwork.ideaShortcuts && !terminalFocus && (!inputFocus || editorTextFocus)';
const c = {
  viewsContainers: {
    activitybar: [{ id: 'branchwork', title: '%branchwork.workbench.title%', icon: 'media/branch.svg' }],
    panel: [{ id: 'branchwork-history', title: '%branchwork.workbench.title%', icon: 'media/branch.svg' }]
  },
  commands: [
    { command: 'branchwork.selectRepository', title: 'Select Repository…', category: 'Branchwork', icon: '$(repo)' },
    { command: 'branchwork.refresh', title: 'Refresh Repositories', category: 'Branchwork', icon: '$(refresh)' }
  ],
  views: {}, viewsWelcome: [],
  menus: { 'view/title': [
    { command: 'branchwork.selectRepository', when: 'view == branchwork.changes || view == branchwork.log', group: 'navigation@8' },
    { command: 'branchwork.refresh', when: 'view == branchwork.changes || view == branchwork.shelves', group: 'navigation@9' }
  ] },
  configuration: { title: 'Branchwork Git', properties: {
    'branchwork.ideaShortcuts': { type: 'boolean', default: true, description: 'Enable IntelliJ-inspired keyboard shortcuts in trusted Git workspaces. Turn off to restore native key chords.' }
  } },
  keybindings: [['branchwork.commit', 'ctrl+k', 'cmd+k'], ['branchwork.push', 'ctrl+shift+k', 'cmd+shift+k'], ['branchwork.updateProject', 'ctrl+t', 'cmd+t'],
    ['branchwork.showLog', 'alt+9', 'cmd+9'], ['branchwork.branches', 'ctrl+shift+`', 'ctrl+shift+`'], ['branchwork.gitMenu', 'alt+`', 'ctrl+v']]
    .map(([command, key, mac]) => ({ command, key, mac, when: keyboard }))
};
for (const mod of ['commit', 'log', 'merge', 'insight', 'branch', 'tools']) {
  const f = JSON.parse(fs.readFileSync(path.join(root, 'src', mod, 'contributions.json'), 'utf8'));
  c.commands.push(...f.commands); c.viewsWelcome.push(...(f.viewsWelcome || []));
  for (const k of ['views', 'menus']) for (const [id, items] of Object.entries(f[k] || {})) (c[k][id] ??= []).push(...items);
  Object.assign(c.configuration.properties, f.configuration?.properties || {});
}
const ids = c.commands.map(x => x.command);
if (new Set(ids).size !== ids.length) throw Error('Duplicate contributed command');

// Externalize visible strings. Keys are stable identifiers, not English text.
const nls = { 'branchwork.workbench.title': 'Git Workbench' };
const ref = (key, text) => { if (nls[key] !== undefined && nls[key] !== text) throw Error(`Conflicting text for ${key}`); nls[key] = text; return `%${key}%`; };
for (const cmd of c.commands) {
  cmd.title = ref(`command.${cmd.command}`, cmd.title);
  if (cmd.category) cmd.category = ref('category.branchwork', cmd.category);
}
for (const items of Object.values(c.views)) for (const v of items) {
  v.name = ref(`view.${v.id}.name`, v.name);
  if (v.contextualTitle) v.contextualTitle = ref(`view.${v.id}.title`, v.contextualTitle);
}
for (const w of c.viewsWelcome) w.contents = ref(`welcome.${w.view}`, w.contents);

const nlsFile = path.join(root, 'package.nls.json'), zhFile = path.join(root, 'package.nls.zh-cn.json');
const zh = JSON.parse(fs.readFileSync(zhFile, 'utf8'));
const missing = Object.keys(nls).filter(k => typeof zh[k] !== 'string' || !zh[k].trim());
const extra = Object.keys(zh).filter(k => !(k in nls));
if (missing.length || extra.length) throw Error(`package.nls.zh-cn.json is out of date. Missing: ${missing.join(', ') || '-'}; unused: ${extra.join(', ') || '-'}`);
const text = JSON.stringify(nls, null, 2) + '\n';
if (check) {
  if (JSON.stringify(c) !== JSON.stringify(p.contributes)) throw Error('package.json contributions are stale: run npm run manifest');
  // Compare content, not line endings: a checkout may convert LF to CRLF.
  if (fs.readFileSync(nlsFile, 'utf8').replace(/\r\n/g, '\n') !== text) throw Error('package.nls.json is stale: run npm run manifest');
} else {
  p.contributes = c; fs.writeFileSync(file, JSON.stringify(p, null, 2) + '\n'); fs.writeFileSync(nlsFile, text);
}
