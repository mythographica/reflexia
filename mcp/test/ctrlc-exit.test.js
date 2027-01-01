'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough, Writable } = require('node:stream');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
async function waitFor(cond, timeoutMs = 5000, label = 'condition') {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (cond()) return;
    await sleep(20);
  }
  throw new Error('Timed out waiting for ' + label);
}

function portClosed(port) {
  return new Promise((resolve) => {
    const req = http.get({ hostname: '127.0.0.1', port, path: '/health', agent: false, timeout: 1500 }, (res) => {
      res.resume();
      res.on('end', () => resolve(false)); // answered -> NOT closed
    });
    req.on('error', () => resolve(true)); // connection refused / closed
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

test('Ctrl+C at idle prompt exits cleanly on first press, restores raw mode + bracketed paste, closes MCP port', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reflexia-ctrlc1-'));
  const input = new PassThrough();
  input.isTTY = true;
  input.columns = 100;
  const rawModes = [];
  input.setRawMode = (m) => { rawModes.push(m); return input; };

  let out = '';
  const output = new Writable({ write(c, e, cb) { out += c.toString('utf8'); cb(); } });
  output.isTTY = true;
  output.columns = 100;

  const app = await createApp({
    headless: false, input, output, exitOnQuit: false, mcpPort: 0, stateDir: dir,
    apiKey: 'k', modelUrl: 'http://127.0.0.1:9/unused', chatSeat: 'viktor',
  });
  const mcpPort = app.mcpServer.port;
  t.after(async () => { input.end(); await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  assert.equal(rawModes[rawModes.length - 1], true, 'editor enabled raw mode on start');

  input.write('some half typed text');
  await sleep(30);
  assert.equal(app.tui.closed, false);

  input.write('\x03'); // Ctrl+C
  await waitFor(() => app.tui.closed === true, 5000, 'tui closed by idle Ctrl+C');
  await waitFor(() => rawModes[rawModes.length - 1] === false, 2000, 'raw mode restored false');
  assert.ok(out.includes('\x1b[?2004l'), 'bracketed paste mode disabled on exit');
  await waitFor(async () => { if (await portClosed(mcpPort)) return true; return false; }, 5000, 'MCP HTTP port closed');
  assert.equal(await portClosed(mcpPort), true);
});

test('Ctrl+C while model busy interrupts turn first, second Ctrl+C exits cleanly', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reflexia-ctrlc2-'));
  const input = new PassThrough();
  input.isTTY = true;
  input.columns = 100;
  input.setRawMode = () => input;
  let out = '';
  const output = new Writable({ write(c, e, cb) { out += c; cb(); } });
  output.isTTY = true;
  output.columns = 100;

  let abortedSeen = false;
  const modelClient = {
    url: 'mock://slow', model: 'mock-slow',
    complete({ signal }) {
      return new Promise((resolve) => {
        const timer = setTimeout(() => resolve({ content: 'slow finished', toolCalls: [], finishReason: 'stop' }), 5000);
        if (signal) {
          signal.addEventListener('abort', () => {
            clearTimeout(timer);
            abortedSeen = true;
            resolve({ content: 'turn interrupted', toolCalls: [], finishReason: 'stop' });
          }, { once: true });
        }
      });
    },
  };

  const app = await createApp({
    headless: false, input, output, exitOnQuit: false, mcpPort: 0, stateDir: dir,
    modelClient, apiKey: 'k', localRoom: false, tailRepl: false,
  });
  t.after(async () => { input.end(); await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  input.write('hi\r'); // submit turn (busy starts)
  await waitFor(() => app.agent.busy === true, 3000, 'agent busy started');
  input.write('\x03'); // first Ctrl+C while busy -> interrupt, NOT exit
  await waitFor(() => abortedSeen === true, 3000, 'first Ctrl+C aborted model signal');
  await sleep(100);
  assert.equal(app.tui.closed, false, 'first Ctrl+C during busy does not close TUI');

  input.write('\x03'); // second Ctrl+C -> clean exit
  await waitFor(() => app.tui.closed === true, 5000, 'second Ctrl+C closed TUI cleanly');
});
