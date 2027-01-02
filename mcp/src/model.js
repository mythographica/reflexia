'use strict';
const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');

function readApiKey(opts = {}) {
  if (opts.apiKey) return String(opts.apiKey).trim();
  const envKey = process.env.AGENT_API_KEY || process.env.MODEL_API_KEY;
  if (envKey) return String(envKey).trim();
  const file = opts.apiKeyFile || process.env.AGENT_API_KEY_FILE || process.env.MODEL_API_KEY_FILE;
  if (file && fs.existsSync(file)) return fs.readFileSync(file, 'utf8').trim();
  return '';
}

function hasModelApiKey(opts = {}) {
  if (readApiKey(opts)) return true;
  const file = opts.apiKeyFile || process.env.AGENT_API_KEY_FILE || process.env.MODEL_API_KEY_FILE;
  return Boolean(file && fs.existsSync(file));
}

/**
 * OpenAI-compatible chat completion via node:http/https (no undici bodyTimeout).
 * Supports SSE streaming (content + tool_calls assembly) and plain JSON responses.
 * Single outer `finish` owns timer/abort teardown so non-200 and timeout paths never leak handles.
 */
const VALID_EFFORTS = ['low', 'medium', 'high', 'max', 'default'];
function normalizeEffort(val, fallback = 'high') {
  if (val === undefined || val === null || val === '') return fallback;
  const v = String(val).trim().toLowerCase();
  if (v === 'off' || v === 'none' || v === 'provider') return 'default';
  if (!VALID_EFFORTS.includes(v)) return undefined;
  return v;
}

function createModelClient(opts = {}) {
  const url = opts.url || process.env.AGENT_MODEL_URL || process.env.MODEL_CHAT_URL || 'https://api.kimi.com/coding/v1/chat/completions';
  const model = opts.model || process.env.AGENT_MODEL || process.env.MODEL_NAME || 'k3.2-flash';
  const timeoutMs = Number(opts.timeoutMs || process.env.AGENT_MODEL_TIMEOUT_MS) > 0 ? Number(opts.timeoutMs || process.env.AGENT_MODEL_TIMEOUT_MS) : 600000;
  let reasoningEffort = normalizeEffort(opts.reasoningEffort !== undefined ? opts.reasoningEffort : process.env.AGENT_REASONING_EFFORT, 'high');

  function setEffort(next) {
    const norm = normalizeEffort(next, undefined);
    if (!norm) return { ok: false, error: 'Invalid effort "' + String(next) + '" — allowed: ' + VALID_EFFORTS.join(' | ') + ' (aliases: off/none/provider -> default)' };
    reasoningEffort = norm;
    return { ok: true, effort: reasoningEffort };
  }
  function getEffort() { return reasoningEffort; }

  function complete({ messages, tools = [], signal, onToken, effort, maxTokens } = {}) {
    return new Promise((resolve, reject) => {
      const key = readApiKey(opts);
      if (!key) {
        reject(new Error('No model API key set — export AGENT_API_KEY or MODEL_API_KEY, or set AGENT_API_KEY_FILE to a key file'));
        return;
      }
      const u = new URL(url);
      const lib = u.protocol === 'http:' ? http : https;
      const payloadObj = { model, messages, stream: true, tools: tools.length ? tools : undefined };
      const effForCall = effort !== undefined ? normalizeEffort(effort, undefined) : reasoningEffort;
      if (effForCall && effForCall !== 'default') payloadObj.reasoning_effort = effForCall;
      if (tools.length) payloadObj.tool_choice = 'auto';
      const mt = Number(maxTokens);
      if (Number.isFinite(mt) && mt > 0) payloadObj.max_tokens = Math.floor(mt);
      const body = Buffer.from(JSON.stringify(payloadObj), 'utf8');

      let settled = false;
      let totalTimer = null;
      let isJson = false;
      let content = '';
      let usage = null;
      let finishReason = null;
      const tcMap = new Map(); // index -> {id, type, function:{name, arguments}}

      const onAbort = () => finish(new Error('Aborted by operator'));

      function finish(err) {
        if (settled) return;
        settled = true;
        if (totalTimer) clearTimeout(totalTimer);
        if (signal) signal.removeEventListener('abort', onAbort);
        req.removeAllListeners('timeout');
        if (err) { req.destroy(); reject(err); return; }
        const sorted = Array.from(tcMap.keys()).sort((a, b) => a - b).map(k => tcMap.get(k));
        resolve({ content, toolCalls: sorted, usage, finishReason: finishReason || 'stop' });
      }

      const req = lib.request({
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || (u.protocol === 'http:' ? 80 : 443),
        path: u.pathname + u.search,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + key,
          'Content-Length': body.length,
          'Accept': 'text/event-stream, application/json',
        },
        timeout: timeoutMs,
      }, (res) => {
        const ctype = String(res.headers['content-type'] || '');
        isJson = ctype.includes('application/json');
        let sseBuf = '';
        let dataLines = [];
        let rawBuf = '';
        let errBody = '';

        const emitToken = (t) => { if (t && typeof onToken === 'function') onToken(t); };

        function processDataLineBlock() {
          if (!dataLines.length) return;
          const dataStr = dataLines.join('\n');
          dataLines = [];
          if (dataStr.trim() === '[DONE]') return;
          let obj;
          try { obj = JSON.parse(dataStr); } catch (_) { return; }
          if (obj.error) { finish(new Error('Model stream error: ' + JSON.stringify(obj.error).slice(0, 500))); return; }
          if (obj.usage) usage = obj.usage;
          const choice = obj.choices && obj.choices[0];
          if (!choice) return;
          if (choice.finish_reason) finishReason = choice.finish_reason;
          const d = choice.delta || choice.message || {};
          if (typeof d.content === 'string' && d.content) { content += d.content; emitToken(d.content); }
          if (Array.isArray(d.tool_calls)) {
            for (const tc of d.tool_calls) {
              const idx = tc.index !== undefined ? tc.index : 0;
              if (!tcMap.has(idx)) tcMap.set(idx, { id: tc.id || ('call_' + idx), type: 'function', function: { name: '', arguments: '' } });
              const cur = tcMap.get(idx);
              if (tc.id) cur.id = tc.id;
              if (tc.function) {
                if (tc.function.name) cur.function.name += tc.function.name;
                if (tc.function.arguments) cur.function.arguments += tc.function.arguments;
              }
            }
          }
        }

        if (res.statusCode !== 200) {
          res.setEncoding('utf8');
          res.on('data', c => { errBody += c; if (errBody.length > 8000) res.destroy(); });
          res.on('end', () => finish(new Error('Model HTTP ' + res.statusCode + ': ' + errBody.slice(0, 1000))));
          res.on('error', (e) => finish(e));
          return;
        }

        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          if (settled) return;
          if (isJson) { rawBuf += chunk; return; }
          sseBuf += chunk;
          // Normalize CRLF to LF for block splitting
          sseBuf = sseBuf.replace(/\r\n/g, '\n');
          let nl;
          while ((nl = sseBuf.indexOf('\n')) !== -1) {
            const line = sseBuf.slice(0, nl);
            sseBuf = sseBuf.slice(nl + 1);
            if (line === '') {
              processDataLineBlock();
            } else if (line.startsWith('data:')) {
              dataLines.push(line.slice(5).replace(/^ /, ''));
            }
          }
        });
        res.on('end', () => {
          if (settled) return;
          if (isJson) {
            try {
              const obj = JSON.parse(rawBuf);
              const choice = obj.choices && obj.choices[0] || {};
              const msg = choice.message || {};
              content = msg.content || '';
              if (Array.isArray(msg.tool_calls)) {
                msg.tool_calls.forEach((tc, i) => {
                  if (tc && tc.function) {
                    const k = tc.index !== undefined ? tc.index : i;
                    tcMap.set(k, { id: tc.id || ('call_' + k), type: 'function', function: { name: tc.function.name || '', arguments: tc.function.arguments || '' } });
                  }
                });
              }
              usage = obj.usage || null;
              finishReason = choice.finish_reason || 'stop';
            } catch (e) { finish(new Error('Model non-JSON response parse error: ' + String(rawBuf).slice(0, 400))); return; }
            finish(null);
            return;
          }
          processDataLineBlock();
          finish(null);
        });
        res.on('error', (e) => finish(e));
      });

      totalTimer = setTimeout(() => finish(new Error('Model request total timeout (' + timeoutMs + 'ms)')), timeoutMs);
      req.on('timeout', () => finish(new Error('Model socket timeout after ' + timeoutMs + 'ms')));
      req.on('error', (e) => finish(e));
      if (signal) {
        if (signal.aborted) { finish(new Error('Aborted by operator')); return; }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      req.write(body);
      req.end();
    });
  }

  return { complete, get url() { return url; }, get model() { return model; }, getEffort, setEffort, get reasoningEffort() { return reasoningEffort; } };
}

function parseToolArgs(tc) {
  const raw = tc && tc.function ? tc.function.arguments : '{}';
  if (!raw) return {};
  try { return JSON.parse(raw); } catch (_) { return { _unparsed: String(raw).slice(0, 2000) }; }
}

module.exports = { createModelClient, parseToolArgs, hasModelApiKey };
