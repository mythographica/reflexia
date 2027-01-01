'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');
const { createModelClient } = require('../src/model');

function sseFrame(obj) { return 'data: ' + JSON.stringify(obj) + '\n\n'; }

function writeSseToolCall(res, id, name, argsStr, parts = 1) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  const step = Math.ceil(argsStr.length / parts);
  for (let i = 0; i < parts; i++) {
    const frag = argsStr.slice(i * step, (i + 1) * step);
    const tc = { index: 0, type: 'function', function: i === 0 ? { name, arguments: frag } : { arguments: frag } };
    if (i === 0) tc.id = id;
    res.write(sseFrame({ choices: [{ index: 0, delta: { tool_calls: [tc] }, finish_reason: null }] }));
  }
  res.write(sseFrame({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }));
  res.write('data: [DONE]\n\n');
  res.end();
}

function writeSseText(res, chunks) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const c of chunks) {
    res.write(sseFrame({ choices: [{ index: 0, delta: { content: c }, finish_reason: null }] }));
  }
  res.write(sseFrame({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }));
  res.write('data: [DONE]\n\n');
  res.end();
}

test('agent loop invents a tool, sees it on next model step, calls it, and answers — in one runtime', async (t) => {
  const bodies = [];
  let callNum = 0;
  const defineArgs = JSON.stringify({
    name: 'doubleIt',
    description: 'Doubles n',
    schema: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] },
    source: 'async function(args) { return { doubled: args.n * 2 }; }',
    testSource: 'async function(call) { const r = await call({ n: 2 }); return r.doubled === 4; }',
    reason: 'e2e self-augmentation test',
  });

  const fake = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      if (req.url === '/err') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'boom' }));
        return;
      }
      if (req.url === '/json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'plain-json-reply' }, finish_reason: 'stop' }] }));
        return;
      }
      const body = JSON.parse(raw);
      bodies.push(body);
      callNum += 1;
      if (callNum === 1) return writeSseToolCall(res, 'call_1', 'define_tool', defineArgs, 3);
      if (callNum === 2) return writeSseToolCall(res, 'call_2', 'doubleIt', '{"n":21}', 1);
      return writeSseText(res, ['42', ' is the answer.']);
    });
  });
  await new Promise(r => fake.listen(0, '127.0.0.1', r));
  t.after(() => { fake.closeAllConnections?.(); fake.close(); });
  const baseUrl = 'http://127.0.0.1:' + fake.address().port;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reflexia-e2e-'));
  const app = await createApp({
    headless: true, mcpPort: 0, stateDir: dir,
    modelUrl: baseUrl + '/v1/chat/completions', model: 'fake-model', apiKey: 'dummy-key',
  });
  t.after(async () => { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const r = await app.runUserText('Create doubleIt and compute double 21');
  assert.equal(r.ok, true, 'turn succeeded: ' + JSON.stringify(r));
  assert.equal(r.steps, 3);
  assert.equal(r.replyText, '42 is the answer.');
  assert.equal(bodies.length, 3);

  // Step 1 tools include define_tool; step 2 tools MUST already include freshly invented doubleIt:
  const step1Tools = bodies[0].tools.map(t => t.function.name);
  const step2Tools = bodies[1].tools.map(t => t.function.name);
  assert.ok(step1Tools.includes('define_tool'));
  assert.ok(step2Tools.includes('doubleIt'), 'dynamic tool visible to model on next step');
  const toolMsg1 = bodies[1].messages.find(m => m.role === 'tool' && m.tool_call_id === 'call_1');
  assert.ok(toolMsg1 && toolMsg1.content.includes('"ok":true'), 'step 2 carries tool result of define_tool');

  const toolMsg2 = bodies[2].messages.find(m => m.role === 'tool' && m.tool_call_id === 'call_2');
  assert.ok(toolMsg2 && toolMsg2.content.includes('"doubled":42'), 'step 3 carries doubleIt result 42');

  // The same runtime exposes dyn_doubleIt over MCP too:
  const mcpOut = await app.mcpCallTool('dyn_doubleIt', { n: 10 });
  assert.equal(mcpOut.result.doubled, 20);

  // REPL in main V8 realm:
  const replOut = await app.repl('1 + 2');
  assert.equal(replOut.ok, true);
  assert.equal(replOut.result, '3');

  // run_js never leaks live rawValue objects into history:
  const circ = await app.agent.executeAnyTool('run_js', { code: 'const o = { a: 1 }; o.self = o; return o;' });
  assert.equal(circ.ok, true);
  assert.equal('rawValue' in circ, false);
  assert.ok(JSON.stringify(circ).length < 5000);

  // Model client error and plain JSON paths (regression for cleanup timer/reject args):
  const errClient = createModelClient({ url: baseUrl + '/err', apiKey: 'k' });
  await assert.rejects(() => errClient.complete({ messages: [] }), /Model HTTP 500/);
  const jsonClient = createModelClient({ url: baseUrl + '/json', apiKey: 'k' });
  const jsonRes = await jsonClient.complete({ messages: [] });
  assert.equal(jsonRes.content, 'plain-json-reply');

  // Regression: MODEL_API_KEY / AGENT_API_KEY env vars must be used by client even without opts.apiKey:
  const savedModelKey = process.env.MODEL_API_KEY;
  const savedAgentKey = process.env.AGENT_API_KEY;
  try {
    process.env.MODEL_API_KEY = 'placeholder-test-key';
    delete process.env.AGENT_API_KEY;
    // Intercept outgoing Authorization header via a small local server:
    let seenAuth = '';
    const authServer = http.createServer((req, res) => {
      seenAuth = req.headers.authorization || '';
      req.resume();
      req.on('end', () => writeSseText(res, ['env-ok']));
    });
    await new Promise(r => authServer.listen(0, '127.0.0.1', r));
    try {
      const c = createModelClient({ url: 'http://127.0.0.1:' + authServer.address().port + '/v1/chat/completions' });
      const r2 = await c.complete({ messages: [] });
      assert.equal(r2.content, 'env-ok');
      assert.equal(seenAuth, 'Bearer placeholder-test-key');
    } finally {
      authServer.closeAllConnections?.();
      authServer.close();
    }
  } finally {
    if (savedModelKey === undefined) delete process.env.MODEL_API_KEY; else process.env.MODEL_API_KEY = savedModelKey;
    if (savedAgentKey === undefined) delete process.env.AGENT_API_KEY; else process.env.AGENT_API_KEY = savedAgentKey;
  }
});
