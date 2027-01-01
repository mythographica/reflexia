'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
async function waitFor(cond, timeoutMs = 10000, label = 'condition') {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (cond()) return;
    await sleep(30);
  }
  throw new Error('Timed out waiting for ' + label);
}

test('Quit path (same onQuit -> closeAll -> process.exit(0) as TTY Ctrl+C) exits 0 within 6s with inspector CDP WS and MCP SSE open', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reflexia-shutdown-cdp-'));
  const mcpDir = path.resolve(__dirname, '..');

  const env = Object.assign({}, process.env, {
    MCP_PORT: '0',
    AGENT_STATE_DIR: dir,
    MODEL_API_KEY: 'dummy-key',
    MODEL_CHAT_URL: 'http://127.0.0.1:9/unused',
  });
  for (const k of [
    'CHAT3_URL', 'CHAT3_TOKEN', 'CHAT3_TOKEN_FILE', 'STRATA_CHAT_LOG', 'AGENT_API_KEY',
    'AGENT_API_KEY_FILE', 'MODEL_API_KEY_FILE', 'MCP_AUTH_TOKEN', 'AGENT_MODEL_URL',
    'AGENT_PROFILE', 'STRATA_HOME', 'LOCAL_ROOM_LOG', 'LOCAL_CHAT_LOG',
  ]) delete env[k];

  const child = spawn(process.execPath, ['--inspect=0', './main.sh'], {
    cwd: mcpDir, env, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', c => { stdout += c.toString('utf8'); });
  child.stderr.on('data', c => { stderr += c.toString('utf8'); });

  let ws = null;
  let sseReq = null;
  t.after(async () => {
    try { if (ws) ws.close(); } catch (_) {}
    try { if (sseReq) sseReq.destroy(); } catch (_) {}
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL'); } catch (_) {}
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await waitFor(() => /MCP for Kimi: http:\/\/127\.0\.0\.1:\d+\/mcp/.test(stdout), 10000, 'startup banner with MCP URL');
  await waitFor(() => /Debugger listening on (ws:\/\/\S+)/.test(stderr), 5000, 'inspector WebSocket URL on stderr');
  const wsUrl = stderr.match(/Debugger listening on (ws:\/\/\S+)/)[1];
  const mcpUrl = stdout.match(/MCP for Kimi: (http:\/\/127\.0\.0\.1:\d+\/mcp)/)[1];

  // 1. Attach a persistent CDP WebSocket client (like a monitor or DevTools) and NEVER close it before child exit:
  ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.addEventListener('open', res, { once: true }); ws.addEventListener('error', rej, { once: true }); });
  ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: '1+1' } }));
  await sleep(200);

  // 2. Open an MCP SSE stream and hold it open (previous server.close() waited indefinitely on live sockets):
  await new Promise((resolve, reject) => {
    sseReq = http.get(mcpUrl, { agent: false }, (res) => {
      res.once('data', () => resolve());
    });
    sseReq.on('error', reject);
  });

  // 3. Trigger onQuit -> closeAll -> process.exit(0) (same path TTY Ctrl+C uses). Note: non-TTY readline
  // with terminal:false treats raw \x03 as a buffered char, so drive /quit\n here; TTY \x03 is covered in ctrlc-exit.test.js:
  const t0 = Date.now();
  child.stdin.write('/quit\n');
  let exitTimer = null;
  const exitResult = await Promise.race([
    once(child, 'exit'),
    new Promise((_, rej) => {
      exitTimer = setTimeout(() => rej(new Error('Child did not exit within 6s after quit with CDP client attached. stdout=' + stdout + ' stderr=' + stderr)), 6000);
    }),
  ]).finally(() => clearTimeout(exitTimer));
  const elapsed = Date.now() - t0;
  assert.equal(exitResult[0], 0, 'clean exit code 0 (stderr tail: ' + stderr.slice(-200) + ')');
  assert.ok(elapsed < 6000, 'exited promptly in ' + elapsed + 'ms despite open CDP WebSocket');
});
