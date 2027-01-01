'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const {splitSelfBlock} = require('./self_ext');
const k185 = require('./k185');

function lastObs(r) {
  return r.modelCall.messages.at(-1).content.replace(/^Observation: /, '');
}

test('self_ext: async constructors derived from sync types by her own design, self-actions, timeout guard, memory persistence, worker thread protocol', async () => {
  await k185.handle({type: 'init', memory: '# test\n', craftJournal: [], jsState: {fns: {}, types: [], instances: []}});
  k185.handle({type: 'tick', chat: 'self async test'});

  // Sync constructor of her design on direct collection
  k185.handle({type: 'model_result', text: JSON.stringify({action: 'define', name: 'Span', parent: 'Root', handler: 'function(xs){ return {span: Math.max(...xs) - Math.min(...xs)}; }'})});
  const syncNew = k185.handle({type: 'model_result', text: JSON.stringify({action: 'new', type: 'Root.Span', id: 'syncSpan1', parentId: 'root', args: [[9, 2, 14]]})});
  assert.equal(JSON.parse(lastObs(syncNew)).fields.span, 12);

  // 1. Async constructor derived from sync Root.Span — uses this.span from parent instance + await timer
  const d1 = await k185.handle({type: 'model_result', text: JSON.stringify({
    action: 'defineAsyncType', name: 'DelayedScale', parent: 'Root.Span', field: undefined,
    handler: 'async function(factor, delayMs){ await new Promise(r => setTimeout(r, delayMs || 25)); return {scaled: this.span * factor, originSpan: this.span}; }'
  })});
  assert.match(lastObs(d1), /Root\.Span\.DelayedScale/);

  // Ordinary `new` action works transparently for async type (returns real resolved instance fields)
  const n1 = await k185.handle({type: 'model_result', text: JSON.stringify({
    action: 'new', type: 'Root.Span.DelayedScale', id: 'dsAsync1', parentId: 'syncSpan1', args: [3, 30]
  })});
  const n1Fields = JSON.parse(lastObs(n1)).fields;
  assert.equal(n1Fields.scaled, 36);      // 12 * 3
  assert.equal(n1Fields.originSpan, 12);  // inherited this.span from sync parent instance

  // inspect works on async instance and shows parent chain Span -> Root
  const i1 = await k185.handle({type: 'model_result', text: JSON.stringify({action: 'inspect', id: 'dsAsync1'})});
  const i1Chain = JSON.parse(lastObs(i1)).chain;
  assert.equal(i1Chain[0].own.scaled, 36);
  assert.equal(i1Chain[1].own.span, 12);

  // 2. Async body form + async method, callMethod awaits method promise
  await k185.handle({type: 'model_result', text: JSON.stringify({
    action: 'defineAsyncType', name: 'AsyncSum', body: 'const [a, b] = args; await new Promise(r => setTimeout(r, 5)); return {total: a + b};',
    methods: {plusMore: 'async function(self, extra){ await new Promise(r => setTimeout(r, 5)); return self.total + extra; }'}
  })});
  const ns = await k185.handle({type: 'model_result', text: JSON.stringify({action: 'newAsync', type: 'Root.AsyncSum', id: 'asum1', args: [20, 22]})});
  assert.equal(JSON.parse(lastObs(ns)).fields.total, 42);
  const cm = await k185.handle({type: 'model_result', text: JSON.stringify({action: 'callMethod', id: 'asum1', method: 'plusMore', args: [8]})});
  assert.equal(JSON.parse(lastObs(cm)).result, 50);

  // 3. Self-authored composite action via defineAction — she creates NEW action names herself
  const dAct = await k185.handle({type: 'model_result', text: JSON.stringify({
    action: 'defineAction', name: 'measurePairs',
    source: 'async function(api, action){ const out = []; for (const xs of action.inputs) { const r = await api.newAsync({type: "Root.AsyncSum", id: action.idPrefix + "_" + out.length, args: xs}); out.push(r.fields.total); } return {totals: out}; }'
  })});
  assert.match(lastObs(dAct), /"definedAction":"measurePairs"/);
  const runAct = await k185.handle({type: 'model_result', text: JSON.stringify({action: 'measurePairs', inputs: [[1, 2], [10, 20], [100, 3]]})});
  assert.deepEqual(JSON.parse(lastObs(runAct)).result.totals, [3, 30, 103]);
  // Reserved name rejected
  assert.match(lastObs(await k185.handle({type: 'model_result', text: JSON.stringify({action: 'defineAction', name: 'sleep', source: 'function(){ return 1; }'})})), /reserved/);

  // 4. Timeout guard on hanging async constructor — fails cleanly and next call still works
  await k185.handle({type: 'model_result', text: JSON.stringify({
    action: 'defineAsyncType', name: 'HangingType', handler: 'async function(){ await new Promise(r => setTimeout(r, 5000)); return {done: true}; }'
  })});
  const hung = await k185.handle({type: 'model_result', text: JSON.stringify({action: 'newAsync', type: 'Root.HangingType', id: 'hang1', args: [], timeoutMs: 200})});
  assert.match(lastObs(hung), /exceeded 200ms/);
  assert.equal(k185.handle({type: 'status'}).ok, true);

  // 5. Persistence block inside res.memory -> fresh child process cold restore
  const snap = k185.handle({type: 'status'});
  assert.ok(snap.memory.includes('K185_SELF_EXT_JSON_START'));
  const {clean, store} = splitSelfBlock(snap.memory);
  assert.ok(!clean.includes('K185_SELF_EXT_JSON'));
  assert.equal(store.types.length, 3); // DelayedScale, AsyncSum, HangingType
  assert.ok(store.actions.measurePairs);

  const childOut = execFileSync(process.execPath, ['-e', `
    const k = require('./k185');
    let raw = '';
    process.stdin.on('data', c => raw += c);
    process.stdin.on('end', async () => {
      const payload = JSON.parse(raw);
      const initRes = await k.handle({type: 'init', memory: payload.memory, craftJournal: [], jsState: {fns: {}, types: [], instances: []}, directState: payload.directState});
      const cleanMemoryHasMarker = initRes.memory.includes('K185_SELF_EXT_JSON_START');
      k.handle({type: 'tick', chat: 'post cold restore'});
      const r = await k.handle({type: 'model_result', text: JSON.stringify({action: 'newAsync', type: 'Root.Span.DelayedScale', id: 'afterCold', parentId: 'syncSpan1', args: [5, 10]})});
      const obs = r.modelCall.messages.at(-1).content.replace(/^Observation: /, '');
      const a = await k.handle({type: 'model_result', text: JSON.stringify({action: 'measurePairs', idPrefix: 'coldP', inputs: [[7, 8]]})});
      const aObs = a.modelCall.messages.at(-1).content.replace(/^Observation: /, '');
      console.log(JSON.stringify({restored: initRes.selfExtRestored, markerKeptForPersistence: cleanMemoryHasMarker, fields: JSON.parse(obs).fields, composite: JSON.parse(aObs).result}));
    });
  `], {cwd: __dirname, input: JSON.stringify({memory: snap.memory, directState: snap.directState}), encoding: 'utf8'});
  const cold = JSON.parse(childOut.trim());
  assert.equal(cold.restored.restoredAsyncTypes, 3);
  assert.equal(cold.restored.restoredActions, 1);
  assert.equal(cold.markerKeptForPersistence, true);
  assert.equal(cold.fields.scaled, 60);
  assert.deepEqual(cold.composite.totals, [15]);
});

test('self_ext runs inside a real worker_threads Worker with async model_result requests resolved via postMessage', async () => {
  const {Worker} = require('node:worker_threads');
  const path = require('node:path');
  const w = new Worker(path.resolve(__dirname, 'k185.js'));
  const call = (msg) => new Promise((resolve, reject) => {
    w.once('message', m => m.error || (m.result && m.result.ok === false && m.result.error) ? reject(new Error(JSON.stringify(m).slice(0, 300))) : resolve(m.result));
    w.postMessage({name: 'K185', args: [msg]});
  });
  try {
    await call({type: 'init', memory: '', craftJournal: [], jsState: {fns: {}, types: [], instances: []}});
    await call({type: 'tick', chat: 'worker async test'});
    const d = await call({type: 'model_result', text: JSON.stringify({action: 'defineAsyncType', name: 'WAsync', handler: 'async function(x){ await new Promise(r => setTimeout(r, 15)); return {y: x + 1}; }'})});
    assert.match(d.modelCall.messages.at(-1).content, /Root\.WAsync/);
    const n = await call({type: 'model_result', text: JSON.stringify({action: 'newAsync', type: 'Root.WAsync', id: 'wa1', args: [41]})});
    assert.equal(JSON.parse(n.modelCall.messages.at(-1).content.replace(/^Observation: /, '')).fields.y, 42);
    // Non-intercepted sync request on worker still returns ordinary snapshot
    const st = await call({type: 'status'});
    assert.equal(st.ok, true);
  } finally {
    await w.terminate();
  }
});

test('self_ext native __k185DirectChat: mid-turn push into turn.messages, idle backlog consumed by tick, bridge re-delivery deduped', async () => {
  await k185.handle({type: 'init', memory: '# direct test\n', craftJournal: [], jsState: {fns: {}, types: [], instances: []}});
  // Ensure idle (turn null) via public sleep action if a previous test left turn open
  if (k185.handle({type: 'status'}).status.inTurn) {
    await k185.handle({type: 'model_result', text: JSON.stringify({action: 'sleep'})});
  }
  assert.equal(globalThis.__k185DirectChat.stats().inTurn, false);
  const pIdle = globalThis.__k185DirectChat.push('**went:** direct question one');
  assert.equal(pIdle.mode, 'backlog');
  const t1 = k185.handle({type: 'tick', chat: ''});
  assert.equal(t1.done, false);
  assert.ok(t1.modelCall.messages.at(-1).content.includes('direct question one'));

  // Busy state: push goes straight into active turn (next modelCall includes it)
  const pBusy = globalThis.__k185DirectChat.push('**went:** second mid-turn message');
  assert.equal(pBusy.mode, 'live-turn');
  const rNext = await k185.handle({type: 'model_result', text: JSON.stringify({action: 'note', text: 'temp step'})});
  assert.ok(rNext.modelCall.messages.some(m => String(m.content).includes('second mid-turn message')));

  // Bridge re-delivery of already-delivered text gets stripped on idle tick after sleep
  await k185.handle({type: 'model_result', text: JSON.stringify({action: 'sleep'})});
  const tDup = k185.handle({type: 'tick', chat: '**went:** direct question one'});
  assert.equal(tDup.done, true); // stripped -> no new turn started
});

test('native mid-turn chat absorption: busy tick with chat appends to turn.messages and returns acceptedChat:true without duplicate on next tick', async () => {
  const k = require('./k185');
  await k.handle({type: 'init', memory: '# midturn chat\n', craftJournal: [], jsState: {fns: {}, types: [], instances: []}});
  k.handle({type: 'tick', chat: 'start turn'});
  assert.equal(k.handle({type: 'status'}).status.inTurn, true);
  const beforeCount = k.handle({type: 'status'}).modelCall ? 0 : 0;
  const b = k.handle({type: 'tick', chat: '**went:** urgent mid-turn note from Viktor'});
  assert.equal(b.busy, true);
  assert.equal(b.acceptedChat, true);
  assert.equal(b.done, true);
  assert.equal(b.modelCall, undefined); // bridge must NOT fire an extra model call for busy tick
  const next = await k.handle({type: 'model_result', text: JSON.stringify({action: 'note', text: 'saw mid-turn chat'})});
  assert.ok(next.modelCall.messages.some(m => String(m.content).includes('urgent mid-turn note from Viktor')));
  // Busy tick with empty chat still busy without acceptedChat
  const emptyTick = k.handle({type: 'tick', chat: ''});
  assert.equal(emptyTick.busy, true);
  assert.equal(emptyTick.acceptedChat, undefined);
});
