const fs = process.getBuiltinModule('node:fs');
const path = process.getBuiltinModule('node:path');
const cp = process.getBuiltinModule('node:child_process');
const repl = require('./repl.js');

function chunkText(s, maxEach, maxTotal) {
  s = String(s == null ? '' : s);
  const out = [];
  let total = 0;
  const me = maxEach || 3400, mt = maxTotal || 14000;
  for (let i = 0; i < s.length && out.length < 60 && total < mt; i += me) {
    const part = s.slice(i, i + me);
    out.push(part);
    total += part.length;
  }
  if (total < s.length) out.push('...[TOTAL TRUNCATED: ' + s.length + ' chars total]');
  return out.length ? out : ['(empty)'];
}

function listFiles(dir, opts, depth, prefix, acc) {
  opts = opts || {}; depth = depth || 0; prefix = prefix || ''; acc = acc || [];
  if (acc.length > (opts.maxFiles || 600)) return acc;
  let entries;
  try { entries = fs.readdirSync(dir); } catch (e) { return acc; }
  for (const f of entries) {
    if (f === '.git') continue;
    if (f === 'node_modules' && !opts.includeModules) continue;
    const p = path.join(dir, f);
    let st; try { st = fs.lstatSync(p); } catch (e) { continue; }
    const rel = prefix ? prefix + '/' + f : f;
    if (st.isDirectory()) { if (depth < (opts.depth == null ? 4 : opts.depth)) listFiles(p, opts, depth + 1, rel, acc); }
    else if (!opts.ext || opts.ext.some(e => f.endsWith(e))) acc.push({rel, size: st.size, path: p});
  }
  return acc;
}

async function step(s, ctx) {
  const op = s.op;
  if (op === 'repl') {
    const r = await repl.run(Object.assign({}, (s.code != null ? {code: s.code, timeoutMs: s.timeoutMs, reset: s.reset} : s), {api: ctx.api}));
    return {kind: 'repl', ok: r.ok, text: (r.logs && r.logs.length ? 'LOGS:\n' + r.logs.join('\n') + '\n---\n' : '') + (r.ok ? r.result : 'ERR: ' + r.error) + '\n(' + r.ms + 'ms)'};
  }
  if (op === 'sh') {
    try {
      const stdout = cp.execSync(String(s.cmd), {encoding: 'utf8', timeout: s.timeoutMs || 6000, maxBuffer: 2 * 1024 * 1024, cwd: s.cwd || '/dev/shm/k185', stdio: ['ignore', 'pipe', 'pipe']});
      return {kind: 'sh', ok: true, text: (s.label || s.cmd) + ':\n' + String(stdout).slice(0, 12000)};
    } catch (e) {
      return {kind: 'sh', ok: false, text: 'SH ERR: ' + String(e.message).slice(0, 300) + '\n' + String(e.stdout || '').slice(0, 2000) + '\n' + String(e.stderr || '').slice(0, 2000)};
    }
  }
  if (op === 'read') {
    const lines = fs.readFileSync(s.path, 'utf8').split('\n');
    const a = Math.max(1, s.start || 1), b = Math.min(lines.length, s.end || Math.min(lines.length, a + 120));
    const body = lines.slice(a - 1, b).map((l, i) => (a + i) + ': ' + l).join('\n');
    return {kind: 'read', ok: true, text: s.path + ' [' + a + '-' + b + ' of ' + lines.length + ' lines]:\n' + body};
  }
  if (op === 'grep') {
    const re = new RegExp(s.pattern, s.flags || '');
    const root = s.dir || '/app';
    const files = s.path ? [{rel: s.path, path: s.path}] : listFiles(root, {includeModules: !!s.includeModules, ext: s.ext || ['.js', '.mjs', '.cjs', '.json'], depth: s.depth == null ? 4 : s.depth, maxFiles: s.maxFiles || 800}, 0, '');
    const maxM = s.maxMatches || 40, ctxN = s.context || 0;
    const hits = [];
    for (const f of files) {
      if (s.fileMatch && !(new RegExp(s.fileMatch)).test(f.rel)) continue;
      let lines; try { lines = fs.readFileSync(f.path, 'utf8').split('\n'); } catch (e) { continue; }
      for (let i = 0; i < lines.length; i++) {
        re.lastIndex = 0;
        if (re.test(lines[i])) {
          if (ctxN) { for (let j = Math.max(0, i - ctxN); j <= Math.min(lines.length - 1, i + ctxN); j++) hits.push(f.rel + ':' + (j + 1) + ': ' + lines[j].slice(0, 220)); hits.push('--'); }
          else hits.push(f.rel + ':' + (i + 1) + ': ' + lines[i].slice(0, 240));
          if (hits.length >= maxM) break;
        }
      }
      if (hits.length >= maxM) break;
    }
    return {kind: 'grep', ok: true, text: 'grep /' + s.pattern + '/ in ' + (s.path || root) + ' (' + hits.length + ' lines):\n' + hits.join('\n')};
  }
  if (op === 'ls') {
    const entries = fs.readdirSync(s.path).map(f => { try { const st = fs.statSync(path.join(s.path, f)); return (st.isDirectory() ? 'd ' : 'f ') + f + (st.isDirectory() ? '' : ' (' + st.size + ')'); } catch (e) { return '? ' + f; } });
    return {kind: 'ls', ok: true, text: s.path + ':\n' + entries.join('\n')};
  }
  if (op === 'inspect') return {kind: 'inspect', ok: true, text: JSON.stringify(ctx.inspect(s.id), null, 1).slice(0, 12000)};
  if (op === 'new') return {kind: 'new', ok: true, text: JSON.stringify(await ctx.api.newSync({type: s.type, id: s.id, parentId: s.parentId || 'root', args: s.args || []})).slice(0, 8000)};
  if (op === 'define') return {kind: 'define', ok: true, text: JSON.stringify(ctx.api.defineSync({name: s.name, parent: s.parent || 'Root', handler: s.handler, methods: s.methods || {}})).slice(0, 4000)};
  return {kind: op, ok: false, text: 'unknown op: ' + op};
}

async function run(input, ctx) {
  const t0 = Date.now();
  const spec = typeof input === 'string' ? [{op: 'repl', code: input}] : (Array.isArray(input) ? input : (input.steps || [input]));
  const stopOnError = input && !Array.isArray(input) && input.stopOnError;
  const maxTotal = (input && !Array.isArray(input) && input.maxTotal) || 14000;
  const results = [];
  for (const s of spec.slice(0, 40)) {
    let r;
    try { r = await step(s, ctx); } catch (e) { r = {kind: s && s.op, ok: false, text: 'STEP ERR: ' + String(e && e.stack || e).slice(0, 600)}; }
    results.push(r);
    if (stopOnError && r.ok === false) break;
  }
  const header = 'batch: ' + results.length + ' steps in ' + (Date.now() - t0) + 'ms\n';
  const body = results.map((r, i) => '[' + i + '] ' + r.kind + (r.ok === false ? ' FAIL' : '') + ':\n' + r.text).join('\n\n');
  return {ok: results.every(r => r.ok !== false), count: results.length, ms: Date.now() - t0, out: chunkText(header + body, 3400, maxTotal)};
}

module.exports = {run, step};
