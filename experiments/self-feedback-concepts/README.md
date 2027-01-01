# Self-feedback concepts — tested prototypes

Working prototypes of the ideas described in [`docs/04-thinking-neurons-and-living-mesh.md`](../../docs/04-thinking-neurons-and-living-mesh.md)
and [`docs/05-distributed-mind-and-typeomatica-fields.md`](../../docs/05-distributed-mind-and-typeomatica-fields.md).

## Run tests

If dependencies are not installed locally in this folder, they resolve automatically from `../language-as-agent/node_modules`
(if `npm install` was run there), or via `NODE_PATH`:

```bash
npm install   # optional if mnemonica/typeomatica resolvable (or linked from ../language-as-agent)
npm test      # runs 4 suites: reflexive-brain (9 tests), thinking-neuron (7), distributed-mind (8), mnem-mesh (6)
```

Verified result on 2027-01-01: **all 30 tests passing** (9 + 7 + 8 + 6; WebSocket loopback test executed live with `ws` present).

Note: the WebSocket loopback test in `distributed-mind` requires the `ws` package (listed in `devDependencies`); if `ws` is
not installed it prints a skip notice instead of failing.

## Files

- `reflexive-brain.js` + `test_reflexive.js` — Mnemonica `Brain`/`Neuron`/`Synapse`/`Intention`/`Feedback` graph with hook-driven
  Hebbian reward/punishment plasticity and non-blocking libuv loop. **Co-authored with k185**: v2 contains k185's own 4 bug
  fixes (inhibitory clamps, feedback log round-trip, overdue-intention starvation) merged with regression tests.
- `thinking-neuron.js` + `test_thinking_neuron.js` — `ThinkingNeuron` as real Mnemonica async instance (`async function` + `return this`),
  `preCreation` AOP facets (environment, neighbor, chain via `utils.parent`, budget gate), `postCreation` delivering finished results
  into other neurons' inboxes and into a shared `ReplicatedField`, priority scheduler and `dependsOn` fan-in.
- `distributed-mind/` — `mind-cluster.js`, `sab-field.js`, `ws-transport.js` (plus `DESIGN.md`): Primary/Secondary `term`/`seq` oplog
  with priority lanes, TypeØmatica `ReplicatedField` async getters/setters, SAB `Atomics.waitAsync` cross-thread fields and WebSocket
  transport with reconnect + oplog catch-up. Telepathy `ask` by seat or capability.
- `mnem-mesh.js` + `test_mnem_mesh.js` — an **optional reference sketch** combining a capability-based thinking pool with `ValueProducer`
  (`Goal`/`Product` Mnemonica types whose `postCreation` hook maintains goal value ledger). Provided as an example of one composition,
  not a required framework — the point of these concepts is for an agent to design its own types and methods.

## `deps.js`

Small helper resolving `mnemonica`/`typeomatica`/`ws` from local `node_modules` or sibling `../language-as-agent/node_modules`
so offline checkouts run tests without laptop-specific absolute paths.
