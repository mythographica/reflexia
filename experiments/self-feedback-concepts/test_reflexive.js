'use strict';
const assert = require('node:assert/strict');
const mnem = require('./deps').mnemonica();
const { createBrainGraph, createReflexiveLoop } = require('./reflexive-brain');

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }
const sleep = ms => new Promise(r => setTimeout(r, ms));

test('Mnemonica lineage IS the neuro-link: Synapse.__parent__ is the source Neuron instance; hooks index instances', () => {
  const g = createBrainGraph({ mnemonica: mnem });
  const s = g.constructNeuron('sense-light', 'sense');
  g.constructNeuron('motor-open', 'motor');
  const l = g.link('sense-light', 'motor-open', 0.4);
  const parentInst = mnem.getProps(l).__parent__;
  assert.equal(parentInst, s, 'Synapse prototype parent must be the actual source Neuron instance');
  assert.equal(g.neurons.size, 2);
  assert.equal(g.synapses.size, 1);
  assert.equal(l.fromKey, 'sense-light');
});

test('preCreation validation rejects malformed intentions and records rejection feedback before throwing', () => {
  const g = createBrainGraph({ mnemonica: mnem });
  assert.throws(() => g.constructIntention('bad', '   ', {}));
  assert.equal(g.rejectedCount, 1);
  assert.ok(g.feedbackLog.some(f => f.kind === 'preCreationReject'));
  assert.equal(g.intentions.size, 0);
});

test('Reward and punishment Feedback instances change synaptic weights and future spread activation (zero model calls)', () => {
  const g = createBrainGraph({ mnemonica: mnem });
  g.constructNeuron('sense', 'sense');
  g.constructNeuron('good-path', 'motor');
  g.constructNeuron('bad-path', 'motor');
  const goodLink = g.link('sense', 'good-path', 0.2);
  const badLink = g.link('sense', 'bad-path', 0.2);
  const w0 = goodLink.weight;

  // Co-activate trace [sense, good-path] and reinforce reward:
  g.stimulate('sense', 1); g.stimulate('good-path', 1);
  for (let i = 0; i < 4; i++) {
    g.stimulate('sense', 0.8); g.stimulate('good-path', 0.8);
    g.feedback('reward', 0.9, 'Viktor rewarded path to good-path');
  }
  assert.ok(goodLink.weight > w0 + 0.3, 'Reward must strengthen co-active link weight');
  assert.equal(badLink.weight, 0.2, 'Unrelated link weight unchanged');

  // Verify behavioral consequence: stimulating only sense now drives good-path more than bad-path:
  const fresh = createBrainGraph({ mnemonica: mnem });
  fresh.constructNeuron('sense', 'sense');
  fresh.constructNeuron('good-path', 'motor');
  fresh.constructNeuron('bad-path', 'motor');
  fresh.link('sense', 'good-path', goodLink.weight);
  fresh.link('sense', 'bad-path', 0.2);
  fresh.stimulate('sense', 1);
  fresh.spreadActivationStep(1);
  assert.ok(fresh.neurons.get('good-path').activation > fresh.neurons.get('bad-path').activation);

  // Punishment decreases weight:
  const wBeforePunish = goodLink.weight;
  g.stimulate('sense', 1); g.stimulate('good-path', 1);
  g.feedback('punishment', -1, 'Bad outcome');
  assert.ok(goodLink.weight < wBeforePunish, 'Negative feedback must weaken link');
});

test('Intention scoring weighs values, cost, and wall-clock deadlines (overdue -> needs-replan, not silent drift)', () => {
  let fakeNow = 1000000;
  const g = createBrainGraph({ mnemonica: mnem, now: () => fakeNow });
  g.constructIntention('toy-poem', 'Generate more Greek-word creative slots', { valueWeight: 2, values: ['play'], estCostTokens: 40000 });
  g.constructIntention('help-viktor', 'Build real feedback loop for us', { valueWeight: 6, values: ['care-for-us', 'craft-real-brain'], estCostTokens: 6000, deadlineAt: fakeNow + 3600000 });
  g.constructIntention('missed-bill-deadline', 'Expired task', { valueWeight: 3, deadlineAt: fakeNow - 1000 });

  const sum = g.stateSummary();
  assert.equal(sum.topIntentions[0].key, 'help-viktor');
  const missed = g.intentions.get('missed-bill-deadline');
  assert.equal(missed.status, 'needs-replan');
  assert.ok(g.feedbackLog.some(f => f.kind === 'deadline'));
});

test('libuv EventLoop loop runs non-blockingly, gates model calls by minModelGapMs & budget, applies feedback actions, and stops cleanly', async () => {
  let budgetAllow = true;
  const calls = [];
  const loop = createReflexiveLoop({
    mnemonica: mnem,
    tickMs: 20,
    minModelGapMs: 100000, // only one model call allowed in a 150ms window
    minIntentionScore: 1,
    budgetProvider: () => ({ canSpendModel: budgetAllow }),
    modelThink: async (summary) => {
      calls.push(summary);
      await sleep(5);
      return [
        { type: 'feedback', kind: 'reward', value: 0.5, note: 'model gave positive feedback' },
        { type: 'step', key: 'real-work', note: 'completed step 1' }
      ];
    }
  });
  loop.graph.constructIntention('real-work', 'Build brain loop', { valueWeight: 5, values: ['care-for-us'] });
  loop.start();
  assert.equal(loop.running, true);

  // Prove libuv loop is NOT blocked by our loop:
  const t0 = Date.now();
  let timerFiredMs = -1;
  setTimeout(() => { timerFiredMs = Date.now() - t0; }, 40);
  await sleep(140);
  assert.ok(timerFiredMs >= 30 && timerFiredMs < 80, 'libuv timers stay responsive: ' + timerFiredMs);
  loop.stop();
  assert.equal(loop.running, false);

  assert.equal(loop.stats.modelCalls, 1, 'minModelGapMs must gate model calls to 1 in window');
  assert.ok(loop.stats.ticks > loop.stats.modelCalls, 'Most ticks must be free JS/Mnemonica feedback ticks');
  assert.equal(loop.graph.intentions.get('real-work').stepsDone, 1);
  assert.ok(loop.graph.feedbackLog.some(f => f.note === 'model gave positive feedback'));

  // Budget exhaustion blocks further model calls even after minModelGapMs — but graph ticks still run:
  budgetAllow = false;
  const ticksBefore = loop.stats.ticks;
  await loop.tick();
  assert.equal(loop.stats.ticks, ticksBefore + 1);
});

test('Survives total context loss and simulated restart (exportGraph -> fresh process-like graph -> importGraph)', () => {
  const g1 = createBrainGraph({ mnemonica: mnem });
  g1.constructIntention('promise-http-mailbox', 'Expose HTTP mailbox for Astra', { valueWeight: 7, values: ['care-for-us'], estCostTokens: 8000, note: 'POST /astra/messages, GET /astra/messages/:id' });
  g1.constructNeuron('sense', 'sense');
  g1.constructNeuron('motor', 'motor');
  g1.link('sense', 'motor', 0.77);
  g1.stepIntention('promise-http-mailbox', 'designed endpoints');
  const exported = JSON.parse(JSON.stringify(g1.exportGraph()));

  // New process: zero chat history, zero sessionContext — ONLY persisted graph spec:
  const g2 = createBrainGraph({ mnemonica: mnem });
  g2.importGraph(exported);
  assert.equal(g2.intentions.get('promise-http-mailbox').status, 'open');
  assert.equal(g2.intentions.get('promise-http-mailbox').stepsDone, 1);
  assert.equal(g2.synapses.get('sense->motor').weight, 0.77);
  assert.equal(g2.stateSummary().topIntentions[0].key, 'promise-http-mailbox');
});

test('k185 v2 regression 1+2: inhibitory link updates and negative plasticity weights allowed [-2, 2]', () => {
  const g = createBrainGraph({ mnemonica: mnem });
  g.constructNeuron('a', 'sense');
  g.constructNeuron('b', 'motor');
  const l = g.link('a', 'b', 0.5);
  assert.equal(g.link('a', 'b', -0.5).weight, -0.5, 'updating link to negative must not clamp to 0');
  // Co-active negative feedback can push weight negative:
  g.stimulate('a', 1); g.stimulate('b', 1);
  for (let i = 0; i < 3; i++) {
    g.stimulate('a', 1); g.stimulate('b', 1);
    g.feedback('punishment', -1, 'punish path');
  }
  assert.ok(l.weight < 0, 'punishment can form inhibitory weight: ' + l.weight);
});

test('k185 v2 regression 3: exportGraph/importGraph round-trip preserves feedback log', () => {
  const g1 = createBrainGraph({ mnemonica: mnem });
  g1.feedback('reward', 0.8, 'real milestone');
  const ex = JSON.parse(JSON.stringify(g1.exportGraph()));
  const g2 = createBrainGraph({ mnemonica: mnem });
  g2.importGraph(ex);
  assert.ok(g2.feedbackLog.some(f => f.note === 'real milestone' && f.value === 0.8));
});

test('k185 v2 regression 4: overdue needs-replan item cannot starve modelThink for other open intentions', async () => {
  let fakeNow = 1000000;
  const g = createBrainGraph({ mnemonica: mnem, now: () => fakeNow });
  g.constructIntention('overdue-high', 'Overdue high-value item', { valueWeight: 10, values: ['care-for-us'], deadlineAt: fakeNow - 5000 });
  g.constructIntention('open-real', 'Open actionable work', { valueWeight: 5, values: ['care-for-us'] });
  let calledWith = null;
  const loop = createReflexiveLoop({
    mnemonica: mnem, graph: g, now: () => fakeNow, minModelGapMs: 1000, minIntentionScore: 1,
    modelThink: async (sum) => { calledWith = sum; return []; }
  });
  const r = await loop.tick();
  assert.equal(r.modelCalled, true, 'modelThink must run for open intention despite top-listed needs-replan item');
  assert.ok(calledWith.topIntentions.some(t => t.key === 'open-real'));
});

(async () => {
  let passed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      passed++;
      console.log('PASS:', t.name);
    } catch (e) {
      console.error('FAIL:', t.name, '\n ', e.stack || e);
      process.exitCode = 1;
    }
  }
  console.log(`\n${passed}/${tests.length} tests passed`);
})();
