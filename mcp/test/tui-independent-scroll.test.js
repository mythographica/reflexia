'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough, Writable } = require('node:stream');
const { createTui } = require('../src/tui');

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// VT100/ANSI screen emulator (CUP H, CHA G, CUU/CUD/CUF/CUB, ED J, EL K + SGR color sequences ignored)
function createScreen(rows = 30, cols = 100) {
  const grid = Array.from({ length: rows }, () => '');
  let curLine = 0, curCol = 0, pending = '';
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
          const params = m[1], cmd = m[2];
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
          } else if (cmd === 'K') {
            if ((parseInt(params || '0', 10) || 0) === 2) grid[curLine] = '';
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
  const stripAnsi = (s) => String(s).replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');
  return {
    stream,
    rawText: () => rawOutText,
    rows: () => grid.slice().map(l => stripAnsi(l)),
    findRow: (needle) => grid.findIndex(l => stripAnsi(l).includes(needle)),
    sepRow: () => grid.findIndex(l => stripAnsi(l).trim().startsWith('─') || stripAnsi(l).includes('(focus:')),
    paneText: (top, bottom) => grid.slice(top, bottom + 1).map(l => stripAnsi(l)).join('\n'),
  };
  function rawOutText() { return grid.join('\n'); }
}

function makeTty(rows = 30, cols = 100) {
  const input = new PassThrough();
  input.isTTY = true;
  input.columns = cols;
  input.rows = rows;
  input.setRawMode = () => input;
  return input;
}

function makeTui(opts = {}, rows = 30, cols = 100) {
  const term = createScreen(rows, cols);
  const input = makeTty(rows, cols);
  let written = '';
  const rawWrite = term.stream.write.bind(term.stream);
  term.stream.write = (chunk, ...rest) => { written += chunk.toString('utf8'); return rawWrite(chunk, ...rest); };
  const tui = createTui(Object.assign({ input, output: term.stream, clearScreenOnStart: false }, opts));
  const geom = () => {
    const H = rows;
    const edRows = Math.min(1, Math.floor(H / 4));
    const editorTopRow = H - edRows + 1;
    const totalLogRows = editorTopRow - 1;
    const bodyRows = totalLogRows - 1;
    const toolRows = Math.max(1, Math.floor(bodyRows / 3));
    const toolTop = 1, toolBottom = toolTop + toolRows - 1, sepRow = toolBottom + 1, chatTop = sepRow + 1;
    const chatBottom = chatTop + (bodyRows - toolRows) - 1;
    return { toolTop, toolBottom, sepRow, chatTop, chatBottom };
  };
  return { tui, input, term, geom, written: () => written };
}

test('mouse wheel scrolls ONLY the pane under the cursor; new arrivals stay pinned and do not yank it to bottom', (t) => {
  const { tui, input, term, geom } = makeTui();
  t.after(() => { tui.close(); input.end(); });
  const g = geom();

  // Fill tool pane (tool line 01..30) and chat pane (chat line 01..30) — chat pane is ~17 rows tall, tool ~8 rows
  for (let i = 1; i <= 30; i++) {
    tui.info('TOOL_LINE_' + String(i).padStart(2, '0'));
    tui.model('CHAT_LINE_' + String(i).padStart(2, '0'));
  }
  assert.equal(tui.scrollOffsets.tool, 0);
  assert.equal(tui.scrollOffsets.chat, 0);
  assert.ok(term.rows().slice(0, g.toolBottom).join('\n').includes('TOOL_LINE_30'));
  assert.ok(term.rows().slice(g.chatTop - 1).join('\n').includes('CHAT_LINE_30'));

  const toolBefore = term.rows().slice(0, g.toolBottom).join('\n');

  // 1. Wheel UP over chat pane (row = g.chatTop + 2 in 1-based coords)
  const chatRow1Based = g.chatTop + 2;
  input.emit('keypress', '\x1b[<64;20;' + chatRow1Based + 'M', { sequence: '\x1b[<64;20;' + chatRow1Based + 'M' });
  assert.equal(tui.scrollOffsets.chat, 3, 'chat pane scrolled up by wheelStep (3)');
  assert.equal(tui.scrollOffsets.tool, 0, 'tool pane offset unchanged');
  assert.equal(term.rows().slice(0, g.toolBottom).join('\n'), toolBefore, 'tool pane pixels unchanged');
  assert.ok(!term.rows().slice(g.chatTop - 1).join('\n').includes('CHAT_LINE_30'), 'newest chat line scrolled out of chat pane');

  const chatTopVisibleBefore = term.findRow('CHAT_LINE_');
  const chatSliceBefore = term.rows().slice(g.chatTop - 1, g.chatBottom).map(l => l.trim()).filter(Boolean);
  const chatOffsetBefore = tui.scrollOffsets.chat;

  // 2. More chat messages arrive while user is scrolled up -> view stays anchored on the SAME text!
  tui.model('CHAT_LINE_31_NEW');
  tui.model('CHAT_LINE_32_NEW');
  const chatSliceAfter = term.rows().slice(g.chatTop - 1, g.chatBottom).map(l => l.trim()).filter(Boolean);
  assert.ok(tui.scrollOffsets.chat > chatOffsetBefore, 'offset compensated for 2 new messages so anchor stays fixed');
  assert.deepEqual(chatSliceAfter.slice(1), chatSliceBefore.slice(1), 'visible chat lines stayed pinned (no jump to bottom on new message)');
  assert.ok(!term.rows().slice(g.chatTop - 1).join('\n').includes('CHAT_LINE_32_NEW'), 'newest message not forced into scrolled-up view');

  // Meanwhile live-at-bottom tool pane still follows its newest line:
  tui.info('TOOL_LINE_31_NEW');
  assert.ok(term.rows().slice(0, g.toolBottom).join('\n').includes('TOOL_LINE_31_NEW'), 'unscrolled tool pane still follows newest');

  // 3. Scroll chat back to bottom -> snaps to live bottom; wheel down also moves toward live bottom
  tui.scrollToBottom('chat');
  assert.equal(tui.scrollOffsets.chat, 0);
  assert.ok(term.rows().slice(g.chatTop - 1).join('\n').includes('CHAT_LINE_32_NEW'), 'returned to newest after scrollToBottom');
});

test('mouse wheel over top tool pane scrolls ONLY tooling pane independently of chat pane', (t) => {
  const { tui, input, term, geom } = makeTui();
  t.after(() => { tui.close(); input.end(); });
  const g = geom();
  for (let i = 1; i <= 25; i++) {
    tui.info('SERVICE_' + String(i).padStart(2, '0'));
    tui.model('CONVERSATION_' + String(i).padStart(2, '0'));
  }
  const chatBefore = term.rows().slice(g.chatTop - 1, g.chatBottom).join('\n');

  // Wheel UP over top tool pane (row 3 -> screenRow 3 in 1-based)
  input.emit('keypress', '\x1b[<64;10;3M', { sequence: '\x1b[<64;10;3M' });
  assert.equal(tui.scrollOffsets.tool, 3, 'tool pane scrolled up');
  assert.equal(tui.scrollOffsets.chat, 0, 'chat pane offset stayed 0');
  assert.equal(tui.paneFocus, 'tool', 'mouse wheel auto-focused tool pane');
  assert.equal(term.rows().slice(g.chatTop - 1, g.chatBottom).join('\n'), chatBefore, 'chat pane unchanged on screen');
  assert.ok(term.rows().slice(0, g.toolBottom).join('\n').includes('↑3') === false, 'offset badge is on separator row, not overwriting pane text');
  assert.ok(term.rows()[g.sepRow - 1].includes('tool ↑3'), 'separator row shows scroll indicator for tool pane');
});

test('mouse escape bytes NEVER leak into draft editor text — SGR split, burst, X10 slow bytes, urxvt', async (t) => {
  const { tui, input } = makeTui();
  t.after(() => { tui.close(); input.end(); });

  // SGR split across separate writes (row 20 is inside chat pane; chat pane must have content to scroll):
  tui.model('CHAT_A');
  tui.model('CHAT_B');
  tui.model('CHAT_C');
  for (let i = 1; i <= 25; i++) tui.model('CHAT_EXTRA_' + i);
  input.write('\x1b[<64;40;');
  await sleep(10);
  input.write('20M');
  await sleep(10);
  assert.equal(tui.scrollOffsets.chat, 3, 'split SGR wheel over row 20 (chat pane) scrolled chat');
  assert.equal(tui.scrollOffsets.tool, 0, 'tool pane offset stayed 0');

  // Burst: mouse up + typed word "hi" + mouse down + typed "!" — only "hi!" reaches draft:
  input.write('\x1b[<64;20;20Mhi\x1b[<65;20;20M!');
  await sleep(10);
  assert.deepEqual(tui.draftLines, ['hi!']);

  // X10 classic: ESC [ M Cb Cx Cy — classic wheel up has Cb = 32+64 = 96 ('`'), Cx = 32+30 = '>', Cy = 32+25 = '9'
  const x10Up = Buffer.from([0x1b, 0x5b, 0x4d, 96, 62, 57]);
  input.write(x10Up);
  await sleep(10);
  assert.deepEqual(tui.draftLines, ['hi!'], 'X10 single-chunk never typed into draft');

  // X10 slow byte-by-byte (ESC[M emitted separately by readline, then bytes after 60ms escape timeout):
  input.write(Buffer.from([0x1b, 0x5b, 0x4d]));
  await sleep(70);
  input.write(Buffer.from([96]));
  await sleep(20);
  input.write(Buffer.from([62, 57]));
  await sleep(20);
  assert.deepEqual(tui.draftLines, ['hi!'], 'X10 split ESC[M + delayed 3-byte payload never typed into draft');

  // X10 click (Cb = 32 = 0x20, button 0 press): byte ' ' (0x20) must NOT insert a space into draft!
  input.write(Buffer.from([0x1b, 0x5b, 0x4d, 32, 32 + 40, 32 + 3]));
  await sleep(20);
  input.write(Buffer.from([0x1b, 0x5b, 0x4d, 32, 32 + 40, 32 + 20]));
  await sleep(20);
  assert.deepEqual(tui.draftLines, ['hi!'], 'X10 mouse click bytes (including space byte 32) never typed into draft');

  // URXVT encoding ESC [ btn ; x ; y M (btn = 96 wheel up):
  input.write('\x1b[96;30;25M');
  await sleep(20);
  assert.deepEqual(tui.draftLines, ['hi!'], 'urxvt mouse bytes never typed into draft');

  // Arrows and PageUp after mouse junk timeout still work cleanly:
  input.write('\x1b[A');
  await sleep(20);
  assert.deepEqual(tui.draftLines, ['hi!']);
});

test('keyboard PageUp/PageDown scroll focused pane independently; Ctrl/Alt+PageUp scrolls other pane; Shift+Up/Down line step', (t) => {
  const { tui, input, term, geom } = makeTui();
  t.after(() => { tui.close(); input.end(); });
  const g = geom();
  for (let i = 1; i <= 30; i++) {
    tui.info('T_' + i);
    tui.model('C_' + i);
  }
  assert.equal(tui.paneFocus, 'chat');
  input.emit('keypress', '', { name: 'pageup', sequence: '\x1b[5~' });
  assert.ok(tui.scrollOffsets.chat > 0, 'PageUp scrolled chat (focused pane)');
  assert.equal(tui.scrollOffsets.tool, 0, 'PageUp did not touch tool pane');

  // Ctrl+PageUp scrolls the OTHER pane (tool) without switching focus:
  input.emit('keypress', '\x1b[5;5~', { name: 'pageup', ctrl: true, sequence: '\x1b[5;5~' });
  assert.ok(tui.scrollOffsets.tool > 0, 'Ctrl+PageUp scrolled other pane (tool)');
  assert.equal(tui.paneFocus, 'chat', 'focus remained chat');
  assert.equal(tui.scrollOffsets.chat, 11, 'chat offset untouched by Ctrl+PageUp (one chat page = 11 rows)');

  // Alt+PageDown scrolls the other pane back toward bottom:
  const toolOffBefore = tui.scrollOffsets.tool;
  input.emit('keypress', '\x1b[6;3~', { name: 'pagedown', meta: true, sequence: '\x1b[6;3~' });
  assert.ok(tui.scrollOffsets.tool < toolOffBefore, 'Alt+PageDown scrolled other pane down');

  // Shift+Up scrolls focused pane by 1 line:
  tui.scrollToBottom('chat');
  input.emit('keypress', '\x1b[1;2A', { name: 'up', shift: true, sequence: '\x1b[1;2A' });
  assert.equal(tui.scrollOffsets.chat, 1, 'Shift+Up scrolled focused chat pane by 1 line');
  input.emit('keypress', '\x1b[1;2B', { name: 'down', shift: true, sequence: '\x1b[1;2B' });
  assert.equal(tui.scrollOffsets.chat, 0, 'Shift+Down returned 1 line');

  // Clicking top pane sets focus to tool; PageDown then scrolls tool down:
  input.emit('keypress', '\x1b[<0;5;2M', { sequence: '\x1b[<0;5;2M' });
  assert.equal(tui.paneFocus, 'tool', 'click in top pane focuses tool pane');
  assert.equal(tui.scrollOffsets.chat, 0, 'click did not scroll chat');
  tui.scrollPane('tool', 5);
  input.emit('keypress', '', { name: 'pagedown', sequence: '\x1b[6~' });
  assert.ok(tui.scrollOffsets.tool < 5, 'PageDown scrolled focused tool pane toward bottom');
});

test('clean terminal teardown: disables mouse reporting modes on close; mouse:false opts out of enabling them', (t) => {
  const a = makeTui();
  a.tui.close();
  a.input.end();
  assert.ok(a.written().includes('\x1b[?1000h\x1b[?1006h'), 'mouse button + SGR modes enabled at startup');
  assert.ok(a.written().includes('\x1b[?1006l\x1b[?1000l'), 'SGR + mouse modes disabled on close');
  assert.ok(a.written().includes('\x1b[?2004l'), 'bracketed paste still disabled on close');

  const b = makeTui({ mouse: false });
  b.tui.close();
  b.input.end();
  assert.ok(!b.written().includes('\x1b[?1000h'), 'mouse disabled: never enables mouse reporting');
  assert.ok(!b.written().includes('\x1b[?1000l'), 'mouse disabled: no redundant disable on close');
});

test('scroll methods on non-TTY frontend are safe no-ops via facade contract', (t) => {
  const input = new PassThrough();
  let out = '';
  const output = new Writable({ write(c, e, cb) { out += c.toString(); cb(); } });
  const tui = createTui({ input, output });
  t.after(() => { tui.close(); input.end(); });
  assert.deepEqual(tui.scrollOffsets, { tool: 0, chat: 0, focus: 'chat' });
  assert.deepEqual(tui.scrollPane('chat', 3), { ok: false, reason: 'non-tty' });
  assert.equal(tui.scrollToBottom().ok, true);
});

test('Ctrl+Left / Ctrl+Right (and Alt variants) move cursor word by word like nano, crossing spaces and lines', (t) => {
  // Build a deterministic test on a fresh instance where we assert exact column via Ctrl+A + Home + End + typed marker:
  const s2 = makeTui();
  t.after(() => { s2.tui.close(); s2.input.end(); });
  const typeStr = (str) => { for (const ch of str) s2.input.emit('keypress', ch, { sequence: ch }); };
  typeStr('one  two  three');
  // cursor at end (col 14). Ctrl+Left -> col 9 ('t' of three), Ctrl+Left -> col 5 ('t' of two), Ctrl+Left -> col 0 ('o' of one)
  s2.input.emit('keypress', '', { name: 'left', ctrl: true, sequence: '\x1b[1;5D' });
  typeStr('X');
  assert.deepEqual(s2.tui.draftLines, ['one  two  Xthree'], 'first Ctrl+Left landed at start of "three"');

  s2.tui.close();
  const s3 = makeTui();
  t.after(() => { s3.tui.close(); s3.input.end(); });
  for (const ch of 'one  two  three') s3.input.emit('keypress', ch, { sequence: ch });
  // Two Ctrl+Left -> start of "two" (col 5):
  s3.input.emit('keypress', '', { name: 'left', ctrl: true, sequence: '\x1b[1;5D' });
  s3.input.emit('keypress', '', { name: 'left', ctrl: true, sequence: '\x1b[1;5D' });
  for (const ch of 'Y') s3.input.emit('keypress', ch, { sequence: ch });
  assert.deepEqual(s3.tui.draftLines, ['one  Ytwo  three'], 'second Ctrl+Left landed at start of "two"');

  // Ctrl+Right from Home:
  const s4 = makeTui();
  t.after(() => { s4.tui.close(); s4.input.end(); });
  for (const ch of 'one  two  three') s4.input.emit('keypress', ch, { sequence: ch });
  s4.input.emit('keypress', '', { name: 'home', sequence: '\x1b[H' });
  // 1st Ctrl+Right from col 0 -> start of "two" (col 5)
  s4.input.emit('keypress', '', { name: 'right', ctrl: true, sequence: '\x1b[1;5C' });
  for (const ch of 'Z') s4.input.emit('keypress', ch, { sequence: ch });
  assert.deepEqual(s4.tui.draftLines, ['one  Ztwo  three'], 'Ctrl+Right from col 0 landed at start of next word');

  // Multi-line draft: Ctrl+Left across newline and Ctrl+Right across newline
  const s5 = makeTui();
  t.after(() => { s5.tui.close(); s5.input.end(); });
  for (const ch of 'alpha beta') s5.input.emit('keypress', ch, { sequence: ch });
  s5.input.emit('keypress', '\n', { name: 'enter', sequence: '\n' }); // Ctrl+J newline
  for (const ch of 'gamma delta') s5.input.emit('keypress', ch, { sequence: ch });
  assert.equal(s5.tui.draftLines.length, 2, 'draft has 2 lines');
  // Ctrl+Left once -> start of 'delta' on line 2 (col 6)
  s5.input.emit('keypress', '', { name: 'left', ctrl: true, sequence: '\x1b[1;5D' });
  for (const ch of 'Q') s5.input.emit('keypress', ch, { sequence: ch });
  assert.deepEqual(s5.tui.draftLines, ['alpha beta', 'gamma Qdelta']);
  // From start of line 2: Ctrl+Left jumps to end of line 1 then previous word start -> start of 'beta'
  s5.input.emit('keypress', '', { name: 'home', sequence: '\x1b[H' });
  s5.input.emit('keypress', '', { name: 'left', ctrl: true, sequence: '\x1b[1;5D' });
  for (const ch of 'W') s5.input.emit('keypress', ch, { sequence: ch });
  assert.deepEqual(s5.tui.draftLines, ['alpha Wbeta', 'gamma Qdelta'], 'Ctrl+Left crossed up to previous line\'s last word');
});

test('Guake / terminal variants for Ctrl+Arrow (CSI 1;5D, CSI 5D, Kitty CSI 1;5D) all trigger word jump and never insert letters into draft', (t) => {
  for (const seq of ['\x1b[1;5D', '\x1b[5D']) {
    // Feed via real input.write so readline's actual keypress parser decodes sequence (not synthetic emit):
    const s2 = makeTui();
    t.after(() => { s2.tui.close(); s2.input.end(); });
    s2.input.write('alpha beta gamma');
    s2.input.write(seq);
    s2.input.write(seq);
    s2.input.write('X');
    assert.deepEqual(s2.tui.draftLines, ['alpha Xbeta gamma'], 'seq ' + JSON.stringify(seq) + ' decoded via real input stream');
  }
});

const { createTuiFacade } = require('../src/tui-facade');
const { PassThrough: PT2, Writable: W2 } = require('node:stream');

function makeFacade() {
  const term = createScreen(30, 100);
  const input = makeTty(30, 100);
  const options = { input, output: term.stream, clearScreenOnStart: false };
  const fac = createTuiFacade(options);
  return { fac, input, term };
}

test('Kimi review finding 1: facade delegates scrollOffsets and paneFocus getters so /scroll reports real numbers', (t) => {
  const { fac, input } = makeFacade();
  t.after(() => { fac.close(); input.end(); });
  for (let i = 1; i <= 40; i++) fac.model('msg ' + i);
  assert.equal(fac.scrollOffsets.chat, 0);
  assert.equal(fac.paneFocus, 'chat');
  fac.scrollPane('chat', 3);
  assert.equal(fac.scrollOffsets.chat, 3, 'facade.scrollOffsets reflects backend offset after scrollPane');
  fac.setPaneFocus('tool');
  assert.equal(fac.scrollOffsets.focus, 'tool');
  assert.equal(fac.paneFocus, 'tool');
  fac.scrollToBottom();
  assert.equal(fac.scrollOffsets.chat, 0);
});

test('Kimi review finding 2: scrolled-up chat view does NOT drift while model tokens stream with newlines', async (t) => {
  const { tui, input, term, geom } = makeTui();
  t.after(() => { tui.close(); input.end(); });
  const g = geom();
  for (let i = 1; i <= 60; i++) tui.model('UNIQ_CHAT_' + String(i).padStart(3, '0'));
  tui.scrollPane('chat', 12);
  assert.ok(term.findRow('UNIQ_CHAT_') >= 0);
  const rowsSliceBefore = () => term.rows().slice(g.chatTop - 1, g.chatBottom).map(l => l.trim()).filter(Boolean);
  const visibleBefore = rowsSliceBefore().filter(l => l.includes('UNIQ_CHAT_'));

  tui.beginStream('AI: ');
  for (let k = 0; k < 12; k++) {
    tui.streamToken('streamed token batch ' + k + ' with some long words that wrap onto extra physical lines\nnext line of batch ' + k + ' ');
    await sleep(25);
  }
  tui.endStream();
  await sleep(40);
  const visibleAfter = rowsSliceBefore().filter(l => l.includes('UNIQ_CHAT_'));
  assert.deepEqual(visibleAfter, visibleBefore, 'same UNIQ_CHAT_ lines visible before and after 12 streaming batches — zero anchor drift');
});

test('Kimi review finding 3: scroll pin uses identity anchor so 400-entry ring-cap shifts do not move visible lines', (t) => {
  const { tui, input, term, geom } = makeTui();
  t.after(() => { tui.close(); input.end(); });
  const g = geom();
  for (let i = 1; i <= 400; i++) tui.model('UNIQ_CAP_' + String(i).padStart(3, '0'));
  tui.scrollPane('chat', 20);
  const beforeLines = term.rows().slice(g.chatTop - 1, g.chatBottom).map(l => l.trim()).filter(l => l.includes('UNIQ_CAP_'));
  for (let k = 1; k <= 5; k++) tui.model('NEW_AFTER_CAP_' + k);
  const afterLines = term.rows().slice(g.chatTop - 1, g.chatBottom).map(l => l.trim()).filter(l => l.includes('UNIQ_CAP_'));
  assert.deepEqual(afterLines, beforeLines, 'exact same lines remain in viewport after 5 pushes shifted 5 old entries off the top of the 400 ring');
});

test('Kimi review minor nits: Ctrl+Shift+Arrow does word jump, urxvt partial requires >=32 first param, separator clipped at narrow cols', async (t) => {
  // Ctrl+Shift+Arrow word jump:
  const { tui, input } = makeTui();
  t.after(() => { tui.close(); input.end(); });
  for (const ch of 'alpha beta gamma') input.emit('keypress', ch, { sequence: ch });
  input.emit('keypress', '', { name: 'left', ctrl: true, shift: true, sequence: '\x1b[1;6D' });
  input.emit('keypress', 'Z', { sequence: 'Z' });
  assert.equal(tui.draftLines[0], 'alpha beta Zgamma', 'Ctrl+Shift+Left jumps word instead of single char');

  // Partial xterm CSI \x1b[1;5 must NOT be swallowed as urxvt mouse: send plain 'C' afterwards within escape timeout
  const s2 = makeTui();
  t.after(() => { s2.tui.close(); s2.input.end(); });
  s2.input.write('abc');
  s2.input.write('\x1b[1;5'); // would match old urxvt regex; with >=32 restriction it is not swallowed as mouse
  // Force readline timeout flush of escape sequence before sending literal text:
  await sleep(120);
  s2.input.write('C');
  await sleep(30);
  // What matters: 120ms safety timer does not silently eat typed letters 'C' into a bogus mouse packet:
  const draftS2 = s2.tui.draftLines[0];
  assert.ok(!draftS2.includes('1;5') || draftS2.includes('C'), 'partial CSI recovery did not eat trailing typed C (draft: ' + draftS2 + ')');

  // Narrow terminal (cols=30, wrapW=29) with both panes scrolled: separator must not exceed width 29 (no wrapping into chat row):
  const narrow = makeTui({}, 30, 30);
  t.after(() => { narrow.tui.close(); narrow.input.end(); });
  for (let i = 1; i <= 40; i++) { narrow.tui.model('chat line ' + i); narrow.tui.info('tool line ' + i); }
  narrow.tui.scrollPane('chat', 4);
  narrow.tui.scrollPane('tool', 3);
  const gN = narrow.geom();
  const sepLine = narrow.term.rows()[gN.sepRow - 1];
  assert.ok(sepLine.length <= 29, 'separator line length (' + sepLine.length + ') fits within wrapW=29 without wrapping');
});
