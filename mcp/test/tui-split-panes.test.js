'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough, Writable } = require('node:stream');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createTui } = require('../src/tui');
const { createApp } = require('../src/app');

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
async function waitFor(cond, timeoutMs = 5000, label = 'condition') {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (cond()) return;
    await sleep(15);
  }
  throw new Error('Timed out waiting for ' + label);
}

// Fixed-size VT100 screen grid supporting CUP (H), CHA (G), CUU/CUD/CUF/CUB (A/B/C/D), ED (J) and EL (K):
function createFixedScreen(rows = 30, cols = 100) {
  const grid = Array.from({ length: rows }, () => '');
  let curLine = 0;
  let curCol = 0;
  let pending = '';
  const putChar = (ch) => {
    const l = grid[curLine] || '';
    if (curCol >= l.length) grid[curLine] = l + ' '.repeat(curCol - l.length) + ch;
    else grid[curLine] = l.slice(0, curCol) + ch + l.slice(curCol + 1);
    curCol = Math.min(cols - 1, curCol + 1);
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
            const p = params.split(';');
            curLine = Math.max(0, Math.min(rows - 1, (parseInt(p[0], 10) || 1) - 1));
            curCol = Math.max(0, Math.min(cols - 1, (parseInt(p[1], 10) || 1) - 1));
          } else if (cmd === 'G') {
            curCol = Math.max(0, Math.min(cols - 1, (parseInt(params.split(';')[0], 10) || 1) - 1));
          } else if (cmd === 'A') curLine = Math.max(0, curLine - (parseInt(params, 10) || 1));
          else if (cmd === 'B') curLine = Math.min(rows - 1, curLine + (parseInt(params, 10) || 1));
          else if (cmd === 'C') curCol = Math.min(cols - 1, curCol + (parseInt(params, 10) || 1));
          else if (cmd === 'D') curCol = Math.max(0, curCol - (parseInt(params, 10) || 1));
          else if (cmd === 'J') {
            const mode = parseInt(params || '0', 10) || 0;
            if (mode === 2) { grid.fill(''); curLine = 0; curCol = 0; }
            else if (mode === 0) grid[curLine] = grid[curLine].slice(0, curCol);
          } else if (cmd === 'K') {
            const dir = parseInt(params || '0', 10) || 0;
            if (dir === 2) grid[curLine] = '';
            else if (dir === 0) grid[curLine] = grid[curLine].slice(0, curCol);
          }
          i += m[0].length;
          continue;
        }
        if (pending[i] === '\r') curCol = 0;
        else if (pending[i] === '\n') { curLine = Math.min(rows - 1, curLine + 1); curCol = 0; }
        else putChar(pending[i]);
        i += 1;
      }
      pending = pending.slice(i);
      cb();
    },
  });
  stream.isTTY = true;
  stream.columns = cols;
  stream.rows = rows;
  return {
    stream,
    rows: () => grid.slice(),
    text: () => grid.join('\n'),
    findRow: (needle) => grid.findIndex(l => l.includes(needle)),
  };
}

function makeTtyInput() {
  const input = new PassThrough();
  input.isTTY = true;
  input.columns = 100;
  input.rows = 30;
  input.setRawMode = () => input;
  return input;
}

test('TTY split panes: tooling in top 1/3, chat in bottom 2/3, optional timestamps, and internal cut buffer (Ctrl+W word, Ctrl+U/K line cut, Ctrl+Y yank)', (t) => {
  const term = createFixedScreen(30, 100);
  const input = makeTtyInput();
  let clipboardCalls = 0;
  const tui = createTui({
    input, output: term.stream,
    clearScreenOnStart: false,
    clipboardReader: async () => { clipboardCalls += 1; return { ok: true, kind: 'text', text: 'OS-CLIP' }; },
  });
  t.after(() => { tui.close(); input.end(); });

  tui.tool('[tool] test-tool-marker');
  tui.model('strata> real chat message here');

  const sepRow = term.rows().findIndex(l => { const t = l.trim(); return t.length >= 5 && /^─+$/.test(t); });
  const toolRow = term.findRow('test-tool-marker');
  const chatRow = term.findRow('real chat message here');
  assert.ok(sepRow > 3 && sepRow < 26, 'thin separator row positioned between top tooling third and bottom chat two-thirds: ' + sepRow);
  assert.ok(toolRow >= 0 && toolRow < sepRow, 'tool line rendered inside top tooling pane above separator');
  assert.ok(chatRow > sepRow, 'chat line rendered inside chat pane below separator');
  assert.ok(/\d{2}:\d{2}:\d{2} strata> real chat message here/.test(term.text()), 'chat line shows HH:MM:SS timestamp + who');

  assert.equal(tui.toggleTimestamps(), false, 'toggleTimestamps turns timestamps off');
  tui.model('strata> second msg without ts');
  assert.ok(term.text().includes('strata> second msg without ts'), 'second chat line visible');
  assert.ok(!/\d{2}:\d{2}:\d{2} strata> second msg without ts/.test(term.text()), 'timestamp omitted after toggle off');

  // Cut buffer keys via raw terminal control bytes:
  input.write('alpha beta gamma');
  assert.deepEqual(tui.draftLines, ['alpha beta gamma']);
  input.write('\x17'); // Ctrl+W -> cut word before cursor
  assert.deepEqual(tui.draftLines, ['alpha beta ']);
  assert.equal(tui.cutBuffer, 'gamma');
  input.write('\x19'); // Ctrl+Y -> paste from internal cut buffer
  input.write('\x19'); // Ctrl+Y again -> repeatable paste
  assert.deepEqual(tui.draftLines, ['alpha beta gammagamma']);
  input.write('\x15'); // Ctrl+U -> cut current line into internal cut buffer
  assert.deepEqual(tui.draftLines, ['']);
  assert.equal(tui.cutBuffer, 'alpha beta gammagamma');
  input.write('\x19'); // Ctrl+Y -> restore cut line text
  assert.deepEqual(tui.draftLines, ['alpha beta gammagamma']);
  input.write('\x0b'); // Ctrl+K -> also cuts current line (kept as alias)
  assert.deepEqual(tui.draftLines, ['']);
  input.write('\x19'); // Ctrl+Y -> restore once more
  assert.deepEqual(tui.draftLines, ['alpha beta gammagamma']);
  assert.equal(clipboardCalls, 0, 'internal cut/paste buffer NEVER touches OS clipboard reader');

  // Mid-line Ctrl+W via direct keypress event:
  input.emit('keypress', '', { name: 'home', sequence: '\x1b[H' });
  input.write('XY');
  input.emit('keypress', '\x17', { ctrl: true, name: 'w', sequence: '\x17' });
  assert.deepEqual(tui.draftLines, ['alpha beta gammagamma']);
  assert.equal(tui.cutBuffer, 'XY');
});

test('TTY stderr/stdout capture routes external logs to tooling pane and suppresses Node inspector banners without leaking globals', (t) => {
  const term = createFixedScreen(30, 110);
  const input = makeTtyInput();
  const origOut = process.stdout.write;
  const origErr = process.stderr.write;

  const tui = createTui({ input, output: term.stream, captureProcessOutput: true, clearScreenOnStart: false });
  t.after(() => {
    tui.close();
    process.stdout.write = origOut;
    process.stderr.write = origErr;
    input.end();
  });

  process.stderr.write('Debugger attached.\nDebugger ending on ws://127.0.0.1:9229/abc\nFor help, see: https://nodejs.org/learn/getting-started/debugging\nDebugger listening on ws://127.0.0.1:9229/abc\n');
  process.stderr.write('[strata timer] tick log line\n');
  process.stdout.write('stray stdout log line\n');
  tui.info('force immediate repaint');

  const toolsText = tui.toolLines.join('\n');
  assert.ok(!toolsText.includes('Debugger attached'), 'Debugger attached banner suppressed from tooling lines');
  assert.ok(!toolsText.includes('Debugger ending'), 'Debugger ending banner suppressed');
  assert.ok(!toolsText.includes('For help, see'), 'debugger help banner suppressed');
  assert.ok(toolsText.includes('[strata timer] tick log line'), 'non-banner stderr routed to tooling pane');
  assert.ok(toolsText.includes('stray stdout log line'), 'stray stdout routed to tooling pane');
  assert.equal(tui.hiddenBannerCount, 4, '4 JS-level inspector banner lines counted as suppressed');

  tui.close();
  assert.equal(process.stdout.write, origOut, 'stdout.write restored on TUI close');
  assert.equal(process.stderr.write, origErr, 'stderr.write restored on TUI close');
});

test('Strata profile on split TUI: inner reflections go to tooling pane only, final replies go to chat pane and room log once', async (t) => {
  const term = createFixedScreen(36, 120);
  const input = makeTtyInput();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reflexia-split-prof-'));
  const roomLog = path.join(dir, 'strata.chat.log');
  fs.writeFileSync(roomLog, '', 'utf8');

  const strataModelCaller = async (messages) => {
    const last = String(messages[messages.length - 1].content || '');
    if (last.includes('INNER_PROMPT_MARKER')) return 'secret inner reflection text';
    if (last.includes('WORK_WITH_CODE_MARKER') && !last.startsWith('Observation')) return 'Spoken words while checking things.\n```js\nreturn 6 * 7;\n```';
    if (last.startsWith('Observation') || last.includes('Observation (real main-thread')) return 'Done checking things.';
    return 'Public spoken answer from Strata.';
  };

  const app = await createApp({
    profile: 'strata', headless: false, input, output: term.stream,
    exitOnQuit: false, mcpPort: 0, stateDir: path.join(dir, 'mcp-state'), strataHome: dir,
    localRoom: true, localRoomLog: roomLog, localRoomPollMs: 60000,
    tailRepl: false, brain3dRefreshIntervalMs: 600000,
    strataModelCaller, clipboardReader: async () => ({ ok: false, error: 'disabled in test' }),
  });
  t.after(async () => {
    input.end();
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // 1. Inner self-prompt reflection -> tooling pane only (never chat pane or shared room chat):
  await globalThis.promptSelf('INNER_PROMPT_MARKER');
  assert.ok(app.tui.toolLines.join('\n').includes('[strata reflection] secret inner reflection text'), 'inner reflection rendered in tooling pane');
  assert.ok(!app.tui.chatLines.join('\n').includes('secret inner reflection text'), 'inner reflection NOT rendered in chat pane');
  assert.ok(!fs.readFileSync(roomLog, 'utf8').includes('secret inner reflection text'), 'inner reflection NOT posted to shared room log');

  // 2. Real reply -> chat pane + room log once, not in tooling pane:
  const r = await app.runUserText('hello strata please speak');
  assert.equal(r.replyText, 'Public spoken answer from Strata.');
  assert.ok(app.tui.chatLines.join('\n').includes('strata> Public spoken answer from Strata.'), 'final reply rendered in chat pane');
  assert.ok(!app.tui.toolLines.join('\n').includes('Public spoken answer from Strata.'), 'final reply not mixed into tooling pane');
  const logText = fs.readFileSync(roomLog, 'utf8');
  assert.equal(logText.split('Public spoken answer from Strata.').length - 1, 1, 'final reply written to room log once');

  // 2b. Prose spoken alongside code -> chat pane + room log once; code + observations -> service pane ONLY:
  const r2 = await app.runUserText('WORK_WITH_CODE_MARKER');
  assert.ok(app.tui.chatLines.some(l => l.includes('Spoken words while checking things.')), 'spoken prose alongside code shown in chat pane');
  assert.ok(app.tui.chatLines.some(l => l.includes('Done checking things.')), 'final reply shown in chat pane');
  assert.ok(app.tui.toolLines.some(l => l.includes('return 6 * 7') && l.includes('[strata js]')), 'executed JS code shown in service pane');
  assert.ok(app.tui.toolLines.some(l => l.includes('42')), 'Observation result shown in service pane');
  assert.ok(!app.tui.chatLines.some(l => l.includes('return 6 * 7')), 'JS code NOT placed in chat pane');
  const logAfterCode = fs.readFileSync(roomLog, 'utf8');
  assert.equal(logAfterCode.split('Spoken words while checking things.').length - 1, 1, 'spoken prose with code in room log once');
  assert.equal(logAfterCode.split('Done checking things.').length - 1, 1, 'final reply in room log once');
  assert.ok(!logAfterCode.includes('return 6 * 7'), 'JS code NOT written into shared room chat log');

  // 3. /ts keyboard command toggles timestamps:
  input.write('/ts\r');
  await waitFor(() => app.tui.timestamps === false, 3000, '/ts command toggles timestamps off');
});


test('TUI facade is live-swappable from inside a running app via ui.replace (decorator + full factory) and ui.reset without restart', async (t) => {
  const term = createFixedScreen(30, 100);
  const input = makeTtyInput();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reflexia-facade-'));
  const app = await createApp({
    headless: false, input, output: term.stream, ansi: true,
    exitOnQuit: false, mcpPort: 0, stateDir: dir, tailRepl: false,
    modelClient: { url: 'mock://f', model: 'm', complete: async () => ({ content: 'unused', toolCalls: [], finishReason: 'stop' }) },
    apiKey: 'k', localRoom: false,
  });
  t.after(async () => { input.end(); await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  assert.equal(app.tui, app.tuiFacade, 'app.tui and app.tuiFacade expose the same live facade object');
  const originalBackend = app.tui.getBackend();
  assert.equal(typeof originalBackend.model, 'function');

  // 1. Decorator mode via `!` REPL `ui` binding — underlying backend keeps running, only `model` is intercepted:
  const r = await app.repl("ui.replace({ model: (t) => { globalThis.__decoratedMsgs = (globalThis.__decoratedMsgs || []).concat([t]); return 'intercepted'; } }, { closePrevious: false }); return 'swapped-ok';");
  assert.equal(r.ok, true, 'repl replace succeeded: ' + JSON.stringify(r));
  assert.ok(r.result.includes('swapped-ok'), 'repl returned swap marker');
  assert.equal(app.tui.model('intercepted model line'), 'intercepted', 'decorator override handles model()');
  assert.deepEqual(globalThis.__decoratedMsgs, ['intercepted model line']);
  assert.equal(app.tui.closed, false, 'old backend still alive underneath decorator');
  app.tui.info('underlying info still works');
  assert.ok(app.tui.toolLines.some(l => l.includes('underlying info still works')), 'non-overridden info() delegates to original backend');

  // 2. Full factory replacement via MCP repl_eval path — closes old backend and installs custom backend object:
  const mcpRes = await app.mcpCallTool('repl_eval', { code: "ui.replace(() => { const seen = []; let isClosed = false; return { isTty: true, get closed() { return isClosed; }, info: (t) => { seen.push(t); }, model: (t) => { seen.push('M:' + t); }, close: () => { isClosed = true; }, getSeen: () => seen }; }); return 'factory-swapped';" });
  assert.equal(mcpRes.ok, true, 'mcp repl_eval factory swap ok: ' + JSON.stringify(mcpRes));
  assert.ok(app.tui.getBackend() !== originalBackend, 'backend instance replaced without restarting app');
  assert.equal(originalBackend.closed, true, 'previous default backend closed on full factory replacement');
  app.tui.info('custom info channel');
  assert.deepEqual(app.tui.getBackend().getSeen(), ['custom info channel'], 'custom backend info invoked');

  // 3. reset() restores a fresh default TUI cleanly:
  app.tui.reset();
  assert.equal(app.tui.getBackend().isTty, true, 'reset restores default TTY backend');
  assert.equal(app.tui.closed, false);
  delete globalThis.__decoratedMsgs;
});


test('TTY boot seeds chat pane with latest room log messages (original timestamps), and live factory reload via facade keeps chat working', async (t) => {
  const term = createFixedScreen(36, 110);
  const input = makeTtyInput();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reflexia-seed-'));
  const roomLog = path.join(dir, 'room.chat.log');
  fs.writeFileSync(roomLog, [
    '2027-01-02 02:30:00 viktor> earlier question from operator',
    '2027-01-02 02:30:05 strata> First line of old reply.',
    '2027-01-02 02:30:05 strata> Second line of same old reply.',
    '2027-01-02 02:31:12 kimi> @strata note from peer',
    '',
  ].join('\n'), 'utf8');

  const app = await createApp({
    headless: false, input, output: term.stream,
    exitOnQuit: false, mcpPort: 0, stateDir: dir, localRoomLog: roomLog, localRoom: true,
    localRoomPollMs: 60000, tailRepl: false, brain3dRefreshIntervalMs: 600000,
    modelClient: { url: 'mock://seed', model: 'm', complete: async () => ({ content: 'Fresh live reply after swap.', toolCalls: [], finishReason: 'stop' }) },
    apiKey: 'k',
  });
  t.after(async () => { input.end(); await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const joined = app.tui.chatLines.join('\n');
  assert.ok(joined.includes('viktor> earlier question from operator'), 'pre-boot operator line seeded into chat pane');
  assert.ok(joined.includes('strata> First line of old reply.\nstrata> Second line of same old reply.') || joined.includes('First line of old reply.\nSecond line of same old reply'), 'adjacent same-second lines grouped into one multi-line message');

  // Live hot-apply via facade: clear cached tui module and swap to freshly loaded factory without restart:
  const r = await app.repl("ui.replace((ctx) => { const req = require('module').createRequire(process.cwd() + '/main.sh'); const p = req.resolve('./src/tui.js'); delete req.cache[p]; const m = req('./src/tui.js'); const entries = m.readRecentRoomMessages(" + JSON.stringify(roomLog) + ", 20).map(e => ({ text: e.text, ts: e.ts, color: e.seat === 'agent' ? 'green' : 'cyan' })); const nt = m.createTui(Object.assign({}, ctx.options, { clearScreenOnStart: false })); nt.seedChat(entries); return nt; }); return 'hot-facade-swapped';");
  assert.equal(r.ok, true, 'hot facade factory replace ok: ' + JSON.stringify(r));
  assert.equal(app.tui.closed, false, 'new front-end open after live swap');
  assert.ok(app.tui.chatLines.join('\n').includes('First line of old reply.'), 'seeded messages present after live hot swap');
  const reqCheck = await app.repl('return typeof require.resolve + "/" + typeof require.cache;');
  assert.ok(reqCheck.ok && reqCheck.result.includes('function'), 'REPL vm provides real require with .resolve/.cache: ' + reqCheck.result);

  // Keyboard input after live front-end swap still submits to brain:
  input.write('ping after swap\r');
  await waitFor(() => app.tui.chatLines.some(l => l.includes('Fresh live reply after swap.')), 5000, 'model reply received via swapped front-end');
});


test('non-mentioned remote peer lines go to service pane while mentioned lines go to chat pane (mention-gated display)', async (t) => {
  const term = createFixedScreen(30, 110);
  const input = makeTtyInput();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reflexia-peer-display-'));
  const extLog = path.join(dir, 'external.room.log');
  fs.writeFileSync(extLog, '', 'utf8');

  const app = await createApp({
    headless: false, input, output: term.stream, ansi: true,
    exitOnQuit: false, mcpPort: 0, stateDir: dir, tailRepl: false, localRoom: false,
    chatSeat: 'node-kimi', brain3dRefreshIntervalMs: 600000,
    modelClient: { url: 'mock://pd', model: 'm', complete: async () => ({ content: 'should not run', toolCalls: [], finishReason: 'stop' }) },
    apiKey: 'k',
  });
  t.after(async () => { input.end(); await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  await app.peers.upsertConnection({ name: 'ext-room', type: 'chatlog', path: extLog, seat: 'node-kimi', wake: 'mention', pollMs: 100 });
  // Seek poller to EOF of empty file then append non-mentioned external chatter:
  await sleep(150);
  fs.appendFileSync(extLog, '2027-01-02 04:00:00 astra> unrelated PR discussion nobody asked node-kimi\n', 'utf8');
  await waitFor(() => app.tui.toolLines.some(l => l.includes('unrelated PR discussion')), 5000, 'non-mentioned remote line routed to service pane');
  assert.ok(!app.tui.chatLines.some(l => l.includes('unrelated PR discussion')), 'non-mentioned remote line NOT painted into chat pane');

  fs.appendFileSync(extLog, '2027-01-02 04:00:05 astra> @node-kimi what is your take on this?\n', 'utf8');
  await waitFor(() => app.tui.chatLines.some(l => l.includes('@node-kimi what is your take')), 5000, 'mentioned remote line painted in chat pane');
});
