'use strict';
/**
 * Portable dependency resolution for self-feedback concept tests.
 * Tries normal package resolution first, then the sibling language-as-agent install (for offline checkout runs).
 * ws is optional: pass WS_MODULE_PATH or install ws to enable the WebSocket loopback test.
 */
function tryPaths(list) {
  for (const p of list) {
    try { return require(p); } catch (_) {}
  }
  return null;
}

function mnemonica(injected) {
  if (injected) return injected;
  const m = tryPaths(['mnemonica', '../language-as-agent/node_modules/mnemonica']);
  if (!m) throw new Error('mnemonica package not found — run npm install or set NODE_PATH');
  return m;
}

function typeomatica() {
  const t = tryPaths(['typeomatica', '../language-as-agent/node_modules/typeomatica']);
  if (!t) throw new Error('typeomatica package not found — run npm install or set NODE_PATH');
  return t;
}

function ws() {
  const w = tryPaths([process.env.WS_MODULE_PATH, 'ws'].filter(Boolean));
  return w;
}

module.exports = { mnemonica, typeomatica, ws };
