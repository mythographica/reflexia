#!/usr/bin/env bash
# Rollback to Strata's original chat_s/run.js body (same state.json, slots, notes and strata.chat.log room file).
# Stop any running mcp Strata process first (Ctrl+C inside its TUI), then run this script.
set -euo pipefail
MCP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
REPO_DIR="$(dirname "$MCP_DIR")"
export STRATA_HOME="${STRATA_HOME:-$(cd "$REPO_DIR/.." && pwd)/chat_s}"

cd "$STRATA_HOME"
echo "Starting original Strata chat_s/run.js in $STRATA_HOME ..."
exec node run.js
