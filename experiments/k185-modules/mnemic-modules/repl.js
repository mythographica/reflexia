const vm = process.getBuiltinModule('node:vm');
const util = process.getBuiltinModule('node:util');
const fs = process.getBuiltinModule('node:fs');
const path = process.getBuiltinModule('node:path');
const cp = process.getBuiltinModule('node:child_process');
const Mod = process.getBuiltinModule('node:module');

function makeCtx() {
  const logs = [];
  const fmt = (a) => a.map(x => typeof x === 'string' ? x : util.inspect(x, {depth: 3})).join(' ');
  const sandbox = {
    console: { log: (...a) => logs.push(fmt(a)), info: (...a) => logs.push(fmt(a)), warn: (...a) => logs.push('[warn] ' + fmt(a)), error: (...a) => logs.push('[err] ' + fmt(a)) },
    require: Mod.createRequire('/dev/shm/k185/main.js'),
    process, fs, path, cp, Buffer, setTimeout, clearTimeout, setInterval, clearInterval,
    __logs: logs, __state: {}
  };
  const c = vm.createContext(sandbox);
  globalThis.__k185ReplState = {ctx: c, sandbox, history: [], logs};
  return globalThis.__k185ReplState;
}

// Split source into top-level statements (depth-0 ';' or '\n'), respecting strings/comments/brackets.
function splitStatements(src) {
  const parts = []; let cur = '', depth = 0, mode = 'code';
  for (let i = 0; i < src.length; i++) {
    const ch = src[i], nx = src[i + 1];
    if (mode === 'line') { cur += ch; if (ch === '\n') mode = 'code'; continue; }
    if (mode === 'block') { cur += ch; if (ch === '*' && nx === '/') { cur += nx; i++; mode = 'code'; } continue; }
    if (mode === 'sq' || mode === 'dq' || mode === 'tpl') {
      cur += ch;
      if (ch === '\\') { cur += nx || ''; i++; continue; }
      if ((mode === 'sq' && ch === "'") || (mode === 'dq' && ch === '"') || (mode === 'tpl' && ch === '`')) mode = 'code';
      continue;
    }
    if (ch === '/' && nx === '/') { cur += ch + nx; i++; mode = 'line'; continue; }
    if (ch === '/' && nx === '*') { cur += ch + nx; i++; mode = 'block'; continue; }
    if (ch === "'") { mode = 'sq'; cur += ch; continue; }
    if (ch === '"') { mode = 'dq'; cur += ch; continue; }
    if (ch === '`') { mode = 'tpl'; cur += ch; continue; }
    if ('([{'.includes(ch)) depth++;
    if (')]}'.includes(ch)) depth--;
    cur += ch;
    if (depth === 0 && (ch === ';' || ch === '\n')) { if (cur.trim()) parts.push(cur.trim()); cur = ''; }
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function wrapAsync(code) {
  // Lift top-level 'var x =' to globalThis.x = so vars persist across calls inside async wrapper.
  const lifted = code.replace(/(^|\n)(\s*)var\s+([A-Za-z_$][\w$]*)\s*=/g, '$1$2globalThis.$3 =');
  const parts = splitStatements(lifted);
  let last = parts.length ? parts.pop() : '';
  const s = last.replace(/;$/, '').trim();
  if (s && !/^(return\b|throw\b|let\b|const\b|var\b|if\b|for\b|while\b|switch\b|function\b|class\b|\{)/.test(s)) last = 'return (' + s + ');';
  else if (s) last = s + (s.endsWith(';') ? '' : ';');
  return '(async () => {\n' + parts.join('\n') + '\n' + last + '\n})()';
}

async function run(input) {
  const opts = typeof input === 'string' ? {code: input} : (input || {});
  if (opts.reset || !globalThis.__k185ReplState) makeCtx();
  const st = globalThis.__k185ReplState;
  if (opts.api) { st.sandbox.api = opts.api; st.sandbox.inspect = (id) => opts.api.inspect(id); }
  const t0 = Date.now();
  const timeout = Math.min(Math.max(opts.timeoutMs || 3000, 50), 15000);
  st.logs.length = 0;
  const code = String(opts.code || '');
  st.history.push(code);
  if (st.history.length > 100) st.history.shift();
  let value, err = null;
  const withAsyncTimeout = (p) => Promise.race([
    p,
    new Promise((_, rej) => { const h = setTimeout(() => rej(new Error('async timeout after ' + timeout + 'ms')), timeout); if (h.unref) h.unref(); })
  ]);
  try { value = vm.runInContext(code, st.ctx, {timeout}); }
  catch (e) {
    if (e && e.name === 'SyntaxError') {
      try { value = await withAsyncTimeout(vm.runInContext(wrapAsync(code), st.ctx, {timeout})); }
      catch (e2) { err = String(e2 && e2.stack || e2).split('\n').slice(0, 6).join('\n'); }
    } else err = String(e && e.stack || e).split('\n').slice(0, 6).join('\n');
  }
  if (!err && value && typeof value.then === 'function') {
    try { value = await withAsyncTimeout(value); } catch (e) { err = String(e && e.stack || e).split('\n').slice(0, 6).join('\n'); }
  }
  let out;
  try { out = util.inspect(value, {depth: opts.depth || 4, maxArrayLength: 40, maxStringLength: 2000, breakLength: 110}); }
  catch (e) { out = String(value); }
  const mc = opts.maxChars || 3200;
  if (out && out.length > mc) out = out.slice(0, mc) + ' …[truncated ' + out.length + ' chars]';
  return {ok: !err, result: out, logs: st.logs.slice(0, 30).map(l => l.slice(0, 400)), error: err || undefined, ms: Date.now() - t0, historyCount: st.history.length};
}

module.exports = {run, reset: makeCtx, splitStatements, wrapAsync};
