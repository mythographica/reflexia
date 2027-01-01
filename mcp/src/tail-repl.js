'use strict';
const path = require('node:path');
const fs = require('node:fs');
const nodeTail = require('../vendor/node-tail.js');
const { evalInMainRealm } = require('./repl');

/**
 * Simple tail REPL backdoor powered by `node-tail` (https://github.com/wentout/node-tail).
 * - Watches `<stateDir>/backdoor-repl.in.log` via node-tail `connect` + `sub({ onAppending: true })` starting at current EOF
 *   (so process restart never re-executes previous backdoor commands).
 * - Every appended line of plain JavaScript is evaluated IN THE MAIN V8 REALM via `evalInMainRealm`
 *   (real REPL bindings: brain, peers, agent, mnemonica, mcpServer; supports `await` and `return`) sequentially
 *   on one promise queue so lines run in order.
 * - Appends ONE JSON result line per evaluated command to `<stateDir>/backdoor-repl.out.log` using node-tail `connection.msg()`.
 * No CDP and no MCP required — any external process can append JS to the in file and read JSON lines from the out file.
 */
function createTailRepl(options = {}) {
  const stateDir = options.stateDir;
  const inputPath = options.inputPath || process.env.TAIL_REPL_IN || path.join(stateDir, 'backdoor-repl.in.log');
  const outputPath = options.outputPath || process.env.TAIL_REPL_OUT || path.join(stateDir, 'backdoor-repl.out.log');
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 30000;
  const watchInterval = Number(options.watchMs) > 0 ? Number(options.watchMs) : 250;
  const onResult = options.onResult || (() => {});
  const bindings = options.bindings || {};

  fs.mkdirSync(path.dirname(inputPath), { recursive: true });
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });

  let closed = false;
  let inConn = null;
  let outConn = null;
  let seq = 0;
  let queue = Promise.resolve();
  let readyResolve = null;
  const ready = new Promise(r => { readyResolve = r; });

  // node-tail's constructFullPath joins non-cwd-prefixed paths with cwd via path.join — passing path.relative
  // normalizes cleanly for ANY absolute input/output directory (including temp dirs outside cwd):
  const relIn = path.relative(process.cwd(), inputPath);
  const relOut = path.relative(process.cwd(), outputPath);

  function writeOutRecord(rec) {
    return new Promise((resolve) => {
      if (!outConn || closed) { resolve(); return; }
      try { outConn.msg(JSON.stringify(rec), () => resolve()); }
      catch (_) { resolve(); }
    });
  }

  nodeTail.connect(relIn, (errIn, connIn) => {
    if (errIn || !connIn) return;
    nodeTail.connect(relOut, (errOut, connOut) => {
      if (errOut || !connOut) return;
      if (closed) { try { connIn.del(); } catch (_) {} return; }
      inConn = connIn;
      outConn = connOut;

      inConn.sub(async (err, line) => {
        if (closed) return;
        if (err) {
          queue = queue.then(() => writeOutRecord({ at: new Date().toISOString(), ok: false, error: 'tail read error: ' + String(err) })).catch(() => {});
          return;
        }
        const src = String(line == null ? '' : line);
        if (!src.trim()) return;
        const mySeq = ++seq;
        queue = queue.then(async () => {
          if (closed) return;
          const r = await evalInMainRealm(src, bindings, timeoutMs);
          const rec = {
            seq: mySeq,
            at: new Date().toISOString(),
            ok: r.ok,
            result: r.result,
            error: r.error,
            durationMs: r.durationMs,
            source: src.length > 1000 ? src.slice(0, 1000) + '…' : src,
          };
          await writeOutRecord(rec);
          try { onResult(rec); } catch (_) {}
        }).catch(async (e) => {
          await writeOutRecord({ seq: mySeq, at: new Date().toISOString(), ok: false, error: String(e && e.message || e), source: src.slice(0, 500) });
        });
      }, { onAppending: true, watch: { persistent: true, interval: watchInterval } }, () => {
        if (readyResolve) { readyResolve(true); readyResolve = null; }
      });
    });
  });

  return {
    inputPath,
    outputPath,
    ready,
    close() {
      if (closed) return;
      closed = true;
      if (inConn) { try { inConn.del(); } catch (_) {} } // fs.unwatchFile(filePath, watcher) — synchronous, stops persistent watch handle
    },
  };
}

module.exports = { createTailRepl };
