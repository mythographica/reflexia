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

function getJson(urlStr) {
  return new Promise((resolve, reject) => {
    const req = http.get(urlStr, { agent: false }, (res) => {
      let b = '';
      res.on('data', c => { b += c; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, json: JSON.parse(b) }); } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
  });
}

test('node --inspect=0 ./main.sh boots TUI+MCP in one process, serves HTTP and exits 0 on /quit', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reflexia-spawn-test-'));
  const mcpDir = path.resolve(__dirname, '..');

  const env = Object.assign({}, process.env, {
    MCP_PORT: '0',
    AGENT_STATE_DIR: dir,
    MODEL_API_KEY: 'dummy-key',
    MODEL_CHAT_URL: 'http://127.0.0.1:9/unused',
  });
  for (const k of ['CHAT3_URL', 'CHAT3_TOKEN', 'CHAT3_TOKEN_FILE', 'STRATA_CHAT_LOG', 'AGENT_API_KEY', 'AGENT_API_KEY_FILE', 'MODEL_API_KEY_FILE', 'MCP_AUTH_TOKEN', 'AGENT_MODEL_URL']) {
    delete env[k];
  }

  const child = spawn(process.execPath, ['--inspect=0', './main.sh'], {
    cwd: mcpDir, env, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', c => { stdout += c.toString('utf8'); });
  child.stderr.on('data', c => { stderr += c.toString('utf8'); });

  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL'); } catch (_) {}
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await waitFor(() => /MCP for Kimi: http:\/\/127\.0\.0\.1:\d+\/mcp/.test(stdout), 10000, 'startup banner with MCP URL');
  const m = stdout.match(/MCP for Kimi: (http:\/\/127\.0\.0\.1:\d+\/mcp)/);
  assert.ok(m, 'MCP URL line found in stdout');
  const healthUrl = m[1].replace(/\/mcp$/, '/health');
  const h = await getJson(healthUrl);
  assert.equal(h.status, 200);
  assert.equal(h.json.ok, true);

  // 9229 / inspector banner is on stderr; check our process did not fail to start:
  assert.equal(stderr.includes('reflexia/mcp failed to start'), false, 'stderr: ' + stderr);

  child.stdin.write('/quit\n');
  child.stdin.end();
  let exitTimer = null;
  const exitResult = await Promise.race([
    once(child, 'exit'),
    new Promise((_, rej) => {
      exitTimer = setTimeout(() => rej(new Error('Child did not exit within 8s after /quit. stdout=' + stdout + ' stderr=' + stderr)), 8000);
    }),
  ]).finally(() => clearTimeout(exitTimer));
  assert.equal(exitResult[0], 0, 'exit code 0 (stderr: ' + stderr.slice(-400) + ')');
});
