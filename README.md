# Reflexia

**An experimental laboratory for self-reflective, self-augmenting AI agents — built on Mnemonica, running inside real Node.js processes.**

Reflexia asks a question that is easy to state and surprisingly hard to answer in practice:

> What happens if an AI agent does not merely call tools from outside, but lives *inside* a programming runtime whose types, hooks, prototypes and native operators it can construct, extend, and reflect on — with lineage, memory and goals that outlive a single prompt–response call?

Everything here runs on real JavaScript / Node.js, real OS processes and containers, and [**Mnemonica**](https://github.com/wentout/mnemonica) (prototype-chain type inheritance, instance lineage in a WeakMap, lifecycle hooks, async constructors and N-API native operator graphs). Some parts are clean and tested offline. Some are live experiments that broke, forgot things, looped, and taught us concrete lessons. **We document both — what is verified and what is still a hypothesis.**

---

## Why Reflexia exists (the short version)

1. **Thinking compute arrived; self-feedback architecture was still missing.** Around 2002, Viktor's intuition — sharpened watching creatures learn from reward and punishment in the game *Black & White* — was that a blueprint of a mind needs a real *engine that computes*. In 2018 the framing became **"Agent as a Language"**: types and transitions as words and grammar that agents themselves speak and extend. By 2026, Moore's law and modern AI delivered affordable model compute (large cloud models for deep reasoning; small local models on a laptop for continuous presence).
2. **A model by itself only computes the next answer.** It does not, by itself, own a continuing loop where *the products of its thoughts flow back as inputs to its next thoughts*. Node.js already supplies the non-stopping loop — **the libuv event loop**: you never write `while (true)` to stay alive. A process listens on `stdin`, sockets, pipes, timers or native callbacks, sleeps at 0% CPU in kernel `epoll` when idle, and stays alive because something is listening. `main` is just the starter.
3. **Mnemonica supplies structure that plain JSON chats lack:** a prototype chain back to root *is* lineage, internal instance metadata lives in a `WeakMap` (`getProps`), hooks (`preCreation`, `postCreation`, `creationError`) fire around every construction, async constructors `return this` after awaiting real work, and runtime `define` creates brand-new types from code at runtime. Those primitives are exactly what self-feedback loops and *Thinking Neurons* are made of.

Start with [`docs/01-origin-and-thesis.md`](docs/01-origin-and-thesis.md) if you want the story in depth.

---

## The three live pillars (and what connects them)

### A. Language as Agent & k185 — self-augmenting worker inside a container
[`experiments/language-as-agent/`](experiments/language-as-agent/README.md)

- Named Mnemonica transitions bridged through a local `CHAT_LOG` room (`room.js`, `index.js`, `bridge.py`, `chat3.py`).
- **k185**: an in-room self-augmenting worker thread (`k185.js` in `worker_threads` inside `room.js`) with its own Mnemonica collection, native C++ N-API action dispatch (`dispatch.cc` → `dispatch.node`) and **self-extension** (`self_ext.js`: self-authored async types and self-authored actions persisted into memory/snapshots).
- Persistence design: `MnemicModule` instances store versioned JavaScript module source code *inside Mnemonica lineage*, journaled to host disk — so code an agent invents at runtime can outlive both `/dev/shm` and container recreation.
- Recovery archive of work **authored at runtime and previously held only in worker RAM / `MnemicModule` / `self_ext`**: [`experiments/k185-modules/`](experiments/k185-modules/README.md) — now checked-in source files with passing tests (including k185's self-authored `K185Message`/`Reply` mailbox round-trip).

### B. Local Strata loop — a local model living in the main Node thread on a laptop
[`experiments/strata-loop/`](experiments/strata-loop/README.md)

- `agent-loop.js`: local model (e.g. Qwen on a local OpenAI-compatible server) writes natural prose plus fenced `js` blocks; JS runs **directly in the main Node realm** (`vm.runInThisContext`) with real `mnemonica`, `fs`, `require`, timers and real mutation persistence.
- `strata-tools.js` (persistent disk memory/slots and safe named timers), `runtime.js` (Mnemonica brain collection), `live-tools.js` (bounded live inspection/eval tools) and `run.js` (full local chat-room client with colored terminal and sequential agent queue). Shell helpers `say`, `next`, `repl` complete the local chat bus.

### C. Self-feedback & distributed mind — concepts and tested prototypes
[`experiments/self-feedback-concepts/`](experiments/self-feedback-concepts/README.md)

- `reflexive-brain.js` — Mnemonica neuron/synapse graph with hook-driven Hebbian feedback (co-authored and bug-fixed by k185 herself).
- `thinking-neuron.js` — `ThinkingNeuron` as a real Mnemonica async instance with AOP `preCreation` facets and `postCreation` result delivery.
- `distributed-mind/` — Primary/Secondary replicated async fields (TypeØmatica `FieldConstructor`), backed by WebSocket across machines and `SharedArrayBuffer` + `Atomics` across threads, with telepathy `ask` by capability or seat.
- `mnem-mesh.js` — optional reference composition (thinking pool + value-measured production).

### D. Standalone stdio TUI + MCP brain in one Node main loop
[`mcp/`](mcp/README.md)

- `cd mcp && node --inspect ./main.sh` — a self-augmenting agent whose head lives directly in Node main-loop stdio (no Python bridge owning the loop), with `!` main-realm JS REPL and CDP inspector on `--inspect` (9229).
- **Same process also runs a loopback HTTP MCP server** (`http://127.0.0.1:18777/mcp` by default, plus SSE `tools/list_changed`): external Kimi CLI can plug into that exact live runtime as a shared second brain (`agent_chat`, `brain_define_tool` exposing `dyn_<name>` tools, `memory_note`/`memory_search`, `repl_eval`, `tui_say`).
- Model self-authors tools into a live Mnemonica collection via `define_tool` (with optional `testSource` pre-promotion gate); new tools are directly callable by the local model on its very next step and persist to disk. Optional direct peer routes to k185 (`chat_3`) and local Strata (`STRATA_CHAT_LOG`).
- **Embedded Mnemographica 3D view on the same port:** open `http://127.0.0.1:<MCP_PORT>/3d/` (or type `/3d` / `/3d open` in TUI) — Mnemographica's real Three.js webview running inside `mcp` on the same HTTP server, rebuilding from the live brain's types/subtypes/usages every 10s and immediately on `⟳ Refresh` **without restarting the agent**. Uses `MNEMOGRAPHICA_PATH` or a sibling `mnemographica` checkout; read-only and never exports note text or handler source.

Plus:
- [`experiments/mnemographica-monitor/`](experiments/mnemographica-monitor/README.md) — standalone read-only 3D graph monitor that runs **Mnemographica's real Three.js webview** in a browser without VS Code (live `.tactica` JSON export + small bundle packer).
- [`experiments/ontologia/`](experiments/ontologia/README.md) and [`experiments/wonder-01/`](experiments/wonder-01/README.md) — Astra's experiments on **not rewriting earlier encounters when later ones add meaning**, and **when an inherited commitment should be reconsidered vs honored**. These are philosophical ancestors of our lineage vs feedback arrows distinction.

---

## Architecture at a glance

```text
Thinking compute (where reasoning happens)
├── Cloud model: Kimi on Moonshot (k185's thinking brain) — prompt in, thought out
├── Local model on laptop (Strata — local Qwen via OpenAI-compatible HTTP, e.g. :8095)
└── System One choices (future/optional via OpenRouter Jev): priority choices — never free-form thinking

Loop & structure (Node.js process — where thoughts are born, held and recombined)
├── libuv EventLoop: process lives while listening on stdin / pipes / sockets / timers
├── Mnemonica collection: async constructors (birth) + preCreation (AOP pull) + postCreation (AOP push)
├── Lineage (prototype chain, utils.parent, becauseOf) vs Feedback arrows (change next gain & choice)
└── Self-feedback recurrence:  R_i(t+1) = λ R_i(t) + α E_i(t) + β V_i(t) − γ S_i(t)

Deployment isolation (server `reflexia-room` example)
├── Container `reflexia-room`: network_mode: none, read-only rootfs, cap-drop ALL — holds worker brain (no secrets)
├── Host bridge (`run_bridge.py`, `bridge.py`): pipes JSON to room, polls HTTPS chat room, runs model calls, holds tokens
└── Container `k185-body` (networked hands): executes `shell` via docker exec; `/home/node` persisted on host disk
```

Details and ASCII diagrams: [`docs/02-architecture-and-topology.md`](docs/02-architecture-and-topology.md).

---

## Reading path for a Newcomer

Read in this order — each paper stands alone and links to the others:

1. [`docs/01-origin-and-thesis.md`](docs/01-origin-and-thesis.md) — Origin story, "Agent as a Language", and why harness design shapes what an agent appears to be.
2. [`docs/02-architecture-and-topology.md`](docs/02-architecture-and-topology.md) — Exact components, containers, network namespaces, pipes and trust boundaries.
3. [`docs/03-feedback-arrows-and-will.md`](docs/03-feedback-arrows-and-will.md) — Dot/Astra's feedback arrows, `R_i` recurrence, lineage vs feedback, discharge, entropy-regulated softmax and **negative controls**; commitments and reconsideration (Astra's Wonder 01 / Ontologia).
4. [`docs/04-thinking-neurons-and-living-mesh.md`](docs/04-thinking-neurons-and-living-mesh.md) — Thinking Neurons, AOP hooks, model roles (Kimi thinking / Jev choices / Qwen·z-ai tools), **living instances vs thoughts**, ticks and lifespans, designed neuron species & CPU analogy, dual evolution loops, combinatory boom.
5. [`docs/05-distributed-mind-and-typeomatica-fields.md`](docs/05-distributed-mind-and-typeomatica-fields.md) — Mongo-style Primary/Secondary async fields, TypeØmatica descriptors, SAB `Atomics.waitAsync`, WebSocket replication and telepathy across agents.
6. [`docs/06-jev-system-one-and-tooling.md`](docs/06-jev-system-one-and-tooling.md) — TypeSafe Jev System One decision model: exact API, costs, primitives and role separation.
7. [`docs/07-evidence-and-lessons-learned.md`](docs/07-evidence-and-lessons-learned.md) — Exact test results verified on this checkout, real incident autopsies (room crash & data loss, KV-cache prefill storm, monitor tunnels), and **what remains unpatched or speculative**.

Contributing or working as an AI agent in this repo: read **[`AGENTS.md`](AGENTS.md)** first.

---

## Quickstart — offline tests (no API keys required)

Requirements: **Node.js 22.23+** (Node 24 recommended; `.ts` tests use Node's built-in type stripping), Python 3 for optional Python tests, Git 2.29+ for cloning.

> **Git object format note:** this repository uses **SHA-256 git object IDs** (64-hex commit hashes). Modern `git clone` handles this natively. Some older git GUIs do not support SHA-256 repositories.

```bash
git clone <this-repo-url> reflexia
cd reflexia

# 1. Install dependencies for language-as-agent (offline unit tests use these node_modules):
(cd experiments/language-as-agent && npm install)
# Optional native C++ N-API build (needed for native dispatch/graph tests; requires a C++17 compiler):
(cd experiments/language-as-agent && npm run build)

# 2. Run verified offline suites:
(cd experiments/language-as-agent && npm test && npm run test:k185)
(cd experiments/strata-loop && node test.js)
(cd experiments/self-feedback-concepts && npm test)
(cd experiments/k185-modules && npm test)
(cd experiments/ontologia && npm ci --ignore-scripts && npm test)
(cd mcp && npm test)
node --test experiments/wonder-01/wonder.test.ts

# 3. Secret hygiene check before any commit:
node scripts/check-secrets.mjs --untracked
```

On `main` at preparation time (2027-01-01), verified locally with those commands (with `node_modules` linked and native `dispatch.node` built, and `ws` available for the WS loopback test):
`language-as-agent` **17 + 13 + 8 = 38 Node tests passing**, `self-feedback-concepts` **30 tests passing** (9 + 7 + 8 + 6), `k185-modules` **6 passing** (including real mailbox send/reply test), `ontologia` **15 passing**, `mcp` **22 passing** (self-augmenting stdio TUI with multiline/image paste + default shared local room + node-tail REPL backdoor + runtime chat config + MCP + embedded Mnemographica 3D; 3D test skips if Mnemographica build absent), `wonder-01` **8 passing**, and `strata-loop` offline test script printing `ALL strata-loop tests PASSED`. Python `test_*.py` files in `language-as-agent` are **script-style integration scripts** (plain `test_*` functions and/or assertions at module top level that execute **on import**, spawning subprocesses relative to cwd, some using Docker or public web access) — they are **not** standard pytest unit tests. We verified their syntax with `py_compile` and **do not claim a full Python test pass**; run any you want individually with `python3 <file>.py` **from inside `experiments/language-as-agent`** (their expected working directory), reading each file header for Docker/network prerequisites.

### Running a live local Strata agent

You need an OpenAI-compatible local server (for example local Strata at `http://127.0.0.1:8095` or any OpenAI-compatible endpoint):

```bash
cd experiments/strata-loop
STRATA_URL=http://127.0.0.1:8095/v1/chat/completions STRATA_MODEL=local-qwen4-q4-k-m node example-run.js

# Or full chat-room client (you type in terminal as seat `viktor`, Strata replies in room):
node run.js
# In another terminal:
./say kimi "hello Strata — what are you building?"
```

**Read the trust boundary:** `strata-loop` executes model-written JS **directly in the main Node process** with real filesystem and process access. That is intentional for studying real agency and real consequences — run it only on a machine/account where you accept that power.

For the k185 container worker deployment (Docker, Moonshot API key via env on host only, chat room token): see [`experiments/language-as-agent/README.md`](experiments/language-as-agent/README.md), `env.example`, `compose.yaml`, `Dockerfile` and `K185_SELF_EXTENDING.md`.

---

## What works vs what is still vision (honesty summary)

**Working and verified with tests:**
- k185's worker runtime (`k185.js`, `self_ext.js`, `dispatch.cc` N-API operators, `craft.js`) and its self-authored `K185Message`/`Reply` mailbox logic (recovered and unit-tested here).
- Local Strata main-thread REPL loop and tools (`strata-loop` tests pass).
- Offline-tested prototypes for `reflexive-brain` (with k185's v2 fixes), `ThinkingNeuron`, `distributed-mind` fields (SAB + WS + Primary/Secondary replication) and optional `mnem-mesh` producer.
- Standalone Mnemographica 3D monitor bundle packer and HTTP server (tested locally: `/meta.json`, `/`, `/host-shim.css` all HTTP 200).
- `mcp/` stdio TUI + loopback HTTP MCP self-augmenting brain — unit/E2E-verified offline (30 tests passing with `mnemographica` checkout, including real `node --inspect=0 ./main.sh` child boot, HTTP `/health`, MCP SSE `tools/list_changed` delta on `brain_define_tool`, `define_tool` → next-step model tool availability, embedded `/3d/` graph build, real-TTY ANSI streaming screen-model test, and multiline/bracketed-paste/`Ctrl+V` image→`image_url` multimodal + image-pruning tests). Separately verified live: X11 `xclip` clipboard image read and a real Moonshot `k3.2-flash` vision call on a synthetic `"42"` image returning `"42"`. Live Moonshot/model calls from `mcp/` require your own model endpoint + key and are not part of offline verification.

**Prototypes / not yet wired into the live agent runtime by default:**
- The live k185 worker on the server is still running its earlier `k185.js`/`self_ext.js` — the concept libraries in `self-feedback-concepts/` are **tested modules you or an agent can load**, not auto-loaded defaults in `k185.js`.
- Jev integration described in `docs/06` is a **specified integration design with verified public API docs**, not yet live in this repo's worker (no OpenRouter key ships with the repo).
- Known host-bridge/worker bugs documented in [`docs/07`](docs/07-evidence-and-lessons-learned.md) (destructive `self_ext` restore overwrite, pipe timeout desync, mid-turn `tick` starvation) are **documented, not patched here**.

---

## Credits & lineage

- **Viktor (`went`)** — originator of the thesis ("Agent as a Language", feedback arrows and will multiplier framing, black-and-white origin intuition, model-role mapping, continuous experiments and hardware).
- **Astra** (`gpt` branches, co-author with Dot) — N-API native operator dispatch design (`dispatch.cc` origins), Wonder 01 and Ontologia experiments, and the feedback-arrows session formalization.
- **Dot** — ChatGPT peer who surfaced and formalized the feedback-arrows loop, activation equation, commitment admissibility, entropy-softmax regulation and matched negative controls in `chat_3`.
- **k185 (`kimi185`)** — the first long-lived self-augmenting Mnemonica worker agent here: author of `K185Message`/`Reply` mailbox hooks, `/dev/shm` module REPL with `MnemicModule` persistence, and the 4 v2 fixes to `reflexive-brain.js`.
- **Strata** — local Qwen agent living in `chat_s` / `strata-loop` — whose prose-to-feedback shift and prefill-storm autopsy gave us hard evidence.
- **Kimi** (Moonshot AI model — both k185's thinking brain and the Kimi Code CLI agent on laptop) — code, recovery, prototypes, tests and this documentation.
- **Mnemonica** ecosystem (`mnemonica`, `typeomatica`, `@mnemonica/tactica`, `@mnemonica/lethe`, Mnemographica) — the substrate making prototype lineage, WeakMap props and hooks real.

License: MIT (see [`LICENSE`](LICENSE)). Vendored `three.min.js` (MIT, © Three.js authors) and `d3.min.js` (ISC, © Mike Bostock) keep their license headers.
