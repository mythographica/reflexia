import mnemonica from 'mnemonica';

const { createTypesCollection, utils } = mnemonica;
const ROOT = 'Experience';

function text(value, field) {
  if (typeof value !== 'string' || !value.trim()) throw Error('Missing ' + field);
  return value;
}

// A rule is a conjunction of explicitly recorded boolean observations.
// Omission is different from false. No evaluation of participant-supplied code.
function flags(value) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype)
    throw Error('Expected a plain object of boolean facts');
  for (const [key, flag] of Object.entries(value)) {
    if (!/^[a-z][A-Za-z0-9]*$/.test(key) || typeof flag !== 'boolean')
      throw Error('Invalid boolean fact: ' + key);
  }
  return Object.freeze({ ...value });
}

function matches(rule, facts) {
  let result = true;
  for (const [key, value] of Object.entries(rule)) {
    if (!Object.hasOwn(facts, key)) result = null;
    else if (facts[key] !== value) return false;
  }
  return result;
}

function relation(candidate, existing) {
  const subset = matches(existing, candidate);
  const superset = matches(candidate, existing);
  if (subset === false) return 'incompatible';
  if (subset && superset) return 'same-rule';
  if (subset) return 'narrower';
  if (superset) return 'broader';
  return 'overlap';
}

function Sample(id, facts) {
  Object.defineProperties(this, { id: { value: id }, facts: { value: facts } });
}
function Interpretation() {}

export function ontology() {
  const types = createTypesCollection();
  const root = types.define(ROOT, Sample);
  const definitions = new Map([[ROOT, { Type: root, rule: flags({}) }]]);
  const experiences = new Map();
  const events = [];

  function observe(id, input) {
    text(id, 'experience ID');
    if (experiences.has(id)) throw Error('Duplicate experience: ' + id);
    const facts = flags(input);
    experiences.set(id, new root(id, facts));
    events.push({ kind: 'observe', id, facts });
  }

  function lookup(path) {
    if (!definitions.has(path)) throw Error('Unknown type: ' + path);
    return definitions.get(path);
  }

  function proposeType({ name, parent = ROOT, origin, meaning, requires }) {
    if (typeof name !== 'string' || !/^[A-Z][A-Za-z0-9]*$/.test(name))
      throw Error('Invalid type name');
    if (parent.split('.').includes(name)) throw Error('Repeated ancestor name: ' + name);
    const base = lookup(parent);
    const path = parent + '.' + name;
    if (definitions.has(path)) throw Error('Already defined: ' + path);
    if (!experiences.has(origin)) throw Error('Unknown origin: ' + origin);
    text(meaning, 'meaning');
    const own = flags(requires);
    for (const key of Object.keys(own)) {
      if (Object.hasOwn(base.rule, key) && base.rule[key] !== own[key])
        throw Error('Contradicts inherited requirement: ' + key);
    }
    const rule = flags({ ...base.rule, ...own });
    const spec = Object.freeze({ name, parent, origin, meaning, requires: own });
    const revision = events.length;

    function compare() {
      const comparisons = [];
      for (const [other, previous] of definitions) {
        const counterexamples = [], shared = [], unknown = [];
        for (const [id, sample] of experiences) {
          const proposed = matches(rule, sample.facts);
          const existing = matches(previous.rule, sample.facts);
          if (proposed === null || existing === null) unknown.push(id);
          else if (proposed !== existing) counterexamples.push({ id, proposed, existing });
          else if (proposed) shared.push(id);
        }
        comparisons.push({ path: other, definition: previous.spec, rule: previous.rule,
          relation: relation(rule, previous.rule), counterexamples, shared, unknown });
      }
      return { path, spec, rule, comparisons };
    }

    function define(reason) {
      text(reason, 'decision reason');
      if (revision !== events.length) throw Error('History changed. Propose again before defining.');
      const Type = base.Type.define(name, Interpretation);
      definitions.set(path, { Type, rule, spec });
      events.push({ kind: 'define', spec, reason });
      return path;
    }
    return Object.freeze({ compare, define });
  }

  function interpret(id, path) {
    const { rule } = lookup(path);
    let instance = experiences.get(id);
    if (!instance) throw Error('Unknown experience: ' + id);
    const result = matches(rule, instance.facts);
    if (result !== true) return { result };
    let prefix = ROOT;
    for (const name of path.split('.').slice(1)) {
      prefix += '.' + name;
      const child = new instance[name]();
      if (!(child instanceof lookup(prefix).Type) || utils.parent(child) !== instance)
        throw Error('Unexpected ancestry: ' + prefix);
      instance = child;
    }
    return { result, instance };
  }

  return { observe, proposeType, interpret, history: () => structuredClone(events) };
}

export function replay(events) {
  const book = ontology();
  for (const event of events) {
    if (event.kind === 'observe') book.observe(event.id, event.facts);
    else if (event.kind === 'define') book.proposeType(event.spec).define(event.reason);
    else throw Error('Unknown event kind');
  }
  return book;
}
