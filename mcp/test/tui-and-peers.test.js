'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough, Writable } = require('node:stream');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');
const { parseChat3Blocks } = require('../src/peers');

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
async function waitFor(cond, timeoutMs = 4000, label = 'condition') {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (cond()) return;
    await sleep(20);
  }
  throw new Error('Timed out waiting for ' + label);
}

test('stdio TUI handles !REPL, @strata, /seat routing and /quit cleanly without touching model', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reflexia-tui-test-'));
  const logPath = path.join(dir, 'strata.chat.log');
  fs.writeFileSync(logPath, '', 'utf8');

  let out = '';
  const output = new Writable({
    write(chunk, enc, cb) { out += chunk.toString('utf8'); cb(); },
  });
  const input = new PassThrough();

  const app = await createApp({
    headless: false, input, output, ansi: false, exitOnQuit: false,
    mcpPort: 0, stateDir: path.join(dir, 'state'), strataLogPath: logPath,
    chatSeat: 'viktor', apiKey: 'dummy-key', modelUrl: 'http://127.0.0.1:9/unused',
  });
  t.after(async () => {
    input.end();
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  try {
    await waitFor(() => out.includes('MCP for Kimi: http://127.0.0.1:'), 3000, 'TUI startup banner');

    input.write('!6 * 7\n');
    await waitFor(() => out.split('\n').some(l => l.trim() === '42'), 3000, '!6 * 7 prints 42');

    input.write('@strata hello local room\n');
    await waitFor(() => fs.readFileSync(logPath, 'utf8').includes('viktor> hello local room'), 3000, 'strata log line written');

    input.write('/seat strata\n');
    await waitFor(() => out.includes('Default input seat is now strata'), 3000, 'seat changed message');
    input.write('plain seat message\n');
    await waitFor(() => fs.readFileSync(logPath, 'utf8').includes('viktor> plain seat message'), 3000, 'seat-routed plain line written');

    // Incoming Strata log lines are polled into TUI without model call:
    fs.appendFileSync(logPath, '2027-01-01 12:00:00 strata> hello from local strata\n', 'utf8');
    await waitFor(() => out.includes('hello from local strata'), 3000, 'incoming strata line polled into TUI');

    input.write('/quit\n');
    await waitFor(() => app.tui.closed, 3000, 'tui closed on /quit');
  } finally {
    await app.close();
  }
});

test('parseChat3Blocks splits **seat:** markdown blocks', () => {
  const blocks = parseChat3Blocks('**k185:** hello there\nline two\n**viktor:** hi back\n');
  assert.deepEqual(blocks.map(b => b.seat), ['k185', 'viktor']);
  assert.match(blocks[0].text, /hello there\nline two/);
  assert.equal(blocks[1].text, 'hi back');
});
