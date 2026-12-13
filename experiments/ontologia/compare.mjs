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
