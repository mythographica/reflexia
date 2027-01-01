'use strict';
/**
 * mind-cluster.js — Distributed mind prototype: Mongo-style Primary/Secondary replication
 * with priority, TypeØmatica async fields on top, and capability-routed telepathy (`ask`).
 *
 * Field idiom matches typeomatica/examples/08-async-field.js:
 *   doc.thought = 'x';           // setter starts async commit, records _pending
 *   const committed = await doc.thought; // getter awaits _pending and returns committed value
 *   const receipt = await fieldInstance.setValue('y'); // explicit commit receipt {seq, term, value}
 */

const { EventEmitter } = require('node:events');
const BasePrototype = require('../deps').typeomatica();
const { FieldConstructor } = BasePrototype;

let REQ_COUNTER = 0;
function nextReqId(prefix = 'r') {
  return prefix + '_' + Date.now().toString(36) + '_' + (++REQ_COUNTER).toString(36);
}

// Priority lanes: 0 = commit/control/urgent telepathy, 1 = normal telepathy/sync, 2 = background/dream bulk.
// Drains strictly highest non-empty lane first (starvation-free optional aging hook kept minimal here).
class PriorityLanes {
  constructor() {
    this.lanes = [[], [], []];
  }
  push(item, priority = 1) {
    const p = Math.max(0, Math.min(2, Number(priority) || 0));
    this.lanes[p].push(item);
  }
  pop() {
    for (let i = 0; i < 3; i++) {
      if (this.lanes[i].length) return this.lanes[i].shift();
    }
    return null;
  }
  size() {
    return this.lanes[0].length + this.lanes[1].length + this.lanes[2].length;
  }
}

class ReplicatedField extends FieldConstructor {
  constructor(initialValue, options = {}) {
    super(initialValue);
    this._value = initialValue;
    this._typeTag = initialValue === null ? 'null' : typeof initialValue;
    this._pending = Promise.resolve();
    this._subscribers = new Set();
    this._node = null;   // bound by MindNode.attachField
    this._key = options.key || null;
    this.fieldPriority = Number.isFinite(options.priority) ? options.priority : 1;

    const self = this;
    Reflect.defineProperty(this, 'enumerable', { value: true });
    Reflect.defineProperty(this, 'get', {
      get() {
        return async function () {
          await self._pending;
          return self._value;
        };
      },
      enumerable: true
    });
    Reflect.defineProperty(this, 'set', {
      get() {
        return function (newValue) {
          self._assertType(newValue);
          self._pending = self._startWrite(newValue).then(() => undefined);
          self._pending.catch(() => {}); // prevent unhandled rejection; surfaced via getter/setValue
        };
      },
      enumerable: true
    });
  }

  _assertType(v) {
    const t = v === null ? 'null' : typeof v;
    if (t !== this._typeTag) {
      throw new TypeError('Type Mismatch');
    }
  }

  _startWrite(v) {
    if (!this._node) return Promise.reject(new Error('ReplicatedField not attached to a MindNode'));
    return this._node._writeField(this._key, v);
  }

  _applyCommitted(v, entry) {
    this._value = v;
    for (const cb of Array.from(this._subscribers)) {
      try { cb(v, entry); } catch (_) {}
    }
  }

  subscribe(cb) {
    this._subscribers.add(cb);
    return () => this._subscribers.delete(cb);
  }

  async getValue() {
    await this._pending;
    return this._value;
  }

  // Explicit commit API returning {seq, term, value}; preferred when caller wants receipt directly.
  setValue(v) {
    this._assertType(v);
    const p = this._startWrite(v);
    this._pending = p.then(() => undefined);
    this._pending.catch(() => {});
    return p;
  }
}

// Build a TypeØmatica BaseProxy instance whose properties are live ReplicatedField descriptors.
// fieldsSpec: { propName: initialValue }
// Returns { doc, fields } where fields[propName] is the underlying ReplicatedField handle.
function createMindDocument(fieldsSpec, options = {}) {
  const fields = {};
  const initial = {};
  for (const k of Object.keys(fieldsSpec)) {
    const field = new ReplicatedField(fieldsSpec[k], { key: k, priority: options.fieldPriorities && options.fieldPriorities[k] });
    fields[k] = field;
    initial[k] = field;
  }
  const Base = BasePrototype(initial);
  class MindDoc extends Base {
    constructor() {
      super();
      for (const k of Object.keys(fields)) this[k] = fields[k];
    }
  }
  return { doc: new MindDoc(), fields };
}

class MindNode extends EventEmitter {
  constructor(options) {
    super();
    this.nodeId = String(options.nodeId || 'node-' + Math.random().toString(36).slice(2, 8));
    this.priority = Number.isFinite(options.priority) ? options.priority : 1; // node priority (election + routing)
    this.role = options.role === 'primary' ? 'primary' : 'secondary';
    this.capabilities = Array.isArray(options.capabilities) ? options.capabilities.slice() : [];
    this.handlers = options.handlers || {}; // capability or seat-name -> async (payload, meta) => result
    this.onAsk = typeof options.onAsk === 'function' ? options.onAsk : null;

    this.term = this.role === 'primary' ? (options.term || 1) : (options.term || 0);
    this.lastSeq = options.lastSeq || 0;
    this.log = []; // committed oplog entries (bounded)
    this.logLimit = options.logLimit || 5000;
    this.inboxBuffer = new Map(); // seq -> entry (out-of-order staging)
    this.fields = new Map();      // fieldKey -> Set<ReplicatedField>
    this.fieldTypes = new Map();  // fieldKey -> initial type tag
    this.peerCapabilities = new Map(); // nodeId -> {capabilities, priority, role}

    this.transport = null;       // attached transport adapter
    this.sendLanes = new PriorityLanes();
    this.pumping = false;
    this.connected = false;
    this.pendingForwards = new Map(); // reqId -> {resolve, reject, timer}
    this.pendingAsks = new Map();     // reqId -> {resolve, reject, timer}
    this.askQueue = new PriorityLanes();
    this.askQueueRunning = false;

    if (this.role === 'primary') {
      this.connected = true;
      this.peerCapabilities.set(this.nodeId, { capabilities: this.capabilities.slice(), priority: this.priority, role: 'primary' });
    }
  }

  attachTransport(adapter) {
    // adapter: { send(msg, {target, priority}), connect?(), close?(), onMessage(fn) }
    this.transport = adapter;
    adapter.onMessage((msg) => this.receive(msg));
    if (typeof adapter.connect === 'function') adapter.connect();
    return this;
  }

  _send(msg, target = 'primary', priority = 0) {
    if (!this.transport) return;
    this.transport.send(msg, { target, priority });
  }

  // Outbound priority pump: drains control/replication (lane 0) before normal (1) before bulk (2).
  enqueueOutgoing(msg, target = 'primary', priority = 0) {
    this.sendLanes.push({ msg, target }, priority);
    if (this.pumping) return;
    this.pumping = true;
    const drain = () => {
      while (this.transport) {
        const item = this.sendLanes.pop();
        if (!item) break;
        try { this.transport.send(item.msg, { target: item.target, priority: item.priority }); } catch (_) {}
      }
      this.pumping = false;
    };
    setImmediate(drain);
  }

  _registerFieldInstance(fieldKey, field) {
    field._node = this;
    field._key = fieldKey;
    if (!this.fields.has(fieldKey)) this.fields.set(fieldKey, new Set());
    this.fields.get(fieldKey).add(field);
    this.fieldTypes.set(fieldKey, field._typeTag);
  }

  attachDocument(fieldsByKey) {
    const handles = [];
    for (const k of Object.keys(fieldsByKey)) {
      const f = fieldsByKey[k] instanceof ReplicatedField ? fieldsByKey[k] : new ReplicatedField(fieldsByKey[k], { key: k });
      this._registerFieldInstance(k, f);
      handles.push(f);
    }
    return handles;
  }

  subscribe(fieldKey, cb) {
    const set = this.fields.get(fieldKey);
    const f = set && set.values().next().value;
    if (f) return f.subscribe(cb);
    // allow subscribing before field instance attached
    const proxyField = new ReplicatedField(undefined, { key: fieldKey });
    proxyField._assertType = () => {}; // type set on first commit
    proxyField._typeTag = undefined;
    this._registerFieldInstance(fieldKey, proxyField);
    return proxyField.subscribe(cb);
  }

  // --- Commits (Primary authority + Secondary write forwarding) ---

  _writeField(fieldKey, value, reqId) {
    if (this.role === 'primary' && this.connected) {
      return Promise.resolve(this._commitAsPrimary(fieldKey, value, reqId || null));
    }
    // Secondary (or offline): forward to primary, resolve when replicated entry applies locally.
    return new Promise((resolve, reject) => {
      const id = reqId || nextReqId('w');
      const timer = setTimeout(() => {
        this.pendingForwards.delete(id);
        reject(new Error('Forward commit timeout for field ' + fieldKey));
      }, this.commitTimeoutMs || 15000);
      this.pendingForwards.set(id, { resolve, reject, timer });
      this.enqueueOutgoing({ type: 'forwardCommit', reqId: id, fieldKey, value, author: this.nodeId }, 'primary', 0);
    });
  }

  _commitAsPrimary(fieldKey, value, reqId, author) {
    const entry = {
      seq: this.lastSeq + 1,
      term: this.term,
      key: fieldKey,
      value,
      author: author || this.nodeId,
      reqId: reqId || null,
      ts: Date.now()
    };
    this._applyOne(entry);
    this._broadcastOplog([entry]);
    return entry;
  }

  _broadcastOplog(entries) {
    // Transport target 'replica' = primary broadcasts to all connected secondaries.
    if (this.role !== 'primary') return;
    this.enqueueOutgoing({ type: 'oplog', term: this.term, entries, from: this.nodeId }, 'replica', 0);
  }

  _applyOne(entry) {
    this.lastSeq = entry.seq;
    this.log.push(entry);
    if (this.log.length > this.logLimit) this.log.splice(0, this.log.length - this.logLimit);

    const set = this.fields.get(entry.key);
    if (set) {
      for (const f of set) {
        // Update committed value and clear stale type tags only on first real commit:
        if (f._typeTag === undefined) f._typeTag = entry.value === null ? 'null' : typeof entry.value;
        f._value = entry.value;
        f._applyCommitted(entry.value, entry);
      }
    }
    if (entry.reqId && this.pendingForwards.has(entry.reqId)) {
      const p = this.pendingForwards.get(entry.reqId);
      clearTimeout(p.timer);
      this.pendingForwards.delete(entry.reqId);
      p.resolve(entry);
    }
    this.emit('commit', entry);
  }

  _applyRemoteEntries(entries, fromTerm) {
    if (fromTerm !== undefined && fromTerm > this.term) {
      this.term = fromTerm;
      if (this.role === 'primary') {
        // Another node with higher term/epoch won: step down safely (Mongo/Raft term fencing).
        this.role = 'secondary';
      }
    }
    for (const e of entries) {
      if (e.term < this.term) continue;            // reject stale term writes (fencing)
      if (e.term > this.term) { this.term = e.term; if (this.role === 'primary') this.role = 'secondary'; }
      if (e.seq <= this.lastSeq) continue;          // idempotent: duplicates skipped
      this.inboxBuffer.set(e.seq, e);
    }
    // Strict linear order: apply only contiguous seq = lastSeq+1.
    while (this.inboxBuffer.has(this.lastSeq + 1)) {
      const next = this.inboxBuffer.get(this.lastSeq + 1);
      this.inboxBuffer.delete(this.lastSeq + 1);
      this._applyOne(next);
    }
  }

  // Called by transport on initial link-up / reconnect; sends hello with lastSeq for oplog catch-up.
  announcePresence() {
    this.peerCapabilities.set(this.nodeId, { capabilities: this.capabilities.slice(), priority: this.priority, role: this.role });
    this.enqueueOutgoing({ type: 'hello', nodeId: this.nodeId, term: this.term, lastSeq: this.lastSeq, priority: this.priority, capabilities: this.capabilities }, 'primary', 0);
  }

  receive(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'hello') {
      // Primary receives secondary registration.
      this.peerCapabilities.set(msg.nodeId, { capabilities: msg.capabilities || [], priority: msg.priority || 1, role: 'secondary' });
      this.emit('peerJoined', { nodeId: msg.nodeId, capabilities: msg.capabilities || [] });
      if (this.role === 'primary') {
        const entries = this.log.filter(e => e.seq > (msg.lastSeq || 0));
        const out = { type: 'welcome', term: this.term, entries, peers: Object.fromEntries(this.peerCapabilities), primaryId: this.nodeId };
        if (this.transport && typeof this.transport.sendToPeer === 'function') {
          this.transport.sendToPeer(msg.nodeId, out);
        } else {
          this.enqueueOutgoing(out, msg.nodeId, 0);
        }
        // Share new peer capabilities with other secondaries:
        this.enqueueOutgoing({ type: 'peers', peers: { [msg.nodeId]: this.peerCapabilities.get(msg.nodeId) } }, 'replica', 1);
      }
      return;
    }
    if (msg.type === 'welcome' || msg.type === 'peers') {
      if (msg.peers) {
        for (const [id, info] of Object.entries(msg.peers)) this.peerCapabilities.set(id, info);
      }
      if (msg.type === 'welcome') {
        this.connected = true;
        if (typeof msg.term === 'number') this.term = msg.term;
        if (msg.entries && msg.entries.length) this._applyRemoteEntries(msg.entries, msg.term);
        this.emit('synced', { lastSeq: this.lastSeq, term: this.term });
      }
      return;
    }
    if (msg.type === 'oplog') {
      if (typeof msg.term === 'number' && msg.term < this.term) return; // stale leader fenced
      this._applyRemoteEntries(msg.entries || [], msg.term);
      return;
    }
    if (msg.type === 'forwardCommit') {
      if (this.role !== 'primary') return;
      this._commitAsPrimary(msg.fieldKey, msg.value, msg.reqId, msg.author || 'unknown');
      return;
    }
    if (msg.type === 'ask') {
      this._handleIncomingAsk(msg);
      return;
    }
    if (msg.type === 'askReply') {
      const p = this.pendingAsks.get(msg.reqId);
      if (p) {
        clearTimeout(p.timer);
        this.pendingAsks.delete(msg.reqId);
        if (msg.error) {
          const err = new Error(String(msg.error));
          err.code = msg.code || 'ASK_FAILED';
          p.reject(err);
        } else p.resolve(msg.result);
      }
      return;
    }
    if (msg.type === 'elect') {
      this.receiveElection(msg);
    }
  }

  // --- Telepathy (Level 3): ask directly by seat OR by capability, priority-routed ---

  ask(payload, options = {}) {
    const reqId = nextReqId('ask');
    const timeoutMs = Number(options.timeoutMs) > 0 ? options.timeoutMs : 15000;
    const priority = options.priority !== undefined ? options.priority : 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingAsks.delete(reqId);
        reject(new Error('Telepathy ask timed out after ' + timeoutMs + 'ms (reqId=' + reqId + ')'));
      }, timeoutMs);
      this.pendingAsks.set(reqId, { resolve, reject, timer });
      const msg = {
        type: 'ask',
        reqId,
        from: this.nodeId,
        fromPriority: this.priority,
        toSeat: options.toSeat || null,
        toCapability: options.capability || null,
        priority,
        payload,
        ts: Date.now()
      };
      // Direct peer target when target is another nodeId goes through transport routing (star hub or direct link).
      if (this.role === 'primary') {
        if (options.toSeat && options.toSeat !== this.nodeId) {
          this.enqueueOutgoing(msg, options.toSeat, priority);
        } else {
          // Primary resolves capability routing locally (may run local handler or forward to a capable peer).
          this._handleIncomingAsk(msg);
        }
      } else {
        const target = options.toSeat || options.viaSeat || 'primary';
        this.enqueueOutgoing(msg, target, priority);
      }
    });
  }

  _resolveCapabilityTarget(capability) {
    const candidates = [];
    for (const [id, info] of this.peerCapabilities) {
      if ((info.capabilities || []).includes(capability)) candidates.push({ nodeId: id, priority: info.priority });
    }
    if (!candidates.some(c => c.nodeId === this.nodeId) && this.capabilities.includes(capability)) {
      candidates.push({ nodeId: this.nodeId, priority: this.priority });
    }
    candidates.sort((a, b) => b.priority - a.priority || a.nodeId.localeCompare(b.nodeId));
    return candidates.length ? candidates[0].nodeId : null;
  }

  _handleIncomingAsk(msg) {
    if (this.role === 'primary' && msg.toSeat && msg.toSeat !== this.nodeId) {
      // Star-hub relay: primary routes telepathy to the addressed peer without interpreting payload.
      if (this.transport && typeof this.transport.sendToPeer === 'function') {
        this.transport.sendToPeer(msg.toSeat, msg);
        return;
      }
    }
    if (this.role === 'primary' && msg.toCapability && !msg.toSeat) {
      const target = this._resolveCapabilityTarget(msg.toCapability);
      if (target && target !== this.nodeId) {
        if (this.transport && typeof this.transport.sendToPeer === 'function') {
          this.transport.sendToPeer(target, msg);
          return;
        }
        this.enqueueOutgoing(Object.assign({}, msg, { toSeat: target }), target, msg.priority || 1);
        return;
      }
    }
    if (msg.toSeat && msg.toSeat !== this.nodeId) {
      // Addressed to someone else and we cannot relay — ignore rather than steal work.
      return;
    }

    // Local execution — queued by request priority (0 highest).
    this.askQueue.push(msg, msg.priority);
    this._drainAskQueue();
  }

  async _drainAskQueue() {
    if (this.askQueueRunning) return;
    this.askQueueRunning = true;
    try {
      while (true) {
        const item = this.askQueue.pop();
        if (!item) break;
        const t0 = Date.now();
        let result = null, error = null, code = null;
        try {
          const meta = { from: item.from, fromPriority: item.fromPriority, priority: item.priority, reqId: item.reqId, elapsedAt: t0 };
          const handler = (item.toCapability && this.handlers[item.toCapability]) || (item.toSeat && this.handlers[item.toSeat]) || this.onAsk;
          if (!handler) {
            code = 'NO_CAPABILITY_HANDLER';
            throw new Error('No handler on ' + this.nodeId + ' for capability ' + item.toCapability);
          }
          result = await handler(item.payload, meta);
        } catch (e) {
          error = String(e && e.message || e).slice(0, 500);
          code = e.code || code || 'ASK_HANDLER_ERROR';
        }
        this.enqueueOutgoing({ type: 'askReply', reqId: item.reqId, to: item.from, ok: !error, result, error, code, elapsedMs: Date.now() - t0 }, item.from, item.priority);
      }
    } finally {
      this.askQueueRunning = false;
    }
  }

  // --- Priority-based primary election / stepDown (simplified Raft term bump) ---

  async stepDown(candidatesPriorities) {
    if (this.role !== 'primary') return false;
    const higher = (candidatesPriorities || []).find(c => c.nodeId !== this.nodeId && c.priority > this.priority);
    this.role = 'secondary';
    this.connected = true;
    if (higher) {
      // Hand off cleanly to higher-priority candidate via explicit elect message (single controlled transition).
      this.term += 1;
      const elect = { type: 'elect', term: this.term, nodeId: higher.nodeId, lastSeq: this.lastSeq, log: this.log.slice(-this.logLimit) };
      if (this.transport && typeof this.transport.sendToPeer === 'function') this.transport.sendToPeer(higher.nodeId, elect);
      else this.enqueueOutgoing(elect, higher.nodeId, 0);
    }
    return true;
  }

  receiveElection(msg) {
    // Candidate election: becomes primary only if msg names this node and term >= current.
    if (msg.term > this.term) {
      this.term = msg.term;
      this._applyRemoteEntries(msg.log || [], msg.term);
      // Only accept election when lastSeq is contiguous with our applied log (no lost commits):
      if (this.lastSeq === (msg.lastSeq || this.lastSeq)) {
        this.role = 'primary';
        this.connected = true;
        this.peerCapabilities.set(this.nodeId, { capabilities: this.capabilities.slice(), priority: this.priority, role: 'primary' });
        this.emit('becamePrimary', { term: this.term, lastSeq: this.lastSeq });
        if (this.transport && typeof this.transport.broadcastPeers === 'function') this.transport.broadcastPeers();
      }
    }
  }

  close() {
    for (const [, p] of this.pendingAsks) { clearTimeout(p.timer); p.reject(new Error('Node closed')); }
    this.pendingAsks.clear();
    for (const [, p] of this.pendingForwards) { clearTimeout(p.timer); p.reject(new Error('Node closed')); }
    this.pendingForwards.clear();
    if (this.transport && typeof this.transport.close === 'function') this.transport.close();
  }
}

module.exports = { MindNode, ReplicatedField, PriorityLanes, createMindDocument, BasePrototype };
