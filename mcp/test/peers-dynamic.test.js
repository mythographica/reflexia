'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');
const { createPeers } = require('../src/peers');

function startFakeChat3(initialMarkdown, requiredToken) {
  let log = initialMarkdown;
  const posts = [];
  const server = http.createServer((req, res) => {
    if ((req.headers['x-room-token'] || '') !== requiredToken) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    if (req.method === 'GET') {
      const u = new URL(req.url, 'http://127.0.0.1');
      const after = Math.max(0, Number(u.searchParams.get('after')) || 0);
      const buf = Buffer.from(log, 'utf8');
      const slice = after >= buf.length ? '' : buf.subarray(after).toString('utf8');
      res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', 'x-next-offset': String(buf.length) });
      res.end(slice);
      return;
    }
    if (req.method === 'POST') {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        posts.push({ body, token: req.headers['x-room-token'] });
        log += body;
        res.writeHead(201);
        res.end('ok');
      });
      return;
    }
    res.writeHead(405); res.end();
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ url: 'http://127.0.0.1:' + server.address().port + '/chat', posts, getLog: () => log, close: () => new Promise(r => { server.closeAllConnections?.(); server.close(() => r()); }) });
    });
  });
}

test('chat_connections configures chat3 and chatlog rooms live without restart, keeps tokens out of results/disk, supports history investigation', async (t) => {
  const savedEnv = { STRATA_CHAT_LOG: process.env.STRATA_CHAT_LOG, CHAT3_URL: process.env.CHAT3_URL, CHAT3_TOKEN: process.env.CHAT3_TOKEN };
  delete process.env.STRATA_CHAT_LOG;
  delete process.env.CHAT3_URL;
  delete process.env.CHAT3_TOKEN;
  t.after(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });

  const fakeRoom = await startFakeChat3('**alice:** question about architecture\n**bob:** thoughts on design\n', 'tok-secret-999');
  t.after(fakeRoom.close);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reflexia-peers-dyn-'));
  const app = await createApp({
    headless: true, mcpPort: 0, stateDir: dir, apiKey: 'k', modelUrl: 'http://127.0.0.1:9/unused',
    brain3dRefreshIntervalMs: 600000, localRoom: false, tailRepl: false,
  });
  t.after(async () => { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  // Tools exposed to model on every step include chat_connections and target is NOT restricted to enum k185/strata:
  const oaTools = app.agent.openaiTools();
  const ccSpec = oaTools.find(s => s.function.name === 'chat_connections');
  assert.ok(ccSpec, 'chat_connections exposed in model tools');
  const cpSpec = oaTools.find(s => s.function.name === 'chat_peer');
  assert.equal(cpSpec.function.parameters.properties.target.enum, undefined, 'chat_peer target accepts arbitrary configured names');
  assert.ok(app.mcpToolsList().some(t => t.name === 'chat_connections'), 'chat_connections exposed on MCP too');

  // Initially no connections (env cleaned):
  const initialList = await app.agent.executeAnyTool('chat_connections', {});
  assert.equal(initialList.ok, true);
  assert.deepEqual(initialList.connections, []);

  // 1. Connect chat3 room LIVE at runtime via model tool — with non-persisted memory token:
  const connRes = await app.agent.executeAnyTool('chat_connections', {
    op: 'connect', name: 'roomA', type: 'chat3', url: fakeRoom.url, token: 'tok-secret-999', pollMs: 60000,
  });
  assert.equal(connRes.ok, true);
  assert.equal(connRes.connection.name, 'roomA');
  assert.equal(connRes.connection.hasToken, true);
  assert.equal(connRes.connection.tokenSource, 'memory');
  assert.equal(JSON.stringify(connRes).includes('tok-secret-999'), false, 'token never appears in tool result JSON');

  // Non-secret config persisted to peers-config.json, raw token NEVER on disk:
  const cfgPath = path.join(dir, 'peers-config.json');
  const cfgRaw = fs.readFileSync(cfgPath, 'utf8');
  assert.ok(cfgRaw.includes('roomA'));
  assert.equal(cfgRaw.includes('tok-secret-999'), false, 'memory token never written to disk config');

  // 2. Investigate room history on demand without advancing poller cursor:
  const hist = await app.agent.executeAnyTool('read_peer', { target: 'roomA', history: true, limit: 10 });
  assert.equal(hist.ok, true);
  assert.equal(hist.messages.length, 2);
  assert.equal(hist.messages[0].seat, 'alice');
  assert.ok(hist.nextOffset > 0, 'returns nextOffset for pagination');

  // 3. Send to custom connection name via chat_peer:
  const sent = await app.agent.executeAnyTool('chat_peer', { target: 'roomA', text: 'hello from agent' });
  assert.equal(sent.ok, true);
  assert.ok(fakeRoom.getLog().includes('**viktor:** hello from agent\n'));
  assert.equal(fakeRoom.posts.length, 1);
  assert.equal(fakeRoom.posts[0].token, 'tok-secret-999', 'memory token used on authenticated POST');

  // 4. Connect chatlog connection via MCP tool and send via MCP chat_peer — all without restart:
  const logPath = path.join(dir, 'custom.chat.log');
  fs.writeFileSync(logPath, '2027-01-01 10:00:00 zoe> first backlog line\n', 'utf8');
  const mcpConn = await app.mcpCallTool('chat_connections', { op: 'connect', name: 'logB', type: 'chatlog', path: logPath });
  assert.equal(mcpConn.ok, true);
  const mcpReadHist = await app.mcpCallTool('read_peer', { target: 'logB', history: true, limit: 5 });
  assert.equal(mcpReadHist.ok, true);
  assert.equal(mcpReadHist.messages.some(m => m.text === 'first backlog line'), true, 'chatlog history tail readable on demand');
  const mcpSend = await app.mcpCallTool('chat_peer', { target: 'logB', text: 'message to custom log' });
  assert.equal(mcpSend.ok, true);
  assert.ok(fs.readFileSync(logPath, 'utf8').includes('> message to custom log'));

  // Live poller (set pollMs small on new room) picks up external append without restart:
  await app.agent.executeAnyTool('chat_connections', { op: 'connect', name: 'logFast', type: 'chatlog', path: logPath, pollMs: 500, probe: false });
  fs.appendFileSync(logPath, '2027-01-01 10:05:00 amy> live incoming external line\n', 'utf8');
  await new Promise(r => setTimeout(r, 1100));
  const inboxRead = await app.agent.executeAnyTool('read_peer', { target: 'logFast', limit: 10 });
  assert.equal(inboxRead.ok, true);
  assert.ok(inboxRead.messages.some(m => m.text === 'live incoming external line'), 'background poller delivered live line into inbox');

  // 5. Remove connection at runtime — subsequent send returns clear error with available names:
  const rem = await app.agent.executeAnyTool('chat_connections', { op: 'remove', name: 'roomA' });
  assert.equal(rem.ok, true);
  const afterRem = await app.agent.executeAnyTool('chat_peer', { target: 'roomA', text: 'should fail cleanly' });
  assert.equal(afterRem.ok, false);
  assert.ok(Array.isArray(afterRem.available) && afterRem.available.includes('logB'));

  // 6. Non-secret config + tombstones restore cleanly on a fresh createPeers over same stateDir:
  const peers2 = createPeers({ stateDir: dir, strataLogPath: logPath });
  try {
    assert.ok(peers2.listConnections().some(c => c.name === 'logB'), 'persisted non-secret logB restored on new instance');
    assert.equal(peers2.listConnections().some(c => c.name === 'roomA'), false, 'removed roomA stays removed (tombstone)');
    peers2.removeConnection('strata');
  } finally { peers2.close(); }

  const peers3 = createPeers({ stateDir: dir, strataLogPath: logPath });
  try {
    assert.equal(peers3.listConnections().some(c => c.name === 'strata'), false, 'tombstoned default strata not re-added from option/env');
  } finally { peers3.close(); }
});
