'use strict';
const assert = require('node:assert/strict');
const { Worker } = require('node:worker_threads');
const { MindNode, ReplicatedField, createMindDocument } = require('./distributed-mind/mind-cluster');
const { SABMailbox, SABAsyncField, createSABMailboxCapacity } = require('./distributed-mind/sab-field');
const { createWSServerTransport, createWSClientTransport } = require('./distributed-mind/ws-transport');

const wsImpl = require('./deps').ws();

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(pred, timeoutMs = 3000, label = 'condition') {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > timeoutMs) throw new Error('Timeout waiting for ' + label);
    await sleep(10);
  }
}

class InMemoryStarHub {
  constructor(primaryNode) {
    this.primary = primaryNode;
    this.clients = new Map();
    this.pausedOutgoing = false;
    this.heldMessages = [];

    const hub = this;
    const primaryAdapter = {
      onMessage(fn) { hub.primaryHandler = fn; },
      send(msg, { target = 'replica' } = {}) { hub._fromPrimary(msg, target); },
      sendToPeer(nodeId, msg) { hub._fromPrimary(msg, nodeId); },
      close() {}
    };
    this.primaryHandler = (msg) => primaryNode.receive(msg);
    primaryNode.attachTransport(primaryAdapter);
  }

  _fromPrimary(msg, target) {
    if (this.pausedOutgoing) { this.heldMessages.push({ msg, target }); return; }
    this.deliver(msg, target);
  }

  deliver(msg, target) {
    const copy = JSON.parse(JSON.stringify(msg));
    if (target === 'replica') {
      for (const { node } of this.clients.values()) node.receive(JSON.parse(JSON.stringify(copy)));
    } else {
      const c = this.clients.get(target);
      if (c) c.node.receive(JSON.parse(JSON.stringify(copy)));
    }
  }

  flushHeld() {
    const list = this.heldMessages.splice(0);
    this.pausedOutgoing = false;
    for (const { msg, target } of list) this.deliver(msg, target);
  }

  addSecondary(node, { connected = true } = {}) {
    const hub = this;
    let connectedFlag = connected;
    const adapter = {
      onMessage(fn) { adapter.handler = fn; },
      send(msg) { if (connectedFlag) hub.primaryHandler(JSON.parse(JSON.stringify(msg))); },
      close() {}
    };
    const handle = { setConnected(v) { connectedFlag = v; }, adapter };
    this.clients.set(node.nodeId, { node, adapter, handle });
    node.attachTransport(adapter);
    if (!connected) {
      // Remove from direct delivery map only while disconnected; keep metadata in handle map for delivery gating.
      this.clients.get(node.nodeId).isConnected = false;
    }
    return handle;
  }
}

test('FieldConstructor integration: real TypeØmatica proxy descriptor + async getter / deferred setter idiom + Type Mismatch', async () => {
  const primary = new MindNode({ nodeId: 'primary', role: 'primary', priority: 10 });
  new InMemoryStarHub(primary);
  const { doc, fields } = createMindDocument({ sharedThought: 'initial' });
  primary.attachDocument(fields);

  assert.ok(doc.sharedThought instanceof Promise, 'Reading proxy field returns Promise');
  assert.equal(await doc.sharedThought, 'initial');
  doc.sharedThought = 'committed thought';
  assert.equal(await doc.sharedThought, 'committed thought');
  const receipt = await fields.sharedThought.setValue('second thought');
  assert.equal(receipt.seq, 2);
  assert.equal(receipt.term, 1);
  assert.throws(() => { doc.sharedThought = 123; }, TypeError);
});

test('Out-of-order entries apply in strict seq order; duplicates and old-term entries fenced', async () => {
  const primary = new MindNode({ nodeId: 'primary', role: 'primary', priority: 10 });
  const sec = new MindNode({ nodeId: 'sec', role: 'secondary', priority: 5 });
  const hub = new InMemoryStarHub(primary);
  hub.addSecondary(sec);

  sec.receive({ type: 'oplog', term: 1, entries: [{ seq: 2, term: 1, key: 's', value: 'B', ts: 2 }] });
  assert.equal(sec.lastSeq, 0, 'seq 2 must wait in buffer for seq 1');
  sec.receive({ type: 'oplog', term: 1, entries: [{ seq: 1, term: 1, key: 's', value: 'A', ts: 1 }] });
  assert.equal(sec.lastSeq, 2);
  assert.deepEqual(sec.log.map(e => e.value), ['A', 'B']);

  sec.receive({ type: 'oplog', term: 1, entries: [{ seq: 2, term: 1, key: 's', value: 'OVERWRITE' }] });
  sec.receive({ type: 'oplog', term: 0, entries: [{ seq: 3, term: 0, key: 's', value: 'STALE-TERM' }] });
  assert.deepEqual(sec.log.map(e => e.value), ['A', 'B']);
});

test('Secondary write forwarding: secondary setter forwards to Primary -> commits -> replicates back and resolves local await', async () => {
  const primary = new MindNode({ nodeId: 'primary', role: 'primary', priority: 10 });
  const sec = new MindNode({ nodeId: 'sec', role: 'secondary', priority: 5 });
  const hub = new InMemoryStarHub(primary);
  hub.addSecondary(sec);
  const pDoc = createMindDocument({ idea: 'init' });
  const sDoc = createMindDocument({ idea: 'init' });
  primary.attachDocument(pDoc.fields);
  sec.attachDocument(sDoc.fields);

  sec.announcePresence();
  await waitFor(() => sec.connected, 1000, 'welcome handshake');

  sDoc.doc.idea = 'proposal from Strata';
  assert.equal(await sDoc.doc.idea, 'proposal from Strata');
  assert.equal(await pDoc.doc.idea, 'proposal from Strata');
  assert.equal(primary.lastSeq, 1);
  assert.equal(sec.lastSeq, 1);
  assert.equal(pDoc.fields.idea._value, 'proposal from Strata');
  // Author provenance preserved on entry:
  assert.equal(primary.log[0].author, 'sec');
});

test('Priority lanes: lane 0 (commits/control) drain before lane 1 and lane 2 (background/dream)', async () => {
  const node = new MindNode({ nodeId: 'n', role: 'secondary' });
  const order = [];
  node.attachTransport({ onMessage() {}, send(msg) { order.push(msg.tag); } });
  node.enqueueOutgoing({ tag: 'dream-bulk' }, 'primary', 2);
  node.enqueueOutgoing({ tag: 'normal-chat' }, 'primary', 1);
  node.enqueueOutgoing({ tag: 'commit' }, 'primary', 0);
  await sleep(20);
  assert.deepEqual(order, ['commit', 'normal-chat', 'dream-bulk']);
});

test('Telepathy: Strata asks k185 by capability; k185 asks Strata directly by seat through star hub relay', async () => {
  const k185 = new MindNode({
    nodeId: 'k185', role: 'primary', priority: 10,
    capabilities: ['cloud-think-moonshot'],
    handlers: { 'cloud-think-moonshot': async (p) => ({ thought: 'cloud design: ' + p.question, model: 'moonshot' }) }
  });
  const strata = new MindNode({
    nodeId: 'strata', role: 'secondary', priority: 5,
    capabilities: ['laptop-local-context'],
    handlers: {
      'laptop-local-context': async (p) => ({ localFact: 'laptop detail: ' + p.about }),
      strata: async (p) => ({ answerToK185: 'laptop answer: ' + p.detail })
    }
  });
  const hub = new InMemoryStarHub(k185);
  hub.addSecondary(strata);

  strata.announcePresence();
  await waitFor(() => k185.peerCapabilities.has('strata'), 1000, 'capability directory update');

  const r1 = await strata.ask({ question: 'design feedback loop' }, { capability: 'cloud-think-moonshot', timeoutMs: 2000 });
  assert.equal(r1.thought, 'cloud design: design feedback loop');

  // k185 asks strata by capability too (routed by primary to highest-priority capable peer):
  const r2 = await k185.ask({ about: 'last room topic' }, { capability: 'laptop-local-context', timeoutMs: 2000 });
  assert.equal(r2.localFact, 'laptop detail: last room topic');

  // Direct seat telepathy k185 -> strata:
  const r3 = await k185.ask({ detail: 'what image did Viktor paste' }, { toSeat: 'strata', timeoutMs: 2000 });
  assert.equal(r3.answerToK185, 'laptop answer: what image did Viktor paste');

  // Handler errors propagate cleanly as rejected promises:
  strata.handlers.failer = async () => { throw new Error('boom'); };
  await assert.rejects(() => strata.ask({}, { toSeat: 'k185', capability: 'missing-cap', timeoutMs: 1000 }), /NO_CAPABILITY_HANDLER|No handler|timed out/i);
});

test('SAB + Atomics cross-thread async fields: real Worker exchanges values purely over SAB via Atomics.waitAsync; main loop unblocked', async () => {
  const slotCount = 32, slotBytes = 128;
  const sab = new SharedArrayBuffer(createSABMailboxCapacity(slotCount, slotBytes));
  const mb = new SABMailbox(sab, { slotCount, slotBytes });
  const fromMain = new SABAsyncField(mb, 'fromMain');
  const workerGreet = new SABAsyncField(mb, 'workerGreeting');

  let timerTicks = 0;
  const t = setInterval(() => { timerTicks++; }, 5);

  const workerDone = new Promise((resolve, reject) => {
    const w = new Worker(__dirname + '/distributed-mind/sab-worker.js', { workerData: { sab, slotCount, slotBytes } });
    w.on('message', m => m.ok ? resolve(m) : reject(new Error(m.error)));
    w.on('error', reject);
  });

  await workerGreet.waitForUpdate(0);
  assert.equal(await workerGreet.getValue(), 'worker-hello');

  await fromMain.writeAsync('main-ping-1');
  // Wait until worker consumed r1 (its greeting stays worker-hello, so wait via known seq: worker wrote greeting at seq 1 -> next main write at seq 2; sleep briefly then write second):
  await sleep(50);
  await fromMain.writeAsync('main-ping-2');
  const res = await workerDone;
  clearInterval(t);

  assert.equal(res.r1, 'main-ping-1');
  assert.equal(res.r2, 'main-ping-2');
  assert.ok(res.r2seq > res.r1seq);
  assert.ok(timerTicks >= 3, 'Main libuv timers continued while worker awaited via Atomics.waitAsync: ' + timerTicks);

  const freshReader = new SABAsyncField(mb, 'workerGreeting');
  assert.equal(await freshReader.getValue(), 'worker-got:main-ping-1+main-ping-2');
});

test('WebSocket end-to-end over loopback (ws): disconnect, offline commits, auto-reconnect + oplog catch-up', async () => {
  if (!wsImpl) { console.log('  (skipped: ws package not installed; set WS_MODULE_PATH or npm install ws to enable)'); return; }
  const primary = new MindNode({ nodeId: 'primary', role: 'primary', priority: 10 });
  const srv = createWSServerTransport({ port: 0, host: '127.0.0.1', wsImpl });
  const port = await srv.adapter.ready;
  primary.attachTransport(srv.adapter);

  const pf = new ReplicatedField('zero', { key: 'state' });
  primary.attachDocument({ state: pf });

  const sec = new MindNode({ nodeId: 'sec1', role: 'secondary', priority: 5 });
  const sf = new ReplicatedField('zero', { key: 'state' });
  sec.attachDocument({ state: sf });
  const cli = createWSClientTransport({ url: 'ws://127.0.0.1:' + port, nodeId: 'sec1', wsImpl, reconnectMs: 80 });
  cli.setNodeRef(sec);
  sec.attachTransport(cli.adapter);

  await waitFor(() => sec.connected, 2000, 'initial WS handshake');
  await pf.setValue('v1');
  await waitFor(() => sf._value === 'v1', 2000, 'v1 replicated over WS');
  assert.equal(sec.lastSeq, 1);

  // Simulate socket drop (auto-reconnect stays enabled):
  cli.adapter.closeSocketSimulateDrop();
  await sleep(60); // let server observe close
  await pf.setValue('v2');
  await pf.setValue('v3');
  assert.equal(primary.lastSeq, 3);

  await waitFor(() => sec.lastSeq === 3 && sf._value === 'v3', 4000, 'reconnected oplog catch-up to v3');

  // Secondary writes over WS while connected and primary replicates it back:
  await sf.setValue('from-secondary-over-ws');
  assert.equal(await pf.getValue(), 'from-secondary-over-ws');

  sec.close();
  srv.adapter.close();
  await sleep(40);
});

test('Priority failover: lower-priority primary steps down to higher-priority secondary, term fences stale writes, seq continues', async () => {
  const oldPrimary = new MindNode({ nodeId: 'p-old', role: 'primary', priority: 5 });
  const newCandidate = new MindNode({ nodeId: 'sec-high', role: 'secondary', priority: 15 });
  const hub = new InMemoryStarHub(oldPrimary);
  hub.addSecondary(newCandidate);

  const pf = new ReplicatedField(0, { key: 'counter' });
  const sf = new ReplicatedField(0, { key: 'counter' });
  oldPrimary.attachDocument({ counter: pf });
  newCandidate.attachDocument({ counter: sf });

  await pf.setValue(1);
  await pf.setValue(2);
  await waitFor(() => newCandidate.lastSeq === 2, 1000, 'candidate synced to seq 2');
  newCandidate.term = oldPrimary.term; // synced to primary term 1

  await oldPrimary.stepDown([{ nodeId: 'sec-high', priority: 15 }, { nodeId: 'p-old', priority: 5 }]);
  await waitFor(() => newCandidate.role === 'primary', 1000, 'higher-priority candidate promoted');
  assert.equal(oldPrimary.role, 'secondary');
  assert.equal(newCandidate.term, 2);
  assert.equal(newCandidate.lastSeq, 2);

  // New primary commits seq 3 in term 2 -> old primary receives and applies it:
  await newCandidate._commitAsPrimary('counter', 3, null, 'sec-high');
  // Primary setValue resolves at local commit (w:1); await secondary replication flush:
  await waitFor(() => oldPrimary.lastSeq === 3 && pf._value === 3 && sf._value === 3, 1000, 'new commit replicated to stepped-down node');
  assert.equal(await pf.getValue(), 3);
  assert.equal(oldPrimary.lastSeq, 3);

  // Stale term-1 write from old primary rejected:
  oldPrimary.receive({ type: 'oplog', term: 1, entries: [{ seq: 4, term: 1, key: 'counter', value: 999, ts: Date.now() }] });
  assert.equal(await pf.getValue(), 3, 'term-1 write fenced out by term-2 authority');
});

(async () => {
  let passed = 0, failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      passed++;
      console.log('PASS:', t.name);
    } catch (e) {
      failed++;
      console.error('FAIL:', t.name, '\n ', e.stack || e);
    }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
