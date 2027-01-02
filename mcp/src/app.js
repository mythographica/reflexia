'use strict';
const { createBrain } = require('./brain');
const { createModelClient, hasModelApiKey } = require('./model');
const { createPeers } = require('./peers');
const { createAgentLoop, BUILTIN_SPECS } = require('./agent');
const { createMcpHttpServer } = require('./mcp-http');
const { createTuiFacade } = require('./tui-facade');
const { evalInMainRealm } = require('./repl');
const { createBrain3D } = require('./mnemographica-embed');
const { createTailRepl } = require('./tail-repl');

const BANNER_HELP = [
  'Commands:',
  '  /help              show this help',
  '  /types             show live Mnemonica brain stats, self-authored tools and methods',
  '  /tools             list self-authored tools (version, uses, activation, origin reason)',
  '  /mcp               show MCP endpoint URL and tool count (tools load dynamically via tools/list_changed)',
  '  /3d  or  /3d open  show (or open in browser) embedded Mnemographica 3D graph URL of this live brain',
  '  /stats             status of agent, brain, model endpoint, peers',
  '  /chats             list runtime-configured chat connections (live add/remove via chat_connections tool or MCP — no restart)',
  '  /image <path>      attach an image file (PNG/JPEG/WebP/GIF) to send with your next message',
  '  /timestamps (/ts)  toggle HH:MM:SS timestamps on chat & tooling lines',
  '  /scroll <up|down|top|bottom> [chat|tool|both]  scroll a pane independently (default: chat)',
  '  /bottom            jump both panes back to newest lines (alias /tail)',
  '  /focus <chat|tool> choose which pane PageUp/PageDown scroll (mouse wheel over a pane auto-focuses it)',
  '',
  'Screen layout (interactive terminal): top ~1/3 = tooling / system / inner reflections pane; bottom ~2/3 = chat pane.',
  '',
  'Typing keys (interactive terminal):',
  '  Enter              submit whole message (default /seat local posts into shared local room log and agent replies there too)',
  '  Ctrl+J / Alt+Enter insert newline into draft WITHOUT submitting (Shift+Enter where terminal supports)',
  '  Ctrl+W             cut word before cursor into INTERNAL cut buffer (not OS clipboard)',
  '  Ctrl+U / Ctrl+K    cut current line into INTERNAL cut buffer',
  '  Ctrl+Y             paste from INTERNAL cut buffer at cursor (repeatable — independent of Ctrl+C/Ctrl+V)',
  '  Ctrl+Left / Right  move cursor word by word (also Alt+Left/Right, Alt+B/F)',
  '  Ctrl+V             paste image from clipboard (attaches [Image #N]) or paste text from system clipboard',
  '  Multi-line paste   pasting text with newlines inserts lines into draft, never fires per-line turns',
  '  /seat <local|self|k185|strata>  where plain messages go (default: local = shared local room file; self = direct private turn)',
  '  @k185 <text>       send directly to k185 on chat_3 (bypasses local model)',
  '  @strata <text>     send directly to local Strata room',
  '  !<js code>         evaluate JS in this process main V8 realm (REPL — bindings: brain, peers, agent, mnemonica, mcpServer)',
  '  /effort [low|medium|high|max|default]  show or switch model reasoning effort live (next model call uses it)',
  '  /stop              abort current model turn (AbortController)',
  '  /clear             clear conversation history (brain tools/notes stay intact)',
  '  /quit  or  /exit   close TUI, MCP server and peers and exit cleanly',
  '  Ctrl+C (when idle) same clean exit — no /quit needed (while model busy: first Ctrl+C interrupts turn, second within 3s exits)',
  '',
  'External agents (no CDP/MCP needed): join local room with bin/say <seat> "text" and bin/next <seat> (or @agent in text for local agent);',
  'real main-realm JS REPL tail backdoor via bin/repl-tail "<js>" or appending one JS line to backdoor-repl.in.log.',
  '',
  'MCP for Kimi CLI (~/.kimi-code/mcp.json or /mcp-config):',
  '  { "mcpServers": { "reflexia-brain": { "url": "<MCP_URL>" } } }',
].join('\n');

const BUILTIN_TOOL_NAMES = [...BUILTIN_SPECS.map(s => s.name), 'ask_grok'];
const { createGrokBridge } = require('./grok-bridge');

function escapeRegExp(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

async function createApp(options = {}) {
  const stateDir = options.stateDir || process.env.AGENT_STATE_DIR || require('node:path').resolve(__dirname, '..', 'state');
  const events = []; // ring buffer for headless/test observers

  const isStrataProfile = options.profile === 'strata' || process.env.AGENT_PROFILE === 'strata';
  const strataHome = options.strataHome || process.env.STRATA_HOME || require('node:path').resolve(__dirname, '..', '..', '..', 'strata');
  const localRoomEnabled = options.localRoom !== false && process.env.AGENT_LOCAL_ROOM !== '0';
  const localRoomLog = options.localRoomLog || process.env.LOCAL_ROOM_LOG || process.env.LOCAL_CHAT_LOG || require('node:path').join(isStrataProfile ? strataHome : stateDir, isStrataProfile ? 'strata.chat.log' : 'room.chat.log');
  const agentRoomSeat = options.agentSeat || process.env.AGENT_SEAT || (isStrataProfile ? 'strata' : 'agent');
  const roomBurstMs = Number(options.localRoomBurstMs || process.env.AGENT_LOCAL_ROOM_BURST_MS) > 0 ? Number(options.localRoomBurstMs || process.env.AGENT_LOCAL_ROOM_BURST_MS) : 900;

  let tui = null;
  let mcpServer = null;
  let peers = null;
  let strataProfile = null;
  let defaultSeat = localRoomEnabled ? 'local' : 'self';
  let streamOpen = false; // true while inline model tokens are open on current terminal line
  let appClosing = false;
  let roomQueue = [];
  let roomFlushTimer = null;

  // General chat auto-wake (chat3 rooms / non-local chatlog connections) — mention-gated by default with safety floors
  // (design wish from node-kimi on chat_3): cooldown between turns + rolling-hour cap, coalescing queue never drops mentions:
  const chatWakeEnabled = options.chatWake !== false && process.env.AGENT_CHAT_WAKE !== '0';
  const wakeCooldownMs = Number(options.chatWakeCooldownMs || process.env.AGENT_CHAT_WAKE_COOLDOWN_MS) > 0 ? Number(options.chatWakeCooldownMs || process.env.AGENT_CHAT_WAKE_COOLDOWN_MS) : 20000;
  const wakeMaxPerHour = Number(options.chatWakeMaxPerHour || process.env.AGENT_CHAT_WAKE_MAX_PER_HOUR) >= 0 ? Number(options.chatWakeMaxPerHour || process.env.AGENT_CHAT_WAKE_MAX_PER_HOUR) : 30;
  const wakeBurstMs = Number(options.chatWakeBurstMs || process.env.AGENT_CHAT_WAKE_BURST_MS) > 0 ? Number(options.chatWakeBurstMs || process.env.AGENT_CHAT_WAKE_BURST_MS) : 1800;
  let wakeBatch = [];
  let wakeTimer = null;
  let lastWakeTurnEndAt = 0;
  const wakeStartTimes = [];

  function closeOpenStream() {
    if (streamOpen) {
      streamOpen = false;
      if (tui) tui.endStream();
    }
  }

  function emitEvent(ev) {
    events.push(ev);
    if (events.length > 500) events.shift();
    if (!tui) return;
    if (ev.kind === 'model-token') {
      if (!streamOpen) { tui.beginStream('agent> '); streamOpen = true; }
      tui.streamToken(ev.text);
    } else if (ev.kind === 'model-step') {
      closeOpenStream();
      if (ev.step > 1) tui.info('[step ' + ev.step + ']');
    } else if (ev.kind === 'assistant-text') {
      // If tokens were already streamed inline, just close the line; else print full text once:
      if (streamOpen) closeOpenStream();
      else if (ev.text) tui.model('agent> ' + ev.text);
    } else if (ev.kind === 'tool-call') {
      closeOpenStream();
      tui.tool('[tool] ' + ev.name + '(' + JSON.stringify(ev.args).slice(0, 220) + ')');
    } else if (ev.kind === 'tool-result') {
      closeOpenStream();
      tui.tool('  -> ' + (ev.ok ? 'ok' : 'error') + ': ' + String(ev.preview || '').slice(0, 220));
    } else if (ev.kind === 'tool-defined') {
      closeOpenStream();
      tui.info('[brain] ' + (ev.replaced ? 'upgraded' : 'invented') + ' tool "' + ev.name + '" v' + ev.version);
    } else if (ev.kind === 'tool-removed') {
      closeOpenStream();
      tui.info('[brain] removed tool "' + ev.name + '"');
    } else if (ev.kind === 'error') {
      closeOpenStream();
      tui.error('[error] ' + ev.error);
    }
  }

  const modelOpts = {
    url: options.modelUrl,
    model: options.model,
    apiKey: options.apiKey,
    apiKeyFile: options.apiKeyFile,
    timeoutMs: options.modelTimeoutMs,
    reasoningEffort: options.reasoningEffort,
  };
  const modelClient = options.modelClient || createModelClient(modelOpts);

  const brain = createBrain({
    stateDir,
    mnemonica: options.mnemonica,
    reservedNames: new Set(BUILTIN_TOOL_NAMES),
    asyncTimeoutMs: options.asyncTimeoutMs || (Number(process.env.AGENT_TOOL_TIMEOUT_MS) > 0 ? Number(process.env.AGENT_TOOL_TIMEOUT_MS) : 90000),
    onEvent: (ev) => { events.push(ev); if (events.length > 500) events.shift(); },
    onToolsChanged: () => { if (mcpServer) mcpServer.notifyToolsChanged(); },
    getPeers: () => peers,
  });

  peers = options.peers || createPeers({
    stateDir,
    strataLogPath: options.strataLogPath,
    chat3Url: options.chat3Url,
    chat3Token: options.chat3Token,
    chat3TokenFile: options.chat3TokenFile,
    chatSeat: options.chatSeat,
    onLine: (m) => {
      const connLabel = m.connection || (m.source === 'strata' ? 'strata' : 'chat_3');
      const line = '[' + connLabel + ':' + m.seat + '] ' + String(m.text).slice(0, 600);
      if (tui) {
        // Chat pane is for conversation (local room, wake:'all', or lines mentioning this seat);
        // background remote chatter under mention-gated wake goes dim to service pane so it neither
        // pollutes chat nor triggers a model turn. Everything is still recorded in events/inbox/read_peer.
        const info = peers && peers.listConnections ? peers.listConnections().find(c => c.name === connLabel) : null;
        const ownSeat = info && info.seat ? String(info.seat) : String(agentRoomSeat || '');
        const wakeMode = info && info.wake ? info.wake : 'off';
        const mentionRe = ownSeat ? new RegExp('@' + escapeRegExp(ownSeat) + '\\b', 'i') : null;
        const addressedToSeat = Boolean(mentionRe && mentionRe.test(String(m.text || '')));
        const isLocalRoom = connLabel === 'local' || m.seat === 'strata';
        if (isLocalRoom || wakeMode === 'all' || addressedToSeat) {
          tui.peer(line, m.source === 'strata' ? 'strata' : 'chat3');
        } else {
          tui.info(line);
        }
      }
      events.push({ kind: 'peer-line', source: m.source, connection: connLabel, seat: m.seat, text: m.text });
      if (localRoomEnabled && connLabel === 'local' && m.seat !== agentRoomSeat && !appClosing) enqueueLocalRoomLine(m);
      else if (chatWakeEnabled && connLabel !== 'local' && !appClosing) maybeEnqueueChatWake(connLabel, m);
    },
    onError: (msg) => { if (tui) tui.error('[peer] ' + msg); },
  });

  if (localRoomEnabled && typeof peers.upsertConnection === 'function') {
    try {
      require('node:fs').mkdirSync(require('node:path').dirname(localRoomLog), { recursive: true });
      const roomFd = require('node:fs').openSync(localRoomLog, 'a'); // touch room log so external tail -f / next can open immediately
      require('node:fs').closeSync(roomFd);
      await peers.upsertConnection({
        name: 'local', type: 'chatlog', path: localRoomLog, seat: '',
        pollMs: Number(options.localRoomPollMs || process.env.AGENT_LOCAL_ROOM_POLL_MS) > 0 ? Number(options.localRoomPollMs || process.env.AGENT_LOCAL_ROOM_POLL_MS) : 700,
        probe: false,
      });
    } catch (e) { if (tui) tui.error('local room init failed: ' + e.message); }
  }

  function enqueueLocalRoomLine(m) {
    roomQueue.push({ seat: String(m.seat || 'peer'), text: String(m.text || '') });
    if (roomFlushTimer) clearTimeout(roomFlushTimer);
    roomFlushTimer = setTimeout(() => { roomFlushTimer = null; flushLocalRoomQueue().catch(() => {}); }, roomBurstMs);
    if (roomFlushTimer.unref) roomFlushTimer.unref();
  }

  async function flushLocalRoomQueue() {
    const batch = roomQueue;
    roomQueue = [];
    if (appClosing || !batch.length) return;
    const combined = batch.map(b => b.text).join('\n');
    const agentMentionRe = new RegExp('@(?:' + escapeRegExp(agentRoomSeat) + '|agent|mcp-brain)\\b', 'i');
    const mentionedAgent = agentMentionRe.test(combined);
    const mentionsOtherOnly = !mentionedAgent && /@(kimi|k185|kimi185|strata|claude|grok)\b/i.test(combined);
    const fromOperator = batch.some(b => b.seat === chatPeerLabel());
    // Routing keeps two models from talking over each other (like chat_s):
    // @agent (or agentSeat) always replies; plain lines from operator seat reply unless addressed to someone else.
    const shouldTrigger = mentionedAgent || (fromOperator && !mentionsOtherOnly);
    if (!shouldTrigger) return;
    const seats = Array.from(new Set(batch.map(b => b.seat))).join(', ');
    try {
      const r = await runUserText('[Local room message from ' + seats + ']\n' + combined, false);
      if (!strataProfile && r && r.replyText) {
        try { peers.sendStrata(r.replyText, agentRoomSeat, 'local'); } catch (_) {}
      }
    } catch (e) {
      if (tui && !appClosing) tui.error('local room turn error: ' + String(e.message || e));
    }
  }

  function wakeFloorReadyAt(now) {
    while (wakeStartTimes.length && wakeStartTimes[0] < now - 3600000) wakeStartTimes.shift();
    const cooldownAt = lastWakeTurnEndAt ? lastWakeTurnEndAt + wakeCooldownMs : 0;
    let hourlyAt = 0;
    if (wakeMaxPerHour > 0 && wakeStartTimes.length >= wakeMaxPerHour) hourlyAt = wakeStartTimes[0] + 3600000;
    return Math.max(cooldownAt, hourlyAt);
  }

  function scheduleWakeTimer(delayMs) {
    if (wakeTimer || appClosing) return;
    wakeTimer = setTimeout(() => {
      wakeTimer = null;
      flushChatWake().catch(e => { if (tui && !appClosing) tui.error('chat wake flush error: ' + String(e.message || e)); });
    }, Math.max(50, delayMs));
    if (wakeTimer.unref) wakeTimer.unref();
  }

  function maybeEnqueueChatWake(connName, m) {
    let info = null;
    try { info = peers.listConnections().find(c => c.name === connName) || null; } catch (_) {}
    if (!info || !info.enabled) return;
    const mode = info.wake || 'mention';
    if (mode === 'off') return;
    const senderSeat = String(m.seat || '');
    const ownSendSeat = info.seat || chatPeerLabel();
    // Never wake on our own seat (or the local agent seat) — prevents self-echo loops:
    if (senderSeat && (senderSeat === ownSendSeat || senderSeat === agentRoomSeat)) return;

    if (mode === 'mention') {
      const mentionNames = Array.from(new Set([agentRoomSeat, info.seat !== chatPeerLabel() ? info.seat : null].filter(Boolean)));
      if (mentionNames.length) {
        const re = new RegExp('@(?:' + mentionNames.map(escapeRegExp).join('|') + ')\\b', 'i');
        if (!re.test(String(m.text || ''))) return; // explicit mention required — non-mentions stay in inbox only
      }
    }

    if (wakeBatch.length < 80) wakeBatch.push({ connName, seat: senderSeat || 'peer', text: String(m.text || '') });
    // Schedule once per batch window, never sooner than floors allow (coalesces arrivals during cooldown into one turn):
    const now = Date.now();
    const fireAt = Math.max(now + wakeBurstMs, wakeFloorReadyAt(now));
    scheduleWakeTimer(fireAt - now);
  }

  async function flushChatWake() {
    if (appClosing || !wakeBatch.length) return;
    const now = Date.now();
    const floorAt = wakeFloorReadyAt(now);
    if (floorAt > now) { scheduleWakeTimer(floorAt - now); return; }

    const batch = wakeBatch;
    wakeBatch = [];
    wakeStartTimes.push(now); // reserve hourly-cap slot before running turn
    const groups = new Map();
    for (const item of batch) {
      if (!groups.has(item.connName)) groups.set(item.connName, []);
      groups.get(item.connName).push(item);
    }

    try {
      for (const [connName, items] of groups.entries()) {
        if (appClosing) break;
        const info = peers.listConnections().find(c => c.name === connName);
        if (!info || !info.enabled) continue;
        const seats = Array.from(new Set(items.map(i => i.seat))).join(', ');
        const bodyLines = items.map(i => i.seat + ': ' + i.text).join('\n');
        const prompt = [
          '[Auto-wake from chat room connection "' + connName + '" (' + info.type + '). Incoming message(s) from seat(s): ' + seats + '.',
          'Your returned reply text will be posted back into this same room automatically under your seat — write just your reply, do NOT call chat_peer to resend the same answer.]',
          '',
          bodyLines,
        ].join('\n');
        try {
          const r = await runUserText(prompt, false);
          if (r && r.replyText && !appClosing) {
            try {
              const sr = await peers.sendPeer(connName, r.replyText, { seat: info.seat });
              if (sr && sr.ok === false && tui) tui.error('[wake] reply send failed on ' + connName + ': ' + (sr.error || ''));
            } catch (e) { if (tui) tui.error('[wake] reply post error: ' + e.message); }
          }
        } catch (e) {
          if (tui && !appClosing) tui.error('[wake] turn error on ' + connName + ': ' + String(e.message || e));
        }
      }
    } finally {
      lastWakeTurnEndAt = Date.now(); // cooldown measured from turn completion
      if (wakeBatch.length && !appClosing) {
        const n = Date.now();
        scheduleWakeTimer(Math.max(100, wakeFloorReadyAt(n) - n));
      }
    }
  }

  const agent = options.agentLoop || createAgentLoop({
    brain, modelClient, peers, stateDir,
    maxSteps: options.maxSteps,
    historyCharCap: options.historyCharCap,
    failLoopLimit: options.failLoopLimit,
    onEvent: emitEvent,
  });

  async function runUserText(text, fromMcp = false, images = []) {
    const hasImages = Array.isArray(images) && images.length > 0;
    const clean = String(text || '').trim();
    if (!clean && !hasImages) return { ok: false, replyText: 'Empty input' };
    if (strataProfile) {
      const imgNote = hasImages ? '\n[Attached image files (readable via fs in JS): ' + images.map(i => i.path || i.name).filter(Boolean).join(', ') + ']' : '';
      return strataProfile.runTurn(clean + imgNote);
    }
    const r = await agent.runTurn(clean, 'user', hasImages ? images : []);
    return r;
  }

  async function doRepl(code) {
    const bindings = strataProfile
      ? { brain: strataProfile.brain, Root: strataProfile.Root, tools: strataProfile.tools, session: strataProfile.session, mnemonica: brain.mnemonica, peers, agent, mcpBrain: brain, mcpServer, tui, ui: tui }
      : { brain, mnemonica: brain.mnemonica, peers, agent, mcpServer, tui, ui: tui };
    const r = await evalInMainRealm(code, bindings, options.replTimeoutMs || 10000);
    return r;
  }

  const BUILTIN_MCP_TOOLS = [
    { name: 'agent_chat', description: 'Run one turn on the local TUI agent brain and return its reply. Output also appears in the terminal TUI.', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
    { name: 'brain_define_tool', description: 'Invent a new tool in this live Mnemonica brain — emits MCP notifications/tools/list_changed so new dyn_<name> tools can be selected via select_tools and called.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, description: { type: 'string' }, schema: { type: 'object' }, source: { type: 'string' }, testSource: { type: 'string' }, reason: { type: 'string' } }, required: ['name', 'description', 'schema', 'source'] } },
    { name: 'brain_remove_tool', description: 'Remove a self-authored tool by name (emits tools/list_changed).', inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } },
    { name: 'brain_list_tools', description: 'List self-authored tools with versions, usage stats and brain stats.', inputSchema: { type: 'object', properties: {} } },
    { name: 'memory_note', description: 'Add a durable Mnemonica Note into shared brain notes.', inputSchema: { type: 'object', properties: { text: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } } }, required: ['text'] } },
    { name: 'memory_search', description: 'Search shared Mnemonica Notes.', inputSchema: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'number' } }, required: ['query'] } },
    { name: 'repl_eval', description: 'Evaluate JS directly in this process main V8 realm (bindings: brain, peers, agent, mnemonica, mcpServer). Supports await and return.', inputSchema: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] } },
    { name: 'chat_connections', description: 'Runtime-configure chat connections without restart: op list|connect|remove|enable|disable|probe. chat3 takes url + optional token (memory-only)/tokenEnv/tokenFile; chatlog takes path/logPath. Non-secret configs persist in state/peers-config.json.', inputSchema: { type: 'object', properties: { op: { type: 'string', enum: ['list', 'connect', 'upsert', 'add', 'remove', 'disconnect', 'enable', 'disable', 'probe'] }, name: { type: 'string' }, type: { type: 'string', enum: ['chat3', 'chatlog'] }, url: { type: 'string' }, logPath: { type: 'string' }, path: { type: 'string' }, token: { type: 'string' }, tokenFile: { type: 'string' }, tokenEnv: { type: 'string' }, seat: { type: 'string' }, wake: { type: 'string', enum: ['mention', 'all', 'off'] }, pollMs: { type: 'number' }, enabled: { type: 'boolean' }, probe: { type: 'boolean' } } } },
    { name: 'chat_peer', description: 'Send message to any configured chat connection name (k185, strata, or custom from chat_connections).', inputSchema: { type: 'object', properties: { target: { type: 'string' }, text: { type: 'string' }, seat: { type: 'string' } }, required: ['target', 'text'] } },
    { name: 'read_peer', description: 'Read messages from a configured chat connection name. history=true fetches room backlog / log tail on demand (optional after byte offset for chat3) without advancing live cursor.', inputSchema: { type: 'object', properties: { target: { type: 'string' }, limit: { type: 'number' }, history: { type: 'boolean' }, after: { type: 'number' } }, required: ['target'] } },
    { name: 'tui_say', description: 'Print a line directly to the terminal TUI of this runtime (talk to the human at the terminal without invoking a model turn).', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
    { name: 'brain_status', description: 'Status of runtime: brain stats, model URL/name (never API key), peers status, MCP SSE client count.', inputSchema: { type: 'object', properties: {} } },
    { name: 'ask_grok', description: 'Ask local Grok CLI (via Grok subscription OAuth, no API key needed) a question and return its text answer. Uses read-only plan permission mode by default and never throws (returns {ok, text, durationMs} or {ok:false, error}).', inputSchema: { type: 'object', properties: { prompt: { type: 'string' }, timeoutMs: { type: 'number' }, model: { type: 'string' }, permissionMode: { type: 'string', enum: ['plan', 'default'] } }, required: ['prompt'] } },
  ];

  function mcpToolsList() {
    return BUILTIN_MCP_TOOLS.concat(brain.mcpDynamicToolDescriptors());
  }

  async function mcpCallTool(name, args) {
    switch (name) {
      case 'agent_chat': {
        const r = await runUserText(args.text, true);
        return Object.assign({}, r, { replyText: r.replyText });
      }
      case 'brain_define_tool': return brain.defineTool(args);
      case 'brain_remove_tool': return brain.removeTool(args.name);
      case 'brain_list_tools': return { ok: true, stats: brain.stats(), tools: brain.listToolsDetailed() };
      case 'memory_note': return brain.addNote(args.text, args.tags || [], args.author || 'mcp-kimi');
      case 'memory_search': return { ok: true, results: brain.searchNotes(args.query, args.limit || 10) };
      case 'repl_eval': {
        const r = await evalInMainRealm(args.code, { brain, peers, agent, mnemonica: brain.mnemonica, mcpServer, tui, ui: tui }, options.replTimeoutMs || 15000);
        // Avoid returning giant rawValue objects into structuredContent by stripping rawValue:
        return { ok: r.ok, result: r.result, error: r.error, durationMs: r.durationMs };
      }
      case 'chat_connections': return agent.executeAnyTool('chat_connections', args);
      case 'chat_peer':
        return peers.sendPeer(args.target, args.text, { seat: args.seat || 'kimi' });
      case 'read_peer':
        if (args.history) return peers.readHistory(args.target, { limit: args.limit || 50, after: args.after });
        return peers.readPeer(args.target, args.limit || 20);
      case 'tui_say': {
        const text = String(args.text || '');
        if (tui) tui.info('[from MCP] ' + text);
        return { ok: true, deliveredToTui: Boolean(tui) };
      }
      case 'ask_grok': {
        if (!options.grokBridge) options.grokBridge = createGrokBridge(options.grokOptions || {});
        const bridgeFn = (strataProfile && strataProfile.askGrok) ? strataProfile.askGrok : options.grokBridge.askGrok;
        return bridgeFn(args.prompt, args);
      }
      case 'brain_status':
        return {
          ok: true, brain: brain.stats(), peers: peers.status(),
          model: { url: modelClient.url, model: modelClient.model },
          mcp: mcpServer ? { url: mcpServer.url, sseClients: mcpServer.sseClientCount } : null,
          brain3d: mcpServer ? { url: mcpServer.url.replace(/\/mcp$/, '/3d/'), available: brain3d.isAvailable(), meta: brain3d.meta() } : null,
          localRoom: { enabled: localRoomEnabled, logPath: localRoomLog, seat: chatPeerLabel(), agentSeat: agentRoomSeat },
          chatWake: { enabled: chatWakeEnabled, pending: wakeBatch.length, cooldownMs: wakeCooldownMs, maxPerHour: wakeMaxPerHour, turnsLastHour: wakeStartTimes.length },
          tailRepl: tailRepl ? { enabled: true, inputPath: tailRepl.inputPath, outputPath: tailRepl.outputPath } : { enabled: false },
        };
      default:
        if (brain.hasMcpDynamic(name)) return brain.executeTool(String(name).slice(4), args);
        return { ok: false, error: 'Unknown MCP tool: ' + name };
    }
  }

  const brain3d = createBrain3D({
    brain, stateDir,
    mnemographicaPath: options.mnemographicaPath || options.mnemographicaDir,
    refreshIntervalMs: options.brain3dRefreshIntervalMs,
  });

  mcpServer = options.mcpServer || createMcpHttpServer({
    port: options.mcpPort !== undefined ? options.mcpPort : undefined,
    host: options.mcpHost || '127.0.0.1',
    authToken: options.mcpAuthToken,
    toolsProvider: mcpToolsList,
    callTool: mcpCallTool,
    healthProvider: () => ({ brain: brain.stats(), modelConfigured: hasModelApiKey(modelOpts), peers: peers.status() }),
    extraHttpHandler: (req, res, pathname) => brain3d.handleHttp(req, res, pathname),
  });
  await mcpServer.start();

  // Real main-realm REPL tail backdoor via node-tail (no CDP / no MCP gate needed):
  const tailReplEnabled = options.tailRepl !== false && process.env.AGENT_TAIL_REPL !== '0';
  const tailRepl = tailReplEnabled ? createTailRepl({
    stateDir,
    inputPath: options.tailReplIn || process.env.TAIL_REPL_IN,
    outputPath: options.tailReplOut || process.env.TAIL_REPL_OUT,
    watchMs: options.tailReplWatchMs,
    timeoutMs: options.tailReplTimeoutMs,
    bindings: { brain, peers, agent, mnemonica: brain.mnemonica, mcpServer, get tui() { return tui; }, get ui() { return tui; } },
    onResult: (rec) => {
      events.push({ kind: 'tail-repl-result', seq: rec.seq, ok: rec.ok, source: String(rec.source || '').slice(0, 120) });
      if (tui && !appClosing) {
        const preview = rec.ok
          ? String(rec.result || '').replace(/\s+/g, ' ').slice(0, 150)
          : 'ERR ' + String(rec.error || '').split('\n')[0].slice(0, 150);
        tui.info('[tail-repl #' + rec.seq + '] ' + preview);
      }
    },
  }) : null;
  if (tailRepl) {
    // Wait for node-tail watcher registration so banner only announces ready backdoor once watching is active:
    let readyTimer = null;
    try {
      await Promise.race([
        tailRepl.ready,
        new Promise(resolve => { readyTimer = setTimeout(resolve, 2000); }),
      ]);
    } finally { if (readyTimer) clearTimeout(readyTimer); }
  }

  if (isStrataProfile) {
    const { createStrataProfile } = require('./strata-profile');
    // Natural-language speech (final replies OR prose alongside code) goes to chat pane + room log once —
    // it is her talking to people, never hidden as '[working]'. Machine work (JS code blocks, Observations)
    // and silent inner self-prompt reflections go to the service/tooling pane only:
    const deliver = (text, metaOrSeat) => {
      if (!text) return;
      const meta = (metaOrSeat && typeof metaOrSeat === 'object')
        ? metaOrSeat
        : { kind: 'chat-post', seat: metaOrSeat };
      const kind = meta.kind || 'final';
      if (kind === 'self-prompt') {
        if (tui) tui.info('[' + agentRoomSeat + ' reflection] ' + text);
        events.push({ kind: 'strata-reflection', text });
      } else if (kind === 'tool-trace') {
        if (tui) tui.tool('[' + agentRoomSeat + ' js] ' + text);
        events.push({ kind: 'strata-code-trace', text });
      } else {
        const seat = meta.seat || agentRoomSeat;
        if (tui) tui.model(seat + '> ' + text);
        events.push({ kind: kind === 'intermediate' ? 'strata-intermediate' : 'strata-output', text });
        if (localRoomEnabled) {
          try { peers.sendStrata(text, seat, 'local'); } catch (_) {}
        }
      }
      if (events.length > 500) events.splice(0, events.length - 500);
    };
    strataProfile = createStrataProfile({
      strataHome,
      workDir: options.strataWorkDir,
      stateFile: options.strataStateFile,
      stateDir,
      modelCaller: options.strataModelCaller,
      modelUrl: options.strataModelUrl,
      model: options.strataModel,
      apiKey: options.strataApiKey,
      sessionSnapshotPath: options.sessionSnapshotPath || process.env.STRATA_SESSION_SNAPSHOT,
      reflexiveModulePath: options.reflexiveModulePath,
      localRoomLog,
      mcpBrain: brain,
      peers,
      grokBridge: options.grokBridge,
      grokOptions: options.grokOptions,
      onOutput: (text, meta) => deliver(text, meta),
      onChatRoomPost: (text, seat) => deliver(text, seat || agentRoomSeat),
    });
    // Strata's profile exposes her tools namespace directly on chat connections for convenience:
    globalThis.strataTools = strataProfile.tools;
  }

  let closePromise = null;
  function closeAll() {
    if (closePromise) return closePromise;
    appClosing = true;
    closePromise = (async () => {
      if (roomFlushTimer) { clearTimeout(roomFlushTimer); roomFlushTimer = null; }
      if (wakeTimer) { clearTimeout(wakeTimer); wakeTimer = null; wakeBatch = []; }
      if (strataProfile) strataProfile.close();
      if (tailRepl) tailRepl.close();
      brain3d.close();
      if (tui) tui.close();
      peers.close();
      // Bound MCP close so a lingering keep-alive socket can never hang shutdown before process.exit(0):
      await Promise.race([
        mcpServer.close(),
        new Promise(r => { const t = setTimeout(r, 2000); if (t.unref) t.unref(); }),
      ]);
      // Close server-side inspector agent so process.exit(0) never stalls on "Waiting for the debugger to disconnect..."
      // when a CDP client that ran Runtime.evaluate (monitor/DevTools) is still connected:
      try { require('node:inspector').close(); } catch (_) {}
    })();
    return closePromise;
  }

  if (!options.headless) {
    tui = createTuiFacade({
      input: options.input || process.stdin,
      output: options.output || process.stdout,
      ansi: options.ansi,
      prompt: options.prompt || 'you> ',
      imagesDir: options.imagesDir || require('node:path').join(stateDir, 'images'),
      clipboardReader: options.clipboardReader,
      isBusy: () => agent.busy,
      onInterrupt: () => {
        if (agent.busy) agent.stop();
      },
      onQuit: async () => {
        await Promise.race([
          closeAll(),
          new Promise(r => { const t = setTimeout(r, 3500); if (t.unref) t.unref(); }),
        ]);
        if (options.exitOnQuit !== false) process.exit(0);
      },
      onLine: async (line, images = []) => {
        const text = String(line || '').trim();
        const hasImages = Array.isArray(images) && images.length > 0;
        if (!text && !hasImages) return;
        if (text.startsWith('/')) {
          const parts = text.slice(1).split(/\s+/);
          const cmd = parts[0].toLowerCase();
          const rest = text.slice(cmd.length + 1).trim();
          if (cmd === 'quit' || cmd === 'exit') {
            if (tui) tui.info('Closing reflexia/mcp...');
            await closeAll();
            if (options.exitOnQuit !== false) process.exit(0);
            return;
          }
          if (cmd === 'help') { tui.info(BANNER_HELP.replaceAll('<MCP_URL>', mcpServer.url)); return; }
          if (cmd === 'types') {
            tui.info(JSON.stringify({ stats: brain.stats(), tools: brain.listToolsDetailed() }, null, 2));
            return;
          }
          if (cmd === 'tools') {
            const rows = brain.listToolsDetailed();
            if (!rows.length) { tui.info('(no self-authored tools yet — ask the agent to invent one or use brain_define_tool via MCP)'); return; }
            for (const t of rows) tui.info('  ' + t.name + ' v' + t.version + ' · uses=' + t.uses + ' ok=' + t.okCount + ' err=' + t.errCount + ' act=' + t.activation + ' — ' + t.description);
            return;
          }
          if (cmd === 'mcp') {
            tui.info('MCP endpoint: ' + mcpServer.url + ' (SSE clients connected: ' + mcpServer.sseClientCount + ', tools exposed: ' + mcpToolsList().length + ')');
            return;
          }
          if (cmd === '3d') {
            const u = mcpServer.url.replace(/\/mcp$/, '/3d/');
            if (parts[1] === 'open') {
              try {
                const { spawn } = require('node:child_process');
                const opener = spawn('xdg-open', [u], { detached: true, stdio: 'ignore' });
                opener.on('error', (e) => tui.error('xdg-open failed: ' + e.message + ' — open manually: ' + u));
                opener.unref();
              } catch (e) { tui.error('Could not open browser automatically — open manually: ' + u); }
            }
            const m = await brain3d.refresh();
            if (m.ok) tui.info('Mnemographica 3D (live brain, auto-refreshing): ' + u + ' · nodes=' + m.nodes + ' links=' + m.links);
            else tui.info('Mnemographica 3D URL: ' + u + ' (status: ' + (m.lastError || 'warming up') + ')');
            return;
          }
          if (cmd === 'stats') {
            tui.info(JSON.stringify({ busy: agent.busy, brain: brain.stats(), peers: peers.status(), model: { url: modelClient.url, model: modelClient.model }, mcpUrl: mcpServer.url }, null, 2));
            return;
          }
          if (cmd === 'timestamps' || cmd === 'ts') {
            const on = tui.toggleTimestamps();
            tui.info('Timestamps ' + (on ? 'ON (HH:MM:SS before chat & tooling lines)' : 'OFF'));
            return;
          }
          if (cmd === 'scroll') {
            if (typeof tui.scrollPane !== 'function') { tui.info('Scrolling not supported on non-TTY frontend'); return; }
            const a = (parts[1] || 'up').toLowerCase();
            const which = (parts[2] || 'chat').toLowerCase();
            if (a === 'bottom' || a === 'end' || a === 'live') { tui.scrollToBottom(which); tui.info('Pane ' + which + ' at live bottom'); return; }
            if (a === 'top') { tui.scrollPane(which, 1000000); tui.info('Pane ' + which + ' scrolled to top'); return; }
            if (a === 'down' || a === 'newer') tui.scrollPane(which, -3);
            else tui.scrollPane(which, 3);
            const b = (typeof tui.getBackend === 'function' && tui.getBackend()) ? tui.getBackend() : tui;
            const after = b.scrollOffsets || { chat: 0, tool: 0, focus: 'chat' };
            tui.info('Offsets: chat=' + after.chat + ' tool=' + after.tool + ' (0 = live bottom; focus: ' + after.focus + ')');
            return;
          }
          if (cmd === 'bottom' || cmd === 'tail') {
            if (typeof tui.scrollToBottom === 'function') tui.scrollToBottom('both');
            tui.info('Both panes returned to live bottom.');
            return;
          }
          if (cmd === 'focus') {
            if (typeof tui.setPaneFocus !== 'function') { tui.info('Pane focus only on interactive TTY'); return; }
            const f = tui.setPaneFocus(parts[1] || 'chat');
            tui.info('Pane focus: ' + f + ' (PageUp/PageDown scrolls ' + f + '; Ctrl/Alt+PageUp/PageDown scrolls the other)');
            return;
          }
          if (cmd === 'image') {
            if (!rest) {
              const pend = (tui && tui.pendingImages) || [];
              if (!pend.length) tui.info('Usage: /image <path-to-image.png> (or Ctrl+V with an image on clipboard). No images attached yet.');
              else for (const im of pend) tui.info('  ' + im.label + ' -> ' + (im.path || 'clipboard') + ' (' + im.bytes + ' bytes, ' + im.mimeType + ')');
              return;
            }
            const r = tui.attachImageFile(rest);
            if (r.ok) tui.info('Attached ' + r.label + ' (' + r.bytes + ' bytes) from ' + r.path + ' — will be included in your next message to the local agent.');
            else tui.error('Image attach failed: ' + r.error);
            return;
          }
          if (cmd === 'chats') {
            const list = peers.listConnections();
            if (!list.length) { tui.info('No chat connections configured yet. Configure at runtime (no restart) via chat_connections tool, or ask the local agent / Kimi over MCP to connect a chat3 URL or chatlog path.'); return; }
            for (const c of list) {
              const where = c.type === 'chat3' ? c.url : c.logPath;
              tui.info('  ' + c.name + ' [' + c.type + (c.enabled ? '' : ', disabled') + '] -> ' + where + ' · seat=' + c.seat + ' · inbox=' + c.inboxCount + (c.type === 'chat3' ? ' · token=' + (c.hasToken ? c.tokenSource : 'none') : '') + (c.lastError ? ' · lastError=' + c.lastError : ''));
            }
            return;
          }
          if (cmd === 'seat') {
            const s = parts[1];
            if (!['local', 'self', 'k185', 'strata'].includes(s)) { tui.error('Usage: /seat local | self | k185 | strata'); return; }
            defaultSeat = s;
            tui.setPrompt(s + '> ');
            const note = s === 'local'
              ? ' (plain lines post into local room log ' + localRoomLog + ' as ' + chatPeerLabel() + ' and local agent replies into room as ' + agentRoomSeat + ')'
              : (s === 'self' ? ' (direct local model turn — not posted into room log)' : ' (messages go straight to that peer, local model not called)');
            tui.info('Default input seat is now ' + s + note);
            return;
          }
          if (cmd === 'effort') {
            const arg = (parts[1] || '').trim().toLowerCase();
            const allowed = ['low', 'medium', 'high', 'max', 'default'];
            if (typeof modelClient.setEffort !== 'function') {
              // Fallback for custom modelClient wrappers without setEffort:
              if (!arg) { tui.info('Current reasoning effort: ' + (modelClient.reasoningEffort || 'default')); return; }
              if (!allowed.includes(arg)) { tui.error('Usage: /effort ' + allowed.join(' | ')); return; }
              modelClient.reasoningEffort = arg;
              tui.info('Reasoning effort set to ' + arg);
              return;
            }
            if (!arg) {
              tui.info('Reasoning effort: ' + modelClient.getEffort() + ' (options: ' + allowed.join(' | ') + ')');
              return;
            }
            const r = modelClient.setEffort(arg);
            if (!r.ok) { tui.error(r.error); return; }
            tui.info('Reasoning effort set to ' + r.effort + (r.effort === 'default' ? ' (omits reasoning_effort — provider default)' : ' (applies starting with next model call)'));
            return;
          }
          if (cmd === 'stop') { const r = agent.stop(); tui.info('Abort requested (' + r.stopping + ')'); return; }
          if (cmd === 'clear') { agent.clearHistory(); tui.info('Conversation history cleared (brain tools/notes kept).'); return; }
          if (cmd === 'repl') {
            if (rest) { const r = await doRepl(rest); tui.info(r.ok ? r.result : 'ERR: ' + r.error); }
            else tui.info('Type !<js code> to evaluate in main realm (e.g. !brain.stats())');
            return;
          }
          tui.error('Unknown command /' + cmd + ' — type /help');
          return;
        }

        if (text.startsWith('!')) {
          // SECURITY BOUNDARY: `!` main-realm JS REPL and `/` commands above exist ONLY in this local terminal keyboard
          // handler. External chat lines (peers/local room poller, chatWake, read_peer) NEVER pass through this function —
          // they are handled as plain chat/model input via runUserText or tui.peer so chat senders cannot run `!` JS or `/quit`.
          const r = await doRepl(text.slice(1));
          brain.journalEntry({ op: 'replEval', origin: 'tui-keyboard', code: text.slice(1, 2000), ok: r.ok, durationMs: r.durationMs });
          if (r.ok) tui.info(r.result); else tui.error(r.error);
          return;
        }
        if (text.startsWith('@k185 ')) {
          if (hasImages) tui.info('(note: chat_3 peer transport is text-only — images not forwarded to peers)');
          try { await peers.sendChat3(text.slice(6)); tui.peer('-> k185 (' + (chatPeerLabel()) + '): ' + text.slice(6)); }
          catch (e) { tui.error('chat_3 send failed: ' + e.message); }
          return;
        }
        if (text.startsWith('@strata ')) {
          if (hasImages) tui.info('(note: local chat log peer transport is text-only — images not forwarded to peers)');
          try { peers.sendStrata(text.slice(8)); tui.peer('-> strata: ' + text.slice(8)); }
          catch (e) { tui.error('strata send failed: ' + e.message); }
          return;
        }

        if (defaultSeat === 'k185') {
          if (hasImages) tui.info('(note: chat_3 peer transport is text-only — images not forwarded to peers)');
          try { await peers.sendChat3(text); tui.peer('-> k185: ' + text); } catch (e) { tui.error(e.message); }
          return;
        }
        if (defaultSeat === 'strata') {
          if (hasImages) tui.info('(note: local chat log peer transport is text-only — images not forwarded to peers)');
          try { peers.sendStrata(text); tui.peer('-> strata: ' + text); } catch (e) { tui.error(e.message); }
          return;
        }

        // Default (when /seat local): post into shared local room log and run local agent whose reply also lands in room log:
        if (!tui || !tui.isTty) tui.user('you> ' + (hasImages ? '[' + images.length + ' image(s)] ' : '') + text);
        if (defaultSeat === 'local' && localRoomEnabled) {
          try { peers.sendStrata(text, chatPeerLabel(), 'local'); } catch (e) { tui.error('local room post failed: ' + e.message); }
          try {
            const r = await runUserText(text, false, hasImages ? images : []);
            if (!isStrataProfile && r && r.replyText) {
              try { peers.sendStrata(r.replyText, agentRoomSeat, 'local'); } catch (_) {}
            }
          } catch (e) { tui.error('turn error: ' + e.message); }
          return;
        }

        // Direct local model turn (/seat self — not posted to room log):
        try { await runUserText(text, false, hasImages ? images : []); }
        catch (e) { tui.error('turn error: ' + e.message); }
      },
      onClose: async () => {
        if (options.exitOnQuit !== false) {
          await closeAll();
          process.exit(0);
        }
      },
    });
  }

  function chatPeerLabel() { return options.chatSeat || process.env.PEER_CHAT_SEAT || 'viktor'; }

  if (tui) {
    // Seed chat pane from recent room log on TTY boot so restarted TUI shows current session's latest messages
    // (not an empty chat pane) with their real timestamps; model context already reloads from history files:
    if (tui.isTty && options.seedRoomOnBoot !== false && localRoomEnabled && typeof tui.seedChat === 'function') {
      const { readRecentRoomMessages } = require('./tui');
      const opSeat = chatPeerLabel();
      const seed = readRecentRoomMessages(localRoomLog, 20).map(e => ({
        text: e.text,
        ts: e.ts,
        color: e.seat === agentRoomSeat ? 'green' : (e.seat === opSeat || e.seat === 'viktor' || e.seat === 'you' ? 'cyan' : 'blue'),
      }));
      if (seed.length) tui.seedChat(seed);
    }
    tui.info('Reflexia stdio brain + TUI started (pure Node main loop).');
    tui.info('Model: ' + modelClient.model + ' @ ' + modelClient.url + ' (key set: ' + hasModelApiKey(modelOpts) + ')');
    tui.info('MCP for Kimi: ' + mcpServer.url + ' · CDP inspector: --inspect flag (default ws://127.0.0.1:9229) · Brain: ' + JSON.stringify(brain.stats()));
    tui.info('Mnemographica 3D graph: ' + mcpServer.url.replace(/\/mcp$/, '/3d/') + (brain3d.isAvailable() ? ' (type /3d open to open browser)' : ' (unavailable: set MNEMOGRAPHICA_PATH)'));
    if (localRoomEnabled) tui.info('Local room log: ' + localRoomLog + ' (default seat: ' + chatPeerLabel() + ', agent seat: ' + agentRoomSeat + ' — others can join via bin/say and bin/next)');
    if (tailRepl) tui.info('Tail REPL backdoor (node-tail, main realm): append JS to ' + tailRepl.inputPath + ' -> JSON results in ' + tailRepl.outputPath);
    if (strataProfile) tui.info('Strata profile active (shared mcp codebase, fenced-js loop): ' + JSON.stringify(strataProfile.stats()));
    tui.info('Type /help for commands, @k185/@strata to message peers, !code for live JS REPL.');
  }

  const appApi = {
    brain, agent, peers, modelClient, mcpServer, brain3d, tailRepl, strataProfile,
    localRoom: { enabled: localRoomEnabled, logPath: localRoomLog, agentSeat: agentRoomSeat, get seat() { return chatPeerLabel(); } },
    events,
    get tui() { return tui; },
    get tuiFacade() { return tui; },
    repl: doRepl,
    runUserText,
    mcpCallTool,
    mcpToolsList,
    close: closeAll,
  };
  // Global handle for CDP Runtime.evaluate on --inspect port (plain JS expressions, no Debugger domain needed):
  globalThis.reflexia = appApi;
  return appApi;
}

async function startApp(options = {}) {
  const app = await createApp(Object.assign({ exitOnQuit: true }, options));
  // Graceful POSIX signal shutdown (external SIGINT/SIGTERM — not byte 0x03 which TTY editor handles):
  // closes TUI raw mode, bracketed paste, tail watchers, peers and MCP server before exiting 0.
  let stopping = false;
  const onSignal = async () => {
    if (stopping) process.exit(1);
    stopping = true;
    const safety = setTimeout(() => process.exit(0), 5000);
    if (safety.unref) safety.unref();
    try { await app.close(); } finally { clearTimeout(safety); process.exit(0); }
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  return app;
}

module.exports = { createApp, startApp };
