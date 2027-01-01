'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const k185 = require('./k185');

const LCS_SRC = 'function lcsString(input){ const a=String(input.a), b=String(input.b); const m=a.length, n=b.length; const dp=Array.from({length:m+1},()=>Array(n+1).fill("")); for(let i=m-1;i>=0;i--){ for(let j=n-1;j>=0;j--){ dp[i][j]=a[i]===b[j] ? a[i]+dp[i+1][j+1] : (dp[i+1][j].length>=dp[i][j+1].length ? dp[i+1][j] : dp[i][j+1]); } } return dp[0][0]; }';

test('N-API nativeDispatch on live receiver: lcsString wrapper selected repeatedly with new inputs, stale scores discarded, ties rejected', () => {
  k185.handle({type: 'init', memory: '', craftJournal: [], jsState: {fns: {}, types: [], instances: []}});
  k185.handle({type: 'tick', chat: 'test native dispatch'});

  // Step 1: define lcsString wrapper source via defineFn (slot registered once)
  const d = k185.handle({type: 'model_result', text: JSON.stringify({action: 'defineFn', name: 'lcsString', source: LCS_SRC})});
  assert.equal(d.done, false);
  assert.equal(d.nativeTable.actions.length, 1);
  assert.equal(d.nativeTable.actions[0], 'lcsString');
  const ver1 = d.nativeTable.version;

  // Step 2: native C++ dispatch selects lcsString on first input
  const n1 = k185.handle({type: 'model_result', text: JSON.stringify({action: 'nativeDispatch', version: ver1, scores: [0.91], input: {a: 'XMJYAUZ', b: 'MZJAWXU'}})});
  assert.equal(n1.done, false);
  const obs1 = n1.modelCall.messages.at(-1).content;
  assert.match(obs1, /"calledSlot":"lcsString"/);
  assert.match(obs1, /"result":"MJAU"/);
  assert.match(obs1, /"onLiveReceiver":true/);

  // Step 3: native C++ dispatch selects same wrapper again with NEW inputs (Astra's test)
  const n2 = k185.handle({type: 'model_result', text: JSON.stringify({action: 'nativeDispatch', version: ver1, scores: [0.88], input: {a: 'AGGTAB', b: 'GXTXAYB'}})});
  assert.match(n2.modelCall.messages.at(-1).content, /"result":"GTAB"/);
  assert.match(n2.modelCall.messages.at(-1).content, /"receiverDispatchCount":2/);

  // Step 4: define second function -> action table version changes
  const d2 = k185.handle({type: 'model_result', text: JSON.stringify({action: 'defineFn', name: 'doubleIt', source: 'function doubleIt(x){ return x * 2; }'})});
  const ver2 = d2.nativeTable.version;
  assert.notEqual(ver2, ver1);

  // Step 5: stale version scores must be discarded and NOT executed
  const stale = k185.handle({type: 'model_result', text: JSON.stringify({action: 'nativeDispatch', version: ver1, scores: [0.9, 0.1], input: 99})});
  const staleObs = stale.modelCall.messages.at(-1).content;
  assert.match(staleObs, /"staleScores":true/);
  assert.match(staleObs, new RegExp('"currentVersion":' + ver2));

  // Step 6: tie scores rejected by C++ addon (unique argmax enforcement) without crashing worker
  const tie = k185.handle({type: 'model_result', text: JSON.stringify({action: 'nativeDispatch', version: ver2, scores: [0.5, 0.5], input: 3})});
  assert.match(tie.modelCall.messages.at(-1).content, /native C\+\+ dispatch rejected selection/);
  assert.equal(k185.handle({type: 'status'}).ok, true);

  // Step 7: valid current-version dispatch over 2 slots selects doubleIt on index 1
  const ok2 = k185.handle({type: 'model_result', text: JSON.stringify({action: 'nativeDispatch', version: ver2, scores: [0.1, 0.99], input: 21})});
  assert.match(ok2.modelCall.messages.at(-1).content, /"calledSlot":"doubleIt"/);
  assert.match(ok2.modelCall.messages.at(-1).content, /"result":42/);
  assert.match(ok2.modelCall.messages.at(-1).content, /"receiverDispatchCount":3/); // stale and tie did NOT increment execution count!
});
