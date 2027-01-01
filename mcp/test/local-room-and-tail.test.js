'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { PassThrough, Writable } = require('node:stream');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');
const nodeTail = require('../vendor/node-tail.js');

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
async function waitFor(cond, timeoutMs = 6000, label = 'condition') {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (cond()) return;
    await sleep(40);
  }
  throw new Error('Timed out waiting for ' + label);
}

// Async spawn helper (never block parent event loop when the in-process app must service requests!):
function runAsync(cmd, args, options, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, options);
    let stdout = '', stderr = '';
    child.stdout.on('data', c => { stdout += c; });
    child.stderr.on('data', c => { stderr += c; });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} reject(new Error('spawn timed out: ' + stderr)); }, timeoutMs);
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ status: code, stdout, stderr }); });
  });
}

test('default local room uses standard chat_s protocol for Viktor/Kimi/agent history and mention routing', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reflexia-lroom-'));
  const roomLog = path.join(dir, 'room.chat.log');
  const binDir = path.resolve(__dirname, '..', 'bin');

  const modelPrompts = [];
  let replyCounter = 0;
  const modelClient = {
    url: 'mock://room', model: 'mock-room',
    async complete({ messages }) {
      const lastUser = messages.filter(m => m.role === 'user').slice(-1)[0];
      modelPrompts.push(lastUser.content);
      replyCounter += 1;
      return { content: 'reply number ' + replyCounter, toolCalls: [], finishReason: 'stop', usage: null };
    },
  };

  const app = await createApp({
    headless: true, mcpPort: 0, stateDir: dir, chatSeat: 'viktor',
    modelClient, localRoomLog: roomLog, localRoomPollMs: 200, localRoomBurstMs: 250,
  });
  t.after(async () => { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  assert.ok(app.localRoom.enabled);
  assert.equal(app.localRoom.logPath, roomLog);
  assert.ok(app.peers.listConnections().some(c => c.name === 'local' && c.logPath === roomLog), 'local room registered in chat_connections');
  assert.ok(fs.existsSync(roomLog), 'room log file touched on startup');

  const env = Object.assign({}, process.env, { CHAT_LOG: roomLog });
  const say = (seat, text) => {
    const r = spawnSync(path.join(binDir, 'say'), [seat, text], { env, encoding: 'utf8' });
    assert.equal(r.status, 0, 'bin/say exit 0: ' + r.stderr);
  };

  // 1. Another agent posts WITHOUT @agent mention -> in room history, local agent stays quiet (no model cross-talk):
  say('kimi', 'just a note without mention');
  await sleep(900);
  assert.equal(modelPrompts.length, 0, 'non-mentioned external message did not trigger local model turn');
  assert.match(fs.readFileSync(roomLog, 'utf8'), /\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} kimi> just a note without mention/);

  // 2. Start external bin/next watcher BEFORE post; Kimi addresses @agent -> agent replies into room log:
  let nextOut = '';
  const nextDone = new Promise((resolve, reject) => {
    const nextP = spawn(path.join(binDir, 'next'), ['kimi'], { env });
    const to = setTimeout(() => { nextP.kill('SIGKILL'); reject(new Error('bin/next timed out')); }, 8000);
    nextP.stdout.on('data', c => { nextOut += c; });
    nextP.on('close', (code) => { clearTimeout(to); assert.equal(code, 0); resolve(); });
  });
  await sleep(200);

  say('kimi', '@agent what do you think about shared rooms?');
  await waitFor(() => fs.readFileSync(roomLog, 'utf8').includes('agent> reply number 1'), 6000, 'agent reply written into local room log');
  await nextDone;
  assert.match(nextOut, /agent> reply number 1/, 'bin/next woke Kimi watcher with the agent reply from room (chat_s protocol: skips own seat lines)');
  assert.ok(!nextOut.includes('kimi> @agent'), 'bin/next filters out watcher own lines like chat_s/next');
  assert.equal(modelPrompts.length, 1);
  assert.ok(String(modelPrompts[0]).includes('what do you think about shared rooms?'), 'model saw room message with sender context');

  const lines = fs.readFileSync(roomLog, 'utf8').trim().split('\n');
  assert.ok(lines.some(l => l.includes('kimi> @agent')) && lines.some(l => l.includes('agent> reply number 1')));
  assert.ok(lines.every(l => /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} [^ >]+> /.test(l)), 'every room line follows YYYY-MM-DD HH:MM:SS seat> text protocol');

  // 3. Operator seat line from external terminal (no other-agent mention) also gets local agent response into room:
  say('viktor', 'hello agent from another terminal');
  await waitFor(() => fs.readFileSync(roomLog, 'utf8').includes('agent> reply number 2'), 6000, 'agent replied to external viktor line in room');
  assert.equal(modelPrompts.length, 2);
});

test('node-tail tail REPL backdoor evaluates appended JS in main realm sequentially (incl. Cyrillic/emoji byte offsets)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reflexia-tailrepl-'));
  const app = await createApp({
    headless: true, mcpPort: 0, stateDir: dir, apiKey: 'k', modelUrl: 'http://127.0.0.1:9/unused',
    brain3dRefreshIntervalMs: 600000, localRoom: true,
  });
  t.after(async () => { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  assert.ok(app.tailRepl, 'tail REPL backdoor enabled by default');
  const inPath = app.tailRepl.inputPath;
  const outPath = app.tailRepl.outputPath;
  assert.ok(fs.existsSync(inPath) && fs.existsSync(outPath));

  // Connect via vendored node-tail exactly like an external client:
  const connIn = await new Promise((res, rej) => nodeTail.connect(path.relative(process.cwd(), inPath), (e, c) => e ? rej(e) : res(c)));
  t.after(() => { try { connIn.del(); } catch (_) {} });

  app.brain.addNote('existing note for count', ['t']);

  const cmds = [
    'brain.stats().notesCount + 100',
    '({ greeting: "привет", emoji: "🚀", len: "мир".length })',
    'return typeof peers.listConnections === "function" ? "peers-ok" : "missing";',
  ];
  for (const c of cmds) await new Promise(r => connIn.msg(c, () => r()));

  let records = [];
  await waitFor(() => {
    const lines = fs.readFileSync(outPath, 'utf8').trim().split('\n').filter(Boolean);
    records = lines.map(l => JSON.parse(l));
    return records.length >= cmds.length;
  }, 6000, 'three JSON result lines appended to backdoor out file');

  assert.equal(records[0].ok, true, JSON.stringify(records[0]));
  assert.equal(records[0].result, '101');
  assert.equal(records[1].ok, true);
  assert.ok(records[1].result.includes('привет') && records[1].result.includes('🚀'), 'multibyte Unicode line evaluated intact after previous line: ' + records[1].result);
  assert.equal(records[2].result, "'peers-ok'", 'return statement with peers binding evaluated in main realm');

  // One-shot external helper bin/repl-tail via async spawn (external process talks ONLY via files — no CDP / no MCP):
  const replTail = path.join(__dirname, '..', 'bin', 'repl-tail');
  const env = Object.assign({}, process.env, { AGENT_STATE_DIR: dir });

  const r = await runAsync(process.execPath, [replTail, 'brain.stats().notesCount * 2 + 20'], { env });
  assert.equal(r.status, 0, 'repl-tail exit 0, stderr=' + r.stderr);
  assert.equal(r.stdout.trim(), '22', 'repl-tail printed exact main-realm evaluation result (1 note * 2 + 20 = 22)');

  const rErr = await runAsync(process.execPath, [replTail, 'throw new Error("boom-test")'], { env });
  assert.equal(rErr.status, 1);
  assert.ok(rErr.stderr.includes('boom-test'), 'error surfaced to caller: ' + rErr.stderr);

  const rAfter = await runAsync(process.execPath, [replTail, '6 * 7'], { env });
  assert.equal(rAfter.status, 0);
  assert.equal(rAfter.stdout.trim(), '42', 'REPL still alive after error line');
});

test('TUI plain default seat posts into local room log and writes agent reply there (in-between history shared)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reflexia-tui-room-'));
  const roomLog = path.join(dir, 'room.chat.log');
  const input = new PassThrough();
  let out = '';
  const output = new Writable({ write(c, e, cb) { out += c; cb(); } });

  let calls = 0;
  const modelClient = {
    url: 'mock://tuiroom', model: 'mock',
    async complete() { calls += 1; return { content: 'TUI shared reply', toolCalls: [], finishReason: 'stop', usage: null }; },
  };

  const app = await createApp({
    headless: false, input, output, ansi: false, exitOnQuit: false, mcpPort: 0, stateDir: dir,
    localRoomLog: roomLog, localRoomPollMs: 200, chatSeat: 'viktor', modelClient, apiKey: 'k', tailRepl: false,
  });
  t.after(async () => { input.end(); await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  input.write('message in default chat\n');
  await waitFor(() => fs.existsSync(roomLog) && fs.readFileSync(roomLog, 'utf8').includes('agent> TUI shared reply'), 5000, 'TUI message + agent reply both written to local room log');
  const text = fs.readFileSync(roomLog, 'utf8');
  assert.ok(text.includes('viktor> message in default chat'));
  assert.ok(text.includes('agent> TUI shared reply'));
  assert.equal(calls, 1, 'no double model invocation from room echo');
});
