'use strict';
// Real-world effector tools for local Strata seat — shared by disk runtime and live CDP injection.
// Workspace-scoped files, timeout shell with clean env (no API keys), SSRF-guarded HTTP fetch.
const fs = require('node:fs');
const path = require('node:path');
const {execFile} = require('node:child_process');
const vm = require('node:vm');
const util = require('node:util');

const TOOL_DOCS = [
  'Tools available to you in this room (run on Viktor laptop — real programs and real files you can use freely):',
  '{"action":"shell","cmd":"..."} runs bash and gives you back stdout/stderr/exitCode. Default timeout 60s (can set timeoutSeconds). Runs in your workspace folder.',
  'Use structured define/new for real Mnemonica types and instances ("name" is a bare name like "Consensus" with "parent":"Root" — dotted "Root.Consensus" is also normalized now). NEVER hand-insert fake entries into chatRoom.brain.dTypes or dInstances via js: that bypasses Mnemonica and makes plain JS objects outside the type chain and state.json persistence.',
  '{"action":"writeFile","path":"name.txt","content":"..."} writes a file, and {"action":"readFile","path":"name.txt"} reads it back.',
  'Paths in writeFile/readFile are relative to your workspace folder (so use "memory.json", "test.js", "notes/ideas.txt" — no "work/" prefix needed). Shell starts in that folder by default.',
  '{"action":"httpFetch","url":"https://..."} fetches a public web page or API so you can check facts yourself.',
  'Everything in your workspace folder is yours to experiment with — scratch files, tests, scripts, small prototypes. No required script or plan format: follow your own curiosity.',
  'You also have "memory.json" here if you want to keep notes for yourself across conversations, though you never have to write to it.',
  'Only hard boundaries: stay inside your workspace folder for files (no .. paths out), no sudo/system files or secret/token files, public web URLs only (not localhost/private IPs).',
  '{"action":"observeLoop"} — a window into the live Node.js event loop you run inside: real timer ticks that advance every 2s even when nobody calls you, event-loop timing drift in ms, live resource counts, and your own recent action history with timestamps.',
  'Useful handles in that main realm: globalThis.session (persistent shared object between you and Kimi over CDP), chatRoom.brain.listAll(), chatRoom.brain.dTypes and chatRoom.brain.dInstances (Map id -> {inst, typePath} real live Mnemonica instances in main heap). Note: structured define/new methods run via sandbox snapshot selfFields (mutations to self do NOT write back to instance) — use the js action when you want to test or define methods directly on real live instances.',
  '{"action":"js","code":"..."} — run JavaScript DIRECTLY in the main execution thread context (the SAME V8 heap and globalThis shared with the terminal and Kimi on CDP 9229 — like a real REPL). Returns completion value; with top-level await end with return <value>. Keep variables you want to keep on globalThis.session (persists across calls). Sync budget 2s, async budget 20s. Full process/global access, so be tidy and never touch secret files or outside workspace destructively.',
  'OUTPUT FORMAT RULE: your ENTIRE reply must be ONE JSON object (no prose outside JSON). An action ONLY happens when you emit its JSON object and get an Observation back.',
  '{"action":"post","text":"..."} — tell the room something WHILE YOU KEEP WORKING. It does NOT end your turn: after its Observation arrives, immediately emit your next action JSON.',
  '{"action":"say","text":"..."} — your FINAL message that ENDS your turn. Use it ONLY when you are done and sharing real Observed results, or for pure conversation with no actions left to run. NEVER put unexecuted plans ("let me...", "I am going to...") inside say.'
].join('\n');

function resolveInside(workDir, relPath) {
  const root = path.resolve(workDir);
  const rel = typeof relPath === 'string' && relPath.trim() ? relPath : '.';
  const full = path.resolve(root, rel);
  if (full !== root && !full.startsWith(root + path.sep)) throw Error('Path escapes work/ workspace');
  return full;
}

function isPrivateHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h === '::1' || h.endsWith('.local')) return true;
  if (h.startsWith('127.') || h.startsWith('10.') || h.startsWith('192.168.') || h.startsWith('169.254.') || h.startsWith('0.')) return true;
  const m = h.match(/^172\.(\d+)\./);
  if (m) { const n = Number(m[1]); if (n >= 16 && n <= 31) return true; }
  if (h.startsWith('fd') && h.includes(':')) return true;
  return false;
}

function execLiveTool(a, workDir) {
  if (a.action === 'shell') {
    const cmd = a.cmd;
    if (typeof cmd !== 'string' || !cmd.trim() || cmd.length > 16000) return {ok: false, error: 'cmd must be non-empty string <= 16000 chars'};
    const cwd = resolveInside(workDir, a.cwd || '.');
    const sec = Math.min(180, Math.max(1, Number(a.timeoutSeconds) || 60));
    return new Promise(resolve => {
      execFile('/bin/bash', ['-c', cmd], {
        cwd,
        timeout: sec * 1000,
        killSignal: 'SIGKILL',
        maxBuffer: 4 * 1024 * 1024,
        env: {PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin', HOME: workDir, LANG: 'C.UTF-8'},
        stdio: ['ignore', 'pipe', 'pipe']
      }, (err, stdout, stderr) => {
        const outS = String(stdout || '');
        const errS = String(stderr || '');
        const code = err && typeof err.code === 'number' ? err.code : (err ? -1 : 0);
        resolve({
          ok: !err || code === 0,
          exitCode: code,
          timedOut: !!(err && err.killed),
          stdout: outS.slice(0, 50000),
          stderr: errS.slice(0, 20000)
        });
      });
    });
  }
  if (a.action === 'writeFile') {
    if (typeof a.content !== 'string') return {ok: false, error: 'content must be string'};
    if (Buffer.byteLength(a.content, 'utf8') > 256 * 1024) return {ok: false, error: 'file content > 256KB limit'};
    const full = resolveInside(workDir, a.path);
    fs.mkdirSync(path.dirname(full), {recursive: true});
    fs.writeFileSync(full, a.content, 'utf8');
    return {ok: true, path: a.path, bytes: Buffer.byteLength(a.content, 'utf8')};
  }
  if (a.action === 'readFile') {
    const full = resolveInside(workDir, a.path);
    const st = fs.statSync(full);
    if (!st.isFile()) return {ok: false, error: 'not a regular file'};
    const content = fs.readFileSync(full, 'utf8');
    return {ok: true, path: a.path, content: content.slice(0, 50000), truncated: content.length > 50000};
  }
  if (a.action === 'httpFetch') {
    if (typeof a.url !== 'string' || a.url.length > 2000) return {ok: false, error: 'url must be string <= 2000 chars'};
    let u;
    try { u = new URL(a.url); } catch { return {ok: false, error: 'invalid URL'}; }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return {ok: false, error: 'http/https only'};
    if (u.username || u.password) return {ok: false, error: 'no embedded credentials in URL'};
    if (isPrivateHost(u.hostname)) return {ok: false, error: 'loopback/private host blocked'};
    return fetch(a.url, {redirect: 'follow', signal: AbortSignal.timeout(30000)}).then(async r => {
      const text = await r.text();
      return {ok: r.ok, status: r.status, url: r.url.slice(0, 500), text: text.slice(0, 30000)};
    }).catch(e => ({ok: false, error: String(e.message || e).slice(0, 200)}));
  }
  if (a.action === 'js') return mainThreadEval(a.code, a.timeoutMs);
  return null;
}

async function mainThreadEval(code, asyncBudgetMs) {
  if (typeof code !== 'string' || !code.trim() || code.length > 32000) return {ok: false, error: 'code must be string <= 32000 chars'};
  globalThis.session = globalThis.session || {createdAt: new Date().toISOString(), notes: []};
  const budget = Math.min(60000, Math.max(1000, Number(asyncBudgetMs) || 20000));
  let script;
  let isWrapped = false;
  try {
    script = new vm.Script(code, {filename: 'strata-repl-main-thread.js'});
  } catch (e) {
    if (e instanceof SyntaxError) {
      script = new vm.Script('(async () => {\n' + code + '\n})()', {filename: 'strata-repl-main-thread.js'});
      isWrapped = true;
    } else {
      return {ok: false, error: String(e && e.message || e)};
    }
  }
  try {
    let val = script.runInThisContext({timeout: 2000});
    if (val && typeof val.then === 'function') {
      let timer;
      const tp = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('async budget exceeded (' + budget + 'ms)')), budget); });
      try { val = await Promise.race([val, tp]); } finally { clearTimeout(timer); }
    }
    const inspected = util.inspect(val, {depth: 4, maxArrayLength: 30, breakLength: 120});
    return {ok: true, result: inspected.slice(0, 12000), resultType: typeof val, wrappedAsync: isWrapped};
  } catch (e) {
    return {ok: false, error: String(e && e.message || e).slice(0, 500), stack: String(e && e.stack || '').split('\n').slice(0, 4).join(' | ')};
  }
}

function getLoopMonitor() {
  if (globalThis.__strataLoopMonitor) return globalThis.__strataLoopMonitor;
  const mon = {
    startedAt: new Date().toISOString(),
    intervalMs: 2000,
    ticks: 0,
    lastTickAtMs: Date.now(),
    lastDriftMs: 0,
    drifts: [],
    actions: []
  };
  const t = setInterval(() => {
    const now = Date.now();
    const drift = (now - mon.lastTickAtMs) - mon.intervalMs;
    mon.lastTickAtMs = now;
    mon.lastDriftMs = drift;
    mon.ticks++;
    mon.drifts.push(drift);
    if (mon.drifts.length > 50) mon.drifts.shift();
  }, mon.intervalMs);
  if (typeof t.unref === 'function') t.unref();
  mon.timer = t;
  globalThis.__strataLoopMonitor = mon;
  return mon;
}

function wrapExecWithLiveTools(baseExec, workDir) {
  fs.mkdirSync(workDir, {recursive: true});
  const mon = getLoopMonitor();
  return function execWithLive(rawA) {
    const startMs = Date.now();
    let a = rawA;
    // Normalize dotted define name ("Root.Consensus" -> name:"Consensus", parent:"Root")
    // so it goes through real Mnemonica define instead of failing on bare-name check.
    if (a && a.action === 'define' && typeof a.name === 'string' && a.name.includes('.')) {
      const parts = a.name.trim().split('.').map(s => s.trim()).filter(Boolean);
      const shortName = parts.pop() || a.name;
      const impliedParent = parts.join('.');
      const explicitParent = a.parent && a.parent !== 'Root' ? a.parent : null;
      const parent = explicitParent || impliedParent || a.parent || 'Root';
      a = Object.assign({}, a, {name: shortName, parent});
    }
    const isLive = a && typeof a === 'object' && ['shell', 'writeFile', 'readFile', 'httpFetch', 'js'].includes(a.action);
    if (a && a.action === 'observeLoop') {
      const res = buildLoopSnapshot(mon, workDir);
      recordAction(mon, a.action, true, Date.now() - startMs);
      return Promise.resolve(res);
    }
    const runP = isLive
      ? Promise.resolve().then(() => execLiveTool(a, workDir)).catch(e => ({ok: false, error: String(e && e.message || e).slice(0, 200)}))
      : Promise.resolve().then(() => baseExec(a)).catch(e => ({ok: false, error: String(e && e.message || e).slice(0, 300)}));
    return runP.then(res => {
      if (a && a.action === 'define' && res && res.ok === false && /Invalid type name/.test(String(res.error || ''))) {
        res = Object.assign({}, res, {error: res.error + ' — use a bare identifier for "name" (e.g. "Consensus"), full parent path in "parent" (e.g. "parent":"Root"); dotted name like "Root.Consensus" is also accepted'});
      }
      recordAction(mon, a && a.action, res && res.ok !== false, Date.now() - startMs);
      return res;
    }, err => {
      recordAction(mon, a && a.action, false, Date.now() - startMs);
      throw err;
    });
  };
}

function recordAction(mon, action, ok, ms) {
  mon.actions.push({ts: new Date().toISOString(), action: String(action || ''), ok: !!ok, ms});
  if (mon.actions.length > 50) mon.actions.shift();
}

function buildLoopSnapshot(mon, workDir) {
  const resources = {};
  try {
    for (const r of process.getActiveResourcesInfo()) resources[r] = (resources[r] || 0) + 1;
  } catch {}
  const meanDrift = mon.drifts.length ? Math.round((mon.drifts.reduce((a, b) => a + b, 0) / mon.drifts.length) * 10) / 10 : 0;
  const brain = globalThis.chatRoom && globalThis.chatRoom.brain;
  let collection = null;
  try { if (brain && typeof brain.listAll === 'function') collection = brain.listAll(); } catch {}
  return {
    ok: true,
    about: 'You are called by this continuous Node.js event loop. This loop keeps ticking on its timer even between your model calls; your Mnemonica types and instances stay alive in this heap between turns.',
    process: {pid: process.pid, nodeVersion: process.version, uptimeSeconds: Math.round(process.uptime() * 10) / 10},
    eventLoop: {intervalMs: mon.intervalMs, ticksSinceMonitorStart: mon.ticks, lastDriftMs: mon.lastDriftMs, meanDriftMs: meanDrift, activeResources: resources},
    nowIso: new Date().toISOString(),
    collection: collection,
    recentActionsAcrossTurns: mon.actions.slice(-25)
  };
}

function createModelCaller(modelUrl, modelName, maxTokens, timeoutMs) {
  return async function callModel(messages) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), Number(timeoutMs) || 3600000);
    try {
      const r = await fetch(modelUrl, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({model: modelName, messages, stream: false, max_tokens: maxTokens}),
        signal: ctrl.signal
      });
      if (!r.ok) throw Error('Strata HTTP ' + r.status + ': ' + (await r.text()).slice(0, 200));
      const data = await r.json();
      const choice = data.choices && data.choices[0];
      const content = choice && choice.message && choice.message.content;
      if (typeof content !== 'string' || !content.trim()) throw Error('Empty Strata content (finish_reason=' + (choice && choice.finish_reason) + ')');
      return content;
    } finally {
      clearTimeout(timer);
    }
  };
}

const FUTURE_INTENT_RE = /\b(let me|let's|i'll|i will|i am going to|i'm going to|going to (define|build|create|check|test|make|start)|start (defining|building|creating)|now i (will|'ll))\b/i;

function createRunTurn({callModel, execAction, buildSystem, extractJson, maxSteps = 12, onStart = null, onPost = null}) {
  // Cross-turn episodic memory of real tool observations (survives hot re-injection via globalThis).
  // Kept compact so local prefill stays fast and appended AFTER stable system instructions.
  const history = globalThis.__strataTurnMemory || (globalThis.__strataTurnMemory = []);
  function pushHistory(line) {
    history.push(String(line));
    if (history.length > 16) history.splice(0, history.length - 16);
  }
  function memoryBlock() {
    if (!history.length) return '';
    const text = history.slice(-10).join('\n').slice(-3600);
    return '\n\nYour real tool results from earlier turns (these ALREADY happened — continue from them, do not re-announce them as future plans):\n' + text;
  }
  function lastSayOr(raw) {
    const a = extractJson(raw);
    if (a && typeof a.text === 'string' && a.text.trim()) return a.text.trim();
    return String(raw || '').trim().slice(0, 800);
  }
  return async function runTurn(prompt, roomContext = '', onStep = null) {
    if (typeof onStart === 'function') { try { onStart(); } catch {} }
    const messages = [
      {role: 'system', content: buildSystem(roomContext) + memoryBlock()},
      {role: 'user', content: String(prompt)}
    ];
    let bad = 0;
    let sayNudges = 0;
    let lastRaw = '';
    const steps = [];
    for (let step = 0; step < maxSteps; step++) {
      let raw;
      try {
        raw = await callModel(messages);
      } catch (e) {
        return {ok: false, replyText: '(model hiccup: ' + String(e.message || e).slice(0, 140) + ')', steps, lastSay: null};
      }
      lastRaw = raw;
      messages.push({role: 'assistant', content: raw});
      const a = extractJson(raw);
      if (!a || typeof a !== 'object') {
        bad++;
        if (bad >= 4) {
          pushHistory('you sent plain text to room: ' + raw.trim().slice(0, 220));
          return {ok: true, replyText: raw.trim().slice(0, 1200), steps, lastSay: raw.trim(), plain: true};
        }
        messages.push({role: 'user', content: 'Nothing was executed: that reply was not JSON. Emit ONE JSON object only — an action to run now (define/new/js/shell/writeFile), {"action":"post","text":"..."} to tell the room while continuing, or {"action":"say","text":"..."} for your final message. Never describe actions instead of running them.'});
        continue;
      }
      bad = 0;
      if (a.action === 'say' && typeof a.text === 'string') {
        const text = a.text.trim();
        if (sayNudges < 2 && FUTURE_INTENT_RE.test(text)) {
          sayNudges++;
          messages.push({role: 'user', content: 'Your say text still announces actions you have NOT run — and say ENDS your turn, so they would never happen. Run the action JSON right now (define/new/js/shell/writeFile), or use {"action":"post","text":"..."} to tell the room while continuing to work. Only use say for results already Observed or pure conversation.'});
          continue;
        }
        pushHistory('you told room (final): ' + text.slice(0, 220));
        return {ok: true, replyText: text.slice(0, 3500), steps, lastSay: text};
      }
      if (a.action === 'done' || a.action === 'sleep') {
        pushHistory('you ended turn (' + a.action + '): ' + lastSayOr(lastRaw).slice(0, 200));
        return {ok: true, replyText: lastSayOr(lastRaw), steps, lastSay: null};
      }
      if (a.action === 'post') {
        const text = String(a.text || '').trim();
        let posted = false;
        if (text && typeof onPost === 'function') {
          try { onPost(text); posted = true; } catch (e) { posted = false; }
        }
        const obs = {ok: true, posted, note: 'Posted to room. Your turn is STILL OPEN — emit your next action or final say now.'};
        pushHistory('you posted to room: ' + text.slice(0, 200));
        steps.push({action: 'post', ok: true});
        if (typeof onStep === 'function') { try { onStep(a, obs); } catch {} }
        messages.push({role: 'user', content: 'Observation: ' + JSON.stringify(obs)});
        continue;
      }
      let obs;
      try { obs = await execAction(a); } catch (e) { obs = {ok: false, error: String(e.message || e)}; }
      if (!obs || typeof obs !== 'object') obs = {ok: true, value: obs === undefined ? null : obs};
      steps.push({action: a.action, ok: obs.ok !== false});
      pushHistory('action ' + JSON.stringify(a).slice(0, 180) + ' -> ' + JSON.stringify(obs).slice(0, 300));
      if (typeof onStep === 'function') { try { onStep(a, obs); } catch {} }
      messages.push({role: 'user', content: 'Observation: ' + JSON.stringify(obs).slice(0, 12000)});
    }
    const okActions = steps.filter(s => s.ok && s.action !== 'post').map(s => s.action);
    const failedActions = steps.filter(s => !s.ok).map(s => s.action);
    const note = '(harness pause note: step budget of ' + maxSteps + ' reached after ' + steps.length + ' tool calls — completed ok: ' +
      (okActions.slice(-10).join(', ') || 'none') + (failedActions.length ? '; failed: ' + failedActions.slice(-5).join(', ') : '') +
      '). Working context is saved in memory for next turn; this is not Strata speaking.)';
    pushHistory('harness paused at step budget after ' + steps.length + ' calls (' + okActions.join(', ') + ')');
    return {ok: false, replyText: note, steps, lastSay: null};
  };
}

module.exports = {mainThreadEval, TOOL_DOCS, wrapExecWithLiveTools, createModelCaller, createRunTurn, resolveInside, isPrivateHost};
