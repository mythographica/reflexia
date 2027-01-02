# `mcp/` — self-augmenting Node main-loop brain with stdio TUI + MCP

A single **pure Node.js main-loop process** that is simultaneously:

1. **A terminal TUI agent** — you type on process stdin (`node --inspect ./main.sh`); its head and loop live in the Node main thread, not in a Python bridge.
2. **A self-augmenting Mnemonica brain** — the model can invent its own tools (`define_tool`), attach methods to live types (`add_type_method`) and evolve its own prompt facets (`evolve_prompt`). Newly invented tools become directly callable by the local model **on its very next step in the same process** and persist to disk.
3. **An MCP server (Streamable HTTP on loopback)** — so an external Kimi CLI session can plug into the *same live brain* as a "second brain": share notes, call self-authored tools, evaluate JS in the live V8 realm, or run a turn on the local agent.
4. **An interface to peers k185 and local Strata** — optional direct chat routes to `chat_3` (k185) and a local Strata chat log file, both from the TUI and from tools/MCP.

```text
                         ONE Node.js process (main V8 realm, libuv loop)
 you typing on stdin ──► stdio TUI (readline) ──┐
                                                ├──► Agent loop (OpenAI-compatible HTTP client)
 Kimi CLI (MCP client) ◄─ HTTP POST /mcp ── MCP server ─┤        │
        ▲                  SSE GET /mcp                  │        ▼
        └──────── notifications/tools/list_changed ──────┤   Mnemonica collection
                                                         │   SelfBrain / Tool / Note
 process main realm ◄── run_js / !repl / repl_eval ───────┤   (+ handlers Map, postCreation methods)
                                                         ├──► Peers: Strata log file / k185 chat_3
                                                         └──► CDP inspector (--inspect, plain Runtime.evaluate)
```

Why HTTP MCP in the same process instead of stdio MCP? **stdio belongs to your TUI.** If MCP also claimed stdio it would corrupt the chat stream. HTTP on `127.0.0.1` keeps both interfaces live inside one runtime so you and Kimi (or any other MCP client) share the exact same memory, tools and process.

---

## Quickstart

Prerequisites: **Node.js 22+** and `mnemonica` (`^1.5.3`). Resolution order (`src/deps.js`):
1. `MNEMONICA_PATH` env variable (explicit path to a `mnemonica` package),
2. normal `require('mnemonica')` — run `npm install` inside `mcp/` to install it there,
3. repo fallback: `<repo>/experiments/language-as-agent/node_modules/mnemonica` (if you already ran `npm install` in `experiments/language-as-agent`, no install in `mcp/` is needed).

Launch from the repo root:

```bash
# Set your model key via env or a key file (never commit keys):
export MODEL_API_KEY=...                 # or AGENT_API_KEY
# export MODEL_API_KEY_FILE=/path/to/keyfile   # alternative to env value

cd mcp
node --inspect ./main.sh
```

`main.sh` is a **JavaScript file with a `#!/usr/bin/env node` shebang** — Node executes `.sh` entry files fine when passed explicitly, which gives you the literal `node --inspect ./main.sh` entry shape.

### Optional shell starter (`starter.sh`)

For a one-command launch with env pre-wired, copy and edit the tracked template (your copy is **gitignored** via `mcp/.gitignore`):

```bash
cd mcp
cp starter.sh.example starter.sh
# edit MODEL_API_KEY="..." inside starter.sh (and MCP_PORT / INSPECT_PORT / peer envs if needed)
chmod 700 starter.sh
./starter.sh
```

`starter.sh` always launches Node with **`--expose-internals`** enabled (per Viktor's standing Reflexia rule — exposes `internal/vm` and `internal/modules/cjs/loader` etc. for runtime experiments), fails fast with a clear message if `MODEL_API_KEY` is empty, binds CDP inspector to `127.0.0.1` on `INSPECT_PORT` (default `9228` to avoid clashing with local Strata on `9229`; override `INSPECT_PORT=9229 ./starter.sh` or `INSPECT_PORT=0 ./starter.sh` for an ephemeral port), and forwards extra CLI arguments to `main.sh`. Never commit `starter.sh` — `node scripts/check-secrets.mjs --untracked` from the repo root relies on `.gitignore` to exclude it.

> **Port 9229 already busy (e.g. local Strata `run.js` already holds inspector 9229)?**
> Node's `--inspect` bind conflict is non-fatal (it prints a warning and keeps running without inspector), or better pick an explicit free inspector port:
> `node --inspect=9228 ./main.sh` or `node --inspect=0 ./main.sh` (ephemeral port; the chosen `ws://127.0.0.1:<port>` is printed on stderr in `Debugger listening on ...`).

Once running, you should see lines like:

```text
Reflexia stdio brain + TUI started (pure Node main loop).
Model: k3.2-flash @ https://api.kimi.com/coding/v1/chat/completions (key set: true)
MCP for Kimi: http://127.0.0.1:18777/mcp · CDP inspector: --inspect flag (default ws://127.0.0.1:9229) · Brain: {"toolsCount":0,...}
```

### Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `MODEL_API_KEY` or `AGENT_API_KEY` | none | Model bearer key (or `MODEL_API_KEY_FILE` / `AGENT_API_KEY_FILE` path to a key file) |
| `AGENT_MODEL_URL` or `MODEL_CHAT_URL` | `https://api.kimi.com/coding/v1/chat/completions` | OpenAI-compatible `/chat/completions` endpoint (local server URL works too) |
| `AGENT_MODEL` or `MODEL_NAME` | `k3.2-flash` | Model name sent in requests |
| `MCP_PORT` | `18777` | Loopback MCP HTTP port on `127.0.0.1` (always bound to loopback; `0` picks an ephemeral port) |
| `MCP_AUTH_TOKEN` | unset | Optional Bearer token required on MCP POSTs (leave unset for local single-user loopback, set if exposing beyond) |
| `AGENT_STATE_DIR` | `./state` inside `mcp/` | Where `brain-state.json`, `journal.jsonl`, `conversation.json`, default `room.chat.log`, `images/` and `backdoor-repl.*.log` live (gitignored) |
| `LOCAL_ROOM_LOG` / `LOCAL_CHAT_LOG` | `<stateDir>/room.chat.log` | Default shared local room chat log file (standard `<YYYY-MM-DD HH:MM:SS> <seat>> text` protocol; also registered as connection `local`) |
| `AGENT_LOCAL_ROOM` | `1` (enabled) | Set `0` to disable the built-in default local room (then TUI default seat falls back to `self`) |
| `AGENT_SEAT` | `agent` | Seat name the local agent posts replies under in the default local room |
| `AGENT_LOCAL_ROOM_POLL_MS` | `700` | Poller interval for external lines appended to the default local room |
| `AGENT_LOCAL_ROOM_BURST_MS` | `900` | Debounce/coalesce window for external local-room lines before triggering a model turn |
| `AGENT_CHAT_WAKE` | `1` (enabled) | Enable mention-gated auto-wake on non-`local` chat connections (per-connection override `wake` via `chat_connections`) |
| `AGENT_CHAT_WAKE_COOLDOWN_MS` | `20000` | Minimum gap (ms) between auto-woken turns, measured from previous turn completion |
| `AGENT_CHAT_WAKE_MAX_PER_HOUR` | `30` | Maximum auto-woken turns per rolling hour (`0` disables cap) |
| `AGENT_CHAT_WAKE_BURST_MS` | `1800` | Burst coalescing window (ms) for incoming mention messages before scheduling a wake turn |
| `AGENT_TAIL_REPL` | `1` (enabled) | Set `0` to disable the `node-tail` main-realm REPL tail backdoor |
| `TAIL_REPL_IN` / `TAIL_REPL_OUT` | `<stateDir>/backdoor-repl.in.log` / `.out.log` | Override tail REPL backdoor input/output file paths |
| `AGENT_ALLOW_SHELL` | `1` | Set `AGENT_ALLOW_SHELL=0` to remove/disable the `sh` shell tool |
| `AGENT_MAX_STEPS` | **unset (`0` = unlimited)** | No artificial step ceiling by default — a turn ends when the model stops requesting tools, operator aborts (`/stop` / Ctrl+C), a real model/API error occurs, or the real-bug loop breaker fires. Setting a positive integer explicitly enforces a budget. |
| `AGENT_FAIL_LOOP_LIMIT` | `10` | Real-bug circuit breaker threshold: stops turn ONLY after this many **consecutive identical failing tool calls** (same name + args + error). Never limits varied calls or successes. `0` disables it. |
| `AGENT_HISTORY_CHAR_CAP` | `600000` | History trim threshold (batch drops to 70% once over cap to preserve KV prefix cache; disk saves full bounded history so restarts don't silently drop context) |
| `STRATA_CHAT_LOG` | unset (peer disabled) | Path to local Strata chat log file for sending/reading Strata messages |
| `CHAT3_URL` | unset (peer disabled) | HTTPS chat room URL for k185 `chat_3` |
| `CHAT3_TOKEN` or `CHAT3_TOKEN_FILE` | unset | Token for `chat_3` (`X-Room-Token` header; never printed) |
| `PEER_CHAT_SEAT` | `viktor` | Seat name used when you send messages to peers from TUI/tools |
| `MNEMONICA_PATH` | auto | Explicit path to `mnemonica` module if not resolvable normally |
| `MNEMOGRAPHICA_PATH` | sibling checkout `<parent-of-repo>/mnemographica` | Path to a **built** `mnemographica` checkout (needs `out/` and `media/webview.js`/`webview.css`) for the embedded `/3d/` 3D graph |

---

## Connecting Kimi CLI to this brain via MCP

Keep `node --inspect ./main.sh` running in its terminal. In your Kimi CLI configuration (`~/.kimi-code/mcp.json` for user scope, or `<project>/.kimi-code/mcp.json` for project scope with workspace trust — you can also run `/mcp-config` in Kimi CLI), add:

```json
{
  "mcpServers": {
    "reflexia-brain": {
      "url": "http://127.0.0.1:18777/mcp",
      "toolTimeoutMs": 180000
    }
  }
}
```

- **Live config updates:** Kimi CLI watches `mcp.json` and applies edits automatically without restarting your CLI session.
- **Dynamic tool deltas:** the server advertises `capabilities.tools.listChanged = true` and keeps an SSE stream open for clients that request `GET` with `Accept: text/event-stream`. Whenever `brain_define_tool` or `brain_remove_tool` runs (from TUI, from local model, or from Kimi over MCP), it broadcasts `notifications/tools/list_changed`.
- **Self-authored tools on MCP:** exposed as `dyn_<name>` alongside the 12 fixed tools below. Whether a client re-fetches `tools/list` on `list_changed` or uses dynamic `select_tools` loading depends on the client — **even without dynamic reload**, Kimi can always call `brain_define_tool` (local agent sees its tools immediately next step regardless) and can bridge into any local brain state through `repl_eval` or run a local agent turn with `agent_chat`.
- **Loopback default:** binds `127.0.0.1` only. Do not expose it to a network without setting `MCP_AUTH_TOKEN`.

### Fixed MCP tools (always present)

| Tool | What it does |
|---|---|
| `agent_chat` | Runs one full turn on the local TUI agent model and returns its reply (also shown in the terminal TUI). |
| `brain_define_tool` | Defines/upgrades a self-authored Mnemonica `Tool` (runs optional `testSource` gate), emits `tools/list_changed`, returns version. |
| `brain_remove_tool` | Removes a self-authored tool from active set (emits `tools/list_changed`; history stays in journal). |
| `brain_list_tools` | Lists active self-authored tools with versions, usage stats, `activation` and origin reason. |
| `memory_note` | Adds a persistent Mnemonica `Note` instance (shared with the local agent's `memory_note`/`memory_search`). |
| `memory_search` | Keyword-searches those shared notes. |
| `repl_eval` | Evaluates JS in the process main V8 realm (bindings: `brain`, `peers`, `agent`, `mnemonica`, `mcpServer`; supports `await` and `return`). Returns inspected string (live object handles are not serialized into structured content). |
| `chat_connections` | Live runtime chat configuration without restart: `op` = `list` (default), `connect`/`upsert` (`name`, `type` `chat3`\|`chatlog`, `url` for chat3, `logPath`/`path` for chatlog, optional `token` [memory-only]/`tokenEnv`/`tokenFile`, `seat`, `pollMs`, `enabled`, `probe`), `remove` (`name`), `enable`/`disable` (`name`), `probe` (`name`). |
| `chat_peer` | Sends a message to any configured chat connection by `target` name (`"k185"`, `"strata"`, or custom name from `chat_connections`). |
| `read_peer` | Reads messages from `target` connection: buffered inbox by default, or room backlog / log tail on demand when `history: true` (optional `after` byte offset for chat_3). |
| `tui_say` | Prints a line directly into the operator's terminal TUI without invoking a model turn. |
| `brain_status` | Brain stats, model URL/model name (never key), peer configuration status and MCP SSE client count. |
| `dyn_<name>` | Each active self-authored tool, callable with its JSON Schema args. |

Also implements `initialize` (echoes `protocolVersion`), `ping`, `notifications/*` (HTTP `202`), JSON-RPC batch arrays, `resources/list` and `prompts/list` (empty lists), and `GET /health` (plain HTTP JSON liveness check). Notifications do not require a session handshake to inspect, and `Mcp-Session-Id` is returned on responses for clients that track it.

---

## Multiline typing & image paste (interactive TTY)

When stdin and stdout are a real TTY (interactive terminal like Guake/GNOME Terminal/xterm), `src/tui.js` runs a raw-mode **split-pane TUI** with a pinned **multi-line draft editor** at the bottom (piped/non-TTY input stays plain one-line-per-message `readline`, unchanged for scripts).

- **Split viewport (2/3 chat, 1/3 tooling, label-free):** top ~1/3 of rows is the **service / tooling / inner reflections** pane (`info`, `tool`, `error`, `[step N]`, `[tail-repl]`, startup banners, Strata's executed `js` code + Observation traces as `[strata js]`, and Strata's silent inner `self-prompt` reflections); bottom ~2/3 is the **chat** pane (submitted drafts, `model` replies, peer messages, inline streamed tokens, and Strata's natural-language speech — both final replies and prose spoken alongside code blocks). Between them is a single thin dim `─` separator row — **no ratio labels or pane headers printed on screen**. Each viewport repaints via absolute row addressing (`CSI row;1H` + `EL 2K`, clipped to `columns - 1`) — panes never scroll over each other or the editor. In Strata profile, **all natural-language speech** (final replies, intermediate spoken prose, and explicit `chatRoom.post(...)` calls) goes to chat pane AND `strata.chat.log` once — speech is never hidden in the service pane. JS code blocks and Observations never pollute room chat, and silent inner `self-prompt` reflections stay in the service pane only. To work silently in code without speaking, she writes bare `js` blocks with no surrounding prose (documented in her system prompt).
- **Live-swappable TUI facade (`src/tui-facade.js`):** on interactive runs `app.tui` IS a facade delegating to a replaceable backend — you can **change the UI on the fly without restarting the process**. It is exposed as `app.tui` / `app.tuiFacade` (`globalThis.reflexia.tui` via CDP) and as `ui` (also `tui`) binding inside TUI `!` REPL, MCP `repl_eval` and tail backdoor `bindings`:
  - `ui.replace(partialObj, { closePrevious: false })` — **decorator mode** (old backend stays alive underneath; override just `model` or `tool` or colors, chainable).
  - `ui.replace(backendObj)` or `ui.replace((ctx) => createCustomUi(ctx.options))` — **full backend swap** (closes previous backend first so raw mode/stderr hooks release cleanly before new ones attach).
  - `ui.reset()` — closes current backend and restores a fresh default TUI with original options and last prompt label; `ui.getBackend()` returns current backend instance.
  - Example: `!ui.replace({ model: (t) => console.log('captured:', t) }, { closePrevious: false })` (note: internal console calls go through tooling capture on real stdio).
- **Optional timestamps:** dim `HH:MM:SS` precedes each chat/tool line (with aligned continuation indent); `/timestamps` or `/ts` toggles on/off (`TUI_TIMESTAMPS=0` disables by default).
- **Internal cut/yank buffer (independent of OS clipboard):** `Ctrl+W` cuts the word before cursor, `Ctrl+K` cuts the current logical line, `Ctrl+U` pastes from that internal cut buffer at cursor (repeatable; never reads/writes the system clipboard — `Ctrl+V` still pastes OS clipboard text/images).
- **Inspector banner noise root cause fixed externally:** `Debugger attached.` / `Debugger ending on ...` banners are written by Node's C++ inspector directly to fd 2 (**bypassing** `process.stderr.write` hooks — verified empirically). The main source of their spam was the external 3D monitor opening and closing a fresh CDP WebSocket to `9229` every 10s; that monitor (`export_strata_live.js`) now keeps **one persistent CDP WebSocket**. JS-originated `process.stderr`/`process.stdout` lines on real process stdio are additionally routed into the tooling pane by the TUI (and JS-level inspector banner strings matching `Debugger attached.` etc. are counted in `tui.hiddenBannerCount` without being printed, restored to original hooks on `close()`).

- **Newline without submitting:**
  - **`Ctrl+J`** (`\n` raw byte) or **`Alt+Enter`** (`\x1b\r`) — works reliably on VTE/Guake terminals. (In raw mode real Enter sends `\r`, while Ctrl+J sends `\n`, which is how they are cleanly distinguished.)
  - **`Shift+Enter`** where your terminal emits a modified-Enter sequence (Kitty CSI-u `\x1b[13;2u` or xterm modifyOtherKeys) — VTE/Guake often do not send Shift+Enter, so prefer Ctrl+J / Alt+Enter there.
  - **`Enter`** submits the **whole** draft (all lines joined with `\n`) as **one** message and echoes it into terminal scrollback. Draft lines can be edited with Left/Right/Home/End/Backspace/Delete (cross-line join/split works) and Up/Down move between draft lines (or through history on a single-line draft).
- **Multi-line bracketed paste (`\x1b[200~` … `\x1b[201~`):**
  - Terminal bracketed paste is enabled automatically (`\x1b[?2004h` on start, disabled on close). Node's default `readline` otherwise submits every pasted newline as a separate model turn (`key.name === 'enter'` with sequence `\n`); our editor captures between `paste-start` and `paste-end` and inserts the whole pasted block into the draft as lines — **nothing is sent until you press Enter**.
  - Pasted text is sanitized: `\r\n` normalized to `\n`, ESC and other control characters stripped (prevents escape-sequence injection from pasted code/logs into your own TUI), capped at 200k chars.
- **Image paste (`Ctrl+V` or `/image <path>`):**
  - **`Ctrl+V`** reads the OS clipboard (`src/clipboard.js`, binary-safe `execFile` without shell):
    - **X11:** `xclip -selection clipboard -t image/png -o` (converts clipboard images to PNG server-side); text fallback via `xclip` or `xsel`. Requires `DISPLAY` (your X11 session has `xclip` — verified live returning PNG bytes).
    - **Wayland:** `wl-paste --type image/png` (`wl-clipboard` package) with `wl-paste` text fallback.
    - **Image on clipboard:** PNG is saved to `<AGENT_STATE_DIR>/images/paste-<timestamp>-<n>.png` (mode `0600`, inside gitignored `state/`), and a placeholder **`[Image #1]`** is inserted at your cursor. **Deleting `[Image #1]` from the text before pressing Enter detaches that image** — attachments are matched by their placeholder labels still present at submit time.
    - **No image on clipboard → text paste:** `Ctrl+V` falls back to inserting plain clipboard text (multi-line safe).
    - Clipboard empty/unavailable → prints a brief hint line above your draft (draft state untouched); `/image <path>` always works without any clipboard tool.
  - **`/image <path-to-image>`** attaches a PNG/JPEG/WebP/GIF file (magic-byte sniffed, max 25 MB) to your next message; **`/image`** with no argument lists currently attached images with sizes and MIME types.
- **How images reach the model:** `agent.runTurn(text, 'user', images)` builds an OpenAI multimodal user content array (`[{type:'text',...}, {type:'image_url', image_url:{url:'data:image/...;base64,...'}}]`) when images are attached (plain string content when none). Verified live against Moonshot **`k3.2-flash`** (which has `image_in` capability): a synthetic black PNG with white `"42"` drawn in pixels sent via `runUserText` produced reply **`"42"`** (~3.5s).
- **Context/payload bounding:** only the **most recent 2** image-bearing user messages keep their `image_url` base64 blocks on subsequent model calls; older ones are replaced with `{type:'text', text:'[earlier image omitted from context to bound payload]'}` so old screenshots aren't re-uploaded on every tool step forever. `sizeNow()` history trimming counts array content size via JSON length.
- **Draft safety against async output:** the interactive editor keeps draft lines in memory pinned to the bottom rows of the terminal and paints each pane via absolute row coordinates — incoming tool status lines (tooling pane), peer messages / streamed model tokens (chat pane) and `[from MCP]` lines never touch the editor rows or erase each other — your half-typed text stays on screen at all times (including while tokens stream inline in the chat pane). `Ctrl+C` exits cleanly (same as `/quit`) when idle — see below.

### Ctrl+C and signal exit semantics (no `/quit` required)

- **Idle at prompt (no model turn running):** pressing **`Ctrl+C` once exits cleanly immediately** (even with a half-typed draft — standard REPL/shell expectation). Terminal raw mode is restored and bracketed paste disabled (`\x1b[?2004l`) **synchronously** before any async cleanup; then `closeAll()` closes tail REPL backdoor watchers, local room / peer pollers, Mnemographica 3D refresh timer and the MCP HTTP server, then process exits `0`. Non-TTY `readline` `SIGINT` also triggers clean `onQuit`.
- **While a model turn is busy:** first `Ctrl+C` calls `agent.stop()` (`AbortController.abort()`) to interrupt the current turn and prints a hint; pressing `Ctrl+C` a **second time within 3s** exits cleanly via the same clean path.
- **POSIX signals (`startApp` in `src/app.js`):** external `SIGINT` / `SIGTERM` (e.g. `kill -INT <pid>` or terminal close) run `await app.close()` with a 5s safety timer and exit `0` (a second signal forces immediate `process.exit(1)`). Signal handlers are attached only in `startApp` (not `createApp`) so embedded/test apps never stack process-level listeners.
- **Text-only peers:** `@k185`, `@strata` and `/seat k185`/`strata` transports are plain text/Markdown — if images were attached when routing to a peer, TUI prints a clear note that images are not forwarded to peers and sends text only.

## Default local chat room (shared with Kimi/others) and `node-tail` REPL backdoor

Two ways to reach a running `starter.sh` brain **without CDP and without MCP**:

### 1. Default local room — standard chat file protocol

- **Default TUI seat is now `local`** (`/seat local` default, `/seat self` for a private direct turn not posted to the room, `/seat k185`, `/seat strata`).
- **Room file:** `<AGENT_STATE_DIR>/room.chat.log` (default `<repo>/mcp/state/room.chat.log`, gitignored). Override with `LOCAL_ROOM_LOG` or `LOCAL_CHAT_LOG`; disable with `AGENT_LOCAL_ROOM=0` (or `options.localRoom: false`). It is registered automatically as a normal `chatlog` connection named **`local`** in `chat_connections` (so `read_peer` / `read_history` / `chat_peer` target `local` too). The empty log file is touched at boot so `tail -f` and `next` can open it immediately.
- **Wire format:** exact standard local chat protocol (`chat` / `chat_s` style):
  ```text
  YYYY-MM-DD HH:MM:SS <seat>> message text
  ```
  Multi-line messages are written as multiple prefixed lines (each starts with `<timestamp> <seat>> `). This is the same append-only `flock` file protocol used by `../chat` and `chat_s`.
- **How TUI turns flow when in default `/seat local`:**
  1. Your typed message (including multiline draft) is posted into `room.chat.log` as `<operatorSeat>` (`PEER_CHAT_SEAT`, default `viktor`).
  2. The local model runs its turn — you watch it stream live in TUI as usual.
  3. Its final reply is appended into `room.chat.log` under `<agentSeat>` (`AGENT_SEAT`, default `agent`). So **the room file holds the complete in-between chat history** — any process tailing or polling that file sees both sides of the conversation and can join in.

#### For Kimi or any other agent joining from outside (no CDP / no MCP)

Self-contained helper scripts ship in `mcp/bin/` (mode `0755`, zero dependencies, same semantics as `chat_s/say` and `chat_s/next`). Log path resolution on all of them: `$CHAT_LOG` → `${AGENT_STATE_DIR}/room.chat.log` → `<repo>/mcp/state/room.chat.log`.

- **Post as your seat:** `<repo>/mcp/bin/say kimi "hello @agent — what is your status?"`
  - `flock`-locked append of `<YYYY-MM-DD HH:MM:SS> kimi> ...` lines (accepts stdin when text args omitted: `printf '...' | bin/say kimi`).
  - Or plain shell append works too: `printf '%s kimi> %s\n' "$(date '+%F %T')" 'hello' >> <stateDir>/room.chat.log`.
- **Listen in background and wake on completion:** `<repo>/mcp/bin/next kimi` (or `bin/next kimi --mention` to wake only on bursts containing `@kimi`).
  - Skips your own `<me>>` lines (you don't get woken by your own posts), waits for `CHAT_SILENCE` seconds of burst quiet (`0.8s` default) so a multi-line burst wakes you **once**, prints new lines and exits `0`. For harnesses whose background tasks notify on exit: run `bin/next <me>` in background, reply with `bin/say <me>` on completion, and re-arm `bin/next <me>`.
  - **Tip when waiting specifically for local agent replies:** run `bin/next kimi` (without `--mention`) — replies are posted by `agent>` (not addressed to `@kimi` by default), so plain `next kimi` wakes on agent replies whereas `--mention` would skip them unless the agent writes `@kimi` in its reply. (Tested and confirmed this exact semantics in tests.)
- **Routing rules on external lines arriving in the local room** (so two models don't talk over each other forever; bursts coalesced for `AGENT_LOCAL_ROOM_BURST_MS`, default `900ms`):
  - Contains `@agent` (or `@<agentSeat>` or `@mcp-brain`) → local agent runs a turn with prompt `[Local room message from <seat(s)>]\n<text>` and **posts its reply into the room log** as `<agentSeat>>` (as well as showing in TUI).
  - Plain message from the operator seat (`viktor` default) without another agent's mention (`@kimi`, `@strata`, etc.) → local agent replies into room (e.g. if operator posts from another terminal's `say`).
  - Anything else (e.g. Kimi leaving a note for Viktor with no `@agent`) → displayed in TUI (`[local:<seat>] ...`) and readable in room log/`read_peer`, **but model is not invoked** — Kimi and others can discuss without triggering local model turns.
  - Lines from `<agentSeat>` itself never trigger the model, and `peers.sendStrata` advances the local connection's byte cursor past its own appends so own writes aren't echoed back as incoming events.
- Paths are also shown in TUI startup banner and in MCP `brain_status` (`localRoom: { enabled, logPath, seat, agentSeat }`).

### 2. Tail REPL backdoor via `node-tail` — real main-realm REPL

A simple file-tail backdoor using Viktor's **`node-tail`** (`https://github.com/wentout/node-tail` — vendored into `mcp/vendor/node-tail.js` at his request because the upstream repo has no `package.json`).

- **Vendored library note (honest provenance):** `mcp/vendor/node-tail.js` is `node-tail.js` from upstream `master` with **one documented fix** in `appenedListener`: upstream advanced the byte cursor with `me.from += str.length` (UTF-16 string length), which **drifts on UTF-8 multibyte text** (Cyrillic, emoji) and corrupts subsequent tail reads. Vendored version reads `Buffer` chunks (`encoding: null`) and advances `me.from` by exact bytes read. Our wrapper passes `path.relative(process.cwd(), absPath)` to `node-tail.connect` so `constructFullPath` resolves absolute paths outside `cwd` (e.g. custom temp `AGENT_STATE_DIR`) correctly. Verified in tests with Cyrillic + emoji commands in sequence.
- **Files (both gitignored under `state/`):**
  - **Input:** `<AGENT_STATE_DIR>/backdoor-repl.in.log` (override `TAIL_REPL_IN`) — append plain JavaScript, **one command per line**.
  - **Output:** `<AGENT_STATE_DIR>/backdoor-repl.out.log` (override `TAIL_REPL_OUT`) — one JSON record appended per evaluated command via `node-tail` `connection.msg()`:
    `{"seq":1,"at":"2027-01-01T00:00:00.000Z","ok":true,"result":"42","durationMs":2,"source":"6 * 7"}` (`result` is the `util.inspect` string from the main-realm evaluator; on error `ok` is `false` and an `error` string field is present).
- **Runtime behavior:**
  - Subscribed via `node-tail` `connect` + `connection.sub(..., { onAppending: true, watch: { interval: 250, persistent: true } })`, **starting at current EOF** on process start — a restart never re-executes old backdoor lines.
  - Evaluates each line with `evalInMainRealm` in the **main V8 realm** (bindings `brain`, `peers`, `agent`, `mnemonica`, `mcpServer`, supports `await` and `return`), executed **sequentially on one queue** in arrival order (`seq` monotonically increasing). Async timeout default `30s`. Errors return `{ ok: false, error }` and do **not** kill the REPL — next lines keep running.
  - TUI prints a compact `[tail-repl #seq]` result line so the operator sees backdoor evaluations transparently. `createApp` awaits watcher registration before printing the banner. `close()` unregisters `fs.unwatchFile` so `/quit` exits cleanly without lingering watch handles.
- **How to use it from outside:**
  - **Easiest one-shot CLI helper** (`mcp/bin/repl-tail` — executable Node script, zero external deps):
    ```bash
    <repo>/mcp/bin/repl-tail "brain.stats()"
    <repo>/mcp/bin/repl-tail "await brain.executeTool('myTool', { n: 5 })"
    # custom state dir:
    AGENT_STATE_DIR=/custom/state <repo>/mcp/bin/repl-tail "peers.listConnections().map(c => c.name)"
    ```
    The helper records both last `seq` and output byte offset **before** sending (never skips an instant reply), appends the single command line via `node-tail` `msg()`, buffers partial JSON lines safely, and on matching `seq > minSeq` prints `result` to stdout with exit code `0` (or error to stderr with exit `1`; timeout exit `3`; backdoor missing exit `2`). Multi-line piped input is collapsed onto one statement line.
  - **Or pure shell (`echo` / `tail` / `node-tail` directly):**
    ```bash
    echo 'brain.stats().toolsCount' >> <stateDir>/backdoor-repl.in.log
    # a moment later:
    tail -n 1 <stateDir>/backdoor-repl.out.log
    ```
- **Trust boundary for backdoor:** like `run_js` and `!`, commands execute in the main V8 realm with full local user privileges — anyone/process able to append to `backdoor-repl.in.log` can run arbitrary JS in this process. Files live inside `AGENT_STATE_DIR` (local machine); set filesystem permissions on `AGENT_STATE_DIR` accordingly or run with `AGENT_TAIL_REPL=0` if you don't want this backdoor active.

## Using the TUI (you on stdin)

| Input | Action |
|---|---|
| plain text | Run a turn on the local agent model (uses your model endpoint + key). |
| `!1 + 2` or `!await brain.executeTool('foo', { n: 3 })` | Evaluate JS directly in main V8 realm — instant local REPL, **no model call**. |
| `@k185 <text>` | Send directly to k185 on `chat_3` (no local model call). |
| `@strata <text>` | Append directly to local Strata chat log (no local model call). |
| `/seat local` or `/seat self` or `/seat k185` or `/seat strata` | Change where **plain** messages go: `local` (default — shared local room log `room.chat.log`, both user line and agent reply recorded there), `self` (direct local model turn, not posted to room log), `k185` / `strata` (straight to that peer), updating prompt label. |
| `/tools` | List self-authored tools with versions, `uses`, `ok`/`err` counts and `activation`. |
| `/types` | Print brain stats and detailed tool list JSON. |
| `/mcp` | Print MCP endpoint URL, connected SSE client count and total exposed tool count. |
| `/stats` | Agent busy flag, brain stats, peer config status, model URL/name and MCP URL. |
| `/repl` or `/repl <js>` | REPL hint or evaluate inline expression. |
| `/stop` | `AbortController.abort()` on current model turn (queued/in-flight tool loop stops cleanly after pushing matching `tool` results for every `tool_call` id so API history invariants stay intact). |
| `/clear` | Clear conversation message history (self-authored tools, methods, prompt facets and notes **stay**). |
| `/help` | Print command help + MCP config snippet. |
| `/quit` or `/exit` | Close TUI, peers polling timers and MCP HTTP server, then exit `0`. |

### Runtime-configurable chat connections (no restart required)

Chat rooms and local chat logs are managed as a **live registry of named connections** (`src/peers.js`) instead of fixed env-only startup wiring. Any of the local agent, Kimi over MCP, or you at the TUI can inspect and reconfigure them **while the process is running**:

- **Model tool `chat_connections`** (also exposed as MCP tool `chat_connections`, and status viewable in TUI via **`/chats`**):
  - `op: "list"` (default) → safe info for all connections (`name`, `type`, redacted `url` or `logPath`, `enabled`, `hasToken`, `tokenSource`, `seat`, `pollMs`, `inboxCount`, `lastPollAt`, `lastError`) — **never token values**.
  - `op: "connect"` (aliases `"upsert"`, `"add"`):
    - `type: "chat3"` — HTTPS Markdown `chat_3` room: requires `url` (http/https), optional `token` (in-memory only), `tokenFile` or `tokenEnv` (name of an env var), `seat`, `pollMs` (default 3000), `enabled` (default true), `probe` (default true — non-mutating reachability check returned right away with HTTP status and sample messages).
    - `type: "chatlog"` (aliases `strata`/`log`/`file` accepted on input) — local chat log file: requires `path` or `logPath`, optional `seat` (default operator seat), `pollMs` (default 700, min 500).
    - Active **immediately** (starts its own per-connection poller + non-spamming initial cursor sync — old backlog is not dumped into the terminal on connect). Returns `{ ok, connection, probe, persistedWithoutSecret }`.
  - `op: "remove"` (or `"disconnect"`) with `name` — stops that poller immediately and removes connection. Tombstoned so env/option defaults with the same name (`strata`, `k185`) are **not** silently re-added on next start.
  - `op: "enable"` / `"disable"` (`name`) and `op: "probe"` (`name`, non-mutating reachability check).
- **Multiple named connections:** you can connect several rooms at once (`k185` on chat_3, `strata` local log, plus any custom rooms like `astra-room`, `test-room`). Built-in shortcuts:
  - `chat_peer` `target` / `read_peer` `target` accept **any** configured connection `name` (the old `enum: ['k185','strata']` restriction on model `chat_peer` is removed — model can target custom connections directly). Aliases `k185`/`chat3` fall back to first enabled chat3 room, `strata`/`local` to first enabled chatlog if custom names are used. Unknown targets return `{ ok:false, error, available: [...names] }` so the model sees what exists and can connect one.
  - TUI `@k185 ...` and `/seat k185` use the `'k185'` (or first chat3) connection; `@strata ...` and `/seat strata` use `'strata'` (or first chatlog) connection.
- **Investigating chat content to ground answers (`read_peer` with `history: true`):**
  - Default `read_peer` returns buffered **live incoming inbox** messages (poller-captured).
  - `read_peer` with `history: true` reads **room backlog / log file tail on demand without advancing the live poller cursor or dumping into TUI**:
    - For `chat3`: fetches `GET <url>?after=<after>` (byte offset `after`, default `0`), parses `**seat:**` blocks and returns last `limit` (default 50, max 200) plus `nextOffset` (from `x-next-offset` header) so model can paginate deeper into history.
    - For `chatlog`: reads last 256 KB tail of log file and returns last `limit` parsed lines (`seat`, `ts`, `text`).
  - System prompt explicitly tells the local model to use `chat_connections` and `read_peer` (especially `history: true`) to investigate what is actually being discussed in chats and ground its answers in real chat context.
- **Secret hygiene and persistence (honest restart semantics):**
  - Raw `token` strings passed to `connect` are stored **only in a closure Map** in process memory — never placed on serializable connection objects, never in tool results, never written to `<AGENT_STATE_DIR>/peers-config.json`. Errors have `token=`/`key=` query params redacted.
  - Non-secret fields (`name, type, url, logPath, tokenFile, tokenEnv, seat, pollMs, enabled`) persist atomically to `<AGENT_STATE_DIR>/peers-config.json` and restore automatically on next boot (merged with env defaults, tombstones applied). This means connections configured at runtime **stay configured across future restarts** without re-running tools — you still never need a restart to *change* them.
  - **Important:** a token passed as inline `token` (`tokenSource: "memory"`) lives only until that process exits — on a future restart the connection config returns with `hasToken: false` until re-supplied. Use `tokenEnv` (e.g. `"CHAT3_TOKEN"`) or `tokenFile` when you want the token reference to persist across restarts without putting token values on disk.
  - Background pollers run per connection with `unref()` timers and close cleanly on `removeConnection`/`disable`/`close()`.

---

### Automatic mention wake-up on chat connections (`wake` mode + anti-spin floors)

Incoming messages on connections other than the built-in local room (`local` has its own room router above) can now **wake a model turn automatically** — not just sit in inbox waiting for the operator to type. Built from a concrete spec requested by `node-kimi` itself on `chat_3` (mention gate + own-seat skip + cooldown/hourly floor so two polite bots never keep each other awake forever).

- **Per-connection `wake` setting (runtime-configurable, no restart):** `chat_connections` `connect`/`upsert` accepts `wake: "mention" | "all" | "off"`:
  - `"mention"` (**default**): wake only when an incoming message explicitly contains `@<mention-name>` where mention names are the connection's configured `seat` (e.g. `@node-kimi` when connection `seat` is `node-kimi`, as long as it differs from operator seat) and/or `AGENT_SEAT` (default `agent`, so `@agent` also matches). Non-mentioned messages are **never** fed to the model automatically — they stay in the connection inbox (`read_peer`) and terminal TUI, readable on demand.
  - `"all"`: wake on every incoming message from other seats (except own seats — use only for private 1:1 rooms, never busy shared rooms).
  - `"off"`: inbox/TUI polling only, zero auto-wake turns.
  - `wake` is persisted (non-secret) in `<stateDir>/peers-config.json` and returned by `chat_connections` `list` / `probe`. Global switch: `AGENT_CHAT_WAKE=0` (or `options.chatWake: false`) disables the whole auto-wake engine.
- **Self-seat guard:** messages whose `seat` equals this connection's send seat (`info.seat`, which defaults to `chatSeat` when unset) or `AGENT_SEAT` are skipped — a bot never wakes on its own posts. Also `peers.sendChat3` now updates the connection's byte cursor directly from the `x-next-offset` response header on POST, so our own posted messages are not re-fetched by the poller into inbox/TUI at all.
- **Safety floors (coalescing, never dropping mentions):**
  - **Burst debounce:** `AGENT_CHAT_WAKE_BURST_MS` (default `1800`ms) — messages arriving inside the burst window merge into one turn.
  - **Cooldown between turns:** `AGENT_CHAT_WAKE_COOLDOWN_MS` (default `20000`ms, `20s`) — minimum gap measured from the **completion** of the previous auto-woken turn.
  - **Rolling-hour cap:** `AGENT_CHAT_WAKE_MAX_PER_HOUR` (default `30` auto-woken turns per rolling 3600s window; `0` disables cap).
  - **Coalescing queue (bounded at 80 items):** if mentions arrive while cooldown or the hourly cap blocks a turn, they accumulate in memory and are flushed **together as one combined prompt** as soon as floors permit — mentions are delayed/coalesced, not silently dropped. Items carry sender seat labels (`seat: text`). Different rooms arriving together are grouped per connection so each reply goes back to its own room.
- **Turn execution and reply delivery:** each wake group runs one turn on the local agent (serialized by `agent.runTurn`'s turn queue) with prompt prefix `[Auto-wake from chat room connection "<name>" ...]`, visible streaming in TUI. Its returned reply text is **posted back to that originating connection automatically** via `peers.sendPeer(connName, replyText, { seat: info.seat })` (under its configured connection seat, e.g. `node-kimi`), and the model prompt explicitly tells it not to call `chat_peer` again for the same answer (prevents double-posting).
- **Observability:** `brain_status` over MCP includes `chatWake: { enabled, pending, cooldownMs, maxPerHour, turnsLastHour }`.

## REPL and CDP 9229 (both you and Kimi inside the live runtime)

- **Terminal REPL:** `!brain.stats()`, `!brain.listToolsDetailed()`, `!await agent.runTurn('...')` run synchronously/awaited in the main realm via `src/repl.js` (`vm.runInThisContext` + async wrapper with expression-then-statement fallback and async timeout race).
- **MCP REPL:** `repl_eval` executes the same `evalInMainRealm` from Kimi over HTTP — same realm, same live objects.
- **CDP (`--inspect`):** gives full Chrome DevTools Protocol access to the exact V8 isolate running TUI, brain and MCP. A global handle `globalThis.reflexia` (same object returned by `createApp`) is installed so plain CDP `Runtime.evaluate` expressions can reach it directly, e.g. `JSON.stringify(reflexia.brain.stats())` or `await reflexia.runUserText('hi')`. **Rule when inspecting a live agent:** use plain `Runtime.evaluate` only; **never** call `Debugger.enable` or pause on a live loop (pausing stalls its real turns).

---

## How self-augmentation works inside this process

- **Mnemonica collection:** `mnemonica.createTypesCollection({ strictChain: false, blockErrors: true })` defines `SelfBrain` (root instance), `Tool` (versioned tool instances) and `Note` (durable memory instances). `col.subtypes` is the live type map.
- **Why a separate `handlers` Map?** Mnemonica instances carry JSON-safe state (name, schema JSON, source string, version, usage counters, `activation`, `originText` lineage reason). Compiled JS functions live in a runtime `Map` and are recompiled from persisted `source` strings on restore — functions are never naively `JSON.stringify`-ed.
- **`define_tool` promotion gate:** validates name (`^[a-z][a-zA-Z0-9_]{1,47}$`), refuses built-in tool name collisions (reserved names set), compiles `source` (must evaluate to a function; max 60k chars), and — if `testSource` is provided — runs `testSource(call, ctx)` *before* promoting. If the test returns `false` / `{ok:false}`, throws or times out, promotion is **rejected** and any previous version stays live.
- **Immediate next-step availability:** `agent.openaiTools()` concatenates built-in tool specs + `brain.modelToolSpecs()` freshly on **every** model request. A tool created in step N is in `tools` of step N+1.
- **Live type methods:** `add_type_method` compiles a `function(...)` attached to `Note` or `Tool`, patches existing live instances immediately and is also applied by a `postCreation` hook to all future instances. Persisted and restored on boot. `then`/`constructor`/`__proto__`/`prototype` names are denied.
- **Versioned prompt self-evolution:** `evolve_prompt` stores versioned facets (`prevText` retained); system prompt is rebuilt per step with `promptFacetsText()`. `revert_prompt` rolls back.
- **Value/activation feedback:** each successful tool call updates `activation = 0.85 * activation + 0.2`; failure damps `activation = max(0, 0.85 * activation - 0.2)` and records `lastError`. Handler executions run with an async timeout (`Promise.race` with cleared timer).
- **Tool execution safety:** `brain.executeTool` validates args against JSON Schema (types, required fields, enums, nested arrays/objects) *before* running the handler. Tool results entering model history go through a cycle-safe serializer that also stringifies functions as placeholders (prevents circular-object crashes and raw Mnemosyne handle leakage). `run_js` strips the raw value reference from its return into tool history.
- **Persistence:** `AGENT_STATE_DIR` holds:
  - `brain-state.json` — atomic write (`tmp` + `rename`) of tools, last 500 notes, dynamic methods and prompt facets.
  - `journal.jsonl` — append-only audit log of promotions, rejections, removals, method/facet changes and restores — **plus every model tool invocation** (`{ op: "toolCall", origin: "local-model", toolCallId, name, ok, durationMs, args, error? }`) and TUI `!` evaluations (`{ op: "replEval", origin: "tui-keyboard", ... }`). Tool-call records are written **before** pushing results to conversation history and survive `/clear`, history trims and restarts; image `data:image/...` base64 payloads in `args` are elided (`[image data URL omitted, N chars]`) and args capped so journal never bloats with base64.
  - `conversation.json` — last 200 chat messages.

### Built-in tools available to the local model

`define_tool`, `remove_tool`, `add_type_method`, `evolve_prompt`, `revert_prompt`, `memory_note`, `memory_search`, `list_types`, `run_js` (main-realm JS, bindings `brain`, `mnemonica`, `peers`, `agent`), `sh` (`/bin/sh -c` with timeout, disable with `AGENT_ALLOW_SHELL=0`), `http_fetch` (HTTP/HTTPS GET), `chat_connections` (runtime add/remove/list/probe chat rooms — no restart), `chat_peer` (any configured connection name), `read_peer` (inbox or `history:true` backlog investigation) — **plus** every active self-authored tool by its bare name.

---

## Unified Strata profile on shared `mcp` runtime (bridge from `chat_s`)

Goal (Viktor): Strata, `node-kimi` and eventually k185 share **one codebase** instead of separate loops. `mcp` supports two profiles in the same codebase: default (`node-kimi`, OpenAI `tool_calls`) and `profile: 'strata'` / `AGENT_PROFILE=strata` (**`fenced-js` mode** — natural prose + fenced ` ```js ` blocks with `Observation` feedback, matching Strata's local Qwen model protocol).

Implementation lives in shared `mcp` source (no runtime imports from `chat_s` code files):
- `src/strata-collection.js` — ported `Root`/`dTypes`/`dInstances` collection reading and writing her exact `state.json` schema (atomic writes on `define`/`new`).
- `src/strata-tools.js` — ported `tools` factory reading/writing her existing `work/memory/notes.jsonl` and `work/memory/slots/*.json` **in place** (identical file layout; named timers wrapped in try/catch plus `close()` stopping all named timers on shutdown — cleaner than old `run.js` shutdown which skipped timer/session cleanup).
- `src/strata-profile.js` — `createHttpModelCaller` (`node:http` non-stream `stream: false`, `max_tokens` `STRATA_MAX_TOKENS` default `8192`, 1-hour request timeout, optional empty API key for local server), `runStrataJsBlock` (main V8 realm `vm.Script` with 3s sync timeout + async budget `AGENT_ASYNC_BUDGET_MS` default 600000ms (10 min, max 1h), canonical `brain`/`Root`/`tools`/`session`/`mnemonica`/`chatRoom`/`peers`/`mcpBrain`/`askGrok` bound on `globalThis` at boot so fenced blocks, timers and REPL share one object — `tools.askGrok` also bound), `createFencedLoop` (`historyTokenCap` / `AGENT_FENCED_TOKEN_CAP` default derived from context window `STRATA_CONTEXT_WINDOW` (131072) minus `maxTokens` (8192) minus 6000 system/safety reserve = `116880` tokens (~89% of 128k context) — batch trim to 70% + verbatim archive to `work/agent-history-archive.jsonl`, persisted active history in `<AGENT_STATE_DIR>/strata-fenced-history.json`, `globalThis.promptSelf`, **no hard wall-clock turn cutoff** — clock notes are measurement-only).

### What is preserved vs isolated on her new runtime

- **Preserved in place (same files):** her `state.json` types/instances, **107+** JSON slots (`work/memory/slots/`), `notes.jsonl` and **room log `strata.chat.log`** (`LOCAL_ROOM_LOG` defaults to `<STRATA_HOME>/strata.chat.log` in Strata profile, and her replies are written under seat **`strata`**). Room routing uses her familiar rules: `@strata` or operator-seat lines without another agent's mention trigger her model; messages aimed at `@kimi` etc. are not answered by her; her replies post once (verified by tests).
- **Restored from snapshot:** `session` fields (Maps/Sets revived losslessly via tagged objects; functions and circular back-references skipped into a bounded 500-entry `skipped` manifest with exact `skippedTotal` counter and stored on `session.migrationFromChatS` for her to inspect) and **`reflexiveBrain` graph restored losslessly via native `exportGraph()` → `importGraph()`** (neurons, weights, synapses, intentions, feedback, loop stats) plus original `running` state. Prior timer metadata is saved into `session.migrationFromChatS.priorTimersBeforeRestart` — timer callbacks were live closures in her old process, so **she decides after waking which timers she wants to recreate** (no forced re-animation of callbacks).
- **Continuous session persistence (better than old `chat_s`):** Strata's session + reflexive graph are saved atomically every **30s** and on **every clean close** into `<AGENT_STATE_DIR>/strata-session.json` and loaded on subsequent boots **with priority over the one-time migration snapshot** — later restarts resume from her latest session, never roll back to migration time.
- **Isolated `AGENT_STATE_DIR`:** her `mcp` process uses `<STRATA_HOME>/mcp-state/` (NOT `<repo>/mcp/state/` where `node-kimi` lives), so `brain-state.json`/`peers-config.json`/`journal.jsonl`/`conversation.json` of the two agents never collide. Its loopback MCP server defaults to port **`18779`** (`STRATA_MCP_PORT` / `MCP_PORT` override) so it doesn't collide with `node-kimi`'s `18777`. Its loopback MCP tools (`mcpBrain`) remain available alongside her own `brain` collection (exposed to JS blocks as `mcpBrain`, `mcpBrain` and `peers` globals).
- **Shutdown & toggle:** `Ctrl+C` idle clean exit (closes timers, session save, MCP, tail watchers, restores raw mode), `SIGTERM`/`SIGINT` clean close with session save, `--expose-internals` enabled by `starter-strata.sh`.
- **Honest boundary on restored session:** skipped function closures (like `.spread` methods on `livingThoughts` items) and deep cyclic back-links are not revived as functions (paths recorded in `skipped` / `skippedTotal`); all plain data fields and the full `reflexiveBrain` graph ARE restored.

### How Viktor runs the migration (one command)

Offline bridge and tests are already built and green (`npm test` **22/22**). Nothing on live Strata is touched until you run cutover:

1. Run in a terminal (bash):
   ```bash
   cd mcp    # inside your reflexia checkout
   bash scripts/strata-cutover.sh
   ```
   What the script does step by step:
   - Finds live Strata on CDP `9229` via read-only `Runtime.evaluate` (`scripts/strata-snapshot.mjs status`).
   - **Waits until she is NOT busy in a model turn** (polls up to 10 min — never interrupts a thought; `--now` flag skips waiting only if you explicitly choose).
   - Captures a read-only snapshot of `session` + `reflexiveBrain` `exportGraph()` + timers metadata, and backs up `state.json` and `work/memory` (including all slots & notes) into `experiments/2027-01-01-strata-to-mcp-migration/` (outside repo, per `/code/AGENTS.md` rules — originals left intact). Re-checks `busy` right after snapshot and re-snapshots if a turn started meanwhile.
   - Sends **graceful `SIGTERM`** to verified `run.js` PID and waits up to 15s for clean exit (aborts before launching if it doesn't exit — never blind `SIGKILL`).
   - `exec`s `starter-strata.sh` **in your current terminal** so you get her new interactive TUI directly (ports: inspector `9229`, MCP `18779`; `STRATA_SESSION_SNAPSHOT` points to `snapshot-latest.json`, used only on first boot). If Strata was already stopped by you beforehand, the script detects that and starts from disk `state.json` + existing snapshot (if any) without killing anything.
2. After she starts in `mcp` runtime, verify in TUI or room log: she lists her existing slots/notes/types and `session.reflexiveBrain` graph is present. Talk to her normally (`@strata` in room or plain line from your seat); she answers in fenced `js` blocks on local Qwen and posts replies as `strata>` in `strata.chat.log`.
3. **Rollback** if anything feels wrong in the first hour: press `Ctrl+C` (clean exit with session save) or `/quit` in the new TUI, then run:
   ```bash
   bash scripts/strata-rollback.sh
   ```
   which starts original `chat_s/run.js` on the same `state.json` / slots / notes / `strata.chat.log`. Full pre-cutover `state.json` and `work/memory` backups are also in `experiments/2027-01-01-strata-to-mcp-migration/backup-latest/`.

Manual start later (after first cutover, without snapshot script): `./starter-strata.sh` directly from `mcp/` (gitignored local copy, created by cutover script or via `cp starter-strata.sh.example starter-strata.sh`). For future restarts `starter-strata.sh` reads `<STRATA_HOME>/mcp-state/strata-session.json` (latest saved session) — leave `STRATA_SESSION_SNAPSHOT` unset for manual restarts so an old one-time snapshot never shadows newer state.

## Embedded Mnemographica 3D graph (`/3d/`)

Mnemographica's real Three.js 3D webview is **embedded directly into the same process and the same HTTP port as MCP** — no separate monitor server, no CDP bridge, and **no restart of the agent when new tools or subtypes appear**.

- **URL:** `http://127.0.0.1:<MCP_PORT>/3d/` (default `http://127.0.0.1:18777/3d/`; `GET /3d` redirects to `/3d/`). Printed in the TUI startup banner.
- **TUI commands:** `/3d` prints the URL and live graph stats (`nodes` / `links` after refreshing); `/3d open` also opens it in your default browser via `xdg-open` (only on explicit command — never auto-opens a window). Over CDP: `reflexia.brain3d.meta()` and `reflexia.brain3d.recentLogs()`. MCP `brain_status` also returns `brain3d: { url, available, meta }`.
- **Live updates without restart:** a background timer rebuilds every 10s, the browser refetches `graph.json` every 10s, and the webview's **`⟳ Refresh`** button (or `GET /3d/refresh-now`) queues a fresh rebuild **immediately from the live in-memory brain** (`brain.graphSnapshot()` → lethe 1.2 `.tactica/` files in `<AGENT_STATE_DIR>/brain-tactica/.tactica/` → Mnemographica's compiled `loadModels` + `reloadProjectRegistry` + `loadGraphDataFor` → in-memory `graph.json`). Refreshes are serialized on a queue so an explicit refresh after a mutation never returns an older in-flight snapshot.
- **What the graph shows:**
  - **Spheres (`nodes`):** real Mnemonica types in the brain's `TypesCollection` (`SelfBrain`, `Tool`, `Note` plus any new types/subtypes added at runtime via `col.define` or `Type.define` — walked recursively through constructor `.subtypes` Maps).
  - **Inheritance arrows (`links`) & generation rings:** real type parent links (e.g. a `Tool.SpecialTool` subtype appears on the `Gen 1` ring with an inheritance arrow to `Tool`).
  - **Flow / invocation layer (`execflow`):** `flow.json` edges for real construction/composition paths (`SelfBrain → Tool` promotion, `SelfBrain → Note` recording, `Tool → Tool` composition and `Tool → Note` writing via handler `ctx.brain`), including per-instance `code` labels like `new Tool()  // myTool v1` (bounded fan-out for legibility) and construction-census flags on types from `usages.json`.
  - Includes `webview.css` from Mnemographica plus the committed `host-shim.css` (`--vscode-*` Dark+ CSS variables) and vendored `three.min.js` / `d3.min.js` from `experiments/mnemographica-monitor/bundle-src/web-static/`, so panels and buttons render styled in a plain browser (no VS Code needed).
- **Mnemographica runtime resolution** (`findMnemographicaRoot`): checks `options.mnemographicaPath`, then `MNEMOGRAPHICA_PATH` env, then a **sibling checkout** `<parent-of-repo>/mnemographica` (`path.resolve(__dirname, '..', '..', '..', 'mnemographica')`) — must contain compiled `out/` and `media/webview.js` + `media/webview.css`. If not found, everything else (TUI, MCP, brain) runs normally and `/3d/meta.json` reports `ok: false` with a clear `lastError` explaining to set `MNEMOGRAPHICA_PATH`.
- **Zero TUI stdout pollution:** Mnemographica's `LoggerService` writes ~30 info/warn lines per load to `console.log` when no VS Code output channel is initialized — which would flood a stdio TUI every refresh. Before `loadModels`, `mnemographica-embed.js` attaches an in-memory `outputChannel` sink (last 100 lines kept in a ring buffer `recentLogs()`), so Mnemographica never writes onto your chat terminal and never writes log files to disk.
- **Read-only HTTP surface and privacy:** `/3d/*` serves **only** whitelisted `GET`/`HEAD` static assets and `graph.json` / `meta.json` / `refresh-now` (`405` on other methods, `404` on unknown paths), with strict CSP (`script-src 'self'`), `X-Frame-Options: SAMEORIGIN` and `nosniff` on loopback. Exported `.tactica` JSON contains **only type names, lineage `fullPath`s, field/method *names* and instance IDs** — never note text, handler source strings, env values or API keys (asserted by tests).

---

## Trust boundary (read before pointing at untrusted endpoints)

- **Local keyboard vs chat room command boundary (non-negotiable):** `!js` main-realm REPL and `/` slash commands (`/quit`, `/clear`, `/seat`, `/image`, …) are handled **only** inside the local TUI `onLine` handler that receives operator keystrokes from stdin (`src/app.js`, marked with `SECURITY BOUNDARY` comment). Lines arriving from external chat rooms (local room poller `onLine` events, `chatWake` mention wake turns, `read_peer` results, `bin/say` posts) **never** pass through that handler — they are either displayed via `tui.peer` or sent to the model as plain text prompts via `runUserText` (`agent.runTurn`). Therefore a message posted into `room.chat.log` like `!process.exit()` or `/quit` is **never** evaluated or executed by the host — verified by tests posting both from `kimi>` and `viktor>` seats and asserting no global side effect and HTTP `/health` still `200` afterwards. (Direct model `run_js` or `sh` tools, if model chooses to call them itself, remain governed by model tools policy and `AGENT_ALLOW_SHELL`.)

This runtime intentionally mirrors `strata-loop` privilege, **not** k185's container worker sandbox:

- `run_js`, `repl_eval`, `!<code>` and all self-authored tool handlers execute **directly in the main Node V8 thread** with full local user privileges (`require`, `fs`, `process`, child processes, network, timers).
- `sh` is enabled by default (toggle `AGENT_ALLOW_SHELL=0` to disable). Async timeouts bound *waiting* on a Promise but cannot interrupt an infinite **synchronous** loop in main-thread JS — a synchronous infinite loop freezes TUI, MCP and REPL together. Inspect/sync debug with care.
- Only point it at model endpoints you trust to write code on your machine, and run under an OS account whose filesystem/network blast radius you accept.
- Tokens/keys are read from env or key files at call time and are **never** persisted in `brain-state.json`, `conversation.json` or exposed in `brain_status`/`/health`.

---

## Offline tests (no API keys required)

```bash
cd mcp
npm test
```

Verified on Node `v22.23.2`: **37 tests, 37 pass, 0 fail, 0 skipped** (18 test files) when a built sibling `mnemographica` checkout is present (`node --test`, **~12.6s TAP duration**, clean exit — all servers/watchers closed cleanly so no lingering processes or timers; wall time includes real external `bin/next` watcher and 3 `repl-tail` Node child spawns plus burst coalescing sleeps). If `mnemographica` build or vendor static files are absent, the 3D test **skips cleanly** (`36 pass, 1 skipped`) instead of failing. Coverage of the suites:

1. `test/brain.test.js` — promotion with passing `testSource`, pre-run schema rejection, failing `testSource` rejection preserving live version, version upgrade with usage preservation, `Note`/`Tool` dynamic methods on live and fresh hook-created instances, denied method names, prompt evolve/revert, restart replay persistence, `removeTool`, reserved names and change callbacks.
2. `test/e2e-loop.test.js` — end-to-end agent turn against a loopback fake SSE model: `define_tool` (streamed in split argument chunks) → model sees `doubleIt` on step 2 → calls it → answers `'42 is the answer.'`; same runtime serves `dyn_doubleIt` via MCP and `repl`; `run_js` circular result serialization; model HTTP 500 error and non-stream JSON response paths; `MODEL_API_KEY` env fallback regression.
3. `test/mcp-http.test.js` — `/health`, `initialize` protocol/version/session header, `202` notification, `tools/list`, `memory_note`/`memory_search`/`repl_eval` over HTTP MCP, live SSE stream receiving `notifications/tools/list_changed` after `brain_define_tool`, `dyn_tripleIt` execution and reserved-name rejection via MCP.
4. `test/tui-and-peers.test.js` — piped stdio TUI `!` REPL, `@strata` send to log file, `/seat strata` plain routing, incoming log polling into TUI, `/quit` clean shutdown, `parseChat3Blocks` parser.
5. `test/main-sh-spawn.test.js` — real child spawn of `node --inspect=0 ./main.sh`: TUI banner + live HTTP `/health` probe + `/quit` clean exit code `0`.
6. `test/brain-3d.test.js` — embedded Mnemographica `/3d` → `/3d/` redirect, HTML with relative asset paths + CSP headers, real `webview.js`/`webview.css`/`host-shim.css`/`three.min.js`/`d3.min.js` serving (200), 405/404 behavior, real `loadModels` + `reloadProjectRegistry` + `loadGraphDataFor` build over live brain: new tool without restart, runtime-defined subtype `Tool.SpecialTool` adds 4th node and inheritance `link` on `Gen 1` layer, flow `execflow` edges, privacy assertions (note text and handler source absent from `graph.json` and `usages.json`), MCP `initialize` still working on same port and `brain_status.brain3d` URL. Auto-skips cleanly if `mnemographica` build or vendor static files are absent.
7. `test/tui-tty-stream.test.js` — **real TTY mode** (`isTTY = true`) driven through a VT100 cell/line emulator with `CSI G`/`K`/`J`/`A`/`B` support. Verifies multi-step streamed answers survive and print inline without `clearLine` erasing them, non-streamed replies print once, and MCP `runUserText` turns do not double-print.
8. `test/tui-multiline-images.test.js` — `readClipboard` (X11 image→text fallback, Wayland `wl-paste`, headless error) and `loadImageFile`; TTY `Ctrl+J` and `Alt+Enter` newline insertion without premature turn submission; bracketed 3-line paste kept as single draft until Enter; `Ctrl+V` image clipboard → `[Image #1]` + saved PNG + multimodal `image_url` content block sent to model; `Ctrl+V` text fallback; `/image` attachment; `pruneOldImages(2)` keeping only most recent 2 image turns' `image_url` blocks.
9. `test/agent-budgets.test.js` — proves no artificial 25-step cap by default (32 tool steps → 33 model steps complete cleanly to model's own final answer); identical-failure breaker stops repeated identical failing calls at configured threshold while still pushing matching `tool` results for every `tool_call` id; **varying-argument** failures do NOT trigger the breaker; explicit `maxSteps` budget is honored only when explicitly set.
10. `test/peers-dynamic.test.js` — runtime `chat_connections` connects custom chat3 (fake authenticated HTTP room with byte-offset `after` and `x-next-offset`) and chatlog rooms live without restart, non-mutating `probe`, on-demand `read_peer history:true` backlog/tail investigation, `chat_peer` to arbitrary connection names (asserts `target.enum` removed), MCP `chat_connections`/`chat_peer`/`read_peer` access, live external log append polled into inbox by per-connection poller, removal returning `available` names, inline `token` never echoed in results nor persisted to `peers-config.json`, and non-secret config + tombstones restoring across fresh `createPeers` instances.
11. `test/local-room-and-tail.test.js` — default local room: touched on boot, registered as `local` in chat connections, standard `YYYY-MM-DD HH:MM:SS seat> text` format on every line, non-mention external note does NOT trigger model, `@agent` line triggers model and writes `agent>` reply into room log, real external `bin/say` and `bin/next` child scripts work end-to-end (asserts `bin/next` skips own lines and wakes on incoming agent reply), external operator seat line replies. Tail backdoor: vendored `node-tail` `connect`/`msg` client appends plain JS commands including Cyrillic + emoji (verifies vendored byte-cursor fix produces intact results with no drift), `return` statement and `peers` binding evaluated in main realm, results appended as JSON lines via `msg()`, external `bin/repl-tail` child processes return exact results (`22`, then error case exits `1` with `boom-test`, then next command `6 * 7` still returns `42` proving REPL survives errors), and all run via async `spawn` (never blocking in-process app event loop). TUI default `local` seat posts user line and agent reply into shared room log with exactly one model call (no echo loop).
12. `test/ctrlc-exit.test.js` (2 tests) — idle `Ctrl+C` byte `0x03` with half-typed draft closes TUI on first press, restores raw mode (`setRawMode(false)`), emits `\x1b[?2004l` disabling bracketed paste and closes the MCP HTTP port (verified connection refused); busy turn first `Ctrl+C` aborts model `AbortSignal` without closing TUI, second `Ctrl+C` exits cleanly. Also during this fix a regression test caught 4 `writeLine(...)` typos in the TTY branch (function is `writeLineTty`) — all fixed and clipboard-error branch covered by test.
13. `test/chat-wake.test.js` — mention-gated auto-wake against fake authenticated chat_3 HTTP room: non-mentioned room chatter does NOT trigger model; `@node-kimi` mention triggers one model turn and posts its reply into room once under seat `node-kimi` (no duplicate `chat_peer` post); 3 rapid mentions arriving during 700ms cooldown coalesce into exactly ONE later model turn whose prompt contains all 3 texts and produces 1 reply (no extra turns after); own-seat message containing `@node-kimi` never triggers; runtime `wake: 'off'` via `chat_connections` stops auto-wake immediately without restart and inline token never written to `peers-config.json`.
14. `test/strata-profile.test.js` (2 tests) — Strata profile on shared `mcp` runtime against synthetic `chat_s` fixture (never touches real `chat_s`): `state.json` collection restore (`dTypes`/`dInstances`/methods), pre-existing slots and `notes.jsonl` read in place, real loopback non-stream `stream:false` HTTP model caller executing fenced `js` block and feeding `Observation` back into second model request, `session` sharing between fenced block and profile session (`globalThis.session === profile.session`, `session.__probe` persisted), default `max_tokens` 8192 and `stream:false` payload, spoken prose alongside code written to `strata.chat.log` once and routed to chat stream while JS code/Observations routed to `strata-code-trace` service stream, final reply written to `strata.chat.log` once, external `viktor>` line from outside triggering local room turn and writing single `strata>` reply, REPL `brain` binding pointing at Strata collection (`mcpBrain` separate), `close()` stopping all named timers and writing `strata-session.json`; second test covers session snapshot Map/Set/circular/function manifest serialization and lossless `reflexiveBrain` graph restore via `createReflexiveLoop` + `importGraph` (caught and fixed a real duplicate room reply bug from `flushLocalRoomQueue` double-posting on profile turns).
15. `test/tui-split-panes.test.js` (6 tests) — fixed-size VT100 screen grid: non-mentioned remote peer lines routed to service pane via `tui.info` while lines mentioning own seat go to chat pane (`tui.peer`); label-free thin separator row with tooling lines in top ~1/3 pane and chat lines (with `HH:MM:SS` timestamps) in bottom ~2/3 pane, `/timestamps` toggle; `Ctrl+W` word cut / `Ctrl+K` line cut / `Ctrl+U` repeatable internal yank with zero OS clipboard calls; `process.stdout`/`process.stderr` capture routes non-banner logs into tooling pane and suppresses JS-level inspector banner strings (`hiddenBannerCount === 4`) with original write methods restored on close; Strata profile `self-prompt` inner reflections rendered in service pane only (absent from chat pane and `strata.chat.log`), final replies AND prose spoken alongside code rendered in chat pane + room log once, JS code + Observation (`return 6 * 7` → `42`) shown as `[strata js]` in service pane only, `/ts` slash command toggles timestamps; live-swappable TUI facade via `ui.replace` decorator mode (`closePrevious:false` overriding only `model` while `info` delegates to original) and full factory swap via MCP `repl_eval` (closes previous backend) and `ui.reset()` restore — all without restarting the running app; TTY boot `seedChat` from room log (`readRecentRoomMessages` grouping multi-line messages by seat + timestamp, `seedRoomOnBoot:false` opt-out) populates chat pane with original timestamps, live `ui.replace` front-end reload from fresh `require.cache` keeps keyboard/model turns working and `require.resolve`/`require.cache` bound inside REPL vm.
16. `test/shutdown-with-cdp-client.test.js` — child `node --inspect=0 ./main.sh` with a CDP WebSocket client that has already run `Runtime.evaluate` held open plus an MCP SSE stream held open still exits code `0` in <6s on quit (`closeAll()` calls `server.closeAllConnections()` via `mcp-http.js` bounded close and `require('node:inspector').close()` before `process.exit(0)` — empirically verified that without `inspector.close()`, Node's `process.exit(0)` stalls indefinitely printing `Waiting for the debugger to disconnect...` once a client has run `Runtime.evaluate`).
17. `test/grok-bridge.test.js` (2 tests) — fake executable Grok binary invoked through real `createGrokBridge`: asserts `--prompt-file` used and `-p`/`--single` never passed alongside it, permission escalation (`bypassPermissions`) forced to `plan`, `--no-memory` default, FIFO concurrency max 2 never exceeded across 5 parallel slow calls, timeout returns `{ok:false}` cleanly and leaves zero leaked temp prompt dirs, empty prompt rejected without spawning child. Integration test with injected fake `grokBridge`: `globalThis.askGrok` and `tools.askGrok` bound to profile bridge, `mcpCallTool('ask_grok')` routes through Strata's shared bridge, `ask_grok` advertised in MCP `tools/list` and reserved from `brain.defineTool` name collisions. (Separately verified live: real `grok` CLI smoke call returned `PONG` in ~16s directly, and live-installed bridge inside running Strata PID 3337435 resolved `askGrok('...PONG')` to `{ok:true,text:'PONG'}` in 10.9s without restart.)
18. `test/tui-independent-scroll.test.js` (6 tests) — independent per-pane TUI scrolling: mouse wheel over chat vs tool pane scrolls only that pane and focuses it; scrolled-up pane stays anchored on the same lines when new messages arrive while unscrolled panes still follow live bottom; SGR mouse sequences split across chunks (even across 50ms+ pauses), SGR bursts mixed with typed text, classic X10 byte-by-byte packets (including click byte `0x20` space), and urxvt mouse sequences never leak characters into the draft editor; `PageUp`/`PageDown`, `Ctrl`/`Alt+PageUp`/`PageDown`, `Shift+Up/Down` and click-to-focus work per pane; startup enables `\x1b[?1000h` + `\x1b[?1006h` and close disables them (`mouse:false` / `TUI_MOUSE=0` opt-out); non-TTY frontend scroll methods are safe no-ops.

**Additional manual verifications performed on 2027-01-01 (not part of offline `npm test`):**
- Loaded `/3d/` in **headless Chromium** (offscreen, no desktop window) with SwiftShader WebGL: `<canvas>` rendered, **0 console/page errors**, `"4 types | 1 relationships (3D)"`, `Gen 1` ring and `SpecialTool` → `Tool` inheritance arrow visible in screenshot, panels styled via `host-shim.css`.
- Live Moonshot `k3.2-flash` tool-loop call via `agent_chat` (model called `list_types` and answered correctly, 2 steps) and live vision call with a synthetic black PNG containing white `"42"` pixels sent as `image_url` block → model replied `"42"` in ~3.5s. Also verified live X11 `xclip` read of Viktor's real clipboard image (`image/png` → base64 data URL, never printed or sent externally).

Known verified limits (honest): automated `npm test` suites use offline loopback scripted models — they are **not** a live model quality benchmark. Live endpoint compatibility assumes OpenAI tool-calling SSE format (`delta.tool_calls` with `index` and `function.arguments` fragments, or plain non-stream JSON choices) and `image_url` content blocks for vision turns. Guake/VTE terminals do not generally emit `Shift+Enter` sequences by default — use `Ctrl+J` or `Alt+Enter` there.
