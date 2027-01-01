import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { journal } from './journal.mjs';
import mnemonica from 'mnemonica';

const events = name => readFileSync(new URL(name, import.meta.url), 'utf8').trim().split('\n').map(line => JSON.parse(line));
const start = events('room.jsonl');
const later = events('later.jsonl');

test('stopping after a question creates no further entries', () => {
  const book = journal();
  start.forEach(book.append);
  assert.deepEqual(book.snapshot().map(x => x.id), ['a','b','c']);
  assert.deepEqual(book.vocabulary(), ['Encounter','Encounter.Finished','Encounter.Finished.Question']);
});

test('a later connection can cross branches without changing parentage', () => {
  const book = journal();
  start.forEach(book.append);
  const old = book.snapshot();
  later.forEach(book.append);
  assert.ok(book.vocabulary().includes('Encounter.KeepingAPlace'));
  assert.equal(mnemonica.utils.parent(book.get('e')), book.get('d'));
  assert.equal(book.get('e').links[0], book.get('a'));
  assert.equal(mnemonica.utils.parent(book.get('f')), book.get('b'));
  assert.equal(mnemonica.utils.parent(book.get('c')), book.get('b'));
  assert.deepEqual(book.snapshot().slice(0, old.length), old);
});

test('a participant can supply a name absent from both fixtures', () => {
  const book = journal();
  start.forEach(book.append);
  const type = 'A' + Date.now();
  const first = book.append({ id: 'x', type, parent: 'b', text: 'One reading.' });
  const second = book.append({ id: 'y', type, parent: 'b', text: 'Another reading.' });
  const definition = mnemonica.getProps(first).__type__;
  assert.ok(definition);
  assert.equal(definition, mnemonica.getProps(second).__type__);
  assert.equal(book.vocabulary().length, 4);
  assert.equal(first.text, 'One reading.');
  assert.throws(() => { first.text = 'Revision'; }, TypeError);
});

test('replay recovers public records with distinct live identities', () => {
  const one = journal(), two = journal();
  for (const event of [...start, ...later]) {
    one.append(event);
    two.append(event);
  }
  assert.deepEqual(one.snapshot(), two.snapshot());
  assert.notEqual(one.get('a'), two.get('a'));
  assert.equal(two.get('e').links[0], two.get('a'));
});

test('reject duplicate IDs and invented ancestors before defining a type', () => {
  const book = journal();
  book.append(start[0]);
  for (const props of [{id:'a'}, {parent:'future'}, {links:['future']}, {type:'__proto__'}])
    assert.throws(() => book.append({id:'z', type:'New', text:'Test', ...props}));
  assert.deepEqual(book.vocabulary(), ['Encounter']);
});
