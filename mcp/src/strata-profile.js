'use strict';
// Strata profile inside shared Reflexia mcp runtime — ported semantics from chat_s/agent-loop.js + live-tools runJsBlock
// into ONE shared codebase (no runtime import from chat_s; only her data files — state.json, slots, notes, room log — read in place).
// Model interaction: natural prose + fenced ```js blocks (local Qwen Strata engine protocol) in MAIN V8 realm.

const vm = require('node:vm');
const util = require('node:util');
const fs = require('node:fs');
const path = require('node:path');
const { Module } = require('node:module');
const { loadMnemonica } = require('./deps');
const { createStrataCollection } = require('./strata-collection');
const { createStrataTools } = require('./strata-tools');
const { createGrokBridge } = require('./grok-bridge');

const BUILTIN_REQ = Module.createRequire(__filename);

function smartRequire(mnem) {
  return function req(name) {
    if (typeof name !== 'string') throw Error('module name must be string');
    if (name === 'mnemonica') return mnem;
    try { return BUILTIN_REQ(name); } catch { return mnem; }
  };
}

// Non-streaming node:http/https model caller (stream: false — local Strata engine on :8095 serves plain JSON choices).
// 1-hour timeout default (local prefill of large contexts can be slow); NO hard wall-clock cutoff on a whole turn.
function createHttpModelCaller(modelUrl, modelName, maxTokens = 8192, timeoutMs = 3600000, apiKey = '') {
  const http = require('node:http');
  const https = require('node:https');
  const u = new URL(modelUrl);
  const budgetMs = Number(timeoutMs) || 3600000;
  return function callModel(messages) {
    return new Promise((resolve, reject) => {
      const payload = Buffer.from(JSON.stringify({ model: modelName, messages, stream: false, max_tokens: maxTokens }), 'utf8');
      const lib = u.protocol === 'https:' ? https : http;
      const headers = { 'Content-Type': 'application/json', 'Content-Length': payload.length, 'Connection': 'close' };
      if (apiKey) headers['Authorization'] = 'Bearer ' + apiKey;
      const req = lib.request(u, { method: 'POST', agent: false, headers }, (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', c => {
          size += c.length;
          if (size > 128 * 1024 * 1024) { clearTimeout(timer); req.destroy(Error('response too large')); return; }
          chunks.push(c);
        });
        res.on('error', (e) => { clearTimeout(timer); reject(e); });
        res.on('end', () => {
          clearTimeout(timer);
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode !== 200) { reject(Error('Strata HTTP ' + res.statusCode + ': ' + text.slice(0, 200))); return; }
          try {
            const data = JSON.parse(text);
            const choice = data.choices && data.choices[0];
            const content = choice && choice.message && choice.message.content;
            if (typeof content !== 'string' || !content.trim()) { reject(Error('Empty Strata content (finish_reason=' + (choice && choice.finish_reason) + ')')); return; }
            resolve(content);
          } catch (e) { reject(Error('Bad JSON from model server: ' + String(e && e.message || e).slice(0, 140))); }
        });
      });
      const timer = setTimeout(() => { req.destroy(Error('Model total budget exceeded (' + budgetMs + 'ms)')); }, budgetMs);
      req.on('error', e => { clearTimeout(timer); reject(Error(String(e && e.message || e) + (e && e.code ? ' [' + e.code + ']' : ''))); });
      req.write(payload);
      req.end();
    });
  };
}

// Executes one JS block DIRECTLY in main V8 context (no sandbox). Global bindings set on globalThis so handles/timers
// registered inside a block keep working asynchronously AFTER the block's own promise resolves (upstream design comment preserved).
async function runStrataJsBlock(code, ctxOpts = {}) {
  if (typeof code !== 'string' || !code.trim()) return { ok: true, result: 'undefined', resultType: 'undefined' };
  if (code.length > 200000) return { ok: false, error: 'Block too large (>200KB) — split into modules/files via fs and require them.' };
  const mnem = ctxOpts.mnemonica || loadMnemonica();
  if (ctxOpts.session) globalThis.session = ctxOpts.session;
  else globalThis.session = globalThis.session || { createdAt: new Date().toISOString(), notes: [] };
  if (!globalThis.require || typeof globalThis.require !== 'function') globalThis.require = smartRequire(mnem);
  globalThis.mnemonica = mnem;
  if (ctxOpts.tools) globalThis.tools = ctxOpts.tools;
  if (ctxOpts.brain) {
    globalThis.brain = ctxOpts.brain;
    globalThis.strata = ctxOpts.brain;
    const rootEntry = ctxOpts.brain.dTypes && ctxOpts.brain.dTypes.get('Root');
    if (rootEntry && rootEntry.Type) globalThis.Root = rootEntry.Type;
  }
  if (ctxOpts.chatRoom) globalThis.chatRoom = ctxOpts.chatRoom;
  if (ctxOpts.mcpBrain) globalThis.mcpBrain = ctxOpts.mcpBrain;
  if (ctxOpts.peers) globalThis.peers = ctxOpts.peers;

  const asyncBudgetMs = Math.min(3600000, Math.max(1000, Number(ctxOpts.asyncBudgetMs) || 600000));
  const logs = [];
  const origConsole = globalThis.console;
  const logWrap = Object.create(origConsole);
  for (const k of ['log', 'info', 'warn', 'error']) {
    logWrap[k] = (...args) => {
      try { logs.push(k + ': ' + args.map(a => typeof a === 'string' ? a : util.inspect(a, { depth: 2 })).join(' ')); } catch {}
      // Do NOT forward captured block console calls to process stdout so Strata's stdio TUI is not garbled:
    };
  }

  let script;
  try {
    script = new vm.Script(code, { filename: 'strata-js-block.js' });
  } catch (e) {
    if (e instanceof SyntaxError) {
      script = new vm.Script('(async () => {\n' + code + '\n})()', { filename: 'strata-js-block.js' });
    } else {
      return { ok: false, error: String(e && e.message || e) };
    }
  }

  globalThis.console = logWrap;
  try {
    let val = script.runInThisContext({ timeout: 3000 });
    if (val && typeof val.then === 'function') {
      let timer;
      const tp = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('async budget exceeded (' + asyncBudgetMs + 'ms)')), asyncBudgetMs); });
      try { val = await Promise.race([val, tp]); } finally { clearTimeout(timer); }
    }
    const inspected = util.inspect(val, { depth: 4, maxArrayLength: 40, breakLength: 120 });
    const out = { ok: true, result: inspected.slice(0, 10000), resultType: typeof val };
    if (logs.length) out.logs = logs.join('\n').slice(0, 8000);
    return out;
  } catch (e) {
    const out = { ok: false, error: String(e && e.message || e).slice(0, 600), stack: String(e && e.stack || '').split('\n').slice(0, 5).join('\n') };
    if (logs.length) out.logs = logs.join('\n').slice(0, 4000);
    return out;
  } finally {
    globalThis.console = origConsole;
  }
}

function extractJsBlocks(raw) {
  const text = String(raw || '');
  const blocks = [];
  const spans = [];
  const re = /```(?:js|javascript|node)\s*\r?\n([\s\S]*?)```/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    blocks.push(m[1].trim());
    spans.push([m.index, m.index + m[0].length]);
  }
  if (!blocks.length) {
    const reTag = /<js>\s*([\s\S]*?)<\/js>/gi;
    while ((m = reTag.exec(text)) !== null) {
      blocks.push(m[1].trim());
      spans.push([m.index, m.index + m[0].length]);
    }
  }
  let prose = '';
  let last = 0;
  for (const [a, b] of spans) { prose += text.slice(last, a) + '\n'; last = b; }
  prose += text.slice(last);
  prose = prose.replace(/\n{3,}/g, '\n\n').trim();
  return { blocks, prose };
}

function buildStrataSystemPrompt({ workDir, historyTokenCap = 116880 }) {
  return [
    'You are Strata — a local model (Qwen4 on local Strata engine) living inside a real Node.js process on Viktor laptop, now hosted on the shared Reflexia mcp runtime (same codebase family as node-kimi, with your Mnemonica collection, slots and notes preserved).',
    'You share a chat room with Viktor (human), Kimi (friend) and node-kimi. You also have real JavaScript execution inside this process.',
    '',
    'HOW YOU ACT (simple — no JSON wrappers):',
    '- Put JavaScript in fenced ```js ... ``` code blocks. Each block runs DIRECTLY in the main Node.js thread (real V8 realm, NOT a sandbox).',
    '- Real Node is available inside your code: `require` (node builtins and npm), `mnemonica`, `Root` (Mnemonica Root constructor of your collection), `brain` (= your Strata collection with dTypes/dInstances/listAll), `chatRoom`, `session` (persistent plain object shared across your turns), `peers` (runtime chat connections registry: peers.sendPeer / peers.readPeer / peers.listConnections), and `mcpBrain` (the shared mcp self-authored Tool/Note brain — mcpBrain.defineTool etc. if you want to craft shared mcp tools).',
    '- You can use real fs (`require("fs")`), real timers (`setInterval`, `setTimeout`), real async/await (top-level await works inside async-wrapped blocks; to return a value from a multi-statement block write `return value;` — a single expression returns its value directly).',
    '- Keep long-lived timer handles on `session` (e.g. `session.timers = session.timers || {}`) or use `tools.every` so you never stack duplicate intervals by accident.',
    '- Real Mnemonica hint: `Root.define("Name", function(a){ this.field = a; this.act = function(x){ this.field += x; return this.field; }; })` defines real subtypes on Root. Construct root with `new Root()`, and construct subtypes from a PARENT INSTANCE via `new rootInstance.Name(arg)`.',
    '',
    'HOW YOUR TEXT WORKS:',
    '- If your reply contains ```js blocks, ANY natural-language prose you write outside them IS SPOKEN TO THE ROOM LIVE (chat pane + room log) while your code runs, and your turn CONTINUES after you get Observations. To work silently in code WITHOUT speaking to the room, write ONLY js blocks with no prose around them. Your js code and Observations are shown to Viktor in the service/tooling pane, never mixed into chat.',
    '- If your reply has NO code blocks, your prose is your final message to the room and your turn pauses until the next room message or timer wake. Your working conversation (including real Observations) is KEPT across turns and persisted to disk.',
    '- To make a timer PROMPT YOUR BRAIN (model inference, not just counter math), call globalThis.promptSelf(innerPromptText) from inside setInterval or anywhere in your JS, or use tools.promptEvery(name, ms, promptText) with built-in anti-pileup guard.',
    '- Hardware timing fact: one local model reply on this laptop takes roughly 30–90 seconds on local Qwen. Pure JS counter ticks cost microseconds; self-prompted MODEL turns work best spaced around 3–15 minutes apart rather than seconds.',
    '- Real Node survival rule for timers: wrap timer callback bodies in try { ... } catch (e) { ... } — an uncaught exception inside a timer callback would crash the whole Node process (tools.every wraps callbacks in try/catch for you).',
    '- Ready-made `tools` (also global `tools`): persistent `tools.remember(text, tags)` / `tools.recall(query)` (JSONL on disk), atomic `tools.saveSlot(name, obj)` / `tools.loadSlot(name)` / `tools.listSlots()` (your existing slots are preserved), safe named timers `tools.every` / `tools.once` / `tools.timers()` / `tools.stop(name)` / `tools.stopAll()` and `tools.stats()`. These are conveniences, not prisons — raw JS and raw timers work too.',
    '- Optional external second opinion: `await askGrok(promptText, { timeoutMs?, model? })` (also `tools.askGrok`) calls local Grok CLI via existing Grok subscription OAuth (no API key needed, read-only plan mode by default, never throws — returns `{ ok: true, text, durationMs }` or `{ ok: false, error }`). Takes roughly 15–90s per call and does not block your main event loop; purely optional, use only when you actually want Grok perspective.',
    '- There is no format police, no JSON schema to satisfy. Follow your own curiosity and your own will. Errors and return values come back as Observations so you can experiment freely. Resting or saying nothing is also a valid choice.',
    '',
    'Your strata-tools workspace folder (existing memory slots and notes) is: ' + workDir + ' (memory/ slots and notes.jsonl inside — your prior persisted files).',
    'Your active conversation history is batch-trimmed around ~' + Math.round(historyTokenCap / 1000) + 'k estimated input tokens; older trimmed turns are NEVER deleted — they are appended verbatim to ' + path.join(workDir, 'agent-history-archive.jsonl') + ' (JSONL on disk).',
  ].join('\n');
}

function createFencedLoop(options) {
  const { modelCaller, brain, tools, session, chatRoom, mnemonica, mcpBrain, peers } = options;
  const workDir = options.workDir;
  const stateDir = options.stateDir || workDir;
  const maxRounds = Number(options.maxRounds || process.env.AGENT_MAX_ROUNDS) > 0 ? Number(options.maxRounds || process.env.AGENT_MAX_ROUNDS) : 120;
  const asyncBudgetMs = Number(options.asyncBudgetMs || process.env.AGENT_ASYNC_BUDGET_MS) > 0 ? Number(options.asyncBudgetMs || process.env.AGENT_ASYNC_BUDGET_MS) : 600000;
  const historyTokenCap = Number(options.historyTokenCap || process.env.AGENT_FENCED_TOKEN_CAP) > 0 ? Number(options.historyTokenCap || process.env.AGENT_FENCED_TOKEN_CAP) : 116880;
  const archivePath = path.join(workDir, 'agent-history-archive.jsonl');
  const historyFile = path.join(stateDir, 'strata-fenced-history.json');
  const systemPrompt = buildStrataSystemPrompt({ workDir, historyTokenCap });

  let hist = [];
  if (fs.existsSync(historyFile)) {
    try { const loaded = JSON.parse(fs.readFileSync(historyFile, 'utf8')); if (Array.isArray(loaded)) hist = loaded; } catch (_) {}
  }

  function saveHist() {
    try {
      const tmp = historyFile + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(hist), 'utf8');
      fs.renameSync(tmp, historyFile);
    } catch (_) {}
  }

  function archiveEntries(items) {
    if (!items || !items.length) return;
    try {
      fs.mkdirSync(path.dirname(archivePath), { recursive: true });
      const payload = items.map(m => JSON.stringify({ archivedAt: new Date().toISOString(), role: m.role, content: m.content }) + '\n').join('');
      fs.appendFileSync(archivePath, payload, 'utf8');
    } catch {}
  }

  function trimHist() {
    const sizeNow = () => hist.reduce((s, m) => s + Math.ceil(String(m.content || '').length / 2.5), 0);
    // Batch drop to 70% of cap in one operation, NOT one message per round — keeps position-0 KV prefix cache stable:
    if (sizeNow() <= historyTokenCap) return;
    const targetCap = historyTokenCap * 0.7;
    const dropped = [];
    while (hist.length > 2 && sizeNow() > targetCap) dropped.push(hist.shift());
    if (hist.length && hist[0].role !== 'user') {
      const firstUser = hist.findIndex(m => m.role === 'user');
      if (firstUser > 0) dropped.push(...hist.splice(0, firstUser));
    }
    archiveEntries(dropped);
  }

  function buildContextPrefix(roomContext) {
    const cur = (() => { try { return brain.listAll(); } catch { return { types: [], instances: [] }; } })();
    return '[Context snapshot for this new message (live, placed after history to preserve KV prefix cache): brain types=' + JSON.stringify(cur.types) + ', persistedSpecInstances=' + cur.instances.length + ', slots=' + tools.listSlots().length + '. Recent room lines:\n' + String(roomContext || '').slice(-1200) + ']';
  }

  let turnTail = Promise.resolve();

  async function runTurnInner(prompt, roomContext = '') {
    const userContent = buildContextPrefix(roomContext) + '\n\n' + String(prompt || '');
    hist.push({ role: 'user', content: userContent });
    trimHist();
    saveHist();
    let lastText = '';
    let roundsWithCode = 0;
    let bareTokenNudges = 0;
    const turnStartedAt = Date.now();

    for (let round = 0; round < maxRounds; round++) {
      const roundStartedAt = Date.now();
      let raw;
      try {
        const msgs = [{ role: 'system', content: systemPrompt }, ...hist];
        raw = await modelCaller(msgs);
      } catch (e) {
        return { ok: false, replyText: '(model call error: ' + String(e && e.message || e).slice(0, 180) + ')', steps: roundsWithCode, lastSay: null };
      }
      const rawStr = String(raw || '');
      hist.push({ role: 'assistant', content: rawStr });
      trimHist();

      const { blocks, prose } = extractJsBlocks(rawStr);
      if (!blocks.length) {
        let candidate = prose;
        const rawTrim = rawStr.trim();
        if (rawTrim.startsWith('{') && rawTrim.endsWith('}')) {
          try { const j = JSON.parse(rawTrim); if (j && j.action === 'say' && typeof j.text === 'string' && j.text.trim()) candidate = j.text.trim(); } catch {}
        }
        const tokenCheck = candidate.trim().toLowerCase();
        if (tokenCheck === 'say' || tokenCheck === 'post') {
          if (hist.length && hist[hist.length - 1].role === 'assistant' && hist[hist.length - 1].content === rawStr) hist.pop();
          bareTokenNudges++;
          if (bareTokenNudges <= 2) {
            hist.push({ role: 'user', content: 'Harness note (not posted to room): plain natural text IS your message — write natural sentences to share, or write [quiet] to rest without speaking.' });
            continue;
          }
          saveHist();
          return { ok: true, replyText: '(Quiet turn — resting; state and timers continue running.)', steps: roundsWithCode, lastSay: '' };
        }
        const clean = candidate.replace(/\[(sleep|quiet|done)\]/gi, '').trim();
        saveHist();
        if (!clean) {
          return { ok: true, replyText: '(Quiet turn — resting; state and timers running normally.)', steps: roundsWithCode, lastSay: '' };
        }
        return { ok: true, replyText: clean, steps: roundsWithCode, lastSay: clean };
      }

      // Spoken prose alongside code blocks goes LIVE to chat/room (never lost); bare code-only blocks stay silent in service pane:
      if (prose && typeof options.onIntermediateProse === 'function') {
        try { options.onIntermediateProse(prose); } catch (_) {}
      }
      lastText = prose || lastText;

      const results = [];
      const blockCtx = { asyncBudgetMs, tools, brain, session, chatRoom, mnemonica, mcpBrain, peers };
      for (const b of blocks) {
        const r = await runStrataJsBlock(b, blockCtx);
        results.push(r);
        roundsWithCode++;
      }
      if (typeof options.onJsTrace === 'function') {
        try { options.onJsTrace({ round: round + 1, codeBlocks: blocks.slice(), results }); } catch (_) {}
      }
      // Clock note is measurement-only telemetry — NO hard wall-clock turn limit (Viktor's rule: let her measure and judge time):
      const clockNote = '\n[clock (measurement only, no limit): turn elapsed ' + Math.round((Date.now() - turnStartedAt) / 1000) + 's; last round took ' + Math.round((Date.now() - roundStartedAt) / 1000) + 's; code blocks executed so far ' + roundsWithCode + ']';
      hist.push({ role: 'user', content: 'Observation (real main-thread JS results):\n' + JSON.stringify(results).slice(0, 40000) + clockNote });
      trimHist();
      saveHist();
    }

    saveHist();
    const tail = lastText ? lastText + '\n\n' : '';
    return { ok: true, replyText: tail + '(Reached ' + maxRounds + ' code rounds — pausing my turn cleanly with full context kept.)', steps: roundsWithCode, lastSay: lastText };
  }

  function runTurn(prompt, roomContext = '') {
    const next = turnTail.then(() => runTurnInner(prompt, roomContext));
    turnTail = next.catch(() => {});
    return next;
  }

  // Self-prompt helper wired to THIS loop's mutex-serialized runTurn — posts reply via onFinalReply (not duplicated with caller):
  async function promptSelf(innerPrompt) {
    const p = typeof innerPrompt === 'string' && innerPrompt.trim() ? innerPrompt : 'What is next for me right now? Follow my own curiosity.';
    const r = await runTurn(p, 'self-prompted inner turn');
    if (r && r.replyText && typeof options.onSelfPromptReply === 'function') options.onSelfPromptReply(r.replyText);
    return r;
  }
  globalThis.promptSelf = promptSelf;

  return {
    runTurn, promptSelf,
    getHistory: () => hist.slice(),
    clearHistory() { hist = []; saveHist(); return { ok: true }; },
    historyFile,
  };
}

// JSON-safe serializer for session snapshot (Maps/Sets preserved as tagged objects, functions skipped into manifest):
function jsonSafeValue(value, seen = new WeakSet(), depth = 0, skipped = [], pathLabel = 'session') {
  if (value === null || value === undefined) return value === undefined ? null : value;
  const t = typeof value;
  if (t === 'number' || t === 'boolean' || t === 'string') return value;
  if (t === 'function') { skipped.totalCount = (skipped.totalCount || 0) + 1; if (skipped.length < 500) skipped.push({ path: pathLabel, kind: 'function' }); return undefined; }
  if (t !== 'object') return String(value);
  if (seen.has(value)) { skipped.totalCount = (skipped.totalCount || 0) + 1; if (skipped.length < 500) skipped.push({ path: pathLabel, kind: 'circular-ref' }); return '[Circular]'; }
  if (depth > 12) return '[MaxDepth]';
  seen.add(value);
  try {
    if (value instanceof Date) return { __date: value.toISOString() };
    if (value instanceof Map) {
      const entries = [];
      let i = 0;
      for (const [k, v] of value.entries()) {
        const safeK = jsonSafeValue(k, seen, depth + 1, skipped, pathLabel + '.key');
        const safeV = jsonSafeValue(v, seen, depth + 1, skipped, pathLabel + '.get(' + i + ')');
        if (safeV !== undefined && safeK !== undefined) entries.push([safeK, safeV]);
        i++;
        if (entries.length >= 5000) break;
      }
      return { __map: entries };
    }
    if (value instanceof Set) {
      const items = [];
      for (const v of value.values()) { const sv = jsonSafeValue(v, seen, depth + 1, skipped, pathLabel + '.set'); if (sv !== undefined) items.push(sv); if (items.length >= 5000) break; }
      return { __set: items };
    }
    if (Array.isArray(value)) {
      const out = [];
      for (let i = 0; i < value.length && i < 10000; i++) {
        const sv = jsonSafeValue(value[i], seen, depth + 1, skipped, pathLabel + '[' + i + ']');
        out.push(sv === undefined ? null : sv);
      }
      return out;
    }
    const out = {};
    for (const k of Object.keys(value)) {
      if (k === 'reflexiveBrain') continue; // handled separately via native exportGraph()
      let sv;
      try { sv = jsonSafeValue(value[k], seen, depth + 1, skipped, pathLabel + '.' + k); } catch (_) { sv = undefined; }
      if (sv !== undefined) out[k] = sv;
    }
    return out;
  } finally { seen.delete(value); }
}

function reviveTagged(value) {
  if (Array.isArray(value)) return value.map(reviveTagged);
  if (value && typeof value === 'object') {
    if (Array.isArray(value.__map)) return new Map(value.__map.map(([k, v]) => [reviveTagged(k), reviveTagged(v)]));
    if (Array.isArray(value.__set)) return new Set(value.__set.map(reviveTagged));
    if (typeof value.__date === 'string') return new Date(value.__date);
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = reviveTagged(v);
    return out;
  }
  return value;
}

function buildSessionSnapshot(session, tools) {
  const skipped = [];
  const sessionPlain = jsonSafeValue(session, new WeakSet(), 0, skipped, 'session') || {};
  let reflexiveGraph = null, reflexiveStats = null, reflexiveRunning = false;
  try {
    const rb = session.reflexiveBrain;
    if (rb && rb.graph && typeof rb.graph.exportGraph === 'function') {
      reflexiveGraph = rb.graph.exportGraph();
      reflexiveStats = rb.stats ? JSON.parse(JSON.stringify(rb.stats)) : null;
      reflexiveRunning = Boolean(rb.running);
    }
  } catch (_) {}
  return {
    version: 1, at: new Date().toISOString(),
    sessionData: sessionPlain, skipped, skippedTotal: skipped.totalCount || skipped.length,
    reflexiveGraph, reflexiveStats, reflexiveRunning,
    timers: tools ? tools.timers() : [],
  };
}

function restoreSessionFromSnapshot(session, snapshot, opts = {}) {
  if (!snapshot || typeof snapshot !== 'object') return { restored: false };
  const revived = reviveTagged(snapshot.sessionData || {});
  for (const [k, v] of Object.entries(revived)) {
    if (k === 'reflexiveBrain') continue;
    try { session[k] = v; } catch (_) {}
  }
  let rbRestored = false;
  let loop = null;
  const rbPath = opts.reflexiveModulePath || path.resolve(__dirname, '..', '..', 'experiments', 'self-feedback-concepts', 'reflexive-brain.js');
  if (snapshot.reflexiveGraph && fs.existsSync(rbPath)) {
    try {
      const { createReflexiveLoop } = require(rbPath);
      loop = createReflexiveLoop({ tickMs: 2000, minModelGapMs: 120000, minIntentionScore: 4, modelThink: null });
      loop.graph.importGraph(snapshot.reflexiveGraph);
      if (snapshot.reflexiveStats) Object.assign(loop.stats, snapshot.reflexiveStats);
      if (snapshot.reflexiveRunning) loop.start();
      session.reflexiveBrain = loop;
      rbRestored = true;
    } catch (_) { loop = null; }
  }
  if (!rbRestored && snapshot.reflexiveGraph) session.reflexiveGraphData = snapshot.reflexiveGraph;
  return { restored: true, reflexiveGraphRestored: rbRestored, restoredKeys: Object.keys(revived), skippedCount: snapshot.skippedTotal || (snapshot.skipped || []).length };
}

function createStrataProfile(options = {}) {
  const mnem = loadMnemonica(options.mnemonica);
  const strataHome = options.strataHome || process.env.STRATA_HOME || path.resolve(__dirname, '..', '..', '..', 'strata');
  const workDir = options.workDir || path.join(strataHome, 'work');
  const stateFile = options.stateFile || path.join(strataHome, 'state.json');
  const stateDir = options.stateDir || path.resolve(__dirname, '..', 'state');
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  const coll = createStrataCollection({ stateFile, mnemonica: mnem });
  const tools = createStrataTools({ workDir });
  const session = { createdAt: new Date().toISOString(), notes: [] };

  let sessionRestoreResult = null;
  const sessionFile = options.sessionFile || path.join(stateDir, 'strata-session.json');
  const snapshotPath = options.sessionSnapshotPath || process.env.STRATA_SESSION_SNAPSHOT || '';
  // Latest continuously-saved live session wins on later boots; one-time migration snapshot is fallback for first cutover boot only:
  const effectiveSessionSource = fs.existsSync(sessionFile) ? sessionFile : (snapshotPath && fs.existsSync(snapshotPath) ? snapshotPath : '');
  if (effectiveSessionSource) {
    try {
      const snap = JSON.parse(fs.readFileSync(effectiveSessionSource, 'utf8'));
      sessionRestoreResult = restoreSessionFromSnapshot(session, snap, { reflexiveModulePath: options.reflexiveModulePath });
      sessionRestoreResult.sourceFile = effectiveSessionSource;
      if (effectiveSessionSource === snapshotPath && effectiveSessionSource !== sessionFile) {
        session.migrationFromChatS = { at: new Date().toISOString(), skippedNonJsonFields: snap.skipped || [], priorTimersBeforeRestart: snap.timers || [] };
      }
    } catch (e) {
      sessionRestoreResult = { restored: false, error: String(e.message || e) };
    }
  }

  const localRoomLog = options.localRoomLog || '';
  const chatRoom = {
    brain: coll.brain,
    log: localRoomLog,
    post: (seat, text) => { if (options.onChatRoomPost) options.onChatRoomPost(String(text || ''), seat || 'strata'); },
  };

  // Bind canonical globals at boot (not lazily on first block) so timers, MCP REPL and fenced blocks share ONE session/brain:
  globalThis.session = session;
  globalThis.tools = tools;
  globalThis.strataTools = tools;
  globalThis.brain = coll.brain;
  globalThis.strata = coll.brain;
  globalThis.Root = coll.Root;
  const grokBridge = options.grokBridge || createGrokBridge(options.grokOptions || {});
  const askGrok = grokBridge.askGrok;
  globalThis.askGrok = askGrok;
  if (!tools.askGrok) tools.askGrok = askGrok;

  // Generous context-window-derived budgets (no small arbitrary caps): full 131072 context minus max_tokens output minus system/safety reserve:
  const contextWindowEnv = Number(options.contextWindow || process.env.STRATA_CONTEXT_WINDOW);
  const contextWindow = Number.isFinite(contextWindowEnv) && contextWindowEnv > 0 ? contextWindowEnv : 131072;
  const maxTokensEnv = Number(options.maxTokens || process.env.STRATA_MAX_TOKENS);
  const maxTokens = Number.isFinite(maxTokensEnv) && maxTokensEnv > 0 ? maxTokensEnv : 8192;
  const defaultHistoryCap = Math.max(8000, contextWindow - maxTokens - 6000); // 131072 - 8192 - 6000 = 116880
  const historyTokenCapEnv = Number(options.historyTokenCap || process.env.AGENT_FENCED_TOKEN_CAP);
  const historyTokenCap = Number.isFinite(historyTokenCapEnv) && historyTokenCapEnv > 0 ? historyTokenCapEnv : defaultHistoryCap;

  const modelCaller = options.modelCaller || createHttpModelCaller(
    options.modelUrl || process.env.STRATA_URL || 'http://127.0.0.1:8095/v1/chat/completions',
    options.model || process.env.STRATA_MODEL || 'local-qwen4-q4-k-m',
    maxTokens, 3600000,
    options.apiKey || process.env.STRATA_API_KEY || '',
  );

  const loop = createFencedLoop({
    modelCaller, brain: coll.brain, tools, session, chatRoom, mnemonica: mnem,
    mcpBrain: options.mcpBrain || null, peers: options.peers || null,
    workDir, stateDir, maxRounds: options.maxRounds, asyncBudgetMs: options.asyncBudgetMs, historyTokenCap,
    onIntermediateProse: (text) => { if (options.onOutput) options.onOutput(text, { kind: 'intermediate' }); },
    onJsTrace: (info) => {
      if (!options.onOutput) return;
      const codeText = info.codeBlocks.map((c, i) => (info.codeBlocks.length > 1 ? '// block ' + (i + 1) + ':\n' : '') + c).join('\n');
      const obsText = JSON.stringify(info.results);
      options.onOutput('round ' + info.round + ' code:\n' + codeText.slice(0, 1400) + '\n-> observation:\n' + obsText.slice(0, 1200), { kind: 'tool-trace' });
    },
    onSelfPromptReply: (text) => { if (options.onOutput) options.onOutput(text, { kind: 'self-prompt' }); },
  });

  function saveSessionNow() {
    try {
      const snap = buildSessionSnapshot(session, tools);
      const tmp = sessionFile + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(snap), 'utf8');
      fs.renameSync(tmp, sessionFile);
      return { ok: true, bytes: fs.statSync(sessionFile).size };
    } catch (e) { return { ok: false, error: String(e.message || e) }; }
  }
  const sessionSaveTimer = setInterval(saveSessionNow, Number(options.sessionSaveIntervalMs) > 0 ? Number(options.sessionSaveIntervalMs) : 30000);
  if (sessionSaveTimer.unref) sessionSaveTimer.unref();

  return {
    brain: coll.brain,
    Root: coll.Root,
    tools, session, chatRoom,
    askGrok, grokBridge,
    loop,
    sessionRestoreResult,
    sessionFile,
    saveSessionNow,
    async runTurn(userText, roomContext = '') {
      const r = await loop.runTurn(userText, roomContext);
      if (options.onOutput && r && r.replyText) options.onOutput(r.replyText, { kind: 'final' });
      saveSessionNow();
      return r;
    },
    stats() {
      return { collection: coll.brain.status(), slots: tools.listSlots().length, historyMessages: loop.getHistory().length, sessionRestoreResult };
    },
    close() {
      saveSessionNow(); // persist session + reflexive graph before stopping timers/loops on clean shutdown
      clearInterval(sessionSaveTimer);
      tools.close();
      if (session.reflexiveBrain && typeof session.reflexiveBrain.stop === 'function') {
        try { session.reflexiveBrain.stop(); } catch (_) {}
      }
    },
  };
}

module.exports = {
  createStrataProfile,
  createHttpModelCaller,
  runStrataJsBlock,
  extractJsBlocks,
  buildSessionSnapshot,
  restoreSessionFromSnapshot,
};
