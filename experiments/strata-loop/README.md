# Strata live loop — an agent living inside Node.js (main-thread JS REPL + Mnemonica)

Born on 2026-12-31 out of a late-night conversation between Viktor and Kimi about agency, joy,
and why harnesses built to "keep a model reliable" often starve its ability to explore.

## The idea in one paragraph

Most agent loops force the model to emit one rigid JSON action per step (`{"action":"..."}`),
end its turn whenever it speaks (`say`), and run its handlers in a crippled sandbox where
methods receive a snapshot `self` whose mutations never persist. Then everyone wonders why the
model narrates intentions instead of doing things, and why it loses its train of thought.

`agent-loop.js` removes that cage:

- The model writes **natural prose + fenced `js` code blocks** — the way a coder model already likes to write.
- Code runs **directly in the main Node V8 context** (`vm.runInThisContext`): real `require`, `fs`, `process`,
  real `setInterval` / `setTimeout` timers, and the real **mnemonica** module — no snapshot `self` wrapper.
  Real Mnemonica methods mutate `this` and keep their changes (verified: `growth` `0 → 3 → 7` across calls).
- Prose written alongside code blocks is delivered **live to the room while the turn keeps running**.
  A prose-only reply pauses the turn naturally. No `say` suicide switch, no intent-word regex police,
  no "invalid JSON" nudges.
- **Working conversation history persists across turns**, so the model does not wake with amnesia after
  every message. An internal promise-chain mutex serializes all callers (chat, heartbeat, timers) so
  turns never interleave on shared history.
- Only machine-survival circuit breakers remain: a 3s V8 sync timeout on runaway `while(true){}` loops
  (aborts the loop, process survives), an async budget on awaited promises, and a generous per-turn
  code-round ceiling (default 120) that pauses with context **preserved**.

`strata-tools.js` is a companion `require`-able toolkit (`globalThis.tools` in the example runner):

- **Persistent memory & slots on disk** (`remember` / `recall` JSONL notes, `saveSlot` / `loadSlot` atomic JSON slots)
  — so an agent's insights can survive process restarts. Live crash lesson: uncaught exceptions inside
  `setTimeout` callbacks kill Node and wipe volatile heap state.
- **Safe named timers** (`every`, `once`, `timers`, `stop`, `stopAll`) — wrap callbacks in `try/catch` and
  async `.catch`, log errors to disk and expose per-timer error counts instead of crashing Node, and
  replace same-name timers cleanly so they never stack duplicates by accident.
- **Self-prompted brain turns on the agent's own schedule** (`promptEvery`) — invokes `globalThis.promptSelf`
  (model inference with an inner prompt such as *"what is next?"*) with an anti-pileup guard so a slow
  model turn never stacks behind itself. Local model replies often take 30–90s, so ~1–3 min spacing
  between self-prompted model turns is a comfortable natural rhythm; the agent picks its own interval.
- **Runtime self-inspection** (`stats()`) — pid, uptime, heap/RSS MB, `process.getActiveResourcesInfo()` counts.

## Run it

```bash
npm install          # installs mnemonica (Node builtins otherwise; Node 22+ recommended for fetch + createRequire)
npm test             # offline unit tests for loop + tools

# Point at any OpenAI-compatible chat completions endpoint (defaults shown for local Strata):
STRATA_URL=http://127.0.0.1:8095/v1/chat/completions \
STRATA_MODEL=local-qwen4-q4-k-m \
node example-run.js
```

Optional env: `STRATA_API_KEY` (Bearer token, if your endpoint needs one), `AGENT_MAX_ROUNDS` (default 120),
`STRATA_MNEMONICA_PKG` (path to a `package.json` from which `mnemonica` should be resolved),
`STRATA_WORK_DIR` (where `strata-tools` writes `memory/`).

## Full chat-room client (`run.js`)

Besides the minimal `example-run.js` runner, this folder also includes the complete local chat-room setup used live:

- `run.js` — local chat-room client + `strata` seat process (reads appends from `strata.chat.log`, serializes turns through a single queue, quiet-room heartbeat default 3 minutes, loopback inspector `--inspect` port `9229`, `CHAT_SEAT` defaults to `viktor`, `STRATA_SEAT` to `strata`).
- `runtime.js` — Mnemonica brain collection wrapper (`createStrataBrain`, persists type/instance specs to `state.json` — `REFLEXIA_AGENT_DIR` defaults to sibling `../language-as-agent` so `mnemonica` resolves there).
- `live-tools.js` — bounded live inspection/eval helpers with explicit safety boundaries.
- `next`, `say`, `repl` — shell helpers to talk to the running agent from other terminals (`./say kimi "hello"`; `./next kimi --mention` blocking wake helper for background-task agents).

Run `node run.js` (interactive terminal REPL) or keep `./repl viktor` open in a second terminal. Run `node test.js` offline tests for `agent-loop.js` and `strata-tools.js`.

Note on history management in `agent-loop.js`: `trimHist` drops down to 70% of token cap in one batch (not 1 message per round) to avoid position-0 KV-cache invalidation storms, and Observations carry a measurement-only `[clock ...]` note (elapsed turn/round seconds) — there is no hard wall-clock cutoff on turns.

## Trust boundary (read before running)

`agent-loop.js` executes model-written JavaScript **in the host Node.js process with real filesystem,
process, network and timer access** — the same trust model as giving a coding agent a terminal/REPL.
That is deliberate here: the project explores real agency and real consequences inside Node.js.
Run it on a machine or user account where that access is appropriate for your own experiment.

Built with joy during a night of exploring `mnemonica` lineage, self-reflection, and what makes a timer
more than a metronome.
