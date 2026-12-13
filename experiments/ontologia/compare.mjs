import { ontology, replay } from './ontology.mjs';

const book = ontology();
// Fictional observations. Only record false where absence was established.
book.observe('dinner', { hostExpectsAttendance: true, promisedToAttend: false });
book.observe('shift', { hostExpectsAttendance: true, promisedToAttend: true });
book.observe('invitation', { hostExpectsAttendance: true });
book.observe('surprise', { hostExpectsAttendance: false, promisedToAttend: true });

book.proposeType({
  name: 'Expectation', origin: 'dinner', meaning: 'The host expects attendance.',
  requires: { hostExpectsAttendance: true }
}).define('Record what the host expects independently of any promise.');

const idea = book.proposeType({
  name: 'Obligation', origin: 'shift', meaning: 'I have a duty to attend.',
  requires: { promisedToAttend: true }
});
console.log(JSON.stringify(idea.compare(), null, 2));
const path = idea.define('Keep this provisional reading of a promise distinct from an expectation.');
const restored = replay(JSON.parse(JSON.stringify(book.history())));
console.log('After replay:');
for (const id of ['dinner', 'shift', 'invitation', 'surprise']) {
  console.log(id, path, restored.interpret(id, path).result ?? 'unknown');
}

// A promise and an assessment of what is still owed are different fields.
// The participant supplies the assessment. Attendance alone does not set it.
const promise = restored.observe('promise', { promisedToAttend: true, owed: true });
const outstanding = restored.proposeType({
  name: 'Outstanding', parent: path, origin: 'promise',
  meaning: 'The promised attendance is still owed.', requires: { owed: true }
}).define('Keep the original promise visible after discharge.');
restored.observe('attended', { attended: true }, 'promise');
restored.observe('fulfilled', { owed: false }, 'attended');
restored.observe('disputed', { owed: undefined }, 'attended');
console.log('After revisions (each row is a separate recorded perspective):');
for (const id of [promise.id, 'attended', 'fulfilled', 'disputed']) {
  const view = restored.interpret(id, 'Experience').instance;
  console.log(id, { promised: view.promisedToAttend, ownsOwed: Object.hasOwn(view, 'owed'),
    outstanding: restored.interpret(id, outstanding).result ?? 'unknown' });
}
