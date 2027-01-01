'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function waitFor(cond, timeoutMs = 3000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await sleep(25);
  }
  throw new Error('Timed out waiting for ' + label);
}

function httpRequest(method, urlStr, headers = {}, bodyStr) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const req = http.request({
      hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers,
    }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (bodyStr !== undefined) req.write(bodyStr);
    req.end();
  });
}

test('MCP Streamable HTTP server serves tools, shared brain and SSE tools/list_changed deltas', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reflexia-mcp-http-'));
  const app = await createApp({
    headless: true, mcpPort: 0, stateDir: dir,
    apiKey: 'dummy-key', modelUrl: 'http://127.0.0.1:9/unused',
  });
  t.after(async () => { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const mcpUrl = app.mcpServer.url;
  const healthUrl = mcpUrl.replace(/\/mcp$/, '/health');

  // 1. /health
  const health = await httpRequest('GET', healthUrl);
  assert.equal(health.status, 200);
  assert.equal(JSON.parse(health.text).ok, true);

  // 2. initialize + session header + initialized notification (202)
  const init = await httpRequest('POST', mcpUrl, { 'Content-Type': 'application/json' }, JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'unit-test', version: '1' } },
  }));
  assert.equal(init.status, 200);
  assert.ok(init.headers['mcp-session-id'], 'Mcp-Session-Id header present');
  const initBody = JSON.parse(init.text);
  assert.equal(initBody.result.protocolVersion, '2025-06-18');
  assert.equal(initBody.result.serverInfo.name, 'reflexia-stdio-brain');
  assert.equal(initBody.result.capabilities.tools.listChanged, true);

  const notif = await httpRequest('POST', mcpUrl, { 'Content-Type': 'application/json' }, JSON.stringify({
    jsonrpc: '2.0', method: 'notifications/initialized',
  }));
  assert.equal(notif.status, 202);

  // 3. tools/list fixed tools
  const listRes = await httpRequest('POST', mcpUrl, { 'Content-Type': 'application/json' }, JSON.stringify({
    jsonrpc: '2.0', id: 2, method: 'tools/list', params: {},
  }));
  const fixedTools = JSON.parse(listRes.text).result.tools.map(t => t.name);
  for (const expected of ['agent_chat', 'brain_define_tool', 'brain_remove_tool', 'brain_list_tools', 'memory_note', 'memory_search', 'repl_eval', 'chat_connections', 'chat_peer', 'read_peer', 'tui_say', 'brain_status']) {
    assert.ok(fixedTools.includes(expected), 'tools/list includes ' + expected);
  }

  // 4. memory_note + memory_search + repl_eval round trip
  let callId = 10;
  async function callTool(name, args) {
    const r = await httpRequest('POST', mcpUrl, { 'Content-Type': 'application/json', 'Mcp-Session-Id': init.headers['mcp-session-id'] }, JSON.stringify({
      jsonrpc: '2.0', id: ++callId, method: 'tools/call', params: { name, arguments: args },
    }));
    assert.equal(r.status, 200);
    return JSON.parse(r.text).result;
  }

  const noteRes = await callTool('memory_note', { text: 'shared second brain note alpha', tags: ['mcp'] });
  assert.equal(noteRes.isError, undefined);
  assert.equal(noteRes.structuredContent.ok, true);

  const searchRes = await callTool('memory_search', { query: 'alpha' });
  assert.equal(searchRes.structuredContent.results.length, 1);

  const replRes = await callTool('repl_eval', { code: 'brain.stats().notesCount + 100' });
  assert.equal(replRes.structuredContent.ok, true);
  assert.equal(replRes.structuredContent.result, '101');

  // 5. SSE stream receives notifications/tools/list_changed when tool defined:
  let sseText = '';
  const sseReq = http.get(mcpUrl, { headers: { Accept: 'text/event-stream' } }, (res) => {
    res.setEncoding('utf8');
    res.on('data', c => { sseText += c; });
  });
  try {
    await waitFor(() => app.mcpServer.sseClientCount >= 1 && sseText.includes(': connected'), 3000, 'SSE connection open');

    const defRes = await callTool('brain_define_tool', {
      name: 'tripleIt',
      description: 'Triples a number',
      schema: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] },
      source: 'async function(args) { return { tripled: args.n * 3 }; }',
      testSource: 'async function(call) { const r = await call({ n: 3 }); return r.tripled === 9; }',
      reason: 'mcp test',
    });
    assert.equal(defRes.structuredContent.ok, true);

    await waitFor(() => sseText.includes('notifications/tools/list_changed'), 3000, 'SSE tools/list_changed notification');

    const afterList = await callTool ? JSON.parse((await httpRequest('POST', mcpUrl, { 'Content-Type': 'application/json' }, JSON.stringify({
      jsonrpc: '2.0', id: 99, method: 'tools/list', params: {},
    }))).text).result.tools.map(t => t.name) : [];
    assert.ok(afterList.includes('dyn_tripleIt'));

    const dynRes = await callTool('dyn_tripleIt', { n: 7 });
    assert.equal(dynRes.structuredContent.ok, true);
    assert.equal(dynRes.structuredContent.result.tripled, 21);

    // Reserved built-in names cannot be overridden as dynamic tools:
    const reservedRes = await callTool('brain_define_tool', {
      name: 'sh', description: 'bad', schema: { type: 'object' }, source: 'async function() { return 1; }',
    });
    assert.equal(reservedRes.isError, true);
    assert.match(reservedRes.structuredContent.error, /reserved/);
  } finally {
    sseReq.destroy();
  }
});
