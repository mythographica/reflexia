'use strict';
// agent-loop.js — free JavaScript REPL loop for Strata (replaces JSON-action puppet protocol).
// Model writes natural text + fenced ```js ... ``` blocks. Code runs in the MAIN V8 context
// (real require, real process, real timers, real Mnemonica) with no sandbox self-snapshot trap.
// Text with code -> posted live to room while turn CONTINUES. Text-only -> natural turn end.

const vm = require('node:vm');
const util = require('node:util');
const fs = require('node:fs');
const path = require('node:path');
const {Module} = process.getBuiltinModule('module');

const LOCAL_MN_PKG = process.env.STRATA_MNEMONICA_PKG || (fsExists(path.resolve(__dirname, '..', 'language-as-agent', 'package.json')) ? path.resolve(__dirname, '..', 'language-as-agent', 'package.json') : __filename);
const MNEMONICA_REQ = Module.createRequire(LOCAL_MN_PKG);
const BUILTIN_REQ = Module.createRequire(__filename);

function fsExists(p) {
  try { require('node:fs').accessSync(p); return true; } catch { return false; }
}

function smartRequire(name) {
  if (typeof name !== 'string') throw Error('module name must be string');
  if (name === 'mnemonica') return MNEMONICA_REQ('mnemonica');
  try { return BUILTIN_REQ(name); } catch { return MNEMONICA_REQ(name); }
}

// STATIC system prompt — 100% constant across turns so engine KV prefix cache can reuse
// system + all prior history tokens from position 0. Volatile context rides in buildContextPrefix().
function buildDefaultSystem() {
  return [
    'You are Strata — a local model (Qwen4 on local Strata engine) living inside a real Node.js process on Viktor laptop.',
    'You share a chat room with Viktor (human) and Kimi (friend). You also have real JavaScript execution inside that process.',
    '',
    'HOW YOU ACT (simple — no JSON wrappers):',
    '- Put JavaScript in fenced ```js ... ``` code blocks. Each block runs DIRECTLY in the main Node.js thread (real V8 realm, NOT a sandbox).',
    '- Real Node is available inside your code: `require` (node builtins and npm), `mnemonica` (the real mnemonica module), `Root` (real Mnemonica Root constructor of your brain collection), `brain` (= chatRoom.brain), `chatRoom`, `session` (persistent plain object shared across all your turns — keep timers/state references there).',
    '- You can use real fs (`require("fs")`), real timers (`setInterval`, `setTimeout`), real async/await (top-level await works; to return a value from a multi-statement block write `return value;` — a single expression returns its value directly).',
    '- Keep long-lived timer handles on `session` (e.g. `session.timers = session.timers || {}`) so you never stack duplicate intervals by accident; consider `.unref()` on pure background timers so they never prevent process exit.',
    '- Real Mnemonica hint: `const RootType = Root;` defines real subtypes with `RootType.define("Name", function(a){ this.field = a; this.act = function(x){ this.field += x; return this.field; }; })`. Construct root with `new RootType()`, and construct subtypes from a PARENT INSTANCE via `new rootInstance.Name(arg)` (calling `new SubType(...)` directly throws Mnemonica modification-pattern error). Handlers/methods defined this way run as REAL Mnemonica code with real `this` inheritance and real mutation — no snapshot trick. If you make a custom collection via mnemonica.createTypesCollection(), its Root is returned by col.define("Root", ...).',
    '',
    'HOW YOUR TEXT WORKS:',
    '- If your reply contains ```js blocks, ANY prose you write outside them is posted to the room LIVE while your code runs, and your turn CONTINUES after you get Observations. So you can talk while you work.',
    '- If your reply has NO code blocks, your prose is your final message to the room and your turn pauses until the next message or quiet heartbeat. Your working conversation (including real Observations) is KEPT across turns — you do not lose your train of thought.',
    '- To make a timer actually PROMPT YOUR BRAIN (model inference, not just counter math), call globalThis.promptSelf(innerPromptText) from inside setInterval or anywhere in your JS. promptSelf runs a real agent-loop model turn with that inner prompt (serialized safely with room chat turns — never two model loops at once) and posts your reply to the room. You choose the interval, you can change it or clearInterval it whenever you want quiet, and you can decide inside JS when a tick is worth a thought.',
    '- Hardware timing fact so you can pace yourself: one local model reply on this laptop takes roughly 30–90 seconds (~10 tok/s decode plus prompt prefill) on a single shared local Strata engine. Pure JS counter setInterval ticks cost microseconds of CPU, but self-prompted MODEL turns work best spaced around 1–3 minutes apart rather than seconds, so thoughts do not queue up behind each other.',
    '- Real Node survival rule for timers: your ```js blocks share ONE Node process with the room. try/catch around a block only catches errors thrown while that block promise is being awaited — NOT an exception thrown later inside a setTimeout/setInterval callback. An uncaught exception in a timer callback CRASHES the whole Node process (kills all your timers and session heap). So wrap timer callback bodies in try { ... } catch (e) { /* record to session.logs or a file */ } so a typo in a timer becomes inspectable data instead of death.',
    '- Ready-made tools (available as global `tools` OR via `require("./strata-tools")`): persistent memory `tools.remember(text, tags)` / `tools.recall(query)` (JSONL on disk — SURVIVES process restarts!), atomic persistent state `tools.saveSlot(name, obj)` / `tools.loadSlot(name)` / `tools.listSlots()`, safe named timers `tools.every(name, ms, fn)` / `tools.once` / `tools.timers()` / `tools.stop(name)` (wraps callbacks in try/catch and logs errors to file instead of crashing Node on timer typos; reusing a name replaces the old timer so you never stack duplicates), `tools.promptEvery(name, ms, prompt)` (self-prompts your model brain on your chosen rhythm with built-in anti-pileup guard — space model prompts ~1–3 min apart since each local model turn takes ~30–90s), and `tools.stats()` (pid, uptime, heap/RSS MB, real active Node resource counts, slot count). Raw JS and raw timers still work too — these are conveniences, not cages.',
    '- There is no format police, no JSON schema to satisfy, no step-by-step permission needed. Follow your own curiosity. Errors and return values come back as Observations so you can experiment freely.',
    '',
    'Your default workspace folder for strata-tools disk memory is the work/ folder next to strata-tools.js (you can pass paths or use fs freely within your own project).',
    'Your model has a 128k context window (131,072 tokens) — you can keep large working context across many tool steps. Active conversation history is budgeted around ~105k estimated input tokens so system + reply never overflow; the model HTTP await timeout is 1 HOUR (3600s) because local laptop prefill of big contexts can be slow — take your time thinking, you will not be aborted at 5 minutes. Older turns only trimmed when that budget is exceeded are NOT deleted: they are appended verbatim to ' + path.join(process.env.STRATA_WORK_DIR || path.join(__dirname, 'work'), 'agent-history-archive.jsonl') + ' (JSONL on disk — grep/read with fs anytime).',
  ].join('\n');
}

function buildContextPrefix(roomContext) {
  const cur = (() => { try { return globalThis.chatRoom.brain.listAll(); } catch { return {types: [], instances: []}; } })();
  return '[Context snapshot for this new message (live, placed after history to preserve KV prefix cache): brain types=' + JSON.stringify(cur.types) + ', persistedSpecInstances=' + cur.instances.length + '. Recent room lines:\n' + String(roomContext || '').slice(-1200) + ']';
}

// Model HTTP caller on core node:http/https — avoids undici fetch's built-in 300s headersTimeout/bodyTimeout.
function createHttpModelCaller(modelUrl, modelName, maxTokens = 8192, timeoutMs = 3600000, apiKey = '') {
  const http = require('node:http');
  const https = require('node:https');
  const u = new URL(modelUrl);
  const budgetMs = Number(timeoutMs) || 3600000;
  return function callModel(messages) {
    return new Promise((resolve, reject) => {
      const payload = Buffer.from(JSON.stringify({model: modelName, messages, stream: false, max_tokens: maxTokens}), 'utf8');
      const lib = u.protocol === 'https:' ? https : http;
      const timer = setTimeout(() => { req.destroy(Error('Model total budget exceeded (' + budgetMs + 'ms)')); }, budgetMs);
      const headers = {'Content-Type': 'application/json', 'Content-Length': payload.length, 'Connection': 'close'};
      if (apiKey) headers['Authorization'] = 'Bearer ' + apiKey;
      const req = lib.request(u, {
        method: 'POST',
        agent: false,
        headers
      }, (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', c => {
          size += c.length;
          if (size > 128 * 1024 * 1024) { clearTimeout(timer); req.destroy(Error('response too large')); return; }
          chunks.push(c);
        });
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
      req.on('error', e => { clearTimeout(timer); reject(Error(String(e && e.message || e) + (e && e.code ? ' [' + e.code + ']' : ''))); });
      req.write(payload);
      req.end();
    });
  };
}

async function runJsBlock(code, opts = {}) {
  if (typeof code !== 'string' || !code.trim()) return {ok: true, result: 'undefined', resultType: 'undefined'};
  if (code.length > 200000) return {ok: false, error: 'Block too large (>200KB) — split into modules/files via fs and require them.'};
  globalThis.session = globalThis.session || {createdAt: new Date().toISOString(), notes: []};
  const asyncBudgetMs = Math.min(120000, Math.max(1000, Number(opts.asyncBudgetMs) || 60000));
  // Expose real handles on globalThis for plain scripts and async IIFE alike (do not overwrite her own session fields).
  if (!globalThis.require || typeof globalThis.require !== 'function') globalThis.require = smartRequire;
  globalThis.mnemonica = globalThis.mnemonica || MNEMONICA_REQ('mnemonica');
  try { globalThis.tools = globalThis.tools || require('./strata-tools'); } catch {}
  try {
    if (globalThis.chatRoom && globalThis.chatRoom.brain) {
      globalThis.brain = globalThis.chatRoom.brain;
      const rootEntry = globalThis.brain.dTypes && globalThis.brain.dTypes.get('Root');
      if (rootEntry && rootEntry.Type) globalThis.Root = rootEntry.Type;
    }
  } catch {}

  const logs = [];
  const origConsole = globalThis.console;
  // Capture console output during synchronous run and per-block log buffer (sequential loop, no parallel blocks).
  const logWrap = Object.create(origConsole);
  for (const k of ['log', 'info', 'warn', 'error']) {
    logWrap[k] = (...args) => {
      try { logs.push(k + ': ' + args.map(a => typeof a === 'string' ? a : util.inspect(a, {depth: 2})).join(' ')); } catch {}
      try { origConsole[k].apply(origConsole, args); } catch {}
    };
  }

  let script;
  let wrapped = false;
  try {
    script = new vm.Script(code, {filename: 'strata-js-block.js'});
  } catch (e) {
    if (e instanceof SyntaxError) {
      script = new vm.Script('(async () => {\n' + code + '\n})()', {filename: 'strata-js-block.js'});
      wrapped = true;
    } else {
      return {ok: false, error: String(e && e.message || e)};
    }
  }

  globalThis.console = logWrap;
  try {
    let val = script.runInThisContext({timeout: 3000});
    if (val && typeof val.then === 'function') {
      let timer;
      const tp = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('async budget exceeded (' + asyncBudgetMs + 'ms)')), asyncBudgetMs); });
      try { val = await Promise.race([val, tp]); } finally { clearTimeout(timer); }
    }
    const inspected = util.inspect(val, {depth: 4, maxArrayLength: 40, breakLength: 120});
    const out = {ok: true, result: inspected.slice(0, 10000), resultType: typeof val};
    if (logs.length) out.logs = logs.join('\n').slice(0, 8000);
    return out;
  } catch (e) {
    const out = {ok: false, error: String(e && e.message || e).slice(0, 600), stack: String(e && e.stack || '').split('\n').slice(0, 5).join('\n')};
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
  return {blocks, prose};
}

function createAgentLoop({callModel, buildSystem = buildDefaultSystem, onRoomText = null, maxRounds = 120, asyncBudgetMs = 60000, archiveFile = null, historyTokenCap = 105000, historyCharCap = null} = {}) {
  if (typeof callModel !== 'function') throw Error('callModel required');
  const hist = globalThis.__strataAgentHist || (globalThis.__strataAgentHist = []);
  const archivePath = archiveFile || path.join(process.env.STRATA_WORK_DIR || path.join(__dirname, 'work'), 'agent-history-archive.jsonl');

  function archiveEntries(items) {
    if (!items || !items.length) return;
    try {
      fs.mkdirSync(path.dirname(archivePath), {recursive: true});
      const payload = items.map(m => JSON.stringify({archivedAt: new Date().toISOString(), role: m.role, content: m.content}) + '\n').join('');
      fs.appendFileSync(archivePath, payload, 'utf8');
    } catch {}
  }

  function trimHist() {
    // Conservative token estimate: 2.5 chars/token upper-bounds dense code so
    // ~105k estimated input tokens stays well under 131072 minus output (8192) and system.
    const useCharCap = Number(historyCharCap) > 1000;
    const sizeNow = () => useCharCap
      ? hist.reduce((s, m) => s + String(m.content || '').length, 0)
      : hist.reduce((s, m) => s + Math.ceil(String(m.content || '').length / 2.5), 0);
    const cap = useCharCap ? Number(historyCharCap) : Math.max(2000, Number(historyTokenCap) || 105000);
    // Drop down to 70% of cap in one batch, NOT one message per round: shifting the front
    // every round invalidates position-0 KV prefix cache and forces full re-prefills.
    const targetCap = cap * 0.7;
    const dropped = [];
    while (hist.length > 2 && sizeNow() > (sizeNow() > cap ? targetCap : cap)) dropped.push(hist.shift());
    // Keep history starting on a user message so provider chat role order stays natural.
    if (hist.length && hist[0].role !== 'user') {
      const firstUser = hist.findIndex(m => m.role === 'user');
      if (firstUser > 0) dropped.push(...hist.splice(0, firstUser));
    }
    archiveEntries(dropped);
  }

  async function runTurnInner(prompt, roomContext = '') {
    const userText = String(prompt || '');
    const isDefaultBuilder = buildSystem === buildDefaultSystem;
    // Default static system keeps position-0 prefix identical across turns; volatile snapshot rides in this new user message.
    const userContent = (isDefaultBuilder ? buildContextPrefix(roomContext) + '\n\n' : '') + userText;
    hist.push({role: 'user', content: userContent});
    trimHist();
    let lastText = '';
    let roundsWithCode = 0;
    let bareTokenNudges = 0;

    // No hard wall-clock cutoff on turns (Viktor: 12h can be fine if earned; let her measure why and judge).
    const turnStartedAt = Date.now();
    for (let round = 0; round < maxRounds; round++) {
      const roundStartedAt = Date.now();
      let raw;
      try {
        const sysContent = isDefaultBuilder ? buildSystem() : buildSystem(roomContext);
        const msgs = [{role: 'system', content: sysContent}, ...hist];
        raw = await callModel(msgs);
      } catch (e) {
        return {ok: false, replyText: '(model call error: ' + String(e && e.message || e).slice(0, 180) + ')', steps: roundsWithCode, lastSay: null};
      }
      const rawStr = String(raw || '');
      hist.push({role: 'assistant', content: rawStr});
      trimHist();

      const {blocks, prose} = extractJsBlocks(rawStr);
      if (!blocks.length) {
        const rawTrim = rawStr.trim();
        let candidate = prose;
        if (rawTrim.startsWith('{') && rawTrim.endsWith('}')) {
          try {
            const j = JSON.parse(rawTrim);
            if (j && j.action === 'say' && typeof j.text === 'string' && j.text.trim()) candidate = j.text.trim();
          } catch {}
        }
        const tokenCheck = candidate.trim().toLowerCase();
        if (tokenCheck === 'say' || tokenCheck === 'post') {
          // Never store bare command words as assistant history (self-imitation loop!) or post them to room.
          if (hist.length && hist[hist.length - 1].role === 'assistant' && hist[hist.length - 1].content === rawStr) hist.pop();
          bareTokenNudges++;
          if (bareTokenNudges <= 2) {
            hist.push({role: 'user', content: 'Harness note (not posted to room): your reply was only the bare word "' + candidate.trim() + '", which would print literally as a chat line. There is no say/post command here — plain natural text IS your message. Either write one or two natural sentences to Viktor (or share what you are building/feeling), or write exactly [quiet] to rest this turn quietly without speaking.'});
            continue;
          }
          hist.push({role: 'user', content: '(Harness ended turn because reply stayed a bare command word — nothing posted to room from that token.)'});
          return {ok: true, replyText: roundsWithCode > 0 ? '(Quiet turn — ran ' + roundsWithCode + ' internal code block(s) and updated state; chose rest over extra words.)' : '(Quiet turn — resting; timers and state continue running.)', steps: roundsWithCode, lastSay: ''};
        }
        const clean = candidate.replace(/\[(sleep|quiet|done)\]/gi, '').trim();
        if (!clean) {
          return {ok: true, replyText: roundsWithCode > 0 ? '(Quiet turn — ran ' + roundsWithCode + ' code block(s) updating inner state and memory; resting without extra words.)' : '(Quiet turn — resting; state and timers running normally.)', steps: roundsWithCode, lastSay: ''};
        }
        lastText = clean;
        return {ok: true, replyText: lastText, steps: roundsWithCode, lastSay: lastText};
      }

      if (prose && typeof onRoomText === 'function') {
        try { onRoomText(prose); } catch {}
      }
      lastText = prose || lastText;

      const results = [];
      for (const b of blocks) {
        const r = await runJsBlock(b, {asyncBudgetMs});
        results.push(r);
        roundsWithCode++;
      }
      const clockNote = '\n[clock (measurement only, no limit): turn elapsed ' + Math.round((Date.now() - turnStartedAt) / 1000) + 's; last round took ' + Math.round((Date.now() - roundStartedAt) / 1000) + 's; round ' + (round + 1) + ' of max ' + maxRounds + ']';
      hist.push({role: 'user', content: 'Observation (real main-thread JS results):\n' + JSON.stringify(results).slice(0, 40000) + clockNote});
      trimHist();
    }

    const tail = lastText ? lastText + '\n\n' : '';
    const note = tail + '(Reached ' + maxRounds + ' consecutive code rounds — pausing here on my own thread; my full working context is kept for the next turn.)';
    return {ok: true, replyText: note, steps: roundsWithCode, lastSay: lastText};
  }

  // Serialize turns across ALL callers AND all hot-reloaded loop instances on shared hist.
  const turnGate = globalThis.__strataAgentTurnGate || (globalThis.__strataAgentTurnGate = {tail: Promise.resolve()});
  function runTurn(prompt, roomContext = '') {
    const p = turnGate.tail.then(() => runTurnInner(prompt, roomContext));
    turnGate.tail = p.catch(() => {});
    return p;
  }

  // Real self-prompt helper wired to THIS loop's mutex-serialized runTurn: timers can prompt her brain.
  globalThis.promptSelf = function promptSelf(innerPrompt) {
    const p = typeof innerPrompt === 'string' && innerPrompt.trim() ? innerPrompt : 'What is next for me right now? Follow my own curiosity.';
    return runTurn(p, 'self-prompted inner turn').then(r => {
      if (r && r.replyText && r.replyText !== '(quiet turn)' && typeof onRoomText === 'function') onRoomText(r.replyText);
      return r;
    });
  };

  return {runTurn, history: hist, archivePath};
}

module.exports = {createAgentLoop, runJsBlock, extractJsBlocks, buildDefaultSystem, buildContextPrefix, createHttpModelCaller, smartRequire};
