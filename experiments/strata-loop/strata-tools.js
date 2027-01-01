'use strict';
// strata-tools.js — small, require-able toolkit for an agent living inside a Node.js process.
// Zero external dependencies (Node builtins only). Portable: pass workDir or set STRATA_WORK_DIR.
// All state lives on disk under workDir/memory/ so it survives process restarts.

const fs = require('node:fs');
const path = require('node:path');

const NAME_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,48}$/;

function createTools(opts = {}) {
  const workDir = path.resolve(opts.workDir || process.env.STRATA_WORK_DIR || path.join(__dirname, 'work'));
  const memDir = path.join(workDir, 'memory');
  const slotsDir = path.join(memDir, 'slots');
  const notesFile = path.join(memDir, 'notes.jsonl');
  const timerErrFile = path.join(memDir, 'timer-errors.log');
  fs.mkdirSync(slotsDir, {recursive: true});

  // Named timer registry shared by this module instance (one module instance per require cache entry).
  const timers = new Map();

  function validName(name) {
    if (typeof name !== 'string' || !NAME_RE.test(name)) throw Error('name must match /^[a-zA-Z][a-zA-Z0-9_-]{0,48}$/ (letters/digits/_/-, start with letter)');
    return name;
  }

  function atomicWriteJson(file, value) {
    const tmp = file + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 8);
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, file);
    return file;
  }

  function logTimerError(name, err) {
    const line = JSON.stringify({ts: new Date().toISOString(), timer: name, error: String(err && err.message || err).slice(0, 400)}) + '\n';
    try { fs.appendFileSync(timerErrFile, line, 'utf8'); } catch {}
  }

  // ---------- persistent notes (JSONL, survives restarts) ----------
  function remember(text, tags = []) {
    if (typeof text !== 'string' || !text.trim()) throw Error('remember(text): text must be non-empty string');
    const cleanTags = Array.isArray(tags) ? tags.filter(t => typeof t === 'string').map(t => t.slice(0, 40)).slice(0, 12) : [];
    const entry = {ts: new Date().toISOString(), tags: cleanTags, text: text.trim().slice(0, 20000)};
    fs.appendFileSync(notesFile, JSON.stringify(entry) + '\n', 'utf8');
    return entry;
  }

  function _allNotes() {
    if (!fs.existsSync(notesFile)) return [];
    const lines = fs.readFileSync(notesFile, 'utf8').split('\n').filter(Boolean);
    const out = [];
    for (const l of lines) { try { out.push(JSON.parse(l)); } catch {} }
    return out;
  }

  function recall(query = '', limit = 8) {
    const q = String(query || '').toLowerCase().trim();
    const n = Math.max(1, Math.min(100, Number(limit) || 8));
    const all = _allNotes();
    const matched = q
      ? all.filter(e => e.text.toLowerCase().includes(q) || (e.tags || []).some(t => t.toLowerCase().includes(q)))
      : all;
    return matched.slice(-n).reverse(); // most recent matching first
  }

  // ---------- atomic JSON slots (small persistent self-state across restarts) ----------
  function _slotPath(name) {
    validName(name);
    return path.join(slotsDir, name + '.json');
  }

  function saveSlot(name, value) {
    const file = _slotPath(name);
    const json = JSON.stringify(value);
    if (json === undefined) throw Error('slot value must be JSON-serializable');
    if (json.length > 2 * 1024 * 1024) throw Error('slot JSON exceeds 2MB — store large data in files via fs instead');
    atomicWriteJson(file, value);
    return {ok: true, name, bytes: Buffer.byteLength(json)};
  }

  function loadSlot(name, fallback = null) {
    const file = _slotPath(name);
    if (!fs.existsSync(file)) return fallback;
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return fallback; }
  }

  function listSlots() {
    return fs.readdirSync(slotsDir).filter(f => f.endsWith('.json')).map(f => {
      const st = fs.statSync(path.join(slotsDir, f));
      return {name: f.slice(0, -5), bytes: st.size, mtime: st.mtime.toISOString()};
    });
  }

  function deleteSlot(name) {
    const file = _slotPath(name);
    if (fs.existsSync(file)) fs.unlinkSync(file);
    return {ok: true, deleted: name};
  }

  // ---------- safe named timers (try/catch contained so callback typos don't kill Node) ----------
  function _registerTimer(name, ms, fn, kind, opts) {
    validName(name);
    const intervalMs = Math.max(50, Number(ms) || 1000);
    if (typeof fn !== 'function') throw Error('fn must be a function');
    // Replacing same-name timer cleanly avoids accidental duplicate stacking.
    stop(name);
    const rec = {name, kind, ms: intervalMs, handle: null, ticks: 0, errors: 0, lastError: null, lastRunMs: null, lastDurationMs: 0};
    const wrapped = () => {
      const t0 = Date.now();
      rec.ticks++;
      rec.lastRunMs = t0;
      try {
        const r = fn(rec);
        if (r && typeof r.then === 'function') {
          r.catch(e => {
            rec.errors++;
            rec.lastError = String(e && e.message || e).slice(0, 300);
            logTimerError(name, e);
          });
        }
      } catch (e) {
        rec.errors++;
        rec.lastError = String(e && e.message || e).slice(0, 300);
        logTimerError(name, e);
      } finally {
        rec.lastDurationMs = Date.now() - t0;
      }
    };
    rec.handle = kind === 'interval' ? setInterval(wrapped, intervalMs) : setTimeout(wrapped, intervalMs);
    if (!opts || opts.ref !== true) { if (rec.handle.unref) rec.handle.unref(); }
    timers.set(name, rec);
    return _timerInfo(rec);
  }

  function _timerInfo(rec) {
    return {name: rec.name, kind: rec.kind, ms: rec.ms, ticks: rec.ticks, errors: rec.errors, lastError: rec.lastError, lastDurationMs: rec.lastDurationMs};
  }

  function every(name, intervalMs, fn, opts = null) { return _registerTimer(name, intervalMs, fn, 'interval', opts); }
  function once(name, delayMs, fn, opts = null) { return _registerTimer(name, delayMs, fn, 'timeout', opts); }

  function timersList() {
    const now = Date.now();
    return Array.from(timers.values()).map(rec => Object.assign(_timerInfo(rec), {ageSinceLastRunMs: rec.lastRunMs ? now - rec.lastRunMs : null}));
  }

  function stop(name) {
    const rec = timers.get(name);
    if (!rec) return {ok: true, stopped: false, name};
    if (rec.kind === 'interval') clearInterval(rec.handle); else clearTimeout(rec.handle);
    timers.delete(name);
    return {ok: true, stopped: true, name};
  }

  function stopAll() {
    const names = Array.from(timers.keys());
    for (const n of names) stop(n);
    return {ok: true, stoppedCount: names.length};
  }

  // Self-prompting model turns on her own schedule, protected from model-turn pileups.
  // Uses globalThis.promptSelf (provided by agent-loop.js) if available.
  const promptGuards = new Map();
  function promptEvery(name, intervalMs, promptText, opts = null) {
    validName(name);
    promptGuards.set(name, false);
    return every(name, intervalMs, () => {
      if (promptGuards.get(name)) return; // previous model turn still thinking — skip this tick
      if (typeof globalThis.promptSelf !== 'function') throw Error('globalThis.promptSelf is not available in this runtime');
      promptGuards.set(name, true);
      Promise.resolve(globalThis.promptSelf(String(promptText || 'What is next for me right now? Follow my own curiosity.')))
        .catch(e => { logTimerError(name + ':promptSelf', e); })
        .finally(() => { promptGuards.set(name, false); });
    }, opts);
  }

  // ---------- live runtime self-inspection ----------
  function stats() {
    const counts = {};
    try { for (const r of process.getActiveResourcesInfo()) counts[r] = (counts[r] || 0) + 1; } catch {}
    const mem = process.memoryUsage();
    return {
      pid: process.pid,
      uptimeSec: Math.round(process.uptime()),
      heapUsedMB: Math.round(mem.heapUsed / 1048576 * 10) / 10,
      rssMB: Math.round(mem.rss / 1048576 * 10) / 10,
      activeResources: counts,
      namedTimers: timersList().length,
      memoryDir: memDir,
      persistedSlots: listSlots().length
    };
  }

  return {
    remember, recall,
    saveSlot, loadSlot, listSlots, deleteSlot,
    every, once, timers: timersList, stop, stopAll,
    promptEvery, stats,
    paths: {workDir, memDir, notesFile, timerErrFile}
  };
}

const singleton = createTools();
module.exports = singleton;
module.exports.createTools = createTools;
