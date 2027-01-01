'use strict';
const readline = require('node:readline');
const { makeAnsi } = require('./ansi');

/**
 * Pure Node stdio TUI — works in interactive TTY and line-piped stdin.
 * - Plain line input in non-TTY (clean for scripts, tests, piped input).
 * - Prompt-safe async line rendering in TTY (clears prompt line, prints, re-renders prompt with existing input).
 */
function createTui(options = {}) {
  const input = options.input || process.stdin;
  const output = options.output || process.stdout;
  const isTty = Boolean(input.isTTY && output.isTTY) && options.ansi !== false;
  const ansi = makeAnsi(isTty);

  const onLine = options.onLine || (() => {});
  let closed = false;
  let streaming = false; // inline token stream open on current line — NEVER clearLine over it

  const rl = readline.createInterface({
    input,
    output: isTty ? output : undefined,
    terminal: isTty,
    historySize: 200,
    prompt: options.prompt || 'you> ',
  });

  function clearPromptLine() {
    if (!isTty) return;
    try {
      readline.cursorTo(output, 0);
      readline.clearLine(output, 0);
    } catch (_) {}
  }

  function breakStreamLine() {
    if (streaming) {
      output.write('\n');
      streaming = false;
    }
  }

  function writeLine(text, colorFn) {
    if (closed) return;
    const body = String(text);
    breakStreamLine(); // always get onto a fresh empty line before clearing prompt
    if (isTty) {
      clearPromptLine();
      const colored = colorFn ? colorFn(body) : body;
      output.write(colored + '\n');
      try { rl.prompt(true); } catch (_) { output.write('you> '); }
    } else {
      output.write(body + '\n');
    }
  }

  function writeRawLine(text) {
    if (closed) return;
    breakStreamLine();
    if (isTty) {
      clearPromptLine();
      output.write(text + '\n');
      try { rl.prompt(true); } catch (_) {}
    } else {
      output.write(text + '\n');
    }
  }

  rl.setPrompt(options.prompt || 'you> ');
  if (isTty) rl.prompt();

  rl.on('line', (line) => {
    if (closed) return;
    Promise.resolve(onLine(String(line))).catch(e => {
      writeLine('(handler error: ' + String(e && e.message || e) + ')', ansi.red);
    });
  });

  rl.on('close', () => {
    closed = true;
    if (options.onClose) options.onClose();
  });

  return {
    get isTty() { return isTty; },
    get closed() { return closed; },
    writeLine,
    writeRawLine,
    info: (t) => writeLine(t, ansi.gray),
    user: (t) => writeLine(t, ansi.cyan),
    model: (t) => writeLine(t, ansi.green),
    tool: (t) => writeLine(t, ansi.magenta),
    peer: (t, which) => writeLine(t, which === 'strata' ? ansi.blue : ansi.yellow),
    error: (t) => writeLine(t, ansi.red),
    setPrompt(p) { rl.setPrompt(p); if (isTty) try { rl.prompt(true); } catch (_) {} },
    // Streaming output: clear prompt ONCE at stream start, write prefix inline (no newline), then stream chunks.
    beginStream(prefixLabel) {
      if (closed || streaming) return;
      if (isTty) clearPromptLine();
      if (prefixLabel) output.write(isTty ? ansi.green(prefixLabel) : prefixLabel);
      streaming = true;
    },
    streamToken(text) {
      output.write(isTty ? ansi.green(text) : text);
    },
    endStream() {
      if (!streaming) return; // never emit stray blank lines when no stream is open
      breakStreamLine();
      if (isTty) { try { rl.prompt(true); } catch (_) {} }
    },
    close() {
      if (closed) return;
      closed = true;
      try { rl.close(); } catch (_) {}
    },
  };
}

module.exports = { createTui };
