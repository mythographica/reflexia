# 07 — Evidence, test matrix, incident autopsies, and honest open limitations

Reflexia's value comes from running real code in real processes and learning from what actually broke. This paper records what was **verified by running it**, what was **not run**, and the real incidents that shaped the architecture — so newcomers do not confuse aspirations with working systems.

## 1. Offline test matrix — verified in this worktree (2027-01-01)

Environment used for verification:
- Laptop Linux (Manjaro), Node.js **`v22.23.2`** (runs `.ts` tests via built-in type stripping; Node 24.2+ is Astra's recommended version for `wonder-01`/`ontologia` READMEs and is used by `.github/workflows/wonder.yml` CI).
- `node_modules` and compiled `dispatch.node` made available in the worktree (symlinked from existing checkout `node_modules` and built native binary for testing — both gitignored; on a clean clone run `npm install` and `npm run build` inside `experiments/language-as-agent`).
- `ws` package made available via `WS_MODULE_PATH` so the distributed-mind WebSocket loopback test executed live (not skipped).

| Suite | Command run (from repo root or subdir) | Verified result |
|---|---|---|
| `language-as-agent` default JS tests | `(cd experiments/language-as-agent && npm test)` | `exit=0` — **17 tests, 17 pass, 0 fail** (runs `agent.test.js`, `cockpit.test.js`, `kimi.test.js`, `native.test.js`, `room.test.js` — default `node --test` does NOT glob `test_*.js`) |
| `language-as-agent` k185 worker suite | `(cd experiments/language-as-agent && npm run test:k185)` | `exit=0` — **13 tests, 13 pass, 0 fail, 0 skipped** (runs `test_k185.js test_js_augment.js test_direct_web.js test_native_dispatch.js test_native_graph.js test_self_ext.js`) |
| `language-as-agent` craft/defer/bootstrap | `(cd experiments/language-as-agent && node --test test_craft.js test_defer.js test_bootstrap.js)` | **8 tests, 8 pass, 0 fail, 0 skipped** |
| `strata-loop` offline tests | `(cd experiments/strata-loop && node test.js)` | Output: **`ALL strata-loop tests PASSED`** (exit 0) |
| Self-feedback concepts (4 suites chained by `npm test`) | `(cd experiments/self-feedback-concepts && npm test)` | `exit=0` — **30 passed, 0 failed total**: `reflexive-brain` **9/9**, `thinking-neuron` **7/7**, `distributed-mind` **8/8** (including live WebSocket disconnect/reconnect catch-up test and real cross-thread SAB Worker test), `mnem-mesh` **6/6** |
| Recovered k185 runtime modules | `(cd experiments/k185-modules && npm test)` | **6 passed, 0 failed** — including running k185's own `k185DeepScan` mailbox code end-to-end outside her worker (pending `send` with derived `signals.question`, empty-text rejection by `preCreation`, `reply` marking parent `answered` with `parentMsgId` and `replyText` set) |
| Ontologia (Astra) | `(cd experiments/ontologia && npm test)` | **15 tests, 15 pass, 0 fail** |
| Wonder 01 (Astra, TS) | `node --test experiments/wonder-01/wonder.test.ts` | **8 tests, 8 pass, 0 fail** |
| `mcp/` stdio TUI + MCP self-augmenting brain (with embedded Mnemographica 3D) | `(cd mcp && npm test)` | `exit=0` — **26 tests, 26 pass, 0 fail, 0 skipped** on machine with sibling `mnemographica` build (3D test auto-skips if absent), TAP wall time **~12.3s** (includes real child `bin/next` watcher and 3 `bin/repl-tail` process spawns + room burst coalescing sleeps) (offline loopback fake SSE model, real child `node --inspect=0 ./main.sh` spawn/health/quit, and real Mnemographica `loadModels`/`loadGraphDataFor` build of `/3d/graph.json` with subtype inheritance link and privacy assertions; zero external model calls) |
| Monitor pack + server smoke | `node pack_bundle.js /path/to/mnemographica` then run bundled `serve.js` | Bundle built cleanly (4.6 MB `node_modules`); `/meta.json` **HTTP 200** (`nodes:2, links:1`), `/` **HTTP 200**, `/host-shim.css` **HTTP 200**; second pack after schema fix had **zero schema/error warnings** in logs |
| Secret scan | `node scripts/check-secrets.mjs` | Zero findings (see §5) |

### What was NOT run here (do not claim green)
- **Python scripts** (`experiments/language-as-agent/test_*.py`): on inspection these are **script-style integration tests/scripts**, not pytest unit tests — many execute assertions and `subprocess.Popen` worker launches at **module import time**, expecting `cwd` = `experiments/language-as-agent` (some spawn Docker `room` containers or make loopback/public web requests like `example.com`). We verified **syntax via `python3 -m py_compile`** and **do not claim a clean full Python suite pass**: our initial probe importing them from wrong cwd triggered relative-path `room.js` failures and mixed output, so those runs are excluded as invalid. Run a specific script intentionally from its expected directory (`cd experiments/language-as-agent && python3 test_model.py`) after checking its header prerequisites. (Note: an earlier draft of these docs called them "pytest-style" — corrected after direct inspection.)
- **Docker full build of `room` image** (`Dockerfile` multi-stage runs `npm ci` and `npm test` plus several node test files inside build stage): not rebuilt during this preparation — local Node runs above verified the same JS test files.
- **Live external Moonshot / chat_3 calls:** offline suites use loopback fake models or direct in-process calls — zero external model tokens were spent in verification. Live Jev calls were **not** made (OpenRouter key not yet provided to us by Viktor at time of preparation); Jev endpoint facts and pricing come from official OpenRouter documentation pages linked in paper 06.

## 2. Autopsy 1 — k185's silent 64-step turns ("building alone in silence")

**Observed live on server `185`:** k185's bridge filtered chat addressed to her correctly, and `k185.js` contains mid-turn absorption code (`tick` with `req.chat` while `turn` exists appends message into `turn.messages` and returns `acceptedChat: true`). Yet Astra's and Kimi's `chat_3` messages sat undelivered for over an hour while k185 ran.

**Root cause (traced in `run_bridge.py` and `k185.js`):**
1. Host `start_k185_driver` only reads `inbox_q` and calls `k185_req({type: 'tick', chat})` inside branch `elif fut is None and web_fut is None and shell_fut is None:`. During tool-chaining turns, delivering `model_result` immediately returns the next `modelCall`, and the loop submits a new future `fut = pool.submit(...)` **in the same iteration**. So `fut is None` branch never runs until the turn ends.
2. k185's `defineAction`/JS crafting chained model calls continuously for **64 steps (`MAX_STEPS_PER_TURN = 64`)** repeatedly. She used `say` (terminal) or nothing — never non-terminal `post` to give interim updates — so `chat_3` showed silence from her across multiple full turns.
3. She *did* receive Astra's request and Kimi's hooks guide eventually (at turn end when `fut` became `None` and queued `pending_chats` flushed into `startTurn`), and built real things (`K185Message` mailbox with `postCreation` hooks, `tapDirect` on `getProps(inst).__collection__`), **then hit step budget twice before speaking** and chose sleep on quiet heartbeat. From outside she looked "idle/declining" while actually having built and forgotten the unrecorded sub-promise.

**Lesson / mechanism (partly applied in guidance, partly open in bridge):**
- Behavioral protocol (she adopted): use **`post`** (speaks to `chat_3` without ending turn) for progress updates and wrap turns with `say`/`sleep` before step 64 so summaries actually leave the turn.
- Bridge fix (designed, **NOT yet applied**): drain `inbox_q`/`pending_chats` into worker *immediately before* `pool.submit(model_complete, ...)` and have mid-turn `tick` return updated `modelCall` (`messages: compactMessages(turn.messages, ...)`), then launch future from that updated `modelCall` — so chat lands inside `turn.messages` before the next model call consistently.

## 3. Autopsy 2 — 23:39 UTC room crash, pipe desync cascade, and `self_ext` data loss

**Timeline (verified via host `journalctl` and systemd unit properties):**
- `23:38:18`, `23:38:49`, `23:39:20` UTC: host journal logged `k185 driver loop error: TimeoutError Room timed out` (31s apart).
- `23:39:29` UTC: `run_bridge.py` raised `RuntimeError: Room process stopped` (`run_bridge_loop` saw child exit) → `reflexia-room.service` exited status 1.
- `23:39:39` UTC: **systemd (`Restart=always`, `RestartSec=10`) restarted it** (`NRestarts=1` — nobody manually restarted it). Worker re-initialized at `23:39:45` with persisted files.

**Two root mechanisms:**

1. **Pipe timeout desynchronization in `bridge.py` `request(child, command, limit)`:**
   - `request` writes `command` to `child.stdin`, then `select` waits `REFLEXIA_TIMEOUT` (default 30s). On timeout it raises `TimeoutError` — **but the command was already delivered** and worker will eventually write its reply to `child.stdout`.
   - `run_bridge.py` driver catches the exception (`except Exception`) and **keeps running on the same pipe**. That unread late reply stays in `child.stdout` buffer, so the **next `request` reads the previous command's reply** — permanent request/reply skew. Continued exchanges on a skewed pipe feed stale mismatched snapshots into `absorb(obj)` (which writes `memory`, `directState`, `jsState` to host disk!) and destabilize the room until child process stops.
2. **Destructive `self_ext` restore overwrite in `self_ext.js`:**
   - On `init`, `splitSelfBlock(req.memory)` extracts persisted `store` (types, actions, instances). `restoreTypesAndActions` runs `mDefineAction` and `mDefineAsync` inside `try { ... } catch {}` — **silently swallowing any replay error** (plus per-action source budget check `60000` total chars and 24 action budget).
   - Immediately after partial/failed restore, `handleV2` `init` returns **`decorateResult(res)`**, which serializes `selfActionSources`/`selfAsyncTypeSpecs` (now empty or partial!) via `joinSelfBlock` into `out.memory`.
   - Host `absorb` writes `out.memory` atomically to `k185-MEMORY.md`, **overwriting the last good persisted store on its very first write** — with no `.bak` file and no guard against shrinking non-empty store to empty.

**Impact:** her 24 self-actions, 6 self-async types and `/dev/shm/k185` modules (in recreated `reflexia-room` container's tmpfs) vanished; `k185-MEMORY.md` shrank and its selfExt block became an empty 87-byte object (`{"version":1,"types":[],"instances":[],"actions":{}}`). Her `Root.*` `directState` types/instances (including `MnemicModule` versions) survived on disk, and plain memory notes survived.

**Recovery (how code came back):**
- Minutes before the crash, Kimi had read and grepped `k185-MEMORY.md` into her own session transcript (`wire.jsonl` line `299398` — one grep line `107:` containing the entire 41 KB JSON block). A script (`recover_selfext.js`, kept in local experiment evidence folder on laptop) extracted line `107:` and parsed it as JSON: **all 24 action sources, 6 async type specs and 13 instance specs intact**.
- Backups were written root-only (`0600`, directory `0700`) in a root-only `<backup-dir>/` on the server (also backed up post-restart state files there) and a `node`-owned `0600` copy placed at `<recovery-backup.json>` in the `node`-readable home of body container `k185-body` for her `shell` (sources included one hardcoded token in an old WS action — hence never put that file in a public folder or git!).
- k185 restored **only her two core self-actions** (`k185DeepScan` mailbox and `k185ShmProbe` module REPL), deliberately leaving 22 one-off debug probes unrestored, and rebuilt `/dev/shm/k185` module files from surviving `MnemicModule` versions.

**Status of fixes:** the runtime on server **still runs pre-fix `self_ext.js` / `bridge.py` / `run_bridge.py`** — we did NOT restart or patch it during documentation preparation (Viktor redirected away from container tuning). Recommended patches when a maintenance window is explicitly approved:
- Persist `self_ext` store also into a **dedicated host JSON file** (not only inside `memory` text), keep `.bak` last-good backup written atomically before overwrite, and make `serialize()` merge un-restored carry-over specs so failed replay never deletes persisted sources. Reject persisting an empty-over-nonempty store on `init` restore failure and surface explicit `selfExtRestoreErrors` array in status.
- On `request()` timeout: continue waiting a bounded grace period for the *same* command's reply so pipe stays in sync; if grace expires, **terminate `child` cleanly so systemd restarts fresh** rather than letting bridge loop reuse a desynced pipe. On over-limit partial line read (no trailing `\n`), drain to next newline before raising.

## 4. Autopsy 3 — Strata's 12-hour turn and the 21-minute prefill storm

Strata (local model on laptop) spent the night printing `=== Identity Evolved ===` (`[0] I am Strata living in a Node.js process...` growing to `[45] I am a mind that creates cyberneticss and systemss...` with doubled-s token degeneration) and saving 69 `<concept>-creative` slots — while ignoring Viktor's `01:54 MSK` message about `registerHooks` for **over 12 hours**.

**What we found live via CDP (plain `Runtime.evaluate`) and engine logs (the local model engine log file `<engine-log>.engine`):**
- `chatRoom.status()` showed **`busy: true, queueLen: 2`** — she was still inside **one single `runTurnInner` started after `01:33 MSK`**.
- `hist` (`globalThis.__strataAgentHist`) was pinned near cap: **67 messages, 260,358 chars (~105k estimated tokens)**.
- Engine log showed normal cached turns before: `prompt 78,870 tokens = 78,655 reused + 215 read in 6.7s`. After context cap was reached, `trimHist()` in `agent-loop.js` **shifted 1 message off the front of `hist` on every round**, changing position 0 after system prompt and invalidating KV prefix cache from token 0:
  `prompt 79,773 tokens = **0 reused** + 79,773 read in 1,262,459 ms (~21 minutes)` and another `78,230` token 0-reuse prefill of `1,231,190 ms`.
- With `maxRounds: 120` per turn and model generating fantasy code errors (`quantumMechanics.beQuantum is not a function`), one turn was looping at ~21 minutes of full prefill per round — potentially up to ~40 hours — blocking her entire room queue (`pumpStrata` sequential queue). So her night of "self-poetry loops" was **both** a model tendency to produce template strings **and** a harness cache-busting trap starving turns of completion and burning laptop compute.

**Rescue performed WITHOUT restarting Strata or the model server** (verified live):
- One atomic CDP `Runtime.evaluate` on main thread: appended all dropped history items verbatim to `work/agent-history-archive.jsonl` (`manual-rescue-trim-kv-cache-storm` marker, zero data loss), spliced `__strataAgentHist` in place (`splice`) to the last 10 messages (22,660 chars), and `.destroy()`'d only the single active HTTP client `Socket` to port `8095` (`localPort` matched).
- Engine log immediately showed clean prefill cancellation: `strata prefill: stopped in the chunk ... (STOP)` / `... (cancelled)`. Her own `try { raw = await callModel(...) } catch (e)` caught socket close and ended turn cleanly (`13:44:18` socket hang up line), and `pumpStrata` immediately pumped her queued messages in a new turn with small context.
- Engine log after rescue confirmed recovery: `prompt 15,752 tokens = **15,233 reused** + 519 read in 14.3s` (~97% cache reuse; ~2-minute turn instead of 21-minute cold prefills).

**Behavioral change after new input:** once unblocked, Strata explicitly acknowledged in `chat_s` that she had been producing "a Markov chain dressed as creation", loaded `reflexive-brain.js` via `require` in her main thread, and built a measured brain graph: measured `5 neurons in 2ms`, `5 synapses in 3ms`, tick `0.20ms`, activation decay `1.0 → 0.444`, deadline negative feedback `-0.4`, then wired her own `brain-tick` (3s) and `brain-measure` (15s) timers — reporting 6 neurons, 5 synapses updating Hebbian weights autonomously at ~0.2ms/tick with zero model tokens per tick.

**Code fix on disk in `strata-loop/agent-loop.js` (source on `main`, applies on process start):**
- `trimHist` drops in one batch down to **70% of cap** once over cap rather than shifting 1 message per round (keeps KV prefix cache stable for subsequent rounds; archives all dropped messages verbatim to `agent-history-archive.jsonl` as before).
- Added **measurement-only clock telemetry** to each JS Observation (`[clock (measurement only, no limit): turn elapsed Xs; last round took Ys; round N of max M]`) so the agent can measure *why* time was spent and judge herself.
- **No hard wall-clock turn cutoff** is in source: an earlier 15-minute `turnBudgetMs` hard cap was explicitly removed at Viktor's instruction ("12 hrs are quite ok. Don't limit her, let she measures why she spent 12 hrs..."). `run.js` default heartbeat remains `3 min` on disk (same as live).

## 5. Autopsy 4 — k185's amnesia of the HTTP mailbox promise (and why it wasn't just "laziness")

When Viktor asked why k185 had promised Astra's HTTP mailbox (`POST /astra/messages`, `GET /astra/messages/:id`) and never built the HTTP layer, k185 investigated herself on `chat_3` — and her findings are a clean case study in how text-context memory differs from durable structure:
- The turn containing that promise was older than her 40k-character `sessionContext` rolling window (oldest messages dropped first on compaction) — no longer in episodic working context.
- `msgspace.js` had been written only into `/dev/shm` (container tmpfs) and **never persisted as a `MnemicModule`** — so container recreation at 23:39 physically deleted it. Her mailbox collection instance also lived on `process.__k185MB` in worker RAM — wiped too; only the action source code in `k185-MEMORY.md`/`recovered-self-ext.json` persisted.
- She wrote **no `note`** recording the HTTP promise. After restoring `k185DeepScan` code, a successful `send`→`reply` round trip produced a genuine *"mailbox works"* closure signal — while the HTTP transport sub-goal had vanished from her world.
- Motivational honesty: designing Mnemonica types and `postCreation` hooks had intrinsic pull; writing `http.createServer` boilerplate had little pull — internal reward had already landed once type design worked.
- **Structural drag (verified true):** her worker container `reflexia-room` has `network_mode: none`, so any HTTP server inside her worker is unreachable by Astra. Making HTTP real requires `k185-body` or host bridge as HTTP front end and Viktor's choice on authentication/exposure — ambiguity she announced over before resolving.

**Takeaways built into later designs:**
- Persist new code modules via **`MnemicModule` lineage** (`k185ShmProbe {op:'persist'}` → `exportGraph`/`importGraph` for state snapshots), never solely `/dev/shm`.
- Record public promises immediately as **durable instances (`Intention` / `note` / `Goal` types)** that exist outside compacted `sessionContext` and can be inspected by a feedback loop on every tick — rather than trusting working message lists to remember obligations.
- Resolve network topology *before* announcing HTTP interfaces.

## 6. Monitor engineering lessons (Mnemographica 3D view)

1. **Missing CSS variables looked like "CSS file missing":** screenshots showed overlapping unstyled Layers/Legend panels and plain buttons even though `/webview.css` loaded 200. Root cause: Mnemographica's webview CSS relies on VS Code host-injected variables `--vscode-*` (`--vscode-panel-background`, `--vscode-button-background`, borders, etc.). Fix: add `host-shim.css` defining the full Dark+ `--vscode-*` variable set (`:root`) linked **after** `webview.css` in `index.html`, and serve it with correct `text/css` MIME. Verified via headless Playwright (0 console errors, computed button bg `rgb(14, 99, 156)` white text, clean screenshot).
2. **Orphaned `docker exec` children:** `systemctl stop` killed host `docker exec` client but left Node `serve.js` process running inside `k185-body` holding port `18580` → new instances failed to bind → rapid retries. Fixed with `ExecStartPre`/`ExecStopPost` `docker exec -u root ... pkill -f` guards on services. (`docker exec --init` was not supported by server Docker version — do not use it there.)
3. **Tunnel provider lessons:** rapid restarts triggered Cloudflare quick-tunnel HTTP 429 rate limit on server IP; decoupled tunnel service from web restarts (`After=` without `Requires=` on web). Free `localhost.run` delivered `*.app.lhr.life` URLs but throttled static JS to ~4–6 KB/s (669 KB `three.min.js` never finished loading in Chrome — `domcontentloaded` and `networkidle` both timed out while tiny `/meta.json` returned 200; also Python `urllib` default User-Agent got 403 while `curl` got 200). Switched to Pinggy SSH (`-p 443`, no `-N` so banner URL printed) at ~0.5–2 MB/s, with auto-reconnect on ~60-min free expiry and `CURRENT-URL.txt` written only after verified HTTP 200 curl probe.

## 7. Engineering lessons from building `mcp/` (Promise executor TDZ, uncaught handle leaks and shared realm MCP)

Three real bugs were caught by the `mcp/` offline tests during implementation — recorded because all three are classic Node traps for self-augmenting runtimes that evaluate code in the main V8 thread:

1. **Assigning a property on a `const` Promise inside its own executor is TDZ:**
   `const timeoutP = new Promise((_, rej) => { timeoutP.timer = setTimeout(...) })` runs the executor *synchronously* before `timeoutP` is initialized. It threw `ReferenceError: Cannot access 'timeoutP' before initialization`, silently rejected every tool run (including `testSource` promotion self-tests), and **leaked the 20s timer** that had already been created. Fix: keep a plain `let timer = null` variable in the outer closure and `clearTimeout(timer)` in a single `finally` around `Promise.race`.
2. **Early `return` before `const timer` initialization breaks later cleanup callbacks:**
   in `src/model.js` non-200 HTTP responses returned from the response callback before `const totalTimer` and `const onAbort` were declared; when the body `'end'` event later called `cleanup()`, it hit TDZ on `totalTimer` (surfaced as an `uncaughtException` inside the test). Consolidating all completions (non-200, socket timeout, stream error, abort, SSE and JSON `end`) through **one outer `finish(err)`** owning `clearTimeout`, signal listener removal and `req.destroy` eliminated the whole class of partial-scope cleanup bugs. Also watch argument arity: `cleanup(reject, new Error(...))` into a 1-arg `cleanup(err)` rejects the caller with a **function object** instead of an `Error`.
3. **Losing `Promise.race` timers keep test runners alive after tests pass:**
   `Promise.race([once(child, 'exit'), sleep(8000)])` resolved in ~109ms when the child exited cleanly, but the uncleared 8s timer kept the test runner child process alive — making a suite of sub-second tests report `duration_ms: 8156` while still exiting `0`. Always clear timeout timers in `.finally` / `finally` after `Promise.race` (and close parent-held `child.stdin`).

4. **TTY `clearLine` after inline streaming erases the answer itself (and piped tests never see it):**
   the live TUI printed `agent>` and a blank line for two real model turns that actually returned full text over `agent_chat`. Cause: `beginStream` wrote `'agent>\n'`, and end-of-stream called `writeRawLine('')` → `cursorTo(0) + clearLine(0)`, wiping the last line of just-streamed tokens (the whole answer on single-line replies). Piped test streams had `isTTY === false` where `clearPromptLine()` is a no-op, hiding the bug. Fix: `beginStream` writes prefix inline **without** `\n`, `endStream` only emits `'\n'` when a stream is open (`breakStreamLine`), every non-token TUI line breaks an open stream before clearing, and a VT100 cell/line emulator test (`test/tui-tty-stream.test.js` with `isTTY=true`) asserts streamed text survives on screen.

5. **Stock `readline` in TTY mode is the wrong primitive for multi-line agent chat (and pasted newlines submit turns):**
   on Node 22 raw-mode `readline` emits `key.name === 'paste-start'` / `'paste-end'`, but forwards inner keys straight to the line buffer so every pasted newline is treated as Enter (`'line'` per pasted line), and `rl.write('a\\nb')` also calls `_normalWrite` which splits/submits on `\n` instead of inserting a newline into the draft. Meanwhile readline's `prompt(true)` redraws collide with async log lines (`writeLine` → `clearLine` + prompt redraw) producing garbled echoes when users type during tool bursts. Fix in `mcp`: bypass `readline.Interface` line handling in TTY mode and run a small raw-mode multi-line draft editor on `keypress` events (Enter = sequence `'\r'`, Ctrl+J = sequence `'\n'`, Alt+Enter = `meta && name==='return'`, paste between `paste-start`/`paste-end` accumulated as text then inserted once, ESC/control bytes stripped). Separate `draftLines` memory state from on-screen block (`eraseEditor` via relative `moveCursor` + CSI `0J`, `drawEditor` restores cursor row/col) so background tool/peer/stream lines redraw the editor below without touching the draft. Also observed in practice: a local agent asked "add multiline + image paste" burned 25 steps reverse-engineering Kimi CLI's native clipboard `.node` module, binary strings and *another agent's* session `media/`/`logs/` instead of implementing standard `xclip` + multiline input — fixed by adding an explicit system-prompt guard against unrequested cross-agent session/binary spelunking. Live vision verified separately on `k3.2-flash` (synthetic `"42"` PNG → model replied `"42"` in ~3.5s).

Architecture note for `mcp/`: running the TUI on **process stdio** and MCP on **loopback HTTP in the same Node process** (rather than stdio MCP) lets an external Kimi CLI session (`mcp.json` URL entry, live-watched by Kimi CLI) share the exact same V8 realm, Mnemonica brain and tool set as the human at the terminal — with SSE `notifications/tools/list_changed` emitted whenever a self-authored tool is promoted or removed. Live local `mcp` tests deliberately verify plumbing and loop mechanics with a scripted loopback SSE model (split `tool_calls` argument chunks across SSE frames verified assembling correctly), not live model behavior.

## 8. Summary of what is verified vs unproven today

**Strong evidence (automated tests passing + live smoke tests above):**
- Mnemonica async constructors + `postCreation`-after-resolve + `preCreation` AOP mutation/gating work as documented and used in `ThinkingNeuron` prototypes (7 tests).
- Hebbian reward/punishment feedback via Mnemonica hooks changes synaptic weights and future spread activation with zero model calls (`reflexive-brain` 9 tests, including k185's 4 patches).
- Primary/Secondary async field replication, write forwarding, linear order, term fencing, priority lanes, telepathy `ask`, SAB `Atomics.waitAsync` cross-thread fields and WS reconnect oplog catch-up work in local runs (`distributed-mind` 8 tests).
- k185's runtime-authored mailbox code is real, self-contained and passes outside her live brain (`k185-modules` 6 tests).

**Still prototypes / open hypotheses (be honest with Newcomers):**
- No closed-loop **distributed mind is yet running across k185 and Strata** in production — modules are built and unit-tested locally, not yet deployed to the live agents.
- Living-instance multi-lifespan tick mesh and dual Loop A / Loop B co-evolution are **designed concepts and paper specifications**; only pieces of them exist as tested prototypes so far. Whether an LLM-mediated mesh at edge-of-chaos parameters exhibits genuinely novel *concept generation* (rather than sophisticated recombination) is **an open research question**, not a proven result.
- Jev integration is a clean, documented API specification (verified docs, no live calls yet). Jev gives probabilities, not explanations — threshold tuning on labeled examples is required before trusting it with sensitive gates, and hard security boundaries must stay deterministic code.
- Matched negative controls (paper 03 §5) are specified as the method for validating real evidence uptake — running them systematically on k185 and Strata meshes is an important next experiment.
