'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createBrain } = require('../src/brain');

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reflexia-brain-test-'));
  t.after(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  return dir;
}

test('defineTool promotes tested tools, validates schema, versions upgrades and persists across restart', async (t) => {
  const dir = tmpDir(t);
  const brain = createBrain({ stateDir: dir });

  const def = await brain.defineTool({
    name: 'tripleIt',
    description: 'Triples n',
    schema: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] },
    source: 'async function(args) { return { tripled: args.n * 3 }; }',
    testSource: 'async function(call) { const r = await call({ n: 5 }); return r.tripled === 15; }',
    reason: 'unit test initial',
  });
  assert.equal(def.ok, true);
  assert.equal(def.version, 1);
  assert.equal(brain.stats().toolsCount, 1);

  // Schema validation rejects before running handler:
  const bad = await brain.executeTool('tripleIt', { n: 'not-a-number' });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /Argument schema error/);
  assert.equal(brain.listToolsDetailed()[0].uses, 0, 'schema-rejected calls do not increment uses');

  const okRun = await brain.executeTool('tripleIt', { n: 7 });
  assert.equal(okRun.ok, true);
  assert.deepEqual(okRun.result, { tripled: 21 });

  // Failing pre-promotion testSource must reject and keep previous tool intact:
  const rejected = await brain.defineTool({
    name: 'tripleIt',
    description: 'Bad upgrade',
    schema: { type: 'object', properties: {} },
    source: 'async function(args) { return { tripled: 0 }; }',
    testSource: 'async function(call) { const r = await call({ n: 5 }); return r.tripled === 999; }',
  });
  assert.equal(rejected.ok, false);
  assert.equal(brain.listToolsDetailed()[0].version, 1, 'rejected upgrade does not bump live version');

  // Valid upgrade increments version and keeps usage stats:
  const up = await brain.defineTool({
    name: 'tripleIt',
    description: 'Triples n (v2)',
    schema: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] },
    source: 'async function(args) { return { tripled: args.n * 3, v: 2 }; }',
    reason: 'upgrade',
  });
  assert.equal(up.version, 2);
  assert.equal(up.replaced, true);
  const detail = brain.listToolsDetailed()[0];
  assert.equal(detail.version, 2);
  assert.equal(detail.uses, 1, 'uses preserved across upgrade (1 prior successful executeTool call)');

  // Model-facing tool specs update live on next read:
  assert.ok(brain.modelToolSpecs().some(s => s.function.name === 'tripleIt' && s.function.description.includes('(v2)')));
  assert.ok(brain.hasMcpDynamic('dyn_tripleIt'));

  // Notes, type methods and prompt facets:
  brain.addNote('alpha beta gamma', ['tagA'], 'tester');
  brain.addNote('beta delta', ['tagB'], 'tester');
  assert.equal(brain.searchNotes('alpha').length, 1);
  assert.equal(brain.searchNotes('beta').length, 2);

  const mRes = brain.addTypeMethod({
    typeName: 'Note', methodName: 'wordCount',
    source: 'function() { return this.text.trim().split(/\\s+/).filter(Boolean).length; }',
  });
  assert.equal(mRes.ok, true);
  assert.equal(mRes.appliedToLive, 2);
  // Fresh instance gets method via postCreation hook:
  const freshNote = new brain.col.Note('one two three four', [], 'test');
  assert.equal(freshNote.wordCount(), 4);

  // Tool type dynamic method applied to live and future Tool instances:
  const tmRes = brain.addTypeMethod({
    typeName: 'Tool', methodName: 'label',
    source: 'function() { return this.name + "@" + this.version; }',
  });
  assert.equal(tmRes.ok, true);
  assert.equal(tmRes.appliedToLive, 1);
  const freshTool = new brain.col.Tool({ name: 'demo', description: 'd', schema: { type: 'object' }, source: 'async function(){ return 1; }', version: 3 });
  assert.equal(freshTool.label(), 'demo@3');
  // Denied prototype-polluting / thenable names rejected:
  assert.equal(brain.addTypeMethod({ typeName: 'Note', methodName: 'then', source: 'function(){}' }).ok, false);

  const f1 = brain.evolvePromptFacet('style', 'Be concise.');
  assert.equal(f1.version, 1);
  brain.evolvePromptFacet('style', 'Be verbose.');
  assert.equal(brain.revertPromptFacet('style').text, 'Be concise.');
  assert.equal(brain.promptFacetsText().includes('Be concise.'), true);

  // Restart/replay from same stateDir:
  const brain2 = createBrain({ stateDir: dir });
  assert.equal(brain2.stats().toolsCount, 1);
  assert.equal(brain2.stats().notesCount, 2);
  const replayRun = await brain2.executeTool('tripleIt', { n: 4 });
  assert.equal(replayRun.result.tripled, 12);
  assert.equal(replayRun.toolVersion, 2);
  assert.equal(brain2.searchNotes('alpha').length, 1);
  const freshNote2 = new brain2.col.Note('x y', [], 't');
  assert.equal(freshNote2.wordCount(), 2);
  assert.equal(brain2.promptFacetsText().includes('Be concise.'), true);

  // removeTool emits removal and stops model exposure:
  const rem = brain2.removeTool('tripleIt');
  assert.equal(rem.ok, true);
  assert.equal(brain2.modelToolSpecs().length, 0);
});

test('createBrain honors reservedNames and event callbacks', async (t) => {
  const dir = tmpDir(t);
  const events = [];
  let changes = 0;
  const brain = createBrain({
    stateDir: dir,
    reservedNames: new Set(['sh', 'define_tool']),
    onEvent: (ev) => events.push(ev),
    onToolsChanged: () => { changes++; },
  });
  const res = await brain.defineTool({
    name: 'sh', description: 'collision', schema: { type: 'object' },
    source: 'async function() { return 1; }',
  });
  assert.equal(res.ok, false);
  assert.match(res.error, /reserved/);
  assert.equal(changes, 0);
  assert.equal(events.filter(e => e.kind === 'tool-defined').length, 0);
});
