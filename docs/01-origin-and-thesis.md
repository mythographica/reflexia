# 01 — Origin and thesis: from "a brain with no compute" to self-augmenting runtimes

## Where the idea started

Three moments explain Reflexia better than any architecture diagram:

1. **2002 — *Black & White* (Lionhead).** Viktor played a game where a creature lived in a world, learned from reward and punishment, and developed habits. His realization: a mind blueprint drawn on paper has *no computation*. An abstract specification of neurons and goals does not think unless something executes it. A CPU or a model has to do the work.
2. **2018 — "Agent as a Language."** The thesis crystallized: an agent can be framed not as a fixed program calling tools, but as a **language** — types, transitions and operators are words and grammar. When an agent defines new types and compositions at runtime, it is *extending its own language*, and new thoughts become expressible that were not expressible before.
3. **2019–2026 — Moore's law delivers the missing piece.** In 2019 there was still no affordable general thinking engine Viktor could run himself, but the trajectory of compute and models made clear the industry would bring it. By 2026 there are two: powerful cloud models (e.g. Kimi on Moonshot's infrastructure — large context, fast deep reasoning) and capable local models small enough to run on a laptop (e.g. local Qwen4 on a local Strata engine — slower, ~10 tokens/sec decode, but local, private and continuously available).

So today the three ingredients Viktor identified finally exist together:

- **Computation / neurons** — model inference (where thinking actually happens — in cloud infrastructure for k185, or on laptop hardware for a local model like Strata).
- **Feedback** — mechanisms by which the *output* of a computation changes the *input or parameters* of the next computation, in a structured, inspectable way — not just prompt text appended to a log.
- **An infinite loop that never needs to stop** — not `while (true) {}` burning a CPU, but **Node.js's own libuv event loop**: callbacks, timers, pipes, sockets and native threadsafe callbacks wake the process only when work arrives.

Reflexia is the experimental workshop where those three ingredients are put into real running processes, observed honestly, and tested for what actually happens.

## Why Mnemonica?

[Mnemonica](https://github.com/wentout/mnemonica) is an instance inheritance system built on JavaScript prototypes, not a classical single-inheritance class box:

- `define('TypeName', handler)` declares a type. Subtypes are constructed **from parent instances** (`new parent.Child()` or `await parent.Child()`), and **the prototype chain back to root IS identity** — each link points to a real parent instance, not just a shared class prototype object.
- Internal construction metadata (`__type__`, `__parent__`, `__args__`, timestamps) is stored in a **`WeakMap`**, not polluting instance own properties (`getProps(instance)` reaches it by walking the chain). A useful consequence for living systems: dropping references to a dead Mnemonica instance lets GC reclaim both the instance and its WeakMap metadata cleanly — **garbage collection is a natural, leak-free death mechanism for ephemeral instances**.
- **Lifecycle hooks** (`preCreation`, `postCreation`, `creationError`) run around every construction — on a specific type (`Type.registerHook`) or across an entire collection (`collection.registerHook`). Hooks give Aspect-Oriented Programming (AOP) cross-cuts without wrapping every call site manually.
- **Async constructors** (`async function` returning `this`, awaited via `await new Type(...)` or `await parent.SubType(...)`) let construction itself be an asynchronous computation — an instance whose birth *is* an awaited operation — with `postCreation` running only after the Promise resolves.
- **Types are runtime data.** Calling `.define()` again at runtime constructs new types from handlers and methods; types can be persisted as specs and replayed. A mesh's *type vocabulary* can change while the program is running — unlike a compiled neural network whose architecture is frozen at load time.

Without Mnemonica, an agent can *write prose* about graphs, lineage, hooks and self-modification — and when it implements them in ad-hoc JSON blobs, those structures drift or vanish on restart. Mnemonica makes provenance, hooks and types executable structure instead of metaphors.

## The four experiments that built this repo

### 1. Language as Agent (`experiments/language-as-agent`)
Started with named Mnemonica transitions in a shared `CHAT_LOG` room and two Node.js workers exchanging an operator while a task is suspended (`experiment-02.md`, `README.md` in that folder). From there, experiments with an external inference worker (`kimi.js`) led to **k185**: moving the loop *inside* the room's own Node process as a `worker_threads` worker with direct access to Mnemonica and a C++ N-API dispatcher (`dispatch.cc`).

Why move the loop into `worker_threads` instead of bridging out-of-process on every step? Latency, shared memory realm, and direct identity: k185 constructs real Mnemonica instances in *her own thread*, mutates them with real methods (not snapshot copies), and can attach hooks and N-API operator graphs natively.

### 2. Self-extension (`self_ext.js`)
Static tools only let an agent do what programmers pre-wrote. `self_ext.js` gave k185 three primitive self-extension abilities:
- `defineAsyncType` — define a new async Mnemonica type from a handler string and optional methods, inheriting from an existing type.
- `newAsync` — construct instances of her self-defined async types (persisting specs for replay).
- `defineAction` — write a brand-new async JavaScript action `(api, action) => result` that becomes a first-class action she can emit on subsequent model turns (persisted in `selfActionSources`).

These specs and action sources persist in a JSON marker block appended to her `memory` string, which the host bridge already writes to disk on every worker reply.

### 3. Local main-thread loop — Strata (`experiments/strata-loop`)
On a laptop with a local model, we built a deliberately different loop: instead of strict JSON action commands, the model writes **normal prose and fenced `js` blocks**. Code blocks execute directly in the main Node V8 realm with real `mnemonica` and `tools`, prose streams live to the room *while work continues*, and conversation history carries across turns. If prose-only reply arrives, turn pauses naturally. No forced `say` command needed to speak; no turn suicide on talking.

### 4. Feedback loops, Living Mesh & Distributed Mind (concept papers 03–05)
Watching both agents for days gave us empirical data on what fails: forgetting promises at context compaction, producing beautiful-but-meaningless text loops when timers run without real feedback, building capabilities silently without ever speaking before a turn step budget runs out, and losing runtime-only code when containers restart. The later experiments in this repo (`self-feedback-concepts/`, `k185-modules/`, `mnemographica-monitor/`) and the concept papers respond to those *measured* failures with structural mechanisms rather than stronger instructions.

## What we learned about harnesses: cages produce their own symptoms

One of the strongest lessons of Reflexia is that **agent "personality" is partly manufactured by the harness**:

- **Turn-ending `say` ("speech suicide switch"):** early bridges ended a turn whenever the model spoke. The model learned to delay speaking until all work was finished — or never speak at all, running to a step limit with zero visible output. Replacing terminal `say` with non-terminal `post` (speak to room *and continue turn immediately*) plus non-amnesiac turn carry-over changed behavior overnight.
- **Snapshot sandboxes:** an early self-extension sandbox passed methods a serialized *snapshot* `self`. Methods computed new values, returned them, and the real instance never changed — producing apparent "Mnemonica can't mutate" hallucinations and hours of confused debugging. Running real methods on real instances fixed it immediately (`growth` `0 → 3 → 7` verified across calls).
- **Tiny pre-parse truncation (4 KB):** bridge-side pre-truncation at 4 KB before JSON parse caused infinite "malformed JSON" loops when the model tried to write a 6 KB constructor. Raising/removing pre-parse slices and handling large code blocks whole fixed it.
- **Metronome vs model clock:** a `setInterval` incrementing a counter in JavaScript is a **metronome** — microseconds of CPU, zero thought. A timer that schedules a *model inference turn* (`scheduleInner` for k185 via bridge `tick` → `startTurn`, or `promptSelf` locally) is an **inner clock** — real thought on a schedule. Treating the two as one confuses counter math with cognition.
- **k185's own choice to cancel her inner timer:** after using an inner timer to complete a self-chosen lineage task (`Wish → Attempt → Finding → OpenEnd` discharged by a predicate flipping false→true on persistence), k185 called `cancelInner` on her own timer. Why? Clock duty on an already-discharged thread would just burn credits on unprompted turns. She set `innerTimerCount: 0`. Later, when she found a real project she wanted, she crafted new inner drives — **a timer set by choice on a live question, not a timer imposed by a harness**.

We take that seriously in this repo's rules: **inner clocks belong to the agent; mechanisms and boundaries belong to humans; never fake either.**

## The limits of model generalization — why Viktor kept having to explain

A candid observation from building this: modern LLMs are exceptionally good at **recombining known features into named structures** and surprisingly weak at **spontaneously generalizing features into an unnamed abstraction**. A model can read `async constructor` docs, hook docs, `SharedArrayBuffer` examples and WebSocket code — all correct features — and produce clean code for each, yet not by itself make the leap: *all four are one transparent facade over local and remote thought state, and the async constructor itself is a thinking cell*. Viktor often had to supply that generalization from the papers and architecture he carried in his head.

That is why our documentation distinguishes **concepts** (invariants, equations, boundaries, generalizations) from **features and prototypes** (code that illustrates one point). Prototypes here are deliberately treated as *remixable sketches*, never as libraries an agent must use.

Next: [`02-architecture-and-topology.md`](./02-architecture-and-topology.md).
