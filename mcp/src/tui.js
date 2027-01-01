'use strict';
const readline = require('node:readline');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeAnsi } = require('./ansi');
const { readClipboard, loadImageFile, IMAGE_EXT_BY_MIME } = require('./clipboard');

/**
 * Pure Node stdio TUI — two paths:
 * - Non-TTY (piped input / scripts / tests): plain line-by-line readline, one message per line.
 * - Interactive TTY (raw-mode custom keypress editor):
 *   - Multi-line draft editing: Ctrl+J, Alt+Enter or Shift+Enter insert newline WITHOUT submitting; Enter submits once.
 *   - Bracketed paste (\x1b[200~ ... \x1b[201~): pasted newlines NEVER submit separate turns — inserted into draft as lines.
 *   - Ctrl+V: reads OS clipboard via xclip / wl-paste — image clipboard becomes multimodal attachment `[Image #N]`
 *     placeholder inline (sent as image_url block on submit); text clipboard inserts as text. `/image <path>` also attaches.
 *   - Draft-safe async rendering: incoming tool logs / peer lines / streamed tokens erase and redraw the editor block below
 *     without ever deleting or mangling `lines` draft state. Streaming hides editor and restores it on endStream.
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
  let streaming = false;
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
      writeLine: writePlain,
      writeRawLine: writePlain,
      info: writePlain, user: writePlain, model: writePlain, tool: writePlain,
      peer: writePlain, error: writePlain,
      setPrompt(p) { if (rl) rl.setPrompt(p); },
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
      close() {
        if (closed) return;
        closed = true;
        try { rl.close(); } catch (_) {}
      },
    };
  }

  // ---------------- Interactive raw-mode TTY editor ----------------
  let promptLabel = options.prompt || 'you> ';
  const contLabel = '... ';
  const wasRawMode = Boolean(input.isRawMode);
  let lines = [''];
  let curRow = 0;
  let curCol = 0; // code-point column index in lines[curRow]
  let history = [];
  let historyIdx = -1;
  let savedDraft = null;
  let pendingImages = [];
  let imageSeq = 0;
  let inPaste = false;
  let pasteChunks = [];
  let ctrlVBusy = false;
  let lastCtrlCTime = 0;
  let editorOnScreen = false;
  let editorCurPhysRow = 0;
  let redrawHandle = null;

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
  function linePrefix(i) { return i === 0 ? promptLabel : contLabel; }

  function computeLayout() {
    const W = termWidth();
    let rowsBefore = 0;
    let blockRows = 0;
    let targetRow = 0;
    let targetCol = 0;
    for (let i = 0; i < lines.length; i++) {
      const fullW = strWidth(linePrefix(i) + lines[i]);
      const physRows = Math.max(1, Math.ceil(fullW / W));
      if (i < curRow) rowsBefore += physRows;
      if (i === curRow) {
        const beforeCur = strWidth(linePrefix(i) + charsOf(lines[i]).slice(0, curCol).join(''));
        const subRow = Math.min(physRows - 1, Math.floor(beforeCur / W));
        targetRow = rowsBefore + subRow;
        targetCol = beforeCur % W;
        if (targetCol === 0 && beforeCur > 0) targetCol = W - 1; // avoid pending-wrap ambiguity
      }
      blockRows += physRows;
    }
    const lastW = strWidth(linePrefix(lines.length - 1) + lines[lines.length - 1]);
    const endPhysRow = blockRows - 1;
    let endCol = lastW % W;
    if (endCol === 0 && lastW > 0) endCol = W - 1;
    return { targetRow, targetCol, endPhysRow, endCol };
  }

  function eraseEditor() {
    if (!editorOnScreen) return;
    try {
      if (editorCurPhysRow > 0) readline.moveCursor(output, 0, -editorCurPhysRow);
      readline.cursorTo(output, 0);
      output.write('\x1b[0J'); // clearScreenDown (top of editor block to bottom of terminal)
    } catch (_) {}
    editorOnScreen = false;
    editorCurPhysRow = 0;
  }

  function drawEditor() {
    if (closed || streaming || inPaste) return;
    if (editorOnScreen) eraseEditor();
    const layout = computeLayout();
    const rendered = lines.map((l, i) => {
      const pfx = i === 0 ? ansi.cyan(promptLabel) : ansi.dim(contLabel);
      return pfx + l;
    }).join('\n');
    output.write(rendered);
    const dy = layout.targetRow - layout.endPhysRow;
    const dx = layout.targetCol - layout.endCol;
    if (dy !== 0 || dx !== 0) {
      try { readline.moveCursor(output, dx, dy); } catch (_) {}
    }
    editorOnScreen = true;
    editorCurPhysRow = layout.targetRow;
  }

  function scheduleEditorRedraw() {
    if (redrawHandle !== null || closed) return;
    redrawHandle = setImmediate(() => {
      redrawHandle = null;
      drawEditor();
    });
  }

  function redrawNow() {
    if (closed || inPaste || streaming) return;
    if (redrawHandle !== null) { clearImmediate(redrawHandle); redrawHandle = null; }
    if (editorOnScreen) eraseEditor();
    drawEditor();
  }

  function breakStreamLine() {
    if (streaming) {
      output.write('\n');
      streaming = false;
    }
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

  function submitDraft() {
    const text = lines.join('\n');
    const attached = pendingImages.filter(im => text.includes(im.label));
    const shownLines = lines.slice();
    lines = [''];
    curRow = 0;
    curCol = 0;
    pendingImages = [];
    savedDraft = null;

    // Persist submitted text in terminal scrollback (raw-mode editor owns echo):
    eraseEditor();
    if (text.trim() || attached.length) {
      const echo = shownLines.map((l, i) => (i === 0 ? ansi.cyan(promptLabel) : ansi.cyan(contLabel)) + l).join('\n');
      output.write(echo + '\n');
      if (text.trim() && history[history.length - 1] !== text) {
        history.push(text);
        if (history.length > 200) history.shift();
      }
      historyIdx = history.length;
    }
    drawEditor();

    if (text.trim() || attached.length) {
      Promise.resolve(onLine(text, attached)).catch(e => {
        writeLineTty('(handler error: ' + String(e && e.message || e) + ')', ansi.red);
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
        writeLineTty('(image save failed: ' + e.message + ')', ansi.yellow);
        return;
      }
    }
    if (clip && clip.ok && clip.kind === 'text' && typeof clip.text === 'string') {
      insertTextAtCursor(clip.text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, '').replace(/\x1b/g, ''));
      redrawNow();
      return;
    }
    writeLineTty('(clipboard: ' + String((clip && clip.error) || 'empty') + ')', ansi.yellow);
  }

  function onKeypress(str, key) {
    if (closed) return;
    key = key || {};
    const seq = key.sequence || str || '';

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
        writeLineTty('(Ctrl+C: interrupting current turn — press Ctrl+C again within 3s to exit)', ansi.yellow);
        return;
      }
      // Idle at prompt (standard REPL/shell expectation — no need to type /quit): single Ctrl+C exits cleanly.
      requestQuitFromCtrlC();
      return;
    }
    if (key.ctrl && key.name === 'v') { handleCtrlV(); return; }
    if (key.ctrl && key.name === 'u') { lines[curRow] = ''; curCol = 0; redrawNow(); return; }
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

  input.on('keypress', onKeypress);
  input.on('end', onInputEnd);
  if (input.setRawMode) {
    try { input.setRawMode(true); } catch (_) {}
  }
  if (input.resume) input.resume();
  readline.emitKeypressEvents(input);
  output.write('\x1b[?2004h'); // enable bracketed paste in terminal emulator

  function writeLineTty(text, colorFn) {
    if (closed) return;
    const body = String(text);
    // If a stream line is open, break onto a fresh line first — never clearLine over streamed tokens:
    breakStreamLine();
    // Erase editor block only if editor is currently drawn on screen below output:
    if (editorOnScreen) eraseEditor();
    try { readline.cursorTo(output, 0); } catch (_) {}
    const colored = colorFn ? colorFn(body) : body;
    output.write(colored + '\n');
    scheduleEditorRedraw();
  }

  function writeRawLineTty(text) {
    if (closed) return;
    breakStreamLine();
    if (editorOnScreen) eraseEditor();
    output.write(text + '\n');
    scheduleEditorRedraw();
  }

  function requestQuitFromCtrlC() {
    // Restore terminal synchronously first so Ctrl+C NEVER leaves raw mode / bracketed paste stuck:
    closeInternal();
    if (options.onQuit) {
      Promise.resolve(options.onQuit()).catch(e => {
        try { output.write('(quit cleanup error: ' + String(e && e.message || e) + ')\n'); } catch (_) {}
      });
    }
  }

  function closeInternal() {
    if (closed) return;
    closed = true;
    if (redrawHandle !== null) { clearImmediate(redrawHandle); redrawHandle = null; }
    input.removeListener('keypress', onKeypress);
    input.removeListener('end', onInputEnd);
    try { output.write('\x1b[?2004l'); } catch (_) {} // disable bracketed paste
    if (input.setRawMode) {
      try { input.setRawMode(wasRawMode); } catch (_) {}
    }
  }

  drawEditor();

  return {
    get isTty() { return true; },
    get closed() { return closed; },
    writeLine: writeLineTty,
    writeRawLine: writeRawLineTty,
    info: (t) => writeLineTty(t, ansi.gray),
    user: (t) => writeLineTty(t, ansi.cyan),
    model: (t) => writeLineTty(t, ansi.green),
    tool: (t) => writeLineTty(t, ansi.magenta),
    peer: (t, which) => writeLineTty(t, which === 'strata' ? ansi.blue : ansi.yellow),
    error: (t) => writeLineTty(t, ansi.red),
    setPrompt(p) { promptLabel = String(p || 'you> '); redrawNow(); },
    beginStream(prefixLabel) {
      if (closed || streaming) return;
      if (redrawHandle !== null) { clearImmediate(redrawHandle); redrawHandle = null; }
      if (editorOnScreen) eraseEditor();
      if (prefixLabel) output.write(ansi.green(prefixLabel));
      streaming = true;
    },
    streamToken(text) {
      if (!closed) output.write(ansi.green(text));
    },
    endStream() {
      if (!streaming) return;
      breakStreamLine();
      scheduleEditorRedraw();
    },
    attachImageFile(filePath) {
      const res = loadImageFile(filePath);
      if (!res.ok) return res;
      imageSeq += 1;
      const label = '[Image #' + imageSeq + ']';
      pendingImages.push(Object.assign({}, res.image, { label }));
      insertTextAtCursor(label + ' ');
      redrawNow();
      return { ok: true, label, path: res.image.path, bytes: res.image.bytes };
    },
    get pendingImages() { return pendingImages.slice(); },
    get draftLines() { return lines.slice(); },
    close() { closeInternal(); },
  };
}

module.exports = { createTui };
