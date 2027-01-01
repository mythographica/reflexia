'use strict';
const { parentPort, workerData } = require('node:worker_threads');
const { SABMailbox, SABAsyncField } = require('./sab-field');

// Keep a live channel handle on libuv's loop: Atomics.waitAsync alone does NOT ref the event loop,
// so an isolated worker awaiting only Atomics.waitAsync would exit. Listening on parentPort keeps it alive.
parentPort.ref();

(async () => {
  const mb = new SABMailbox(workerData.sab, { slotCount: workerData.slotCount, slotBytes: workerData.slotBytes });
  const greeting = new SABAsyncField(mb, 'workerGreeting');
  const replies = new SABAsyncField(mb, 'fromMain');

  // Async field setter + getter idiom over pure SAB + Atomics (zero postMessage for payload):
  greeting.slotPlaceholder = undefined;
  const pendingWrite = greeting.setValue ? greeting.setValue('worker-hello') : greeting.writeAsync('worker-hello');
  await pendingWrite;

  // Wait for two updates from main via Atomics.waitAsync (non-blocking libuv promise):
  const r1 = await replies.waitForUpdate(0);
  const r2 = await replies.waitForUpdate(r1.seq);

  await greeting.writeAsync('worker-got:' + r1.value + '+' + r2.value);
  parentPort.postMessage({ ok: true, r1: r1.value, r2: r2.value, r1seq: r1.seq, r2seq: r2.seq });
  parentPort.unref();
})().catch(e => { parentPort.postMessage({ ok: false, error: String(e && e.stack || e) }); parentPort.unref(); });
