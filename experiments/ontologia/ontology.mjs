import mnemonica from 'mnemonica';

const { createTypesCollection, utils } = mnemonica;
const ROOT = 'Experience';

function text(value, field) {
  if (typeof value !== 'string' || !value.trim()) throw Error('Missing ' + field);
  return value;
}

// Rules require scalar values. Only observations can explicitly mask a value.
// Omission is different from false. No evaluation of participant-supplied code.
function fields(value, observation = false) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype)
    throw Error('Expected a plain object of facts');
  for (const [key, field] of Object.entries(value)) {
    if (!/^[a-z][A-Za-z0-9]*$/.test(key) || key in Object.prototype || key === 'id'
        || key === 'facts' || key === 'then')
      throw Error('Invalid field name: ' + key);
    if (typeof field === 'boolean' || typeof field === 'string' || Number.isFinite(field)) continue;
    if (observation && field === undefined) continue;
    throw Error('Invalid value for ' + key);
  }
  return Object.freeze({ ...value });
}

function matches(rule, facts) {
  let result = true;
  for (const [key, value] of Object.entries(rule)) {
    if (facts[key] === undefined) result = null;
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
  for (const [key, value] of Object.entries(facts)) {
    Object.defineProperty(this, key, { value, enumerable: true });
  }
}
function Interpretation() {}

export function ontology() {
  const types = createTypesCollection({ strictChain: false });
  const root = types.define(ROOT, Sample);
  const Revision = root.define('Revision', Sample);
  const definitions = new Map([[ROOT, { Type: root, rule: fields({}) }]]);
  const experiences = new Map();
  const events = [];

  function observe(id, input, parent = null) {
    text(id, 'experience ID');
    if (experiences.has(id)) throw Error('Duplicate experience: ' + id);
    if (parent !== null && !experiences.has(parent)) throw Error('Unknown parent: ' + parent);
    const facts = fields(input, true);
    const base = experiences.get(parent);
    const instance = base ? new base.Revision(id, facts) : new root(id, facts);
    if (base && (!(instance instanceof Revision) || utils.parent(instance) !== base))
      throw Error('Unexpected revision ancestry');
    experiences.set(id, Object.preventExtensions(instance));

    // JSON omits undefined object properties. Keep their names on this event.
    const masked = Object.keys(facts).filter(key => facts[key] === undefined);
    const values = Object.fromEntries(Object.entries(facts).filter(([, v]) => v !== undefined));
    const event = { kind: 'observe', id, facts: values };
    if (base) event.parent = parent;
    if (masked.length) event.masked = masked;
    events.push(event);
    return instance;
  }

  function lookup(path) {
    if (!definitions.has(path)) throw Error('Unknown type: ' + path);
    return definitions.get(path);
  }

  function proposeType({ name, parent = ROOT, origin, meaning, requires }) {
    if (typeof name !== 'string' || !/^[A-Z][A-Za-z0-9]*$/.test(name))
      throw Error('Invalid type name');
    if (name === 'Revision') throw Error('Reserved observation type: Revision');
    if (parent.split('.').includes(name)) throw Error('Repeated ancestor name: ' + name);
    const base = lookup(parent);
    const path = parent + '.' + name;
    if (definitions.has(path)) throw Error('Already defined: ' + path);
    if (!experiences.has(origin)) throw Error('Unknown origin: ' + origin);
    text(meaning, 'meaning');
    const own = fields(requires);
    for (const key of Object.keys(own)) {
      if (Object.hasOwn(base.rule, key) && base.rule[key] !== own[key])
        throw Error('Contradicts inherited requirement: ' + key);
    }
    const rule = fields({ ...base.rule, ...own });
    const spec = Object.freeze({ name, parent, origin, meaning, requires: own });
    const revision = events.length;

    function compare() {
      const comparisons = [];
      for (const [other, previous] of definitions) {
        const counterexamples = [], shared = [], unknown = [];
        for (const [id, sample] of experiences) {
          const proposed = matches(rule, sample);
          const existing = matches(previous.rule, sample);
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
    const result = matches(rule, instance);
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
    if (event.kind === 'observe') {
      const masked = event.masked ?? [];
      if (!Array.isArray(masked) || new Set(masked).size !== masked.length ||
          masked.some(key => typeof key !== 'string' || Object.hasOwn(event.facts, key)))
        throw Error('Invalid masked fields');
      const values = fields(event.facts);
      const masks = Object.fromEntries(masked.map(key => [key, undefined]));
      book.observe(event.id, { ...values, ...masks }, event.parent);
    } else if (event.kind === 'define') book.proposeType(event.spec).define(event.reason);
    else throw Error('Unknown event kind');
  }
  return book;
}
