'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const k185 = require('./k185');

function step(act) {
  return k185.handle({type: 'model_result', text: JSON.stringify(act)});
}
function lastObs(r) {
  return r.modelCall.messages.at(-1).content;
}

test('C++ native graph constructors: napi_create_function + Mnemonica define, parent chain, reuse, ref composition, cross-kind subtypes, error recovery, persistence', () => {
  k185.handle({type: 'init', memory: '', craftJournal: [], jsState: {fns: {}, types: [], instances: []}});
  k185.handle({type: 'tick', chat: 'native graph test'});

  // Regular JS-handler parent type on the direct collection
  const pDef = step({action: 'define', name: 'Bench', parent: 'Root', handler: 'function(label){ return {label: String(label)}; }'});
  assert.match(lastObs(pDef), /Root\.Bench/);
  const pNew = step({action: 'new', type: 'Root.Bench', id: 'bench1', parentId: 'root', args: ['alpha']});
  assert.equal(JSON.parse(lastObs(pNew).replace(/^Observation: /, '')).fields.label, 'alpha');

  // 1. Typed fixture directly: Span computes max(xs) - min(xs) with NO JS handler source emitted
  const spanGraph = {op: 'sub', a: {op: 'max', of: {op: 'arg', index: 0}}, b: {op: 'min', of: {op: 'arg', index: 0}}};
  const sDef = step({action: 'nativeDefineType', name: 'Span', parent: 'Root.Bench', field: 'span', graph: spanGraph});
  assert.match(lastObs(sDef), /"nativeDefined":"Root\.Bench\.Span"/);

  // new parent.Span([9, 2, 14]) -> span = 12
  const sNew1 = step({action: 'new', type: 'Root.Bench.Span', id: 'span1', parentId: 'bench1', args: [[9, 2, 14]]});
  const s1Res = JSON.parse(lastObs(sNew1).replace(/^Observation: /, ''));
  assert.equal(s1Res.fields.span, 12);

  // Mnemonica parent chain preserved: Span -> Bench -> Root, Bench field 'alpha' visible on parent link
  const insp = step({action: 'inspect', id: 'span1'});
  const inspRes = JSON.parse(lastObs(insp).replace(/^Observation: /, ''));
  assert.equal(inspRes.chain[0].own.span, 12);
  assert.equal(inspRes.chain[1].own.label, 'alpha');
  assert.ok(inspRes.chain.length >= 3, 'prototype/memory chain has at least Span -> Bench -> Root');

  // 2. Reuse same Span type on fresh inputs without redefining
  const sNew2 = step({action: 'new', type: 'Root.Bench.Span', id: 'span2', parentId: 'bench1', args: [[4, 19, 7]]});
  assert.equal(JSON.parse(lastObs(sNew2).replace(/^Observation: /, '')).fields.span, 15);
  assert.equal(k185.handle({type: 'status'}).ok, true); // worker healthy

  // 3. Compose Span into another constructor BY REFERENCE (short name 'Span' resolved to Root.Bench.Span)
  const dSpanDef = step({
    action: 'nativeDefineType', name: 'DoubleSpan', field: 'doubleSpan',
    graph: {op: 'mul', a: {op: 'ref', type: 'Span', args: [{op: 'arg', index: 0}]}, b: {op: 'const', value: 2}}
  });
  assert.match(lastObs(dSpanDef), /"nativeDefined":"Root\.DoubleSpan"/);
  const dsNew = step({action: 'new', type: 'Root.DoubleSpan', id: 'ds1', parentId: 'root', args: [[9, 2, 14]]});
  assert.equal(JSON.parse(lastObs(dsNew).replace(/^Observation: /, '')).fields.doubleSpan, 24);

  // Multi-arg ref forwarding + arg index 1 + full path type + pick omitted (defaults to target field 'span')
  const shiftDef = step({
    action: 'nativeDefineType', name: 'ShiftedSpan',
    graph: {op: 'add', a: {op: 'ref', type: 'Root.Bench.Span', args: [{op: 'arg', index: 0}]}, b: {op: 'arg', index: 1}}
  });
  assert.match(lastObs(shiftDef), /"nativeDefined":"Root\.ShiftedSpan"/);
  const shNew = step({action: 'new', type: 'Root.ShiftedSpan', id: 'sh1', parentId: 'root', args: [[9, 2, 14], 5]});
  assert.equal(JSON.parse(lastObs(shNew).replace(/^Observation: /, '')).fields.shiftedSpan, 17);

  // 4. Cross-kind lineage: JS-source subtype defined UNDER native Span parent
  const jsChild = step({
    action: 'define', name: 'LabeledSpan', parent: 'Root.Bench.Span',
    handler: 'function(xs, tag){ return {tag: String(tag)}; }'
  });
  assert.match(lastObs(jsChild), /Root\.Bench\.Span\.LabeledSpan/);
  const lsNew = step({action: 'new', type: 'Root.Bench.Span.LabeledSpan', id: 'ls1', parentId: 'span1', args: [[100, 3, 40], 'wide']});
  const lsRes = JSON.parse(lastObs(lsNew).replace(/^Observation: /, ''));
  assert.equal(lsRes.fields.tag, 'wide');
  const lsInsp = JSON.parse(lastObs(step({action: 'inspect', id: 'ls1'})).replace(/^Observation: /, ''));
  assert.equal(lsInsp.chain[0].own.tag, 'wide');
  assert.equal(lsInsp.chain[1].own.span, 12); // inherits span computed by C++ on parent instance span1

  // 5. Graph validation & runtime input errors fail cleanly and type survives bad calls
  assert.match(lastObs(step({action: 'nativeDefineType', name: 'BadOpType', graph: {op: 'runJs'}})), /nativeDefineType failed/);
  assert.match(lastObs(step({action: 'nativeDefineType', name: 'BadRefType', graph: {op: 'ref', type: 'Nonexistent', args: []}})), /nativeDefineType failed/);
  assert.match(lastObs(step({action: 'nativeDefineType', name: 'Span', parent: 'Root.Bench', graph: spanGraph})), /Already defined/);

  const divDef = step({
    action: 'nativeDefineType', name: 'SafeRatio', field: 'ratio',
    graph: {op: 'div', a: {op: 'arg', index: 1}, b: {op: 'arg', index: 0}}
  });
  assert.match(lastObs(divDef), /"nativeDefined":"Root\.SafeRatio"/);
  assert.match(lastObs(step({action: 'new', type: 'Root.SafeRatio', id: 'badRatio', parentId: 'root', args: [0, 10]})), /Division by zero/);
  assert.match(lastObs(step({action: 'new', type: 'Root.Bench.Span', id: 'badArr', parentId: 'bench1', args: [[1, 'no']]})), /only numbers/);
  const spanStillOk = step({action: 'new', type: 'Root.Bench.Span', id: 'spanStillOk', parentId: 'bench1', args: [[10, 2, 3]]});
  assert.equal(JSON.parse(lastObs(spanStillOk).replace(/^Observation: /, '')).fields.span, 8);
  // Type NOT poisoned by prior failed constructions — fresh valid inputs succeed immediately
  const okRatio = step({action: 'new', type: 'Root.SafeRatio', id: 'okRatio', parentId: 'root', args: [4, 20]});
  assert.equal(JSON.parse(lastObs(okRatio).replace(/^Observation: /, '')).fields.ratio, 5);

  // 6. Persistence roundtrip: snapshot directState into a fresh worker init replays nativeGraphs + instances
  const snap = k185.handle({type: 'status'});
  assert.equal(snap.status.nativeGraphCount, 4); // Span, DoubleSpan, ShiftedSpan, SafeRatio
  const savedDirect = JSON.parse(JSON.stringify(snap.directState));
  assert.ok(Array.isArray(savedDirect.nativeGraphs) && savedDirect.nativeGraphs.length === 4);

  // True cold-start replay in a separate fresh node process (nativeGraphs restored before instances)
  const {execFileSync} = require('node:child_process');
  const out = execFileSync(process.execPath, ['-e', `
    const k = require('./k185');
    let raw = '';
    process.stdin.on('data', c => raw += c);
    process.stdin.on('end', () => {
      const ds = JSON.parse(raw);
      k.handle({type: 'init', memory: '', craftJournal: [], jsState: {fns: {}, types: [], instances: []}, directState: ds});
      k.handle({type: 'tick', chat: 'cold replay check'});
      function step(a){ return k.handle({type:'model_result', text: JSON.stringify(a)}).modelCall.messages.at(-1).content.replace(/^Observation: /,''); }
      const ds1 = JSON.parse(step({action:'inspect', id:'ds1'}));
      const sp1 = JSON.parse(step({action:'inspect', id:'span1'}));
      const fresh = JSON.parse(step({action:'new', type:'Root.Bench.Span', id:'freshCold', parentId:'bench1', args:[[1, 50, 9]]}));
      console.log(JSON.stringify({ds1: ds1.chain[0].own.doubleSpan, sp1: sp1.chain[0].own.span, fresh: fresh.fields.span}));
    });
  `], {cwd: __dirname, input: JSON.stringify(savedDirect), encoding: 'utf8'});
  assert.deepEqual(JSON.parse(out.trim()), {ds1: 24, sp1: 12, fresh: 49});
});
