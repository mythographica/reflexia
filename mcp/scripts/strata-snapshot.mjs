#!/usr/bin/env node
// Read-only Strata snapshot & status helper via CDP Runtime.evaluate ONLY (never Debugger domain, never pauses her).
// Subcommands:
//   node scripts/strata-snapshot.mjs status   -> prints {"ok":true,"pid":...,"busy":bool,"queueLen":n}
//   node scripts/strata-snapshot.mjs snapshot -> writes snapshot-latest.json + timestamped archive + backup-latest/
// Env: STRATA_CDP_PORT (default 9229), STRATA_HOME (default sibling chat_s), STRATA_SNAPSHOT_DIR (default experiment folder).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MCP_DIR = path.resolve(HERE, '..');
const CDP_PORT = Number(process.env.STRATA_CDP_PORT || 9229);
const STRATA_HOME = process.env.STRATA_HOME || path.resolve(MCP_DIR, '..', '..', 'chat_s');
const OUT_DIR = process.env.STRATA_SNAPSHOT_DIR || path.resolve(MCP_DIR, '..', '..', 'experiments', '2027-01-01-strata-to-mcp-migration');

const STATUS_EXPR = 'JSON.stringify({ ok: true, pid: process.pid, busy: Boolean(globalThis.chatRoom && globalThis.chatRoom.status ? chatRoom.status().busy : false), queueLen: globalThis.chatRoom && globalThis.chatRoom.status ? chatRoom.status().queueLen : 0 })';

// In-page serializer for session: Maps/Sets tagged, functions skipped into manifest, circular-safe, reflexiveBrain handled via native exportGraph():
const SNAPSHOT_EXPR = `(() => {
  const skipped = [];
  const seen = new WeakSet();
  function walk(v, depth, label) {
    if (v === null || v === undefined) return v === undefined ? null : v;
    const t = typeof v;
    if (t === 'number' || t === 'boolean' || t === 'string') return v;
    if (t === 'function') { skipped.totalCount = (skipped.totalCount || 0) + 1; if (skipped.length < 500) skipped.push({ path: label, kind: 'function' }); return undefined; }
    if (t !== 'object') return String(v);
    if (seen.has(v)) { skipped.totalCount = (skipped.totalCount || 0) + 1; if (skipped.length < 500) skipped.push({ path: label, kind: 'circular-ref' }); return '[Circular]'; }
    if (depth > 12) return '[MaxDepth]';
    seen.add(v);
    try {
      if (v instanceof Date) return { __date: v.toISOString() };
      if (v instanceof Map) {
        const entries = [];
        let i = 0;
        for (const [k, val] of v.entries()) {
          const sk = walk(k, depth + 1, label + '.key');
          const sv = walk(val, depth + 1, label + '.mapVal' + i);
          if (sk !== undefined && sv !== undefined) entries.push([sk, sv]);
          if (++i >= 5000) break;
        }
        return { __map: entries };
      }
      if (v instanceof Set) {
        const arr = [];
        let i = 0;
        for (const val of v.values()) { const sv = walk(val, depth + 1, label + '.set' + i); if (sv !== undefined) arr.push(sv); if (++i >= 5000) break; }
        return { __set: arr };
      }
      if (Array.isArray(v)) {
        const out = [];
        for (let i = 0; i < v.length && i < 10000; i++) { const sv = walk(v[i], depth + 1, label + '[' + i + ']'); out.push(sv === undefined ? null : sv); }
        return out;
      }
      const out = {};
      for (const k of Object.keys(v)) {
        if (k === 'reflexiveBrain') continue;
        let sv; try { sv = walk(v[k], depth + 1, label + '.' + k); } catch (e) { sv = undefined; }
        if (sv !== undefined) out[k] = sv;
      }
      return out;
    } finally { seen.delete(v); }
  }
  const s = globalThis.session || {};
  const sessionData = walk(s, 0, 'session') || {};
  let reflexiveGraph = null, reflexiveStats = null, reflexiveRunning = false;
  try {
    const rb = s.reflexiveBrain;
    if (rb && rb.graph && typeof rb.graph.exportGraph === 'function') {
      reflexiveGraph = rb.graph.exportGraph();
      reflexiveStats = rb.stats ? JSON.parse(JSON.stringify(rb.stats)) : null;
      reflexiveRunning = Boolean(rb.running);
    }
  } catch (e) { skipped.push({ path: 'session.reflexiveBrain.exportGraph', kind: 'error: ' + String(e.message || e).slice(0, 120) }); }
  return JSON.stringify({
    version: 1, at: new Date().toISOString(), pid: process.pid,
    sessionData, skipped, skippedTotal: skipped.totalCount || skipped.length,
    reflexiveGraph, reflexiveStats, reflexiveRunning,
    listAll: globalThis.brain && globalThis.brain.listAll ? globalThis.brain.listAll() : null,
    timers: globalThis.tools && globalThis.tools.timers ? globalThis.tools.timers() : [],
    toolsStats: globalThis.tools && globalThis.tools.stats ? globalThis.tools.stats() : null,
  });
})()`;

async function evalOnce(expression, timeoutMs = 15000) {
  const res = await fetch('http://127.0.0.1:' + CDP_PORT + '/json/list', { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error('CDP /json/list HTTP ' + res.status);
  const targets = await res.json();
  const page = targets.find(t => t.type === 'node') || targets[0];
  if (!page) throw new Error('No node target on CDP port ' + CDP_PORT);
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('WS connect failed')); });
  try {
    const msg = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP eval timeout')), timeoutMs);
      ws.onmessage = (ev) => {
        const m = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data));
        if (m.id === 1) { clearTimeout(timer); resolve(m); }
      };
      ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true, timeout: 10000 } }));
    });
    if (msg.error) throw new Error(JSON.stringify(msg.error));
    if (msg.result && msg.result.exceptionDetails) throw new Error('Eval exception: ' + JSON.stringify(msg.result.exceptionDetails).slice(0, 300));
    return msg.result.result.value;
  } finally {
    try { ws.close(); } catch (_) {}
  }
}

const cmd = process.argv[2] || 'status';

if (cmd === 'status') {
  try {
    const val = await evalOnce(STATUS_EXPR, 10000);
    console.log(val);
  } catch (e) {
    console.log(JSON.stringify({ ok: false, error: String(e.message || e) }));
    process.exitCode = 2;
  }
} else if (cmd === 'snapshot') {
  const val = await evalOnce(SNAPSHOT_EXPR, 20000);
  const snap = JSON.parse(val);
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const latestPath = path.join(OUT_DIR, 'snapshot-latest.json');
  const tmp = latestPath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(snap, null, 2), 'utf8');
  fs.renameSync(tmp, latestPath);
  const archiveName = 'snapshot-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json';
  fs.writeFileSync(path.join(OUT_DIR, archiveName), JSON.stringify(snap, null, 2), 'utf8');

  // Back up her on-disk state.json and work/memory before any cutover — never modify originals:
  const backupDir = path.join(OUT_DIR, 'backup-latest');
  fs.rmSync(backupDir, { recursive: true, force: true });
  fs.mkdirSync(backupDir, { recursive: true });
  const stateJson = path.join(STRATA_HOME, 'state.json');
  if (fs.existsSync(stateJson)) fs.copyFileSync(stateJson, path.join(backupDir, 'state.json'));
  const memDir = path.join(STRATA_HOME, 'work', 'memory');
  if (fs.existsSync(memDir)) fs.cpSync(memDir, path.join(backupDir, 'memory'), { recursive: true });

  console.log(JSON.stringify({
    ok: true, pid: snap.pid, snapshotPath: latestPath, archivePath: path.join(OUT_DIR, archiveName), backupDir,
    sessionBytes: fs.statSync(latestPath).size,
    graphExported: Boolean(snap.reflexiveGraph),
    skippedCount: snap.skippedTotal || snap.skipped.length, skippedManifestLength: snap.skipped.length,
    slotsBackedUp: fs.existsSync(path.join(backupDir, 'memory', 'slots')) ? fs.readdirSync(path.join(backupDir, 'memory', 'slots')).filter(f => f.endsWith('.json')).length : 0,
  }));
} else {
  console.error('Usage: strata-snapshot.mjs status|snapshot');
  process.exit(2);
}
