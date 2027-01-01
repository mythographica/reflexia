'use strict';
// Mnemographica 3D standalone read-only server for k185 (runs inside k185-body).
// Serves ONLY whitelisted static files and rebuilt graph.json on 127.0.0.1 inside container.

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const BUNDLE = __dirname;
const TACTICA_SRC = process.env.TACTICA_SRC || path.resolve(BUNDLE, '..', 'tactica-src');
const PORT = Number(process.env.MONITOR_PORT || 18580);
const HOST = '127.0.0.1';

// Minimal VS Code shim for LoggerService / config only — no editor features needed.
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'vscode') {
    const noop = () => {};
    return {
      window: { createOutputChannel: () => ({appendLine: noop, append: noop, clear: noop, show: noop, dispose: noop}) },
      workspace: { getConfiguration: () => ({get: (k, d) => d}) },
      Uri: { file: p => ({fsPath: p}), joinPath: (...a) => ({fsPath: a.map(x => (x && x.fsPath) || String(x)).join('/')}) },
      EventEmitter: class { constructor() { this.event = noop; } fire() {} dispose() {} }
    };
  }
  return origLoad.apply(this, arguments);
};

let currentGraph = {nodes: [], links: [], execflow: []};
let currentMeta = {ok: false, updatedAt: null, nodes: 0, links: 0, lastError: null};

function refreshGraph() {
  return new Promise((resolve) => {
    (async () => {
      try {
        const {reloadProjectRegistry} = require('./out/src/core/registryStore.js');
        const {loadGraphDataFor} = require('./out/src/core/graphDataLoader.js');
        await reloadProjectRegistry(TACTICA_SRC, 'monitor');
        const gd = await loadGraphDataFor(TACTICA_SRC);
        if (gd && Array.isArray(gd.nodes) && gd.nodes.length) {
          currentGraph = gd;
          currentMeta = {ok: true, updatedAt: new Date().toISOString(), nodes: gd.nodes.length, links: (gd.links || []).length, lastError: null};
        } else {
          currentMeta.lastError = 'empty graphData from .tactica';
        }
      } catch (e) {
        currentMeta.lastError = String(e && e.message || e).slice(0, 200);
      }
      resolve();
    })();
  });
}

const STATIC_MAP = {
  '/': {file: 'index.html', type: 'text/html; charset=utf-8'},
  '/index.html': {file: 'index.html', type: 'text/html; charset=utf-8'},
  '/webview.css': {file: '../webview.css', type: 'text/css; charset=utf-8'},
  '/host-shim.css': {file: 'host-shim.css', type: 'text/css; charset=utf-8'},
  '/webview.js': {file: '../webview.js', type: 'application/javascript; charset=utf-8'},
  '/boot.js': {file: 'boot.js', type: 'application/javascript; charset=utf-8'},
  '/vendor/three.min.js': {file: 'vendor/three.min.js', type: 'application/javascript; charset=utf-8'},
  '/vendor/d3.min.js': {file: 'vendor/d3.min.js', type: 'application/javascript; charset=utf-8'}
};

function securityHeaders(res, contentType, noStore) {
  res.setHeader('Content-Type', contentType);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; font-src 'self' data:");
  res.setHeader('Cache-Control', noStore ? 'no-store' : 'public, max-age=60');
}

const server = http.createServer((req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    securityHeaders(res, 'application/json', true);
    res.writeHead(405);
    res.end(JSON.stringify({error: 'read-only GET only'}));
    return;
  }
  let pathname = '/';
  try { pathname = new URL(req.url, 'http://' + HOST).pathname; } catch {}

  if (pathname === '/graph.json') {
    securityHeaders(res, 'application/json; charset=utf-8', true);
    res.writeHead(200);
    res.end(req.method === 'HEAD' ? undefined : JSON.stringify(currentGraph));
    return;
  }
  if (pathname === '/meta.json') {
    securityHeaders(res, 'application/json; charset=utf-8', true);
    res.writeHead(200);
    res.end(req.method === 'HEAD' ? undefined : JSON.stringify(currentMeta));
    return;
  }

  const entry = STATIC_MAP[pathname];
  if (!entry) {
    securityHeaders(res, 'application/json', true);
    res.writeHead(404);
    res.end(JSON.stringify({error: 'not found'}));
    return;
  }
  const webDir = path.join(BUNDLE, 'web-static');
  const filePath = path.resolve(webDir, entry.file);
  if (!filePath.startsWith(path.resolve(BUNDLE))) {
    res.writeHead(403); res.end(); return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      securityHeaders(res, 'application/json', true);
      res.writeHead(503);
      res.end(JSON.stringify({error: 'asset unavailable'}));
      return;
    }
    securityHeaders(res, entry.type, false);
    res.writeHead(200, {'Content-Length': data.length});
    res.end(req.method === 'HEAD' ? undefined : data);
  });
});

(async () => {
  const {loadModels} = require('./out/src/topologica/bootstrap.js');
  loadModels(BUNDLE);
  await refreshGraph();
  setInterval(() => { refreshGraph(); }, 15000);
  server.listen(PORT, HOST, () => {
    console.log('k185 Mnemographica 3D read-only server listening on http://' + HOST + ':' + PORT +
      ' nodes=' + currentGraph.nodes.length + ' links=' + (currentGraph.links || []).length);
  });
})().catch(e => {
  console.error('monitor server failed to start:', e && e.stack || e);
  process.exit(1);
});
