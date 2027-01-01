'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');
const { findMnemographicaRoot } = require('../src/mnemographica-embed');

function req(method, urlStr, bodyObj) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const data = bodyObj ? Buffer.from(JSON.stringify(bodyObj)) : null;
    const headers = { Connection: 'close' };
    if (data) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = data.length; }
    const r = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers, agent: false, timeout: 15000 }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    r.on('error', reject);
    r.on('timeout', () => r.destroy(new Error('request timeout')));
    if (data) r.write(data);
    r.end();
  });
}

test('embedded Mnemographica serves real 3D webview and live brain graph under /3d/ on the MCP HTTP server', async (t) => {
  const root = findMnemographicaRoot();
  const vendorHostShim = path.resolve(__dirname, '..', '..', 'experiments', 'mnemographica-monitor', 'bundle-src', 'web-static', 'host-shim.css');
  if (!root || !fs.existsSync(vendorHostShim)) {
    t.skip('mnemographica checkout not found — set MNEMOGRAPHICA_PATH to a built mnemographica to run 3D integration test');
    return;
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reflexia-3d-test-'));
  const app = await createApp({
    headless: true, mcpPort: 0, stateDir: dir,
    apiKey: 'dummy-key', modelUrl: 'http://127.0.0.1:9/unused',
    brain3dRefreshIntervalMs: 600000, // deterministic: explicit refresh-now drives test refreshes
  });
  t.after(async () => { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const base = app.mcpServer.url.replace(/\/mcp$/, '');
  assert.equal(app.brain3d.isAvailable(), true);

  const redir = await req('GET', base + '/3d');
  assert.equal(redir.status, 302);
  assert.equal(redir.headers.location, '/3d/');

  const html = await req('GET', base + '/3d/');
  assert.equal(html.status, 200);
  assert.ok(html.text.includes('href="webview.css"'));
  assert.ok(html.text.includes('src="boot.js"'));
  assert.ok(html.text.includes('src="webview.js"'));
  assert.ok(html.headers['content-security-policy'].includes("script-src 'self'"));

  const wvJs = await req('GET', base + '/3d/webview.js');
  assert.equal(wvJs.status, 200);
  assert.ok(wvJs.text.length > 100000);
  assert.equal((await req('GET', base + '/3d/webview.css')).status, 200);
  const hostCss = await req('GET', base + '/3d/host-shim.css');
  assert.equal(hostCss.status, 200);
  assert.ok(hostCss.text.includes('--vscode-'));
  assert.equal((await req('GET', base + '/3d/vendor/three.min.js')).status, 200);
  assert.equal((await req('GET', base + '/3d/vendor/d3.min.js')).status, 200);

  assert.equal((await req('POST', base + '/3d/graph.json', {})).status, 405);
  assert.equal((await req('GET', base + '/3d/nope.js')).status, 404);

  // Initial graph has SelfBrain, Tool, Note:
  const m1 = await req('GET', base + '/3d/refresh-now');
  assert.equal(m1.status, 200);
  const meta1 = JSON.parse(m1.text);
  assert.equal(meta1.ok, true, 'refresh ok: ' + meta1.lastError);
  assert.ok(meta1.nodes >= 3, 'at least 3 root type nodes: ' + meta1.nodes);

  // Live update WITHOUT restart: invent a new tool + add a note, then refresh -> graph contains tool and never note text or source:
  const def = await app.brain.defineTool({
    name: 'graphTool',
    description: 'Tool visible in 3D graph',
    schema: { type: 'object', properties: { n: { type: 'number' } } },
    source: 'async function(args) { return { value: args.n * 99 }; }',
  });
  assert.equal(def.ok, true);
  app.brain.addNote('graph note secret text must not leak', ['privacy'], 'tester');
  app.brain.col.Tool.define('SpecialTool', function (s) { this.name = (s && s.name) || 'st'; });

  const m2 = await req('GET', base + '/3d/refresh-now');
  const meta2 = JSON.parse(m2.text);
  assert.equal(meta2.ok, true, 'second refresh ok: ' + meta2.lastError);

  const g = await req('GET', base + '/3d/graph.json');
  assert.equal(g.status, 200);
  const graph = JSON.parse(g.text);
  assert.ok(Array.isArray(graph.nodes) && graph.nodes.length >= 4, 'subtype adds a 4th type node: ' + graph.nodes.length);
  assert.ok(graph.nodes.some(n => n.id === 'Tool.SpecialTool' || n.id.endsWith('SpecialTool')), 'subtype node present');
  assert.ok(meta2.links >= 1, 'subtype inheritance link present in graph links');
  assert.ok(meta2.execflow >= 1, 'flow edges present in execflow');
  assert.ok(g.text.includes('graphTool'), 'newly invented tool appears in live 3D graph without restart');
  assert.equal(g.text.includes('graph note secret text must not leak'), false, 'note text never exported');
  assert.equal(g.text.includes('args.n * 99'), false, 'handler source never exported');

  const usagesJson = fs.readFileSync(path.join(dir, 'brain-tactica', '.tactica', 'usages.json'), 'utf8');
  assert.equal(usagesJson.includes('args.n * 99'), false);
  assert.equal(usagesJson.includes('graph note secret text must not leak'), false);

  // MCP JSON-RPC still works on the same HTTP server:
  const init = await req('POST', app.mcpServer.url, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
  assert.equal(init.status, 200);
  assert.equal(JSON.parse(init.text).result.serverInfo.name, 'reflexia-stdio-brain');

  // brain_status exposes brain3d URL:
  const st = await app.mcpCallTool('brain_status', {});
  assert.ok(st.brain3d && st.brain3d.url.endsWith('/3d/'));
});
