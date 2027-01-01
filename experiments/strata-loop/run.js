#!/usr/bin/env node
'use strict';
// node run.js — local chat room client (chat/repl protocol) with local Strata seat inside.
// Protocol identical to ../chat: append-only lines `YYYY-MM-DD HH:MM:SS <seat>> text`.
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const {createStrataBrain} = require('./runtime');
const {mainThreadEval} = require('./live-tools');
const {createAgentLoop, createHttpModelCaller} = require('./agent-loop');

const DIR = __dirname;
const LOG = process.env.CHAT_LOG || path.join(DIR, 'strata.chat.log');
const MY_SEAT = process.env.CHAT_SEAT || 'viktor';
const STRATA_SEAT = process.env.STRATA_SEAT || 'strata';

fs.mkdirSync(path.dirname(LOG), {recursive: true});
if (!fs.existsSync(LOG)) fs.closeSync(fs.openSync(LOG, 'a'));

const brain = createStrataBrain({
  stateFile: process.env.STRATA_STATE_FILE || path.join(DIR, 'state.json'),
  onPost: text => postMessage(STRATA_SEAT, text)
});
// Default brain is now the free main-thread JS REPL loop (real Node + real Mnemonica, no sandbox self-snapshot).
const agentLoop = createAgentLoop({
  callModel: createHttpModelCaller(process.env.STRATA_URL || 'http://127.0.0.1:8095/v1/chat/completions', process.env.STRATA_MODEL || 'local-qwen4-q4-k-m', 8192, 3600000, process.env.STRATA_API_KEY || ''),
  onRoomText: text => postMessage(STRATA_SEAT, text),
  maxRounds: Number(process.env.AGENT_MAX_ROUNDS || 120)
});
brain.runTurn = agentLoop.runTurn;

// Optional loopback CDP inspector on 9229 (like seat cockpit; never blocks chat if busy).
let inspectorUrl = null;
try {
  const inspector = require('node:inspector');
  const port = Number(process.env.INSPECTOR_PORT || 9229);
  inspector.open(port, '127.0.0.1', false);
  inspectorUrl = inspector.url();
  fs.writeFileSync(path.join(path.dirname(LOG), 'inspector-info.json'), JSON.stringify({url: inspectorUrl, pid: process.pid, port, log: LOG, startedAt: new Date().toISOString()}, null, 2));
} catch (e) {
  process.stderr.write('(inspector 9229 note: ' + (e.message || e) + ')\n');
}

globalThis.chatRoom = {brain, post: (seat, text) => postMessage(seat, text), log: LOG};
globalThis.strata = brain;
globalThis.viktor = {name: MY_SEAT, say: text => postMessage(MY_SEAT, text)};

function tsNow() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

// Atomic single-syscall O_APPEND write compatible with ./say flock format.
function postMessage(seat, text) {
  const clean = String(text).replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim();
  if (!clean) return;
  const ts = tsNow();
  const payload = clean.split('\n').map(l => ts + ' ' + seat + '> ' + l).join('\n') + '\n';
  const fd = fs.openSync(LOG, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT, 0o644);
  try { fs.writeSync(fd, payload, null, 'utf8'); } finally { fs.closeSync(fd); }
}

// Color palette matches ../chat/repl awk colors.
const palette = [209, 141, 43, 204, 178, 105, 167, 116];
const seatColors = {};
let nextColor = 0;
let isTTY = !!process.stdout.isTTY;

function formatLine(raw) {
  let line = raw.replace(/\r$/, '');
  line = line.replace(/^[0-9]{4}-[0-9]{2}-[0-9]{2} /, '');
  let code = '2';
  const m = line.match(/^([0-9]{2}:[0-9]{2}:[0-9]{2}) ([^ >]+)> /);
  if (m) {
    const seat = m[2] + '>';
    if (seat === 'claude>') code = '38;5;173';
    else if (seat === 'kimi>') code = '38;5;75';
    else if (seat === MY_SEAT + '>') code = '38;5;114';
    else if (seatColors[seat]) code = seatColors[seat];
    else { code = '38;5;' + palette[nextColor % palette.length]; seatColors[seat] = code; nextColor++; }
  }
  return isTTY ? ('\x1b[' + code + 'm' + line + '\x1b[0m') : line;
}

const rl = readline.createInterface({input: process.stdin, output: process.stdout, prompt: ''});
rl.setPrompt('');

function emitRaw(rawLines) {
  for (const r of rawLines) {
    if (!r) continue;
    if (rl.terminal) {
      process.stdout.write('\r\x1b[2K' + formatLine(r) + '\n');
      rl.prompt(true);
    } else {
      process.stdout.write(formatLine(r) + '\n');
    }
  }
}

// Render last N existing lines on join like repl (tail -n 25), then tail only new bytes.
const CHAT_HISTORY = Number(process.env.CHAT_HISTORY || 25);
let offset = 0;
let recentRaw = [];
(function initTail() {
  const buf = fs.readFileSync(LOG, 'utf8');
  const lines = buf.split('\n').filter(Boolean);
  const last = lines.slice(-CHAT_HISTORY);
  recentRaw = last.slice();
  offset = fs.statSync(LOG).size;
  if (last.length) emitRaw(last);
})();

process.stdout.write(isTTY ? '\x1b[2m— joined as ' + MY_SEAT + ' · plain text prompts Strata · @kimi talks to Kimi only · /q to leave —\x1b[0m\n' : '— joined as ' + MY_SEAT + ' —\n');
rl.prompt();

// Sequential Strata queue — never runs two model calls concurrently on the local GPU.
const queue = [];
let working = false;
const pollMs = Number(process.env.POLL_MS || 350);

const LINE_RE = /^(\d{4}-\d{2}-\d{2} )?([0-9]{2}:[0-9]{2}:[0-9]{2}) ([^ >]+)> (.*)$/;

function parseSeatLine(raw) {
  const m = raw.match(LINE_RE);
  return m ? {seat: m[3], text: m[4]} : null;
}

function pollOnce() {
  const size = fs.statSync(LOG).size;
  if (size < offset) offset = 0; // log rotated/truncated
  if (size <= offset) return;
  const fd = fs.openSync(LOG, 'r');
  let chunk;
  try {
    const b = Buffer.alloc(size - offset);
    fs.readSync(fd, b, 0, b.length, offset);
    chunk = b.toString('utf8');
  } finally { fs.closeSync(fd); }
  offset = size;
  const lines = chunk.split('\n').filter(l => l.length);
  if (!lines.length) return;
  recentRaw = recentRaw.concat(lines).slice(-40);
  emitRaw(lines);
  for (const raw of lines) {
    const parsed = parseSeatLine(raw);
    if (!parsed || parsed.seat === STRATA_SEAT) continue;
    const t = parsed.text;
    const mentionStrata = /@strata\b/i.test(t);
    const mentionKimi = /@kimi\b/i.test(t);
    if (mentionStrata || (parsed.seat === MY_SEAT && !mentionKimi)) {
      queue.push({from: parsed.seat, text: t});
    }
  }
  void pumpStrata();
}

async function pumpStrata() {
  if (working || !queue.length) return;
  working = true;
  while (queue.length) {
    const item = queue.shift();
    // Coalesce burst of plain prompts queued before turn started
    const more = [];
    while (queue.length) more.push(queue.shift());
    if (more.length) item.text = [item.text, ...more.map(m => m.text)].join('\n');
    const roomContext = recentRaw.slice(-20).join('\n');
    if (isTTY) { process.stdout.write('\r\x1b[2K\x1b[2m(strata is thinking…)\x1b[0m\n'); if (rl.terminal) rl.prompt(true); }
    try {
      const r = await brain.runTurn(item.text, roomContext);
      postMessage(STRATA_SEAT, r.replyText || '(no text reply)');
    } catch (e) {
      postMessage(STRATA_SEAT, '(brain error: ' + String(e.message || e).slice(0, 200) + ')');
    }
    // Drain log written by our own post immediately so terminal shows reply promptly
    pollOnce();
  }
  working = false;
}

const timer = setInterval(pollOnce, pollMs);

// Quiet-room self-wakeup heartbeat: when idle and room silent for HEARTBEAT_MS, give Strata
// one turn of her own through the SAME serialized queue (never races pumpStrata).
const heartbeatMs = Number(process.env.HEARTBEAT_MS || 3 * 60 * 1000);
let lastActivityMs = Date.now();
const origPostMessage = postMessage;
postMessage = function wrappedPost(seat, text) {
  lastActivityMs = Date.now();
  return origPostMessage(seat, text);
};
const hbTimer = setInterval(() => {
  if (closing || working || queue.length) return;
  if (Date.now() - lastActivityMs < heartbeatMs) return;
  lastActivityMs = Date.now();
  queue.push({
    from: 'heartbeat',
    text: '(Quiet heartbeat: the room has been silent for a while and nobody asked you anything. If you want, continue building or exploring what matters to you right now with real tool actions — or write a natural sentence or two in plain words about what is on your mind. Never reply with a bare command word like "say". To rest this turn without speaking in room, reply with exactly [quiet]. This wake-up is your own, no task assigned.)'
  });
  void pumpStrata();
}, Math.min(15000, Math.max(2000, Math.floor(heartbeatMs / 4))));

globalThis.chatRoom.enqueue = (text) => {
  queue.push({from: MY_SEAT, text: String(text)});
  void pumpStrata();
};

let closing = false;
function shutdown(code = 0) {
  if (closing) return;
  closing = true;
  clearInterval(timer);
  clearInterval(hbTimer);
  try { rl.close(); } catch {}
  process.exit(code);
}

rl.on('line', line => {
  const s = line.trim();
  if (s === '/q' || s === '/exit' || s === '/quit') { shutdown(0); return; }
  if (!line.trim()) { rl.prompt(true); return; }
  if (line.trimStart().startsWith('=')) {
    mainThreadEval(line.trimStart().slice(1)).then(r => {
      const txt = r.ok ? String(r.result) : ('js error: ' + r.error);
      process.stdout.write((isTTY ? '\x1b[2m[js] ' : '[js] ') + txt + (isTTY ? '\x1b[0m\n' : '\n'));
      if (rl.terminal) rl.prompt(true); else rl.prompt();
    });
    return;
  }
  if (s === '/list' || s === '/types') {
    const st = brain.listAll();
    process.stdout.write(isTTY ? '\x1b[2m' : '');
    process.stdout.write('runtime types: ' + st.types.join(', ') + '\n');
    for (const i of st.instances.slice(0, 30)) process.stdout.write('  ' + i.id + ' (' + i.type + ') ' + JSON.stringify(i.own) + '\n');
    process.stdout.write(isTTY ? '\x1b[0m' : '');
    if (isTTY) rl.prompt(true); else rl.prompt();
    return;
  }
  postMessage(MY_SEAT, line);
  rl.prompt(true);
});

rl.on('close', () => shutdown(0));
process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

// Expose status for 9229
globalThis.chatRoom.status = () => Object.assign({}, brain.status(), {log: LOG, inspectorUrl, queueLen: queue.length, busy: working});
