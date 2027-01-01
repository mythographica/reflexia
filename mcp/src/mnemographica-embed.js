'use strict';
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

/**
 * Embedded Mnemographica 3D graph inside the mcp process (no separate server, no agent restart).
 * Serves Mnemographica's real compiled Three.js webview under `/3d/` on the SAME HTTP server as MCP,
 * rebuilding lethe 1.2 `.tactica` JSON from `brain.graphSnapshot()` (live in-memory collection) on refresh.
 *
 * Privacy by design: exported `.tactica` contains only type names, lineage fullPaths, field/method NAMES
 * and sanitized instance IDs — never note text, handler source code, API keys or env values.
 */

let vscodeShimInstalled = false;
function installVscodeShim() {
  if (vscodeShimInstalled || globalThis.__reflexiaMcpVscodeShim) {
    vscodeShimInstalled = true;
    return;
  }
  const origLoad = Module._load;
  Module._load = function (request) {
    if (request === 'vscode') {
      const noop = () => {};
      return {
        window: { createOutputChannel: () => ({ appendLine: noop, append: noop, clear: noop, show: noop, dispose: noop }) },
        workspace: { getConfiguration: () => ({ get: (k, d) => d }) },
        Uri: { file: p => ({ fsPath: p }), joinPath: (...a) => ({ fsPath: a.map(x => (x && x.fsPath) || String(x)).join('/') }) },
        EventEmitter: class { constructor() { this.event = noop; } fire() {} dispose() {} },
      };
    }
    return origLoad.apply(this, arguments);
  };
  globalThis.__reflexiaMcpVscodeShim = true;
  vscodeShimInstalled = true;
}

function findMnemographicaRoot(explicit) {
  const candidates = [
    explicit,
    process.env.MNEMOGRAPHICA_PATH,
    // Sibling checkout next to the repo root (e.g. <parent>/mnemographica next to <parent>/reflexia):
    path.resolve(__dirname, '..', '..', '..', 'mnemographica'),
  ].filter(Boolean).map(p => path.resolve(String(p)));
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'out', 'src', 'topologica', 'bootstrap.js')) &&
        fs.existsSync(path.join(dir, 'out', 'src', 'core', 'graphDataLoader.js')) &&
        fs.existsSync(path.join(dir, 'out', 'src', 'core', 'registryStore.js')) &&
        (fs.existsSync(path.join(dir, 'media', 'webview.js')) || fs.existsSync(path.join(dir, 'webview.js')))) {
      return dir;
    }
  }
  return null;
}

function securityHeaders(res, contentType, noStore) {
  res.setHeader('Content-Type', contentType);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; font-src 'self' data:");
  res.setHeader('Cache-Control', noStore ? 'no-store' : 'public, max-age=60');
}

function writeJsonAtomic(filePath, payload) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = filePath + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, filePath);
}

function createBrain3D(options = {}) {
  const brain = options.brain;
  const stateDir = options.stateDir;
  const projectId = options.projectId || 'reflexia-mcp-brain';
  const refreshIntervalMs = Number(options.refreshIntervalMs) > 0 ? Number(options.refreshIntervalMs) : 10000;
  const mnemRoot = findMnemographicaRoot(options.mnemographicaPath || process.env.MNEMOGRAPHICA_PATH);
  const ownWebDir = path.resolve(__dirname, '..', 'web-3d');
  const vendorWebDir = options.vendorStaticDir
    ? path.resolve(options.vendorStaticDir)
    : path.resolve(__dirname, '..', '..', 'experiments', 'mnemographica-monitor', 'bundle-src', 'web-static');

  const tacticaRoot = path.join(stateDir, 'brain-tactica'); // folder containing `.tactica/`
  const recentLogs = []; // bounded in-memory Mnemographica logger ring (never printed to TUI stdout)
  let currentGraph = { nodes: [], links: [], execflow: [] };
  let currentMeta = { ok: false, updatedAt: null, nodes: 0, links: 0, execflow: 0, lastError: null };
  let refreshTail = Promise.resolve();
  let loaderPromise = null;
  let closed = false;

  const mediaSub = mnemRoot && fs.existsSync(path.join(mnemRoot, 'media', 'webview.js')) ? 'media' : '.';
  const staticFiles = {
    '/index.html': { file: path.join(ownWebDir, 'index.html'), type: 'text/html; charset=utf-8' },
    '/boot.js': { file: path.join(ownWebDir, 'boot.js'), type: 'application/javascript; charset=utf-8' },
    '/webview.css': { file: mnemRoot ? path.join(mnemRoot, mediaSub, 'webview.css') : '', type: 'text/css; charset=utf-8' },
    '/webview.js': { file: mnemRoot ? path.join(mnemRoot, mediaSub, 'webview.js') : '', type: 'application/javascript; charset=utf-8' },
    '/host-shim.css': { file: path.join(vendorWebDir, 'host-shim.css'), type: 'text/css; charset=utf-8' },
    '/vendor/three.min.js': { file: path.join(vendorWebDir, 'vendor', 'three.min.js'), type: 'application/javascript; charset=utf-8' },
    '/vendor/d3.min.js': { file: path.join(vendorWebDir, 'vendor', 'd3.min.js'), type: 'application/javascript; charset=utf-8' },
  };

  function isAvailable() {
    if (!mnemRoot || !brain) return false;
    return Object.values(staticFiles).every(e => e.file && fs.existsSync(e.file));
  }

  async function ensureLoader() {
    if (loaderPromise) return loaderPromise;
    loaderPromise = (async () => {
      installVscodeShim();
      // Redirect Mnemographica LoggerService to an in-memory channel BEFORE loadModels so its ~30 info/warn
      // lines per load never write onto our stdio TUI (LoggerService falls back to console.log when isInitialized=false):
      const { getLogger } = require(path.join(mnemRoot, 'out', 'src', 'services', 'LoggerService.js'));
      const lg = getLogger();
      lg.isInitialized = true;
      lg.outputChannel = {
        appendLine: (line) => { recentLogs.push(String(line)); if (recentLogs.length > 100) recentLogs.shift(); },
        append: () => {}, clear: () => {}, show: () => {}, dispose: () => {},
      };

      const { loadModels } = require(path.join(mnemRoot, 'out', 'src', 'topologica', 'bootstrap.js'));
      const { reloadProjectRegistry } = require(path.join(mnemRoot, 'out', 'src', 'core', 'registryStore.js'));
      const { loadGraphDataFor } = require(path.join(mnemRoot, 'out', 'src', 'core', 'graphDataLoader.js'));
      loadModels(mnemRoot);
      return { reloadProjectRegistry, loadGraphDataFor };
    })();
    try {
      return await loaderPromise;
    } catch (e) {
      loaderPromise = null; // allow retry if runtime later becomes available
      throw e;
    }
  }

  function exportTactica() {
    const snap = brain.graphSnapshot();
    const known = new Set(snap.types.map(t => t.fullPath));
    for (const t of snap.types) if (t.parent && !known.has(t.parent)) t.parent = null;

    const nodeByFp = {};
    for (const t of snap.types) {
      nodeByFp[t.fullPath] = { name: t.name, fullPath: t.fullPath, location: 'reflexia-mcp-live:1:1', children: [] };
    }
    const roots = [];
    for (const t of snap.types) {
      if (t.parent && nodeByFp[t.parent]) nodeByFp[t.parent].children.push(nodeByFp[t.fullPath]);
      else roots.push(nodeByFp[t.fullPath]);
    }

    const hierarchy = { version: '1.2', roots };
    const definitions = { version: '1.2', definitions: {} };
    for (const t of snap.types) {
      definitions.definitions[t.fullPath] = {
        name: t.name,
        location: 'reflexia-mcp-live:1:1',
        kind: 'define',
        parent: t.parent || null,
        strictChain: false,
        blockErrors: true,
        fields: t.fields,
      };
    }
    // Note: lethe collections.schema.json enum is ["typescript","python","go"] — JS collections use "typescript" key.
    const collections = { version: '1.2', collections: [{ id: null, name: 'defaultTypes', location: null, language: 'typescript' }] };
    const usages = { version: '1.2', usages: {} };
    const flow = {};
    const pushFlow = (source, targetType, kind, code) => {
      if (!known.has(source) || !known.has(targetType)) return;
      if (!flow[source]) flow[source] = [];
      flow[source].push({ location: 'reflexia-mcp-live:1:1', kind, code, targetType });
    };

    // Static capability flow edges between types (selfBrain constructs Tool & Note; Tool handlers receive brain ctx):
    pushFlow('SelfBrain', 'Tool', 'methodCall', 'brain.defineTool(...) // SelfBrain promotes Tool instances');
    pushFlow('SelfBrain', 'Note', 'methodCall', 'brain.addNote(...) // SelfBrain records Note instances');
    pushFlow('Tool', 'Tool', 'methodCall', 'ctx.brain.executeTool(...) // tools can compose other tools');
    pushFlow('Tool', 'Note', 'methodCall', 'ctx.brain.addNote(...) // tools can write notes');

    // Bounded per-instance flow entries so tool names / note IDs show in flow details without cluttering 3D:
    let instCount = 0;
    for (const inst of snap.instances) {
      if (!definitions.definitions[inst.fullPath]) continue;
      if (!usages.usages[inst.fullPath]) usages.usages[inst.fullPath] = [];
      usages.usages[inst.fullPath].push({
        location: 'reflexia-mcp-live:1:1',
        kind: 'instantiation',
        code: inst.code,
        constructorText: inst.shortName,
        holderScopeId: projectId,
      });
      instCount += 1;
      // Instances are constructed BY SelfBrain's factory methods — cap flow fan-out per type to keep graph legible:
      if (instCount <= 120) pushFlow('SelfBrain', inst.fullPath, 'instantiation', inst.code);
    }

    const dir = path.join(tacticaRoot, '.tactica');
    writeJsonAtomic(path.join(dir, 'hierarchy.json'), hierarchy);
    writeJsonAtomic(path.join(dir, 'definitions.json'), definitions);
    writeJsonAtomic(path.join(dir, 'collections.json'), collections);
    writeJsonAtomic(path.join(dir, 'usages.json'), usages);
    writeJsonAtomic(path.join(dir, 'flow.json'), { version: '1.2', flow });
    return { types: snap.types.length, instances: instCount };
  }

  function refresh() {
    if (closed) return Promise.resolve(currentMeta);
    if (!isAvailable()) {
      currentMeta.lastError = 'Mnemographica runtime not found — set MNEMOGRAPHICA_PATH to a built mnemographica checkout (with out/ and media/webview.js).';
      return Promise.resolve(currentMeta);
    }
    // Serialize every refresh call onto a queue so an explicit refresh() after a state mutation NEVER
    // coalesces into a pre-mutation in-flight pass (bug found via render-check showing stale 3 nodes):
    const next = refreshTail.then(async () => {
      if (closed) return currentMeta;
      try {
        const { reloadProjectRegistry, loadGraphDataFor } = await ensureLoader();
        exportTactica();
        await reloadProjectRegistry(tacticaRoot, projectId);
        const gd = await loadGraphDataFor(tacticaRoot);
        if (gd && Array.isArray(gd.nodes)) {
          currentGraph = gd;
          currentMeta = {
            ok: true,
            updatedAt: new Date().toISOString(),
            nodes: gd.nodes.length,
            links: (gd.links || []).length,
            execflow: (gd.execflow || []).length,
            lastError: null,
          };
        } else {
          currentMeta = Object.assign({}, currentMeta, { ok: false, lastError: 'loadGraphDataFor returned no nodes array' });
        }
      } catch (e) {
        currentMeta = Object.assign({}, currentMeta, { ok: false, lastError: String(e && e.message || e).slice(0, 400) });
      }
      return currentMeta;
    });
    refreshTail = next.catch(() => {});
    return next;
  }

  const timer = setInterval(() => { if (!closed) refresh().catch(() => {}); }, refreshIntervalMs);
  if (typeof timer.unref === 'function') timer.unref();

  function sendJson(req, res, status, obj) {
    securityHeaders(res, 'application/json; charset=utf-8', true);
    res.writeHead(status);
    res.end(req.method === 'HEAD' ? undefined : JSON.stringify(obj));
  }

  async function handleHttp(req, res, pathname) {
    if (pathname !== '/3d' && !pathname.startsWith('/3d/')) return false;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(req, res, 405, { error: 'read-only GET only' });
      return true;
    }
    if (pathname === '/3d') {
      res.writeHead(302, { Location: '/3d/' });
      res.end();
      return true;
    }

    const sub = pathname.slice('/3d'.length) || '/';

    if (sub === '/graph.json') {
      if (!currentMeta.ok && !currentMeta.lastError) await refresh();
      sendJson(req, res, 200, currentGraph);
      return true;
    }
    if (sub === '/meta.json') {
      if (!currentMeta.ok && !currentMeta.lastError) await refresh();
      sendJson(req, res, 200, currentMeta);
      return true;
    }
    if (sub === '/refresh-now') {
      const m = await refresh();
      sendJson(req, res, 200, m);
      return true;
    }

    const key = sub === '/' ? '/index.html' : sub;
    const entry = staticFiles[key];
    if (!entry) {
      sendJson(req, res, 404, { error: 'not found' });
      return true;
    }
    try {
      const data = fs.readFileSync(entry.file);
      securityHeaders(res, entry.type, false);
      res.writeHead(200, { 'Content-Length': data.length });
      res.end(req.method === 'HEAD' ? undefined : data);
    } catch (e) {
      sendJson(req, res, 503, { error: 'asset unavailable: ' + String(e && e.message || e).slice(0, 120) });
    }
    return true;
  }

  // Warm first build in background without blocking createApp startup:
  if (isAvailable()) refresh().catch(() => {});

  return {
    isAvailable,
    get root() { return mnemRoot; },
    refresh,
    handleHttp,
    exportTactica,
    meta() { return Object.assign({}, currentMeta); },
    recentLogs() { return recentLogs.slice(); },
    close() { closed = true; clearInterval(timer); },
  };
}

module.exports = { createBrain3D, findMnemographicaRoot };
