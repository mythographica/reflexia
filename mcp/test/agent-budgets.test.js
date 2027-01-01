'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');

function mkToolResp(id, name, argsObj) {
  return { content: '', toolCalls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(argsObj) } }], finishReason: 'tool_calls', usage: null };
}

test('no artificial 25-step cap by default; explicit budgets still honored; breaker only stops real identical-failure loops', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reflexia-budgets-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 1. 33 varied successful tool steps (> old 25 limit) complete cleanly to model's own final answer:
  let calls1 = 0;
  const mockLong = {
    url: 'mock://long', model: 'mock-long',
    async complete() {
      calls1 += 1;
      if (calls1 <= 32) return mkToolResp('c' + calls1, 'memory_note', { text: 'step note ' + calls1 });
      return { content: 'Done after 32 tool calls.', toolCalls: [], finishReason: 'stop', usage: null };
    },
  };
  const app1 = await createApp({ headless: true, mcpPort: 0, stateDir: path.join(dir, 'a'), modelClient: mockLong, apiKey: 'k' });
  try {
    const r = await app1.runUserText('do 32 things');
    assert.equal(r.ok, true);
    assert.equal(r.steps, 33, 'turn ran past 25 steps (33 total model steps) with no artificial cap');
    assert.equal(r.replyText, 'Done after 32 tool calls.');
    assert.equal(Boolean(r.bugLoop), false);
    assert.equal(app1.brain.stats().notesCount, 32);

    // Same default run: consecutive IDENTICAL failures DO trip real-bug breaker when configured small:
    const appBug = await createApp({ headless: true, mcpPort: 0, stateDir: path.join(dir, 'bug'), modelClient: null, apiKey: 'k',
      failLoopLimit: 4,
      modelClient: {
        url: 'mock://bug', model: 'mock-bug',
        async complete() { return mkToolResp('bad_' + Math.random(), 'nonExistentTool', { x: 1 }); },
      },
    });
    try {
      const rb = await appBug.runUserText('loop failing');
      assert.equal(rb.bugLoop, true);
      assert.equal(rb.ok, false);
      assert.equal(rb.steps, 4, 'breaker fired after 4 identical failures (test-configured threshold)');
      const hist = appBug.agent.getHistory();
      const toolResults = hist.filter(m => m.role === 'tool');
      assert.equal(toolResults.length, 4, 'every tool_call id still got a matching tool result before stopping');
      assert.ok(rb.reason.includes('identical tool call failed 4 times'));
    } finally { await appBug.close(); }

    // 2. Same failing tool called with VARYING args is NOT an identical loop -> no bug breaker:
    let varyCalls = 0;
    const mockVary = {
      url: 'mock://vary', model: 'mock-vary',
      async complete() {
        varyCalls += 1;
        if (varyCalls <= 8) return mkToolResp('v' + varyCalls, 'nonExistentTool', { n: varyCalls });
        return { content: 'Recovered after varied probes.', toolCalls: [], finishReason: 'stop', usage: null };
      },
    };
    const appVary = await createApp({ headless: true, mcpPort: 0, stateDir: path.join(dir, 'vary'), modelClient: mockVary, failLoopLimit: 4 });
    try {
      const rv = await appVary.runUserText('probe varied');
      assert.equal(rv.ok, true, 'varying-args failures must NOT trip identical-failure breaker: ' + JSON.stringify(rv));
      assert.equal(rv.steps, 9);
    } finally { await appVary.close(); }

    // 3. Explicit maxSteps option still honored when operator explicitly sets a budget:
    const mockAlways = {
      url: 'mock://always', model: 'mock-always',
      async complete() { return mkToolResp('t_' + Math.random(), 'memory_note', { text: 'n' + Math.random() }); },
    };
    const appExplicit = await createApp({ headless: true, mcpPort: 0, stateDir: path.join(dir, 'explicit'), modelClient: mockAlways, maxSteps: 5 });
    try {
      const re = await appExplicit.runUserText('explicit budget');
      assert.equal(re.steps, 5);
      assert.match(re.replyText, /Explicit step budget 5 reached/);
    } finally { await appExplicit.close(); }
  } finally {
    await app1.close();
  }
});
