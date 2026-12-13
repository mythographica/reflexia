import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import mnemonica from 'mnemonica';

const { createTypesCollection, utils } = mnemonica;

// Only names and data cross the boundary. A journal never supplies executable code.
function Entry(id, text, links) {
  Object.defineProperties(this, {
    id: { value: id, enumerable: true },
    text: { value: text, enumerable: true },
    links: { value: Object.freeze(links), enumerable: true }
  });
}

export function journal() {
  const types = createTypesCollection();
  const definitions = new Map();
  const entries = new Map();
  function prior(id) {
    if (!entries.has(id)) throw Error('Unknown earlier entry: ' + id);
    return entries.get(id);
  }

  function append(event) {
    const { id, type, text, parent = null, links = [] } = event;
    if (typeof id !== 'string' || !id.trim() || entries.has(id)) throw Error('Invalid or duplicate ID');
    if (typeof type !== 'string' || !/^[A-Z][A-Za-z0-9]*$/.test(type)) throw Error('Invalid type name');
    if (typeof text !== 'string' || !text.trim()) throw Error('Missing text');
    if (!Array.isArray(links)) throw Error('Expected links array');
    const related = links.map(key => prior(key).instance);
    const base = parent === null ? null : prior(parent);
    const path = base ? base.path + '.' + type : type;

    // First use defines a type at this path, even if the parent already exists.
    if (!definitions.has(path)) {
      const owner = base ? definitions.get(base.path) : types;
      definitions.set(path, owner.define(type, Entry));
    }
    const Type = definitions.get(path);
    const instance = base ? new base.instance[type](id, text, related) : new Type(id, text, related);
    if (!(instance instanceof Type) || (base && utils.parent(instance) !== base.instance))
      throw Error('Unexpected lineage for ' + id);
    entries.set(id, { instance, path, parent });
    return instance;
  }

  function snapshot() {
    return Array.from(entries.values(), ({ instance, path, parent }) => ({
      id: instance.id, path, parent, links: instance.links.map(item => item.id), text: instance.text
    }));
  }
  return { append, snapshot, get: id => prior(id).instance, vocabulary: () => [...definitions.keys()] };
}

if (import.meta.main) {
  try {
    const { values, positionals } = parseArgs({
      options: { through: { type: 'string' }, json: { type: 'boolean' } }, allowPositionals: true
    });
    const files = positionals.length ? positionals : ['room.jsonl', 'later.jsonl'];
    const book = journal();
    load: for (const file of files) {
      const lines = readFileSync(file === '-' ? 0 : file, 'utf8').split(/\r?\n/);
      for (const [i, line] of lines.entries()) {
        if (!line.trim()) continue;
        try {
          const item = book.append(JSON.parse(line));
          if (item.id === values.through) break load;
        } catch (error) {
          throw Error(file + ':' + (i + 1) + ' ' + error.message);
        }
      }
    }
    if (values.through !== undefined) book.get(values.through);
    const rows = book.snapshot();
    if (values.json) console.log(JSON.stringify(rows, null, 2));
    else for (const row of rows) {
      const parent = row.parent === null ? '' : ' from ' + row.parent;
      const links = row.links.length ? ' referring to ' + row.links.join(', ') : '';
      console.log('[' + row.id + '] ' + row.path + parent + links + '\n  ' + row.text);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
