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

`starter.sh` fails fast with a clear message if `MODEL_API_KEY` is empty, binds CDP inspector to `127.0.0.1` on `INSPECT_PORT` (default `9228` to avoid clashing with local Strata on `9229`; override `INSPECT_PORT=9229 ./starter.sh` or `INSPECT_PORT=0 ./starter.sh` for an ephemeral port), and forwards extra CLI arguments to `main.sh`. Never commit `starter.sh` — `node scripts/check-secrets.mjs --untracked` from the repo root relies on `.gitignore` to exclude it.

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
| `AGENT_STATE_DIR` | `./state` inside `mcp/` | Where `brain-state.json`, `journal.jsonl` and `conversation.json` live (gitignored) |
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

When stdin and stdout are a real TTY (interactive terminal like Guake/GNOME Terminal/xterm), `src/tui.js` runs a raw-mode **multi-line draft editor** with bracketed paste and OS clipboard image support (piped/non-TTY input stays plain one-line-per-message `readline`, unchanged for scripts).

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
- **Draft safety against async output:** the interactive editor keeps draft lines in memory and tracks its own on-screen block. Incoming tool status lines, peer messages, `[from MCP]` lines and streamed model tokens erase only the editor's screen block and redraw it below — your half-typed text is **never** erased or interleaved by background output (fixing the garbled `mind?t` echo symptom seen with stock readline prompt redraws). During inline token streaming the editor is hidden and re-drawn cleanly once `endStream` runs. `Ctrl+C` clears a non-empty draft; with an empty draft, Ctrl+C aborts a running model turn (or prints a hint to `/quit`).
- **Text-only peers:** `@k185`, `@strata` and `/seat k185`/`strata` transports are plain text/Markdown — if images were attached when routing to a peer, TUI prints a clear note that images are not forwarded to peers and sends text only.

## Using the TUI (you on stdin)

| Input | Action |
|---|---|
| plain text | Run a turn on the local agent model (uses your model endpoint + key). |
| `!1 + 2` or `!await brain.executeTool('foo', { n: 3 })` | Evaluate JS directly in main V8 realm — instant local REPL, **no model call**. |
| `@k185 <text>` | Send directly to k185 on `chat_3` (no local model call). |
| `@strata <text>` | Append directly to local Strata chat log (no local model call). |
| `/seat k185` or `/seat strata` or `/seat self` | Change where **plain** messages go (`k185` / `strata` = straight to peer; `self` = local model), updating prompt label. |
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
  - `journal.jsonl` — append-only audit log of promotions, rejections, removals, method/facet changes and restores.
  - `conversation.json` — last 200 chat messages.

### Built-in tools available to the local model

`define_tool`, `remove_tool`, `add_type_method`, `evolve_prompt`, `revert_prompt`, `memory_note`, `memory_search`, `list_types`, `run_js` (main-realm JS, bindings `brain`, `mnemonica`, `peers`, `agent`), `sh` (`/bin/sh -c` with timeout, disable with `AGENT_ALLOW_SHELL=0`), `http_fetch` (HTTP/HTTPS GET), `chat_connections` (runtime add/remove/list/probe chat rooms — no restart), `chat_peer` (any configured connection name), `read_peer` (inbox or `history:true` backlog investigation) — **plus** every active self-authored tool by its bare name.

---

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

Verified on Node `v22.23.2`: **13 tests, 13 pass, 0 fail, 0 skipped** when a built sibling `mnemographica` checkout is present (`node --test`, **~1.8s TAP duration**, clean exit — all servers closed on ephemeral ports, no lingering timers, no Mnemographica stdout spam). If `mnemographica` build or vendor static files are absent, the 3D test **skips cleanly** (`12 pass, 1 skipped`) instead of failing. Coverage of the suites:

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

**Additional manual verifications performed on 2027-01-01 (not part of offline `npm test`):**
- Loaded `/3d/` in **headless Chromium** (offscreen, no desktop window) with SwiftShader WebGL: `<canvas>` rendered, **0 console/page errors**, `"4 types | 1 relationships (3D)"`, `Gen 1` ring and `SpecialTool` → `Tool` inheritance arrow visible in screenshot, panels styled via `host-shim.css`.
- Live Moonshot `k3.2-flash` tool-loop call via `agent_chat` (model called `list_types` and answered correctly, 2 steps) and live vision call with a synthetic black PNG containing white `"42"` pixels sent as `image_url` block → model replied `"42"` in ~3.5s. Also verified live X11 `xclip` read of Viktor's real clipboard image (`image/png` → base64 data URL, never printed or sent externally).

Known verified limits (honest): automated `npm test` suites use offline loopback scripted models — they are **not** a live model quality benchmark. Live endpoint compatibility assumes OpenAI tool-calling SSE format (`delta.tool_calls` with `index` and `function.arguments` fragments, or plain non-stream JSON choices) and `image_url` content blocks for vision turns. Guake/VTE terminals do not generally emit `Shift+Enter` sequences by default — use `Ctrl+J` or `Alt+Enter` there.
