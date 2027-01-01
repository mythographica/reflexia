'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {createCraftSpace} = require('./craft');

test('craft defines real Mnemonica constructors and instances from parent instances', () => {
  const c = createCraftSpace();
  assert.equal(c.handle({op: 'define', name: 'Tree', fields: {height: {$arg: 0}, name: {$arg: 1}}, meaning: 'a living tree'}).ok, true);
  const defOak = c.handle({op: 'define', name: 'Oak', parent: 'Root.Tree',
    fields: {rings: {$add: [{$self: 'height'}, 1]}, label: {$concat: [{$self: 'name'}, '!']}}});
  assert.equal(defOak.ok, true, JSON.stringify(defOak));

  const t1 = c.handle({op: 'new', type: 'Root.Tree', id: 't1', parentId: 'root', args: [7, 'birch']});
  assert.equal(t1.ok, true, JSON.stringify(t1));
  assert.deepEqual(t1.fields, {height: 7, name: 'birch'});

  const o1 = c.handle({op: 'new', type: 'Root.Tree.Oak', id: 'o1', parentId: 't1', args: [2]});
  assert.equal(o1.ok, true, JSON.stringify(o1));
  assert.deepEqual(o1.fields, {rings: 8, label: 'birch!'});

  const inspect = c.handle({op: 'inspect', id: 'o1'});
  assert.equal(inspect.ok, true);
  const names = inspect.chain.map(x => x.constructor);
  assert.ok(names.includes('Oak') && names.includes('Tree'), JSON.stringify(names));
  const treeNode = inspect.chain.find(x => x.constructor === 'Tree');
  assert.deepEqual(treeNode.own, {height: 7, name: 'birch'});

  // Parent instance unchanged: no rings own on parent
  const pt = c.handle({op: 'inspect', id: 't1'});
  assert.equal(pt.chain[0].constructor, 'Tree');
  assert.deepEqual(pt.chain[0].own, {height: 7, name: 'birch'});
});

test('validation and runtime failures never pollute or register failed instances', () => {
  const c = createCraftSpace();
  assert.equal(c.handle({op: 'define', name: 'Thing', fields: {x: {$arg: 0}}}).ok, true);
  assert.equal(c.handle({op: 'define', name: 'Bad1', fields: {'__proto__': {$lit: 1}}}).ok, false);
  assert.equal(c.handle({op: 'define', name: 'Bad2', fields: {constructor: {$lit: 1}}}).ok, false);
  assert.equal(c.handle({op: 'define', name: 'Bad3', fields: {then: {$lit: 1}}}).ok, false);
  assert.equal(c.handle({op: 'define', name: 'constructor', fields: {}}).ok, false);
  assert.equal(c.handle({op: 'define', name: 'Bad4', fields: {x: {$eval: 'process.exit()'}}}).ok, false);
  assert.equal(c.handle({op: 'define', name: 'Sub', parent: 'Root.Thing', fields: {y: {$div: [10, {$arg: 0}]}}}).ok, true);

  assert.equal(c.handle({op: 'new', type: 'Root.Thing.Sub', id: 'bad0', args: [0]}).ok, false);
  assert.equal(c.handle({op: 'new', type: 'Root.Thing', id: 'g1', args: [5], parentId: 'root'}).ok, true);
  assert.equal(c.handle({op: 'new', type: 'Root.Thing.Sub', id: 'divzero', parentId: 'g1', args: [0]}).ok, false);
  assert.equal(c.handle({op: 'inspect', id: 'divzero'}).ok, false);

  // wrong parentId type rejected ('root' is Root, not Root.Thing)
  assert.equal(c.handle({op: 'new', type: 'Root.Thing.Sub', id: 'wrongparent', parentId: 'root', args: [1]}).ok, false);
  assert.equal(c.handle({op: 'new', type: 'Root.Thing', id: 'g3', args: [() => 1], parentId: 'root'}).ok, false);
  // legacy direct construction of subtype without parentId is rejected
  assert.equal(c.handle({op: 'new', type: 'Root.Thing', id: 'noparent', args: [1]}).ok, false);
});

test('live routes evaluate against live instances and never shadow chat_3', () => {
  const c = createCraftSpace();
  assert.equal(c.handle({op: 'define', name: 'Inquiry', fields: {question: {$arg: 0}, turns: {$arg: 1}}}).ok, true);
  assert.equal(c.handle({op: 'new', type: 'Root.Inquiry', id: 'q1', parentId: 'root', args: ['First question?', 0]}).ok, true);
  assert.equal(c.handle({op: 'new', type: 'Root.Inquiry', id: 'q2', parentId: 'root', args: ['What should grow next?', 2]}).ok, true);

  assert.equal(c.handle({op: 'route', path: '/astra/wonder', id: 'q2', field: 'question'}).ok, true);
  assert.deepEqual(c.handleHttp('/astra/wonder'), {status: 200, body: {value: 'What should grow next?'}});
  assert.equal(c.handleHttp('/unknown').status, 404);
  assert.equal(c.handle({op: 'route', path: '/log', field: 'question'}).ok, false);
  assert.equal(c.handle({op: 'route', path: '/log/steal', field: 'question'}).ok, false);
  // re-route at runtime without restart to a different instance
  assert.equal(c.handle({op: 'route', path: '/astra/wonder', id: 'q1', field: 'turns'}).ok, true);
  assert.deepEqual(c.handleHttp('/astra/wonder'), {status: 200, body: {value: 0}});
  assert.equal(c.handle({op: 'unroute', path: '/astra/wonder'}).existed, true);
  assert.equal(c.handleHttp('/astra/wonder').status, 404);
});

test('$if lazy branching and variadic $concat work and fail closed cleanly', () => {
  const c = createCraftSpace();
  assert.equal(c.handle({op: 'define', name: 'Evidence2', parent: 'Root', meaning: 'conditional carry',
    fields: {matched: {$arg: 0}, distinct: {$arg: 1}, proved: {$mul: [{$self: 'matched'}, {$self: 'distinct'}]},
      carry: {$if: [{$self: 'proved'}, 'Yes. Preserve the witness.', {$arg: 2}]}}}).ok, true);
  // lazy branch check: else branch divides by arg0 (0 when arg2 unused), must NOT be evaluated when proved=1
  assert.equal(c.handle({op: 'define', name: 'Lazy', fields: {
    pick: {$if: [1, 'safe', {$div: [1, 0]}]}
  }}).ok, true);
  assert.equal(c.handle({op: 'new', type: 'Root.Lazy', id: 'l1', parentId: 'root', args: []}).ok, true);
  assert.deepEqual(c.handle({op: 'inspect', id: 'l1'}).chain[0].own, {pick: 'safe'});

  const bad1 = c.handle({op: 'new', type: 'Root.Evidence2', id: 'e1', parentId: 'root', args: [1, 0, 'not both']});
  assert.equal(bad1.ok, true);
  assert.equal(bad1.fields.carry, 'not both');
  assert.equal(bad1.fields.proved, 0);
  const good = c.handle({op: 'new', type: 'Root.Evidence2', id: 'e2', parentId: 'root', args: [1, 1, 'x']});
  assert.equal(good.fields.carry, 'Yes. Preserve the witness.');

  // variadic concat strings
  assert.equal(c.handle({op: 'route', path: '/v', id: 'e2',
    expr: {$concat: [{$self: 'carry'}, ' | ', {$self: 'proved'}, ' | ok']}}).ok, true);
  assert.deepEqual(c.handleHttp('/v'), {status: 200, body: {value: 'Yes. Preserve the witness. | 1 | ok'}});
  assert.equal(c.handle({op: 'route', path: '/badmix', id: 'e2',
    expr: {$concat: ['str', {$arr: [1]}]}}).ok, true); // AST shape valid; type mismatch caught at evaluation
  assert.equal(c.handleHttp('/badmix').status, 422);
});
