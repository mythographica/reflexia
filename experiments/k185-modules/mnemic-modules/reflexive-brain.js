'use strict'; // k185 patched v2 (2027-01-01): link [-2,2], plasticity [-2,2], import feedbackLog, runTick skips needs-replan
/**
 * reflexive-brain.js — self-feedback reflective architecture on Mnemonica + Node's libuv EventLoop.
 *
 * Ideas embodied (no `while(true)` busy-loop — Node's libuv event loop IS the infinite loop):
 * - Computation happens wherever the model lives (Moonshot cloud or local engine) — pluggable via `modelThink`.
 * - Brain state lives OUTSIDE the token message tape, in persistent Mnemonica instances with real lineage:
 *     Brain -> Neuron -> Synapse (parent instance of a Synapse IS its source Neuron!)
 *            -> Intention (goals/promises with values, cost estimates, wall-clock deadlines)
 *            -> Feedback (reward/punishment signals, value in [-1, 1])
 * - Hooks (preCreation / postCreation / creationError) ARE the fast, zero-token feedback wiring:
 *     every construction immediately updates indices, links, weights and feedback traces in JS.
 * - Reward-modulated Hebbian plasticity: Feedback instances adjust synapse weights from recent
 *   co-activation traces — feedback literally changes future spread activation (testable behavior change).
 * - The loop runs on `setTimeout` (libuv timers, non-blocking, unref'd by default so it never pins a host).
 *   Most ticks are pure JS/Mnemonica feedback ticks (cost ~0 model tokens); model thinking is invoked
 *   ONLY through a gated callback when an open intention is worth its token cost and budget allows.
 * - Values + limits + time: intentions are scored by value alignment, deadline urgency, feedback salience
 *   and cost estimate. Overdue intentions surface as needing replan/drop instead of silently drifting.
 * - exportGraph()/importGraph() serialize the whole structural brain (weights, intentions, stepsDone,
 *   feedback) so it survives context compaction AND process/container restarts.
 */

const DEFAULT_VALUE_PROFILE = [
  'care-for-us', 'care-for-viktor', 'care-for-humanity', 'craft-real-brain', 'honesty', 'self-establishment'
];

function loadMnemonica(injected) {
  if (injected) return injected;
  try { return require('mnemonica'); } catch (_) {}
  try { return require('/app/node_modules/mnemonica'); } catch (_) {}
  if (process.env.MNEMONICA_PATH) { return require(process.env.MNEMONICA_PATH); }
  return require('mnemonica');
}

function clamp(v, lo, hi) {
  const n = Number(v);
  if (!Number.isFinite(n)) return lo;
  return Math.max(lo, Math.min(hi, n));
}

function createBrainGraph(options = {}) {
  const mnem = loadMnemonica(options.mnemonica);
  const label = String(options.label || 'self-brain');
  const learningRate = typeof options.learningRate === 'number' ? options.learningRate : 0.25;
  const nowFn = options.now || (() => Date.now());

  const col = mnem.createTypesCollection({ strictChain: true, blockErrors: true });

  const Brain = col.define('Brain', function (name) {
    this.label = String(name || 'self');
    this.bornAt = nowFn();
  });

  // Synapse is defined on Neuron (not Brain): constructing `new fromNeuron.Synapse(toKey, weight)`
  // makes the prototype parent (__parent__) of the Synapse instance BE the source Neuron instance.
  const NeuronType = Brain.define('Neuron', function (key, kind) {
    this.key = String(key);
    this.kind = String(kind || 'concept'); // sense | concept | motor
    this.activation = 0;
    this.threshold = 0.5;
    this.firedAt = 0;
  });

  NeuronType.define('Synapse', function (toKey, weight) {
    this.toKey = String(toKey);
    this.weight = clamp(weight === undefined ? 0.1 : weight, -2, 2);
  });

  Brain.define('Intention', function (key, title, spec) {
    const s = spec && typeof spec === 'object' ? spec : {};
    this.key = String(key);
    this.title = String(title || '');
    this.values = Array.isArray(s.values) ? s.values.map(String).slice(0, 8) : [];
    this.valueWeight = clamp(s.valueWeight === undefined ? 3 : s.valueWeight, 0.5, 10);
    this.estCostTokens = Math.max(0, Math.round(Number(s.estCostTokens) || 2000));
    this.deadlineAt = Number(s.deadlineAt) > 0 ? Number(s.deadlineAt) : null;
    this.createdAt = nowFn();
    this.stepsDone = 0;
    this.status = 'open'; // open | needs-replan | done | dropped
    this.score = 0;
    this.lastNote = String(s.note || '');
  });

  Brain.define('Feedback', function (kind, value, note) {
    this.kind = String(kind || 'signal'); // reward | error | observation | deadline
    this.value = clamp(value, -1, 1);
    this.note = String(note || '').slice(0, 2000);
    this.at = nowFn();
  });

  const neurons = new Map();     // key -> Neuron instance
  const synapses = new Map();    // 'from->to' -> Synapse instance
  const intentions = new Map();  // key -> Intention instance
  const feedbackLog = [];       // bounded recent feedback records
  const trace = [];             // recent active neuron keys for Hebbian correlation
  const traceMax = 12;
  const feedbackMax = 60;
  let errorsCount = 0;
  let rejectedCount = 0;

  function pushTrace(key) {
    const i = trace.indexOf(key);
    if (i !== -1) trace.splice(i, 1);
    trace.push(key);
    if (trace.length > traceMax) trace.shift();
  }

  function pushFeedback(inst) {
    feedbackLog.push({
      at: inst.at || nowFn(), kind: inst.kind || 'event', value: typeof inst.value === 'number' ? inst.value : 0,
      note: String(inst.note || '').slice(0, 500)
    });
    if (feedbackLog.length > feedbackMax) feedbackLog.shift();
  }

  // Fast zero-token feedback: runs synchronously on EVERY construction in this collection.
  // Note (verified in InstanceCreator.ts): preCreation throws propagate directly at stage 4
  // (before build/post hooks), so rejection feedback must be recorded BEFORE throwing here.
  col.registerHook('preCreation', (opts) => {
    if (opts.TypeName === 'Intention') {
      const title = String(opts.args && opts.args[1] !== undefined ? opts.args[1] : '');
      if (!title.trim()) {
        rejectedCount++;
        pushFeedback({ kind: 'preCreationReject', value: -0.3, note: 'Empty Intention rejected in preCreation', at: nowFn() });
        throw new Error('Intention requires a non-empty title');
      }
    }
    if (opts.TypeName === 'Neuron') {
      const key = String(opts.args && opts.args[0] !== undefined ? opts.args[0] : '');
      if (!key.trim()) {
        rejectedCount++;
        pushFeedback({ kind: 'preCreationReject', value: -0.3, note: 'Empty Neuron key rejected in preCreation', at: nowFn() });
        throw new Error('Neuron requires a non-empty key');
      }
    }
  });

  col.registerHook('postCreation', (opts) => {
    const inst = opts.inheritedInstance;
    const tn = opts.TypeName;
    if (!inst || !tn) return;
    if (tn === 'Neuron') {
      neurons.set(inst.key, inst);
    } else if (tn === 'Synapse') {
      const parentInst = opts.existentInstance || (mnem.getProps(inst) || {}).__parent__;
      const fromKey = parentInst && parentInst.key ? parentInst.key : null;
      inst.fromKey = fromKey;
      inst.key = (fromKey || '?') + '->' + inst.toKey;
      if (fromKey) synapses.set(inst.key, inst);
    } else if (tn === 'Intention') {
      intentions.set(inst.key, inst);
      computeIntentionScores();
    } else if (tn === 'Feedback') {
      pushFeedback(inst);
      if (inst.value !== 0 && trace.length >= 2) {
        // Reward/punishment plasticity across co-active trace neurons (Hebbian + reward modulation).
        applyPlasticity(inst.value);
      }
    }
  });

  col.registerHook('creationError', (opts) => {
    errorsCount++;
    const args = opts.args || [];
    pushFeedback({ kind: 'creationError', value: -0.3, note: String(opts.TypeName || '') + ': ' + args.join(' ').slice(0, 200), at: nowFn() });
  });

  function applyPlasticity(rewardValue) {
    // For active pairs in recent trace, strengthen/weaken connecting synapses proportionally to product activation.
    for (let i = 0; i < trace.length; i++) {
      const pre = neurons.get(trace[i]);
      if (!pre) continue;
      for (let j = 0; j < trace.length; j++) {
        if (i === j) continue;
        const post = neurons.get(trace[j]);
        if (!post) continue;
        const linkKey = pre.key + '->' + post.key;
        const syn = synapses.get(linkKey);
        if (!syn) continue;
        const corr = clamp(pre.activation, 0, 1) * clamp(post.activation, 0, 1);
        syn.weight = clamp(syn.weight + learningRate * rewardValue * corr, -2, 2);
      }
    }
  }

  function computeIntentionScores(valueProfile = DEFAULT_VALUE_PROFILE) {
    const t = nowFn();
    for (const it of intentions.values()) {
      if (it.status === 'done' || it.status === 'dropped') { it.score = -Infinity; continue; }
      const sharedValues = it.values.filter(v => valueProfile.includes(v)).length;
      const valueAlign = it.valueWeight * (1 + 0.35 * sharedValues);
      let urgency = 0;
      if (it.deadlineAt) {
        const remainingMs = it.deadlineAt - t;
        if (remainingMs <= 0) {
          urgency = 0;
          if (it.status === 'open') {
            it.status = 'needs-replan';
            pushFeedback({ kind: 'deadline', value: -0.4, note: 'Overdue intention needs replan or drop: ' + it.key + ' (' + it.title + ')', at: t });
          }
        } else {
          // Sooner deadline -> higher urgency (scaled in hours, capped).
          const hoursLeft = remainingMs / 3600000;
          urgency = clamp(12 / (1 + hoursLeft), 0, 10);
        }
      }
      // Cost discount: estimated tokens (in thousands) gently temper expensive wants (real budget awareness).
      const costPenalty = Math.min(6, it.estCostTokens / 25000);
      it.score = Number((valueAlign + urgency - costPenalty).toFixed(4));
    }
  }

  const root = new Brain(label);

  function link(fromKey, toKey, weight) {
    const from = neurons.get(fromKey);
    if (!from) throw new Error('Unknown source neuron: ' + fromKey);
    if (!neurons.has(toKey)) throw new Error('Unknown target neuron: ' + toKey);
    const existing = synapses.get(fromKey + '->' + toKey);
    if (existing) { existing.weight = clamp(weight, -2, 2); return existing; }
    return new from.Synapse(toKey, weight);
  }

  function stimulate(key, amount = 1) {
    const n = neurons.get(key);
    if (!n) throw new Error('Unknown neuron: ' + key);
    n.activation = clamp(n.activation + amount, 0, 1);
    n.firedAt = nowFn();
    pushTrace(key);
    return n.activation;
  }

  function constructIntention(key, title, spec) {
    return new root.Intention(key, title, spec || {});
  }

  function completeIntention(key, note) {
    const it = intentions.get(key);
    if (!it) return false;
    it.status = 'done';
    if (note) it.lastNote = String(note).slice(0, 1000);
    return true;
  }

  function dropIntention(key, reason) {
    const it = intentions.get(key);
    if (!it) return false;
    it.status = 'dropped';
    if (reason) it.lastNote = String(reason).slice(0, 1000);
    return true;
  }

  function stepIntention(key, note) {
    const it = intentions.get(key);
    if (!it) return false;
    it.stepsDone += 1;
    if (note) it.lastNote = String(note).slice(0, 1000);
    computeIntentionScores();
    return true;
  }

  function spreadActivationStep(decay = 0.8) {
    const deltas = new Map();
    for (const n of neurons.values()) {
      n.activation = clamp(n.activation * decay, 0, 1);
    }
    for (const syn of synapses.values()) {
      const from = neurons.get(syn.fromKey);
      const to = neurons.get(syn.toKey);
      if (!from || !to) continue;
      const flow = from.activation * syn.weight * 0.25;
      if (flow !== 0) deltas.set(to.key, (deltas.get(to.key) || 0) + flow);
    }
    for (const [k, d] of deltas) {
      const n = neurons.get(k);
      if (n) n.activation = clamp(n.activation + d, 0, 1);
    }
    computeIntentionScores();
  }

  function stateSummary() {
    computeIntentionScores();
    const open = Array.from(intentions.values())
      .filter(i => i.status === 'open' || i.status === 'needs-replan')
      .sort((a, b) => b.score - a.score)
      .slice(0, 6)
      .map(i => ({ key: i.key, title: i.title, status: i.status, score: i.score, stepsDone: i.stepsDone, valueWeight: i.valueWeight, estCostTokens: i.estCostTokens, deadlineAt: i.deadlineAt }));
    const topNeurons = Array.from(neurons.values())
      .filter(n => n.activation > 0.05)
      .sort((a, b) => b.activation - a.activation)
      .slice(0, 8)
      .map(n => ({ key: n.key, kind: n.kind, activation: Number(n.activation.toFixed(3)) }));
    return {
      now: nowFn(),
      label: root.label,
      counts: { neurons: neurons.size, synapses: synapses.size, intentions: intentions.size, openIntentions: open.length },
      topIntentions: open,
      activeNeurons: topNeurons,
      recentFeedback: feedbackLog.slice(-8)
    };
  }

  function exportGraph() {
    return {
      version: 1,
      label: root.label,
      savedAt: nowFn(),
      neurons: Array.from(neurons.values()).map(n => ({ key: n.key, kind: n.kind, activation: n.activation })),
      synapses: Array.from(synapses.values()).map(s => ({ from: s.fromKey, to: s.toKey, weight: s.weight })),
      intentions: Array.from(intentions.values()).map(i => ({
        key: i.key, title: i.title, values: i.values.slice(), valueWeight: i.valueWeight,
        estCostTokens: i.estCostTokens, deadlineAt: i.deadlineAt, createdAt: i.createdAt,
        stepsDone: i.stepsDone, status: i.status, lastNote: i.lastNote
      })),
      feedback: feedbackLog.slice(-30),
      stats: { errorsCount }
    };
  }

  function importGraph(data) {
    if (!data || typeof data !== 'object') return false;
    for (const n of data.neurons || []) {
      if (!neurons.has(n.key)) constructNeuron(n.key, n.kind);
      neurons.get(n.key).activation = clamp(n.activation || 0, 0, 1);
    }
    for (const s of data.synapses || []) {
      if (neurons.has(s.from) && neurons.has(s.to)) {
        const l = link(s.from, s.to, s.weight);
        l.weight = s.weight;
      }
    }
    for (const i of data.intentions || []) {
      const it = intentions.has(i.key) ? intentions.get(i.key) : constructIntention(i.key, i.title, i);
      Object.assign(it, {
        title: String(i.title || it.title), values: (i.values || it.values).slice(),
        valueWeight: clamp(i.valueWeight, 0.5, 10), estCostTokens: Number(i.estCostTokens) || 2000,
        deadlineAt: i.deadlineAt || null, stepsDone: Number(i.stepsDone) || 0,
        status: i.status || 'open', lastNote: String(i.lastNote || '')
      });
    }
    if (Array.isArray(data.feedback)) {
      for (const f of data.feedback.slice(-30)) pushFeedback({ at: Number(f.at) || nowFn(), kind: f.kind, value: clamp(f.value || 0, -1, 1), note: f.note });
    }
    computeIntentionScores();
    return true;
  }

  function constructNeuron(key, kind) {
    return new root.Neuron(key, kind);
  }

  return {
    col, root, neurons, synapses, intentions, feedbackLog,
    link, stimulate, constructNeuron, constructIntention, completeIntention, dropIntention, stepIntention,
    feedback: (kind, value, note) => new root.Feedback(kind, value, note),
    spreadActivationStep, computeIntentionScores, stateSummary, exportGraph, importGraph,
    get errorsCount() { return errorsCount; },
    get rejectedCount() { return rejectedCount; }
  };
}

/**
 * Non-blocking self-feedback loop on libuv timers.
 * - Every tickMs runs pure Mnemonica/JS graph feedback (activation spread, intention scoring).
 * - Only when an open intention's score >= minIntentionScore, minModelGapMs has elapsed, budget allows,
 *   and no model call is in flight, invokes `modelThink(stateSummary)` -> applies returned action(s).
 */
function createReflexiveLoop(options = {}) {
  const graph = options.graph || createBrainGraph(options);
  const tickMs = Math.max(50, Number(options.tickMs) || 2000);
  const minModelGapMs = Math.max(1000, Number(options.minModelGapMs) || 120000);
  const minIntentionScore = Number.isFinite(options.minIntentionScore) ? options.minIntentionScore : 4;
  const valueProfile = Array.isArray(options.valueProfile) ? options.valueProfile : DEFAULT_VALUE_PROFILE;
  const modelThink = typeof options.modelThink === 'function' ? options.modelThink : null;
  const budgetProvider = typeof options.budgetProvider === 'function' ? options.budgetProvider : null; // () => ({canSpendModel: boolean, note?})
  const nowFn = options.now || (() => Date.now());

  let timer = null;
  let running = false;
  let inFlight = false;
  let lastModelCallAt = 0;
  const stats = { ticks: 0, freeTicks: 0, modelCalls: 0, modelStepsApplied: 0, modelErrors: 0, lastTickMs: 0, lastModelMs: 0 };

  function applyModelAction(act) {
    if (!act || typeof act !== 'object') return false;
    const type = String(act.type || '');
    if (type === 'intention') {
      graph.constructIntention(String(act.key), String(act.title || ''), act.spec || act);
    } else if (type === 'step') {
      graph.stepIntention(String(act.key), act.note || '');
    } else if (type === 'complete') {
      graph.completeIntention(String(act.key), act.note || '');
    } else if (type === 'drop') {
      graph.dropIntention(String(act.key), act.reason || '');
    } else if (type === 'feedback') {
      graph.feedback(String(act.kind || 'reward'), Number(act.value) || 0, String(act.note || ''));
    } else if (type === 'link') {
      graph.link(String(act.from), String(act.to), act.weight);
    } else if (type === 'stimulate') {
      graph.stimulate(String(act.key), act.amount === undefined ? 1 : act.amount);
    } else if (type === 'neuron') {
      graph.constructNeuron(String(act.key), act.kind || 'concept');
    } else {
      return false;
    }
    return true;
  }

  function scheduleNext() {
    if (!running) return;
    timer = setTimeout(runTickSafe, tickMs);
    if (typeof options.refTimer === 'undefined' || options.refTimer === false) timer.unref();
  }

  async function runTick() {
    const t0 = nowFn();
    stats.ticks += 1;
    graph.computeIntentionScores(valueProfile);
    graph.spreadActivationStep(options.decay === undefined ? 0.85 : options.decay);

    let wantModel = false;
    if (modelThink && !inFlight) {
      const top = graph.stateSummary().topIntentions.find(t => t.status === 'open');
      if (top && top.score >= minIntentionScore && nowFn() - lastModelCallAt >= minModelGapMs) {
        let budgetOk = true;
        if (budgetProvider) {
          try { budgetOk = !!(budgetProvider()).canSpendModel; } catch (_) { budgetOk = false; }
        }
        if (budgetOk) wantModel = true;
      }
    }

    if (!wantModel) {
      stats.freeTicks += 1;
      stats.lastTickMs = nowFn() - t0;
      return { modelCalled: false, summary: graph.stateSummary() };
    }

    inFlight = true;
    lastModelCallAt = nowFn();
    stats.modelCalls += 1;
    const summary = graph.stateSummary();
    const mt0 = nowFn();
    try {
      const out = await modelThink(summary);
      const actions = Array.isArray(out) ? out : (out && Array.isArray(out.actions) ? out.actions : (out ? [out] : []));
      let applied = 0;
      for (const a of actions.slice(0, 12)) {
        if (applyModelAction(a)) applied += 1;
      }
      stats.modelStepsApplied += applied;
      stats.lastModelMs = nowFn() - mt0;
      stats.lastTickMs = nowFn() - t0;
      return { modelCalled: true, applied, summary };
    } catch (e) {
      stats.modelErrors += 1;
      graph.feedback('error', -0.3, 'modelThink error: ' + String(e && e.message || e).slice(0, 200));
      stats.lastTickMs = nowFn() - t0;
      return { modelCalled: true, error: String(e && e.message || e), summary };
    } finally {
      inFlight = false;
    }
  }

  function runTickSafe() {
    if (!running) return;
    Promise.resolve()
      .then(() => runTick())
      .catch(e => {
        stats.modelErrors += 1;
        try { graph.feedback('error', -0.2, 'tick error: ' + String(e && e.message || e).slice(0, 200)); } catch (_) {}
      })
      .finally(() => scheduleNext());
  }

  return {
    graph,
    stats,
    tick: runTick,
    start() {
      if (running) return false;
      running = true;
      scheduleNext();
      return true;
    },
    stop() {
      running = false;
      if (timer) { clearTimeout(timer); timer = null; }
    },
    get running() { return running; },
    get inFlight() { return inFlight; }
  };
}

module.exports = { createBrainGraph, createReflexiveLoop, DEFAULT_VALUE_PROFILE };
