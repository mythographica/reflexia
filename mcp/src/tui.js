'use strict';
const readline = require('node:readline');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeAnsi } = require('./ansi');
const { readClipboard, loadImageFile, IMAGE_EXT_BY_MIME } = require('./clipboard');

const INSPECTOR_BANNER_RES = [
  /^Debugger listening on ws:\/\//,
  /^Debugger attached\.$/,
  /^Debugger ending on ws:\/\//,
  /^For help, see:?\s+https:\/\/nodejs\.org\/.*debugging/,
  /^Starting inspector on /,
];

function hmsNow(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

// Reads tail of a standard `YYYY-MM-DD HH:MM:SS seat> text` room log and groups adjacent lines of one message
// (same seat + same second timestamp, produced by multi-line posts) back into single entries with original ts:
function readRecentRoomMessages(logPath, maxMessages = 20) {
  try {
    if (!logPath || !fs.existsSync(logPath)) return [];
    const stat = fs.statSync(logPath);
    if (!stat.size) return [];
    const start = Math.max(0, stat.size - 65536);
    const fd = fs.openSync(logPath, 'r');
    const buf = Buffer.alloc(stat.size - start);
    try { fs.readSync(fd, buf, 0, buf.length, start); } finally { fs.closeSync(fd); }
    const lines = buf.toString('utf8').split('\n');
    if (start > 0 && lines.length) lines.shift();
    const re = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) ([^ >]+)> (.*)$/;
    const msgs = [];
    for (const raw of lines) {
      if (!raw) continue;
      const m = raw.match(re);
      if (!m) continue;
      const last = msgs[msgs.length - 1];
      if (last && last.seat === m[3] && last.hms === m[2] && last.date === m[1]) last.text += '\n' + m[4];
      else msgs.push({ date: m[1], hms: m[2], seat: m[3], text: m[4] });
    }
    return msgs.slice(-Math.max(1, maxMessages)).map(m => ({ seat: m.seat, text: m.seat + '> ' + m.text, ts: m.hms }));
  } catch (_) {
    return [];
  }
}

/**
 * Pure Node stdio TUI — two paths:
 * - Non-TTY (piped input / scripts / tests): plain line-by-line readline, one message per line.
 * - Interactive TTY (raw-mode custom keypress editor + split viewport):
 *   - Layout: top ~1/3 = tooling / system / reflections pane; bottom ~2/3 = chat pane; input editor pinned at bottom.
 *     Viewports repaint with absolute row addressing (CSI row;1H + EL 2K) and never scroll over each other or the editor.
 *   - Independent per-pane scrolling: mouse wheel scrolls ONLY the pane under the cursor (sets focus to that pane),
 *     PageUp/PageDown scroll the focused pane, Ctrl/Alt+PageUp/PageDown scroll the OTHER pane without switching focus,
 *     Shift+Up/Down scroll focused pane one line. Scrolled-up views stay anchored while new lines arrive; offset returns
 *     to 0 at live bottom. Mouse modes (\x1b[?1000h + \x1b[?1006h) disabled on close (TUI_MOUSE=0 opts out).
 *   - Timestamps: dim HH:MM:SS shown before each chat/tool line (`/timestamps` or `/ts` toggles on/off).
 *   - Cut/yank buffer (nano-like, INTERNAL — independent of system Ctrl+C/Ctrl+V clipboard):
 *     Ctrl+W cuts word before cursor, Ctrl+K or Ctrl+U cuts current line, Ctrl+Y yanks/pastes internal cut buffer.
 *   - Word-wise cursor motion: Ctrl+Left / Ctrl+Right (and Alt+Left / Alt+Right, Alt+B / Alt+F) jump by words.
 *   - Multi-line draft editing: Ctrl+J, Alt+Enter or Shift+Enter insert newline WITHOUT submitting; Enter submits once.
 *   - Bracketed paste (\x1b[200~ ... \x1b[201~): pasted newlines NEVER submit separate turns — inserted into draft as lines.
 *   - Ctrl+V: reads OS clipboard via xclip / wl-paste — image clipboard becomes multimodal attachment `[Image #N]`
 *     placeholder inline (sent as image_url block on submit); text clipboard inserts as text. `/image <path>` also attaches.
 */
function createTui(options = {}) {
  const input = options.input || process.stdin;
  const output = options.output || process.stdout;
  const isTty = Boolean(input.isTTY && output.isTTY) && options.ansi !== false;
  const ansi = makeAnsi(isTty);
  const onLine = options.onLine || (() => {});
  const clipboardReader = options.clipboardReader || (() => readClipboard());
  const imagesDir = options.imagesDir || path.join(os.tmpdir(), 'reflexia-mcp-images');

  let closed = false;
  let timestamps = options.timestamps !== undefined
    ? Boolean(options.timestamps)
    : process.env.TUI_TIMESTAMPS !== '0';
  let rl = null;
  const attachmentsState = { images: [], seq: 0 };

  if (!isTty) {
    rl = readline.createInterface({
      input,
      output: undefined,
      terminal: false,
      historySize: 200,
      prompt: options.prompt || 'you> ',
    });
    rl.on('line', (line) => {
      if (closed) return;
      Promise.resolve(onLine(String(line), attachmentsState.images.slice())).catch(e => {
        output.write('(handler error: ' + String(e && e.message || e) + ')\n');
      });
      attachmentsState.images = [];
    });
    rl.on('SIGINT', () => {
      if (options.onQuit) Promise.resolve(options.onQuit()).catch(() => {});
    });
    rl.on('close', () => {
      if (closed) return;
      closed = true;
      if (options.onClose) options.onClose();
    });

    const writePlain = (text) => { if (!closed) output.write(String(text) + '\n'); };
    return {
      get isTty() { return false; },
      get closed() { return closed; },
      get timestamps() { return timestamps; },
      get cutBuffer() { return ''; },
      toggleTimestamps(force) {
        timestamps = typeof force === 'boolean' ? force : !timestamps;
        return timestamps;
      },
      writeLine: writePlain,
      writeRawLine: writePlain,
      info: writePlain, user: writePlain, model: writePlain, tool: writePlain,
      peer: writePlain, error: writePlain,
      setPrompt(p) { if (rl) rl.setPrompt(p); },
      seedChat() { return { ok: true, seeded: 0 }; },
      beginStream(prefixLabel) { if (prefixLabel && !closed) output.write(prefixLabel); },
      streamToken(text) { if (!closed) output.write(text); },
      endStream() { if (!closed) output.write('\n'); },
      attachImageFile(filePath) {
        const res = loadImageFile(filePath);
        if (!res.ok) return res;
        attachmentsState.seq += 1;
        const label = '[Image #' + attachmentsState.seq + ']';
        attachmentsState.images.push(Object.assign({}, res.image, { label }));
        return { ok: true, label, path: res.image.path, bytes: res.image.bytes };
      },
      get pendingImages() { return attachmentsState.images.slice(); },
      get draftLines() { return null; },
      get chatLines() { return null; },
      get toolLines() { return null; },
      get scrollOffsets() { return { tool: 0, chat: 0, focus: 'chat' }; },
      get paneFocus() { return 'chat'; },
      scrollPane() { return { ok: false, reason: 'non-tty' }; },
      scrollToBottom() { return { ok: true, tool: 0, chat: 0 }; },
      setPaneFocus() { return 'chat'; },
      get hiddenBannerCount() { return 0; },
      close() {
        if (closed) return;
        closed = true;
        try { rl.close(); } catch (_) {}
      },
    };
  }

  // ---------------- Interactive raw-mode TTY editor + split panes ----------------
  // Bind the real output write once so process.stdout/stderr hooks never recurse into our own rendering:
  const rawOutWrite = output.write.bind(output);

  let promptLabel = options.prompt || 'you> ';
  const contLabel = '... ';
  const wasRawMode = Boolean(input.isRawMode);
  let lines = [''];
  let curRow = 0;
  let curCol = 0; // code-point column index in lines[curRow]
  let cutBuffer = ''; // INTERNAL cut/yank buffer — separate from OS clipboard
  let history = [];
  let historyIdx = -1;
  let savedDraft = null;
  let pendingImages = [];
  let imageSeq = 0;
  let inPaste = false;
  let pasteChunks = [];
  let ctrlVBusy = false;
  let lastCtrlCTime = 0;
  let redrawHandle = null;
  let resizeListener = null;

  const toolEntries = []; // { text, color, ts } — max 400
  const chatEntries = []; // { text, color, ts } — max 400
  let streamEntry = null; // active inline stream { text, color, ts } or null
  let inspectorHidden = 0;
  // Per-pane scroll state: offset in physical wrapped lines UP from the live bottom (0 = follow newest).
  // Keeping offset from bottom AND pinning on append keeps scrolled-up view fixed when new lines arrive.
  let scrollTool = 0;
  let scrollChat = 0;
  let paneFocus = 'chat'; // 'chat' | 'tool' — keyboard PageUp/PageDown scrolls this pane independently
  const mouseEnabled = options.mouse !== false && process.env.TUI_MOUSE !== '0';
  const wheelStep = Number(options.wheelStep) > 0 ? Math.floor(Number(options.wheelStep)) : 3;
  // Mouse escape sequences are split by readline's keypress parser into non-escape fragments (e.g. "64;10;5M").
  // If not swallowed whole they would leak digits/';'/'M' into the draft editor! This state eats every fragment
  // of an incomplete mouse sequence until its terminator arrives (with safety timeout for partial junk).
  let mouseSwallow = null; // null | { kind: 'sgr'|'urxvt'|'x10', acc: string }
  let mouseSwallowTimer = null;

  function charsOf(s) { return Array.from(s || ''); }
  function charsLen(s) { return charsOf(s).length; }
  function charW(ch) {
    const cp = ch.codePointAt(0);
    return cp >= 0x2e80 || (cp >= 0x1f000) ? 2 : 1;
  }
  function strWidth(s) {
    let w = 0;
    for (const ch of String(s || '')) w += charW(ch);
    return w;
  }
  function termWidth() { return Math.max(20, Number(output.columns) || 80); }
  function wrapWidth() { return Math.max(10, termWidth() - 1); } // never touch last col -> zero pending-wrap ambiguity
  function linePrefix(i) { return i === 0 ? promptLabel : contLabel; }

  function colorFnByName(name) {
    return ansi[name] || ((s) => s);
  }

  function clipToWidth(text, width) {
    let out = '', w = 0;
    for (const ch of String(text || '')) {
      const cw = charW(ch);
      if (w + cw > width) break;
      out += ch;
      w += cw;
    }
    return out;
  }

  // Build physical editor chunks (plain text + how many leading code points belong to prompt label):
  function buildEditorChunks(wrapW) {
    const chunks = [];
    let targetIdx = 0, targetCol = 0;
    for (let i = 0; i < lines.length; i++) {
      const pfxChars = charsOf(linePrefix(i));
      const bodyChars = charsOf(lines[i]);
      const all = pfxChars.concat(bodyChars).map((ch, idx) => ({ ch, pfx: idx < pfxChars.length }));
      const curAbsIdx = pfxChars.length + curCol;
      const lineStartChunk = chunks.length;
      let cur = [];
      let curW = 0;
      const flushChunk = () => {
        chunks.push({
          text: cur.map(x => x.ch).join(''),
          pfxCount: cur.filter(x => x.pfx).length,
          isFirst: i === 0 && cur.length > 0 && cur[0].pfx,
          _count: cur.length,
        });
      };
      for (const item of all) {
        const w = charW(item.ch);
        if (cur.length > 0 && curW + w > wrapW) { flushChunk(); cur = []; curW = 0; }
        cur.push(item);
        curW += w;
      }
      flushChunk();

      const lineChunkCount = chunks.length - lineStartChunk;
      let off = 0;
      for (let k = 0; k < lineChunkCount; k++) {
        const ci = lineStartChunk + k;
        const len = chunks[ci]._count;
        if ((curAbsIdx >= off && curAbsIdx < off + len) || (k === lineChunkCount - 1 && curAbsIdx === off + len)) {
          targetIdx = ci;
          targetCol = strWidth(charsOf(chunks[ci].text).slice(0, curAbsIdx - off).join(''));
        }
        off += len;
        delete chunks[ci]._count;
      }
    }
    return { chunks, targetIdx, targetCol };
  }

  function computeGeom() {
    const W = termWidth();
    const wrapW = wrapWidth();
    const H = Math.max(14, Number(output.rows) || 40);
    const ed = buildEditorChunks(wrapW);
    const maxEditorRows = Math.max(2, Math.min(10, Math.floor(H / 4)));
    const editorRows = Math.min(ed.chunks.length, maxEditorRows);
    let winStart = ed.chunks.length - editorRows;
    if (ed.targetIdx < winStart) winStart = ed.targetIdx;
    if (ed.targetIdx >= winStart + editorRows) winStart = ed.targetIdx - editorRows + 1;
    winStart = Math.max(0, Math.min(winStart, Math.max(0, ed.chunks.length - editorRows)));

    const editorTopRow = H - editorRows + 1; // editor occupies editorTopRow..H
    // Pure content rows + ONE thin separator row between tooling (top ~1/3) and chat (bottom ~2/3); no ratio labels:
    const totalLogRows = editorTopRow - 1; // all rows above editor
    const bodyRows = Math.max(2, totalLogRows - 1); // minus 1 separator row
    const toolRows = Math.max(1, Math.floor(bodyRows / 3));
    const chatRows = Math.max(1, bodyRows - toolRows);
    const toolTop = 1;
    const toolBottom = toolTop + toolRows - 1;
    const sepRow = toolBottom + 1;
    const chatTop = sepRow + 1;
    const chatBottom = chatTop + chatRows - 1; // === editorTopRow - 1
    return { W, wrapW, H, editorTopRow, toolTop, toolBottom, sepRow, chatTop, chatBottom, toolRows, chatRows, winStart, editorRows };
  }

  function paintRawRow(row, content) {
    rawOutWrite('\x1b[' + row + ';1H\x1b[2K' + content);
  }

  function wrapPlainText(text, width) {
    const out = [];
    for (const seg of String(text || '').split('\n')) {
      let cur = '', w = 0;
      for (const ch of seg) {
        const cw = charW(ch);
        if (cur && w + cw > width) { out.push(cur); cur = ''; w = 0; }
        cur += ch;
        w += cw;
      }
      out.push(cur);
    }
    return out;
  }

  function entryPhysicalLines(entry, wrapW) {
    const tsPrefix = timestamps ? entry.ts + ' ' : '';
    const indent = tsPrefix ? ' '.repeat(tsPrefix.length) : '';
    const parts = String(entry.text).split('\n');
    const merged = parts.length ? tsPrefix + parts[0] : tsPrefix;
    const full = merged + (parts.length > 1 ? '\n' + parts.slice(1).map(p => indent + p).join('\n') : '');
    return wrapPlainText(full, wrapW).map(line => ({ text: line, color: entry.color }));
  }

  function flatPaneLines(which) {
    const wrapW = wrapWidth();
    const entries = which === 'chat' ? (streamEntry ? chatEntries.concat([streamEntry]) : chatEntries) : toolEntries;
    const flat = [];
    for (const e of entries) {
      const ls = entryPhysicalLines(e, wrapW);
      for (const l of ls) flat.push(l);
    }
    return { flat, wrapW };
  }

  function clampOffsets(g) {
    const tFlat = flatPaneLines('tool').flat.length;
    const cFlat = flatPaneLines('chat').flat.length;
    const maxT = Math.max(0, tFlat - (g.toolBottom - g.toolTop + 1));
    const maxC = Math.max(0, cFlat - (g.chatBottom - g.chatTop + 1));
    if (scrollTool > maxT) scrollTool = maxT;
    if (scrollTool < 0) scrollTool = 0;
    if (scrollChat > maxC) scrollChat = maxC;
    if (scrollChat < 0) scrollChat = 0;
  }

  function paintEntriesPane(flat, offset, top, rowsCount) {
    const start = Math.max(0, flat.length - rowsCount - offset);
    const visible = flat.slice(start, start + rowsCount);
    for (let i = 0; i < rowsCount; i++) {
      const item = visible[i];
      if (item) paintRawRow(top + i, colorFnByName(item.color)(item.text));
      else paintRawRow(top + i, '');
    }
  }

  function paintSeparator(g) {
    const parts = [];
    if (scrollTool > 0) parts.push('tool ↑' + scrollTool);
    if (scrollChat > 0) parts.push('chat ↑' + scrollChat);
    if (!parts.length) { paintRawRow(g.sepRow, ansi.dim('─'.repeat(g.wrapW))); return; }
    const lead = Math.min(4, g.wrapW);
    const label = clipToWidth(' ' + parts.join(' · ') + ' (focus: ' + paneFocus + ') ', Math.max(0, g.wrapW - lead));
    const rest = Math.max(0, g.wrapW - lead - strWidth(label));
    paintRawRow(g.sepRow, ansi.dim('─'.repeat(lead)) + ansi.cyan(label) + ansi.dim('─'.repeat(rest)));
  }

  function paintChat(g) {
    const { flat } = flatPaneLines('chat');
    paintEntriesPane(flat, scrollChat, g.chatTop, g.chatBottom - g.chatTop + 1);
  }

  function paintTool(g) {
    const { flat } = flatPaneLines('tool');
    paintEntriesPane(flat, scrollTool, g.toolTop, g.toolBottom - g.toolTop + 1);
  }

  function scrollPaneBy(which, deltaLines) {
    // deltaLines > 0 scrolls UP into older lines; deltaLines < 0 scrolls DOWN toward newest.
    if (which === 'both') { scrollPaneBy('tool', deltaLines); scrollPaneBy('chat', deltaLines); return true; }
    const isTool = which === 'tool' || which === 'service';
    const key = isTool ? 'tool' : 'chat';
    const g = computeGeom();
    const rowsCount = key === 'tool' ? (g.toolBottom - g.toolTop + 1) : (g.chatBottom - g.chatTop + 1);
    const flat = flatPaneLines(key).flat;
    const maxOffset = Math.max(0, flat.length - rowsCount);
    const prev = key === 'tool' ? scrollTool : scrollChat;
    const next = Math.max(0, Math.min(maxOffset, prev + deltaLines));
    if (key === 'tool') scrollTool = next; else scrollChat = next;
    redrawNow();
    return true;
  }

  function scrollToBottomOf(which = 'both') {
    if (which === 'both') { scrollTool = 0; scrollChat = 0; }
    else if (which === 'tool' || which === 'service') scrollTool = 0;
    else scrollChat = 0;
    redrawNow();
    return { ok: true, tool: scrollTool, chat: scrollChat };
  }

  function setPaneFocusTo(which) {
    paneFocus = (which === 'tool' || which === 'service') ? 'tool' : 'chat';
    redrawNow();
    return paneFocus;
  }

  // Run a mutation that may append/remove physical lines; if user is scrolled up (offset > 0),
  // compensate offset by net physical-line delta so their viewed lines stay anchored on screen.
  // Identity-based viewport anchor: remember which entry object + sub-line sits at the top of the visible
  // viewport before mutate(), then recompute its flat-line index after mutate(). Immune to BOTH lines appended
  // at the bottom (streaming / new messages) AND entries shifted off the top of the 400-entry ring cap.
  function entrySublineAtTop(key, offset, g) {
    const isTool = key === 'tool';
    const entries = isTool ? toolEntries.slice() : (streamEntry ? chatEntries.concat([streamEntry]) : chatEntries);
    const wrapW = g.wrapW;
    const perEntry = entries.map(e => entryPhysicalLines(e, wrapW));
    let totalFlat = 0;
    for (const ls of perEntry) totalFlat += ls.length;
    const rowsCount = isTool ? (g.toolBottom - g.toolTop + 1) : (g.chatBottom - g.chatTop + 1);
    const startFlat = Math.max(0, totalFlat - rowsCount - offset);
    let acc = 0;
    for (let i = 0; i < entries.length; i++) {
      const n = perEntry[i].length;
      if (startFlat < acc + n) return { entry: entries[i], subIdx: startFlat - acc };
      acc += n;
    }
    return null;
  }

  function flatIndexOfAnchor(key, anchor, g) {
    if (!anchor) return null;
    const isTool = key === 'tool';
    const entries = isTool ? toolEntries : (streamEntry ? chatEntries.concat([streamEntry]) : chatEntries);
    const wrapW = g.wrapW;
    let idx = 0;
    for (let i = 0; i < entries.length; i++) {
      if (entries[i] === anchor.entry) return idx + anchor.subIdx;
      idx += entryPhysicalLines(entries[i], wrapW).length;
    }
    return null; // anchor entry fell off the top of the ring cap -> keep offset clamped to bottom distance
  }

  function withScrollPin(which, mutate) {
    const key = which === 'tool' ? 'tool' : 'chat';
    const prevOffset = key === 'tool' ? scrollTool : scrollChat;
    let g = null, anchor = null;
    if (prevOffset > 0) {
      g = computeGeom();
      anchor = entrySublineAtTop(key, prevOffset, g);
    }
    mutate();
    if (prevOffset > 0 && anchor) {
      const rowsCount = key === 'tool' ? (g.toolBottom - g.toolTop + 1) : (g.chatBottom - g.chatTop + 1);
      const totalAfter = flatPaneLines(key).flat.length;
      const newStartFlat = flatIndexOfAnchor(key, anchor, g);
      if (newStartFlat !== null) {
        const nextOff = Math.max(0, totalAfter - rowsCount - newStartFlat);
        if (key === 'tool') scrollTool = nextOff; else scrollChat = nextOff;
      }
    }
  }

  function drawEditorInGeom(g) {
    const ed = buildEditorChunks(g.wrapW);
    const slice = ed.chunks.slice(g.winStart, g.winStart + g.editorRows);
    for (let i = 0; i < g.editorRows; i++) {
      const ch = slice[i];
      if (!ch) { paintRawRow(g.editorTopRow + i, ''); continue; }
      const codePts = charsOf(ch.text);
      const pfx = ch.pfxCount > 0 ? codePts.slice(0, ch.pfxCount).join('') : '';
      const rest = ch.pfxCount > 0 ? codePts.slice(ch.pfxCount).join('') : ch.text;
      const styledPfx = ch.pfxCount > 0 ? (ch.isFirst ? ansi.cyan(pfx) : ansi.dim(pfx)) : '';
      paintRawRow(g.editorTopRow + i, styledPfx + rest);
    }
    const relTarget = ed.targetIdx - g.winStart;
    const row = g.editorTopRow + Math.max(0, Math.min(g.editorRows - 1, relTarget));
    const col = Math.max(0, Math.min(g.wrapW, ed.targetCol)) + 1;
    rawOutWrite('\x1b[' + row + ';' + col + 'H');
  }

  function redrawNow() {
    if (closed || inPaste) return;
    if (redrawHandle !== null) { clearTimeout(redrawHandle); redrawHandle = null; }
    const g = computeGeom();
    clampOffsets(g);
    paintTool(g);
    paintSeparator(g);
    paintChat(g);
    drawEditorInGeom(g);
  }

  // Coalesce rapid streamed tokens into ~50fps screen paints (synchronous redrawNow used for discrete lines/keys):
  function scheduleRedraw() {
    if (closed || redrawHandle !== null) return;
    redrawHandle = setTimeout(() => { redrawHandle = null; throttleRedraw(); }, 20);
    if (redrawHandle.unref) redrawHandle.unref();
  }
  function throttleRedraw() {
    if (closed || inPaste) return;
    redrawNow();
  }

  function pushToolEntry(text, color = 'gray', tsOverride) {
    if (closed) return;
    withScrollPin('tool', () => {
      toolEntries.push({ text: String(text), color, ts: tsOverride || hmsNow() });
      if (toolEntries.length > 400) toolEntries.shift();
    });
    redrawNow();
  }

  function pushChatEntry(text, color = 'green', tsOverride) {
    if (closed) return;
    withScrollPin('chat', () => {
      chatEntries.push({ text: String(text), color, ts: tsOverride || hmsNow() });
      if (chatEntries.length > 400) chatEntries.shift();
    });
    redrawNow();
  }

  function insertTextAtCursor(text) {
    const parts = String(text || '').split('\n');
    if (!parts.length || (parts.length === 1 && parts[0] === '')) return;
    const curChars = charsOf(lines[curRow]);
    const before = curChars.slice(0, curCol).join('');
    const after = curChars.slice(curCol).join('');
    if (parts.length === 1) {
      const seg = before + parts[0];
      lines[curRow] = seg + after;
      curCol = charsLen(seg);
    } else {
      const firstLine = before + parts[0];
      const middle = parts.slice(1, -1);
      const lastPart = parts[parts.length - 1];
      const lastLine = lastPart + after;
      const replacement = [firstLine, ...middle, lastLine];
      lines.splice(curRow, 1, ...replacement);
      curRow = curRow + replacement.length - 1;
      curCol = charsLen(lastPart);
    }
    savedDraft = null;
  }

  function insertNewline() {
    insertTextAtCursor('\n');
    redrawNow();
  }

  // INTERNAL cut buffer operations (independent of system clipboard):
  function cutWordBeforeCursor() {
    const arr = charsOf(lines[curRow]);
    if (curCol <= 0) return;
    let start = curCol;
    while (start > 0 && /\s/.test(arr[start - 1])) start -= 1;
    while (start > 0 && !/\s/.test(arr[start - 1])) start -= 1;
    const removed = arr.slice(start, curCol).join('');
    if (removed) cutBuffer = removed;
    lines[curRow] = arr.slice(0, start).concat(arr.slice(curCol)).join('');
    curCol = start;
    savedDraft = null;
    redrawNow();
  }

  function cutCurrentLine() {
    cutBuffer = lines[curRow] || '';
    if (lines.length > 1) {
      lines.splice(curRow, 1);
      curRow = Math.min(curRow, lines.length - 1);
    } else {
      lines = [''];
      curRow = 0;
    }
    curCol = 0;
    savedDraft = null;
    redrawNow();
  }

  function yankCutBuffer() {
    if (!cutBuffer) return;
    insertTextAtCursor(cutBuffer);
    redrawNow();
  }

  function historyUp() {
    if (!history.length) return;
    if (historyIdx === history.length) savedDraft = lines.join('\n');
    historyIdx = Math.max(0, historyIdx - 1);
    lines = String(history[historyIdx]).split('\n');
    curRow = lines.length - 1;
    curCol = charsLen(lines[curRow]);
    redrawNow();
  }

  function historyDown() {
    if (historyIdx < 0 || !history.length) return;
    if (historyIdx >= history.length - 1) {
      historyIdx = history.length;
      const restore = savedDraft !== null ? savedDraft : '';
      savedDraft = null;
      lines = restore.split('\n');
      curRow = lines.length - 1;
      curCol = charsLen(lines[curRow]);
      redrawNow();
      return;
    }
    historyIdx += 1;
    lines = String(history[historyIdx]).split('\n');
    curRow = lines.length - 1;
    curCol = charsLen(lines[curRow]);
    redrawNow();
  }

  function isSpaceCh(ch) { return /\s/.test(ch); }

  // Nano / readline word motion: skip whitespace then word characters (lands on start of target word).
  // Crosses line boundaries in multi-line drafts naturally.
  function moveWordLeft() {
    if (curCol === 0) {
      if (curRow === 0) { redrawNow(); return; }
      curRow -= 1;
      curCol = charsLen(lines[curRow]);
    }
    let chars = charsOf(lines[curRow]);
    while (curCol > 0 && isSpaceCh(chars[curCol - 1])) curCol -= 1;
    while (curCol > 0 && !isSpaceCh(chars[curCol - 1])) curCol -= 1;
    redrawNow();
  }

  function moveWordRight() {
    let chars = charsOf(lines[curRow]);
    let len = chars.length;
    if (curCol < len) {
      while (curCol < len && !isSpaceCh(chars[curCol])) curCol += 1;
      while (curCol < len && isSpaceCh(chars[curCol])) curCol += 1;
      if (curCol < len) { redrawNow(); return; }
    }
    // Reached end of current line -> next line's first non-whitespace character (if any)
    while (curRow < lines.length - 1) {
      curRow += 1;
      curCol = 0;
      chars = charsOf(lines[curRow]);
      len = chars.length;
      while (curCol < len && isSpaceCh(chars[curCol])) curCol += 1;
      if (curCol < len) break; // landed on first word of a non-empty line
    }
    redrawNow();
  }

  function writeToolLineTty(text, colorName = 'gray') {
    pushToolEntry(text, colorName);
  }

  function submitDraft() {
    scrollChat = 0; // submitting a message returns chat view to live bottom
    const text = lines.join('\n');
    const attached = pendingImages.filter(im => text.includes(im.label));
    const shownLines = lines.slice();
    lines = [''];
    curRow = 0;
    curCol = 0;
    pendingImages = [];
    savedDraft = null;

    // Submitted message goes into chat pane history (with timestamp + prompt label as 'who'):
    if (text.trim() || attached.length) {
      const echo = shownLines.map((l, i) => (i === 0 ? promptLabel : contLabel) + l).join('\n');
      chatEntries.push({ text: echo, color: 'cyan', ts: hmsNow() });
      if (chatEntries.length > 400) chatEntries.shift();
      if (text.trim() && history[history.length - 1] !== text) {
        history.push(text);
        if (history.length > 200) history.shift();
      }
      historyIdx = history.length;
    }
    redrawNow();

    if (text.trim() || attached.length) {
      Promise.resolve(onLine(text, attached)).catch(e => {
        writeToolLineTty('(handler error: ' + String(e && e.message || e) + ')', 'red');
      });
    }
  }

  function finishPaste() {
    inPaste = false;
    const raw = pasteChunks.join('');
    pasteChunks = [];
    // Sanitize terminal control sequences (ESC etc.) from pasted content — never inject terminal escapes into our own TUI:
    const clean = raw
      .replace(/\r\n?/g, '\n')
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, '')
      .slice(0, 200000);
    if (clean) insertTextAtCursor(clean);
    redrawNow();
  }

  function accumulatePasteKey(str, key) {
    if (key.name === 'return' || key.name === 'enter') { pasteChunks.push('\n'); return; }
    if (key.name === 'tab') { pasteChunks.push('\t'); return; }
    if (typeof str === 'string' && str && !key.ctrl && !key.meta && !str.startsWith('\x1b')) {
      pasteChunks.push(str);
    }
  }

  async function handleCtrlV() {
    if (ctrlVBusy || closed) return;
    ctrlVBusy = true;
    let clip;
    try {
      clip = await clipboardReader();
    } catch (e) {
      clip = { ok: false, error: String(e && e.message || e).slice(0, 120) };
    }
    ctrlVBusy = false;
    if (closed) return;

    if (clip && clip.ok && clip.kind === 'image' && clip.image) {
      try {
        fs.mkdirSync(imagesDir, { recursive: true });
        const ext = IMAGE_EXT_BY_MIME[clip.image.mimeType] || 'png';
        const filePath = path.join(imagesDir, 'paste-' + Date.now() + '-' + (imageSeq + 1) + '.' + ext);
        const buf = Buffer.from(clip.image.dataUrl.split(',')[1] || '', 'base64');
        fs.writeFileSync(filePath, buf, { mode: 0o600 });
        imageSeq += 1;
        const label = '[Image #' + imageSeq + ']';
        pendingImages.push(Object.assign({}, clip.image, { label, path: filePath }));
        insertTextAtCursor(label + ' ');
        redrawNow();
        return;
      } catch (e) {
        writeToolLineTty('(image save failed: ' + e.message + ')', 'yellow');
        return;
      }
    }
    if (clip && clip.ok && clip.kind === 'text' && typeof clip.text === 'string') {
      insertTextAtCursor(clip.text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, '').replace(/\x1b/g, ''));
      redrawNow();
      return;
    }
    writeToolLineTty('(clipboard: ' + String((clip && clip.error) || 'empty') + ')', 'yellow');
  }

  function clearMouseSwallowTimer() {
    if (mouseSwallowTimer) { clearTimeout(mouseSwallowTimer); mouseSwallowTimer = null; }
  }
  function resetMouseSwallow() {
    mouseSwallow = null;
    clearMouseSwallowTimer();
  }
  function armMouseSwallowTimer() {
    clearMouseSwallowTimer();
    mouseSwallowTimer = setTimeout(() => { resetMouseSwallow(); }, 120);
    if (mouseSwallowTimer.unref) mouseSwallowTimer.unref();
  }

  function applyWheelEvent(btnRaw, screenRow) {
    const btn = Number(btnRaw);
    if (!Number.isFinite(btn)) return true;
    if ((btn & 64) === 64) {
      const dir = (btn & 1) ? -1 : 1; // 64=up (older), 65=down (newer); modifier bits (4/8/16) don't touch bit 0
      // Which pane does the wheel target? Screen row under the cursor when inside a pane; otherwise focused pane.
      let target = paneFocus;
      if (typeof screenRow === 'number' && screenRow >= 1) {
        const g = computeGeom();
        if (screenRow >= g.toolTop && screenRow <= g.toolBottom) { target = 'tool'; paneFocus = 'tool'; }
        else if (screenRow >= g.chatTop && screenRow <= g.chatBottom) { target = 'chat'; paneFocus = 'chat'; }
      }
      scrollPaneBy(target, dir * wheelStep);
      return true;
    }
    // Plain left-click (press 'M', not release 'm'): focus the pane clicked so PageUp/PageDown follow.
    return true;
  }

  function handleMousePress(btnRaw, screenRow) {
    const btn = Number(btnRaw);
    if (!Number.isFinite(btn)) return;
    if ((btn & 64) !== 0 || (btn & 3) !== 0) return; // ignore wheel (handled separately), right/middle click, motion
    if (typeof screenRow !== 'number' || screenRow < 1) return;
    const g = computeGeom();
    if (screenRow >= g.toolTop && screenRow <= g.toolBottom) paneFocus = 'tool';
    else if (screenRow >= g.chatTop && screenRow <= g.chatBottom) paneFocus = 'chat';
    redrawNow();
  }

  function feedMouseSwallow(state, seq) {
    if (state.kind === 'x10') {
      state.acc += seq;
      if (state.acc.length >= 6) {
        // X10 is 6 bytes total: ESC [ M Cb Cx Cy (bytes >= 0x20 by protocol)
        const btn = state.acc.charCodeAt(3) - 32;
        const cx = state.acc.charCodeAt(4) - 32;
        const cy = state.acc.charCodeAt(5) - 32;
        resetMouseSwallow();
        if ((btn & 64) === 64) applyWheelEvent(btn, cy);
        else handleMousePress(btn, cy);
      }
      return true;
    }
    state.acc += seq;
    if (state.kind === 'sgr') {
      const body = state.acc.slice(3);
      const m = body.match(/^([0-9;]*)([Mm])$/);
      if (m || /[Mm]/.test(body)) {
        resetMouseSwallow();
        if (m) {
          const parts = m[1].split(';').map(Number);
          if ((parts[0] & 64) === 64) applyWheelEvent(parts[0], parts[2]);
          else if (m[2] === 'M') handleMousePress(parts[0], parts[2]);
        }
        return true;
      }
      // Overlong garbage guard — never swallow forever:
      if (state.acc.length > 40 || !/^\x1b\[<[0-9;]*$/.test(state.acc)) { resetMouseSwallow(); }
      return true;
    }
    // urxvt: ESC [ btn ; x ; y M
    if (state.acc.endsWith('M')) {
      const m = state.acc.match(/^\x1b\[([0-9]+);([0-9]+);([0-9]+)M$/);
      resetMouseSwallow();
      if (m) {
        const rawBtn = Number(m[1]);
        const btn = rawBtn >= 32 ? rawBtn - 32 : rawBtn;
        if ((btn & 64) === 64) applyWheelEvent(btn, Number(m[3]));
        else handleMousePress(btn, Number(m[3]));
      }
      return true;
    }
    if (state.acc.length > 30 || !/^\x1b\[[0-9;]*$/.test(state.acc)) resetMouseSwallow();
    return true;
  }

  function handleMouseKeypress(str, key, seq) {
    if (!mouseEnabled) return false;
    if (mouseSwallow) {
      armMouseSwallowTimer();
      return feedMouseSwallow(mouseSwallow, seq);
    }
    // SGR mouse: ESC [ < b ; x ; y (M|m)
    if (seq.startsWith('\x1b[<')) {
      const body = seq.slice(3);
      const m = body.match(/^([0-9]+);([0-9]+);([0-9]+)([Mm])$/);
      if (m) {
        const btn = Number(m[1]);
        if ((btn & 64) === 64) applyWheelEvent(btn, Number(m[3]));
        else if (m[4] === 'M') handleMousePress(btn, Number(m[3]));
        return true;
      }
      // Incomplete SGR sequence (readline broke at '<' — rest arrives in following keypresses):
      if (/^[0-9;]*$/.test(body) && !/[Mm]/.test(body)) {
        mouseSwallow = { kind: 'sgr', acc: seq };
        armMouseSwallowTimer();
        return true;
      }
      return false;
    }
    // Classic X10 mouse: ESC [ M Cb Cx Cy — readline emits "\x1b[M" alone then each byte separately!
    if (seq.startsWith('\x1b[M')) {
      const tail = seq.slice(3);
      if (tail.length === 0 || (/^[\x20-\x7e]{1,3}$/.test(tail) && tail.length < 3)) {
        mouseSwallow = { kind: 'x10', acc: seq };
        armMouseSwallowTimer();
        return true;
      }
      if (tail.length >= 3 && /^[\x20-\x7e]{3}/.test(tail)) {
        const btn = tail.charCodeAt(0) - 32;
        const cy = tail.charCodeAt(2) - 32;
        if ((btn & 64) === 64) applyWheelEvent(btn, cy);
        else handleMousePress(btn, cy);
        return true;
      }
    }
    // urxvt partial prefix (readline breaks at second ';' producing "\x1b[96;30"):
    if (/^\x1b\[(3[2-9]|[4-9][0-9]|1[0-2][0-9]);[0-9]+$/.test(seq) && seq.length <= 24) {
      mouseSwallow = { kind: 'urxvt', acc: seq };
      armMouseSwallowTimer();
      return true;
    }
    // urxvt mouse: ESC [ Cb ; Cx ; Cy M (first param is 32+btn, wheel up >= 96)
    if (/^\x1b\[[0-9]+;[0-9]+;[0-9]+M$/.test(seq)) {
      const m = seq.match(/^\x1b\[([0-9]+);([0-9]+);([0-9]+)M$/);
      const rawBtn = Number(m[1]);
      const btn = rawBtn >= 32 ? rawBtn - 32 : rawBtn;
      if ((btn & 64) === 64) applyWheelEvent(btn, Number(m[3]));
      else handleMousePress(btn, Number(m[3]));
      return true;
    }
    return false;
  }

  function onKeypress(str, key) {
    if (closed) return;
    key = key || {};
    const seq = key.sequence || str || '';
    if (handleMouseKeypress(str, key, seq)) return;

    if (key.name === 'paste-start') {
      inPaste = true;
      pasteChunks = [];
      return;
    }
    if (inPaste) {
      if (key.name === 'paste-end') finishPaste();
      else accumulatePasteKey(str, key);
      return;
    }
    if (key.name === 'paste-end') return;

    if (key.ctrl && key.name === 'c') {
      const now = Date.now();
      const busyNow = options.isBusy ? Boolean(options.isBusy()) : false;
      if (busyNow) {
        // Busy model turn: first Ctrl+C interrupts turn, second within 3s exits process cleanly.
        if (now - lastCtrlCTime < 3000) {
          requestQuitFromCtrlC();
          return;
        }
        lastCtrlCTime = now;
        if (options.onInterrupt) options.onInterrupt();
        writeToolLineTty('(Ctrl+C: interrupting current turn — press Ctrl+C again within 3s to exit)', 'yellow');
        return;
      }
      // Idle at prompt (standard REPL/shell expectation — no need to type /quit): single Ctrl+C exits cleanly.
      requestQuitFromCtrlC();
      return;
    }
    if (key.ctrl && key.name === 'v') { handleCtrlV(); return; }
    if (key.ctrl && key.name === 'w') { cutWordBeforeCursor(); return; }
    if (key.ctrl && (key.name === 'u' || key.name === 'k')) { cutCurrentLine(); return; }
    if (key.ctrl && key.name === 'y') { yankCutBuffer(); return; }
    if (key.ctrl && key.name === 'a') { curCol = 0; redrawNow(); return; }
    if (key.ctrl && key.name === 'e') { curCol = charsLen(lines[curRow]); redrawNow(); return; }

    // Shift+Enter / Ctrl+Enter in Kitty CSI-u or xterm modifyOtherKeys encodings:
    if (seq === '\x1b[13;2u' || seq === '\x1b[13;2~' || seq === '\x1b[27;5;13~' || seq === '\x1b[27;2;13~') {
      insertNewline();
      return;
    }
    if (key.name === 'return' || key.name === 'enter') {
      // Raw terminals send '\r' for Enter and '\n' for Ctrl+J: Ctrl+J inserts newline, Enter submits.
      if (key.meta || key.shift || seq === '\n') insertNewline();
      else submitDraft();
      return;
    }

    if (key.name === 'pageup' || key.name === 'pagedown') {
      const dir = key.name === 'pageup' ? 1 : -1; // pageup = older (+offset), pagedown = newer (-offset)
      const target = (key.meta || key.ctrl) ? (paneFocus === 'chat' ? 'tool' : 'chat') : paneFocus;
      const rows = target === 'tool'
        ? Math.max(1, computeGeom().toolBottom - computeGeom().toolTop)
        : Math.max(1, computeGeom().chatBottom - computeGeom().chatTop);
      scrollPaneBy(target, dir * rows);
      return;
    }
    if (key.name === 'up' && key.shift && !key.ctrl && !key.meta) { scrollPaneBy(paneFocus, 1); return; }
    if (key.name === 'down' && key.shift && !key.ctrl && !key.meta) { scrollPaneBy(paneFocus, -1); return; }

    if (key.name === 'up') {
      if (curRow > 0) { curRow -= 1; curCol = Math.min(curCol, charsLen(lines[curRow])); redrawNow(); }
      else historyUp();
      return;
    }
    if (key.name === 'down') {
      if (curRow < lines.length - 1) { curRow += 1; curCol = Math.min(curCol, charsLen(lines[curRow])); redrawNow(); }
      else historyDown();
      return;
    }
    if ((key.ctrl || key.meta) && (key.name === 'left' || key.name === 'right')) {
      if (key.name === 'left') moveWordLeft(); else moveWordRight();
      return;
    }
    // Alt+B / Alt+F word motion (readline / nano-style fallback for terminals that bind Ctrl+Arrow to Home/End)
    if (key.meta && !key.ctrl && (key.name === 'b' || key.name === 'f') && !key.shift) {
      if (key.name === 'b') moveWordLeft(); else moveWordRight();
      return;
    }

    if (key.name === 'left') {
      if (curCol > 0) curCol -= 1;
      else if (curRow > 0) { curRow -= 1; curCol = charsLen(lines[curRow]); }
      redrawNow();
      return;
    }
    if (key.name === 'right') {
      if (curCol < charsLen(lines[curRow])) curCol += 1;
      else if (curRow < lines.length - 1) { curRow += 1; curCol = 0; }
      redrawNow();
      return;
    }
    if (key.name === 'home') { curCol = 0; redrawNow(); return; }
    if (key.name === 'end') { curCol = charsLen(lines[curRow]); redrawNow(); return; }

    if (key.name === 'backspace') {
      const arr = charsOf(lines[curRow]);
      if (curCol > 0) {
        arr.splice(curCol - 1, 1);
        curCol -= 1;
        lines[curRow] = arr.join('');
      } else if (curRow > 0) {
        const prevLen = charsLen(lines[curRow - 1]);
        lines[curRow - 1] = lines[curRow - 1] + lines[curRow];
        lines.splice(curRow, 1);
        curRow -= 1;
        curCol = prevLen;
      }
      redrawNow();
      return;
    }
    if (key.name === 'delete') {
      const arr = charsOf(lines[curRow]);
      if (curCol < arr.length) {
        arr.splice(curCol, 1);
        lines[curRow] = arr.join('');
      } else if (curRow < lines.length - 1) {
        lines[curRow] = lines[curRow] + lines[curRow + 1];
        lines.splice(curRow + 1, 1);
      }
      redrawNow();
      return;
    }

    // Printable text (Unicode-safe — uses `str` which holds the actual character incl. Cyrillic):
    if (typeof str === 'string' && str.length > 0 && !key.ctrl && !key.meta && !str.startsWith('\x1b')) {
      const clean = str.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, '');
      if (clean) {
        insertTextAtCursor(clean);
        redrawNow();
      }
    }
  }

  function onInputEnd() {
    if (closed) return;
    closeInternal();
    if (options.onClose) options.onClose();
  }

  // Capture stray process stdout/stderr (agent timer console.log, Node inspector banners) into tooling pane
  // instead of letting them scribble over the split layout. Enabled by default only on real process stdio;
  // tests can force-enable via options.captureProcessOutput: true with fake output streams.
  const captureProc = options.captureProcessOutput !== undefined
    ? Boolean(options.captureProcessOutput)
    : (input === process.stdin && output === process.stdout);
  const origStdoutWrite = process.stdout.write;
  const origStderrWrite = process.stderr.write;
  let errCarry = '';
  let errFlushTimer = null;

  function flushErrCarry() {
    if (errFlushTimer) { clearTimeout(errFlushTimer); errFlushTimer = null; }
    if (!errCarry) return;
    const rest = errCarry;
    errCarry = '';
    for (const ln of rest.split('\n')) handleStderrLine(ln);
  }

  function handleStderrLine(line) {
    const clean = String(line || '').replace(/\r$/, '');
    if (!clean.trim()) return false;
    if (INSPECTOR_BANNER_RES.some(re => re.test(clean))) {
      // Suppress noisy 'Debugger attached.' banners — count them in tooling header instead:
      inspectorHidden += 1;
      return false;
    }
    withScrollPin('tool', () => {
      toolEntries.push({ text: clean, color: 'yellow', ts: hmsNow() });
      if (toolEntries.length > 400) toolEntries.shift();
    });
    return true;
  }

  const hookedStdoutWrite = function hookedStdoutWrite(chunk, enc, cb) {
    if (closed) return origStdoutWrite.call(process.stdout, chunk, enc, cb);
    const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    const linesOut = text.split(/\r?\n/).filter(l => l.length);
    if (linesOut.length) {
      withScrollPin('tool', () => {
        for (const l of linesOut) {
          toolEntries.push({ text: l, color: 'gray', ts: hmsNow() });
        }
        if (toolEntries.length > 400) toolEntries.splice(0, toolEntries.length - 400);
      });
      scheduleRedraw();
    }
    if (typeof enc === 'function') { try { enc(); } catch (_) {} }
    else if (typeof cb === 'function') { try { cb(); } catch (_) {} }
    return true;
  };

  const hookedStderrWrite = function hookedStderrWrite(chunk, enc, cb) {
    if (closed) return origStderrWrite.call(process.stderr, chunk, enc, cb);
    errCarry += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    let idx;
    let pushedAny = false;
    while ((idx = errCarry.indexOf('\n')) !== -1) {
      const ln = errCarry.slice(0, idx);
      errCarry = errCarry.slice(idx + 1);
      if (handleStderrLine(ln)) pushedAny = true;
    }
    if (pushedAny) scheduleRedraw(); // coalesce repaint only for non-banner stderr lines
    if (errCarry && !errFlushTimer) {
      errFlushTimer = setTimeout(flushErrCarry, 150);
      if (errFlushTimer.unref) errFlushTimer.unref();
    }
    if (typeof enc === 'function') { try { enc(); } catch (_) {} }
    else if (typeof cb === 'function') { try { cb(); } catch (_) {} }
    return true;
  };

  input.on('keypress', onKeypress);
  input.on('end', onInputEnd);
  if (input.setRawMode) {
    try { input.setRawMode(true); } catch (_) {}
  }
  if (input.resume) input.resume();
  readline.emitKeypressEvents(input);
  rawOutWrite('\x1b[?2004h'); // enable bracketed paste in terminal emulator
  if (mouseEnabled) rawOutWrite('\x1b[?1000h\x1b[?1006h'); // enable mouse button reporting + SGR coords so wheel can scroll panes independently
  if (options.clearScreenOnStart !== false) rawOutWrite('\x1b[2J\x1b[H');

  resizeListener = () => { redrawNow(); };
  if (output.on) output.on('resize', resizeListener);

  if (captureProc) {
    process.stdout.write = hookedStdoutWrite;
    process.stderr.write = hookedStderrWrite;
  }

  function requestQuitFromCtrlC() {
    // Restore terminal synchronously first so Ctrl+C NEVER leaves raw mode / bracketed paste stuck:
    closeInternal();
    if (options.onQuit) {
      Promise.resolve(options.onQuit()).catch(e => {
        try { origStdoutWrite.call(process.stdout, '(quit cleanup error: ' + String(e && e.message || e) + ')\n'); } catch (_) {}
      });
    }
  }

  function closeInternal() {
    if (closed) return;
    closed = true;
    if (redrawHandle !== null) { clearTimeout(redrawHandle); redrawHandle = null; }
    if (errFlushTimer) { clearTimeout(errFlushTimer); errFlushTimer = null; }
    resetMouseSwallow();
    input.removeListener('keypress', onKeypress);
    input.removeListener('end', onInputEnd);
    if (resizeListener && output.removeListener) output.removeListener('resize', resizeListener);
    if (captureProc) {
      if (process.stdout.write === hookedStdoutWrite) process.stdout.write = origStdoutWrite;
      if (process.stderr.write === hookedStderrWrite) process.stderr.write = origStderrWrite;
      if (errCarry) { try { origStderrWrite.call(process.stderr, errCarry); } catch (_) {} errCarry = ''; }
    }
    if (mouseEnabled) { try { rawOutWrite('\x1b[?1006l\x1b[?1000l'); } catch (_) {} } // disable SGR + button mouse tracking
    try { rawOutWrite('\x1b[?2004l'); } catch (_) {} // disable bracketed paste
    try { rawOutWrite('\x1b[' + ((Number(output.rows) || 40)) + ';1H\n'); } catch (_) {}
    if (input.setRawMode) {
      try { input.setRawMode(wasRawMode); } catch (_) {}
    }
  }

  redrawNow();

  return {
    get isTty() { return true; },
    get closed() { return closed; },
    get timestamps() { return timestamps; },
    get cutBuffer() { return cutBuffer; },
    toggleTimestamps(force) {
      timestamps = typeof force === 'boolean' ? force : !timestamps;
      redrawNow();
      return timestamps;
    },
    writeLine: (t) => pushToolEntry(t, 'gray'),
    writeRawLine: (t) => pushToolEntry(t, 'gray'),
    info: (t) => pushToolEntry(t, 'gray'),
    user: (t) => pushChatEntry(t, 'cyan'),
    model: (t) => pushChatEntry(t, 'green'),
    tool: (t) => pushToolEntry(t, 'magenta'),
    peer: (t, which) => pushChatEntry(t, which === 'strata' ? 'blue' : 'yellow'),
    error: (t) => pushToolEntry(t, 'red'),
    setPrompt(p) { promptLabel = String(p || 'you> '); redrawNow(); },
    beginStream(prefixLabel) {
      if (closed || streamEntry) return;
      withScrollPin('chat', () => {
        streamEntry = { text: String(prefixLabel || ''), color: 'green', ts: hmsNow() };
      });
      redrawNow();
    },
    streamToken(text) {
      if (closed) return;
      withScrollPin('chat', () => {
        if (!streamEntry) streamEntry = { text: '', color: 'green', ts: hmsNow() };
        streamEntry.text += String(text);
      });
      scheduleRedraw();
    },
    endStream() {
      if (!streamEntry) return;
      // streamEntry is already part of flatPaneLines('chat'), so moving it into chatEntries is length-neutral
      // unless the 400-entry ring cap shifts entries off the top (in which case pin compensates removed top lines):
      withScrollPin('chat', () => {
        chatEntries.push(streamEntry);
        if (chatEntries.length > 400) chatEntries.shift();
        streamEntry = null;
      });
      redrawNow();
    },
    attachImageFile(filePath) {
      const res = loadImageFile(filePath);
      if (!res.ok) return res;
      imageSeq += 1;
      const label = '[Image #' + imageSeq + ']';
      pendingImages.push(Object.assign({}, res.image, { label, path: res.image.path, bytes: res.image.bytes }));
      insertTextAtCursor(label + ' ');
      redrawNow();
      return { ok: true, label, path: res.image.path, bytes: res.image.bytes };
    },
    seedChat(entries) {
      if (!Array.isArray(entries) || closed) return { ok: false, seeded: 0 };
      for (const e of entries) {
        if (!e || !e.text) continue;
        chatEntries.push({ text: String(e.text), color: e.color || 'green', ts: e.ts || hmsNow() });
      }
      if (chatEntries.length > 400) chatEntries.splice(0, chatEntries.length - 400);
      scrollChat = 0; // seeding replaces initial view — start at live bottom
      redrawNow();
      return { ok: true, seeded: entries.length };
    },
    get pendingImages() { return pendingImages.slice(); },
    get draftLines() { return lines.slice(); },
    get chatLines() { return chatEntries.map(e => e.text); },
    get toolLines() { return toolEntries.map(e => e.text); },
    get scrollOffsets() { return { tool: scrollTool, chat: scrollChat, focus: paneFocus }; },
    get paneFocus() { return paneFocus; },
    scrollPane(which = paneFocus, lines = wheelStep) { return scrollPaneBy(which, Number(lines) || 0); },
    scrollToBottom(which = 'both') { return scrollToBottomOf(which); },
    setPaneFocus(which) { return setPaneFocusTo(which); },
    get hiddenBannerCount() { return inspectorHidden; },
    close() { closeInternal(); },
  };
}

module.exports = { createTui, readRecentRoomMessages };
