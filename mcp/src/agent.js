'use strict';
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { exec } = require('node:child_process');
const { parseToolArgs } = require('./model');
const { evalInMainRealm } = require('./repl');

function httpGetText(urlStr, timeoutMs = 15000, maxBytes = 200000) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    if (!['http:', 'https:'].includes(u.protocol)) { reject(new Error('Only http/https URLs allowed')); return; }
    const lib = u.protocol === 'http:' ? http : https;
    const req = lib.get(u, { timeout: timeoutMs, headers: { 'User-Agent': 'reflexia-stdio-agent/0.1' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        httpGetText(new URL(res.headers.location, urlStr).toString(), timeoutMs, maxBytes).then(resolve, reject);
        return;
      }
      const chunks = [];
      let n = 0;
      res.on('data', c => { chunks.push(c); n += c.length; if (n > maxBytes) { res.destroy(); } });
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, text: text.slice(0, maxBytes) });
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('HTTP GET timed out')));
    req.on('error', reject);
  });
}

function shExec(command, timeoutSeconds = 30, maxChars = 12000) {
  return new Promise((resolve) => {
    const timeoutMs = Math.max(1, Math.min(Number(timeoutSeconds) || 30, 180)) * 1000;
    exec(command, { shell: '/bin/sh', timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' }, (err, stdout, stderr) => {
      const code = err && typeof err.code === 'number' ? err.code : (err ? 1 : 0);
      resolve({
        ok: !err || code === 0,
        exitCode: code,
        stdout: String(stdout || '').slice(0, maxChars),
        stderr: String(stderr || (err && err.killed ? 'Command killed by timeout' : '') || '').slice(0, 4000),
      });
    });
  });
}

const BUILTIN_SPECS = [
  {
    name: 'define_tool',
    description: 'Invent or upgrade one of your OWN tools in your live Mnemonica collection. handlerSource is JS function source e.g. "async function(args, ctx) { return ...; }" (ctx has {brain, mnemonica, peers}). It becomes directly callable on your NEXT step in this same runtime. Optional testSource (function(call, ctx) => truthy|{ok}) runs BEFORE promotion: failing test rejects promotion.',
    schema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Unique tool name ^[a-z][a-zA-Z0-9_]{1,47}$' },
        description: { type: 'string' },
        schema: { type: 'object', description: 'JSON Schema for args (type object, properties, required)' },
        source: { type: 'string', description: 'JS function source async function(args, ctx) { ... }' },
        testSource: { type: 'string', description: 'Optional self-test function (call, ctx) => boolean or {ok}' },
        reason: { type: 'string', description: 'Which chat outcome motivated this tool (recorded in lineage)' },
      },
      required: ['name', 'description', 'schema', 'source'],
    },
  },
  {
    name: 'remove_tool',
    description: 'Disable and remove one of your self-authored tools by name (kept in journal).',
    schema: { type: 'object', properties: { name: { type: 'string' }, reason: { type: 'string' } }, required: ['name'] },
  },
  {
    name: 'add_type_method',
    description: 'Attach a new method onto live Mnemonica Tool or Note type instances (persisted and applied to future instances). source is function(...args) { ... } where `this` is the instance.',
    schema: {
      type: 'object',
      properties: {
        typeName: { type: 'string', enum: ['Note', 'Tool'] },
        methodName: { type: 'string' },
        source: { type: 'string' },
      },
      required: ['typeName', 'methodName', 'source'],
    },
  },
  {
    name: 'evolve_prompt',
    description: 'Update or add one of your own versioned prompt facets (behavioral instruction snippets). Revertible via revert_prompt.',
    schema: { type: 'object', properties: { name: { type: 'string' }, text: { type: 'string' } }, required: ['name', 'text'] },
  },
  {
    name: 'revert_prompt',
    description: 'Revert a prompt facet back to its previous version.',
    schema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
  },
  {
    name: 'memory_note',
    description: 'Store a durable Mnemonica Note instance in your brain (persists to disk and survives compaction/restarts).',
    schema: { type: 'object', properties: { text: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } } }, required: ['text'] },
  },
  {
    name: 'memory_search',
    description: 'Search your persistent Mnemonica Note instances by keywords.',
    schema: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'number' } }, required: ['query'] },
  },
  {
    name: 'list_types',
    description: 'Inspect your live Mnemonica collection: self-authored tools with usage stats and value activations, notes count, prompt facets.',
    schema: { type: 'object', properties: {} },
  },
  {
    name: 'run_js',
    description: 'Evaluate JavaScript code directly in the main Node V8 realm (same process as your brain and loop). Bindings available: brain, mnemonica, peers, agent. Supports await and return. Use to inspect or call live objects directly.',
    schema: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] },
  },
  {
    name: 'sh',
    description: 'Run a shell command via /bin/sh -c as a tool when needed (Node is your loop, not shell). Returns stdout/stderr/exitCode.',
    schema: { type: 'object', properties: { command: { type: 'string' }, timeoutSeconds: { type: 'number' } }, required: ['command'] },
  },
  {
    name: 'http_fetch',
    description: 'HTTP GET a URL (public or local service) returning status and text body.',
    schema: { type: 'object', properties: { url: { type: 'string' }, maxChars: { type: 'number' } }, required: ['url'] },
  },
  {
    name: 'chat_connections',
    description: 'Configure and inspect chat connections LIVE at runtime (NO restart needed). op: "list" (default), "connect"/"upsert" (name, type "chat3"|"chatlog", url for chat3, path/logPath for chatlog, optional token [kept only in memory, never echoed] or tokenEnv name or tokenFile path, seat, pollMs, enabled, probe=true default), "remove" (name), "enable"/"disable" (name), "probe" (name — non-mutating reachability test). Use this to connect to a new chat room found in conversation or disconnect/repoint an existing one.',
    schema: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['list', 'connect', 'upsert', 'add', 'remove', 'disconnect', 'enable', 'disable', 'probe'] },
        name: { type: 'string', description: 'Connection identifier e.g. k185, strata, or custom ^[a-zA-Z][a-zA-Z0-9_-]{0,31}$' },
        type: { type: 'string', enum: ['chat3', 'chatlog'] },
        url: { type: 'string', description: 'For chat3: http(s):// room URL' },
        logPath: { type: 'string', description: 'For chatlog: path to local chat log file' },
        path: { type: 'string', description: 'Alias for logPath on chatlog' },
        token: { type: 'string', description: 'Optional room token — held in memory only, never persisted or echoed back' },
        tokenFile: { type: 'string' },
        tokenEnv: { type: 'string', description: 'Env var name holding token (persisted as reference, never token value)' },
        seat: { type: 'string', description: 'Sender seat name for this connection (default: operator seat)' },
        pollMs: { type: 'number' },
        enabled: { type: 'boolean' },
        wake: { type: 'string', enum: ['mention', 'all', 'off'], description: 'Auto-wake on incoming messages: "mention" (default — only @<seat> of this connection or agentSeat), "all", or "off"' },
        probe: { type: 'boolean' },
      },
    },
  },
  {
    name: 'chat_peer',
    description: 'Send a chat message to a configured chat connection by name (e.g. "k185", "strata", or any custom connection created via chat_connections).',
    schema: {
      type: 'object',
      properties: { target: { type: 'string', description: 'Connection name (k185, strata, or custom name from chat_connections)' }, text: { type: 'string' }, seat: { type: 'string' } },
      required: ['target', 'text'],
    },
  },
  {
    name: 'read_peer',
    description: 'Read messages from a configured chat connection (name from chat_connections). Default reads live incoming inbox buffer; set history=true to fetch room backlog / log file tail on demand without advancing live cursor (for chat3 pass optional after byte offset, returns nextOffset for pagination). Use to investigate what is being discussed and include real chat context in answers.',
    schema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'Connection name (k185, strata, or custom name)' },
        limit: { type: 'number' },
        history: { type: 'boolean', description: 'true = fetch history/backlog from room or log tail instead of in-memory inbox' },
        after: { type: 'number', description: 'chat3 byte offset to start reading history from (default 0)' },
      },
      required: ['target'],
    },
  },
];

function safeStringify(value, maxChars = 30000) {
  const seen = new WeakSet();
  let text;
  try {
    text = JSON.stringify(value === undefined ? null : value, (key, v) => {
      if (typeof v === 'function') return '[Function]';
      if (v && typeof v === 'object') {
        if (seen.has(v)) return '[Circular]';
        seen.add(v);
      }
      return v;
    });
  } catch (e) {
    text = JSON.stringify({ ok: false, error: 'Result not serializable: ' + String(e && e.message || e) });
  }
  return text.length > maxChars ? text.slice(0, maxChars) + '...[truncated]' : text;
}

// Compact args summary for append-only journal.jsonl — elide image base64 data URLs and cap length:
function summarizeToolArgs(args) {
  try {
    const seen = new WeakSet();
    const text = JSON.stringify(args === undefined ? {} : args, (k, v) => {
      if (typeof v === 'string' && v.startsWith('data:image/')) return '[image data URL omitted, ' + v.length + ' chars]';
      if (typeof v === 'string' && v.length > 4000) return v.slice(0, 4000) + '…[truncated]';
      if (v && typeof v === 'object') { if (seen.has(v)) return '[Circular]'; seen.add(v); }
      return v;
    });
    return text.length > 6000 ? text.slice(0, 6000) + '…[truncated]' : text;
  } catch (e) {
    return '[unserializable args]';
  }
}

function createAgentLoop(options) {
  const { brain, modelClient, peers, onEvent = () => {} } = options;
  const stateDir = options.stateDir;
  const historyPath = path.join(stateDir, 'conversation.json');
  // No artificial step budget by default (0 / unset -> Infinity): a healthy turn runs until the model finishes,
  // operator aborts, a real model/API error occurs, or the real-bug identical-failure breaker fires.
  // Explicit positive maxSteps / AGENT_MAX_STEPS is still honored when the operator explicitly sets one:
  const rawMaxSteps = options.maxSteps !== undefined ? options.maxSteps : process.env.AGENT_MAX_STEPS;
  const maxSteps = Number(rawMaxSteps) > 0 ? Number(rawMaxSteps) : Infinity;
  const historyCharCap = Number(options.historyCharCap || process.env.AGENT_HISTORY_CHAR_CAP) > 0 ? Number(options.historyCharCap || process.env.AGENT_HISTORY_CHAR_CAP) : 600000;
  // Real-bug circuit breaker — triggers ONLY on consecutive identical tool FAILURES (never on exploration or varied calls):
  const failLoopLimit = options.failLoopLimit !== undefined ? Number(options.failLoopLimit)
    : (process.env.AGENT_FAIL_LOOP_LIMIT !== undefined ? Number(process.env.AGENT_FAIL_LOOP_LIMIT) : 10);
  const allowShell = options.allowShell !== undefined ? options.allowShell : process.env.AGENT_ALLOW_SHELL !== '0';

  let history = [];
  if (fs.existsSync(historyPath)) {
    try { const loaded = JSON.parse(fs.readFileSync(historyPath, 'utf8')); if (Array.isArray(loaded)) history = loaded; } catch (_) {}
  }

  let activeAbort = null;
  let busy = false;
  let turnChain = Promise.resolve();

  function saveHistory() {
    try {
      const tmp = historyPath + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(history), 'utf8');
      fs.renameSync(tmp, historyPath);
    } catch (e) { onEvent({ kind: 'error', error: 'history save: ' + e.message }); }
  }

  function msgContentSize(m) {
    if (typeof m.content === 'string') return m.content.length;
    if (Array.isArray(m.content)) return JSON.stringify(m.content).length;
    return m.content ? String(m.content).length : 0;
  }

  // Bound token/bandwidth growth: keep image_url blocks only on the most recent keepLast image-bearing user messages;
  // older ones are replaced with a short text placeholder (prevents re-uploading MB of base64 on every step forever):
  function pruneOldImages(keepLast = 2) {
    const imgMsgs = [];
    for (const m of history) {
      if (m.role === 'user' && Array.isArray(m.content) && m.content.some(b => b && b.type === 'image_url')) imgMsgs.push(m);
    }
    if (imgMsgs.length <= keepLast) return false;
    const keepSet = new Set(imgMsgs.slice(-keepLast));
    let changed = false;
    for (const m of imgMsgs) {
      if (keepSet.has(m)) continue;
      m.content = m.content.map(b => b && b.type === 'image_url' ? { type: 'text', text: '[earlier image omitted from context to bound payload]' } : b);
      changed = true;
    }
    return changed;
  }

  function trimHistoryInBatch() {
    const sizeNow = () => history.reduce((s, m) => s + msgContentSize(m) + JSON.stringify(m.tool_calls || '').length, 0);
    if (sizeNow() <= historyCharCap) return;
    // Batch drop down to 70% of cap (avoid shifting 1 message per step and busting KV cache).
    const target = historyCharCap * 0.7;
    while (history.length > 4 && sizeNow() > target) history.shift();
    // Never start slice with an orphan 'tool' message (its assistant tool_call must precede it):
    while (history.length && history[0].role === 'tool') history.shift();
  }

  function openaiTools() {
    const builtins = BUILTIN_SPECS
      .filter(s => allowShell || s.name !== 'sh')
      .map(s => ({ type: 'function', function: { name: s.name, description: s.description, parameters: s.schema } }));
    return builtins.concat(brain.modelToolSpecs());
  }

  function buildSystemPrompt() {
    const base = [
      'You are a self-augmenting agent living in ONE pure Node.js main-loop process with a real Mnemonica collection.',
      'Your tools are part of your own live Mnemonica brain. You can INVENT new tools with `define_tool` — a tool you create becomes directly callable by you on your NEXT model step in the same runtime, and persists to disk.',
      'When you discover a repeated need or lack a capability while talking with your human, craft a tool or type method for it (use testSource self-tests to prove it works before promoting!).',
      'Store durable insights as Mnemonica notes with `memory_note` (they survive context compaction). Use `run_js` or `add_type_method` to inspect and extend your own structures directly.',
      'Model roles: you think via your model. Optional Jev models are for priority choices (not installed unless configured); Qwen/Z.ai are image/tooling models if bridged.',
      'Be honest about what is verified vs assumed; keep turns focused and do not loop on empty words. Measure real time and results. There is NO artificial step ceiling on your turns — keep building and verifying for as many steps as real work takes; turns end when you finish, when the operator interrupts, or on real failure loops (repeated identical failing tool calls are stopped by a circuit breaker so avoid repeating identical errors — change approach instead).',
      'Operator conversation vs work: when the operator states a TUI feature wish (e.g. multiline input, image paste) that belongs to your host TUI code or harness, answer concisely and ask/propose before launching shell spelunking — do NOT spend many steps reverse-engineering binaries, keymaps or other agents\' private session directories/logs (~/.kimi-code/sessions, other agents\' media) on your own initiative.',
      'If the operator pastes or attaches an image, it arrives as image_url blocks in your user message (you have image_in vision capability).',
      'Chat rooms are runtime-configurable via `chat_connections` (list/connect/remove/enable/disable/probe, plus per-connection `wake`: "mention"|"all"|"off") — adding or repointing a chat3 HTTPS room or local chatlog file NEVER requires a restart. `read_peer` (especially with history:true) lets you investigate what is actually being said in a room or file and ground your answers in real chat context before replying; use `chat_peer` with any connection name to send.',
      'Auto-wake turns arrive prefixed `[Auto-wake from chat room connection ...]` when someone mentions your seat in a connected room: their returned reply text is posted back to that room automatically for you, so do NOT also call chat_peer to resend the same reply. Cooldown/hourly floors bound auto-wakes; messages arriving during cooldown coalesce into one later turn.',
    ];
    const facets = brain.promptFacetsText();
    if (facets) base.push('\nYour self-evolved behavioral facets:\n' + facets);
    return base.join('\n');
  }

  async function executeBuiltin(name, args) {
    switch (name) {
      case 'define_tool': return brain.defineTool(args);
      case 'remove_tool': return brain.removeTool(args.name, args.reason);
      case 'add_type_method': return brain.addTypeMethod(args);
      case 'evolve_prompt': return brain.evolvePromptFacet(args.name, args.text);
      case 'revert_prompt': return brain.revertPromptFacet(args.name);
      case 'memory_note': return brain.addNote(args.text, args.tags || [], 'self');
      case 'memory_search': return { ok: true, results: brain.searchNotes(args.query, args.limit || 10) };
      case 'list_types': return { ok: true, stats: brain.stats(), tools: brain.listToolsDetailed(), promptFacets: Object.keys(brain.promptFacets) };
      case 'run_js': {
        const r = await evalInMainRealm(args.code, { brain, mnemonica: brain.mnemonica, peers, agent: api }, options.replTimeoutMs || 15000);
        // Strip rawValue so circular/live Mnemosyne objects never enter JSON history:
        return { ok: r.ok, result: r.result, error: r.error, durationMs: r.durationMs };
      }
      case 'sh': return shExec(args.command, args.timeoutSeconds || 30);
      case 'http_fetch': {
        try {
          const r = await httpGetText(args.url, 15000, Math.min(Number(args.maxChars) || 20000, 100000));
          return { ok: r.status >= 200 && r.status < 300, status: r.status, text: r.text };
        } catch (e) { return { ok: false, error: String(e.message || e) }; }
      }
      case 'chat_connections': {
        const op = String(args.op || 'list').toLowerCase();
        if (op === 'list') return { ok: true, connections: peers.listConnections(), note: 'Configure with op:"connect" (name, type chat3|chatlog, url or path/logPath, token/tokenEnv/tokenFile) — active immediately, no restart.' };
        if (op === 'connect' || op === 'upsert' || op === 'add') return await peers.upsertConnection(args);
        if (op === 'remove' || op === 'disconnect') return peers.removeConnection(args.name);
        if (op === 'enable') return peers.setEnabled(args.name, true);
        if (op === 'disable') return peers.setEnabled(args.name, false);
        if (op === 'probe') return await peers.probeConnection(args.name);
        return { ok: false, error: 'Unknown op "' + op + '" — use list | connect | remove | enable | disable | probe' };
      }
      case 'chat_peer':
        return peers.sendPeer(args.target, args.text, { seat: args.seat });
      case 'read_peer':
        if (args.history) return await peers.readHistory(args.target, { limit: args.limit || 50, after: args.after });
        return peers.readPeer(args.target, args.limit || 20);
      default: return { ok: false, error: 'Not a built-in tool' };
    }
  }

  async function executeAnyTool(name, rawArgs) {
    const args = (rawArgs && rawArgs._unparsed) ? {} : (rawArgs || {});
    if (BUILTIN_SPECS.some(s => s.name === name)) {
      if (name === 'sh' && !allowShell) return { ok: false, error: 'Shell tool disabled by AGENT_ALLOW_SHELL=0' };
      if (rawArgs && rawArgs._unparsed) return { ok: false, error: 'Arguments were invalid JSON' };
      return executeBuiltin(name, args);
    }
    return brain.executeTool(name, args);
  }

  function buildApiMessages() {
    return [{ role: 'system', content: buildSystemPrompt() }].concat(history);
  }

  async function runTurnInner(userText, origin = 'user', images = []) {
    const controller = new AbortController();
    activeAbort = controller;
    busy = true;
    const signal = controller.signal;

    const textPart = String(userText || '');
    let userContent = textPart;
    if (Array.isArray(images) && images.length) {
      userContent = [];
      if (textPart) userContent.push({ type: 'text', text: textPart });
      for (const im of images) {
        if (im && typeof im.dataUrl === 'string' && im.dataUrl.startsWith('data:image/')) {
          userContent.push({ type: 'image_url', image_url: { url: im.dataUrl } });
        }
      }
      if (!userContent.length) userContent = textPart;
    }
    history.push({ role: 'user', content: userContent });
    let lastContent = '';
    let stepsDone = 0;
    let stoppedEarly = false;
    let lastFailSig = null;
    let consecSameFails = 0;
    let bugLoopReason = '';

    try {
      for (let step = 1; step <= maxSteps; step++) {
        if (signal.aborted) { stoppedEarly = true; break; }
        stepsDone = step;
        if (pruneOldImages(2)) saveHistory();
        trimHistoryInBatch();
        onEvent({ kind: 'model-step', step });

        const res = await modelClient.complete({
          messages: buildApiMessages(),
          tools: openaiTools(),
          signal,
          onToken: (text) => onEvent({ kind: 'model-token', text }),
        });

        const assistantMsg = { role: 'assistant', content: res.content || '' };
        if (res.toolCalls && res.toolCalls.length) assistantMsg.tool_calls = res.toolCalls;
        history.push(assistantMsg);
        if (res.content) {
          lastContent = res.content;
          onEvent({ kind: 'assistant-text', text: res.content });
        }

        if (!res.toolCalls || !res.toolCalls.length) {
          saveHistory();
          return { ok: true, replyText: res.content || '', steps: stepsDone, aborted: false };
        }

        // Execute every requested tool call and ALWAYS push matching tool result for each id (API invariant).
        for (const tc of res.toolCalls) {
          const name = tc.function ? tc.function.name : '';
          const tcId = tc.id || ('call_' + Math.random().toString(36).slice(2));
          let out;
          const toolT0 = Date.now();
          if (signal.aborted) {
            out = { ok: false, error: 'Skipped — turn aborted by operator' };
          } else {
            const tArgs = parseToolArgs(tc);
            onEvent({ kind: 'tool-call', name, args: tArgs });
            try { out = await executeAnyTool(name, tArgs); }
            catch (e) { out = { ok: false, error: String(e && e.message || e).slice(0, 1000) }; }
            onEvent({ kind: 'tool-result', name, ok: Boolean(out && out.ok), preview: safeStringify(out, 300) });
            // Track genuine failure-loop signal (identical tool + args + error repeating consecutively):
            if (out && out.ok === false) {
              const sig = name + ':' + safeStringify(tArgs || {}, 2000) + '|' + String(out.error || '').slice(0, 120);
              if (sig === lastFailSig) consecSameFails += 1;
              else { lastFailSig = sig; consecSameFails = 1; }
            } else {
              lastFailSig = null;
              consecSameFails = 0;
            }
          }
          // Append-only audit of EVERY tool invocation (survives /clear, history trims and restarts — lives in journal.jsonl):
          if (typeof brain.journalEntry === 'function') {
            brain.journalEntry({
              op: 'toolCall', origin: 'local-model', toolCallId: tcId, name,
              ok: Boolean(out && out.ok), durationMs: Date.now() - toolT0,
              args: summarizeToolArgs(parseToolArgs(tc)),
              error: out && out.ok === false ? String(out.error || '').slice(0, 400) : undefined,
            });
          }
          history.push({ role: 'tool', tool_call_id: tcId, content: safeStringify(out, 30000) });
        }
        saveHistory();
        if (signal.aborted) { stoppedEarly = true; break; }
        if (failLoopLimit > 0 && consecSameFails >= failLoopLimit) {
          bugLoopReason = 'identical tool call failed ' + consecSameFails + ' times in a row (' + String(lastFailSig || '').slice(0, 220) + ')';
          onEvent({ kind: 'error', error: 'Stopped on real bug loop — ' + bugLoopReason });
          break;
        }
      }
      saveHistory();
      if (bugLoopReason) {
        const msg = '(Stopped on real failure loop: ' + bugLoopReason + ')';
        return { ok: false, replyText: lastContent ? lastContent + '\n' + msg : msg, steps: stepsDone, aborted: false, bugLoop: true, reason: bugLoopReason };
      }
      return { ok: !stoppedEarly, replyText: lastContent || (stoppedEarly ? '(Turn stopped.)' : '(Explicit step budget ' + maxSteps + ' reached — pausing turn cleanly with context saved.)'), steps: stepsDone, aborted: stoppedEarly };
    } catch (err) {
      // If model request failed mid-turn, ensure trailing assistant tool_calls have matching tool results:
      trimHistoryInBatch();
      saveHistory();
      const msg = String(err && err.message || err);
      onEvent({ kind: 'error', error: msg });
      return { ok: false, replyText: '(model call error: ' + msg + ')', steps: stepsDone, error: msg };
    } finally {
      busy = false;
      activeAbort = null;
    }
  }

  const api = {
    runTurn(userText, origin = 'user', images = []) {
      const next = turnChain.then(() => runTurnInner(String(userText || ''), origin, images));
      turnChain = next.catch(() => {});
      return next;
    },
    stop() {
      if (activeAbort) activeAbort.abort();
      return { ok: true, stopping: Boolean(activeAbort) };
    },
    get busy() { return busy; },
    getHistory() { return history.slice(); },
    clearHistory() { history = []; saveHistory(); return { ok: true }; },
    executeAnyTool,
    openaiTools,
  };

  return api;
}

module.exports = { createAgentLoop, shExec, httpGetText, BUILTIN_SPECS };
