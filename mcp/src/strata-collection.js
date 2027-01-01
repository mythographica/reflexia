'use strict';
// Strata's Mnemonica type-collection engine ported from chat_s/runtime.js into the shared Reflexia mcp runtime
// so Strata and node-kimi run from ONE codebase while Strata keeps reading/writing her exact state.json format.
// Design comments from upstream preserved. `mnemonica` resolved portably via deps.js (never hardcoded absolute paths).

const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const { loadMnemonica } = require('./deps');

const TYPE_NM = /^[A-Z][A-Za-z0-9]{0,31}$/;
const ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
const METHOD_RE = /^[a-z][A-Za-z0-9]{0,31}$/;

function createStrataCollection(opts = {}) {
  const mnem = loadMnemonica(opts.mnemonica);
  const { createTypesCollection, utils } = mnem;
  const stateFile = opts.stateFile || process.env.STRATA_STATE_FILE || path.resolve(__dirname, '..', 'state', 'strata-collection.json');
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });

  const directCol = createTypesCollection({ blockErrors: false });
  const DirectRoot = directCol.define('Root', function () {});
  const dTypes = new Map([['Root', { Type: DirectRoot, parent: null }]]);
  const dInstances = new Map([['root', { inst: new DirectRoot(), typePath: 'Root' }]]);
  const typeSpecs = [];
  const instanceSpecs = [];

  function safeOwnFields(inst) {
    const out = {};
    for (const k of Object.keys(inst)) {
      try { out[k] = JSON.parse(JSON.stringify(inst[k])); } catch { out[k] = String(inst[k]); }
    }
    return out;
  }

  // JSON-only vm sandbox for spec-based define/create (250ms, strings/wasm disabled — upstream trap guard preserved):
  function compileVariadicFn(source) {
    if (typeof source !== 'string' || source.length > 16000) throw Error('Function source must be <= 16000 chars');
    const ctx = vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } });
    vm.runInContext('globalThis.__userFn = (' + source + ');', ctx, { timeout: 250 });
    if (vm.runInContext('typeof __userFn', ctx, { timeout: 250 }) !== 'function') throw Error('Source must evaluate to a function');
    return (...argsList) => {
      const inJson = JSON.stringify(argsList);
      if (inJson.length > 262144) throw Error('Handler input too large');
      ctx.__inArgs = inJson;
      const outStr = vm.runInContext('JSON.stringify(__userFn(...JSON.parse(__inArgs)))', ctx, { timeout: 250 });
      if (typeof outStr !== 'string') return null;
      return JSON.parse(outStr);
    };
  }

  function saveState() {
    const tmp = stateFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ types: typeSpecs, instances: instanceSpecs }, null, 2), 'utf8');
    fs.renameSync(tmp, stateFile);
  }

  function mDefine(spec) {
    const { name, parent = 'Root', handler, methods = {} } = spec || {};
    if (typeof name !== 'string' || !TYPE_NM.test(name) || name === 'Root') throw Error('Invalid type name "' + String(name) + '" — name must be a bare identifier (no dots); parent carries full parent path');
    if (!dTypes.has(parent)) throw Error('Unknown parent type path: ' + parent);
    if (parent.split('.').includes(name)) throw Error('Repeated ancestor name');
    const pathName = parent + '.' + name;
    if (dTypes.has(pathName)) throw Error('Already defined: ' + pathName);
    const methodNames = Object.keys(methods || {});
    if (methodNames.length > 12) throw Error('Too many methods');
    const handlerCaller = compileVariadicFn(handler);
    const methodCallers = {};
    for (const m of methodNames) {
      if (!METHOD_RE.test(m) || m === 'then') throw Error('Invalid method name: ' + m);
      methodCallers[m] = compileVariadicFn(methods[m]);
    }
    const Type = dTypes.get(parent).Type.define(name, function (...args) {
      const produced = handlerCaller(...args);
      if (!produced || typeof produced !== 'object' || Array.isArray(produced)) throw Error('Handler must return plain object of fields');
      for (const [k, v] of Object.entries(produced)) {
        if (!METHOD_RE.test(k) || k === 'then') throw Error('Invalid field name: ' + k);
        Object.defineProperty(this, k, { value: v, enumerable: true });
      }
      for (const [m, caller] of Object.entries(methodCallers)) {
        Object.defineProperty(this, m, { value: (...mArgs) => caller(safeOwnFields(this), ...mArgs), enumerable: false });
      }
    });
    dTypes.set(pathName, { Type, parent });
    typeSpecs.push({ name, parent, handler, methods });
    saveState();
    return { ok: true, defined: pathName };
  }

  function mNew(spec) {
    const { type, id, parentId = 'root', args = [] } = spec || {};
    if (typeof type !== 'string' || type === 'Root' || !dTypes.has(type)) throw Error('Unknown subtype path: ' + type);
    if (typeof id !== 'string' || !ID_RE.test(id)) throw Error('Invalid instance id');
    if (dInstances.has(id)) throw Error('Instance id exists: ' + id);
    const meta = dTypes.get(type);
    if (typeof parentId !== 'string' || !dInstances.has(parentId)) throw Error('Unknown parentId: ' + parentId);
    const pEntry = dInstances.get(parentId);
    if (pEntry.typePath !== meta.parent) throw Error('parentId has type ' + pEntry.typePath + ', expected ' + meta.parent);
    if (!Array.isArray(args) || args.length > 16) throw Error('args must be array <= 16 items');
    const shortName = type.split('.').at(-1);
    const inst = new pEntry.inst[shortName](...args);
    dInstances.set(id, { inst, typePath: type });
    instanceSpecs.push({ type, id, parentId, args });
    saveState();
    return { ok: true, id, type, fields: safeOwnFields(inst) };
  }

  function mInspect(id) {
    if (typeof id !== 'string' || !dInstances.has(id)) throw Error('Unknown instance id: ' + id);
    const chain = [];
    let p = dInstances.get(id).inst, g = 0;
    while (p && g++ < 20) {
      chain.push({ constructor: p.constructor && p.constructor.name, own: safeOwnFields(p) });
      const next = utils.parent(p);
      if (!next || next === p) break;
      p = next;
    }
    return { ok: true, id, chain };
  }

  function mCall(id, method, args = []) {
    if (typeof id !== 'string' || !dInstances.has(id)) throw Error('Unknown instance id: ' + id);
    const inst = dInstances.get(id).inst;
    if (typeof inst[method] !== 'function') throw Error('No method ' + method + ' on ' + id);
    const r = inst[method](...args.slice(0, 16));
    return { ok: true, id, method, result: JSON.parse(JSON.stringify(r === undefined ? null : r)) };
  }

  function listAll() {
    return {
      ok: true,
      types: [...dTypes.keys()],
      instances: [...dInstances.entries()].map(([id, e]) => ({ id, type: e.typePath, own: safeOwnFields(e.inst) })),
    };
  }

  function loadState() {
    if (!fs.existsSync(stateFile)) return { types: 0, instances: 0 };
    let data;
    try { data = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { return { types: 0, instances: 0 }; }
    for (const s of data.types || []) { try { if (!dTypes.has((s.parent || 'Root') + '.' + s.name)) mDefine(s); } catch {} }
    for (const s of data.instances || []) { try { if (!dInstances.has(s.id)) mNew(s); } catch {} }
    return { types: typeSpecs.length, instances: instanceSpecs.length };
  }
  const restored = loadState();

  const brainObj = {
    dTypes, dInstances, listAll, inspect: mInspect, define: mDefine, create: mNew, callMethod: mCall,
    status() { return { brain: 'strata', types: typeSpecs.length, instances: instanceSpecs.length, restored }; },
  };

  return { Root: DirectRoot, brain: brainObj, dTypes, dInstances, restored, mDefine, mNew, saveState };
}

module.exports = { createStrataCollection };
