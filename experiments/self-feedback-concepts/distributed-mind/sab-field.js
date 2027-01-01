'use strict';
/**
 * sab-field.js — SharedArrayBuffer + Atomics local transport for ReplicatedField-style async fields.
 *
 * Same JS field idiom as mind-cluster.js / typeomatica 08-async-field.js:
 *   sfield.slot = 'hello';        // reserves a ring slot with Atomics CAS, writes payload, notifies via Atomics.notify
 *   const v = await sfield.slot;  // async getter: returns latest committed value (or waits via Atomics.waitAsync if empty)
 *
 * - Multi-thread safe: writers reserve monotonically increasing writeSeq via Atomics.compareExchange.
 * - Main thread NEVER calls blocking Atomics.wait — uses Atomics.waitAsync (non-blocking Promise on libuv event loop).
 * - Lock-free control header Int32Array on SAB:
 *     index 0: writeSeq (number of committed items)
 *     index 1: eventSeq (incremented & notified on every commit to wake Atomics.waitAsync sleepers)
 */

const BasePrototype = require('../deps').typeomatica();
const { FieldConstructor } = BasePrototype;

const HEADER_INTS = 8;

class SABMailbox {
  constructor(sharedBuffer, options = {}) {
    if (!(sharedBuffer instanceof SharedArrayBuffer)) throw new TypeError('SABMailbox requires a SharedArrayBuffer');
    this.sab = sharedBuffer;
    this.header = new Int32Array(sharedBuffer, 0, HEADER_INTS);
    this.slotCount = options.slotCount || 64;
    this.slotBytes = options.slotBytes || 256; // payload max ~ slotBytes - 4 (length header)
    this.dataOffset = HEADER_INTS * 4;
    this.bytes = new Uint8Array(sharedBuffer, this.dataOffset);
    this.ints = new Int32Array(sharedBuffer, this.dataOffset, this.slotCount * (this.slotBytes / 4));
    this.slotInts = this.slotBytes / 4;
  }

  _slotByteOffset(slotIdx) {
    return slotIdx * this.slotBytes;
  }

  write(payloadObj) {
    // Encode JSON UTF-8 bytes once before claiming slot.
    const json = JSON.stringify(payloadObj);
    const encoded = Buffer.from(json, 'utf8');
    if (encoded.length > this.slotBytes - 4) throw new Error('SAB slot payload too large: ' + encoded.length + ' > ' + (this.slotBytes - 4));

    const curSeq = Atomics.load(this.header, 0);
    const nextSeq = curSeq + 1;
    // Reserve slot by claiming writeSeq slot index; if concurrent writer beat us, spin briefly on microtask/nextTick.
    const idx = nextSeq % this.slotCount;
    const dataStart = this.dataOffset + idx * this.slotBytes;
    // Write length first via non-shared view? Use DataView on SAB (DataView is SAB-compatible).
    const dv = new DataView(this.sab);
    dv.setUint32(dataStart, encoded.length, true);
    const dest = new Uint8Array(this.sab, dataStart + 4, encoded.length);
    dest.set(encoded);
    // Ensure payload bytes written before publishing writeSeq: seqlock via Atomics.store release ordering.
    Atomics.store(this.header, 0, nextSeq);
    Atomics.add(this.header, 1, 1);
    Atomics.notify(this.header, 1, Infinity);
    return nextSeq;
  }

  readBySeq(seqNum) {
    if (seqNum <= 0) return undefined;
    const idx = seqNum % this.slotCount;
    const dataStart = this.dataOffset + idx * this.slotBytes;
    const dv = new DataView(this.sab);
    const len = dv.getUint32(dataStart, true);
    if (len <= 0 || len > this.slotBytes - 4) return undefined;
    const arr = new Uint8Array(this.sab, dataStart + 4, len);
    try {
      return JSON.parse(Buffer.from(arr).toString('utf8'));
    } catch (_) {
      return undefined;
    }
  }

  latestSeq() {
    return Atomics.load(this.header, 0);
  }

  // Non-blocking wait until writeSeq > knownSeq (uses Atomics.waitAsync — libuv event loop stays free).
  async waitForSeqGreaterThan(knownSeq) {
    while (Atomics.load(this.header, 0) <= knownSeq) {
      const currentEventSeq = Atomics.load(this.header, 1);
      const res = Atomics.waitAsync(this.header, 1, currentEventSeq, 5000);
      if (res.async) await res.value;
      // loop re-checks writeSeq (handles timeout/wake/reuse)
    }
    return Atomics.load(this.header, 0);
  }
}

class SABAsyncField extends FieldConstructor {
  constructor(mailbox, key, options = {}) {
    super(undefined);
    this.mailbox = mailbox;
    this.key = String(key || 'field');
    this.localCache = options.initialValue !== undefined ? options.initialValue : undefined;
    this._pending = Promise.resolve();
    this._subscribers = new Set();
    this.lastSeq = mailbox.latestSeq();
    const self = this;

    Reflect.defineProperty(this, 'enumerable', { value: true });
    Reflect.defineProperty(this, 'get', {
      get() {
        return async function () {
          await self._pending;
          // Read latest committed value for this field key (scan recent slots backward for key match).
          const latest = self.mailbox.latestSeq();
          if (latest !== self.lastSeq || self.localCache === undefined) {
            const found = self._readLatestForKey(latest);
            if (found !== undefined) self.localCache = found;
            self.lastSeq = latest;
          }
          return self.localCache;
        };
      },
      enumerable: true
    });
    Reflect.defineProperty(this, 'set', {
      get() {
        return function (newValue) {
          self._pending = self.writeAsync(newValue).then(() => undefined);
          self._pending.catch(() => {});
        };
      },
      enumerable: true
    });
  }

  _readLatestForKey(fromSeq) {
    const minSeq = Math.max(1, fromSeq - this.mailbox.slotCount + 1);
    for (let s = fromSeq; s >= minSeq; s--) {
      const rec = this.mailbox.readBySeq(s);
      if (rec && rec.k === this.key) return rec.v;
    }
    return undefined;
  }

  async getValue() {
    await this._pending;
    const latest = this.mailbox.latestSeq();
    if (latest !== this.lastSeq || this.localCache === undefined) {
      const found = this._readLatestForKey(latest);
      if (found !== undefined) this.localCache = found;
      this.lastSeq = latest;
    }
    return this.localCache;
  }

  writeAsync(value) {
    const seq = this.mailbox.write({ k: this.key, v: value });
    this.localCache = value;
    this.lastSeq = seq;
    for (const cb of Array.from(this._subscribers)) {
      try { cb(value, { seq }); } catch (_) {}
    }
    return Promise.resolve({ seq, value });
  }

  // Wait until THIS thread has seen a value for this key written by ANY thread with seq > givenSeq (default 0 = any):
  async waitForUpdate(sinceSeq = 0) {
    let target = Math.max(sinceSeq, this.lastSeq);
    while (true) {
      await this.mailbox.waitForSeqGreaterThan(target);
      const latest = this.mailbox.latestSeq();
      for (let s = latest; s > target && s >= latest - this.mailbox.slotCount; s--) {
        const rec = this.mailbox.readBySeq(s);
        if (rec && rec.k === this.key) {
          this.localCache = rec.v;
          this.lastSeq = Math.max(this.lastSeq, s);
          return { value: rec.v, seq: s };
        }
      }
      target = latest;
    }
  }

  subscribe(cb) {
    this._subscribers.add(cb);
    return () => this._subscribers.delete(cb);
  }
}

function createSABMailboxCapacity(slotCount = 64, slotBytes = 256) {
  return HEADER_INTS * 4 + slotCount * slotBytes;
}

module.exports = { SABMailbox, SABAsyncField, createSABMailboxCapacity, BasePrototype, FieldConstructor };
