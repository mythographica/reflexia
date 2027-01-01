'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {createBootstrap} = require('./bootstrap');

const FACTORY_DIR = path.join(__dirname, 'factories');

test('Bootstrap constructs named child via await new this[name] and child defines successor', async () => {
  const b = createBootstrap({factoryDir: FACTORY_DIR});
  const r = await b.handle({op: 'bootstrap', factory: 'exampleTwoGen', name: 'FirstGen', id: 'c1', args: [{value: 5}]});
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.id, 'c1');
  assert.equal(r.fields.value, 5);
  assert.equal(r.fields.generation, 1);
  assert.equal(r.nextId, 'c1Next');
  assert.equal(r.nextFields.generation, 2);
  assert.equal(r.nextFields.parentValue, 5);
  assert.equal(r.nextFields.value, 105);
  assert.equal(r.fields.summary, 'gen1 value 5 -> gen2 value 105');

  // Chain has child and Bootstrap ancestors
  const names = r.chain.map(x => x.constructor);
  assert.equal(names[0], 'FirstGen');
  assert.ok(names.includes('Bootstrap'), JSON.stringify(names));

  // Child's successor also inspectable as registered instance with its own prototype chain
  const ins2 = await b.handle({op: 'bootstrapInspect', id: 'c1Next'});
  assert.equal(ins2.ok, true);
  assert.equal(ins2.chain[0].own.value, 105);

  // Reuse the same named type with fresh args and fresh instance id
  const r2 = await b.handle({op: 'bootstrap', factory: 'exampleTwoGen', name: 'FirstGen', id: 'c2', args: [{value: 20}]});
  assert.equal(r2.ok, true, JSON.stringify(r2));
  assert.equal(r2.fields.value, 20);
  assert.equal(r2.nextFields.value, 120);
});

test('parentId continuation and strict local factory allowlist', async () => {
  const b = createBootstrap({factoryDir: FACTORY_DIR});
  await b.handle({op: 'bootstrap', factory: 'exampleTwoGen', name: 'RootChild', id: 'g1', args: [{value: 3}]});
  // Continue from an already-constructed child by parentId with a new local factory
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-'));
  fs.writeFileSync(path.join(tmpDir, 'third.js'),
    'module.exports = async function(d){ this.label = (d && d.label) || "g3"; this.fromGen2 = this.value; return this; };\n');
  const b2 = createBootstrap({factoryDir: tmpDir});
  // Recreate root instance in b2? Use own firstGen from tmpDir factory to test parentId cleanly:
  fs.writeFileSync(path.join(tmpDir, 'base.js'),
    'module.exports = async function(d){ this.v = d && d.v || 7; return this; };\n');
  const r1 = await b2.handle({op: 'bootstrap', factory: 'base', name: 'Base', id: 'p', args: [{v: 11}]});
  assert.equal(r1.ok, true);
  const r2 = await b2.handle({op: 'bootstrap', parentId: 'p', factory: 'third', name: 'Third', id: 'ch', args: [{label: 'hello'}]});
  assert.equal(r2.ok, true, JSON.stringify(r2));
  assert.equal(r2.fields.label, 'hello');
  assert.equal(r2.chain.find(x => x.constructor === 'Base').own.v, 11);

  // Invalid factory names / missing files / bad module export rejected cleanly
  assert.equal((await b.handle({op: 'bootstrap', factory: '../evil', name: 'Evil', id: 'evil1', args: [{}]})).ok, false);
  assert.equal((await b.handle({op: 'bootstrap', factory: 'nonexistent', name: 'Nope', id: 'no1', args: [{}]})).ok, false);
  assert.equal((await b.handle({op: 'bootstrap', factory: 'exampleTwoGen', name: 'OtherName', id: 'x', args: 'not array'})).ok, false);
  // Failed bootstrap did NOT register its id
  assert.equal((await b.handle({op: 'bootstrapInspect', id: 'evil1'})).ok, false);
  // bootstrapList lists local factories only
  const list = await b.handle({op: 'bootstrapList'});
  assert.ok(list.factories.includes('exampleTwoGen'));
});
