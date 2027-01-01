'use strict';
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');

function nowStamp() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

function parseChat3Blocks(md) {
  const re = /(?:^|\n)\*\*([A-Za-z0-9_-]+):\*\*\s?/g;
  const out = [];
  const matches = [];
  let m;
  while ((m = re.exec(md)) !== null) matches.push({ seat: m[1], start: m.index, bodyStart: m.index + m[0].length, end: re.lastIndex });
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

/**
 * Peer interfaces: local Strata room file + k185 chat_3 HTTPS room.
 * Opt-in via configuration; never makes external requests unless configured and used/polling.
 */
function createPeers(options = {}) {
  const strataLogPath = options.strataLogPath || process.env.STRATA_CHAT_LOG || '';
  let chat3Url = options.chat3Url || process.env.CHAT3_URL || '';
  const chat3TokenFile = options.chat3TokenFile || process.env.CHAT3_TOKEN_FILE || '';
  let chat3Token = options.chat3Token || process.env.CHAT3_TOKEN || '';
  if (!chat3Token && chat3TokenFile && fs.existsSync(chat3TokenFile)) chat3Token = fs.readFileSync(chat3TokenFile, 'utf8').trim();

  const chatSeat = options.chatSeat || process.env.PEER_CHAT_SEAT || 'viktor';
  const onLine = options.onLine || (() => {});
  const onError = options.onError || (() => {});
  const inbox = { strata: [], chat3: [] };
  const timers = new Set();
  let closed = false;

  function pushInbox(bucket, item) {
    inbox[bucket].push(item);
    if (inbox[bucket].length > 300) inbox[bucket].shift();
  }

  // Strata local room polling (start at current end so old backlog is not replayed):
  let strataOffset = 0;
  if (strataLogPath && fs.existsSync(strataLogPath)) {
    strataOffset = fs.statSync(strataLogPath).size;
  }
  if (strataLogPath) {
    const t = setInterval(() => {
      if (closed) return;
      try {
        if (!fs.existsSync(strataLogPath)) return;
        const size = fs.statSync(strataLogPath).size;
        if (size < strataOffset) strataOffset = 0;
        if (size === strataOffset) return;
        const fd = fs.openSync(strataLogPath, 'r');
        let text;
        try {
          const buf = Buffer.alloc(size - strataOffset);
          fs.readSync(fd, buf, 0, buf.length, strataOffset);
          text = buf.toString('utf8');
        } finally { fs.closeSync(fd); }
        strataOffset = size;
        for (const line of text.split('\n')) {
          if (!line.trim()) continue;
          const m = line.match(/^(?:\d{4}-\d{2}-\d{2} )?([0-9:]{8}) ([^ >]+)> (.*)$/);
          if (m) {
            const item = { ts: m[1], seat: m[2], text: m[3], raw: line };
            pushInbox('strata', item);
            onLine({ source: 'strata', ...item });
          } else {
            pushInbox('strata', { ts: '', seat: 'log', text: line, raw: line });
          }
        }
      } catch (e) { onError('strata poll error: ' + String(e.message || e)); }
    }, Number(options.strataPollMs) || 700);
    if (typeof t.unref === 'function') t.unref();
    timers.add(t);
  }

  // chat_3 HTTPS polling:
  let chat3Offset = 0;
  let chat3Polling = false;
  async function pollChat3Once() {
    if (!chat3Url || !chat3Token || chat3Polling || closed) return;
    chat3Polling = true;
    try {
      const sep = chat3Url.includes('?') ? '&' : '?';
      const res = await httpJson('GET', chat3Url + sep + 'after=' + chat3Offset, { 'X-Room-Token': chat3Token }, null, 15000);
      if (res.status !== 200) throw new Error('chat_3 HTTP ' + res.status);
      const nextH = res.headers['x-next-offset'];
      if (nextH !== undefined && nextH !== null && nextH !== '') chat3Offset = Number(nextH);
      const blocks = parseChat3Blocks(res.text);
      for (const b of blocks) {
        const item = Object.assign({ at: Date.now() }, b);
        pushInbox('chat3', item);
        onLine(Object.assign({ source: 'chat3' }, item));
      }
    } catch (e) {
      onError('chat_3 poll error: ' + String(e.message || e));
    } finally {
      chat3Polling = false;
    }
  }

  if (chat3Url && chat3Token) {
    // Sync initial offset without emitting backlog:
    pollChat3Once();
    const t = setInterval(pollChat3Once, Number(options.chat3PollMs) || 3000);
    if (typeof t.unref === 'function') t.unref();
    timers.add(t);
  }

  return {
    status() {
      return {
        strataConfigured: Boolean(strataLogPath), chat3Configured: Boolean(chat3Url && chat3Token),
        strataInbox: inbox.strata.length, chat3Inbox: inbox.chat3.length, chatSeat,
      };
    },
    sendStrata(text, seat) {
      if (!strataLogPath) throw new Error('STRATA_CHAT_LOG env not configured — set STRATA_CHAT_LOG to local chat log file');
      const clean = String(text).replace(/\r/g, '').trim();
      if (!clean) throw new Error('Empty message');
      const useSeat = seat || chatSeat;
      const payload = clean.split('\n').map(l => nowStamp() + ' ' + useSeat + '> ' + l).join('\n') + '\n';
      fs.appendFileSync(strataLogPath, payload, { encoding: 'utf8', flag: 'a' });
      return { ok: true, target: 'strata', bytes: payload.length };
    },
    async sendChat3(text, seat) {
      if (!chat3Url || !chat3Token) throw new Error('chat_3 not configured — set CHAT3_URL and CHAT3_TOKEN (or CHAT3_TOKEN_FILE)');
      const clean = String(text).trim();
      if (!clean) throw new Error('Empty message');
      const useSeat = seat || chatSeat;
      const body = ('**' + useSeat + ':** ' + clean + '\n').replace(/\n+/g, '\n');
      const res = await httpJson('POST', chat3Url, { 'X-Room-Token': chat3Token }, body, 15000);
      if (![200, 201, 204].includes(res.status)) throw new Error('chat_3 post HTTP ' + res.status + ': ' + res.text.slice(0, 200));
      return { ok: true, target: 'k185', status: res.status };
    },
    async sendPeer(target, text, opts = {}) {
      const t = String(target || '').toLowerCase();
      if (t === 'strata' || t === 'local') return this.sendStrata(text, opts.seat);
      if (t === 'k185' || t === 'kimi185' || t === 'chat3') return this.sendChat3(text, opts.seat);
      throw new Error('Unknown peer target "' + target + '" — use "k185" or "strata"');
    },
    readPeer(target, limit = 20) {
      const t = String(target || '').toLowerCase();
      const key = (t === 'strata' || t === 'local') ? 'strata' : (t === 'k185' || t === 'kimi185' || t === 'chat3') ? 'chat3' : null;
      if (!key) return { ok: false, error: 'Unknown peer target — use k185 or strata' };
      const n = Math.max(1, Math.min(Number(limit) || 20, 100));
      return { ok: true, target: key, messages: inbox[key].slice(-n), status: this.status() };
    },
    async pollNow() { await pollChat3Once(); },
    close() {
      closed = true;
      for (const t of timers) clearInterval(t);
      timers.clear();
    },
  };
}

module.exports = { createPeers, parseChat3Blocks };
