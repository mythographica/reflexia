'use strict';
const http = require('node:http');
const { randomUUID } = require('node:crypto');

const SERVER_INFO = { name: 'reflexia-stdio-brain', version: '0.1.0' };

function toMcpResult(out) {
  if (out && out.__mcpResult) return out;
  const isErr = Boolean(out && out.ok === false);
  const seen = new WeakSet();
  let text;
  try {
    text = typeof out === 'string' ? out : JSON.stringify(out === undefined ? null : out, (k, v) => {
      if (typeof v === 'function') return '[Function]';
      if (v && typeof v === 'object') { if (seen.has(v)) return '[Circular]'; seen.add(v); }
      return v;
    }, 2);
  } catch (e) {
    text = JSON.stringify({ ok: false, error: 'Result not serializable: ' + String(e && e.message || e) });
  }
  const res = { content: [{ type: 'text', text }] };
  if (isErr) res.isError = true;
  if (out && typeof out === 'object' && !Array.isArray(out)) res.structuredContent = out;
  return res;
}

/**
 * Minimal Streamable HTTP MCP server on loopback inside the main Node process.
 * Supports:
 *  - POST JSON-RPC (`initialize`, `ping`, `tools/list`, `tools/call`, etc.) returning application/json
 *  - GET SSE stream for server-initiated `notifications/tools/list_changed` deltas
 *  - Optional Bearer token check via `authToken`
 */
function createMcpHttpServer(options) {
  const { toolsProvider, callTool } = options;
  const host = options.host || '127.0.0.1';
  const port = Number(options.port !== undefined ? options.port : (process.env.MCP_PORT !== undefined ? process.env.MCP_PORT : 18777));
  const authToken = options.authToken !== undefined ? options.authToken : (process.env.MCP_AUTH_TOKEN || '');
  const sessionId = randomUUID();

  const sseClients = new Set();
  let server = null;
  let boundPort = null;
  let keepaliveTimer = null;

  function broadcast(method, params) {
    const frame = 'event: message\ndata: ' + JSON.stringify({ jsonrpc: '2.0', method, params: params || {} }) + '\n\n';
    for (const res of Array.from(sseClients)) {
      try { res.write(frame); } catch (_) { sseClients.delete(res); }
    }
  }

  function notifyToolsChanged() {
    broadcast('notifications/tools/list_changed', {});
  }

  async function handleRpcMessage(msg) {
    if (!msg || typeof msg !== 'object') return { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } };
    const { id, method, params } = msg;
    const isNotification = id === undefined || id === null || String(method || '').startsWith('notifications/');

    if (method === 'initialize') {
      return {
        __httpStatus: 200,
        __sessionHeader: true,
        body: {
          jsonrpc: '2.0', id,
          result: {
            protocolVersion: (params && params.protocolVersion) || '2025-03-26',
            capabilities: { tools: { listChanged: true } },
            serverInfo: SERVER_INFO,
            instructions: 'Live Mnemonica brain inside a Node.js main-loop process. Self-authored tools are exposed as dyn_<name>; defining them emits notifications/tools/list_changed. Call brain_define_tool to add tools, repl_eval for main-realm JS, agent_chat to run a turn on the local agent brain, chat_peer/read_peer for k185 and Strata.',
          },
        },
      };
    }

    if (isNotification) return { __httpStatus: 202, body: null };

    if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: toolsProvider() } };
    if (method === 'resources/list') return { jsonrpc: '2.0', id, result: { resources: [] } };
    if (method === 'prompts/list') return { jsonrpc: '2.0', id, result: { prompts: [] } };

    if (method === 'tools/call') {
      const name = params && params.name;
      const args = (params && params.arguments) || {};
      try {
        const out = await callTool(name, args);
        return { jsonrpc: '2.0', id, result: toMcpResult(out) };
      } catch (e) {
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: String(e && e.message || e) }], isError: true } };
      }
    }

    return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found: ' + String(method) } };
  }

  function readBody(req, limitBytes = 8 * 1024 * 1024) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let n = 0;
      req.on('data', c => {
        n += c.length;
        if (n > limitBytes) { reject(new Error('Body too large')); req.destroy(); return; }
        chunks.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });
  }

  function authorized(req) {
    if (!authToken) return true;
    const h = req.headers['authorization'] || '';
    return h === ('Bearer ' + authToken);
  }

  function createServer() {
    server = http.createServer(async (req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      res.setHeader('X-Content-Type-Options', 'nosniff');

      if (u.pathname === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(Object.assign({ ok: true, name: SERVER_INFO.name, version: SERVER_INFO.version, port: boundPort, sseClients: sseClients.size }, options.healthProvider ? options.healthProvider() : {})));
        return;
      }

      // Embedded read-only extra routes (e.g. Mnemographica /3d/) take precedence over SSE GET handling:
      if (typeof options.extraHttpHandler === 'function') {
        try {
          const handled = await options.extraHttpHandler(req, res, u.pathname);
          if (handled) return;
        } catch (e) {
          if (!res.writableEnded) {
            res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: String(e && e.message || e).slice(0, 300) }));
          }
          return;
        }
      }

      if (!authorized(req)) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }

      // SSE channel for server -> client notifications (Streamable HTTP):
      if (req.method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          'Connection': 'keep-alive',
          'Mcp-Session-Id': sessionId,
        });
        res.write(': connected\n\n');
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        res.on('close', () => sseClients.delete(res));
        return;
      }

      if (req.method !== 'POST') {
        res.writeHead(405, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'POST JSON-RPC or GET SSE only' }));
        return;
      }

      try {
        const raw = await readBody(req);
        let parsed;
        try { parsed = JSON.parse(raw || '{}'); }
        catch (_) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
          return;
        }
        const sessionHdr = req.headers['mcp-session-id'] || sessionId;
        if (Array.isArray(parsed)) {
          const results = [];
          for (const item of parsed) {
            const r = await handleRpcMessage(item);
            if (r.body !== null && r.body !== undefined) results.push(r.body || r);
          }
          if (!results.length) { res.writeHead(202, { 'Mcp-Session-Id': sessionHdr }); res.end(); return; }
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Mcp-Session-Id': sessionHdr });
          res.end(JSON.stringify(results));
          return;
        }

        const r = await handleRpcMessage(parsed);
        if (r.__httpStatus === 202 || r.body === null) {
          res.writeHead(202, { 'Mcp-Session-Id': sessionHdr });
          res.end();
          return;
        }
        res.writeHead(r.__httpStatus || 200, { 'Content-Type': 'application/json; charset=utf-8', 'Mcp-Session-Id': sessionHdr });
        res.end(JSON.stringify(r.body || r));
      } catch (e) {
        if (!res.writableEnded) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32603, message: String(e.message || e) } }));
        }
      }
    });
  }

  return {
    async start() {
      if (server) return this;
      createServer();
      await new Promise((resolve, reject) => {
        const onErr = (e) => { server.removeListener('listening', onOk); reject(e); };
        const onOk = () => { server.removeListener('error', onErr); resolve(); };
        server.once('error', onErr);
        server.once('listening', onOk);
        server.listen(port, host);
      });
      boundPort = server.address().port;
      keepaliveTimer = setInterval(() => {
        for (const res of Array.from(sseClients)) {
          try { res.write(': keepalive\n\n'); } catch (_) { sseClients.delete(res); }
        }
      }, 20000);
      if (typeof keepaliveTimer.unref === 'function') keepaliveTimer.unref();
      return this;
    },
    get url() { return 'http://' + host + ':' + boundPort + '/mcp'; },
    get port() { return boundPort; },
    get sseClientCount() { return sseClients.size; },
    sessionId,
    notifyToolsChanged,
    broadcast,
    async close() {
      if (keepaliveTimer) clearInterval(keepaliveTimer);
      for (const res of Array.from(sseClients)) {
        try { res.end(); } catch (_) {}
      }
      sseClients.clear();
      if (server) {
        const srv = server;
        await new Promise((r) => {
          // Force-close all remaining keep-alive/SSE sockets so server.close callback cannot hang shutdown:
          srv.close(() => r());
          if (typeof srv.closeAllConnections === 'function') {
            try { srv.closeAllConnections(); } catch (_) {}
          }
          setTimeout(r, 1500).unref();
        });
        server = null;
      }
    },
  };
}

module.exports = { createMcpHttpServer };
