import test from 'node:test';
import assert from 'node:assert/strict';
import mnemonica from 'mnemonica';
import { ontology, replay } from './ontology.mjs';

const seed = { name: 'Expectation', meaning: 'Attendance expected', origin: 'one',
  requires: { expected: true } };
function setup() {
  const book = ontology();
  book.observe('one', { expected: true, obliged: false });
  book.proposeType(seed).define('First interpretation');
  return book;
}
function compare(book, requires) {
  return book.proposeType({ ...seed, name: 'Other', requires }).compare().comparisons
    .find(item => item.path === 'Experience.Expectation');
}

test('show both directions of disagreement and keep missing evidence unknown', () => {
  const book = setup();
  book.observe('two', { expected: false, obliged: true });
  book.observe('three', { expected: true });
  book.observe('four', { expected: true, obliged: true });
  const result = compare(book, { obliged: true });
  assert.equal(result.relation, 'overlap');
  assert.deepEqual(result.counterexamples, [
    { id: 'one', proposed: false, existing: true },
    { id: 'two', proposed: true, existing: false }
  ]);
  assert.deepEqual(result.shared, ['four']);
  assert.deepEqual(result.unknown, ['three']);
});

test('compare declared rules independently of how many examples agree', () => {
  const book = setup();
  for (const [rule, expected] of [
    [{ expected: true }, 'same-rule'], [{}, 'broader'],
    [{ expected: true, obliged: false }, 'narrower'],
    [{ expected: false }, 'incompatible'], [{ present: true }, 'overlap']
  ]) assert.equal(compare(book, rule).relation, expected);
  assert.deepEqual(compare(book, { expected: true, obliged: false }).counterexamples, []);
});

test('proposing is reversible and defining is explicit, even with identical rules', () => {
  const book = setup();
  const before = book.history();
  const proposal = book.proposeType({ ...seed, name: 'Other', meaning: 'Another reading' });
  proposal.compare();
  assert.throws(() => proposal.define(' '), /reason/);
  assert.deepEqual(book.history(), before);
  assert.throws(() => book.interpret('one', 'Experience.Other'), /Unknown type/);
  assert.equal(proposal.define('Keep both readings'), 'Experience.Other');
  assert.throws(() => book.proposeType(seed), /Already defined/);
  assert.throws(() => proposal.define('again'), /History changed/);
});

test('check deep inheritance and actual Mnemonica parent identity after restart', () => {
  const book = setup();
  const child = { ...seed, name: 'Optional', parent: 'Experience.Expectation',
    requires: { obliged: false }, meaning: 'Expected but optional' };
  const path = book.proposeType(child).define('Distinguish a duty');
  const before = book.history();
  assert.throws(() => book.proposeType({ ...child, name: 'Conflict', parent: path,
    requires: { expected: false } }), /Contradicts/);
  assert.deepEqual(book.history(), before);
  book.observe('two', { obliged: false });
  book.observe('three', { obliged: true });
  const copy = replay(JSON.parse(JSON.stringify(book.history())));
  assert.deepEqual(copy.history(), book.history());
  assert.equal(copy.interpret('two', path).result, null);
  assert.equal(copy.interpret('three', path).result, false);
  const { instance } = copy.interpret('one', path);
  assert.equal(mnemonica.utils.parent(mnemonica.utils.parent(instance)), copy.interpret('one', 'Experience').instance);
  assert.notEqual(instance, book.interpret('one', path).instance);
  assert.equal(instance.id, 'one');
});

test('new evidence invalidates an outstanding proposal', () => {
  const book = setup();
  const idea = book.proposeType({ ...seed, name: 'Additional' });
  book.observe('two', {});
  assert.throws(() => idea.define('obsolete'), /History changed/);
});

test('reject bad references, executable rules and ambiguous naming', () => {
  const book = setup();
  for (const invalid of [{ origin: 'missing' }, { parent: 'Unknown' }, { name: 'Experience' },
    { name: 'A.B' }, { requires: { expected: () => true } }, { requires: null }])
    assert.throws(() => book.proposeType({ ...seed, name: 'New', ...invalid }));
  assert.throws(() => book.observe('one', {}));
  assert.throws(() => replay([{ kind: 'edit' }]));
});

test('changing inputs or exported history cannot change earlier claims', () => {
  const book = ontology();
  const value = { expected: true };
  book.observe('one', value);
  book.proposeType({ ...seed, requires: value }).define('Original');
  value.expected = false;
  book.history()[1].spec.requires.expected = false;
  assert.equal(book.interpret('one', 'Experience.Expectation').result, true);
  assert.equal(book.history()[1].spec.requires.expected, true);
});
