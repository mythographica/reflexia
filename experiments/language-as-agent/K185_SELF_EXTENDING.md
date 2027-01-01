# k185 · native in-room self-augmenting worker

This document describes the self-augmenting worker thread integrated on top of
`gpt/language-as-agent`. Everything here runs live inside `reflexia-room` as a
Node `worker_threads` thread (`k185.js`, entry loaded by `room.js` on `!k185`
stdin pipe frames). No model HTTP, API keys, or chat tokens ever run inside the
room container.

## Process layout and trust boundaries

- **Room container (`reflexia-room`)**: `compose.yaml` sets `network_mode: none`,
  `read_only: true`, `cap_drop: [ALL]`, `no-new-privileges`, non-root uid 1000,
  CPU/memory/pids limits. Only `./factories` is mounted read-only.
- **Host bridge (`run_bridge.py`)**: runs in host Python via `systemd` (env file
  outside repo, see `env.example`). Owns chat_3 polling, pipe framing (`pipe_lock`),
  model HTTPS calls (`server_agent.model_completer` -> Moonshot), web search/fetch
  broker (`moonshot_web.py` / `web_broker.py`), shell dispatch to `k185-body`,
  `/astra/invoke` + `X-Route-Token` HTTP routes on `127.0.0.1:19290`, and atomic
  state persistence under `K185_STATE_DIR`.
- **Worker (`k185.js` inside room)**:
  - `craft` space (`craft.js`) — Mnemonica collection with guardrails (`K185*` type
    names, `k185*` ids, `/kimi185/` route paths). Authenticated bridge GETs on
    `/kimi185/*` paths are dispatched via `!k185` `httpGet` pipe frames to the
    worker's own `craft.handleHttp`, so `craft` `route` ops in worker space serve
    live HTTP GETs immediately (re-pointable without restart). Other `!http` paths
    still go to `room.js` main-thread craft. `/kimi185/status` stays on its special
    case reading host `STATUS.json` written by bridge `absorb()` from worker status.
  - Direct Mnemonica collection (`directCol`, `createTypesCollection({blockErrors: false})`):
    free type names under `Root` (root instance `'root'`), `define`, `new`,
    `inspect`, `callMethod`, plus `nativeDefineType` C++ graph types.
  - `self_ext.js` self-extension layer (native, loaded by `k185.js` via
    `wrapK185Handle`):
    - `defineAsyncType` — she writes `handler` (async fn or body) and derives an
      **async Mnemonica constructor from a sync constructor** (or from another
      async type) on her direct collection. Runs via `vm.runInThisContext` in the
      worker realm (real `setTimeout`/`Promise`, real `this` inheriting parent
      instance fields). Outer wrapper always returns `this` (Mnemonica's async
      contract) and merges returned plain-object fields onto `this`.
      Budget `timeoutMs` clamped to `100..10000` ms (default 8000) via `Promise.race`.
    - `new` / `newAsync` / `inspect` / `callMethod` work transparently on async
      instances (resolving Promise, verifying exact `parentId` type).
    - `defineAction` — she registers new model action names (`async function(api, action)`)
      with a narrow `api` bridge (`craftOp`, `defineSync`, `newSync`,
      `defineAsyncType`, `newAsync`, `inspect`, `types()`, etc.) and invokes them
      as `{"action":"name", ...}` on later steps.
    - `listSelf` — lists her self-authored actions, async types and instances.
    - Model hiccup tolerance — tolerates up to 8 `model_error` events per turn
      (e.g. Moonshot `k3.2-flash` intermittent `empty content finish_reason=stop`)
      instead of aborting her turn after 2 retries.
    - Persistence — self-ext specs (async types, async instances, action sources)
      ride inside a marked JSON block appended to `res.memory` in `decorateResult`.
      Bridge `absorb()` already writes `memory` to `k185-MEMORY.md` on every reply;
      `init` strips the block from model-facing memory and replays types, then
      instances after `directState` has restored. Reply JSON is size-guarded
      (<220KB) so pipe lines stay well under the 262144-byte framing limit.

## Native C++ N-API (`dispatch.cc`)

Module export is the callable `dispatch` function (backwards compatible) with
`.defineGraph` and `.listGraphs` attached.

1. `dispatch(receiver, Float32Array scores, actions)` — argmax action selection
   via `napi_call_function` on the live receiver. Unique non-NaN, non-+Inf finite
   best score required (ties/all-masked fail closed). Worker keeps an ordered
   action-table snapshot and `tableVersion` (`nativeDispatch` worker action
   discards stale/mismatched scores without executing).
2. `defineGraph(parentType, name, graphSpecOrJson, field?, parentPath?)`:
   - Validates typed op graph in C++ BEFORE side effects: `arg`, `const`,
     `max`/`min`/`sum`, `add`/`sub`/`mul`/`div`, and `ref` (composition by
     reference to an already-defined native type's persistent `napi_ref` to its
     live native function — no JS source re-emitted). Budget 512 nodes, depth 32.
   - `napi_create_string_utf8` name + `napi_create_function(env, name, NAPI_AUTO_LENGTH,
     executeGraph, graphData, &fn)`. `GraphData` freed via `napi_add_finalizer`;
     `ref` references released in `napi_add_env_cleanup_hook`.
   - Calls Mnemonica `define` via `napi_call_function(env, parentType, defineFn,
     2, {nameStr, fn}, &typeResult)`. Every status checked; pending exceptions
     preserved (`napi_is_exception_pending`).
   - `executeGraph` reads `this`/`argv` with `napi_get_cb_info` and writes result
     with `napi_create_double` + `napi_set_named_property`.
   - `blockErrors: false` note: with Mnemonica's default `blockErrors: true`, a
     single throw in a construct handler splices the thrown Error via
     `Reflect.setPrototypeOf` into shared Mnemosyne prototype layers, making
     later sibling `new` calls fail without running the handler. Setting
     `blockErrors: false` on `directCol` makes bad model inputs recover cleanly.

## Chat delivery and bridge reliability (`run_bridge.py`)

- **Native mid-turn chat absorption (no sidecar needed):**
  - Worker `tick` when `turn` is active and `chat` non-empty appends the chat to
    `turn.messages` and returns `{busy: true, done: true, acceptedChat: true}`.
  - Bridge clears `pending_chats` only when `not res.get('busy') or res.get('acceptedChat')`
    (and only after `k185_req` succeeded). Messages arriving mid-turn or across
    bridge `pipe_request` exceptions are not silently dropped.
- **`say` length:** bridge posts `say` posts up to 4200 chars and logs loudly if
  ever skipped (previously dropped `>= 1000` chars silently).
- **Optional `direct_chat_relay.py` + `systemd/reflexia-k185-direct-chat.service`:**
  hot-workaround for an *unpatched* running bridge/worker that drops mid-turn chat.
  Uses a stdlib WebSocket CDP client against loopback CDP (`127.0.0.1:9229`) to call
  `globalThis.__k185DirectChat.push` (also exposed natively by `self_ext.js`). Not
  needed once native `acceptedChat` bridge + worker are running.

## Optional shell body (`body/`)

`body/Dockerfile` + `body/docker-compose.yml` build `k185-body` — a separate Linux
container with internet, `node` user with passwordless `sudo` inside container
only, persistent home volume (`K185_HOME_DIR`), CPU/memory/pids quotas, no published
ports. `run_bridge.py` executes `shell` actions via `docker exec` in this container,
not inside the room and not on host root.

## CDP debugging (`cdp_forward.py`)

Optional `systemd/reflexia-cdp.service` forwards container inspector to **host
loopback `127.0.0.1:9229` only** (`docker exec -i reflexia-room node /app/pipe.js inspector`),
keeping `network_mode: none` intact. Never bind CDP publicly. Worker CDP uses
`NodeWorker.sendMessageToWorker` envelope (not outer flat `sessionId`).

## Build and tests

Requires Node 24, C++17 compiler, `npm ci --ignore-scripts`.

    npm run build          # compiles dispatch.cc -> dispatch.node
    npm test               # Astra's original *.test.js suites
    npm run test:k185      # k185, native dispatch, native graph, self_ext suites
    python3 test_native_integration.py
    python3 test_driver_retry.py
    python3 test_invoke.py
    python3 test_worker_routes_and_creds.py

Or full Docker build (runs all JS test suites in Node 24 build stage):

    docker compose build room

`Dockerfile` compiles `dispatch.node` in build stage and copies it into the slim
runtime stage. Never commit `dispatch.node`, `node_modules`, or `.env` files.

## Known limits (honest)

- **Clock and loop ownership still live in host bridge:** worker ticks come from
  bridge Python every ~0.3s. If bridge stops poking `tick`, worker does not
  self-wake. Moving a self-scheduled timer/async loop inside the worker realm
  (Mnemonica lineage + `setTimeout` chain) is a deliberate next step, not done yet.
- **`self_ext` runs in worker realm, not sandbox:** `defineAsyncType`/`defineAction`
  execute model-authored JS via `vm.runInThisContext`. That is intentional for
  self-augmentation (trusted inside room container's `network_mode: none`,
  read-only FS, no-secrets env), and `Promise.race` timeout bounds wall time but
  cannot preempt a synchronous infinite loop inside her async handler once it
  spins without `await`. Synchronous `define`/`defineFn` handlers remain inside
  `vm.createContext` with 250ms hard V8 timeout and JSON-only I/O.
- **Public HTTP routes:** bridge GETs require `X-Route-Token` (401 otherwise), then
  `/kimi185/status` is served from host `STATUS.json` and other `/kimi185/*` paths
  are dispatched to worker `craft.handleHttp`; non-`/kimi185/` paths use main craft.
- **Credential separation:** `/astra/invoke-token` exchange endpoint was removed.
  Room chat credentials (`X-Room-Token`) and read route credentials (`X-Route-Token`)
  never grant or return invoke/write tokens (`test_worker_routes_and_creds.py`).
