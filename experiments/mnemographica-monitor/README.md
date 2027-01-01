# Standalone Mnemographica 3D monitor (read-only browser view, no VS Code needed)

Mnemographica (`https://github.com/wentout/mnemographica` — VS Code extension using Topologica/lethe `.tactica` graphs) has a Three.js 3D webview (`media/webview.js` + `media/webview.css`). This tool runs that **exact compiled webview and graph builder** as a plain standalone local web server — no custom re-implementation of the 3D scene, and no VS Code window needed.

We built it first so k185 could see a live 3D view of her inner Mnemonica lineage at a public URL, and also run a local instance on a laptop for a local Strata agent — without restarting either agent.

## Pieces

- `export_tactica.py` — Python (stdlib only) exporter that converts k185's persisted worker snapshot files (`k185-direct-mnemonica.json` types, `nativeGraphs`, `instances`, plus `selfExt` block parsed from `k185-MEMORY.md`) into **lethe format 1.2** `.tactica/` JSON files (`hierarchy.json`, `definitions.json`, `collections.json`, `usages.json`).
  - **Privacy by design:** emits ONLY type names, lineage `fullPath`s, field/method *names*, native operator-graph AST JSON and sanitized instance IDs in usage strings — never private memory text, handler source strings, raw instance argument values, tokens or keys. Writes atomically via tmp + `os.replace`.
  - Also includes `write_current_url` mirroring a verified-live tunnel URL into `CURRENT-URL.txt` only if systemd tunnel unit is `active` AND `curl -H 'X-Pinggy-No-Screen: true' <url>/meta.json` returns HTTP 200 (stale `CURRENT-URL.txt` is removed while tunnel reconnects). Harmless no-op if that systemd service does not exist.
- `sample-tactica/.tactica/` — small schema-valid sample (`StateNode` → `StateNode.TrafficLight`) used to warm lazy code paths during bundle packing and as demo data for smoke tests.
- `bundle-src/serve.js` — standalone Node HTTP server using Mnemographica's own compiled `loadModels` (from `out/src/topologica/bootstrap.js`), `reloadProjectRegistry` and `loadGraphDataFor`. Binds `127.0.0.1` only (port `MONITOR_PORT` default `18580`, `TACTICA_SRC` env points at directory containing `.tactica`), rebuilds graph every 15s, serves only an explicit whitelist of static paths and `/graph.json`, `/meta.json` on `GET`/`HEAD` (`405` on POST, `404` on unknown paths). Strict CSP `script-src 'self'` and `X-Frame-Options: SAMEORIGIN`. Shims `require('vscode')` via `Module._load` for host-only services.
- `bundle-src/web-static/` — `index.html`, `boot.js` (read-only `acquireVsCodeApi` stub; auto-refresh via `window.postMessage({command:'updateGraph', ...})`), and **`host-shim.css`** (defines the 25 `--vscode-*` CSS custom properties Mnemographica's webview expects from VS Code Dark+ — without this shim, panels render borderless/overlapping and buttons look unstyled!).
- `pack_bundle.js` — packs a small self-contained runtime (~4.6 MB of `node_modules` instead of full dev dependencies) plus compiled `out/`, webview assets and static files into gitignored `bundle/`.

## Build and run locally

Prerequisites: Node.js, Python 3, a checkout of `mnemographica` with dependencies installed and compiled (`out/`, `media/webview.js`, `media/webview.css` present). For a live k185 graph you also need access to her exported state snapshot files — or just use the bundled `sample-tactica` to try the 3D view.

```bash
# 1. (Optional) export .tactica from k185 snapshot directory into ./tactica-src:
K185_STATE_DIR=/path/to/state-dir python3 export_tactica.py /path/to/out-dir   # K185_STATE_DIR defaults to ./k185-state

# 2. Pack the standalone runtime bundle (gitignored):
node pack_bundle.js /path/to/mnemographica

# 3. Run loopback-only read-only server (point TACTICA_SRC at folder containing .tactica):
TACTICA_SRC="$PWD/sample-tactica" MONITOR_PORT=18580 node bundle/serve.js
# Open http://127.0.0.1:18580 in your browser (auto-refreshes every 15s; ⟳ Refresh button refetches immediately).
```

Verified on 2027-01-01 from this checkout's `pack_bundle.js`: bundle packed cleanly (4.6 MB `node_modules`), `serve.js` started on `127.0.0.1`, `/meta.json` returned HTTP 200 (`nodes: 2, links: 1`), `/` and `/host-shim.css` returned HTTP 200.

### Public exposure notes (hard-won lessons, if you put it behind a tunnel)

- Keep `serve.js` bound to `127.0.0.1` only; expose via an outbound tunnel rather than opening inbound firewall ports.
- Cloudflare `trycloudflare.com` quick tunnels rate-limit (HTTP 429) aggressively if your service restarts repeatedly (orphaned `docker exec` child processes holding ports and `Requires=` coupling between web and tunnel units caused ~10 rapid restarts in our first attempt — never use `Requires=` on tunnel for web; use `After=` and clean `pkill` guards in `ExecStartPre`/`ExecStopPost` on `docker exec` services).
- Free `localhost.run` tunnels throttled static JS to ~6 KB/s from our server IP (Three.js never finished loading).
- Pinggy SSH (`ssh -p 443 -R 0:127.0.0.1:18580 a.pinggy.io`) measured ~0.5–2 MB/s, worked well, but free sessions expire around 60 minutes and rotate URL (`Restart=always` reconnects automatically; `export_tactica.py`'s `write_current_url` keeps `CURRENT-URL.txt` pointing only at a verified-live URL). Browser visitors click Continue once on Pinggy's notice page; scripts pass `X-Pinggy-No-Screen: true`.

`systemd/` contains template unit files with placeholders to substitute before installing: `__REPO_ROOT__` (your repo checkout root), `__HOST_MONITOR_DIR__` (host directory holding `tactica-src` and monitor share), and (in `language-as-agent/systemd/`) `__LANG_AS_AGENT_DIR__` (path to `experiments/language-as-agent`). Container-internal paths (`/home/node/...` inside `k185-body`) stay as container paths. Set `K185_TUNNEL_UNIT` env (e.g. `k185-monitor-tunnel.service`) in the exporter unit if you want automatic `CURRENT-URL.txt` mirroring. Units include `pkill` guards and decoupled `After=`/`Requires=` on tunnel unit.

License of vendored assets: `three.min.js` MIT © Three.js authors, `d3.min.js` ISC © Mike Bostock (license headers retained). All other files here MIT (see repo `LICENSE`).
