'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

function freshWorker() {
  delete require.cache[require.resolve('./k185')];
  return require('./k185');
}

test('direct Mnemonica define/new/callMethod on own collection with free names and JS handlers', () => {
  const m = freshWorker();
  m.handle({type: 'init'});
  m.handle({type: 'tick', chat: 'build a tree'});

  const d1 = m.handle({type: 'model_result', text: JSON.stringify({
    action: 'define', name: 'Tree', parent: 'Root',
    handler: 'function(h){ return {height: h * 2, label: "oak-" + h}; }',
    methods: {double: 'function(self){ return self.height * 2; }'}
  })});
  assert.equal(d1.done, false);

  const n1 = m.handle({type: 'model_result', text: JSON.stringify({
    action: 'new', type: 'Root.Tree', id: 'myOak', parentId: 'root', args: [7]
  })});
  assert.equal(n1.done, false);
  const obsNew = n1.modelCall.messages.at(-1).content;
  assert.match(obsNew, /"height":14/);
  assert.match(obsNew, /oak-7/);

  const c1 = m.handle({type: 'model_result', text: JSON.stringify({
    action: 'callMethod', id: 'myOak', method: 'double', args: []
  })});
  assert.match(c1.modelCall.messages.at(-1).content, /"result":28/);

  const ins = m.handle({type: 'model_result', text: JSON.stringify({action: 'inspect', id: 'myOak'})});
  assert.match(ins.modelCall.messages.at(-1).content, /Tree/);
  const fin = m.handle({type: 'model_result', text: JSON.stringify({action: 'say', text: 'Tree works'})});
  assert.equal(fin.done, true);

  // directState persisted -> fresh worker restores types, handlers, methods, instances
  const m2 = freshWorker();
  m2.handle({type: 'init', directState: fin.directState});
  m2.handle({type: 'tick', chat: 'check restored'});
  const callRestored = m2.handle({type: 'model_result', text: JSON.stringify({
    action: 'callMethod', id: 'myOak', method: 'double', args: []
  })});
  assert.match(callRestored.modelCall.messages.at(-1).content, /"result":28/);

  // Subtype from parent INSTANCE (Root.Tree child) with free name
  const m3 = freshWorker();
  m3.handle({type: 'init', directState: fin.directState});
  m3.handle({type: 'tick', chat: 'subtree'});
  m3.handle({type: 'model_result', text: JSON.stringify({
    action: 'define', name: 'Pine', parent: 'Root.Tree',
    handler: 'function(extra, selfArgs){ return {extraNeedle: extra, inheritedHeightDoubled: extra * 3}; }'
  })});
  const ns = m3.handle({type: 'model_result', text: JSON.stringify({
    action: 'new', type: 'Root.Tree.Pine', id: 'pineChild', parentId: 'myOak', args: [3]
  })});
  assert.match(ns.modelCall.messages.at(-1).content, /"extraNeedle":3/);
  const pi = m3.handle({type: 'model_result', text: JSON.stringify({action: 'inspect', id: 'pineChild'})});
  const piText = pi.modelCall.messages.at(-1).content;
  assert.match(piText, /Pine/);
  assert.match(piText, /myOak|Tree/); // inherits parent chain
});

test('infinite loop in direct define handler times out cleanly and worker survives', () => {
  const m = freshWorker();
  m.handle({type: 'init'});
  m.handle({type: 'tick', chat: 'loop test'});
  m.handle({type: 'model_result', text: JSON.stringify({
    action: 'define', name: 'BadLoop', handler: 'function(x){ while(true){} return {}; }'
  })});
  const t0 = Date.now();
  const n = m.handle({type: 'model_result', text: JSON.stringify({
    action: 'new', type: 'Root.BadLoop', id: 'bad1', parentId: 'root', args: [1]
  })});
  const dt = Date.now() - t0;
  assert.match(n.modelCall.messages.at(-1).content, /failed/);
  assert.ok(dt < 2000, 'loop timeout took too long: ' + dt);
  assert.equal(m.handle({type: 'status'}).ok, true);
  m.handle({type: 'model_result', text: JSON.stringify({action: 'inspect', id: 'bad1'})}); // verify model step continues cleanly
});

test('Moonshot web actions emit search/fetch webCall and accept web_result observations', () => {
  const m = freshWorker();
  m.handle({type: 'init'});
  m.handle({type: 'tick', chat: 'search web'});
  const ws = m.handle({type: 'model_result', text: JSON.stringify({action: 'webSearch', query: 'mnemonica latest version'})});
  assert.equal(ws.done, false);
  assert.deepEqual(ws.webCall, {kind: 'search', query: 'mnemonica latest version'});
  assert.match(ws.status.detail, /searching web via Moonshot/);

  const afterSearch = m.handle({type: 'web_result', result: {ok: true, count: 1, results: [{title: 'mnemonica 1.5.4', url: 'https://npmjs.com/package/mnemonica', snippet: 'latest'}]}});
  assert.equal(afterSearch.done, false);
  assert.match(afterSearch.modelCall.messages.at(-1).content, /mnemonica 1\.5\.4/);

  const wf = m.handle({type: 'model_result', text: JSON.stringify({action: 'webFetch', url: 'https://example.com'})});
  assert.deepEqual(wf.webCall, {kind: 'fetch', url: 'https://example.com'});
  const afterFetch = m.handle({type: 'web_result', result: {ok: true, markdown: 'Example Domain text here'}});
  assert.match(afterFetch.modelCall.messages.at(-1).content, /Example Domain text here/);
  const fin = m.handle({type: 'model_result', text: JSON.stringify({action: 'say', text: 'Found it.'})});
  assert.equal(fin.done, true);
});
