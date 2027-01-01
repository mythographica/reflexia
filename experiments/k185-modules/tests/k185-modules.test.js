'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
// Let recovered self-actions resolve `mnemonica` from sibling language-as-agent install without global NODE_PATH:
process.env.K185_MAIN_PATH = process.env.K185_MAIN_PATH || path.resolve(ROOT, '../language-as-agent/package.json');
const results = [];
function check(name, fn) { results.push({ name, fn }); }

function walkJs(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walkJs(p));
    else if (e.isFile() && e.name.endsWith('.js') && !p.includes(`${path.sep}tests${path.sep}`)) out.push(p);
  }
  return out;
}

check('manifest.json lists recovered runtime modules and self-actions with provenance', () => {
  const m = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  assert.ok(m.mnemicModules.length >= 4);
  assert.ok(m.selfActions.some(a => a.name === 'k185DeepScan'));
  assert.ok(m.selfActions.some(a => a.name === 'k185ShmProbe'));
});

check('All recovered MnemicModule JS files compile cleanly (vm.Script compile-only, no side effects)', () => {
  const files = walkJs(path.join(ROOT, 'mnemic-modules'));
  assert.ok(files.length >= 4);
  for (const f of files) {
    const code = fs.readFileSync(f, 'utf8');
    new vm.Script(code, { filename: f }); // throws SyntaxError if invalid
  }
});

check('main.js and lib/greet.js load as real CommonJS modules (MnemonicModule persistence chain)', () => {
  const mainMod = require(path.join(ROOT, 'mnemic-modules/main.js'));
  assert.equal(mainMod.version, 2);
  assert.equal(typeof mainMod.boot, 'function');
  const info = mainMod.boot(5, { inspect: () => ({ ok: true }) });
  assert.equal(info.doubled, 10);
  assert.equal(info.hasMnemonica, true);
});

check('k185DeepScan self-authored mailbox works end-to-end outside live worker (send -> reply -> answered status + lineage)', async () => {
  const deepScan = require(path.join(ROOT, 'self-actions/k185DeepScan.js'));
  try {
    const status0 = await deepScan({}, { op: 'status' });
    assert.equal(status0.ok, true);

    const sent = await deepScan({}, { op: 'send', kind: 'question', fromSeat: 'astra', text: 'How does feedback change weights?' });
    assert.equal(sent.ok, true, JSON.stringify(sent));
    assert.equal(sent.msg.status, 'pending');
    assert.ok(sent.msg.signals.question === true, 'postCreation hook derived question signal');

    // preCreation validation rejects empty text (wrapped by action send try/catch into ok:false):
    const bad = await deepScan({}, { op: 'send', kind: 'note', fromSeat: 'astra', text: '   ' });
    assert.equal(bad.ok, false, 'Empty message rejected by preCreation hook');

    const replied = await deepScan({}, { op: 'reply', id: sent.msg.id, text: 'Hebbian feedback changes weights.' });
    assert.equal(replied.ok, true, JSON.stringify(replied));
    assert.equal(replied.parentStatus, 'answered');
    assert.equal(replied.reply.parentMsgId, sent.msg.id);

    const fetched = await deepScan({}, { op: 'get', id: sent.msg.id });
    assert.equal(fetched.ok, true);
    assert.equal(fetched.msg.status, 'answered');
    assert.equal(fetched.msg.replyText, 'Hebbian feedback changes weights.');
  } finally {
    // Clean module-global state so repeated test runs stay independent:
    delete process.__k185MB;
  }
});

check('k185ShmProbe self-action exports a callable async function (not invoked to avoid writing shared /dev/shm in tests)', () => {
  const shmProbe = require(path.join(ROOT, 'self-actions/k185ShmProbe.js'));
  assert.equal(typeof shmProbe, 'function');
  assert.equal(shmProbe.constructor.name, 'AsyncFunction');
});

check('self-ext-types/MeshSmokeAsync.json is a persisted self-authored async type spec from live runtime', () => {
  const spec = JSON.parse(fs.readFileSync(path.join(ROOT, 'self-ext-types/MeshSmokeAsync.json'), 'utf8'));
  assert.equal(spec.name, 'MeshSmokeAsync');
  assert.ok(spec.handler.startsWith('async function'));
});

(async () => {
  let passed = 0, failed = 0;
  for (const t of results) {
    try { await t.fn(); passed++; console.log('PASS:', t.name); }
    catch (e) { failed++; console.error('FAIL:', t.name, '\n ', e.stack || e); }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
