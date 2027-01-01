#!/usr/bin/env node
'use strict';
// Minimal standalone runner for agent-loop.js: type at the prompt and talk to a local model
// living inside a real Node.js process with main-thread JS execution and Mnemonica available.

const readline = require('node:readline');
const {createAgentLoop, createHttpModelCaller} = require('./agent-loop');

const url = process.env.STRATA_URL || 'http://127.0.0.1:8095/v1/chat/completions';
const model = process.env.STRATA_MODEL || 'local-qwen4-q4-k-m';
const apiKey = process.env.STRATA_API_KEY || '';

globalThis.tools = require('./strata-tools');
globalThis.strataTools = globalThis.tools;

// Core node:http/https caller — no undici fetch 300s headersTimeout; 1h default budget.
const callModel = createHttpModelCaller(url, model, 8192, Number(process.env.STRATA_TIMEOUT_MS) || 3600000, apiKey);

function speak(text) {
  const clean = String(text || '').trim();
  if (!clean) return;
  process.stdout.write('\n[strata] ' + clean + '\n');
  rl.prompt();
}

const loop = createAgentLoop({
  callModel,
  onRoomText: speak,
  maxRounds: Number(process.env.AGENT_MAX_ROUNDS || 120)
});

const rl = readline.createInterface({input: process.stdin, output: process.stdout, prompt: 'you> '});
process.stdout.write('Free JS agent loop (' + model + ' at ' + url + '). Type a message, /q to quit.\n');
rl.prompt();

// Serialize user prompts cleanly; agent-loop also has an internal mutex on shared history.
let chain = Promise.resolve();
rl.on('line', (line) => {
  const t = line.trim();
  if (t === '/q' || t === 'exit' || t === 'quit') { process.exit(0); return; }
  if (!t) { rl.prompt(); return; }
  chain = chain.then(async () => {
    try {
      const r = await loop.runTurn(t, 'local interactive session');
      speak(r.replyText);
    } catch (e) {
      process.stdout.write('(error: ' + String(e && e.message || e).slice(0, 200) + ')\n');
    }
  });
});
