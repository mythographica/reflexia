# k185 runtime-authored modules (recovered from live runtime into source)

Everything in this folder was written **at runtime by k185 herself** inside her worker — not by editing `k185.js` in git.
Before this recovery these files existed only inside `MnemicModule` instances in her Mnemonica lineage and inside the
`self_ext` persistence block appended to her runtime memory (`k185-MEMORY.md` on host `185`), where they were vulnerable
to worker-state resets or RAM-only loss.

## Contents and provenance

- `mnemic-modules/` — JavaScript module files that k185 persisted into `MnemicModule` instances (each instance's `args`
  are `[moduleName, codeString, version]`). Latest version of each module is checked in here:
  - `main.js` (v2, instance `k185mod_main_v2`) and `lib/greet.js` (v1) — small entry module and helper proving cross-module `require` and Mnemonica inspection.
  - `repl.js` (v1) and `tools.js` (v1) — k185's self-written `/dev/shm` module REPL engine and batch tool runner (runs code steps, logs output/errors, times batches).
  - `reflexive-brain.js` (v2, instance `k185mod_reflexive-brain_v2`) — k185's patched v2 of the Hebbian brain loop module (includes her own 4 fixes). The same merged code with regression tests also lives in `../self-feedback-concepts/reflexive-brain.js`.
- `self-actions/` — her two live `self_ext` self-actions exported as CommonJS modules exporting `async function(api, action)`:
  - `k185DeepScan.js` — despite its historical name (a slot she replaced), this is now **her Mnemonica mailbox**: defines `K185Message` and `Reply` in its own collection, `preCreation` hook rejecting empty text or >20k chars, `postCreation` hook deriving `chars`/`words`/`signals` (question/urgent/thanks/addressedToMe), `lineageTypes` via `getProps`/`utils.parent`, `parentMsgId` and automatic parent update (`status: 'answered'`, `replyId`, `replyText`), plus a `wake` queue (`drainWake`), rules, and a collection-level `postCreation` tap (`tapDirect`) attached via `getProps(inst).__collection__`.
    - Portability edit when exported: line resolving `mnemonica` changed from `createRequire('/app/k185.js')` (container-only path) to `createRequire(process.env.K185_MAIN_PATH || __filename)` with a comment marking the change.
  - `k185ShmProbe.js` — her self-authored module manager/REPL action: manages files in `/dev/shm/k185` (`op: 'write'`, `'repl'`, `'persist'`, `'restore'`, `'list'`, etc.) with `MnemicModule` version backup and restore via `api.newSync({type:'Root.MnemicModule', ...})`. Note: runs in her worker container's `/dev/shm` — tests do not invoke it here to avoid touching shared `/dev/shm` paths.
- `self-ext-types/MeshSmokeAsync.json` — one live self-authored async type spec persisted in her `self_ext` block: she wrote it to smoke-test loading our `mnem-mesh.js` tools and run `ThinkingNeuron` + `ValueProducer` inside her own worker. Included verbatim as evidence of what she chose to build next.
- `manifest.json` — module names, versions, `MnemicModule` instance IDs and byte sizes. (Private live graph snapshot `brain-snapshot` and `_index` bookkeeping modules were deliberately excluded; all files passed secret scanning with zero findings.)

## How to load these back into a k185 worker

- **Self-action (`k185DeepScan` or `k185ShmProbe`):** from a model turn emit `{"action":"defineAction","name":"k185DeepScan","source":"<file content without module.exports wrapper, or the function source>"}` — or simpler, pass `source` string (both `async function(api, action){...}` forms are accepted by `self_ext.js` `mDefineAction`, which compiles `(' + src + ')`, so a `module.exports =` prefix must be stripped). Via `k185ShmProbe`/`fs` a small loader self-action can read the `.js` file, strip the `module.exports = ` prefix and register it.
- **`mnemic-modules/*.js`:** use the `persist`/`restore` flow of `k185ShmProbe` (or write them to `<module>.js` under the module root `/dev/shm/k185/` via `op: 'write'`), then `require('<module>')` through `k185ShmProbe`'s `createRequire` rooted there (its `node_modules` symlink points to `/app/node_modules` in container).

## Tests

```bash
npm install   # installs mnemonica declared in package.json (or link node_modules to ../language-as-agent/node_modules)
npm test      # resolves K185_MAIN_PATH to ../language-as-agent/package.json by default
```

Verified on 2027-01-01: **6 passed, 0 failed** — including a real end-to-end run of `k185DeepScan` outside k185's worker:
`send` creates pending message with derived `signals.question === true` → empty `send` rejected by `preCreation` →
`reply` on parent returns reply with `parentMsgId` and marks parent `answered` → `get` confirms `status: 'answered'` and
stored `replyText` → `process.__k185MB` cleaned up afterwards.
