'use strict';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

function resolveGrokBin(explicit) {
  if (explicit) return String(explicit);
  const pathEnv = String(process.env.PATH || '');
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, 'grok');
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch (_) {}
  }
  return 'grok';
}

/**
 * On-demand `askGrok(prompt, opts)` bridge to local Grok Build CLI (`grok`).
 * - Uses local Grok OAuth subscription (no API key needed, no shell — execFile argv array only).
 * - Prompt passed via `--prompt-file` (0600 temp file, deleted in finally) — never on argv/ps, avoids flag injection
 *   and avoids `-p` conflict (`--prompt-file` already implies single headless turn; passing `-p` exits with code 2).
 * - Read-only `plan` permission mode by default; model-supplied permissionMode is allowlisted to ['plan', 'default']
 *   so code running inside an agent cannot self-escalate Grok's tool permissions.
 * - Bounded concurrency (default 2 simultaneous Grok processes, FIFO queue beyond that) + hard child timeout.
 * - Never throws: always resolves `{ ok: true, text, durationMs, ... }` or `{ ok: false, error, durationMs }`.
 */
function createGrokBridge(options = {}) {
  const bin = resolveGrokBin(options.bin || process.env.GROK_BIN);
  const defaultTimeoutMs = Number(options.timeoutMs || process.env.GROK_TIMEOUT_MS) || 180000;
  const maxConcurrent = Math.max(1, Math.min(8, Number(options.maxConcurrent) || 2));
  let activeCount = 0;
  const waiters = [];

  function acquire() {
    if (activeCount < maxConcurrent) { activeCount += 1; return Promise.resolve(); }
    return new Promise(resolve => waiters.push(() => { activeCount += 1; resolve(); }));
  }
  function release() {
    activeCount = Math.max(0, activeCount - 1);
    const next = waiters.shift();
    if (next) next();
  }

  function runOnce(prompt, opts = {}) {
    return (async () => {
      const t0 = Date.now();
      const timeoutRaw = Number(opts.timeoutMs || defaultTimeoutMs);
      const timeoutMs = Number.isFinite(timeoutRaw) ? Math.max(500, Math.min(600000, timeoutRaw)) : defaultTimeoutMs;
      const requestedMode = String(opts.permissionMode || options.permissionMode || 'plan');
      const permissionMode = requestedMode === 'default' ? 'default' : 'plan';
      const turnsRaw = Number(opts.maxTurns || options.maxTurns || 1);
      const maxTurns = Number.isFinite(turnsRaw) ? Math.max(1, Math.min(3, Math.trunc(turnsRaw))) : 1;
      const model = typeof opts.model === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(opts.model) ? opts.model : null;
      const noMemory = opts.noMemory !== false;

      const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'grok-ask-'));
      try {
        const promptFile = path.join(dir, 'prompt.txt');
        await fsp.writeFile(promptFile, prompt, { mode: 0o600 });
        const args = [
          '--prompt-file', promptFile,
          '--output-format', 'plain',
          '--max-turns', String(maxTurns),
          '--permission-mode', permissionMode,
        ];
        if (noMemory) args.push('--no-memory');
        if (model) args.push('--model', model);

        const out = await new Promise(resolve => {
          execFile(bin, args, {
            timeout: timeoutMs,
            killSignal: 'SIGKILL',
            maxBuffer: 16 * 1024 * 1024,
            cwd: dir,
            windowsHide: true,
          }, (err, stdout, stderr) => {
            resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') });
          });
        });
        const durationMs = Date.now() - t0;
        if (out.err) {
          const errMsg = (out.err.killed || out.err.signal === 'SIGKILL'
            ? 'Grok timed out or was killed (' + String(out.err.signal || 'SIGKILL') + ')'
            : String(out.err.message || out.err)) + (out.stderr.trim() ? ' | ' + out.stderr.trim().slice(0, 300) : '');
          return { ok: false, error: errMsg.slice(0, 600), durationMs };
        }
        return { ok: true, text: out.stdout.trim(), durationMs };
      } catch (e) {
        return { ok: false, error: String(e && e.message || e).slice(0, 500), durationMs: Date.now() - t0 };
      } finally {
        try { await fsp.rm(dir, { recursive: true, force: true }); } catch (_) {}
      }
    })();
  }

  async function askGrok(prompt, opts = {}) {
    if (typeof prompt !== 'string' || !prompt.trim()) {
      return { ok: false, error: 'askGrok: prompt must be a non-empty string', durationMs: 0 };
    }
    if (prompt.length > 200000) {
      return { ok: false, error: 'askGrok: prompt exceeds 200000 chars', durationMs: 0 };
    }
    await acquire();
    try { return await runOnce(prompt, opts); } finally { release(); }
  }

  return { askGrok, bin };
}

module.exports = { createGrokBridge, resolveGrokBin };
