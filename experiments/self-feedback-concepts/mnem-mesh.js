'use strict';
/**
 * mnem-mesh.js — Self-contained mesh of reasoning & value-measured production on Mnemonica.
 *
 * Three composable tools an agent owns and calls directly:
 *
 * 1. ThinkingPool — serves reasoning & effort across different model resources.
 *    Each thinker registers its capabilities (e.g. 'deep-reasoning', 'local-context', 'fast-reflex'),
 *    its own concurrency limit (Moonshot cloud can run several in parallel; laptop Qwen runs 1 at a time;
 *    Jev System One runs fast parallel decisions), its relative cost and strength. A neuron asks for
 *    `needs: [...]` and the pool serves that reasoning from the right resource.
 *
 * 2. ThinkingNeuron (Mnemonica async type, `async function ... return this`) — prompt in, model think via pool,
 *    `preCreation` AOP facets (environment, neighbor, chain via utils.parent, budget gate), chain combine,
 *    parallel swarm (`spawnParallel`) + dependency fan-in (`dependsOn`), and `postCreation` delivering result
 *    to other neurons, subscribers, and ReplicatedField shared mind fields. Chain walking uses `utils.parent`
 *    (so it works under both strictChain true and false).
 *
 * 3. ValueProducer + Goal/Product Mnemonica types — produces what a goal WANTS TO BRING by measuring values:
 *    each iteration proposes a candidate product, MEASURES its valueScore via a real measureFn (tests pass
 *    ratio, benchmark metric, Jev Score, etc.), records Product instances linked by lineage to Goal
 *    (postCreation updates Goal's bestValue / attemptsDone ledger automatically), feeds measured valueDelta
 *    back as Feedback into an optional synaptic brainGraph, and stops on target value reached OR value plateau
 *    (no marginal value gain) OR time/iteration budget — maximizing value per unit of effort rather than burning
 *    compute blindly.
 */

const DEFAULT_MAX_LOG = 100;

function loadMnem(injected) {
  if (injected) return injected;
  try { return require('mnemonica'); } catch (_) {}
  try { return require('/app/node_modules/mnemonica'); } catch (_) {}
  if (process.env.MNEMONICA_PATH) { try { return require(process.env.MNEMONICA_PATH); } catch (_) {} }
  return require('./deps').mnemonica();
}

function clamp(v, lo, hi) {
  const n = Number(v);
  if (!Number.isFinite(n)) return lo;
  return Math.max(lo, Math.min(hi, n));
}

// Per-thinker priority/concurrency queue — one instance per thinker so local Qwen and cloud have independent budgets.
class LocalLaneQueue {
  constructor(concurrency = 1) {
    this.concurrency = Math.max(1, Number(concurrency) || 1);
    this.active = 0;
    this.maxActiveSeen = 0;
    this.queues = [[], [], []];
    this.kickQueued = false;
  }
  push(fn, priority = 1) {
    const p = Math.max(0, Math.min(2, Number(priority) || 0));
    return new Promise((resolve, reject) => {
      this.queues[p].push({ fn, resolve, reject });
      this._kick();
    });
  }
  queuedCount() { return this.queues[0].length + this.queues[1].length + this.queues[2].length; }
  _kick() {
    if (this.kickQueued) return;
    this.kickQueued = true;
    queueMicrotask(() => { this.kickQueued = false; this._drain(); });
  }
  _drain() {
    while (this.active < this.concurrency) {
      let job = null;
      for (const lane of this.queues) if (lane.length) { job = lane.shift(); break; }
      if (!job) return;
      this.active++;
      if (this.active > this.maxActiveSeen) this.maxActiveSeen = this.active;
      Promise.resolve().then(job.fn).then(job.resolve, job.reject).finally(() => {
        this.active--;
        this._kick();
      });
    }
  }
}

function createThinkingPool(options = {}) {
  const thinkers = new Map();
  const pool = {
    thinkers,
    registerThinker(name, spec) {
      if (!name || typeof spec.think !== 'function') throw new Error('registerThinker requires name and think function');
      const t = {
        name: String(name),
        kind: spec.kind || 'system-two', // 'system-two' (LLM generation) | 'system-one' (Jev reflex decisions)
        capabilities: Array.isArray(spec.capabilities) ? spec.capabilities.slice() : [],
        think: spec.think,
        costPerCall: Number.isFinite(spec.costPerCall) ? spec.costPerCall : 1,
        strength: Number.isFinite(spec.strength) ? spec.strength : 5,
        priority: Number.isFinite(spec.priority) ? spec.priority : 5,
        enabled: spec.enabled !== false,
        queue: new LocalLaneQueue(spec.concurrency === undefined ? 1 : spec.concurrency),
        stats: { calls: 0, totalMs: 0, errors: 0, tokensReported: 0 }
      };
      thinkers.set(t.name, t);
      return t;
    },
    selectThinker(sel = {}) {
      const needs = Array.isArray(sel.needs) ? sel.needs : [];
      const prefer = sel.prefer || 'capability-then-cost';
      const all = Array.from(thinkers.values()).filter(t => t.enabled);
      const exact = all.filter(t => needs.every(n => t.capabilities.includes(n)));
      const poolSet = exact.length ? exact : (needs.length ? exact : all);
      // If needs were specified and nothing matched, fall back ONLY if sel.allowFallback !== false:
      const candidates = (exact.length || !needs.length || sel.allowFallback === true) ? (exact.length ? exact : all) : poolSet;
      const scored = candidates.slice().sort((a, b) => {
        if (prefer === 'strongest') return b.strength - a.strength || a.costPerCall - b.costPerCall;
        if (prefer === 'cheapest') return a.costPerCall - b.costPerCall || a.queue.active - b.queue.active;
        // capability-then-cost (default): priority first, then cost, then queue load
        return a.priority - b.priority || a.costPerCall - b.costPerCall || a.queue.active - b.queue.active;
      });
      return scored[0] || null;
    },
    async think(promptText, opts = {}) {
      const t = opts.thinker ? thinkers.get(opts.thinker) : pool.selectThinker(opts);
      if (!t) throw new Error('No enabled thinker available for needs=' + JSON.stringify(opts.needs || []));
      const t0 = Date.now();
      t.stats.calls++;
      try {
        const out = await t.queue.push(() => t.think(String(promptText), Object.assign({ thinkerName: t.name }, opts.contextObj || {})), opts.priority === undefined ? 1 : opts.priority);
        const ms = Date.now() - t0;
        t.stats.totalMs += ms;
        const text = typeof out === 'string' ? out : (out && out.text !== undefined ? String(out.text) : JSON.stringify(out));
        const tokens = out && out.usage ? (Number(out.usage.total_tokens || out.usage.totalTokens) || 0) : 0;
        t.stats.tokensReported += tokens;
        return { text, thinkerName: t.name, durationMs: ms, costPerCall: t.costPerCall, usage: out && out.usage ? out.usage : null, tokensReported: tokens };
      } catch (e) {
        t.stats.errors++;
        t.stats.totalMs += Date.now() - t0;
        throw e;
      }
    },
    summary() {
      const out = {};
      for (const [name, t] of thinkers) {
        out[name] = {
          kind: t.kind, capabilities: t.capabilities.slice(), concurrency: t.queue.concurrency,
          active: t.queue.active, queued: t.queue.queuedCount(), maxActiveSeen: t.queue.maxActiveSeen,
          calls: t.stats.calls, avgMs: t.stats.calls ? Math.round(t.stats.totalMs / t.stats.calls) : 0, errors: t.stats.errors
        };
      }
      return out;
    }
  };
  return pool;
}

function createMeshSpace(options = {}) {
  const mnem = loadMnem(options.mnemonica);
  const pool = options.pool || createThinkingPool();
  const environmentFacets = (options.environmentFacets || []).slice();
  const neighborFacets = (options.neighborFacets || []).slice();
  const budgetGate = typeof options.budgetGate === 'function' ? options.budgetGate : null;

  const col = mnem.createTypesCollection({ strictChain: options.strictChain === true, blockErrors: options.blockErrors !== false });
  const subscribers = new Set();
  const deliveryTargets = new WeakMap();

  async function neuronHandler(prompt, rawOpts) {
    const opts = rawOpts && typeof rawOpts === 'object' ? rawOpts : {};
    const t0 = Date.now();
    this.prompt = String(prompt === undefined ? '' : prompt);
    this.id = opts.id ? String(opts.id) : ('n' + t0.toString(36) + Math.random().toString(36).slice(2, 6));
    this.priority = opts.priority !== undefined ? Number(opts.priority) : 1;
    this.status = 'thinking';
    this.result = undefined;
    this.thinkerUsed = null;
    this.costPerCall = 0;
    this.durationMs = 0;
    this.inbox = [];
    deliveryTargets.set(this, {
      targets: Array.isArray(opts.targets) ? opts.targets : null,
      mirrorField: opts.mirrorField || null
    });

    this.receive = function (fromId, text) {
      this.inbox.push({ from: String(fromId), text: String(text), at: Date.now() });
      return this.inbox.length;
    };
    this.walkChain = function () {
      const chain = [];
      let cur = mnem.utils.parent(this);
      let guard = 0;
      while (cur && guard++ < 32) {
        if (cur && typeof cur === 'object' && Object.prototype.hasOwnProperty.call(cur, 'prompt') && typeof cur.prompt === 'string') {
          chain.unshift({ prompt: cur.prompt, result: cur.result, id: cur.id || null });
        }
        const next = mnem.utils.parent(cur);
        if (!next || next === cur) break;
        cur = next;
      }
      return chain;
    };

    const contextBlocks = Array.isArray(opts.aopContext) ? opts.aopContext.slice() : [];
    if (Array.isArray(opts.dependsOn) && opts.dependsOn.length) {
      const deps = await Promise.all(opts.dependsOn.map(d => Promise.resolve(d)));
      for (const dep of deps) {
        if (dep && typeof dep === 'object' && 'result' in dep) contextBlocks.push('[branch result ' + (dep.id || '') + '] ' + String(dep.result));
      }
    }
    const fullPrompt = this.prompt + (contextBlocks.length ? '\n\n' + contextBlocks.join('\n\n') : '');

    const r = await pool.think(fullPrompt, {
      needs: Array.isArray(opts.needs) ? opts.needs : [],
      prefer: opts.prefer,
      thinker: opts.thinker,
      priority: this.priority,
      contextObj: { id: this.id, chain: this.walkChain() }
    });
    this.result = r.text;
    this.thinkerUsed = r.thinkerName;
    this.costPerCall = r.costPerCall;
    this.durationMs = Date.now() - t0;
    this.status = 'done';
    return this;
  }

  const RootNeuron = col.define('ThinkingNeuron', neuronHandler);
  RootNeuron.define('SubNeuron', neuronHandler);

  col.registerHook('preCreation', (hookData) => {
    const args = hookData.args || [];
    const prompt = String(args[0] === undefined ? '' : args[0]);
    const rawOpts = args[1] && typeof args[1] === 'object' ? args[1] : {};
    if (budgetGate && !budgetGate(prompt, rawOpts)) {
      throw new Error('Mesh budget gate refused neuron in preCreation');
    }
    const aopContext = Array.isArray(rawOpts.aopContext) ? rawOpts.aopContext.slice() : [];
    for (const ef of environmentFacets) { const s = ef(rawOpts, hookData); if (s) aopContext.push(String(s)); }
    for (const nf of neighborFacets) { const s = nf(rawOpts, hookData); if (s) aopContext.push(String(s)); }
    // Chain context via utils.parent (public prototype-chain walk — independent of strictChain):
    if (rawOpts.includeChain !== false) {
      let p = hookData.existentInstance || null;
      const ancestors = [];
      let guard = 0;
      while (p && guard++ < 16) {
        if (typeof p.prompt === 'string' && p.result !== undefined) ancestors.unshift('[prior thought "' + p.prompt.slice(0, 80) + '"] ' + String(p.result));
        const next = mnem.utils.parent(p);
        if (!next || next === p) break;
        p = next;
      }
      for (const s of ancestors) aopContext.push(s);
    }
    args[1] = Object.assign({}, rawOpts, { aopContext });
  });

  col.registerHook('postCreation', (hookData) => {
    const inst = hookData.inheritedInstance;
    if (!inst || inst.status !== 'done') return;
    for (const cb of Array.from(subscribers)) { try { cb(inst.result, inst); } catch (_) {} }
    const t = deliveryTargets.get(inst);
    if (!t) return;
    if (Array.isArray(t.targets)) {
      for (const target of t.targets) {
        try {
          if (typeof target === 'function') target(inst.result, inst);
          else if (target && typeof target.receive === 'function') target.receive(inst.id, inst.result);
        } catch (_) {}
      }
    }
    if (t.mirrorField && typeof t.mirrorField.setValue === 'function') {
      Promise.resolve(t.mirrorField.setValue(String(inst.result).slice(0, 30000))).catch(() => {});
    }
  });

  return {
    mnem, col, pool, RootNeuron, subscribers,
    subscribe(cb) { subscribers.add(cb); return () => subscribers.delete(cb); },
    thinkNeuron(prompt, opts = {}) {
      return Promise.resolve(new RootNeuron(prompt, opts));
    },
    async spawnParallel(parentNeuron, prompts, childOpts = {}) {
      return Promise.all((prompts || []).map(p => Promise.resolve(parentNeuron.SubNeuron(p, Object.assign({}, childOpts)))));
    }
  };
}

/**
 * ValueProducer: mesh produces what a Goal wants to bring by measuring values and value-per-effort.
 * Goal and Product are real Mnemonica types in their own collection; Product is a subtype of Goal so
 * `new goalInst.Product(...)` links each attempt instance's prototype parent to its Goal instance.
 * Goal ledger fields (bestValue, bestProductId, attemptsDone, valueHistory) are updated by `postCreation`
 * hook on Product — automatic bookkeeping at construction time.
 */
function createValueProducer(options = {}) {
  const mnem = loadMnem(options.mnemonica);
  const space = options.space || createMeshSpace({ mnemonica: mnem, pool: options.pool });
  const pool = space.pool;
  const brainGraph = options.brainGraph || null; // optional reflexive-brain graph: receives Feedback on valueDelta
  const stallDeltaMin = Number.isFinite(options.stallDeltaMin) ? options.stallDeltaMin : 0.01;
  const stallLimitDefault = Number.isFinite(options.stallLimit) ? options.stallLimit : 2;

  const vcol = mnem.createTypesCollection({ strictChain: true, blockErrors: true });
  const Goal = vcol.define('Goal', function (key, title, spec) {
    const s = spec && typeof spec === 'object' ? spec : {};
    this.key = String(key);
    this.title = String(title);
    this.criteria = Array.isArray(s.criteria) ? s.criteria.map(String) : [];
    this.targetValue = clamp(s.targetValue === undefined ? 0.85 : s.targetValue, 0, 1);
    this.maxIterations = Number(s.maxIterations) > 0 ? Number(s.maxIterations) : 6;
    this.budgetMs = Number(s.budgetMs) > 0 ? Number(s.budgetMs) : 120000;
    this.needs = Array.isArray(s.needs) ? s.needs.slice() : [];
    this.prefer = s.prefer || 'capability-then-cost';
    this.stallLimit = Number(s.stallLimit) > 0 ? Number(s.stallLimit) : stallLimitDefault;
    this.createdAt = Date.now();
    this.attemptsDone = 0;
    this.bestValue = -1;
    this.bestProductId = null;
    this.bestText = null;
    this.status = 'open';
    this.stoppedReason = null;
    this.valueHistory = [];
  });
  Goal.define('Product', function (attempt, text, valueScore, evidence, costMs, thinkerUsed) {
    this.attempt = Number(attempt);
    this.text = String(text === undefined ? '' : text);
    this.valueScore = clamp(valueScore, 0, 1);
    this.evidence = evidence && typeof evidence === 'object' ? evidence : { note: String(evidence || '').slice(0, 1000) };
    this.costMs = Number(costMs) || 0;
    this.thinkerUsed = thinkerUsed ? String(thinkerUsed) : null;
    this.createdAt = Date.now();
  });

  // Automatic value ledger via postCreation hook on Product:
  vcol.registerHook('postCreation', (hookData) => {
    if (hookData.TypeName !== 'Product') return;
    const prod = hookData.inheritedInstance;
    const goal = hookData.existentInstance || mnem.utils.parent(prod);
    if (!goal || !Array.isArray(goal.valueHistory)) return;
    goal.attemptsDone += 1;
    const prevBest = goal.bestValue;
    const delta = prevBest < 0 ? prod.valueScore : prod.valueScore - prevBest;
    goal.valueHistory.push({
      attempt: prod.attempt, valueScore: Number(prod.valueScore.toFixed(4)),
      delta: Number((prevBest < 0 ? prod.valueScore : delta).toFixed(4)),
      costMs: prod.costMs, at: prod.createdAt
    });
    if (prod.valueScore > goal.bestValue) {
      goal.bestValue = prod.valueScore;
      goal.bestProductId = 'attempt-' + prod.attempt;
      goal.bestText = prod.text;
    }
  });

  async function defaultPropose({ goal, bestText, lastEvidence, lastValue, iteration }) {
    const prompt = [
      'Goal to bring into reality: ' + goal.title,
      goal.criteria.length ? 'Value criteria:\n- ' + goal.criteria.join('\n- ') : '',
      bestText ? ('Best candidate so far (value=' + lastValue.toFixed(3) + '):\n' + String(bestText).slice(0, 4000)) : 'No candidate yet — propose first concrete product.',
      lastEvidence ? ('Measured feedback on previous attempt: ' + JSON.stringify(lastEvidence).slice(0, 2000)) : '',
      'Propose attempt #' + iteration + '. Produce ONLY the concrete candidate product itself (improve what scored low, keep what worked).'
    ].filter(Boolean).join('\n\n');
    const r = await pool.think(prompt, { needs: goal.needs, prefer: goal.prefer, priority: 1 });
    return { text: r.text, thinkerUsed: r.thinkerName };
  }

  function prevBestOrNeg(goal) { return goal.bestValue; }

  async function produceGoal(goalSpec, { proposeFn = null, measureFn } = {}) {
    if (typeof measureFn !== 'function') throw new Error('produceGoal requires measureFn(candidateText, goal) -> {valueScore, evidence}');
    const key = String(goalSpec.key || 'goal-' + Date.now().toString(36));
    const goal = new Goal(key, String(goalSpec.title || key), goalSpec);
    goal.status = 'producing';
    const tStart = Date.now();
    const propose = proposeFn || defaultPropose;
    const maxIter = goal.maxIterations;

    let lastEvidence = null;
    let stallCount = 0;

    for (let iter = 1; iter <= maxIter; iter++) {
      if (goal.bestValue >= goal.targetValue) { goal.stoppedReason = 'target-value-reached'; break; }
      if (Date.now() - tStart > goal.budgetMs) { goal.stoppedReason = 'time-budget-exhausted'; break; }
      if (stallCount >= goal.stallLimit) { goal.stoppedReason = 'value-plateau'; break; }

      const t0 = Date.now();
      const prop = await propose({
        goal, bestText: goal.bestText, lastEvidence, lastValue: prevBestOrNeg(goal), iteration: iter
      });
      const candidateText = typeof prop === 'string' ? prop : (prop && prop.text !== undefined ? String(prop.text) : String(prop));
      const thinkerUsed = typeof prop === 'object' && prop && prop.thinkerUsed ? prop.thinkerUsed : null;
      const measured = await measureFn(candidateText, goal);
      const valueScore = clamp(measured && measured.valueScore !== undefined ? measured.valueScore : 0, 0, 1);
      const costMs = Date.now() - t0;

      const prevBestBefore = goal.bestValue;
      const prod = new goal.Product(iter, candidateText, valueScore, measured.evidence || measured, costMs, thinkerUsed);
      lastEvidence = prod.evidence;

      // Value-delta feedback into synaptic brain graph (measured outcome shapes future weights):
      if (brainGraph && typeof brainGraph.feedback === 'function') {
        const vDelta = prevBestBefore < 0 ? (valueScore >= 0.5 ? valueScore : valueScore - 0.5) : (valueScore - prevBestBefore);
        brainGraph.feedback('valueDelta', vDelta, 'Goal ' + goal.key + ' attempt ' + iter + ' value=' + valueScore.toFixed(3));
      }

      const improved = prevBestBefore < 0 || (valueScore - prevBestBefore) >= stallDeltaMin;
      stallCount = improved ? 0 : stallCount + 1;

      // Yield to libuv event loop between iterations so other handles/messages can run:
      await new Promise(r => setImmediate(r));
    }

    if (!goal.stoppedReason) goal.stoppedReason = goal.bestValue >= goal.targetValue ? 'target-value-reached' : 'max-iterations';
    goal.status = goal.bestValue >= goal.targetValue ? 'achieved' : 'stopped';

    const bestPayload = {
      goalKey: goal.key,
      title: goal.title,
      bestValue: goal.bestValue,
      targetValue: goal.targetValue,
      achieved: goal.status === 'achieved',
      bestText: goal.bestText,
      attempts: goal.attemptsDone,
      stoppedReason: goal.stoppedReason,
      totalMs: Date.now() - tStart,
      valueHistory: goal.valueHistory.slice()
    };
    return { goal, summary: bestPayload };
  }

  return { mnem, space, pool, vcol, Goal, produceGoal };
}

module.exports = { createThinkingPool, createMeshSpace, createValueProducer };
