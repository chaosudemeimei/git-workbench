// Build dist/<name>-<version>.vsix with the pinned @vscode/vsce. Runtime has no npm dependencies.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..'), manifest = require('../package.json');
const dir = path.join(root, 'dist'); fs.mkdirSync(dir, { recursive: true });
const target = path.join(dir, `${manifest.name}-${manifest.version}.vsix`);
const run = spawnSync(process.execPath, [require.resolve('@vscode/vsce/vsce'), 'package', '--no-dependencies', '--out', target], { cwd: root, stdio: 'inherit' });
if (run.error) throw run.error;
process.exitCode = run.status ?? 1;
