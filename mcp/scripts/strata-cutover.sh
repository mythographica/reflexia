#!/usr/bin/env bash
# One-command cutover of local Strata from chat_s/run.js to shared Reflexia mcp runtime (profile 'strata').
# Safe-by-design:
#   1. Waits until Strata is NOT busy in a model turn (never interrupts an active thought unless --now passed).
#   2. Takes a READ-ONLY CDP snapshot of session + reflexiveBrain graph export + timer metadata, and backs up
#      state.json and work/memory to an experiments backup folder (originals never deleted).
#   3. Verifies Strata is STILL idle right after snapshot; re-snapshots if a timer started a turn meanwhile.
#   4. Sends graceful SIGTERM to old run.js and waits for clean exit (never blind SIGKILL).
#   5. execs starter-strata.sh in THIS terminal so you get her new interactive TUI directly.
# Options:
#   --now    skip waiting for busy=false (snapshot + cutover immediately — still backs up state first).
set -euo pipefail

MCP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
REPO_DIR="$(dirname "$MCP_DIR")"
export STRATA_HOME="${STRATA_HOME:-$(cd "$REPO_DIR/.." && pwd)/chat_s}"
export STRATA_CDP_PORT="${STRATA_CDP_PORT:-9229}"
OUT_DIR="${STRATA_SNAPSHOT_DIR:-$REPO_DIR/../experiments/2027-01-01-strata-to-mcp-migration}"

NOW_MODE=0
[ "${1:-}" = "--now" ] && NOW_MODE=1

echo "=== Strata cutover to shared Reflexia mcp runtime ==="
echo "STRATA_HOME: $STRATA_HOME"
echo "Snapshot/backup folder: $OUT_DIR"

status_json() { node "$MCP_DIR/scripts/strata-snapshot.mjs" status; }
json_field() { node -e 'const j=JSON.parse(process.argv[1]); process.stdout.write(String(j[process.argv[2]] ?? ""));' "$1" "$2"; }

# Check whether a process is listening on Strata CDP port first:
if ! st=$(status_json) 2>/dev/null; then st='{"ok":false}'; fi
old_ok="$(json_field "$st" ok 2>/dev/null || echo false)"

if [ "$old_ok" != "true" ]; then
  echo "No live Strata process found on CDP port $STRATA_CDP_PORT (already stopped?)."
  if [ ! -f "$OUT_DIR/snapshot-latest.json" ]; then
    echo "No existing migration snapshot at $OUT_DIR/snapshot-latest.json."
    echo "Her state.json, slots and notes on disk WILL still be loaded. Continuing with disk state only."
    export STRATA_SESSION_SNAPSHOT=""
  else
    echo "Using existing snapshot: $OUT_DIR/snapshot-latest.json"
    export STRATA_SESSION_SNAPSHOT="$OUT_DIR/snapshot-latest.json"
  fi
else
  OLD_PID="$(json_field "$st" pid)"
  echo "Found live Strata PID=$OLD_PID on CDP $STRATA_CDP_PORT."
  # Safety: confirm target PID is actually run.js before ever signaling it:
  ARGS="$(ps -p "$OLD_PID" -o args= 2>/dev/null || true)"
  case "$ARGS" in
    *run.js*) ;;
    *) echo "Refusing: PID $OLD_PID is not run.js ('$ARGS') — aborting without touching it." >&2; exit 1 ;;
  esac

  tries=0
  while true; do
    tries=$((tries + 1))
    st=$(status_json)
    busy="$(json_field "$st" busy)"
    if [ "$busy" != "true" ] || [ "$NOW_MODE" -eq 1 ]; then
      echo "Taking read-only snapshot while idle..."
      snap_out="$(node "$MCP_DIR/scripts/strata-snapshot.mjs" snapshot)"
      echo "$snap_out"
      # Re-check she did not start a model turn during snapshot — if she did, snapshot again after she finishes:
      st_after=$(status_json)
      busy_after="$(json_field "$st_after" busy)"
      if [ "$busy_after" = "true" ] && [ "$NOW_MODE" -ne 1 ]; then
        echo "A new turn started during snapshot — waiting to re-snapshot at clean boundary..."
        sleep 5
        continue
      fi
      break
    fi
    if [ "$tries" -gt 120 ]; then
      echo "Strata stayed busy after 10 minutes — aborting WITHOUT stopping her. Re-run later or pass --now." >&2
      exit 1
    fi
    echo "Strata is in a model turn (busy=true) — waiting for her to finish... (check $tries/120)"
    sleep 5
  done

  export STRATA_SESSION_SNAPSHOT="$OUT_DIR/snapshot-latest.json"
  echo "Sending graceful SIGTERM to old Strata PID=$OLD_PID..."
  kill -TERM "$OLD_PID"
  for i in $(seq 1 30); do
    if ! kill -0 "$OLD_PID" 2>/dev/null; then break; fi
    sleep 0.5
  done
  if kill -0 "$OLD_PID" 2>/dev/null; then
    echo "Old Strata process $OLD_PID did not exit within 15s — aborting before starting new runtime (port/state safety)." >&2
    exit 1
  fi
  echo "Old Strata stopped cleanly."
fi

# Prepare local gitignored starter-strata.sh from template if missing:
if [ ! -f "$MCP_DIR/starter-strata.sh" ]; then
  cp "$MCP_DIR/starter-strata.sh.example" "$MCP_DIR/starter-strata.sh"
  chmod 755 "$MCP_DIR/starter-strata.sh"
fi

export INSPECT_PORT="${INSPECT_PORT:-9229}"
export MCP_PORT="${MCP_PORT:-18779}"

echo "==================================================================="
echo " Starting Strata on shared Reflexia mcp runtime in THIS terminal."
echo " - Room log: $STRATA_HOME/strata.chat.log (unchanged file)"
echo " - Ctrl+C (idle) exits cleanly."
echo " - Rollback to old body: bash $MCP_DIR/scripts/strata-rollback.sh"
echo "==================================================================="
exec "$MCP_DIR/starter-strata.sh"
