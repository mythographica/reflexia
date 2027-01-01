'use strict';
const path = require('node:path');

function loadMnemonica(injected) {
  if (injected) return injected;
  if (process.env.MNEMONICA_PATH) return require(process.env.MNEMONICA_PATH);
  try { return require('mnemonica'); } catch (_) {}
  // Repo-relative fallback: <repo>/experiments/language-as-agent/node_modules/mnemonica
  const repoSibling = path.resolve(__dirname, '..', '..', 'experiments', 'language-as-agent', 'node_modules', 'mnemonica');
  return require(repoSibling);
}

module.exports = { loadMnemonica };
