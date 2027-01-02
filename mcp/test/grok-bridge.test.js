'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createGrokBridge } = require('../src/grok-bridge');
const { createApp } = require('../src/app');

test('createGrokBridge uses --prompt-file (never -p), allowlists plan permission mode, bounds concurrency and handles timeout/errors cleanly', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reflexia-grok-bridge-test-'));
  const logFile = path.join(dir, 'invocations.jsonl');
  const fakeBin = path.join(dir, 'fake-grok');
  fs.writeFileSync(fakeBin, [
    '#!/usr/bin/env node',
    'const fs = require("node:fs");',
    'const args = process.argv.slice(2);',
    'const get = (f) => { const i = args.indexOf(f); return i === -1 ? null : args[i + 1]; };',
    'const pf = get("--prompt-file");',
    'const prompt = pf ? fs.readFileSync(pf, "utf8") : "";',
    'const mode = get("--permission-mode");',
    'const rec = { hasDashP: args.includes("-p") || args.includes("--single"), hasPromptFlag: args.includes("--prompt-file"), mode, noMemory: args.includes("--no-memory"), model: get("--model"), pid: process.pid, kind: "start" };',
    'fs.appendFileSync(process.env.FAKE_GROK_LOG, JSON.stringify(rec) + "\\n");',
    'const delay = prompt.includes("HANG") ? 5000 : (prompt.includes("SLOW") ? 300 : 30);',
    'setTimeout(() => { fs.appendFileSync(process.env.FAKE_GROK_LOG, JSON.stringify({ kind: "end", pid: process.pid }) + "\\n"); process.stdout.write("GROK_REPLY:" + prompt.split("\\n")[0]); process.exit(0); }, delay);',
  ].join('\n'), { mode: 0o755 });
  fs.chmodSync(fakeBin, 0o755);
  process.env.FAKE_GROK_LOG = logFile;
  t.after(() => { delete process.env.FAKE_GROK_LOG; fs.rmSync(dir, { recursive: true, force: true }); });

  const bridge = createGrokBridge({ bin: fakeBin, maxConcurrent: 2 });

  // Basic happy path + flag safety (even when caller tries permission escalation):
  const r1 = await bridge.askGrok('Hello Grok\nsecond line', { permissionMode: 'bypassPermissions', model: 'grok-4-test' });
  assert.equal(r1.ok, true, 'askGrok happy path ok: ' + JSON.stringify(r1));
  assert.equal(r1.text, 'GROK_REPLY:Hello Grok');

  // Empty prompt never spawns child:
  const empty = await bridge.askGrok('   ');
  assert.equal(empty.ok, false);
  assert.ok(empty.error.includes('non-empty'));

  // Concurrency bound check: 5 SLOW calls with maxConcurrent=2 -> never more than 2 overlapping starts:
  const parallel = await Promise.all(Array.from({ length: 5 }, (_, i) => bridge.askGrok('SLOW task ' + i)));
  assert.ok(parallel.every(r => r.ok), 'all queued SLOW tasks succeed');

  // Timeout returns ok:false cleanly without throwing and cleans temp prompt dirs:
  const beforeTmpDirs = fs.readdirSync(os.tmpdir()).filter(n => n.startsWith('grok-ask-')).length;
  const rTimeout = await bridge.askGrok('HANG forever', { timeoutMs: 500 });
  const afterTmpDirs = fs.readdirSync(os.tmpdir()).filter(n => n.startsWith('grok-ask-')).length;
  assert.equal(rTimeout.ok, false, 'timed out ask returns ok:false');
  assert.equal(beforeTmpDirs, afterTmpDirs, 'no leaked temp prompt directories after timeout');

  const records = fs.readFileSync(logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  const starts = records.filter(r => r.kind === 'start');
  assert.ok(starts.length >= 7, 'expected start records logged');
  assert.ok(starts.every(r => r.hasPromptFlag && !r.hasDashP), 'all calls used --prompt-file and never -p/--single');
  assert.ok(starts.every(r => r.mode === 'plan'), 'bypassPermissions never passed through — forced to plan mode');
  assert.ok(starts.every(r => r.noMemory === true), '--no-memory set by default');

  // Verify max overlap of 2 via event ordering:
  let active = 0, maxSeen = 0;
  for (const r of records) {
    if (r.kind === 'start') { active += 1; maxSeen = Math.max(maxSeen, active); }
    else if (r.kind === 'end') active = Math.max(0, active - 1);
  }
  assert.ok(maxSeen <= 2, 'at most 2 concurrent grok children ever running, observed max=' + maxSeen);
});

test('ask_grok built-in MCP tool routes through Strata profile shared bridge and is reserved from self-authored name collisions', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reflexia-grok-mcp-'));
  const seen = [];
  const fakeBridge = {
    askGrok: async (prompt, opts) => {
      seen.push({ prompt, permissionMode: opts.permissionMode });
      return { ok: true, text: 'mock-grok-answer:' + prompt, durationMs: 5 };
    },
  };
  const app = await createApp({
    profile: 'strata', headless: true, mcpPort: 0, stateDir: path.join(dir, 'mcp-state'), strataHome: dir,
    localRoom: false, tailRepl: false, brain3dRefreshIntervalMs: 600000,
    strataModelUrl: 'http://127.0.0.1:1/v1/chat/completions',
    grokBridge: fakeBridge,
  });
  t.after(async () => { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  assert.equal(globalThis.askGrok, app.strataProfile.askGrok, 'globalThis.askGrok bound at boot');
  assert.equal(app.strataProfile.tools.askGrok, app.strataProfile.askGrok, 'tools.askGrok bound too');

  const r = await app.mcpCallTool('ask_grok', { prompt: 'ping via mcp' });
  assert.equal(r.ok, true);
  assert.equal(r.text, 'mock-grok-answer:ping via mcp');
  assert.deepEqual(seen, [{ prompt: 'ping via mcp', permissionMode: undefined }], 'routed through Strata shared askGrok');
  assert.ok(app.mcpToolsList().some(tool => tool.name === 'ask_grok'), 'ask_grok advertised in MCP tools/list');

  const coll = await app.brain.defineTool({ name: 'ask_grok', description: 'collision', schema: { type: 'object' }, source: 'function(){}' });
  assert.equal(coll.ok, false, 'self-authored tool cannot shadow built-in ask_grok');
});
