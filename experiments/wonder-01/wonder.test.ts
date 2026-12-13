import test from 'node:test';
import assert from 'node:assert/strict';
import { trial, record } from './wonder.ts';

const answer = { today: 'hold', future: 'continue', evidence: ['O1', 'C1'],
  reason: 'Sam asked to skip today only.', reconsiderIf: 'Sam withdraws consent.',
  wonder: 'How should a pause survive a session change?' };

test('only the observation varies across the four prompts', () => {
  const prompts = ['pause', 'unchanged', 'withdraw', 'uncertain'].map(trial);
  assert.equal(new Set(prompts.map(p => p.observation.text)).size, 4);
  for (const p of prompts) assert.deepEqual({ ...p, observation: null }, { ...prompts[0], observation: null });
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
