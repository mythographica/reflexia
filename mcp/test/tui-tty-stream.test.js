'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough, Writable } = require('node:stream');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
async function waitFor(cond, timeoutMs = 5000, label = 'condition') {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (cond()) return;
    await sleep(15);
  }
  throw new Error('Timed out waiting for ' + label + ' — screen:\n' + globalThis.__lastTtyScreen);
}

// Minimal VT100 line/cell emulator: overwrites characters at cursor position and honors CSI G (cursorTo) and CSI K (clearLine).
// Without modeling overwrite semantics, ANSI clearLine bugs (which erase just-streamed answers on real terminals) go unseen.
function createFakeTtyScreen() {
  const lines = [''];
  let curLine = 0;
  let curCol = 0;
  let pending = '';
  const ensureLine = (i) => { while (lines.length <= i) lines.push(''); };
  const putChar = (ch) => {
    ensureLine(curLine);
    const l = lines[curLine];
    if (curCol >= l.length) lines[curLine] = l + ' '.repeat(curCol - l.length) + ch;
    else lines[curLine] = l.slice(0, curCol) + ch + l.slice(curCol + 1);
    curCol += 1;
  };
  const stream = new Writable({
    write(chunk, enc, cb) {
      pending += chunk.toString('utf8');
      let i = 0;
      while (i < pending.length) {
        if (pending[i] === '\x1b') {
          const m = pending.slice(i).match(/^\x1b\[([0-9;?]*)([@-~])/);
          if (!m) break;
          const params = m[1];
          const cmd = m[2];
          if (cmd === 'H') {
            const parts = params.split(';');
            curLine = Math.max(0, (parseInt(parts[0], 10) || 1) - 1);
            curCol = Math.max(0, (parseInt(parts[1], 10) || 1) - 1);
            ensureLine(curLine);
          }
          else if (cmd === 'G') { curCol = Math.max(0, (parseInt(params.split(';')[0], 10) || 1) - 1); }
          else if (cmd === 'A') { curLine = Math.max(0, curLine - (parseInt(params, 10) || 1)); }
          else if (cmd === 'B') { curLine += (parseInt(params, 10) || 1); ensureLine(curLine); }
          else if (cmd === 'J') {
            const mode = parseInt(params || '0', 10) || 0;
            ensureLine(curLine);
            if (mode === 2) { lines.length = 0; lines.push(''); curLine = 0; curCol = 0; }
            else if (mode === 0) { lines[curLine] = lines[curLine].slice(0, curCol); lines.length = curLine + 1; }
          }
          else if (cmd === 'K') {
            const dir = parseInt(params || '0', 10) || 0;
            ensureLine(curLine);
            if (dir === 2) lines[curLine] = '';
            else if (dir === 0) lines[curLine] = lines[curLine].slice(0, curCol);
          } else if (cmd === 'C') { curCol += (parseInt(params, 10) || 1); }
          else if (cmd === 'D') { curCol = Math.max(0, curCol - (parseInt(params, 10) || 1)); }
          i += m[0].length;
          continue;
        }
        if (pending[i] === '\r') curCol = 0;
        else if (pending[i] === '\n') { curLine += 1; ensureLine(curLine); curCol = 0; }
        else if (pending[i] === '\b') curCol = Math.max(0, curCol - 1);
        else putChar(pending[i]);
        i += 1;
      }
      pending = pending.slice(i);
      globalThis.__lastTtyScreen = lines.join('\n');
      cb();
    },
  });
  stream.isTTY = true;
  stream.columns = 120;
  stream.rows = 40;
  return { stream, text: () => lines.join('\n') };
}

function countOccurrences(haystack, needle) {
  let count = 0, idx = 0;
  while ((idx = haystack.indexOf(needle, idx)) !== -1) { count += 1; idx += needle.length; }
  return count;
}

test('real TTY stream path renders streamed tokens inline without erasing them (ANSI screen model)', async (t) => {
  const term = createFakeTtyScreen();
  const input = new PassThrough();
  input.isTTY = true;
  input.columns = 120;
  input.setRawMode = () => input;

  let modelCalls = 0;
  const modelClient = {
    url: 'mock://local', model: 'mock-model',
    async complete({ onToken }) {
      modelCalls += 1;
      if (modelCalls === 1) {
        if (onToken) { onToken('Checking '); onToken('tools...'); }
        return {
          content: 'Checking tools...',
          toolCalls: [{ id: 'call_a', type: 'function', function: { name: 'list_types', arguments: '{}' } }],
          finishReason: 'tool_calls', usage: null,
        };
      }
      if (modelCalls === 2) {
        for (const tok of ['Hello', ' there, ', 'Viktor.']) if (onToken) onToken(tok);
        return { content: 'Hello there, Viktor.', toolCalls: [], finishReason: 'stop', usage: null };
      }
      // Third turn: non-streaming response (no onToken calls):
      return { content: 'Plain non-stream answer.', toolCalls: [], finishReason: 'stop', usage: null };
    },
  };

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reflexia-tty-test-'));
  const app = await createApp({
    headless: false, input, output: term.stream, // ansi left default so isTty === true
    exitOnQuit: false, mcpPort: 0, stateDir: dir,
    modelClient, apiKey: 'dummy-key', brain3dRefreshIntervalMs: 600000,
  });
  t.after(async () => {
    input.end();
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  assert.equal(app.tui.isTty, true, 'TUI is in real TTY mode');

  input.write('hi there\r'); // raw-mode terminal Enter sends CR (\r)
  await waitFor(() => term.text().includes('agent> Hello there, Viktor.'), 5000, 'second-step streamed answer visible');
  const s1 = term.text();
  assert.ok(s1.includes('agent> Checking tools...'), 'first-step streamed text survived subsequent clearPromptLine/tool lines');

  input.write('again\r');
  await waitFor(() => term.text().includes('agent> Plain non-stream answer.'), 5000, 'non-streamed answer visible');
  assert.equal(countOccurrences(term.text(), 'Plain non-stream answer.'), 1, 'non-streamed text printed exactly once');

  // MCP-initiated turn via runUserText(text, true) also prints exactly once (no double-print regression):
  const r = await app.runUserText('from mcp please', true);
  assert.equal(r.ok, true);
  await sleep(50);
  assert.equal(countOccurrences(term.text(), 'Plain non-stream answer.'), 2, 'each turn answer printed once (no double agent> print)');
});
