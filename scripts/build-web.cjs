// The browser bundles contain no Node or VS Code API. Application code runs in the extension host.
const { build } = require('esbuild');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
build({ absWorkingDir: root, entryPoints: ['src/web/log.ts', 'src/web/merge.ts', 'src/web/commit.ts'], outdir: 'out/web',
  bundle: true, minify: true, platform: 'browser', format: 'iife', target: 'es2022', logLevel: 'warning', legalComments: 'none'
}).catch(error => { console.error(error); process.exitCode = 1; });
