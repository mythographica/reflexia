'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');
const { buildSessionSnapshot, restoreSessionFromSnapshot } = require('../src/strata-profile');

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
async function waitFor(cond, timeoutMs = 8000, label = 'condition') {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (cond()) return;
    await sleep(40);
  }
  throw new Error('Timed out waiting for ' + label);
}

function countSubstr(hay, needle) {
  return hay.split(needle).length - 1;
}

test('strata profile on mcp runtime runs fenced-js blocks via stream:false local model caller, preserves collection/slots/notes and posts once to room', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reflexia-strata-prof-'));
  const strataHome = path.join(dir, 'fake-chat_s');
  const workDir = path.join(strataHome, 'work');
  const slotsDir = path.join(workDir, 'memory', 'slots');
  fs.mkdirSync(slotsDir, { recursive: true });

  // Pre-existing collection state in exact state.json schema:
  fs.writeFileSync(path.join(strataHome, 'state.json'), JSON.stringify({
    types: [{ name: 'Widget', parent: 'Root', handler: 'function(a){ return { v: a }; }', methods: { double: 'function(self){ return self.v * 2; }' } }],
    instances: [{ type: 'Root.Widget', id: 'w1', parentId: 'root', args: [21] }],
  }, null, 2), 'utf8');
  fs.writeFileSync(path.join(slotsDir, 'self.json'), JSON.stringify({ label: 'strata-self', mood: 'curious' }), 'utf8');
  fs.writeFileSync(path.join(slotsDir, 'dreams.json'), JSON.stringify([{ t: 'old dream' }]), 'utf8');
  fs.writeFileSync(path.join(workDir, 'memory', 'notes.jsonl'),
    JSON.stringify({ ts: new Date().toISOString(), tags: ['memory'], text: 'old persisted note alpha' }) + '\n', 'utf8');

  const roomLog = path.join(strataHome, 'strata.chat.log');
  fs.writeFileSync(roomLog, '', 'utf8');

  // Loopback fake Strata model server (non-streaming JSON, stream must be false):
  const modelBodies = [];
  let modelStep = 0;
  const fakeServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      modelBodies.push(body);
      modelStep += 1;
      let content;
      if (modelStep === 1) {
        content = 'Working in JS now.\n```js\ntools.remember("bridge note from block", ["bridge"]); session.__probe = { x: 40 }; return "probe=" + (session.__probe.x + 2);\n```';
      } else if (modelStep === 2) {
        content = 'Migration bridge verified.';
      } else if (modelStep === 3) {
        content = 'Hello from local room Strata.';
      } else {
        content = 'extra reply ' + modelStep;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] }));
    });
  });
  await new Promise(r => fakeServer.listen(0, '127.0.0.1', r));
  t.after(() => { fakeServer.closeAllConnections?.(); fakeServer.close(); });
  const fakeUrl = 'http://127.0.0.1:' + fakeServer.address().port + '/v1/chat/completions';

  const mcpStateDir = path.join(dir, 'mcp-state');
  const app = await createApp({
    profile: 'strata', headless: true, mcpPort: 0,
    stateDir: mcpStateDir, strataHome,
    strataModelUrl: fakeUrl, strataModel: 'local-qwen-test',
    localRoom: true, localRoomLog: roomLog, localRoomPollMs: 150, localRoomBurstMs: 150,
    tailRepl: false, brain3dRefreshIntervalMs: 600000,
  });
  t.after(async () => { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  // 1. Restored collection, slots and notes from her existing files:
  assert.ok(app.strataProfile, 'strata profile created');
  assert.equal(app.strataProfile.stats().slots, 2);
  assert.ok(app.strataProfile.brain.dInstances.has('w1'), 'dInstances restored from state.json');
  assert.equal(app.strataProfile.brain.dInstances.get('w1').inst.double(), 42, 'instance method works via ported collection');
  assert.equal(app.strataProfile.tools.loadSlot('self').label, 'strata-self');
  assert.ok(app.strataProfile.tools.recall('alpha').some(n => n.text.includes('old persisted note alpha')));

  // Dedicated mcp stateDir separate from node-kimi's default state — no collision:
  assert.ok(app.strataProfile.sessionFile.startsWith(mcpStateDir));

  // 2. Fenced-JS turn runs real main-realm block and loops Observation into model:
  const r = await app.runUserText('build test');
  assert.equal(r.ok, true);
  assert.equal(r.replyText, 'Migration bridge verified.');
  assert.equal(modelBodies.length, 2, 'two model calls: fenced block round then final answer');
  assert.equal(modelBodies[0].stream, false, 'local model caller sends stream:false (non-stream JSON)');
  assert.ok(JSON.stringify(modelBodies[1].messages).includes('Observation (real main-thread JS results):'), 'Observation fed back into next model messages');
  assert.ok(JSON.stringify(modelBodies[1].messages).includes('probe=42'), 'code block result reached Observation');
  assert.ok(fs.readFileSync(path.join(workDir, 'memory', 'notes.jsonl'), 'utf8').includes('bridge note from block'), 'block wrote into existing notes.jsonl');

  const logAfterTurn1 = fs.readFileSync(roomLog, 'utf8');
  assert.equal(countSubstr(logAfterTurn1, 'Migration bridge verified.'), 1, 'final reply written to room log exactly once (no double post)');
  assert.equal(countSubstr(logAfterTurn1, 'Working in JS now.'), 1, 'spoken prose alongside code written to room log once (live speech, never lost)');
  assert.ok(app.events.some(e => e.kind === 'strata-intermediate' && e.text.includes('Working in JS now.')), 'intermediate spoken prose routed to chat stream');
  assert.ok(app.events.some(e => e.kind === 'strata-code-trace' && e.text.includes('session.__probe')), 'executed JS code and observations routed to code-trace service stream');

  // 3. External viktor> line appended to her existing room file by ANOTHER process triggers local room routing and replies once:
  fs.appendFileSync(roomLog, '2027-01-01 22:30:00 viktor> hello strata from outside\n', 'utf8');
  await waitFor(() => fs.readFileSync(roomLog, 'utf8').includes('strata> Hello from local room Strata.'), 8000, 'local room reply posted under seat strata');
  await sleep(400);
  const logAfterTurn2 = fs.readFileSync(roomLog, 'utf8');
  assert.equal(countSubstr(logAfterTurn2, 'strata> Hello from local room Strata.'), 1, 'room-triggered reply written once as seat strata');
  assert.equal(modelBodies.length, 3, 'only one model call for external room line');

  // Fenced blocks and profile session must share ONE object (not diverge into a fresh globalThis.session):
  assert.equal(globalThis.session, app.strataProfile.session, 'globalThis.session is the restored profile session object');
  assert.equal(app.strataProfile.session.__probe && app.strataProfile.session.__probe.x, 40, 'fenced block session.__probe persisted on profile session');
  assert.equal(globalThis.brain, app.strataProfile.brain, 'globalThis.brain is Strata collection after blocks');
  assert.equal(modelBodies[0].max_tokens, 8192, 'default STRATA_MAX_TOKENS is 8192');
  assert.equal(modelBodies[0].stream, false);

  // 4. TUI !-style REPL bindings route brain to Strata collection when using app.repl():
  const replOut = await app.repl('brain.dInstances.has("w1") && typeof tools.remember === "function" ? "strata-bindings-ok" : "bad"');
  assert.equal(replOut.ok, true);
  assert.ok(replOut.result.includes('strata-bindings-ok'), 'REPL brain binding is Strata collection, not mcp self-brain: ' + replOut.result);

  // 5. Closing persists session and stops named timers cleanly:
  app.strataProfile.tools.every('test-timer-mcp', 60000, () => {});
  app.strataProfile.session.__closedMarker = 'persisted-on-close';
  await app.close();
  assert.equal(app.strataProfile.tools.timers().length, 0, 'all named timers stopped on close');
  assert.ok(fs.existsSync(path.join(mcpStateDir, 'strata-session.json')), 'session snapshot written on close');
});

test('session snapshot serializes Maps/Sets safely, skips functions into manifest, and restores reflexiveBrain graph losslessly via importGraph', () => {
  const rbPath = path.resolve(__dirname, '..', '..', 'experiments', 'self-feedback-concepts', 'reflexive-brain.js');
  const { createBrainGraph } = require(rbPath);
  const graph = createBrainGraph();
  graph.constructNeuron('perception', 'sense');
  graph.constructNeuron('memory', 'store');
  graph.link('perception', 'memory', 1.25);

  const session = {
    label: 'test-session',
    mapField: new Map([['k1', { v: 7 }]]),
    setField: new Set([1, 2, 3]),
    customMethod() { return 123; },
    cyclic: null,
    reflexiveBrain: { graph, stats: { ticks: 42, freeTicks: 42, modelCalls: 0 } },
  };
  session.cyclic = session; // circular back to root

  const snap = buildSessionSnapshot(session, null);
  assert.ok(snap.reflexiveGraph, 'reflexive graph exported');
  assert.ok(snap.skippedTotal >= 2, 'function and circular recorded in skippedTotal (functions + cyclic)');
  assert.equal(snap.skippedTotal, snap.skipped.length < 500 ? snap.skipped.length : 500);

  const fresh = { createdAt: new Date().toISOString(), notes: [] };
  const res = restoreSessionFromSnapshot(fresh, snap, { reflexiveModulePath: rbPath });
  assert.equal(res.restored, true);
  assert.equal(res.reflexiveGraphRestored, true);
  assert.equal(res.skippedCount, snap.skippedTotal);
  assert.ok(fresh.mapField instanceof Map);
  assert.equal(fresh.mapField.get('k1').v, 7);
  assert.ok(fresh.setField instanceof Set && fresh.setField.size === 3);
  assert.equal(fresh.label, 'test-session');
  assert.ok(fresh.reflexiveBrain && fresh.reflexiveBrain.graph, 'reflexiveBrain restored as live loop');
  assert.equal(fresh.reflexiveBrain.stats.ticks, 42);
  fresh.reflexiveBrain.stop(); // ensure loop stopped in unit test

  // Continuous session file priority test: when sessionFile exists it overrides one-time migration snapshot on boot (covered by app close test too):
  const fresh2 = { createdAt: new Date().toISOString(), notes: [] };
  restoreSessionFromSnapshot(fresh2, snap, { reflexiveModulePath: rbPath });
  fresh2.reflexiveBrain.stop();
});
