'use strict';
// Offline unit tests for agent-loop.js and strata-tools.js (no network / model calls).
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {createAgentLoop, runJsBlock} = require('./agent-loop');
const {createTools} = require('./strata-tools');

async function main() {
  // --- runJsBlock & real main-thread JS + Mnemonica mutation ---
  const r0 = await runJsBlock('await new Promise(r => setTimeout(r, 20)); return {v: 6 * 7};');
  assert(r0.ok && r0.result.includes('42'), 'basic block return value');

  const rMn = await runJsBlock(`
    const col = mnemonica.createTypesCollection({blockErrors: false});
    const RootC = col.define('Root', function () {});
    const r = new RootC();
    RootC.define('Plant', function (g) { this.growth = g || 0; this.water = function(k){ this.growth += (k || 1); return this.growth; }; });
    const p = new r.Plant(0);
    p.water(3);
    p.water(4);
    return {fieldNow: p.growth, isRoot: p instanceof RootC};
  `);
  assert(rMn.ok && rMn.result.includes('fieldNow: 7') && rMn.result.includes('isRoot: true'), 'real Mnemonica mutation & lineage');

  const tStart = Date.now();
  const rInf = await runJsBlock('while(true){}', {});
  assert(!rInf.ok && Date.now() - tStart < 4500, 'infinite loop aborted by V8 timeout, process survives');

  // --- agent loop flow + cross-turn history + promptSelf ---
  delete globalThis.__strataAgentHist;
  const posted = [];
  const replies = [
    'Running code first.\n\n```js\nsession.testVal = 40 + 2;\nreturn session.testVal;\n```',
    'Result is 42.',
    'Remembered.',
    'Inner thought via promptSelf.'
  ];
  const loop = createAgentLoop({
    callModel: async () => replies.shift(),
    onRoomText: t => posted.push(t),
    buildSystem: () => 'SYS'
  });
  const r1 = await loop.runTurn('compute', '');
  assert.strictEqual(r1.replyText, 'Result is 42.');
  assert.deepStrictEqual(posted, ['Running code first.'], 'mid-work prose posted once, final reply returned once');

  const r2 = await loop.runTurn('remember?', '');
  assert.strictEqual(r2.replyText, 'Remembered.');
  assert(JSON.stringify(loop.history).includes('testVal'), 'cross-turn history kept');

  const postedBefore = posted.length;
  const r3 = await globalThis.promptSelf('inner prompt');
  assert.strictEqual(r3.replyText, 'Inner thought via promptSelf.');
  assert.strictEqual(posted.length, postedBefore + 1, 'promptSelf posted via onRoomText once');

  // --- strata-tools in isolated gitignored work/test-* directory ---
  const testWork = path.join(__dirname, 'work', 'test-' + process.pid);
  const t = createTools({workDir: testWork});
  t.remember('counter note about self-esteem', ['insight']);
  t.saveSlot('s1', {a: [1, 2, 3]});
  const tFresh = createTools({workDir: testWork});
  assert.strictEqual(tFresh.recall('self-esteem').length, 1, 'notes persist to fresh tools instance');
  assert.deepStrictEqual(tFresh.loadSlot('s1'), {a: [1, 2, 3]}, 'slots persist to fresh tools instance');
  assert.throws(() => t.saveSlot('../bad', {}), 'slot name traversal rejected');

  t.every('boom', 25, () => { throw new Error('timer boom test'); });
  await new Promise(r => setTimeout(r, 90));
  t.stop('boom');
  assert(fs.readFileSync(t.paths.timerErrFile, 'utf8').includes('timer boom test'), 'timer errors caught & logged, process survived');

  console.log('ALL strata-loop tests PASSED');
}

main().catch(e => { console.error(e); process.exit(1); });
