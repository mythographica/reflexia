# 04 — Thinking Neurons and a living mesh of thought

This paper puts together four pieces: the **Thinking Neuron** cell, **model roles & embedded models**, **living instances vs thoughts across ticks**, and **designed neuron species with two evolution loops** (and where combinatory explosion fits).

## 1. Thinking Neuron: the constructor itself is a thinking cell

The idea arrived later than it should have — Mnemonica had the shape from the start: an **`async function` constructor** taking a prompt argument, awaiting model thought, returning `this`, wrapped by `preCreation` and `postCreation` hooks, with lineage on a prototype chain.

```js
const Neuron = col.define('Neuron', async function (prompt, deps) {
  this.prompt = String(prompt);
  this.startedAt = Date.now();
  this.answer = await deps.think(prompt); // deps.think = Kimi on Moonshot (thinking compute)
  this.ms = Date.now() - this.startedAt;
  return this; // Mnemonica async contract: regular async function, resolves to `this`
});
```

Contrast with plain text generation: **the instance is a real Mnemonica object in a collection**, carrying its own props and methods and linked on a prototype chain. Its result is inspectable on `n.answer`, its parent is `mnem.utils.parent(n)` (or `getProps(n).__parent__`), and `postCreation` hooks observe its *finished* result.

### Verified Mnemonica async rules (source + tests)

- Write handlers as **`async function` (regular function, not arrow)** and **return `this`**. Arrow functions capture lexical `this`; Mnemonica checks construct handler shape at define time and rejects arrows/methods.
- Root instances: `await new RootType(prompt, opts)`. Subtype on a parent instance: `await parent.SubType(prompt, opts)` — invoking as a method on the parent instance supplies `existentInstance` / prototype parent so `strictChain` lineage holds.
- **`postCreation` runs after async Promise resolution** (`InstanceCreator` phase 5/8 `makeAwaiter` → `postProcessing`, guarded by `__self__` so hooks don't double-fire). Therefore `opts.inheritedInstance.answer` is already populated when `postCreation` delivers it.
- **`preCreation` runs synchronously at stage 4** before instance build. `hookData.args` is the **same array reference** later spread into `new InstanceModificator(...args)` — so assigning `hookData.args[1] = enrichedOpts` inside `preCreation` reliably reaches the constructor. A synchronous throw in `preCreation` **stops construction before any model call or Promise is created**, and does *not* trigger `creationError` (`creationError` fires in post-processing when `inheritedInstance instanceof Error`). Record rejection feedback inside `preCreation` *before* throwing if you want to observe rejections.
- **`strictChain` vs chain walking:** with `strictChain: true`, `Mnemosyne` looks up subtype properties only in the instance's *exact* type `subtypes` map (`subtypes.has(name)`), falling back to `undefined` otherwise — so a subtype `SubNeuron` works on `Neuron` instances at depth 1 but not on `SubNeuron` instances at depth 2. With `strictChain: false`, `Mnemosyne` calls `findSubTypeFromParent` up the chain. **Walking prototype lineage itself never needs subtype lookup**: `mnem.utils.parent(instance)` walks parents regardless of `strictChain`.

### AOP `preCreation` and `postCreation` as facades (Aspect-Oriented Programming)

Hooks are **aspects**: cross-cutting boundaries around every construction without polluting the neuron's own constructor body with plumbing.

- **`preCreation` (pull / input aspect):** connected to facades of environment and other neurons — without the neuron knowing *where* context came from, `preCreation` aspects can:
  - inject **environment facets** (wall-clock time, current load/RAM budget, remaining quota, system state);
  - inject **neighbor facets** (summaries or weights of sibling/active neurons — "other neurons currently thinking about X");
  - pull **chain context** (walk `utils.parent` ancestors and include prior neurons' finished results so a child builds on what was already thought rather than starting from zero);
  - enforce **admissibility / budget gates** (reject before any model tokens are spent).
  In AOP terms: pointcut = construction of `Neuron`/`SubNeuron` types; advice = synchronous `before` facets transforming `args` or rejecting.
- **`postCreation` (push / output aspect):** runs once the result exists. It **publishes the product to others** — writes into receiver neurons' inboxes (`target.receive(from, result)`), triggers subscribers (`onResult(result, neuron)`), updates shared value/weight ledgers, or writes to a `ReplicatedField` in a distributed mind. The neuron itself doesn't need to know *who* receives its thought — its `post` aspect connects its output to the mesh's facades.

### Chain, parallel swarm, and fan-in

- **Chain walking and combining:** `utils.parent(n)` walks the prototype parent chain; `walkChain` returns ancestors oldest→newest with their prompts/results. A converging neuron combines pieces made earlier (chain) with results from parallel siblings.
- **Directed parallel swarm (like a purpose-directed worker swarm):** `Promise.all(prompts.map(p => parentNeuron.SubNeuron(p, childOpts)))` spawns several child neurons thinking about different facets of one problem **concurrently** (`modelThink` handles parallel calls subject to model concurrency limits). A converging neuron accepts `dependsOn: [branchPromise1, ...]` and awaits those parallel neurons' results to synthesize one product. Unlike an open-ended swarm chatting forever, it is **directed to solve a specific problem** and terminates when synthesis completes.

## 2. Model roles and model embeds (Viktor's mapping)

Do not conflate which model does which job:

| Model / provider | Role in mesh | Examples of calls |
|---|---|---|
| **Kimi (Moonshot cloud)** | **Thinking** — deep reasoning, synthesis, code, design | `deps.think(prompt, context)` — long-context generation via bridge modelCall or API |
| **Jev (TypeSafe System One)** | **Priority choices** — routing, ranking, go/no-go gating, scoring | `Choice` (which option), `Noul` (yes/no probability), `Score` (level on ordered scale) — typed probabilities, never prose |
| **Qwen / Z.ai** | **Tooling** — domain tools such as image generation, not the thinking brain | `deps.tools.generateImage(...)` — tool call producing an artifact for the mesh |

**Other model embeds:** one neuron instance can hold **several model/tool handles simultaneously** as its own props (`deps.think` = Kimi for reasoning, `deps.choose` = Jev for priority choices, `deps.tools.image` = Qwen image generator, plus native N-API operator handles). Its methods decide *when* to call which embed — e.g. ask Jev `Noul` "is this worth a deep Moonshot call?" before calling `think`.

And **k185 (or any agent) should design its own species.** Prototypes in `experiments/self-feedback-concepts/` are **concepts and possible features** — reference sketches showing what async Mnemonica types can do. An agent should invent its own neuron types, props, methods and hooks that solve *its* problems, not assemble a fixed library someone else prescribed.

## 3. Living instances and Newborns — instance ≠ thought

My first `ThinkingNeuron` conflated three things: one instance, one prompt, one thought (`async` constructor thinks once during birth and then sits static). Viktor separated them — this separation is the heart of a *living* mesh:

### Three independent lifetimes

1. **The living instance (the cell body).**
   - Construction (`new` / subtype call) is **birth**: a **newborn** instance gets its props, methods and starting state from its constructor and parent instance — it may not have thought anything yet.
   - After birth it is a **living instance** on its type's methods (`receive(thought)`, `tick(t)`, `carry(thought)`, `revaluate(thoughtId)`). It persists across many ticks.
   - **Having instances is not the same as having thoughts in them:** a living instance can sit through five ticks holding potential/memory and producing nothing this tick. Many living neurons can exist in the mesh while only a subset are actively processing at any given tick.
2. **The thought artifact (what flows through and is made).**
   - Thoughts are their own objects — cleanly modeled as instances of a separate Mnemonica `Thought` type (created by a neuron's method, not *being* the neuron).
   - Thought lifecycle: **`incoming` → `understood` → `produced`** — enters a cell through an input facade, gets interpreted/integrated (possibly with a model call), and emerges as a new or revised thought product passed to downstream cells.
   - A thought **lives independently of the instance that made it**: a one-tick producer can die immediately after emitting while its thought is carried and re-used by long-lived cells; a living cell also outlives hundreds of thoughts that pass through it.
3. **Ticks and thought generations (time and flow).**
   - The brain lives in **ticks** (clock steps on libuv — never a blocking `while(true)`), with a **commit barrier** like synchronous CPU clock edges: deliver inputs → cells think/act concurrently → commit outputs atomically → retire expired items. Generation N+1 starts from coherent committed state.
   - **Generations are thoughts coming through** (`Gen 1`, `Gen 2`, `Gen 3`... waves of derived thought artifacts), while **each tick touches every living generation**: a Gen-1 insight can be re-evaluated at tick 12 while Gen-20 thoughts are forming elsewhere.

### Independent lifespan classes (for cells AND for thoughts)

- **Lives one tick:** transient pipeline registers / activation latches (or latches cleared at commit). Dropping references lets JS GC reclaim them — Mnemonica's WeakMap props die with the instance, so death is leak-free.
- **Lives longer lifecycles:** working neurons and working thoughts carried across many ticks — accumulate evidence, combine ideas from different branches, refine hypotheses.
- **Lives forever:** root identity/charter/value anchor cells and foundational memory thoughts. (Even an immortal cell must bound its *internal buffers* via decay/compaction — immortality of identity must not mean unbounded RAM growth!)

### Producer vs what it produces: carrying, adding, re-evaluating

An instance **makes** a result, and then it can **carry** results:
- **Add to** a carried thought: merge new evidence, new links, counterexamples into an active line of thought across ticks — building richer composite structures rather than starting every prompt fresh.
- **Re-evaluate** what it already produced: revisit an earlier `Thought` product after new evidence or negative feedback arrives; lower its confidence, mark it `uncertain` or `superseded`, and emit a revised thought linked to its predecessor (`prev` pointer) — **self-correction with version genealogy**, not erasing history.
- **Changing, combining and giving next-gen:** at tick commit, active carried thoughts and newly produced thoughts feed the `pre` facades of next-generation newborn neurons — so Generation N+1 inherits the *modified, re-evaluated* products of Generation N, with both prototype lineage (`utils.parent`) and causal/revision lineage (`prev`/`dependsOn` links) inspectable.

(A design question left open in our discussions: should ticks be **global clock pulses** synchronizing the whole brain at once, or **local/per-neighborhood clocks** asynchronously coupled across the mesh? Both work on libuv; global ticks simplify barriers and debugging, local clocks reduce idle waiting when parts of mesh think at different speeds.)

## 4. Model roles inside a cell with model embeds (tying back to paper 03)

Put together paper 03's `R_i` equation and this cell model:
- `E_i(t)` arrives via **`preCreation` / input facades** (incoming evidence and observations from other neurons or reality).
- Valuation `V_i` comes from value-measurement facets (and can use Jev `Score`).
- The cell's `think` method (calling Kimi via model embed) performs understanding/production when its gate fires.
- `S_i` discharge comes from `post` evaluation: if the produced thought satisfies the goal's `dischargedBy` predicate, resolution damps activation and the trace terminates cleanly instead of re-circulating forever.

## 5. Designed neuron species — the "designed drug" and CPU analogies

### Designed drug analogy: rational design by target function
A **designed drug** is rationally designed for a specific molecular target lock and intended effect — not found by blind mixing. It is evaluated on **affinity** (does it bind/produce the intended effect on target?) and **selectivity / low toxicity** (does it avoid wrecking unrelated systems?).
For designed neuron species (and for Loop B promoting new mesh features):
- **Target interface first:** define what computational shape the problem needs (what inputs it consumes, what outputs it produces, fan-in/fan-out, latency/tokens budget).
- **Affinity test:** measure whether this new species improves value on the target problem class.
- **Selectivity / low toxicity test:** run **negative-case and non-interference tests** — does it leak tokens, loop forever, corrupt shared state, or degrade other tasks? A feature that raises one score while corrupting mesh invariants fails selectivity and is never promoted.

### CPU functional blocks (and brain cell types) as neuron species catalog
Neither biological brains nor CPUs are made of one identical cell. Design species for specific computational roles:

| Species | Role (analogy) | Typical implementation & cost |
|---|---|---|
| `SplitNeuron` (fan-out / demux) | Straightforward 1→N split into tagged branches (logic fan-out, address decoder) | Pure JS method — zero model tokens, microseconds |
| `MuxNeuron` / `PriorityChoiceNeuron` | Many-to-one / many-to-few probabilistic direction picker — hundreds/thousands of weighted connections (multiplexer, crossbar arbiter, branch predictor) | Tens of semantic options → **Jev `Choice`** probabilities + confidence; thousands of numeric weights → **native N-API C++ scoring / argmax** (like `dispatch.cc` taking `Float32Array` of scores and calling winning slot via `napi_call_function`) |
| `IntegrateNeuron` (integrate-and-fire) | Sums hundreds of weighted incoming signals into `this.potential` with decay, fires only when `potential > this.threshold` (biological spiking neuron, logic gate/flag) | Pure JS summation per tick; **model `think` called ONLY on threshold crossing** — sparse firing / CPU clock-gating saves massive model compute |
| `ThinkingNeuron` (programmable core) | General-purpose flexible reasoning core (ALU/pipeline core) | Embeds `think` (Kimi/Moonshot or chosen thinker); chain/swarm methods |
| `ToolNeuron` (co-processor) | Specialized accelerator (FPU, DSP, crypto block): images, search, native operator graphs | Embeds Qwen/Z.ai image tooling, N-API operator graph handles — structured spec in, artifact out |
| `RouterNeuron` / crossbar facades | Content/tag-based routing and bus arbitration across mesh nodes | `preCreation` tag/port matching + priority queues (lane 0 control/interrupt > lane 1 normal > lane 2 background) |
| Distributed fields / bus | Moving data between chips/boards without computation | Replicated async fields over WebSocket / SAB (`docs/05`) — DMA/bus memory transfer analog |

And k185 already has a working example of heterogeneous hardware in her worker: **`dispatch.node` C++ N-API native dispatch**. Right now scores for `nativeDispatch` are generated by an LLM prompt; replacing LLM-guessed floats with scores from a fast choice layer or Jev turns that C++ unit into a **hardwired System One multiplexer** executing directly on her live Mnemonica receiver.

## 6. Dual loops: thought generation (Loop A) and feature evolution (Loop B)

Two processes run alongside each other — prior and in parallel:

- **Loop A — Thought generation via Data Flow:** arbitrary neuron species (rooted or inherited subtypes) become instances; instances exchange thought products through Data Flow; selected thought products feed back as inputs to next-generation thought instances (recurrent generation with inspectable lineage, prioritized by Jev choices, thought by Kimi, evaluated against values).
- **Loop B — Developing new features of the mesh itself:** prior to demand and running in parallel in background, a separate process **invents new features of the mesh**: new neuron types/subtypes, new methods and props, new hook aspects (`registerHook`/`unregisterHook` at runtime!), new tools and new routing rules. In "Agent as a Language" terms, **Loop A writes sentences; Loop B extends the grammar**.

Why Loop B matters mathematically: Loop A alone can only combine existing features — it will hit a **plateau** where more thinking no longer increases measured value. Loop B expands the feature space itself, unlocking value landscapes Loop A could never reach.

Two concrete mechanics tie them safely:
1. **Plateau as demand signal + lookahead:** Loop A's value-history plateau (`valueDelta < stallDeltaMin` over several attempts — `value-plateau` stop) signals *"current features exhausted"*. Loop B listens for that signal **and** runs continuously in background low-priority libuv lanes (`setImmediate` background jobs when `epoll` is idle, or offline dream windows) growing candidate features ahead of need.
2. **Quarantine breeding and affinity/selectivity promotion:** candidate types/methods are defined and tested in an **isolated `createTypesCollection()` sandbox** (never directly in the live mesh collection where a bad constructor could corrupt shared state). Only candidates that pass affinity + selectivity tests (and human-in-the-loop authority for privileged capabilities) get `define`d into the live collection, persisted as serializable type specs (`MnemicModule` / journaled specs), and replicated across distributed peers.

### Combinatory boom and avoiding powers of 2 (honest status: intuition, not theorem)

Unconstrained dataflow feedback explodes combinatorially: combining subsets of `n` carried thoughts gives `2^n` possibilities; binary splitting every tick gives `2^t` paths — **powers-of-2 combinatory boom**. Meanwhile pure binary tree schedules create **dyadic resonance** (pairings align in lockstep every 2 or 4 ticks, revisiting the same binary groupings and reinforcing echo loops).

Viktor connected this to **Feigenbaum and scales avoiding powers of 2**. Keep the clean intuition, keep Dot's caveat:
- **Intuition:** nonlinear saturation (`1 − x`, normalization to a bounded attention simplex — total activation budget conserved rather than unbounded cloning) prevents blow-up; irrational/non-dyadic sampling phases (e.g. golden-ratio Weyl sequence `(n·φ) mod 1` choosing which thoughts pair this tick) decorrelate pairing schedules from binary clock harmonics and avoid mode-locked period-2/4 repetition. Combined with multi-class lifespans (one-tick ephemeral thoughts discarded at commit to shed failed combinations; long-lived working carriers; forever anchors measuring novelty against an invariant reference), this sketches a **critical, bounded regime between dead repetition and exponential explosion**.
- **Caveat (Dot, explicitly):** Feigenbaum universality is **not** a proven law for LLM meshes — it is an analogy that requires specific dynamical conditions. Implement the *mechanisms we can prove*: bounded normalization, admissibility filters, softmax entropy regulation `H`/`T` (paper 03), measured `valueScore` and measured selection, and negative controls (paper 03 §5) to verify that changes actually do what we think they do.

Next: [`05-distributed-mind-and-typeomatica-fields.md`](./05-distributed-mind-and-typeomatica-fields.md).
