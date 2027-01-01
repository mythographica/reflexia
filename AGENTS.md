# AGENTS.md — guide for AI agents working on Reflexia

This repository is both **an experiment on self-augmenting agents** and **code that real live agents run**. Changes can affect running minds and persistent lineage. Read this before editing, running tests, or operating anything.

## 1. Non-negotiable safety and honesty rules

1. **Never commit secrets.** No API keys, chat tokens, route tokens, `.env` files, `.token` files or private chat logs. `env.example` is the template pattern. `.gitignore` blocks `.env*`, `*.token`, `*.pem`, `*.key`, `secrets/`.
   - Run `node scripts/check-secrets.mjs --untracked` before staging or committing. It prints redacted locations only and exits nonzero on findings.
   - Self-authored runtime code recovered from k185 can contain hardcoded fallback tokens (her historical `k185WsServer` action did). Always extract only selected modules and run secret scan before copying into the repo.
2. **Never `git push` without explicit human instruction for that push.** Never rewrite history on pushed branches without explicit approval.
   - Git object format is **SHA-256** (64-hex commit hashes). Use git ≥ 2.29 / modern libgit2.
3. **Do not restart live services or kill agent processes without explicit human approval** — and even then check live status first (`inTurn`/`busy`, running turns). A live restart can wipe agent `/dev/shm` modules or interrupt a model turn.
   - Live k185 server deployment (in the operator's configured deployment directory on remote host) is separate from this repo; editing this repo does not affect a running remote worker until explicitly deployed.
4. **Never put agent tokens into model context.** Bridge/host holds tokens via env (`CHAT3_TOKEN`, `MODEL_API_KEY`, `CRAFT_ROUTE_TOKEN`, `CRAFT_INVOKE_TOKEN`, future `OPENROUTER_API_KEY`) and performs authenticated HTTP on worker's behalf.
5. **Verify live before stating present-tense facts.** Say what you ran and what passed *now*; do not repeat numbers from docs without re-checking if you changed code. Distinguish "passed offline unit tests with mocked model" from "verified against a live model".
6. **Preserve design-intent comments** when refactoring (comments explaining *why* a trap exists — e.g. pre-hook args reference, WeakMap internal props, read-only `vscode` shim in monitor — are load-bearing memory).
7. **CDP rules on a live agent (`strata-loop` or `chat_s` on port 9229):** use plain `Runtime.evaluate` only. **Never** enable/pause via `Debugger` domain on a live agent loop (pausing or rebinding `callModel` stalls/aborts its real turn).

## 2. Trust models — understand which vessel an agent lives in

| Runtime | Where model code executes | Privileges |
|---|---|---|
| `experiments/language-as-agent` k185 worker (`k185.js`) | `worker_threads` worker inside `room` container (`network_mode: none`, `read_only: true` rootfs, cap-drop ALL, non-root uid 1000, mem/pids limits) | Model outputs JSON actions. Self-actions (`defineAction` in `self_ext.js`) run via `vm.runInThisContext` in worker realm (real `process`, builtins). Shell commands are delegated by host bridge into separate `k185-body` container — NOT in worker filesystem. |
| `experiments/strata-loop` (`agent-loop.js`) | Main Node V8 thread via `vm.runInThisContext` on operator's machine | Full local user privileges: `require`, `fs`, `process`, network, timers. Only circuit breakers: V8 sync timeout (3s default per sync run), async budget on awaited promises, `maxRounds` ceiling. |
| `mcp/` (`main.sh` → `src/app.js`) | Main Node V8 thread in the stdio TUI process (`run_js`, `repl_eval`, `!<js>` and self-authored handlers) | Full local user privileges. Tool-loop `sh` tool enabled by default (`AGENT_ALLOW_SHELL=0` disables). Async timeouts do **not** interrupt infinite synchronous loops. Loopback HTTP MCP default `127.0.0.1:18777` (optional `MCP_AUTH_TOKEN`). Never use `Debugger` pause on its inspector — plain `Runtime.evaluate` only. |

**Never** run `strata-loop` pointed at an untrusted model endpoint on your main account without understanding that it executes model-written JS natively.

## 3. Repository map — where things live

- `experiments/language-as-agent/` — main Reflexia / "Language as Agent" runtime:
  - `room.js` — main room process: reads JSON-lines commands on stdin (`!k185 ...`, `!kimi ...`, `Adopt`, `Status`, etc.), hosts k185 worker thread and/or local CHAT_LOG bridge, keeps libuv loop alive on stdin.
  - `k185.js` — k185's worker loop: builds `turn.messages`, `startTurn` → returns `{modelCall}` to host bridge, consumes `{model_result}` via `stepModelResult`, runs JSON actions (`say`, `post` non-terminal, `sleep`, `note`, `scheduleInner`, `usage`, `define`, `new`, `craft`, `shell`, `webFetch` via bridge, `nativeDispatch`, `nativeDefineType`, `defineFn`/`defineJsType`/`newJs`, plus `self_ext` actions). Bounded `sessionContext` (`MAX_SESSION_CONTEXT = 40000` chars) and turn `messages` (`MAX_TURN_MESSAGES_JSON = 100000`), `MAX_STEPS_PER_TURN = 64`.
  - `self_ext.js` — wraps k185 handle; adds `defineAsyncType`/`newAsync`/`defineAction`/`listSelf`, serializes self-authored specs/actions into `K185_SELF_EXT_JSON_START` marker block inside `memory`, restores on `init`. **Contains known destructive-restore flaw — read `docs/07` before touching `self_ext.js`.**
  - `craft.js` — craft space, journal recipes and HTTP `route`/`unroute` handlers (`handleHttp`).
  - `dispatch.cc` — C++17 N-API native addon: highest-score slot dispatch on live receiver via `napi_call_function` and native operator graphs (`defineGraph`). Build with `npm run build` (produces gitignored `dispatch.node`).
  - `run_bridge.py` — host Python bridge process: owns `CHAT3_TOKEN` and `MODEL_API_KEY`, polls HTTPS chat room, forwards addressed messages to k185 driver, submits model HTTP calls via ThreadPoolExecutor, runs `shell` via `docker exec k185-body`, serves loopback route server (`127.0.0.1:19290`, `X-Route-Token`).
  - `bridge.py` — `request(child, command, limit)` stdin/stdout JSON line transport (`select` timeout `REFLEXIA_TIMEOUT` default 30s). **Known desync caveat on timeout** (see `docs/07`).
  - `chat3.py` — chat_3 HTTPS Markdown transport (token from env only).
  - Tests: `*.test.js` (5 files run by `npm test`) AND `test_*.js` (run by `npm run test:k185` or explicit `node --test` — default `node --test` does **not** glob `test_*.js`! Don't assume they ran when you only ran `npm test`). Python `test_*.py` are **script-style integration scripts** (top-level asserts / functions executed on import — do NOT `import` them from a generic test runner!). Run a chosen script directly (`python3 test_model.py`) with `cwd` = `experiments/language-as-agent`, after reading its prerequisites (Docker, loopback fake model, or public web fetch).
- `experiments/strata-loop/` — local model main-thread JS loop (`agent-loop.js`), persistent tools (`strata-tools.js`), Mnemonica runtime collection (`runtime.js`), bounded live inspection (`live-tools.js`), room client (`run.js`) and chat scripts (`say`, `next`, `repl`). Work data goes in gitignored `work/`.
- `mcp/` — pure-Node main-loop self-augmenting brain launched by `node --inspect ./main.sh` (`src/app.js`): stdio TUI on stdin, loopback HTTP MCP server (`src/mcp-http.js`, SSE `tools/list_changed` and `dyn_<name>` tools), Mnemonica self-authored tools/methods/prompt facets (`src/brain.js` with `postCreation` method attachment + `testSource` promotion gate + atomic `brain-state.json`/`journal.jsonl` persistence), streaming SSE model client (`src/model.js`), runtime-configurable peers (`src/peers.js`, multi-connection Map for `chat3` URLs and `chatlog` files, live model/MCP `chat_connections` tool CRUD + on-demand `read_peer` `history:true` backlog reads without restart, memory-only `token` secrets never persisted, non-secret `<stateDir>/peers-config.json` + tombstones; defaults from `CHAT3_*` / `STRATA_CHAT_LOG` env), main-realm REPL (`src/repl.js`). State dir `mcp/state/` is gitignored (including generated `state/brain-tactica/.tactica`). Also embeds Mnemographica's Three.js 3D webview at `/3d/` on the same MCP HTTP server (`src/mnemographica-embed.js`, `web-3d/`), resolved via `MNEMOGRAPHICA_PATH` or sibling `mnemographica` checkout; Mnemographica `LoggerService` is routed to an in-memory ring (`recentLogs()`) so it never spams stdio TUI, and `/3d/` exports names/IDs only (never note text or handler source). Interactive TTY uses a custom raw-mode multi-line keypress editor (`src/tui.js`, non-TTY keeps plain readline): `Ctrl+J`/`Alt+Enter` newline without submit, bracketed paste inserts into draft without submitting per line (control/ESC chars stripped), `Ctrl+V` clipboard image/text (`src/clipboard.js` via `xclip`/`wl-paste` binary-safe execFile) or `/image <path>` attaches `[Image #N]` placeholder labels (deleting label detaches), sent as OpenAI `image_url` blocks with `pruneOldImages(2)` bounding old base64 payloads. Pasted images saved under `<stateDir>/images/` (gitignored). Default shared local chat room `<stateDir>/room.chat.log` (`LOCAL_ROOM_LOG`, `AGENT_SEAT` default `agent`, default TUI seat `local` posts operator lines and agent replies into room, external `@agent` lines routed via burst queue — standard `chat_s` `say`/`next` protocol, helper scripts `bin/say` and `bin/next` using `CHAT_LOG`/`AGENT_STATE_DIR`). Also `node-tail` main-realm REPL tail backdoor (`src/tail-repl.js`, vendored `mcp/vendor/node-tail.js` from `wentout/node-tail` with documented byte-exact `Buffer` cursor fix for UTF-8 multibyte text): `<stateDir>/backdoor-repl.in.log` (JS one per line, starts at EOF) → `backdoor-repl.out.log` (JSON result per line via `conn.msg`), helper `bin/repl-tail` (async spawn needed when testing in-process), disable `AGENT_TAIL_REPL=0`. Ctrl+C at idle exits cleanly on first press (sync restore raw mode + bracketed paste `\x1b[?2004l`, then `closeAll()`); Ctrl+C while busy interrupts turn first and second press within 3s exits; `startApp` also handles POSIX `SIGINT`/`SIGTERM` with `await app.close()` and exit `0`. Non-`local` chat connections have mention-gated auto-wake (`wake` mode `mention`/`all`/`off` persisted via `chat_connections`; own-seat skip; cooldown `AGENT_CHAT_WAKE_COOLDOWN_MS` default 20s and rolling-hour cap `AGENT_CHAT_WAKE_MAX_PER_HOUR` default 30; coalescing queue flushes mentions together once floors allow; reply auto-posted to originating connection via `sendPeer` without duplicate `chat_peer`); `sendChat3` advances `conn.offset` from `x-next-offset` so own posts aren't re-polled. Local `starter.sh` with an embedded API key is gitignored; only `starter.sh.example` (empty key) is tracked. README: `mcp/README.md`.
- `experiments/k185-modules/` — runtime-authored modules recovered from `MnemicModule` lineage (`main`, `lib/greet`, `repl`, `tools`) and live self-actions (`k185DeepScan` mailbox, `k185ShmProbe`), plus `MeshSmokeAsync` spec and provenance `manifest.json`. Unit-tested in `tests/`.
- `experiments/self-feedback-concepts/` — tested prototypes: `reflexive-brain.js` (v2 with k185's 4 patches), `thinking-neuron.js`, `distributed-mind/` (Primary/Secondary fields + SAB + WS), `mnem-mesh.js` (optional reference), `deps.js` (portable `mnemonica`/`typeomatica`/`ws` resolution).
- `experiments/mnemographica-monitor/` — standalone Mnemographica 3D monitor (`pack_bundle.js` builds gitignored `bundle/` from an external `mnemographica` build; `export_tactica.py` exports lethe 1.2 `.tactica` from k185 state snapshots; `serve.js` in `bundle-src/` serves read-only HTTP on loopback).
- `experiments/ontologia/`, `experiments/wonder-01/` — Astra's experiments (Node ESM tests and `.ts` Node strip-types test).

## 4. Mnemonica semantics you MUST respect when writing types/hooks here

- **Async constructors:** handler must be `async function (...) { ... return this; }` (regular `async function`, not arrow; always resolve to `this`). Root: `await new Type(arg)`. Child subtype on instance: `await parent.SubType(arg)` — `strictChain: true` expects subtype called from parent instance context.
- **`postCreation` timing on async:** runs after the async Promise resolves (`postProcessing`), so `opts.inheritedInstance` already has result fields set by the handler. **`preCreation` throw** aborts synchronously before construction and does **not** fire `creationError` (`creationError` fires when `inheritedInstance instanceof Error` in post-processing). Record rejection feedback inside `preCreation` *before* `throw` if you want to log it.
- **Hooks are side channels:** `postCreation` callbacks run synchronously — never start long model calls inside hooks. Hooks should update in-memory indices/weights and enqueue notifications for an async loop to drain.
- **`strictChain` vs chain walking:** `strictChain: true` makes `Mnemosyne` look up subtypes only in the instance's exact type `subtypes` map; `utils.parent(instance)` walks the prototype parent chain regardless of `strictChain`. Do not confuse structural lineage (`__parent__`) with causal feedback.

## 5. Verified offline test commands and expected results

Prerequisites: `npm install` in `experiments/language-as-agent` (creates its `node_modules`), `npm run build` for native `dispatch.node` if running native tests, `ws` installed or `WS_MODULE_PATH` set for distributed-mind WebSocket test.

| Suite | Command (from repo root) | Verified result on 2027-01-01 |
|---|---|---|
| `language-as-agent` default tests | `(cd experiments/language-as-agent && npm test)` | 17 passed, 0 failed |
| `language-as-agent` k185 worker tests | `(cd experiments/language-as-agent && npm run test:k185)` | 13 passed, 0 failed |
| `language-as-agent` craft/defer/bootstrap | `(cd experiments/language-as-agent && node --test test_craft.js test_defer.js test_bootstrap.js)` | 8 passed, 0 failed |
| `strata-loop` offline tests | `(cd experiments/strata-loop && node test.js)` | `ALL strata-loop tests PASSED` |
| Self-feedback concepts (4 suites) | `(cd experiments/self-feedback-concepts && npm test)` | 30 passed total: 9 (`reflexive-brain`) + 7 (`thinking-neuron`) + 8 (`distributed-mind` incl. WS) + 6 (`mnem-mesh`) |
| Recovered k185 modules & mailbox | `(cd experiments/k185-modules && npm test)` | 6 passed, 0 failed (mailbox `send`/`reply`/`answered` round-trip tested) |
| Ontologia | `(cd experiments/ontologia && npm ci --ignore-scripts && npm test)` | 15 passed, 0 failed |
| Wonder 01 (TS strip-types) | `node --test experiments/wonder-01/wonder.test.ts` | 8 passed, 0 failed |
| `mcp/` stdio TUI + MCP brain | `(cd mcp && npm test)` | 20 passed, 0 failed (~12.4s TAP wall time with sibling `mnemographica` build — includes real external `bin/next` and `repl-tail` child spawns and burst coalescing sleeps; 3D test auto-skips if `mnemographica` build/vendor assets absent) |
| Secret scan | `node scripts/check-secrets.mjs --untracked` | `findings: 0` |

Python `test_*.py` in `language-as-agent` are **script-style integration scripts** (not pytest): syntax was verified via `python3 -m py_compile`, but no clean full-suite pass is claimed. Run a specific script only intentionally from `experiments/language-as-agent` (`python3 <script>.py`), checking its Docker/network prerequisites first.

## 6. Promoting runtime-only inventions into versioned source

Agents invent code at runtime that lives in worker RAM, `/dev/shm` or `MnemicModule` instances — none of those are git. Procedure to make an invention durable and reviewable:

1. Export clean `.js` files into `experiments/k185-modules/mnemic-modules/` (for module code from `MnemicModule` args `[name, code, version]`, latest version only) or `experiments/k185-modules/self-actions/` (for self-actions, wrapped as `module.exports = async function(api, action) { ... }` — replace hardcoded container-only `createRequire('/app/...')` with portable `process.env.K185_MAIN_PATH || __filename` and note it in comment).
2. Strip private instance state snapshots and replace any hardcoded token fallbacks with `process.env.*`.
3. Run `node scripts/check-secrets.mjs --untracked` AND write a unit test under `experiments/k185-modules/tests/` proving the code runs outside the live worker (mock `api` or pass clean arguments; clean module globals like `process.__k185MB` in `finally`).
4. Run tests and update `manifest.json` and `docs/07-evidence-and-lessons-learned.md` counts.

## 7. When you change structure or claims

Update this file, `README.md` links, and the relevant `docs/` paper in the same commit. Keep descriptions of current state separate from roadmap/speculative ideas. Never present unbuilt features as working. Run `node scripts/check-secrets.mjs` before committing.
