'use strict';
/**
 * thinking-neuron.js — Thinking Neuron as an async Mnemonica instance.
 *
 * Architecture (Viktor's design):
 * - A ThinkingNeuron IS a simple async Mnemonica instance: `await new RootNeuron(prompt, opts)` for root,
 *   or `await parentNeuron.SubNeuron(prompt, opts)` for chained child neurons on a parent instance.
 * - Prompt argument -> constructor asks the model (pluggable `modelThink(promptText, contextObj)`) to think.
 * - `preCreation` hooks ARE Aspect-Oriented Programming cross-cuts connected to facades of other neurons and
 *   environment: context facets inject environment state, chain-walk pulls ancestor results, neighbor facades
 *   pull other neurons' summaries, budget facet rejects overspending BEFORE the model call starts.
 * - Chain walking: `walkChain(neuron)` walks prototype parent chain via `mnem.getProps(n).__parent__` and collects
 *   neuron prompts & results; `combineWithAncestors` AOP facet walks the chain during preCreation to feed parent
 *   thinking into child thinking.
 * - Parallel directed swarm: `spawnParallel(parentNeuron, prompts, opts)` constructs sub-neurons concurrently
 *   (`parentNeuron.SubNeuron(...)`), and a converging neuron can await `opts.dependsOn` (promises of other parallel
 *   neurons) to combine their results into its own reasoning.
 * - `postCreation` hook runs AFTER async model resolution (Mnemonica makeAwaiter -> postProcessing) and delivers
 *   the result to others: target neurons' inboxes, `onResult` subscribers, and optionally a ReplicatedField on
 *   a Distributed Mind node — results propagate automatically without manual caller plumbing.
 */

function defaultLoadMnemonica(injected) {
  if (injected) return injected;
  try { return require('mnemonica'); } catch (_) {}
  return require('./deps').mnemonica();
}

// Non-blocking priority scheduler for model calls with concurrency limit.
// Priority 0 = highest (urgent telepathy), 1 = normal, 2 = background/dreaming.
class ThinkingScheduler {
  constructor({ concurrency = 4 } = {}) {
    this.concurrency = Math.max(1, Number(concurrency) || 4);
    this.active = 0;
    this.maxActiveSeen = 0;
    this.queues = [[], [], []]; // 3 priority lanes
    this.pumpScheduled = false;
  }

  run(taskFn, priority = 1) {
    const p = Math.max(0, Math.min(2, Number(priority) || 0));
    return new Promise((resolve, reject) => {
      this.queues[p].push({ taskFn, resolve, reject });
      this._kick();
    });
  }

  _kick() {
    if (this.pumpScheduled) return;
    this.pumpScheduled = true;
    queueMicrotask(() => {
      this.pumpScheduled = false;
      this._drain();
    });
  }

  _drain() {
    while (this.active < this.concurrency) {
      let job = null;
      for (const lane of this.queues) {
        if (lane.length) { job = lane.shift(); break; }
      }
      if (!job) return;
      this.active++;
      if (this.active > this.maxActiveSeen) this.maxActiveSeen = this.active;
      Promise.resolve()
        .then(() => job.taskFn())
        .then(job.resolve, job.reject)
        .finally(() => {
          this.active--;
          this._kick();
        });
    }
  }
}

function createThinkingNeuronSpace(options = {}) {
  const mnem = defaultLoadMnemonica(options.mnemonica);
  const modelThink = options.modelThink;
  if (typeof modelThink !== 'function') throw new Error('createThinkingNeuronSpace requires modelThink async function');

  const concurrency = options.concurrency === undefined ? 4 : options.concurrency;
  const scheduler = options.scheduler || new ThinkingScheduler({ concurrency });

  // AOP cross-cutting registries:
  const environmentFacets = (options.environmentFacets || []).slice(); // (ctxObj) => string|null (environment facade context)
  const neighborFacets = (options.neighborFacets || []).slice();       // (opts, hookData) => string|null (neighbors' state)
  const budgetGate = typeof options.budgetGate === 'function' ? options.budgetGate : null; // (prompt, opts) => boolean

  // strictChain: false enables Mnemosyne's findSubTypeFromParent so SubNeuron works to ANY depth
  // (with strictChain:true Mnemosyne checks only exact type's subtypes map, so depth-2 chains fail).
  const col = mnem.createTypesCollection({ strictChain: options.strictChain === true, blockErrors: options.blockErrors !== false });
  const subscribers = new Set(); // postCreation result listeners: (resultText, neuronInstance) => void

  // Single shared async constructor body used by both root ThinkingNeuron and child SubNeuron:
  async function neuronConstructHandler(prompt, rawOpts) {
    const opts = rawOpts && typeof rawOpts === 'object' ? rawOpts : {};
    const t0 = Date.now();

    this.prompt = String(prompt === undefined ? '' : prompt);
    this.role = opts.role ? String(opts.role) : 'thinker';
    this.priority = opts.priority !== undefined ? Number(opts.priority) : 1;
    this.status = 'thinking';
    this.startedAt = t0;
    this.result = undefined;
    this.errorText = null;
    this.finishedAt = null;
    this.durationMs = 0;
    this.usage = null;
    this.inbox = [];
    this.id = opts.id ? String(opts.id) : ('n' + t0.toString(36) + Math.random().toString(36).slice(2, 6));

    // Record delivery targets & optional shared-mind mirror field for the postCreation hook (kept off instance):
    deliveryTargets.set(this, {
      targets: Array.isArray(opts.targets) ? opts.targets : null,
      mirrorField: opts.mirrorField || null
    });

    // Helper methods attached on the instance itself (survive via return this):
    this.receive = function (fromId, text) {
      this.inbox.push({ from: String(fromId), text: String(text), at: Date.now() });
      return this.inbox.length;
    };
    this.walkChain = function () {
      // Public utility walk — strictChain affects subtype lookup, NOT prototype-chain walking.
      const chain = [];
      let cur = mnem.utils.parent(this);
      let guard = 0;
      while (cur && guard++ < 32) {
        if (cur && typeof cur === 'object' && Object.prototype.hasOwnProperty.call(cur, 'prompt') && typeof cur.prompt === 'string') {
          chain.unshift({ prompt: cur.prompt, result: cur.result, id: cur.id || null, status: cur.status });
        }
        const next = mnem.utils.parent(cur);
        if (!next || next === cur) break;
        cur = next;
      }
      return chain; // root-most ancestor first ... direct parent last
    };

    // 1. Assemble context from AOP facets (preCreation already ran and stored opts.aopContext),
    //    plus awaited dependency results (upstream parallel neurons) if given.
    const contextBlocks = Array.isArray(opts.aopContext) ? opts.aopContext.slice() : [];
    if (Array.isArray(opts.dependsOn) && opts.dependsOn.length) {
      const deps = await Promise.all(opts.dependsOn.map(d => Promise.resolve(d)));
      this.dependenciesCount = deps.length;
      for (const dep of deps) {
        if (dep && typeof dep === 'object' && 'result' in dep) {
          contextBlocks.push('[dependency result from ' + (dep.id || 'neuron') + '] ' + String(dep.result));
        } else if (dep !== undefined && dep !== null) {
          contextBlocks.push('[dependency] ' + String(dep));
        }
      }
    } else {
      this.dependenciesCount = 0;
    }

    const contextObj = {
      id: this.id,
      role: this.role,
      priority: this.priority,
      contextBlocks,
      chain: this.walkChain()
    };
    const finalPromptText = String(this.prompt) + (contextBlocks.length ? '\n\n' + contextBlocks.join('\n\n') : '');

    try {
      const raw = await scheduler.run(() => modelThink(finalPromptText, contextObj), this.priority);
      this.result = typeof raw === 'string' ? raw : (raw && raw.text !== undefined ? String(raw.text) : JSON.stringify(raw));
      this.usage = raw && typeof raw === 'object' && raw.usage ? raw.usage : null;
      this.status = 'done';
    } catch (err) {
      this.status = 'error';
      this.errorText = String(err && err.message || err).slice(0, 1000);
      this.finishedAt = Date.now();
      this.durationMs = this.finishedAt - this.startedAt;
      throw err; // Mnemonica async pipeline wraps error / runs creationError hook per config
    }

    this.finishedAt = Date.now();
    this.durationMs = this.finishedAt - this.startedAt;
    return this; // Mnemonica async rule: must return this
  }

  const RootNeuron = col.define('ThinkingNeuron', neuronConstructHandler, options.typeConfig || {});
  // Child subtype defined on ThinkingNeuron type: invoked via `await parentNeuron.SubNeuron(prompt, opts)`:
  RootNeuron.define('SubNeuron', neuronConstructHandler, options.typeConfig || {});

  // AOP preCreation cross-cut: environment + neighbor + chain facets + budget gate, BEFORE constructor runs.
  // Mutates hookData.args[1] (same args array reference forwarded to constructor by InstanceCreator.runBuild).
  col.registerHook('preCreation', (hookData) => {
    const args = hookData.args || [];
    const prompt = String(args[0] === undefined ? '' : args[0]);
    const rawOpts = args[1] && typeof args[1] === 'object' ? args[1] : {};

    if (budgetGate && !budgetGate(prompt, rawOpts)) {
      throw new Error('Budget gate refused ThinkingNeuron creation in preCreation (AOP cross-cut)');
    }

    const aopContext = Array.isArray(rawOpts.aopContext) ? rawOpts.aopContext.slice() : [];

    // Environment facades:
    for (const ef of environmentFacets) {
      const s = ef(rawOpts, hookData);
      if (s) aopContext.push(String(s));
    }
    // Neighbor facades (other neurons / environment graph):
    for (const nf of neighborFacets) {
      const s = nf(rawOpts, hookData);
      if (s) aopContext.push(String(s));
    }
    // Chain combining in preCreation: read parent instance directly from hookData.existentInstance when set
    // (for `parent.SubNeuron(...)` invocations existentInstance is the parent neuron instance):
    if (rawOpts.includeChain !== false) {
      let parentInst = hookData.existentInstance || null;
      const seen = [];
      let guard = 0;
      while (parentInst && guard++ < 16) {
        if (typeof parentInst.prompt === 'string' && parentInst.result !== undefined) {
          seen.unshift('[chain parent prompt="' + parentInst.prompt.slice(0, 120) + '"] ' + String(parentInst.result));
        }
        const next = (mnem.getProps(parentInst) || {}).__parent__;
        if (!next || next === parentInst) break;
        parentInst = next;
      }
      for (const s of seen) aopContext.push(s);
    }

    const enrichedOpts = Object.assign({}, rawOpts, { aopContext });
    args[1] = enrichedOpts;
  });

  // Per-instance delivery targets kept in a WeakMap so function references never pollute Mnemonica instance fields:
  const deliveryTargets = new WeakMap();

  // postCreation hook: runs AFTER async model Promise resolves -> delivers result to others.
  // 1) Instance subscribers list (result, neuron) => void
  // 2) Per-neuron opts.targets: functions (result, neuron) => void or neighbor neurons with .receive(from, text)
  // 3) Optional opts.mirrorField: a ReplicatedField on a Distributed Mind node (async field publish)
  col.registerHook('postCreation', (hookData) => {
    const inst = hookData.inheritedInstance;
    if (!inst || inst.status !== 'done' || typeof inst.result === 'undefined') return;

    for (const cb of Array.from(subscribers)) {
      try { cb(inst.result, inst); } catch (_) {}
    }

    const t = deliveryTargets.get(inst);
    if (t) {
      if (Array.isArray(t.targets)) {
        for (const target of t.targets) {
          try {
            if (typeof target === 'function') target(inst.result, inst);
            else if (target && typeof target.receive === 'function') target.receive(inst.id || inst.prompt, inst.result);
          } catch (_) {}
        }
      }
      if (t.mirrorField && typeof t.mirrorField.setValue === 'function') {
        Promise.resolve(t.mirrorField.setValue(String(inst.result).slice(0, 30000))).catch(() => {});
      }
    }
  });

  return {
    mnem,
    col,
    RootNeuron,
    scheduler,
    subscribe(cb) {
      subscribers.add(cb);
      return () => subscribers.delete(cb);
    },
    async thinkRoot(prompt, opts) {
      const o = Object.assign({}, opts || {});
      const n = await new RootNeuron(prompt, o);
      return n;
    },
    // Parallel directed swarm: spawn sub-neurons from a parent neuron instance, run concurrently.
    async spawnParallel(parentNeuron, prompts, childOpts = {}) {
      const arr = Array.isArray(prompts) ? prompts : [];
      return Promise.all(arr.map(p => Promise.resolve(parentNeuron.SubNeuron(p, Object.assign({}, childOpts, childOpts.perPromptOpts ? childOpts.perPromptOpts(p) : {})))));
    },
    _deliveryTargets: deliveryTargets
  };
}

module.exports = { createThinkingNeuronSpace, ThinkingScheduler };
