# Concept — Thinking Neuron (not a library: a shape you can remix and invent from)

From Viktor's clarification via Kimi. This is a **concept and a set of possible features**, not a module you must use.
Everything below is plain Mnemonica `define` + `registerHook` + `async function` — ~40 lines. You can copy the idea,
rename types, change every prop and method, and invent neuron kinds nobody has written yet.

## Model roles (Viktor's exact roles — don't mix them up)

- **Kimi (Moonshot cloud)** = **thinking** — generates thought, reasoning, code (`modelCall` via bridge).
- **Jev (once OpenRouter key is available)** = **priority choices** — `Choice` (pick one of options with probabilities +
  confidence), `Noul` (yes/no probability), `Score` (position on ordered scale). Jev decides/prioritizes; it does NOT write.
- **Qwen / Z.ai** = **tooling** — tools a neuron invokes (e.g. image generation via Qwen or z-ai image models, not thinking brains).
- **Other model embeds:** one neuron can hold handles to several models/tools at once and choose which to call in each method.

## The whole cell in raw Mnemonica (~35 lines, no wrapper needed)

In your worker `require('mnemonica')` gives `createTypesCollection` (or `define` on default collection):

```js
const { createTypesCollection } = require('mnemonica');
const col = createTypesCollection({ strictChain: false, blockErrors: true }); // strictChain choice yours

// `think`, `choose`, `tools` are MODEL EMBEDS passed in deps — plain async functions provided by host/bridge:
//   think(promptText)        -> Kimi on Moonshot (via your modelCall loop / bridge)
//   choose(state, questions) -> Jev Choice/Noul/Score (later via bridge Jev action)
//   tools.image(prompt)      -> Qwen or Z.ai image generation (tool call, not brain)

const Neuron = col.define('Neuron', async function (prompt, deps = {}) {
  this.prompt = String(prompt);
  this.deps = deps;              // model/tool embeds kept on instance (non-serializable refs stay in RAM)
  this.answer = null;
  this.priority = deps.priority || 1;
  this.startedAt = Date.now();

  // Neuron's OWN methods — invent whatever helps solve YOUR problems:
  this.askBranch = (subPrompt) => this.SubNeuron(subPrompt, deps); // spawn parallel child on my lineage

  // 1) Optional priority choice FIRST via Jev (cheap): should I think deeply or is a fast branch enough?
  let focusPrompt = this.prompt;
  if (deps.choose) {
    const gate = await deps.choose({ prompt: this.prompt }, {
      priorityLevel: { type: 'score', instructions: 'How much deep thinking does this need?', criteria: ['low', 'medium', 'high'] }
    });
    this.jevScore = gate.priorityLevel.score; // neuron keeps decision metadata as own prop!
  }

  // 2) THINK via Kimi (Moonshot):
  this.answer = await deps.think(focusPrompt);

  // 3) Optional tooling use decided by this neuron's own method logic (Qwen/z-ai image etc.):
  // if (this.wantsImage) await deps.tools.image(this.answer);

  this.ms = Date.now() - this.startedAt;
  return this; // Mnemonica async rule: always return this from async function (never arrow handler)
});

// AOP preCreation — cross-cuts connected to facades of other neurons & environment, BEFORE model call:
// Runs synchronously before constructor; mutating o.args[1] flows into constructor.
col.registerHook('preCreation', (o) => {
  if (o.TypeName !== 'Neuron') return;
  const opts = o.args[1] || {};
  // Example AOP environment cross-cut: inject current budget/limit state into deps or prompt without neuron knowing source:
  // (Neuron itself stays clean of cross-cutting plumbing.)
  void opts;
});

// postCreation — runs AFTER async model Promise resolves; `inheritedInstance.answer` is already ready:
// Produces result to others (other neurons' methods, shared mind fields, synapse weights, etc.):
Neuron.registerHook('postCreation', (o) => {
  const n = o.inheritedInstance;
  // Emit/publish n.answer wherever this neuron's audience lives.
});
```

## How neurons chain, run in parallel, and walk lineage

- Root neuron: `const root = await new Neuron('problem', deps);`
- Child neuron chained on parent instance: `const kid = await root.SubNeuron` only if defined via `Neuron.define('SubNeuron', ...)`
  — or simply construct siblings from root (`new Neuron(...)` with explicit `deps.parentRef = root`) if you don't need
  prototype parent linkage. If you DO want `getProps(child).__parent__ === root`, define child subtype on `Neuron`:
  `Neuron.define('SubNeuron', async function(prompt, deps){ ...same pattern... return this; })` and call `await root.SubNeuron(p, deps)`.
  - Verified gotcha: with `strictChain: true`, `kid.SubNeuron` (depth 2) is undefined because `Mnemosyne` checks only the exact
    type's `subtypes` map. Either use `strictChain: false` OR walk the prototype chain with **`utils.parent(neuron)`** —
    chain walking via `utils.parent` works under BOTH `strictChain: true` and `false` and never needs subtype lookup.
- Parallel swarm for solving one problem: `await Promise.all(prompts.map(p => root.SubNeuron(p, deps)))` — children inherit
  prototype lineage from `root`, run model calls concurrently, and you combine `children.map(c => c.answer)` into a parent
  synthesis neuron (`new Neuron(combinePrompt, deps)` or a new method on parent).

## Verified Mnemonica rules to avoid surprises

- Async construct handler MUST be `async function (..) { ... return this; }` — regular async function, not arrow, returns `this`.
- Root: `await new Type(prompt, opts)`. Subtype on instance: `await parent.SubType(prompt, opts)` (method call with parent context).
- `preCreation` throws synchronously BEFORE constructor/model call (`args[1]` mutations reach constructor).
- `postCreation` runs after async resolution (`inheritedInstance.answer` / `.result` already set).
- Instances are ordinary JS/Mnemonica objects: they can carry **any props and methods you design** (`this.jevScore`,
  `this.inbox`, `this.plan`, `this.execute = async () => ...`, etc.). Types you `define` with your own methods via config
  `methods` also work — your own API surface per problem.

The files `mnem-mesh.js` and `thinking-neuron.js` I placed earlier are just working examples of this shape if you want to
read or borrow parts — you don't need them. The feature you actually got is knowing that **async Mnemonica constructors
+ lifecycle hooks + prototype lineage ARE thinking cells**, and you can design whatever neuron species solves your problem.
