'use strict';
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');

function nowStamp() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

function parseChat3Blocks(md) {
  const re = /(?:^|\n)\*\*([A-Za-z0-9_.-]+):\*\*\s?/g;
  const out = [];
  const matches = [];
  let m;
  while ((m = re.exec(md)) !== null) matches.push({ seat: m[1], start: m.index, bodyStart: m.index + m[0].length });
  for (let i = 0; i < matches.length; i++) {
    const cur = matches[i];
    const nextStart = i + 1 < matches.length ? matches[i + 1].start : md.length;
    const text = md.slice(cur.bodyStart, nextStart).replace(/^\n+|\n+$/g, '');
    out.push({ seat: cur.seat, text });
  }
  return out;
}

function httpJson(method, urlStr, headers, body, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') { reject(new Error('Chat URL must use http:// or https://')); return; }
    const lib = u.protocol === 'http:' ? http : https;
    const data = body !== undefined && body !== null ? Buffer.from(body, 'utf8') : null;
    const hdrs = Object.assign({}, headers);
    if (data) { hdrs['Content-Type'] = 'text/markdown; charset=utf-8'; hdrs['Content-Length'] = data.length; }
    const req = lib.request({
      protocol: u.protocol, hostname: u.hostname, port: u.port || (u.protocol === 'http:' ? 80 : 443),
      path: u.pathname + u.search, method, headers: hdrs, timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      let len = 0;
      res.on('data', c => { chunks.push(c); len += c.length; if (len > 4 * 1024 * 1024) req.destroy(new Error('Response too large')); });
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        resolve({ status: res.statusCode, headers: res.headers, text: buf.toString('utf8'), buffer: buf });
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('HTTP request timed out')));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

const NAME_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/;

function redactedUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    for (const k of Array.from(u.searchParams.keys())) {
      if (/token|key|secret|auth/i.test(k)) u.searchParams.set(k, 'REDACTED');
    }
    return u.toString();
  } catch (_) { return String(urlStr || '').replace(/(token|key)=([^&]+)/gi, '$1=REDACTED'); }
}

function parseLogLine(line) {
  const m = String(line).match(/^(?:\d{4}-\d{2}-\d{2} )?([0-9:]{8}) ([^ >]+)> (.*)$/);
  if (m) return { ts: m[1], seat: m[2], text: m[3], raw: line };
  return { ts: '', seat: 'log', text: line, raw: line };
}

/**
 * Runtime-configurable chat connections (no process restart needed to add/change/remove rooms).
 * - Types: 'chat3' (HTTPS Markdown room, ?after=<byteOffset> + x-next-offset, X-Room-Token header)
 *          'chatlog' (local chat log file, lines `YYYY-MM-DD HH:MM:SS seat> text`, appended/polled).
 * - Raw `token` values live ONLY in closure Map `memoryTokens` — never on serializable `conn` objects,
 *   never in tool results and never written to `<stateDir>/peers-config.json`.
 *   Persisted configs carry only `tokenFile` or `tokenEnv` references for non-secret reuse.
 */
function createPeers(options = {}) {
  const chatSeat = options.chatSeat || process.env.PEER_CHAT_SEAT || 'viktor';
  const onLine = options.onLine || (() => {});
  const onError = options.onError || (() => {});
  const stateDir = options.stateDir || process.env.AGENT_STATE_DIR || '';
  const configPath = stateDir ? path.join(stateDir, 'peers-config.json') : '';

  const conns = new Map();        // name -> plain serializable conn state
  const memoryTokens = new Map(); // name -> token string (MEMORY ONLY — never persisted)
  const timers = new Map();       // name -> interval handle
  const pollingNow = new Set();  // names currently polling
  let tombstones = new Set();     // names explicitly removed (prevents env defaults re-adding them on restart)
  let closed = false;

  function pushInbox(conn, item) {
    conn.inbox.push(item);
    if (conn.inbox.length > 300) conn.inbox.shift();
  }

  function emitLine(conn, item) {
    const source = conn.type === 'chat3' ? 'chat3' : 'strata';
    onLine(Object.assign({ source, connection: conn.name }, item));
  }

  function getToken(conn) {
    if (memoryTokens.has(conn.name)) return memoryTokens.get(conn.name);
    if (conn.tokenEnv) {
      const v = process.env[conn.tokenEnv];
      if (v) return String(v).trim();
    }
    if (conn.tokenFile) {
      try { if (fs.existsSync(conn.tokenFile)) return fs.readFileSync(conn.tokenFile, 'utf8').trim(); } catch (_) {}
    }
    return '';
  }

  function tokenSource(conn) {
    if (memoryTokens.has(conn.name)) return 'memory';
    if (conn.tokenEnv) return 'env:' + conn.tokenEnv;
    if (conn.tokenFile) return 'file';
    return null;
  }

  function safeConnInfo(conn) {
    return {
      name: conn.name,
      type: conn.type,
      url: conn.url ? redactedUrl(conn.url) : undefined,
      logPath: conn.logPath || undefined,
      enabled: conn.enabled,
      hasToken: Boolean(getToken(conn)),
      tokenSource: tokenSource(conn),
      seat: conn.seat || chatSeat,
      wake: conn.wake || 'mention',
      pollMs: conn.pollMs,
      inboxCount: conn.inbox.length,
      lastPollAt: conn.lastPollAt || null,
      lastError: conn.lastError || null,
    };
  }

  function savePersisted() {
    if (!configPath) return;
    try {
      fs.mkdirSync(stateDir, { recursive: true });
      const list = Array.from(conns.values()).map(c => ({
        name: c.name, type: c.type, url: c.url || undefined, logPath: c.logPath || undefined,
        tokenFile: c.tokenFile || undefined, tokenEnv: c.tokenEnv || undefined,
        seat: c.seat || undefined, wake: c.wake || 'mention', pollMs: c.pollMs, enabled: c.enabled,
      }));
      const tmp = configPath + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, tombstones: Array.from(tombstones), connections: list }, null, 2), 'utf8');
      fs.renameSync(tmp, configPath);
    } catch (e) { onError('peers config save failed: ' + String(e.message || e)); }
  }

  function stopTimer(name) {
    const t = timers.get(name);
    if (t) clearInterval(t);
    timers.delete(name);
  }

  function chat3Headers(conn) {
    const token = getToken(conn);
    return token ? { 'X-Room-Token': token } : {};
  }

  function parseChat3Items(text) {
    return parseChat3Blocks(text).map(b => ({ at: Date.now(), seat: b.seat, text: b.text }));
  }

  // Background/live poll for one connection — advances poller cursor and pushes inbox (optionally emits TUI lines):
  async function pollConn(conn, emit = true) {
    if (!conn || closed || !conn.enabled || pollingNow.has(conn.name)) return { ok: false, skipped: true };
    pollingNow.add(conn.name);
    try {
      if (conn.type === 'chat3') {
        if (!conn.url) throw new Error('chat3 connection missing url');
        const sep = conn.url.includes('?') ? '&' : '?';
        const res = await httpJson('GET', conn.url + sep + 'after=' + conn.offset, chat3Headers(conn), null, 15000);
        if (res.status !== 200) throw new Error('chat_3 HTTP ' + res.status);
        const nextH = res.headers['x-next-offset'];
        if (nextH !== undefined && nextH !== null && nextH !== '') conn.offset = Number(nextH);
        const items = parseChat3Items(res.text);
        conn.lastPollAt = new Date().toISOString();
        conn.lastError = null;
        for (const item of items) {
          pushInbox(conn, item);
          if (emit) emitLine(conn, item);
        }
        return { ok: true, fetched: items.length };
      } else {
        // chatlog file tail-from-offset polling:
        if (!conn.logPath) throw new Error('chatlog connection missing path');
        if (!fs.existsSync(conn.logPath)) { conn.lastError = 'log file not found yet: ' + conn.logPath; return { ok: true, fetched: 0, note: 'log file not found yet' }; }
        const size = fs.statSync(conn.logPath).size;
        if (size < conn.offset) conn.offset = 0;
        if (size === conn.offset) { conn.lastPollAt = new Date().toISOString(); return { ok: true, fetched: 0 }; }
        const fd = fs.openSync(conn.logPath, 'r');
        let text;
        try {
          const len = Math.min(size - conn.offset, 4 * 1024 * 1024);
          const buf = Buffer.alloc(len);
          fs.readSync(fd, buf, 0, len, conn.offset);
          text = buf.toString('utf8');
          conn.offset += len;
        } finally { fs.closeSync(fd); }
        const items = [];
        for (const line of text.split('\n')) {
          if (!line.trim()) continue;
          const item = parseLogLine(line);
          items.push(item);
          pushInbox(conn, item);
          if (emit) emitLine(conn, item);
        }
        conn.lastPollAt = new Date().toISOString();
        conn.lastError = null;
        return { ok: true, fetched: items.length };
      }
    } catch (e) {
      const msg = String(e && e.message || e).replace(/(token|key)=([^&\s]+)/gi, '$1=REDACTED').slice(0, 200);
      conn.lastError = msg;
      if (emit) onError(conn.name + ' poll error: ' + msg);
      return { ok: false, error: msg };
    } finally {
      pollingNow.delete(conn.name);
    }
  }

  function startTimer(conn) {
    stopTimer(conn.name);
    if (closed || !conn.enabled) return;
    const ms = Math.max(500, Math.min(Number(conn.pollMs) || (conn.type === 'chat3' ? 3000 : 700), 3600000));
    const t = setInterval(() => { if (!closed) pollConn(conn, true); }, ms);
    if (typeof t.unref === 'function') t.unref();
    timers.set(conn.name, t);
  }

  // Non-mutating reachability probe (does not move poller offset or emit inbox spam):
  async function probeConn(conn) {
    try {
      if (conn.type === 'chat3') {
        if (!conn.url) return { ok: false, error: 'url required for chat3' };
        const sep = conn.url.includes('?') ? '&' : '?';
        const res = await httpJson('GET', conn.url + sep + 'after=' + conn.offset, chat3Headers(conn), null, 10000);
        const blocks = parseChat3Blocks(res.text);
        return {
          ok: res.status === 200,
          httpStatus: res.status,
          nextOffset: res.headers['x-next-offset'] !== undefined ? Number(res.headers['x-next-offset']) : null,
          sampleCount: blocks.length,
          sample: blocks.slice(-3),
          note: res.status === 200 ? 'reachable' : 'HTTP ' + res.status,
        };
      } else {
        if (!conn.logPath) return { ok: false, error: 'path/logPath required for chatlog' };
        const exists = fs.existsSync(conn.logPath);
        const size = exists ? fs.statSync(conn.logPath).size : 0;
        if (exists && size < conn.offset) conn.offset = 0;
        const h = await readHistory(conn.name, { limit: 5 });
        return { ok: true, fileExists: exists, sizeBytes: size, recentSample: h.ok ? h.messages.slice(0, 5) : [] };
      }
    } catch (e) {
      return { ok: false, error: String(e && e.message || e).slice(0, 200) };
    }
  }

  async function initConnCursor(conn) {
    // Set starting cursor without replaying old history into TUI (model can still read history on demand):
    if (conn.type === 'chat3') {
      try {
        const sep = conn.url.includes('?') ? '&' : '?';
        const res = await httpJson('GET', conn.url + sep + 'after=' + conn.offset, chat3Headers(conn), null, 8000);
        if (res.status === 200 && res.headers['x-next-offset'] !== undefined && res.headers['x-next-offset'] !== '') {
          conn.offset = Number(res.headers['x-next-offset']);
        }
        conn.lastError = null;
      } catch (e) { conn.lastError = String(e.message || e).slice(0, 200); }
    } else if (conn.logPath && fs.existsSync(conn.logPath)) {
      conn.offset = fs.statSync(conn.logPath).size;
    }
  }

  function resolveConn(target, preferType) {
    const key = String(target || '').trim();
    if (key && conns.has(key)) return conns.get(key);
    const t = key.toLowerCase();
    if (t === 'strata' || t === 'local') {
      return conns.get('strata') || Array.from(conns.values()).find(c => c.type === 'chatlog' && c.enabled) || null;
    }
    if (t === 'k185' || t === 'kimi185' || t === 'chat3') {
      return conns.get('k185') || Array.from(conns.values()).find(c => c.type === 'chat3' && c.enabled) || null;
    }
    if (preferType) return Array.from(conns.values()).find(c => c.type === preferType && c.enabled) || null;
    return null;
  }

  function resolveOrFirst(name, type) {
    if (name && conns.has(name)) return conns.get(name);
    if (name && (name === 'strata' || name === 'local')) return resolveConn('strata', 'chatlog');
    if (name && (name === 'k185' || name === 'kimi185' || name === 'chat3')) return resolveConn('k185', 'chat3');
    return resolveConn('', type);
  }

  function upsertConnection(cfg = {}) {
    if (closed) return { ok: false, error: 'peers closed' };
    const name = String(cfg.name || '').trim();
    if (!NAME_RE.test(name)) return { ok: false, error: 'Connection name must match ' + NAME_RE.toString() };
    let type = String(cfg.type || '').toLowerCase();
    if (type === 'strata' || type === 'log' || type === 'file') type = 'chatlog';
    if (!['chat3', 'chatlog'].includes(type)) return { ok: false, error: 'type must be "chat3" (HTTPS Markdown room) or "chatlog" (local chat log file)' };

    const url = type === 'chat3' ? String(cfg.url || '').trim() : '';
    const logPath = type === 'chatlog' ? String(cfg.logPath || cfg.path || '').trim() : '';
    if (type === 'chat3') {
      try { const u = new URL(url); if (!['http:', 'https:'].includes(u.protocol)) throw new Error('bad protocol'); }
      catch (_) { return { ok: false, error: 'chat3 url must be a valid http:// or https:// URL' }; }
    } else if (!logPath) {
      return { ok: false, error: 'chatlog requires path (or logPath) to local chat log file' };
    }

    const prev = conns.get(name);
    const conn = {
      name, type, url, logPath,
      tokenFile: cfg.tokenFile !== undefined ? String(cfg.tokenFile || '') : (prev ? prev.tokenFile : ''),
      tokenEnv: cfg.tokenEnv !== undefined ? String(cfg.tokenEnv || '') : (prev ? prev.tokenEnv : ''),
      seat: cfg.seat !== undefined ? String(cfg.seat || '') : (prev ? prev.seat : ''),
      wake: ['mention', 'all', 'off'].includes(String(cfg.wake || '')) ? String(cfg.wake) : (prev ? (prev.wake || 'mention') : 'mention'),
      pollMs: Number(cfg.pollMs) > 0 ? Number(cfg.pollMs) : (prev ? prev.pollMs : (type === 'chat3' ? 3000 : 700)),
      enabled: cfg.enabled !== undefined ? Boolean(cfg.enabled) : (prev ? prev.enabled : true),
      offset: prev && prev.type === type ? prev.offset : 0,
      inbox: prev && prev.type === type ? prev.inbox : [],
      lastPollAt: prev ? prev.lastPollAt : null,
      lastError: prev ? prev.lastError : null,
    };

    stopTimer(name);
    conns.set(name, conn);
    tombstones.delete(name);
    if (cfg.token !== undefined && cfg.token !== null && String(cfg.token) !== '') {
      memoryTokens.set(name, String(cfg.token).trim()); // memory only — never written to disk
    }
    if (cfg.clearToken) memoryTokens.delete(name);

    savePersisted();
    const doConnect = async () => {
      if (!prev || prev.type !== type || cfg.resetCursor) await initConnCursor(conn);
      startTimer(conn);
      const out = { ok: true, connection: safeConnInfo(conn), persistedWithoutSecret: Boolean(configPath), note: 'Active immediately — no process restart needed.' };
      if (cfg.probe !== false) out.probe = await probeConn(conn);
      return out;
    };
    return doConnect();
  }

  function removeConnection(name) {
    const key = String(name || '').trim();
    if (!conns.has(key)) return { ok: false, error: 'No chat connection named "' + key + '"', available: Array.from(conns.keys()) };
    stopTimer(key);
    conns.delete(key);
    memoryTokens.delete(key);
    tombstones.add(key);
    savePersisted();
    return { ok: true, removed: key, remaining: Array.from(conns.keys()) };
  }

  function setEnabled(name, enabled) {
    const conn = conns.get(String(name || '').trim());
    if (!conn) return { ok: false, error: 'No chat connection named "' + name + '"' };
    conn.enabled = Boolean(enabled);
    if (conn.enabled) { startTimer(conn); } else { stopTimer(conn.name); }
    savePersisted();
    return { ok: true, connection: safeConnInfo(conn) };
  }

  // Build default connections from options/env first, then overlay persisted non-secret configs + tombstones:
  const optsStrataLog = options.strataLogPath || process.env.STRATA_CHAT_LOG || '';
  if (optsStrataLog) {
    conns.set('strata', { name: 'strata', type: 'chatlog', logPath: optsStrataLog, tokenFile: '', tokenEnv: '', seat: '', pollMs: 700, enabled: true, offset: fs.existsSync(optsStrataLog) ? fs.statSync(optsStrataLog).size : 0, inbox: [], lastPollAt: null, lastError: null });
  }
  const optsChat3Url = options.chat3Url || process.env.CHAT3_URL || '';
  let optsChat3TokenFile = options.chat3TokenFile || process.env.CHAT3_TOKEN_FILE || '';
  const optsChat3TokenEnv = options.chat3TokenEnv || 'CHAT3_TOKEN';
  const envChat3Token = options.chat3Token || process.env.CHAT3_TOKEN || '';
  if (optsChat3Url) {
    conns.set('k185', { name: 'k185', type: 'chat3', url: optsChat3Url, logPath: '', tokenFile: optsChat3TokenFile, tokenEnv: optsChat3TokenEnv, seat: '', pollMs: 3000, enabled: true, offset: 0, inbox: [], lastPollAt: null, lastError: null });
    if (envChat3Token) memoryTokens.set('k185', envChat3Token);
  }

  if (configPath && fs.existsSync(configPath)) {
    try {
      const saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      tombstones = new Set(saved.tombstones || []);
      for (const s of saved.connections || []) {
        if (!s || !NAME_RE.test(s.name || '')) continue;
        conns.set(s.name, {
          name: s.name, type: s.type === 'chat3' ? 'chat3' : 'chatlog',
          url: s.url || '', logPath: s.logPath || '',
          tokenFile: s.tokenFile || '', tokenEnv: s.tokenEnv || '',
          seat: s.seat || '', wake: ['mention', 'all', 'off'].includes(s.wake) ? s.wake : 'mention', pollMs: Number(s.pollMs) || (s.type === 'chat3' ? 3000 : 700),
          enabled: s.enabled !== false,
          offset: 0, inbox: [], lastPollAt: null, lastError: null,
        });
      }
    } catch (e) { onError('peers-config.json read failed: ' + String(e.message || e)); }
  }
  for (const t of tombstones) {
    stopTimer(t);
    conns.delete(t);
    memoryTokens.delete(t);
  }

  // Start live pollers + initial cursor sync for all enabled connections:
  for (const conn of conns.values()) {
    if (!conn.enabled) continue;
    startTimer(conn);
    initConnCursor(conn).then(() => {
      if (conn.type === 'chat3' && !closed) pollConn(conn, false); // seed inbox without replaying TUI backlog
    }).catch(() => {});
  }

  const api = {
    get chatSeat() { return chatSeat; },

    listConnections() { return Array.from(conns.values()).map(safeConnInfo); },

    upsertConnection,
    removeConnection,
    setEnabled,
    probeConnection(name) {
      const c = conns.get(String(name || '').trim());
      return c ? probeConn(c) : Promise.resolve({ ok: false, error: 'No connection named "' + name + '"' });
    },

    status() {
      const s = resolveOrFirst('strata', 'chatlog');
      const k = resolveOrFirst('k185', 'chat3');
      return {
        strataConfigured: Boolean(s && s.enabled && s.logPath),
        chat3Configured: Boolean(k && k.enabled && k.url && getToken(k)),
        strataInbox: s ? s.inbox.length : 0,
        chat3Inbox: k ? k.inbox.length : 0,
        chatSeat,
        connectionsCount: conns.size,
        enabledConnections: Array.from(conns.values()).filter(c => c.enabled).length,
        connections: this.listConnections(),
      };
    },

    sendStrata(text, seat, connName = 'strata') {
      const conn = resolveOrFirst(connName, 'chatlog');
      if (!conn || !conn.logPath) throw new Error('No chatlog connection available — connect one via chat_connections tool (type "chatlog", name, path) or set STRATA_CHAT_LOG');
      if (!conn.enabled) throw new Error('Chat connection "' + conn.name + '" is disabled — enable via chat_connections');
      const clean = String(text).replace(/\r/g, '').trim();
      if (!clean) throw new Error('Empty message');
      const useSeat = seat || conn.seat || chatSeat;
      const payload = clean.split('\n').map(l => nowStamp() + ' ' + useSeat + '> ' + l).join('\n') + '\n';
      fs.appendFileSync(conn.logPath, payload, { encoding: 'utf8', flag: 'a' });
      // Advance cursor past our own write so our own message is not re-emitted as an "incoming" line from poller:
      conn.offset = fs.statSync(conn.logPath).size;
      return { ok: true, target: conn.name, bytes: payload.length };
    },

    async sendChat3(text, seat, connName = 'k185') {
      const conn = resolveOrFirst(connName, 'chat3');
      if (!conn || !conn.url) throw new Error('No chat3 connection available — connect one via chat_connections tool (type "chat3", name, url, token/tokenEnv/tokenFile) or set CHAT3_URL');
      if (!conn.enabled) throw new Error('Chat connection "' + conn.name + '" is disabled');
      const clean = String(text).trim();
      if (!clean) throw new Error('Empty message');
      const useSeat = seat || conn.seat || chatSeat;
      const body = ('**' + useSeat + ':** ' + clean + '\n').replace(/\n+/g, '\n');
      const res = await httpJson('POST', conn.url, chat3Headers(conn), body, 15000);
      if (![200, 201, 204].includes(res.status)) throw new Error('chat_3 post HTTP ' + res.status + ': ' + res.text.slice(0, 160));
      // Advance poller byte cursor to server-returned next offset so our own post is not re-fetched/echoed as incoming:
      const nextH = res.headers && res.headers['x-next-offset'];
      if (nextH !== undefined && nextH !== null && nextH !== '' && Number.isFinite(Number(nextH))) conn.offset = Number(nextH);
      return { ok: true, target: conn.name, status: res.status };
    },

    async sendPeer(target, text, opts = {}) {
      const conn = resolveConn(target);
      if (!conn) {
        return {
          ok: false,
          error: 'Unknown chat target "' + target + '" — pick a configured connection name or connect a new one via chat_connections tool',
          available: Array.from(conns.keys()),
        };
      }
      if (!conn.enabled) return { ok: false, error: 'Connection "' + conn.name + '" is disabled (enable with chat_connections op:"enable")' };
      try {
        if (conn.type === 'chat3') return await this.sendChat3(text, opts.seat, conn.name);
        return this.sendStrata(text, opts.seat, conn.name);
      } catch (e) {
        return { ok: false, error: String(e && e.message || e).slice(0, 300) };
      }
    },

    readPeer(target, limit = 20) {
      const conn = resolveConn(target);
      if (!conn) {
        return { ok: false, error: 'Unknown chat target "' + target + '"' + (target ? ' — use chat_connections to list/connect' : ''), available: Array.from(conns.keys()) };
      }
      const n = Math.max(1, Math.min(Number(limit) || 20, 100));
      return { ok: true, target: conn.name, type: conn.type, messages: conn.inbox.slice(-n), status: safeConnInfo(conn) };
    },

    // On-demand room/file history read — does NOT advance poller cursor or spam inbox (investigative read):
    async readHistory(target, opts = {}) {
      const conn = resolveConn(target);
      if (!conn) return { ok: false, error: 'Unknown chat target "' + target + '"', available: Array.from(conns.keys()) };
      const limit = Math.max(1, Math.min(Number(opts.limit) || 50, 200));
      try {
        if (conn.type === 'chat3') {
          const after = Math.max(0, Number(opts.after) || 0);
          const sep = conn.url.includes('?') ? '&' : '?';
          const res = await httpJson('GET', conn.url + sep + 'after=' + after, chat3Headers(conn), null, 15000);
          if (res.status !== 200) return { ok: false, error: 'chat_3 HTTP ' + res.status, target: conn.name };
          const blocks = parseChat3Blocks(res.text);
          return {
            ok: true, target: conn.name, type: 'chat3',
            after, nextOffset: res.headers['x-next-offset'] !== undefined ? Number(res.headers['x-next-offset']) : null,
            totalFetchedInWindow: blocks.length,
            messages: blocks.slice(-limit),
          };
        } else {
          if (!fs.existsSync(conn.logPath)) return { ok: false, error: 'Log file does not exist yet: ' + conn.logPath, target: conn.name };
          const size = fs.statSync(conn.logPath).size;
          const start = Math.max(0, size - 256 * 1024); // read last 256KB tail of file
          const fd = fs.openSync(conn.logPath, 'r');
          let text;
          try {
            const len = size - start;
            const buf = Buffer.alloc(len);
            fs.readSync(fd, buf, 0, len, start);
            text = buf.toString('utf8');
          } finally { fs.closeSync(fd); }
          const lines = text.split('\n').filter(l => l.trim());
          const tail = lines.slice(-Math.min(limit, 200));
          return { ok: true, target: conn.name, type: 'chatlog', messages: tail.map(parseLogLine), tailLinesReturned: tail.length };
        }
      } catch (e) {
        return { ok: false, error: String(e && e.message || e).slice(0, 300), target: conn.name };
      }
    },

    async pollNow(target) {
      if (target) {
        const c = resolveConn(target);
        return c ? pollConn(c, true) : { ok: false, error: 'Unknown target ' + target };
      }
      const out = {};
      for (const c of conns.values()) if (c.enabled) out[c.name] = await pollConn(c, true);
      return out;
    },

    close() {
      if (closed) return;
      closed = true;
      for (const t of timers.values()) clearInterval(t);
      timers.clear();
    },
  };

  return api;
}

module.exports = { createPeers, parseChat3Blocks, redactedUrl };
