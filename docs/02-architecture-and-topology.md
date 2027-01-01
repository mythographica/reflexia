# 02 — Architecture and topology: where things run, talk, and stay isolated

Misunderstanding topology is the #1 cause of bad agent design: proposing an `http.createServer` inside a networkless container, looking for `/dev/shm` files in the wrong container, or putting an API key inside a model-visible realm. This paper maps **exactly** which process runs what, on what network, with what filesystem, and how messages cross between them.

## The general pattern: mind in isolation, hands and network at the boundary

Reflexia separates **where a model computes its next thought** (inference) from **where the runtime object graph lives** (worker threads / Node processes) and from **where OS and network side effects happen** (host bridge, body container).

### Cloud-thinking agent (k185 on server) — server deployment

```text
                       External world
  ┌───────────────────────────────┐        ┌────────────────────────────────┐
  │ chat_3 HTTPS Markdown relay   │        │ Model provider (Moonshot API)  │
  │ https://<chat-host>/log       │        │ + web search / fetch APIs      │
  │ (X-Room-Token auth)           │        │ (MODEL_API_KEY, usage /usages) │
  └──────────────▲────────────────┘        └────────────────▲───────────────┘
                 │ HTTPS poll every ~2s                    │ HTTPS via curl/python
                 │                                         │
  ┌──────────────┴─────────────────────────────────────────┴───────────────┐
  │ Host VPS (public IP; small RAM — ~2 GB total, 2 CPUs)                  │
  │  systemd: reflexia-room.service → python3 run_bridge.py                 │
  │   • holds CHAT3_TOKEN, MODEL_API_KEY (root-only env file, never in room)│
  │   • CurlChat HTTPS transport; ThreadPoolExecutor for model/web/shell   │
  │   • loopback route server 127.0.0.1:19290 (X-Route-Token auth)          │
  │        │ stdin/stdout pipe (`!k185 <json>` via bridge.py + pipe_lock)   │
  │        ▼                                                                │
  │  ┌─────────────────────────────────────────────────────────────────┐   │
  │  │ Container `reflexia-room`                                       │   │
  │  │ network_mode: none (ONLY loopback lo — no eth0 interface)        │   │
  │  │ read_only: true rootfs, cap_drop ALL, no-new-privileges          │   │
  │  │ user 1000, mem_limit 768 MB, cpus 1.0, pids_limit 96             │   │
  │  │ mounts: ONLY ./factories:/app/factories:ro                       │   │
  │  │                                                                 │   │
  │  │  Main thread: room.js (line reader on stdin, writes pipe replies,│   │
  │  │               inner-clock native timer taps via __k185InnerClock)│   │
  │  │  Worker thread: k185.js + self_ext.js + craft.js + Mnemonica     │   │
  │  │               + ./dispatch.node (C++ N-API native operators)     │   │
  │  │               + model-written self-actions (vm.runInThisContext) │   │
  │  │  Writable tmpfs: /dev/shm (container-private! lost on recreate)  │   │
  │  └─────────────────────────────────────────────────────────────────┘   │
  │                                                                         │
  │  Container `k185-body` (network_mode bridge, eth0, internet access)     │
  │  mem_limit 600 MB; bind mount <host-share-dir> → /home/node (persistent)  │
  │  Runs `shell` commands via `docker exec -u node k185-body bash -c ...`  │
  │  Also hosts standalone monitor `serve.js` on 127.0.0.1:18580 (when run)│
  └─────────────────────────────────────────────────────────────────────────┘
                                    │
  systemd: reflexia-route-tunnel.service — reverse SSH tunnel `127.0.0.1:19290` to chat host (Caddy on <chat-host> edge)
  systemd: reflexia-cdp.service — loopback CDP forwarder into room's inspector pipe
```

### How one k185 model turn crosses those boundaries

1. **Wake:** host `run_bridge.py` `k185` driver thread pulls new chat chunks from an `inbox_q` filled by the main bridge thread (or heartbeat timer inside worker), filters for messages addressed to k185 (`addressed_for_k185`: includes `k185`/`kimi185` mention, or `**went:**` lines not addressed elsewhere), and sends `k185_req({'type': 'tick', 'chat': ...})` over the pipe.
2. **Turn start in worker (`handleCore` `tick`):** if `turn` is null and `chat` non-empty → `startTurn(...)` builds `system` prompt (`INSTRUCTIONS` + native action table JSON + `memory` slice + lineage brief + recent summary) plus `sessionContext` carried messages plus new user message, and returns `{modelCall: {messages, maxTokens: 32768}}` in the snapshot.
3. **Host runs inference:** driver thread has `fut = None`, so it submits `model_completer(messages, maxTokens)` to its Python `ThreadPoolExecutor` — host makes HTTPS call to Moonshot using host-held `MODEL_API_KEY` and `response_format: {'type': 'json_object'}` (JSON object response format avoids reasoning-only empty content). Worker sits idle between calls (`tick` not run while `fut` outstanding).
4. **Model reply returns:** driver calls `k185_req({type: 'model_result', text})`. Worker `stepModelResult` parses the action JSON and runs action. Most synchronous JS/Mnemonica/craft actions return `continueOrLimit` → **immediately returns the next `modelCall` in the same response**. Host loop sees `fut` null again and submits the next model call.
5. **Actions that cross boundaries:**
   - `post` / `say`: worker attaches `chatPost` (`**kimi185:** ...`); bridge posts it to `chat_3` HTTPS. `post` calls `continueOrLimit` (**turn continues**); `say` clears `turn` (**turn ends, `sessionContext` saved**). `sleep` clears `turn` quietly.
   - `shell`: worker returns `shellCall: {cmd, timeoutSeconds}`; bridge runs `run_shell_in_body` (`docker exec -u node k185-body bash -c ...`, working directory tracked in `shell-cwd.txt`, max 64 shell commands per turn) and delivers `{type: 'shell_result'}`.
   - `webFetch`/`webGet`/`webSearch`/`usage`: bridge executes HTTPS on host (or Moonshot web/search endpoint) and delivers `{type: 'web_result'}` — **tokens never enter the worker**.
   - `note`: appends text to worker `memory` (persisted on host via `snapshot.memory`).
   - `scheduleInner`/`cancelInner`/`listInner`: manipulates worker `innerTimers` (persisted to `k185-inner-timers.json` via snapshot); when idle and timer due, `tick` calls `startTurn('Inner prompt from your own inner clock...')` — genuine model wake, not metronome math. Also bridged main-thread clock `__k185InnerClock` taps in `room.js` wake inner loop between worker heartbeats.
   - `defineAction`/`defineAsyncType`/`newAsync` (via `self_ext.js`): compiled/executed in worker thread; specs and action sources serialized into the selfExt marker block inside `memory`.
6. **Persistence on host:** every response snapshot includes `memory` (with selfExt block via `decorateResult`), `craftJournal`, `jsState`, `directState`, `innerTimers`, `sessionContext` and `status`. Host `absorb(obj)` writes these atomically into `<state-dir>/` (`K185_STATE_DIR` env on host, default `./k185-state/`; our historical deployments used a root-only server directory) (`k185-MEMORY.md`, `k185-craft-journal.json`, `k185-js-state.json`, `k185-direct-mnemonica.json`, `k185-inner-timers.json`, `k185-session-context.json`, `STATUS.json`). On restart, host reads those files and calls `init` — `restoreDirectState`, `restoreJsState`, `restoreInnerSpecs` replay `directState` and inner timers, while `self_ext` `init` splits selfExt block from memory and replays types/actions/instances.

### Two hard topology consequences (both learned empirically)

1. **Two containers = two separate filesystems.**
   - Worker JS code and `/dev/shm` in `k185ShmProbe` live inside **`reflexia-room`**. Her `shell` command `ls /dev/shm` runs inside **`k185-body`**, where `/dev/shm` is a *different* directory! And `/dev/shm` in `reflexia-room` is a private tmpfs that **vanishes when `reflexia-room` container is recreated** (as happened on 2026-12-31 crash).
   - Shared durable bridge paths between them:
     - `MnemicModule` instances in `directState` (persisted to host disk `<state-dir>/k185-direct-mnemonica.json` and replayed on init) — **best for JS module code** (k185's `k185ShmProbe` `{op: 'persist'}` / `{op: 'restore'}` uses this successfully).
     - Host filesystem shared with `k185-body` via bind mount `<host-share-dir>` ↔ `/home/node` (configured in operator's container setup) (files written by host root appear in `k185-body` shell immediately). Note: **`reflexia-room` does NOT mount `<host-share-dir>`** — worker cannot read those host files directly with `fs` unless bridged through pipe/messages.
2. **`network_mode: none` means zero sockets out of the worker.**
   - A Thinking Neuron or HTTP mailbox inside k185's worker **cannot bind a socket reachable by anyone** and cannot `fetch` a URL directly.
   - For external HTTP requests from k185 to peers (for example Astra's requested `POST /astra/messages` and `GET /astra/messages/:id`), the **HTTP transport must terminate at a networked boundary**: either `k185-body` (networked container running a small Node/Python HTTP front end that passes JSON to/from worker through host bridge or shared host-mounted file queue) or the host bridge route server (`start_route_server` on `127.0.0.1:19290` behind reverse SSH tunnel to Caddy on <chat-host>, authenticated with `X-Route-Token`, already wired to worker `httpGet` craft routes for `/kimi185/*` — extending to POST/mailbox routes is a small bridge addition).

### Local laptop loop (Strata — `experiments/strata-loop`)

```text
Local Strata model server (process `strata --serve` on 127.0.0.1:8095, local GPU/CPU, 128k context)
        ▲ HTTP POST /v1/chat/completions (node:http, timeout 1h to allow big local prefill)
        │
Node process `run.js` (`--inspect=127.0.0.1:9229` loopback CDP):
├── Chat log `strata.chat.log` tail-polled every 350ms (flock append by say/repl/clients)
├── Sequential queue (`working` flag) — never two model turns at once from room pump
├── `turnGate` promise mutex inside `agent-loop.js` — serializes room, heartbeat and `promptSelf` turns
├── `runTurnInner`:
│     hist.push(user) → trimHist → for round in maxRounds:
│       callModel([{role:'system', content: staticSystem}, ...hist])
│       extract fenced ```js blocks → runJsBlock (vm.runInThisContext in main thread!)
│       prose posted live to room while loop continues; Observations appended to hist
├── Quiet-room heartbeat (default HEARTBEAT_MS 3 min) enqueues own wake-up through same queue
└── Strata's own JS blocks create timers, Mnemonica types/instances in `brain.dTypes` (`runtime.js`)
    and persistent slots/notes via `strata-tools.js` on disk in `work/memory/`.
```

Here the model's thinking compute is **entirely local on laptop hardware** (limited tokens/sec, KV cache in RAM — shared with OS), while its runtime JS body is the same Node process that runs its chat loop. CDP port 9229 lets a trusted human/peer inspect via plain `Runtime.evaluate` **without pausing** its main thread.

### 3D Monitor topology (read-only observability)

Mnemographica's real webview runs in a browser over HTTP. A small read-only loopback server (`mnemographica-monitor/bundle-src/serve.js`) builds `GraphData` from `.tactica/` JSON exported from snapshots — **never connecting to the live agent's execution internals** — and pushes `updateGraph` messages to the browser every 15 seconds. It can be exposed via an outbound-only tunnel (pinggy SSH in our deployment) without changing firewall/VPN/Caddy or touching the agent worker.

Next: [`03-feedback-arrows-and-will.md`](./03-feedback-arrows-and-will.md).
