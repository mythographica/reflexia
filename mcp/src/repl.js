'use strict';
const vm = require('node:vm');
const util = require('node:util');

/**
 * Evaluate JS code in the main Node V8 realm (same process as TUI, brain and MCP).
 * Supports expressions and statements with `await` and `return`.
 */
async function evalInMainRealm(code, ctxBindings = {}, timeoutMs = 10000, maxChars = 8000) {
  const src = String(code || '').trim();
  if (!src) return { ok: false, error: 'Empty JS input' };
  const t0 = Date.now();
  // Ensure real Node require (with .resolve and .cache) is bound inside vm.runInThisContext even when no global require:
  const effectiveBindings = (ctxBindings && typeof ctxBindings.require === 'function') ? ctxBindings : Object.assign({ require }, ctxBindings);
  const keys = Object.keys(effectiveBindings).filter(k => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k));

  function makeWrapper(bodyExpr) {
    return '(async function(' + keys.join(', ') + ') {\n' + bodyExpr + '\n})';
  }

  let fn = null;
  try {
    fn = vm.runInThisContext(makeWrapper('return (\n' + src + '\n);'), { timeout: 2000, filename: 'main-repl-expr.js' });
  } catch (e1) {
    try {
      fn = vm.runInThisContext(makeWrapper(src), { timeout: 2000, filename: 'main-repl-stmt.js' });
    } catch (e2) {
      return { ok: false, error: 'Syntax error: ' + String(e2.message || e1.message || e2).slice(0, 500), durationMs: Date.now() - t0 };
    }
  }

  let timer = null;
  const timeoutP = new Promise((_, rej) => {
    timer = setTimeout(() => rej(new Error('Async evaluation timed out after ' + timeoutMs + 'ms')), timeoutMs);
  });
  try {
    const args = keys.map(k => effectiveBindings[k]);
    const result = await Promise.race([Promise.resolve(fn(...args)), timeoutP]);
    clearTimeout(timer);
    let text = result === undefined ? 'undefined' : util.inspect(result, { depth: 4, maxArrayLength: 80, breakLength: 120 });
    if (text.length > maxChars) text = text.slice(0, maxChars) + '\n...[truncated at ' + maxChars + ' chars]';
    return { ok: true, result: text, rawValue: result, durationMs: Date.now() - t0 };
  } catch (e) {
    clearTimeout(timer);
    return { ok: false, error: String(e && e.stack ? e.stack : e).split('\n').slice(0, 6).join('\n'), durationMs: Date.now() - t0 };
  }
}

module.exports = { evalInMainRealm };
