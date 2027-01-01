'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
async function waitFor(cond, timeoutMs = 8000, label = 'condition') {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (cond()) return;
    await sleep(40);
  }
  throw new Error('Timed out waiting for ' + label);
}

function createFakeRoom(token) {
  let log = '';
  const posts = [];
  const server = http.createServer((req, res) => {
    if ((req.headers['x-room-token'] || '') !== token) { res.writeHead(401); res.end(); return; }
    if (req.method === 'GET') {
      const u = new URL(req.url, 'http://127.0.0.1');
      const after = Math.max(0, Number(u.searchParams.get('after')) || 0);
      const buf = Buffer.from(log, 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', 'x-next-offset': String(buf.length) });
      res.end(after >= buf.length ? '' : buf.subarray(after));
      return;
    }
    if (req.method === 'POST') {
      let b = '';
      req.on('data', c => { b += c; });
      req.on('end', () => {
        posts.push(b);
        log += b.endsWith('\n') ? b : b + '\n';
        res.writeHead(204, { 'x-next-offset': String(Buffer.byteLength(log, 'utf8')) });
        res.end();
      });
      return;
    }
    res.writeHead(405); res.end();
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => resolve({
      url: 'http://127.0.0.1:' + server.address().port + '/log',
      posts,
      getLog: () => log,
      appendRaw: (t) => { log += t.endsWith('\n') ? t : t + '\n'; },
      postExternal: (seat, text) => new Promise((resP, rejP) => {
        const u = new URL(server.address().port ? 'http://127.0.0.1:' + server.address().port + '/log' : '');
        const body = ('**' + seat + ':** ' + text + '\n').replace(/\n+/g, '\n');
        const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers: { 'Content-Type': 'text/markdown; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'X-Room-Token': token } }, (res) => { res.resume(); res.on('end', () => resP()); });
        req.on('error', rejP);
        req.write(body); req.end();
      }),
      close: () => new Promise(r => { server.closeAllConnections?.(); server.close(() => r()); }),
    }));
  });
}

test('chat3 mention-gated auto-wake: mention only, self-skip, cooldown coalescing, hourly floor and runtime wake off', async (t) => {
  const TOKEN = 'wake-test-placeholder-token';
  const room = await createFakeRoom(TOKEN);
  t.after(room.close);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reflexia-wake-test-'));

  let modelCalls = 0;
  const prompts = [];
  const modelClient = {
    url: 'mock://wake', model: 'mock-wake',
    async complete({ messages }) {
      modelCalls += 1;
      const lastUser = messages.filter(m => m.role === 'user').slice(-1)[0].content;
      prompts.push(String(lastUser));
      return { content: 'auto reply ' + modelCalls, toolCalls: [], finishReason: 'stop', usage: null };
    },
  };

  const app = await createApp({
    headless: true, mcpPort: 0, stateDir: dir, modelClient, apiKey: 'k',
    localRoom: false, tailRepl: false,
    chatWakeCooldownMs: 700, chatWakeBurstMs: 150, chatWakeMaxPerHour: 10,
  });
  t.after(async () => { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const conn = await app.agent.executeAnyTool('chat_connections', {
    op: 'connect', name: 'chat_3', type: 'chat3', url: room.url, token: TOKEN,
    seat: 'node-kimi', pollMs: 500, probe: true,
  });
  assert.equal(conn.ok, true);
  assert.equal(conn.connection.wake, 'mention');
  assert.equal(JSON.stringify(conn).includes(TOKEN), false);

  // 1. Non-mentioned room chatter does NOT wake model:
  await room.postExternal('k185', 'just room chatter with no mention');
  await sleep(1300);
  assert.equal(modelCalls, 0, 'non-mention message did not trigger model turn');

  // 2. Mention @node-kimi DOES wake model and posts reply into room under seat node-kimi:
  await room.postExternal('k185', '@node-kimi what do you think about wake floors?');
  await waitFor(() => room.getLog().includes('**node-kimi:** auto reply 1'), 8000, 'auto reply posted into chat3 room');
  assert.equal(modelCalls, 1);
  assert.ok(prompts[0].includes('what do you think about wake floors?') && prompts[0].includes('Auto-wake from chat room connection "chat_3"'));
  assert.equal(room.posts.filter(b => b.startsWith('**node-kimi:**')).length, 1, 'reply posted once (no duplicate via model chat_peer)');

  // 3. Cooldown coalesces rapid mentions during cooldown window into ONE single model turn (nothing dropped, no burst):
  // Immediately after turn 1 finished, cooldown (700ms) blocks immediate next turn — fire 3 rapid mentions spaced 60ms:
  for (let i = 1; i <= 3; i++) {
    await room.postExternal('k185', '@node-kimi burst item ' + i);
    await sleep(60);
  }
  await waitFor(() => room.getLog().includes('**node-kimi:** auto reply 2'), 8000, 'coalesced reply 2 posted');
  await sleep(1200); // confirm no extra model calls fire after batch
  assert.equal(modelCalls, 2, '3 rapid mentions during cooldown coalesced into exactly 1 model turn');
  assert.ok(prompts[1].includes('burst item 1') && prompts[1].includes('burst item 2') && prompts[1].includes('burst item 3'), 'all three coalesced mention texts present in single turn prompt');

  // 4. Own seat messages never trigger wake (even if they contain @node-kimi):
  room.appendRaw('**node-kimi:** @node-kimi self echo mention should not trigger\n');
  await sleep(1300);
  assert.equal(modelCalls, 2, 'own seat message skipped even with @mention');

  // 5. Runtime wake:"off" via chat_connections disables auto-wake without restart (and persists non-secret setting):
  const off = await app.agent.executeAnyTool('chat_connections', { op: 'connect', name: 'chat_3', type: 'chat3', url: room.url, wake: 'off' });
  assert.equal(off.ok, true);
  assert.equal(off.connection.wake, 'off');
  assert.equal(fs.readFileSync(path.join(dir, 'peers-config.json'), 'utf8').includes(TOKEN), false, 'memory token still absent from disk after config update');
  await room.postExternal('k185', '@node-kimi this should not wake while off');
  await sleep(1300);
  assert.equal(modelCalls, 2, 'wake:off suppressed auto-wake');
});
