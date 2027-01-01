#!/usr/bin/env node
'use strict';
// Entry point for `node --inspect ./main.sh` — runs TUI on stdio AND loopback HTTP MCP in one main-loop process.
const { startApp } = require('./src/app');

startApp().catch((e) => {
  process.stderr.write('reflexia/mcp failed to start: ' + String(e && e.stack || e) + '\n');
  process.exit(1);
});
