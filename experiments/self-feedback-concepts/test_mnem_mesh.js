'use strict';
const assert = require('node:assert/strict');
const mnem = require('./deps').mnemonica();
const { createThinkingPool, createMeshSpace, createValueProducer } = require('./mnem-mesh');
const { MindNode, ReplicatedField } = require('./distributed-mind/mind-cluster');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

test('ThinkingPool serves reasoning by capability with INDEPENDENT per-model concurrency limits (cloud parallel, laptop serial)', async () => {
  const pool = createThinkingPool();
  pool.registerThinker('moonshot-cloud', {
    capabilities: ['deep-reasoning'], concurrency: 4, costPerCall: 10, strength: 9,
    think: async (p) => { await sleep(30); return 'cloud:' + p; }
  });
  pool.registerThinker('laptop-qwen', {
    capabilities: ['local-context'], concurrency: 1, costPerCall: 0, strength: 3,
    think: async (p) => { await sleep(20); return 'local:' + p; }
  });
  pool.registerThinker('jev-reflex', {
    kind: 'system-one', capabilities: ['fast-reflex'], concurrency: 8, costPerCall: 0.01, strength: 4,
    think: async (p) => ({ text: 'yes-reflex', usage: { total_tokens: 40 } })
  });

  // 3 deep-reasoning neurons in parallel -> all 3 on cloud concurrently:
  const rCloud = await Promise.all([1, 2, 3].map(i => pool.think('q' + i, { needs: ['deep-reasoning'] })));
  assert.ok(rCloud.every(r => r.thinkerName === 'moonshot-cloud'));

  // 3 local-context calls -> laptop concurrency 1 forces maxActiveSeen == 1:
  await Promise.all([1, 2, 3].map(i => pool.think('ctx' + i, { needs: ['local-context'] })));
  assert.equal(pool.thinkers.get('laptop-qwen').queue.maxActiveSeen, 1, 'Laptop thinker serialized at concurrency 1');
  assert.equal(pool.thinkers.get('moonshot-cloud').queue.maxActiveSeen, 3, 'Cloud thinker ran 3 parallel calls');

  const rReflex = await pool.think('should I act?', { needs: ['fast-reflex'] });
  assert.equal(rReflex.thinkerName, 'jev-reflex');
  assert.equal(rReflex.tokensReported, 40);
  const s = pool.summary();
  assert.equal(s['moonshot-cloud'].calls, 3);
  assert.equal(s['laptop-qwen'].calls, 3);
});

test('Mesh ThinkingNeuron uses pool via needs routing, walkChain via utils.parent works even with strictChain:true, postCreation mirrors to shared field', async () => {
  const pool = createThinkingPool();
  pool.registerThinker('local-tool-thinker', {
    capabilities: ['laptop-local-context'], concurrency: 1,
    think: async (prompt) => 'LOCAL_ANSWER [' + prompt.replace(/\s+/g, ' ').slice(0, 90) + ']'
  });
  const space = createMeshSpace({ mnemonica: mnem, pool, strictChain: true }); // strictChain TRUE on purpose

  const pNode = new MindNode({ nodeId: 'p', role: 'primary', priority: 10 });
  pNode.attachTransport({ onMessage() {}, send() {} });
  const mf = new ReplicatedField('empty', { key: 'meshOut' });
  pNode.attachDocument({ meshOut: mf });

  const root = await space.thinkNeuron('root context', { needs: ['laptop-local-context'], id: 'rootN' });
  assert.equal(root.thinkerUsed, 'local-tool-thinker');

  // Depth-1 child via strictChain true; walkChain via utils.parent must still see parent prompt:
  const child = await root.SubNeuron('child detail', { needs: ['laptop-local-context'], includeChain: true, id: 'childN' });
  assert.equal(mnem.utils.parent(child), root, 'utils.parent returns parent neuron instance');
  assert.equal(child.walkChain().length, 1);
  assert.equal(child.walkChain()[0].prompt, 'root context');
  assert.ok(child.result.length > 0);

  const mirrored = await space.thinkNeuron('publish me', { needs: ['laptop-local-context'], mirrorField: mf, targets: [root] });
  assert.equal(root.inbox.some(m => m.text === mirrored.result), true, 'postCreation delivered into parent root inbox');
  for (let i = 0; i < 50 && mf._value !== mirrored.result; i++) await sleep(5);
  assert.equal(await mf.getValue(), mirrored.result, 'postCreation mirrored neuron result into ReplicatedField');
});

test('ValueProducer measures values to bring product: Goal ledger updated by postCreation, stops early on target value, lineage via utils.parent', async () => {
  const producer = createValueProducer({ mnemonica: mnem });
  const drafts = ['draft v0', 'draft v0 v1', 'draft v0 v1 v2', 'draft v0 v1 v2 v3', 'draft v0 v1 v2 v3 v4'];
  let calls = 0;
  const { goal, summary } = await producer.produceGoal({
    key: 'build-artifact', title: 'Produce artifact containing required components v0..v3',
    criteria: ['contains v0', 'contains v1', 'contains v2', 'contains v3'], targetValue: 0.8, maxIterations: 5
  }, {
    proposeFn: async ({ iteration, lastEvidence }) => {
      calls++;
      // Verify loop feeds measured feedback from previous attempt into next proposal:
      if (iteration > 1) assert.ok(lastEvidence && typeof lastEvidence.valueScore === 'number');
      return { text: drafts[Math.min(iteration - 1, drafts.length - 1)], thinkerUsed: 'mock-draft' };
    },
    measureFn: async (text) => {
      // Real objective measurement (test pass ratio out of 4 components):
      const required = ['v0', 'v1', 'v2', 'v3'];
      const passed = required.filter(c => text.includes(c)).length;
      return { valueScore: passed / required.length, evidence: { valueScore: passed / required.length, passed, total: 4 } };
    }
  });

  assert.equal(summary.achieved, true);
  assert.equal(summary.stoppedReason, 'target-value-reached');
  assert.equal(summary.attempts, 4, 'Stopped at 4 attempts once target 0.8 reached — did NOT run all 5 maxIterations');
  assert.equal(calls, 4);
  assert.equal(goal.status, 'achieved');
  assert.ok(Math.abs(goal.bestValue - 1) < 1e-9, 'Best measured value recorded: ' + goal.bestValue);
  assert.equal(goal.valueHistory.length, 4, 'postCreation hook appended every attempt to Goal valueHistory');
  assert.ok(goal.valueHistory[2].delta > 0, 'Value delta between attempts measured');
});

test('ValueProducer stops on value plateau instead of wasting compute, and feeds measured valueDelta into brain graph Feedback', async () => {
  const feedbackCalls = [];
  const spyGraph = { feedback(kind, value, note) { feedbackCalls.push({ kind, value, note }); } };
  const producer = createValueProducer({ mnemonica: mnem, brainGraph: spyGraph });

  let proposals = 0;
  const { goal, summary } = await producer.produceGoal({
    key: 'unreachable', title: 'Unreachable target', targetValue: 0.9, maxIterations: 10, stallLimit: 2
  }, {
    proposeFn: async () => { proposals++; return 'same flat candidate'; },
    measureFn: async () => ({ valueScore: 0.2, evidence: { passed: 1, total: 5 } })
  });

  assert.equal(proposals, 3, 'Plateau detected after 2 stalled iterations past baseline (3 attempts total), NOT 10');
  assert.equal(goal.attemptsDone, 3);
  assert.equal(summary.stoppedReason, 'value-plateau');
  assert.equal(goal.status, 'stopped');
  assert.equal(feedbackCalls.length, 3, 'Every measured attempt fed valueDelta Feedback to brain graph');
  assert.ok(feedbackCalls[0].value > 0 || feedbackCalls[0].value === -0.3); // baseline recorded
});

test('Product instances are real Mnemonica instances chained to their Goal via utils.parent', async () => {
  const producer = createValueProducer({ mnemonica: mnem });
  const { goal } = await producer.produceGoal({
    key: 'lineage-check', title: 'Check product lineage', targetValue: 1.0, maxIterations: 1
  }, {
    proposeFn: async () => 'x',
    measureFn: async () => ({ valueScore: 1.0, evidence: { ok: true } })
  });
  // Product defined on Goal constructor; construct one directly from goal instance:
  const extraProd = new goal.Product(99, 'manual product', 0.5, { note: 'test' }, 1, 'manual');
  assert.equal(mnem.utils.parent(extraProd), goal, 'Product.__parent__ is its Goal instance');
  assert.equal(extraProd.attempt, 99);
  // Goal ledger updated for manual product too via postCreation:
  assert.equal(goal.attemptsDone, 2);
});

test('Default proposeFn (zero custom glue) routes through ThinkingPool needs and produces via pool thinker', async () => {
  const pool = createThinkingPool();
  pool.registerThinker('pool-drafter', {
    capabilities: ['drafting'], concurrency: 2,
    think: async (prompt) => prompt.includes('Best candidate so far') ? 'final product V2' : 'final product V2'
  });
  const producer = createValueProducer({ mnemonica: mnem, pool });
  const { summary } = await producer.produceGoal({
    key: 'default-path', title: 'Use default proposer', needs: ['drafting'], targetValue: 0.5, maxIterations: 3
  }, {
    measureFn: async (text) => ({ valueScore: text === 'final product V2' ? 1 : 0.2, evidence: { exactMatch: text === 'final product V2' } })
  });
  assert.equal(summary.achieved, true);
  assert.equal(summary.attempts, 1);
  assert.equal(summary.bestText, 'final product V2');
});

(async () => {
  let passed = 0, failed = 0;
  for (const t of tests) {
    try { await t.fn(); passed++; console.log('PASS:', t.name); }
    catch (e) { failed++; console.error('FAIL:', t.name, '\n ', e.stack || e); }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
