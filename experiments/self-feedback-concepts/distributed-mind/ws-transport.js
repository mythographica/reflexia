'use strict';
/**
 * ws-transport.js — WebSocket transport adapter for MindNode (star topology: Primary = WS server, Secondaries = WS clients).
 * Uses existing `ws` package (injected via options.wsImpl so zero global install assumptions).
 * - Secondaries dial OUT to primary URL (NAT-friendly: laptop can dial out to VDS public IP; no inbound ports on laptop).
 * - On every (re)connect client calls node.announcePresence() -> primary sends welcome with missed oplog since lastSeq.
 * - Primary relays addressed telepathy (`ask`/`askReply` with target nodeId) via sendToPeer.
 */

function createWSServerTransport({ port, host = '127.0.0.1', wsImpl }) {
  const { WebSocketServer } = wsImpl;
  const wss = new WebSocketServer({ port, host });
  const clients = new Map(); // nodeId -> ws
  let messageHandler = null;
  let nodeRef = null;
  const queue = [];

  wss.on('connection', (ws, req) => {
    let nodeId = null;
    try {
      const u = new URL(req.url, 'http://localhost');
      nodeId = u.searchParams.get('nodeId');
    } catch (_) {}
    if (nodeId) clients.set(nodeId, ws);

    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch (_) { return; }
      // If client hasn't identified by query param, learn from hello payload:
      if (!nodeId && msg.type === 'hello' && msg.nodeId) {
        nodeId = msg.nodeId;
        clients.set(nodeId, ws);
      }
      if (messageHandler) messageHandler(msg);
      else queue.push(msg);
    });
    ws.on('close', () => {
      if (nodeId && clients.get(nodeId) === ws) clients.delete(nodeId);
    });
  });

  function sendToSocket(ws, obj) {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
  }

  return {
    adapter: {
      onMessage(fn) {
        messageHandler = fn;
        while (queue.length) fn(queue.shift());
      },
      send(msg, { target = 'replica' } = {}) {
        if (target === 'replica') {
          for (const ws of clients.values()) sendToSocket(ws, msg);
        } else if (clients.has(target)) {
          sendToSocket(wsFor(target), msg);
        } else {
          for (const ws of clients.values()) sendToSocket(ws, msg);
        }
      },
      sendToPeer(nodeId, msg) {
        const ws = wsFor(nodeId);
        if (ws) sendToSocket(ws, msg);
      },
      close() {
        for (const ws of clients.values()) { try { ws.terminate(); } catch (_) {} }
        wss.close();
      },
      ready: new Promise((resolve) => wss.once('listening', () => resolve(wss.address().port)))
    },
    clients
  };

  function wsFor(nodeId) { return clients.get(nodeId); }
}

function createWSClientTransport({ url, nodeId, wsImpl, reconnectMs = 200, reconnect: allowReconnect = true }) {
  const WebSocketClient = wsImpl.WebSocket || wsImpl;
  let ws = null;
  let messageHandler = null;
  let nodeRef = null;
  let closed = false;
  let reconnectTimer = null;
  const outbox = [];

  function openSocket() {
    const sep = url.includes('?') ? '&' : '?';
    ws = new WebSocketClient(url + sep + 'nodeId=' + encodeURIComponent(nodeId));
    ws.on('open', () => {
      // Flush raw queued frames, then announce presence for oplog catch-up:
      while (outbox.length) ws.send(outbox.shift());
      if (nodeRef) nodeRef.announcePresence();
    });
    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch (_) { return; }
      if (messageHandler) messageHandler(msg);
    });
    ws.on('close', () => {
      if (!closed && allowReconnect) {
        reconnectTimer = setTimeout(openSocket, reconnectMs);
      }
    });
    ws.on('error', () => {}); // 'close' handler handles reconnect
  }

  return {
    adapter: {
      onMessage(fn) { messageHandler = fn; },
      bindNode(node) { nodeRef = node; },
      connect() {
        nodeRef = this.nodeRef || nodeRef;
        openSocket();
      },
      send(msg) {
        if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
        else outbox.push(JSON.stringify(msg));
      },
      close() {
        closed = true;
        if (reconnectTimer) clearTimeout(reconnectTimer);
        if (ws) { try { ws.close(); } catch (_) {} }
      },
      closeSocketSimulateDrop() {
        // Simulate network drop WITHOUT disabling auto-reconnect (for reconnect tests):
        if (ws) ws.terminate();
      }
    },
    setNodeRef(n) { nodeRef = n; }
  };
}

module.exports = { createWSServerTransport, createWSClientTransport };
