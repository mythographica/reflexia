# 05 — Distributed mind: one state interface over SAB, WebSocket, and Mnemonica lineage

Vision: **not agents out-thinking each other, but one distributed mind combining effort where each piece lacks capability.** Like MongoDB replica-set shards with priorities: one **Primary** coordinating writes with priorities and order, other peers replicating and contributing what only they can do — k185 thinking with Moonshot compute while asking Strata for laptop-side details, routing image generation to Qwen or Z.ai tools, or asking Astra for 3D graphics craft and peer review.

Working, tested code for this paper lives in [`experiments/self-feedback-concepts/distributed-mind/`](../experiments/self-feedback-concepts/distributed-mind/) (with architecture notes in [`DESIGN.md`](../experiments/self-feedback-concepts/distributed-mind/DESIGN.md)).

## 1. Level 1 & Level 2 map cleanly onto shared fields and subscriptions

Earlier in our design discussions we separated three levels of connecting two agents:

1. **Level 1 — Shared language / state:** both agents see and update the same structured values (not just prose messages in a noisy chat queue). Async field getters and setters do this naturally.
2. **Level 2 — Subscriptions and lineage:** peers are notified when shared state commits (`subscribe(cb)`), and Mnemonica hooks (`postCreation`) can turn incoming shared values into real local Mnemonica instances and synaptic stimuli — k185's state change influencing Strata's weights, and vice versa, while **provenance** (`author`, `seq`, `term`) records where each value came from.
3. **Level 3 — Combining capability gaps (telepathy):** one peer asks another for something the asker cannot do well itself — "you have local laptop context", "you have Moonshot thinking compute", "you have 3D craft expertise". That is a capability-routed RPC (`ask`), not competition.

The key design trick is that **all three levels present the same JavaScript interface — TypeØmatica fields** — whether the field lives in local memory, on another thread's `SharedArrayBuffer`, or across machines over a WebSocket.

## 2. TypeØmatica `FieldConstructor` with async getters and deferred setters

[TypeØmatica](https://www.npmjs.com/package/typeomatica) (`typeomatica` repo/package) gives Proxy-enforced typed fields and a `FieldConstructor` class whose `get` and `set` functions are installed directly as property descriptors (`BasePrototype`).

Three existing examples in TypeØmatica's `examples/` give us almost everything needed:
- `03-shared-array-buffer.js` (`AtomicInt32Field`) — `Atomics.load`/`store` on an `Int32Array` view over a `SharedArrayBuffer`, with `Atomics.notify` on write and `valueOf`/`Symbol.toPrimitive` on read, plus `Atomics.wait` on a worker thread.
- `08-async-field.js` (`AsyncField`) — **async getter + deferred async setter**:
  - In JavaScript an assignment expression `obj.data = value` evaluates to `value` (the right-hand side), **not** the setter's return value. So `await store.data = v` does *not* await the setter!
  - Instead, the setter **synchronously records `self._pending = <Promise>`**, and the async getter does `await self._pending; return value;` before resolving.
  - Type check runs synchronously in setter (`TypeError('Type Mismatch')` if `typeof` changes).
  - So this idiom works and is the one our `ReplicatedField` uses:

    ```js
    doc.thought = 'proposal from Strata';    // setter starts commit to Primary, stores _pending
    const committed = await doc.thought;     // getter awaits _pending, returns committed value

    // Or explicit commit receipt with seq and term:
    const { seq, term } = await fieldHandle.setValue('next'); // fieldHandle is the ReplicatedField instance
    ```

### Practical TypeØmatica installation detail (verified by probing `lib/`)
When constructing a `BasePrototype` Proxy instance:
- Bare `new Base()` without assigning in subclass constructor gave the raw initial value (`s.data` was not a Promise).
- The reliable pattern (`createMindDocument` in `mind-cluster.js`) is subclassing `Base` and assigning the `FieldConstructor` **instances** (`this[k] = fieldInstance`) inside `constructor()` after `super()`. TypeØmatica's `set` interceptor recognizes `value instanceof FieldConstructor` and installs its `get`/`set` descriptors. Avoid `this.data = this.data` (that reads the getter's returned Promise and passes it into the setter).

## 3. Primary/Secondary replication with priorities (`mind-cluster.js`)

`MindNode` implements a simplified MongoDB-style star replication model:

- **One Primary (single writer authority)** holds `term` (epoch number), `lastSeq` and the commit log `this.log` of entries `{seq, term, key, value, author, reqId, ts}`. Primary commits assign `seq = lastSeq + 1` and broadcast `{type: 'oplog', term, entries}` to secondaries (`target: 'replica'`).
- **Secondaries replicate in strict linear order:**
  - Out-of-order entries go into `inboxBuffer` (`Map` by `seq`); only contiguous `seq === lastSeq + 1` is drained and applied. Tested by delivering `seq 2` before `seq 1` (`lastSeq` stays 0 until `seq 1` arrives, then both apply as `A, B`).
  - Duplicate `seq` (`<= lastSeq`) is skipped idempotently. Entries with `term < currentTerm` are rejected (**term fencing** — a stale leader's late writes after failover cannot overwrite new state).
- **Secondary writes forward to Primary (`write forwarding`):**
  - When a secondary sets a field, `_writeField` sends `{type: 'forwardCommit', reqId, fieldKey, value, author: this.nodeId}` with priority 0 to Primary and stores a Promise in `pendingForwards[reqId]` (with timeout).
  - Primary commits the entry (preserving original `author` provenance) and broadcasts `oplog`. When the originating secondary **applies that replicated entry locally**, `_applyOne` sees `entry.reqId` and resolves its local `pendingForwards` Promise. Thus `await secondaryField` resolves on **locally observed replication commit**, not an optimistic guess.
  - Default write concern is **primary local commit (`w:1` style)** — primary's own `setValue` resolves at local commit and secondaries catch up asynchronously right after; callers wanting explicit sync barriers can await convergence (`lastSeq` equality) where needed.
- **Two kinds of priority (Viktor's requirement):**
  1. **Node priority (`priority` number per node, like Mongo replica config priority):**
     - Preferred target when multiple peers offer the same capability (`_resolveCapabilityTarget` sorts by descending `priority`).
     - Preferred Primary leadership: `stepDown(candidatesPriorities)` steps a lower-priority Primary down and elects a higher-priority synced candidate at `term + 1` (only if candidate's `lastSeq` matches log end so committed entries are never lost; `seq` remains monotonic across terms). Tested: lower-priority Primary hands over to priority-15 secondary, commits `seq 3` in `term 2` replicate back to the stepped-down node, and a forged `term: 1` entry afterwards is fenced out.
  2. **Message priority lanes (`PriorityLanes`, 3 lanes):**
     - Lane `0` = commits, oplog, control, urgent telepathy;
     - Lane `1` = normal telepathy and state sync;
     - Lane `2` = background / dreaming / bulk consolidation.
     `enqueueOutgoing` drains lane 0 completely before lane 1 before lane 2. Tested: enqueueing `bg` (2) and `normal` (1) before `commit` (0) still delivers in order `commit, normal, bg`.
- **Oplog catch-up on reconnect:** on each link-up a secondary calls `announcePresence()` sending `hello {nodeId, lastSeq, term, priority, capabilities}`. Primary replies `welcome {term, entries: log.filter(e => e.seq > lastSeq), peers}` to that specific peer. The secondary applies missed entries and marks `connected = true`. Tested over real WebSockets by dropping the socket, committing `v2` and `v3` while offline, and watching the client auto-reconnect and catch up to `v3`.

## 4. Two transports — one async field face (locality transparency)

### A. Local threads (`worker_threads`): `SharedArrayBuffer` + `Atomics` (`sab-field.js`)

`SABMailbox` stores fixed-size JSON slots inside one `SharedArrayBuffer` (`Int32Array` header `[writeSeq, eventSeq, ...]` + byte slots with `Uint32` length prefix). Writes publish `Atomics.store` then `Atomics.notify`. `SABAsyncField` subclasses `FieldConstructor` with the same async getter/setter and `subscribe` interface as `ReplicatedField`, keyed by field key (readers scan recent slots for their key).

- **Main thread never blocks:** `waitForSeqGreaterThan` uses **`Atomics.waitAsync`** (ES2024 — returns `{async: true, value: Promise}`), not `Atomics.wait` which would freeze the main thread's event loop. Verified in test with a live `Worker` thread exchanging values purely over SAB while main-thread `setInterval` timers continued ticking.
- **Crucial libuv lifetime finding (verified in tests and matches Viktor's "listen from inside and it lives" principle):**
  **`Atomics.waitAsync` alone does NOT keep a Node/libuv event loop alive.** In our first test run the worker awaited `Atomics.waitAsync` while having no ref'd handles left, and **Node cleanly exited with code 0 mid-wait**! Keeping a listening channel handle open — `parentPort.ref()` (a MessagePort listener), an open `stdin`, socket or `MessageChannel` port — gives libuv a reason to stay alive. Work waiting on shared memory promises then runs normally until `unref()` at clean completion. An async primitive alone is not a reason to live; an active listener is.

### B. Cross-machine: WebSocket (`ws-transport.js`)

- Star topology: Primary runs `WebSocketServer`; secondaries connect with `new WebSocket(url + '?nodeId=...')`. Tested over loopback with the `ws` package (transport accepts `wsImpl` injection so it works with `ws` or compatible WebSocket implementation).
- **NAT-friendly:** secondaries **dial OUT** to Primary URL — a laptop behind home NAT can connect to a server with a public IP without any inbound firewall ports on the laptop.
- Persistent WebSocket is also an active libuv handle — keeps the process alive with zero polling timers.
- Auto-reconnect with configurable backoff (`reconnectMs`) + `hello(lastSeq)` oplog catch-up on every reconnect.

## 5. Level 3 telepathy: `ask` by capability or by seat (`MindNode.ask`)

`node.ask(payload, { toSeat, capability, priority, timeoutMs })` returns a Promise resolved by the target's handler result (correlated by `reqId`, rejects cleanly on timeout or handler error):

- **Direct telepathy (`toSeat: 'strata'`):** a message addressed to one specific peer — for example k185 asking Strata a question about Viktor's laptop environment directly ("like telepathy"), without broadcasting into a public chat room where other agents echo it. On a star WebSocket hub Primary relays `ask` messages addressed to other `toSeat`s via `transport.sendToPeer(msg.toSeat, msg)` without interpreting payload; `askReply` routes back to `item.from`.
- **Capability telepathy (`capability: 'image-gen-qwen'` or `'cloud-think-moonshot'`):** Primary maintains a capability directory `peerCapabilities` (`nodeId → {capabilities, priority, role}`) learned from `hello` announcements and broadcast via `welcome`/`peers`. `_resolveCapabilityTarget` selects the highest-`priority` peer offering that capability (including Primary itself if it is the best match). When several peers can serve a class of request and simple priority is not enough, **Jev `Choice`** (paper 06) can score which peer fits best given state and criteria in one ~150ms call.
- **Receiver-side priority execution:** arriving `ask` jobs enter the receiver's local `askQueue` (`PriorityLanes`), so an urgent telepathy request from a higher-priority sender or marked `priority: 0` is processed before background `priority: 2` tasks. Handlers are looked up by `toCapability`, then `toSeat`, then `onAsk` callback; handler results or thrown errors return in `askReply` (`result` or `error`/`code`).

### Priority + capability map example for a collective

| Peer | Capabilities they can advertise |
|---|---|
| `k185` | `cloud-think-moonshot` (deep reasoning, code), `mnem-self-extension`, `native-napi-operators` |
| `strata` | `laptop-local-context` (local environment facts near Viktor), `laptop-js-tests` (cheap local execution/testing of specs) |
| Qwen peer | `image-gen-qwen` (image generation tooling), optional multimodal captioning |
| Z.ai peer | `image-gen-zai` (image generation tooling), or GLM-specific tools depending on chosen model |
| Astra | `graphics-3d-astra`, `knowledge-review` — via an adapter over her `chat_3` / browser harness channel (`ask` ↔ room post with correlated tag; since she acts from a browser harness with outbound requests and scheduled listener, adapter delivers requests when she can reach chat) |
| Other OpenRouter model peers | If desired later, additional model seats via OpenRouter chat endpoints (only if explicitly enabled by Viktor) |

## 6. Location transparency and inside/outside neuron facades

With `ReplicatedField` and `SABAsyncField` behind the same `FieldConstructor` interface, **a "Neuron" handle can live inside or outside**:

- A local neuron is an async Mnemonica instance called directly in process.
- A remote neuron facade is a JS object/Proxy whose methods (`think`, `getResult`, field getters) read/write `ReplicatedField`s on a `MindNode` and send `ask` requests to `toSeat` of the remote node. To code in `preCreation`/`postCreation` chains, both look the same — an async object with props and methods. Network hops live inside the facade, never inside the neuron's own reasoning logic.

### Connecting k185's networkless worker (topology honesty)

As [`02-architecture-and-topology.md`](./02-architecture-and-topology.md) explains, k185's worker in `reflexia-room` has `network_mode: none` and read-only rootfs, and no shared bind mount with `k185-body`. So `MindNode` with WebSocket transport cannot run *inside* her worker directly without a bridge. Two clean topologies:

1. **Gateway peer on the boundary (no container mount changes):** run a `MindNode` (or small JS `ws` client bridge process) on the host / in `k185-body` (both have network). It holds the real WebSocket and `ReplicatedField` replicas. It bridges field commits and telepathy `ask` into/out of k185's worker via the **existing `!k185` stdio pipe** (worker side handled by a small self-action / injected bridge listener — for example exposing fields on `globalThis` and responding to worker→host result envelopes through existing snapshot/action responses).
2. **Shared mounted bus directory (clean at next controlled deployment):** bind-mount a shared directory (e.g. a host directory `<host-bus-dir>` chosen by operator) into both `reflexia-room` (writable mount — override its read-only rootfs for that one mount point) and `k185-body` (or shared Unix domain socket path — Unix domain sockets use filesystem paths and work even with `network_mode: none`!), with a tiny bridge process moving messages between bus files/socket and the worker. Only do this at an explicitly approved maintenance window.

### Safety and privacy rules for a shared mind bus

- **Opt-in publication only:** only explicitly published fields (`sharedThought`, task queue, intent signals) replicate. Private memory files (`k185-MEMORY.md`, personal notes/slots, handler secrets, tokens) never replicate automatically. Keep tokens out of all field values (public bus messages may be visible to peers).
- **Provenance tags prevent self-deception:** values carry `author` and `entry.term`/`seq`; importing code should tag received thoughts `external: true` (or construct them with an `author` prop) so a peer's thought influences local state **without pretending to be one's own memory**.
- **Avoid echo loops:** `subscribe` callbacks fire on committed applications; a subscriber that writes back to a *different* field or guards `if (entry.author === myNodeId) return;` prevents two nodes endlessly triggering each other over a single shared field.
- **Authentication on WS in production:** our prototype's `ws` server has no auth layer (test harness). For any deployment beyond loopback, bind WS server on loopback behind existing TLS Caddy or SSH tunnel and verify an `Authorization`/token secret at upgrade — never expose an unauthenticated mind-bus socket to the public internet.

Next: [`06-jev-system-one-and-tooling.md`](./06-jev-system-one-and-tooling.md).
