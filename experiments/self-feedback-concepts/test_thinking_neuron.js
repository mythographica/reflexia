'use strict';
const assert = require('node:assert/strict');
const mnem = require('./deps').mnemonica();
const { createThinkingNeuronSpace } = require('./thinking-neuron');
const { MindNode, ReplicatedField } = require('./distributed-mind/mind-cluster');

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(pred, timeoutMs = 2000) {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > timeoutMs) throw new Error('waitFor timeout');
    await sleep(5);
  }
}

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

test('Async Mnemonica neuron: modelThink called with prompt, preCreation AOP injects env/neighbor context, postCreation fires AFTER result resolves and delivers to others', async () => {
  const calls = [];
  let postResultAtEnd = null;
  const space = createThinkingNeuronSpace({
    mnemonica: mnem,
    modelThink: async (promptText) => {
      calls.push(promptText);
      await sleep(25);
      return { text: 'ANSWER_TO:' + promptText.split('\n')[0] };
    },
    environmentFacets: [() => '[env clock: laptop time known]'],
    neighborFacets: [(opts) => opts.neighborHint ? '[neighbor state] ' + opts.neighborHint : null]
  });

  space.subscribe((result) => { postResultAtEnd = result; });

  const p = new space.RootNeuron('What is feedback?', { neighborHint: 'synapse-weights-ok' });
  assert.equal(postResultAtEnd, null, 'Before model resolves postCreation must NOT have delivered result');
  const n = await p;

  assert.equal(n.status, 'done');
  assert.equal(n.result, 'ANSWER_TO:What is feedback?');
  assert.equal(postResultAtEnd, n.result, 'postCreation delivered finished result to subscriber');
  assert.equal(postResultAtEnd !== null && n.durationMs >= 20, true, 'durationMs measured real time');
  assert.equal(calls.length, 1);
  assert.ok(calls[0].includes('What is feedback?'));
  assert.ok(calls[0].includes('[env clock: laptop time known]'), 'preCreation environment facet injected');
  assert.ok(calls[0].includes('[neighbor state] synapse-weights-ok'), 'preCreation neighbor facade facet injected');
});

test('Chain walking + chain combine via preCreation AOP: child prompt receives parent result; grandchild walkChain sees lineage chain', async () => {
  const seenPrompts = [];
  const space = createThinkingNeuronSpace({
    mnemonica: mnem,
    modelThink: async (promptText) => {
      seenPrompts.push(promptText);
      return 'R:' + promptText.split('\n')[0].slice(0, 20);
    }
  });

  const parent = await space.thinkRoot('parent idea', {});
  assert.ok(parent.walkChain().length === 0, 'Root neuron has no ThinkingNeuron ancestors');

  const child = await parent.SubNeuron('child question');
  assert.equal(child.status, 'done');
  assert.equal(mnem.getProps(child).__parent__, parent, 'Mnemonica prototype parent IS the parent neuron instance');
  assert.ok(seenPrompts[1].includes('R:parent idea'), 'Child model call received parent result via preCreation chain walk');
  const cChain = child.walkChain();
  assert.equal(cChain.length, 1);
  assert.equal(cChain[0].prompt, 'parent idea');

  const grand = await child.SubNeuron('grandchild synthesis');
  const gChain = grand.walkChain();
  assert.equal(gChain.length, 2, 'Grandchild walks 2 ancestor neurons via __parent__ chain');
  assert.equal(gChain[0].prompt, 'parent idea');
  assert.equal(gChain[1].prompt, 'child question');
});

test('Directed parallel swarm (spawnParallel) runs sub-neurons concurrently and converges via dependsOn into combining neuron', async () => {
  let active = 0;
  let maxActive = 0;
  const space = createThinkingNeuronSpace({
    mnemonica: mnem,
    concurrency: 8,
    modelThink: async (promptText) => {
      active++;
      if (active > maxActive) maxActive = active;
      await sleep(40);
      active--;
      return 'sub-solution(' + promptText + ')';
    }
  });

  const orchestrator = await space.thinkRoot('root problem', {});
  maxActive = 0; // measure after root done

  const t0 = Date.now();
  const branches = await space.spawnParallel(orchestrator, ['branch A', 'branch B', 'branch C']);
  const branchMs = Date.now() - t0;
  assert.equal(branches.length, 3);
  assert.ok(maxActive >= 2, 'Branches ran in parallel (maxActive=' + maxActive + ')');
  assert.ok(branchMs < 100, 'Parallel branches finished in ~one delay window rather than 3x sequential: ' + branchMs + 'ms');

  // Converging neuron awaits dependsOn results and combines them:
  const converged = await space.thinkRoot('combine branch solutions', {
    dependsOn: [Promise.resolve(branches[0]), Promise.resolve(branches[1]), Promise.resolve(branches[2])]
  });
  assert.equal(converged.dependenciesCount, 3);
  assert.ok(converged.result.includes('branch A') && converged.result.includes('branch B') && converged.result.includes('branch C'));
});

test('Priority scheduler with concurrency=1 orders queued model calls by priority (urgent telepathy 0 > normal 1 > background 2)', async () => {
  const startOrder = [];
  const space = createThinkingNeuronSpace({
    mnemonica: mnem,
    concurrency: 1,
    modelThink: async (promptText) => {
      const tag = promptText.split(' ')[0];
      startOrder.push(tag);
      await sleep(30);
      return tag;
    }
  });

  // Start first background job and let it enter modelThink (active=1):
  const bg1 = space.thinkRoot('bg1 start', { priority: 2 });
  await sleep(10); // bg1 now inside modelThink sleeping; slot busy

  const bg2 = space.thinkRoot('bg2 later', { priority: 2 });
  const normal = space.thinkRoot('normal mid', { priority: 1 });
  const urgent = space.thinkRoot('urgent telepathy', { priority: 0 });

  await Promise.all([bg1, bg2, normal, urgent]);
  assert.deepEqual(startOrder, ['bg1', 'urgent', 'normal', 'bg2'], 'Priority lanes served highest priority first among queued jobs');
});

test('postCreation delivers results into other neurons inboxes AND publishes into ReplicatedField of distributed mind', async () => {
  const primary = new MindNode({ nodeId: 'p', role: 'primary', priority: 10 });
  primary.attachTransport({ onMessage() {}, send() {} });
  const sharedField = new ReplicatedField('none-yet', { key: 'latestThought' });
  primary.attachDocument({ latestThought: sharedField });

  const space = createThinkingNeuronSpace({
    mnemonica: mnem,
    modelThink: async (promptText) => 'thought(' + promptText.split('\n')[0] + ')'
  });

  const receiver = await space.thinkRoot('receiver baseline', {});
  assert.equal(receiver.inbox.length, 0);

  const sender = await space.thinkRoot('insight to share', { targets: [receiver], mirrorField: sharedField });
  assert.equal(sender.result, 'thought(insight to share)');
  assert.equal(receiver.inbox.length, 1, 'postCreation delivered result directly into receiver neuron inbox');
  assert.equal(receiver.inbox[0].text, sender.result);

  await waitFor(() => sharedField._value === sender.result, 2000);
  assert.equal(await sharedField.getValue(), sender.result, 'Shared ReplicatedField now holds neuron result for distributed peers');
});

test('AOP preCreation budget gate refuses overspending synchronously BEFORE modelThink is ever called', () => {
  let modelCalls = 0;
  const space = createThinkingNeuronSpace({
    mnemonica: mnem,
    budgetGate: (prompt, opts) => !opts.overBudget,
    modelThink: async () => { modelCalls++; return 'should not happen'; }
  });

  assert.throws(() => { new space.RootNeuron('expensive dream', { overBudget: true }); }, /Budget gate refused ThinkingNeuron/);
  assert.equal(modelCalls, 0, 'Model never called when preCreation AOP budget facet rejects');
});

test('Model failure inside async constructor surfaces cleanly and creationError hook records negative feedback event', async () => {
  const errorsSeen = [];
  const space = createThinkingNeuronSpace({
    mnemonica: mnem,
    blockErrors: true,
    modelThink: async () => { throw new Error('model endpoint offline'); }
  });
  space.col.registerHook('creationError', (opts) => {
    const inst = opts.inheritedInstance || {};
    errorsSeen.push(String(inst.errorText || inst.message || 'err'));
  });

  await assert.rejects(() => space.thinkRoot('will fail', {}));
  assert.ok(errorsSeen.length >= 1, 'creationError hook fired with error details: ' + JSON.stringify(errorsSeen));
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
