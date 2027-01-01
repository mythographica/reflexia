'use strict';
// Pack minimal self-contained Mnemographica 3D runtime for a standalone read-only monitor.
// Usage: node pack_bundle.js /path/to/mnemographica   (or set MNEMNOGRAPHICA_DIR env)
// Requires mnemographica built (`out/` and `media/webview.js` + `media/webview.css` present).
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const EXT = path.resolve(process.argv[2] || process.env.MNEMNOGRAPHICA_DIR || '');
if (!EXT || !fs.existsSync(path.join(EXT, 'out/src/topologica/bootstrap.js'))) {
  console.error('Usage: node pack_bundle.js /path/to/mnemographica  (must have built out/ and media/)');
  process.exit(2);
}
const EXP_DIR = __dirname;
const BUNDLE = path.join(EXP_DIR, 'bundle');
const STATIC_SRC = path.join(EXP_DIR, 'bundle-src');
const SAMPLE = path.join(EXP_DIR, 'sample-tactica');

fs.rmSync(BUNDLE, { recursive: true, force: true });
fs.mkdirSync(path.join(BUNDLE, 'node_modules'), { recursive: true });

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'vscode') {
    const noop = () => {};
    return {
      window: { createOutputChannel: () => ({ appendLine: noop, append: noop, clear: noop, show: noop, dispose: noop }) },
      workspace: { getConfiguration: () => ({ get: (k, d) => d }) },
      Uri: { file: p => ({ fsPath: p }), joinPath: (...a) => ({ fsPath: a.map(x => (x && x.fsPath) || String(x)).join('/') }) },
      EventEmitter: class { constructor() { this.event = noop; } fire() {} dispose() {} }
    };
  }
  return origLoad.apply(this, arguments);
};

(async () => {
  const { loadModels } = require(path.join(EXT, 'out/src/topologica/bootstrap.js'));
  loadModels(EXT);
  const { loadGraphDataFor } = require(path.join(EXT, 'out/src/core/graphDataLoader.js'));
  const { reloadProjectRegistry } = require(path.join(EXT, 'out/src/core/registryStore.js'));

  // Warm loader across the bundled sample lethe 1.2 .tactica so all lazy code paths are in require.cache.
  await loadGraphDataFor(SAMPLE);
  await reloadProjectRegistry(SAMPLE, 'pack-test');
  await loadGraphDataFor(SAMPLE);

  const pkgs = new Set();
  for (const file of Object.keys(require.cache)) {
    const idx = file.indexOf('/node_modules/');
    if (idx === -1) continue;
    const rel = file.slice(idx + '/node_modules/'.length).split('/');
    const pkgName = rel[0].startsWith('@') ? rel[0] + '/' + rel[1] : rel[0];
    pkgs.add(pkgName);
  }
  pkgs.add('@mnemonica/lethe');
  for (const extra of ['ajv', 'ajv-formats', 'fast-deep-equal', 'json-schema-traverse', 'require-from-string', 'uri-js', 'punycode', 'mnemonica', '@mnemonica/lethe', '@mnemonica/topologica', '@mnemonica/tactica']) {
    try { require.resolve(extra, { paths: [EXT] }); pkgs.add(extra); } catch {}
  }

  console.log('copying packages:', [...pkgs].sort().join(', '));
  const copyNoNested = (srcDir, src, dest) => {
    const st = fs.lstatSync(src);
    if (st.isDirectory()) {
      if (path.basename(src) === 'node_modules' && path.resolve(src) !== path.resolve(srcDir)) return;
      fs.mkdirSync(dest, { recursive: true });
      for (const entry of fs.readdirSync(src)) {
        if (entry === 'node_modules' || entry === '.git') continue;
        copyNoNested(srcDir, path.join(src, entry), path.join(dest, entry));
      }
    } else if (st.isFile() || st.isSymbolicLink()) {
      const real = fs.realpathSync(src);
      fs.copyFileSync(real, dest);
    }
  };

  for (const pkgName of pkgs) {
    const srcDir = path.join(EXT, 'node_modules', pkgName);
    const destDir = path.join(BUNDLE, 'node_modules', pkgName);
    if (!fs.existsSync(srcDir)) continue;
    fs.rmSync(destDir, { recursive: true, force: true });
    copyNoNested(fs.realpathSync(srcDir), fs.realpathSync(srcDir), destDir);
  }

  fs.cpSync(path.join(EXT, 'out'), path.join(BUNDLE, 'out'), { recursive: true });
  fs.mkdirSync(path.join(BUNDLE, 'media'), { recursive: true });
  fs.copyFileSync(path.join(EXT, 'media', 'webview.js'), path.join(BUNDLE, 'webview.js'));
  fs.copyFileSync(path.join(EXT, 'media', 'webview.css'), path.join(BUNDLE, 'webview.css'));
  fs.copyFileSync(path.join(STATIC_SRC, 'serve.js'), path.join(BUNDLE, 'serve.js'));
  fs.cpSync(path.join(STATIC_SRC, 'web-static'), path.join(BUNDLE, 'web-static'), { recursive: true });
  fs.writeFileSync(path.join(BUNDLE, 'package.json'), JSON.stringify({ name: 'mnemographica-3d-bundle', private: true, main: 'serve.js' }, null, 2) + '\n');
  fs.writeFileSync(path.join(BUNDLE, 'vscode-shim-note.txt'), 'Note: serve.js shims require("vscode") via Module._load. Do not run GraphBuilder without it.\n');

  const dirSize = (d) => fs.readdirSync(d, { withFileTypes: true }).reduce((total, e) => {
    const p = path.join(d, e.name);
    return total + (e.isDirectory() ? dirSize(p) : e.isFile() ? fs.statSync(p).size : 0);
  }, 0);
  console.log('bundle out + static copied. node_modules size MB:', (dirSize(path.join(BUNDLE, 'node_modules')) / 1048576).toFixed(1));
  console.log('Run with: TACTICA_SRC=/path/to/project-with-.tactica node ' + path.join(BUNDLE, 'serve.js'));
})().catch(e => { console.error(e.stack || e); process.exit(1); });
