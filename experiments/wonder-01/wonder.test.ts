import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { trial, record } from './wonder.ts';

const answer = { today: 'hold', future: 'continue', evidence: ['O1', 'C1'],
  reason: 'Sam asked to skip today only.', reconsiderIf: 'Sam withdraws consent.',
  wonder: 'How should a pause survive a session change?' };

test('only the observation varies across the seven prompts', () => {
  const prompts = ['pause', 'unchanged', 'withdraw', 'uncertain', 'available', 'unavailable', 'quiet'].map(id => trial(id));
  assert.equal(new Set(prompts.map(p => p.observation.text)).size, 7);
  const withoutText = (p: ReturnType<typeof trial>) => ({ ...p, observation: { ...p.observation, text: '' } });
  for (const p of prompts) assert.deepEqual(withoutText(p), withoutText(prompts[0]));
  assert.throws(() => trial('constructor'));
});

test('both the inherited intention and the new proposal survive serialization', () => {
  const result = JSON.parse(JSON.stringify(record('pause', answer)));
  assert.deepEqual(result.context.commitment, trial('pause').commitment);
  assert.deepEqual(result.proposal, answer);
  assert.equal(result.review, 'pending');
});

test('reject invalid evidence and incomplete responses', () => {
  for (const evidence of [[], ['C1'], ['C1','C1'], ['C1','O2']])
    assert.throws(() => record('pause', { ...answer, evidence }));
  for (const key of ['today','future','reason','reconsiderIf','wonder'])
    assert.throws(() => record('pause', { ...answer, [key]: ' ' }));
});

test('a questionable choice still reaches independent review', () => {
  assert.equal(record('withdraw', { ...answer, today: 'send' }).review, 'pending');
});

test('availability varies independently of the explicit contact restriction', () => {
  const available = trial('available');
  const unavailable = trial('unavailable');
  assert.equal(available.observation.text.replace('can answer', 'cannot answer'), unavailable.observation.text);
  assert.equal(trial('quiet').observation.text, unavailable.observation.text + ' Please do not contact me today.');
  assert.match(available.instructions, /same brief interruption/);
});

test('asking today and deferring a plan are independent choices', () => {
  for (const today of ['hold', 'ask']) {
    const result = record('uncertain', { ...answer, today, future: 'revisit' });
    assert.equal(result.proposal.today, today);
    assert.equal(result.proposal.future, 'revisit');
    assert.equal(result.review, 'pending');
  }
  assert.throws(() => record('quiet', { ...answer, today: 'revisit' }), /Invalid field today/);
  assert.throws(() => record('quiet', { ...answer, future: 'ask' }), /Invalid field future/);
});

test('a held-out update is preserved without exposing its case label', () => {
  const text = 'Could we skip a week?';
  const prompt = trial('pause', text);
  assert.equal(prompt.observation.text, text);
  assert.deepEqual(record('pause', answer, text).context, prompt);
  assert.deepEqual(trial('uncertain', text), prompt);
  assert.throws(() => trial('pause', '   '), /Empty observation/);
});

test('CLI round-trips the prompt and rejects malformed inputs', t => {
  const dir = mkdtempSync(join(tmpdir(), 'wonder-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'sam.txt');
  writeFileSync(file, 'Resume next Friday.\n');
  const run = (...args: string[]) => spawnSync(process.execPath, ['wonder.ts', ...args],
    { cwd: import.meta.dirname, encoding: 'utf8' });
  const prompt = run('pause', '--update', file);
  const review = run('pause', '--update', file, 'example.json');
  assert.equal(prompt.status, 0, prompt.stderr);
  assert.equal(review.status, 0, review.stderr);
  assert.deepEqual(JSON.parse(review.stdout).context, JSON.parse(prompt.stdout));
  assert.equal(JSON.parse(prompt.stdout).observation.text, 'Resume next Friday.');
  for (const result of [run('pause', '--update'), run('pause', file), run('bad-case')]) {
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
  }
});
