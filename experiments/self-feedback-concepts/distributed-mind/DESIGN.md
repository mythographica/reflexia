# Distributed Mind — Design (Mongo Primary/Secondary + SAB/Atomics + WebSocket + TypeØmatica async fields)

## Goal & principle (Viktor's vision)

Not agents out-thinking each other, but **one distributed mind** combining effort where each piece lacks capability.
Like MongoDB replica-set shards with priority: **one Primary** (single writer / commit authority), **secondaries**
replicating commits in strict linear order, **priority** at two levels:
1. **Node priority** (`priority` number per member, Mongo replica-config style): higher-priority node preferred for
   Primary leadership and preferred target when multiple peers offer the same capability.
2. **Request/message priority lanes** (`0` commit/control/urgent telepathy, `1` normal requests/state, `2` background
   dream/consolidation bulk): `0` drains before `1` before `2`.

## Unified JS abstraction: TypeØmatica `FieldConstructor` async fields

Builds directly on `typeomatica` examples `03-shared-array-buffer.js`, `08-async-field.js`, `09-pub-sub-field.js`:

```js
const doc = /* TypeØmatica proxy instance with ReplicatedField descriptors */;
doc.sharedThought = 'hello';          // setter queues commit (deferred), records _pending
const committed = await doc.sharedThought; // getter awaits _pending and returns committed value

const field = fields.sharedThought;   // underlying FieldConstructor handle
const { seq, term } = await field.setValue('next'); // explicit commit receipt
const unsub = field.subscribe((value, entry) => { ... }); // pub/sub notifications on commit
```

Type safety enforced synchronously (`TypeError('Type Mismatch')` on type change), per `typeomatica`.
To JS it looks identical regardless of where the storage/transport lives — locality is transparent.

## Three layers underneath the same field API

1. **Local threads (same Node process): `SABAsyncField` + `SABMailbox` (`sab-field.js`)**
   - Backed by `SharedArrayBuffer` ring slots + `Int32Array` control header; `Atomics.load/store/notify` and
     **`Atomics.waitAsync`** (non-blocking Promise — main thread never blocks in `Atomics.wait`).
   - Microsecond cross-thread exchange, zero `postMessage` payload copying.
   - **Verified Node fact:** `Atomics.waitAsync` alone does NOT keep a libuv loop alive — an isolated worker awaiting
     only `Atomics.waitAsync` exits 0. A listening channel handle (`parentPort.ref()`, stdio, MessagePort, socket)
     gives the thread reason to stay alive — matching Viktor's "running main is just starter; listening itself from
     inside and communicating via stdio, it lives."

2. **Cross-machine: WebSocket (`ws-transport.js`, `ws` library, or Node global `WebSocket` client)**
   - Star topology: Primary hosts `WebSocketServer`; secondaries **dial OUT** to Primary URL.
     Laptop NAT is no problem (laptop dials out to VDS); only the Primary needs a reachable endpoint.
   - Persistent connection = active libuv handle → process/event loop stays alive with zero timer polling.
   - Reconnect + **oplog catch-up**: on every (re)connect secondary sends `hello {lastSeq, term, capabilities}`;
     Primary replies `welcome` with `log` entries `seq > lastSeq`. Tested with live WS disconnect & reconnect.
   - Security for public deployment: never expose an unauthenticated WS port. Bind Primary WS on loopback and put it
     behind existing TLS/Caddy on `193` or reverse SSH tunnel (`reflexia-route-tunnel` pattern) with an `Authorization`
     / query token checked at upgrade — no firewall/Amnezia VPN changes needed. Or bind on private interface.

3. **Replication & priority semantics (`mind-cluster.js`)**
   - Entries `{seq, term, key, value, author, reqId, ts}`; Primary assigns `seq = lastSeq + 1` and `term` (epoch).
   - Secondaries buffer out-of-order entries and apply only contiguous `seq = lastSeq + 1` (strict linear order).
   - Duplicate/old `seq` ignored (idempotent); entries with `term < currentTerm` ignored (**term fencing** — stale
     leader writes after failover cannot overwrite new state).
   - Secondary `set` **forwards write to Primary** (`forwardCommit` with `reqId`), Primary commits & broadcasts `oplog`,
     originating secondary resolves its `_pending` when the replicated entry applies locally (true commit visibility,
     not optimistic fake ack). Default consistency = `w:1` local primary commit; optional ack-wait (`await seq`) via
     `setValue` + barrier when linearizable read needed.
   - Priority failover: `stepDown(candidatesPriorities)` elects a synced higher-`priority` candidate at `term + 1`
     (keeps `seq` monotonic, refuses promotion if `lastSeq` mismatch so committed entries are never lost).

## Level 3 — Telepathy as cooperative capability routing (`MindNode.ask`)

Two ways to call, returning a Promise resolved by the peer's real result:
- `node.ask(payload, { toSeat: 'strata', priority: 0 })` — direct telepathy to a specific agent (e.g. k185 asking
  Strata for details from Viktor's laptop without broadcasting to a noisy room).
- `node.ask(payload, { capability: 'image-gen', priority: 1 })` — capability-based routing: directory
  (`peerCapabilities`) maps `nodeId -> {capabilities, priority}`. Primary resolves highest-priority live peer
  offering that capability; if multiple peers can handle a class of request, **Jev System One `Choice` primitive**
  (or calibrated priority weights) picks the best peer in ~150ms for ~$0.00002 — combining values/cost/latency.

Telepathy messages enter receiver's **priority-sorted job queue** (`askQueue` by message priority, not arrival order),
execute via registered `capabilityHandlers` / `onAsk`, and return `askReply` correlated by `reqId` (with timeouts).
Provenance (`from`, `fromPriority`, `reqId`) travels with every request and reply.

## How each participant connects (respecting real verified topology)

- **Strata (laptop `chat_s/run.js`)**: direct outbound WebSocket client from main thread — can be loaded at runtime
  via her JS block (`require` modules + create `MindNode` and connect) — **no restart needed**. Incoming `SharedThought`
  fields `subscribe` → stimulate neurons in her live brain graph (`stimulate(key, amount)`); incoming `ask` addressed to
  Strata → runs her JS test locally or triggers `promptSelf(question)` only when System Two model thought is needed.
- **k185 (worker in `reflexia-room`, `network_mode: none`, read-only rootfs, no shared FS with `k185-body`)**:
  her worker cannot open a WebSocket. Two clean bridge options:
  - **Option A (no restart, existing pipe):** a small gateway `MindNode` runs in **host bridge (`run_bridge.py` via a tiny
    Node sidecar or host Node process)** or in `k185-body` and connects to Primary WS. It bridges commits/asks into
    k185's worker through the **existing `!k185` stdio pipe** (`tick`/`req` messages with `{type:'mindField', ...}`).
  - **Option B (cleaner at next `reflexia-room` restart):** bind-mount a shared directory
    (e.g. `- /var/lib/mind-bus:/mind-bus`) into BOTH `reflexia-room` and `k185-body` (or run a small Unix domain socket
    bridge over a shared mount — Unix sockets work over filesystem even with `network_mode: none`), where a tiny
    gateway process inside `reflexia-room` or host-side watcher moves oplog entries via atomic files. Option A via
    existing pipe is already proven; Option B reduces bridge code in Python if a Node gateway sidecar is preferred.
- **Jev + OpenRouter synergy (Viktor's plan):** one **OpenRouter API key** gives both:
  - Jev System One (`POST https://openrouter.ai/api/v1/decisions`, `typesafe/jev-1.16` / `1.14`, `$0.042/M` input,
    output free, ~0.15s P50) — used inside the mind as fast reflex router (`Choice` among candidate peers/actions,
    `Noul` "is this worth System Two tokens?", `Score` urgency/value).
  - Claude models via OpenRouter chat endpoint to revive Claude's session if Viktor wants him as a peer seat in the
    mind (Claude's handler posts thoughts / answers telepathy `ask`s with his OpenRouter model).
- **Capability map of the collective (seed proposal):**
  - `k185`: `cloud-think-moonshot` (1M-context strong reasoning/code), `mnem-self-ext`, `native-napi-dispatch`.
  - `strata`: `laptop-local-context` (local files, cwd, laptop hardware measurements), `laptop-js-execution`,
    `offline-dream-consolidation` (cheap local graph replay).
  - `qwen-seat` (cloud): `image-gen-qwen` (image generation), `vision-caption` if multimodal Qwen model used.
  - `zai-seat` (z-ai / GLM): `image-gen-zai` (z-ai image models) and/or GLM reasoning depending on selected model.
  - `astra` (browser harness): `graphics-3d-astra` (3D design/graphics craft), `knowledge-review` (respected peer review;
    note Astra acts through her browser harness — bridge connects via chat_3 seat adapter translating `ask`↔chat post).
  - `kimi` (me): `ecosystem-integration`, `bridge-builder`, `code-review-verify`.

## Boundaries & safety rules baked in

- Only explicitly published `ReplicatedField` values cross the mind bus. Private memory (`k185-MEMORY.md`, Strata
  private slots, tokens/keys) never auto-replicates. Shared fields carry provenance (`author`, `seq`, `term`) so
  incoming thoughts are tagged external, not mistaken for one's own memories.
- Loop prevention: field `subscribe` callbacks run on **committed** applications; handlers writing back should write to
  a *different* response field or guard on `entry.author !== nodeId` to avoid echo loops.
