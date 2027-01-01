'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {createCraftSpace} = require('./craft');
const sleep = ms => new Promise(r => setTimeout(r, ms));

test('defer is one-shot, serialized, resolves live type & parent at fire time', async () => {
  // Simulated serialized queue like room.js serial(): jobs run strictly one after another.
  let tail = Promise.resolve();
  const serial = fn => { const job = tail.then(fn); tail = job.catch(() => {}); return job; };
  const c = createCraftSpace({enqueue: serial});

  assert.equal(c.handle({op: 'define', name: 'Parent', fields: {v: {$arg: 0}}}).ok, true);
  assert.equal(c.handle({op: 'new', type: 'Root.Parent', id: 'p1', parentId: 'root', args: [10]}).ok, true);

  // Schedule child type BEFORE defining it and BEFORE a sibling type exists — type resolved at fire time.
  const d = c.handle({op: 'defer', id: 'timer1', afterMs: 80, type: 'Root.Parent.Child', parentId: 'p1', childId: 'c1', args: [5]});
  assert.equal(d.ok, true, JSON.stringify(d));

  // Define the subtype AFTER defer was scheduled.
  assert.equal(c.handle({op: 'define', name: 'Child', parent: 'Root.Parent', fields: {x: {$arg: 0}, sum: {$add: [{$self: 'v'}, {$arg: 0}]}}}).ok, true);

  // Occupy the serial queue with a slow task and verify timer waits behind it (no interleave).
  const order = [];
  const slow = serial(() => new Promise(resolve => setTimeout(() => { order.push('slow-finished'); resolve(); }, 150)));
  const timerRecord = await sleep(120).then(() => c.handle({op: 'timers'}).timers.find(t => t.id === 'timer1'));
  // At 120ms (past afterMs 80 but slow task ends at ~150ms): timer must still not have run before slow-finished.
  assert.equal(timerRecord.status, 'scheduled', 'timer must still be scheduled behind slow serial task: ' + JSON.stringify(timerRecord));
  await slow;
  await sleep(80);
  assert.ok(order.includes('slow-finished'));

  const after = c.handle({op: 'timers'}).timers.find(t => t.id === 'timer1');
  assert.equal(after.status, 'done', JSON.stringify(after));
  assert.equal(after.result.ok, true);
  assert.equal(after.result.fields.sum, 15); // v=10 from parent p1 + arg 5
  const countOnce = c.handle({op: 'lineage'}).instanceCount;

  // One-shot: never creates a second instance and childId cannot be reused.
  await sleep(200);
  assert.equal(c.handle({op: 'lineage'}).instanceCount, countOnce);
  assert.equal(c.handle({op: 'new', type: 'Root.Parent.Child', id: 'c1', parentId: 'p1', args: [1]}).ok, false);
});

test('cancel, validation bounds and error outcomes work cleanly without side effects', async () => {
  const c = createCraftSpace();
  assert.equal(c.handle({op: 'defer', id: 'badMs', afterMs: 10, type: 'Root'}).ok, false);
  assert.equal(c.handle({op: 'defer', id: 'badMs2', afterMs: 999999, type: 'Root'}).ok, false);
  assert.equal(c.handle({op: 'defer', id: 'noParent', afterMs: 100, type: 'Root.X'}).ok, false);

  assert.equal(c.handle({op: 'defer', id: 'tc', afterMs: 60, type: 'Root'}).ok, true);
  assert.equal(c.handle({op: 'cancel', id: 'tc'}).cancelled, true);
  await sleep(150);
  const tc = c.handle({op: 'timers'}).timers.find(t => t.id === 'tc');
  assert.equal(tc.status, 'cancelled');
  assert.equal(c.handle({op: 'lineage'}).instanceCount, 1); // only root

  // Fails cleanly at fire time if parentId does not exist -> status error, no instance registered.
  assert.equal(c.handle({op: 'defer', id: 'tmiss', afterMs: 60, type: 'Root.LateType', parentId: 'missing', childId: 'cmiss', args: []}).ok, true);
  await sleep(200);
  const tmiss = c.handle({op: 'timers'}).timers.find(t => t.id === 'tmiss');
  assert.equal(tmiss.status, 'error');
  assert.equal(c.handle({op: 'inspect', id: 'cmiss'}).ok, false);
});
