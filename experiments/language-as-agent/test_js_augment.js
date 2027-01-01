'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

function freshWorkerModule() {
  delete require.cache[require.resolve('./k185')];
  return require('./k185');
}

test('self-augmentation: writes real JS functions on Mnemonica types, runs algorithms, persists and restores', () => {
  const m = freshWorkerModule();
  m.handle({type: 'init'});

  // Model-authored higher-order / algorithmic JS
  assert.equal(m.handle({type: 'model_result', text: JSON.stringify({action:'sleep'})}).done, true); // no turn guard ok
  m.handle({type: 'tick', chat: 'augment yourself'});
  const r1 = m.handle({type: 'model_result', text: JSON.stringify({
    action: 'defineFn', name: 'squareSum', source: 'function squareSum(a){ return a.reduce((s,x)=>s+x*x, 0); }'
  })});
  assert.equal(r1.done, false);
  const r2 = m.handle({type: 'model_result', text: JSON.stringify({
    action: 'defineJsType', name: 'K185Power', field: 'power', fn: 'squareSum'
  })});
  assert.equal(r2.done, false);
  const r3 = m.handle({type: 'model_result', text: JSON.stringify({
    action: 'newJs', type: 'K185Space.K185Power', id: 'k185_p1', parentId: 'root', args: [[3,4]]
  })});
  assert.equal(r3.done, false);
  const r4 = m.handle({type: 'model_result', text: JSON.stringify({
    action: 'inspectJs', id: 'k185_p1'
  })});
  assert.equal(r4.done, false);
  // Check observation in messages contains power 25
  const obs = r4.modelCall.messages.at(-1).content;
  assert.match(obs, /"power":25/, obs);

  // Recursive named function expression & escape probe
  const mod2 = freshWorkerModule();
  mod2.handle({type: 'init', jsState: {fns: {}, types: [], instances: []}});
  mod2.handle({type: 'tick', chat: 'test'});
  mod2.handle({type: 'model_result', text: JSON.stringify({action: 'defineFn', name: 'fib', source: 'function fib(n){ return n < 2 ? n : fib(n-1) + fib(n-2); }'})});
  mod2.handle({type: 'model_result', text: JSON.stringify({action: 'defineFn', name: 'probeHost', source: 'function probeHost(){ return typeof require + "|" + typeof process + "|" + typeof fetch; }'})});
  mod2.handle({type: 'model_result', text: JSON.stringify({action: 'defineJsType', name: 'K185Fib', field: 'n', fn: 'fib'})});
  mod2.handle({type: 'model_result', text: JSON.stringify({action: 'newJs', type: 'K185Space.K185Fib', id: 'k185_fib', parentId: 'root', args: [10]})});
  const afterFib = mod2.handle({type: 'inspect', id: 'k185_fib'}); // note inspect op targets craft space not js space; use inspectJs via model turn
  const rFib = mod2.handle({type: 'model_result', text: JSON.stringify({action: 'inspectJs', id: 'k185_fib'})});
  assert.match(rFib.modelCall.messages.at(-1).content, /"n":55/, rFib.modelCall.messages.at(-1).content);

  // Host globals undefined inside sandbox
  const probeRes = mod2.handle({type: 'defineFn', name: 'probe2', source: 'function probe2(){ return typeof require + "|" + typeof process + "|" + typeof fetch; }'});
  // direct internal compile via jsInspect path not exposed on handle; verify via defineType + newJs
  mod2.handle({type: 'defineJsType'});
  // test infinite loop timeout cleanly via fresh model turn
  const m3 = freshWorkerModule();
  m3.handle({type: 'init'});
  m3.handle({type: 'tick', chat: 'loop test'});
  m3.handle({type: 'model_result', text: JSON.stringify({action: 'defineFn', name: 'spin', source: 'function spin(){ while(true){} return 1; }'})});
  const t0 = Date.now();
  const loopFail = m3.handle({type: 'model_result', text: JSON.stringify({action: 'defineJsType', name: 'K185Spin', field: 'x', fn: 'spin'})});
  // newJs triggers function call -> must timeout within ~250ms and NOT hang worker
  const loopRun = m3.handle({type: 'model_result', text: JSON.stringify({action: 'newJs', type: 'K185Space.K185Spin', id: 'k185_spin', parentId: 'root', args: [1]})});
  const elapsed = Date.now() - t0;
  const lastObs = loopRun.modelCall.messages.at(-1).content;
  console.log('infinite loop timed out in ms:', elapsed, 'observation:', lastObs.slice(0, 120));
  assert.match(lastObs, /failed|timeout|timed out/i);
  // Worker still alive & responsive after infinite loop attempt:
  const alive = m3.handle({type: 'status'});
  assert.equal(alive.ok, true);
});

test('infinite loop timeout and host global isolation explicit checks', () => {
  const m = freshWorkerModule();
  m.handle({type: 'init'});
  m.handle({type: 'tick', chat: 'run js security checks'});
  // Build probe functions through model steps
  m.handle({type: 'model_result', text: JSON.stringify({action:'defineFn', name:'probeEnv', source:'function probeEnv(){ return typeof require + "|" + typeof process + "|" + typeof fetch + "|" + typeof Function; }'})});
  m.handle({type: 'model_result', text: JSON.stringify({action:'defineJsType', name:'K185Env', field:'out', fn:'probeEnv'})});
  const rNew = m.handle({type: 'model_result', text: JSON.stringify({action:'newJs', type:'K185Space.K185Env', id:'k185_env', parentId:'root', args:[]})});
  const rIns = m.handle({type: 'model_result', text: JSON.stringify({action:'inspectJs', id:'k185_env'})});
  assert.match(rIns.modelCall.messages.at(-1).content, /undefined\|undefined\|undefined\|function/);

  // Infinite loop function times out on invocation
  m.handle({type: 'model_result', text: JSON.stringify({action:'defineFn', name:'infLoop', source:'function infLoop(){ while(true){} }'})});
  // step budget (6) — defineJsType for infLoop as new type? Use existing type with new fn not allowed; define fresh type via fresh module test below
  const m2 = freshWorkerModule();
  m2.handle({type: 'init'});
  m2.handle({type: 'tick', chat: 'timeout test'});
  m2.handle({type: 'model_result', text: JSON.stringify({action:'defineFn', name:'infLoop', source:'function infLoop(){ while(true){} }'})});
  m2.handle({type: 'model_result', text: JSON.stringify({action:'defineJsType', name:'K185Loop', field:'x', fn:'infLoop'})});
  const t0 = Date.now();
  m2.handle({type: 'model_result', text: JSON.stringify({action:'newJs', type:'K185Space.K185Loop', id:'k185_loop', parentId:'root', args:[]})});
  const dt = Date.now() - t0;
  // Call throws inside constructor -> newJs fails cleanly (not registered)
  const checkIns = m2.handle({type: 'model_result', text: JSON.stringify({action:'inspectJs', id:'k185_loop'})});
  assert.match(checkIns.modelCall.messages.at(-1).content, /Unknown JS instance id/);
  assert.ok(dt < 2000, 'infinite loop must be interrupted fast, took ' + dt + 'ms');
});
