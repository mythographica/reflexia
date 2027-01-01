'use strict';
// Native async Bootstrap constructor with locally approved JS factory modules.
// Factories come ONLY from a local directory on disk (allowlisted file names).
// No source code is accepted from HTTP or room messages.
const fs = require('node:fs');
const path = require('node:path');
const {createTypesCollection, getProps, utils} = require('mnemonica');

const ID_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
const TYPE_NAME = /^[A-Z][A-Za-z0-9]{0,31}$/;
const FACTORY_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,40}$/;

function bad(msg) { throw Error(msg); }
function plainObject(v) { return !!v && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype; }

function jsonValue(v, depth = 0) {
  if (depth > 6) bad('Argument nested too deeply');
  if (v === null || typeof v === 'boolean') return v;
  if (typeof v === 'string') { if (v.length > 400) bad('Argument string too long'); return v; }
  if (typeof v === 'number') { if (!Number.isFinite(v) || Math.abs(v) > 1e12) bad('Bad number'); return v; }
  if (Array.isArray(v)) {
    if (v.length > 32) bad('Argument array too long');
    return v.map(x => jsonValue(x, depth + 1));
  }
  if (plainObject(v)) {
    const out = {};
    for (const [k, val] of Object.entries(v)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,40}$/.test(k) || k === '__proto__' || k === 'constructor' || k === 'prototype') bad('Invalid key ' + k);
      out[k] = jsonValue(val, depth + 1);
    }
    return out;
  }
  bad('Arguments must be JSON data');
}

// Bounded cycle-safe serializer: plain JSON for data, markers for live instances/refs.
function safeValue(v, seen = new WeakSet(), depth = 0) {
  if (v === null || typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : String(v);
  if (typeof v === 'string') return v.slice(0, 200);
  if (typeof v === 'function') return '[Function]';
  if (typeof v !== 'object') return String(v);
  if (seen.has(v) || depth >= 4) return '[Ref]';
  seen.add(v);
  try {
    if (Array.isArray(v)) return v.slice(0, 16).map(x => safeValue(x, seen, depth + 1));
    const proto = Object.getPrototypeOf(v);
    if (proto === Object.prototype || proto === null) {
      const out = {};
      for (const k of Object.keys(v).slice(0, 16)) {
        if (k === 'then') continue;
        try { out[k] = safeValue(v[k], seen, depth + 1); } catch { out[k] = '[Unreadable]'; }
      }
      return out;
    }
    const cname = v.constructor && typeof v.constructor.name === 'string' ? v.constructor.name : 'Object';
    return {instanceOf: cname};
  } finally {
    seen.delete(v);
  }
}

function ownSummary(inst) {
  const out = {};
  for (const k of Object.keys(inst)) {
    if (k === 'then' || k === 'child' || k === 'next') continue;
    try { out[k] = safeValue(inst[k]); } catch { out[k] = '[Unreadable]'; }
  }
  return out;
}

function createBootstrap(options = {}) {
  const factoryDir = path.resolve(options.factoryDir || path.join(__dirname, 'factories'));
  const types = createTypesCollection(); // strictChain ON
  const instances = new Map();
  const childTypes = new Map();
  const MAX_INSTANCES = 500;

  function loadFactory(name) {
    if (typeof name !== 'string' || !FACTORY_NAME.test(name)) bad('Invalid factory name');
    const resolved = path.resolve(factoryDir, name + '.js');
    if (path.dirname(resolved) !== factoryDir || !fs.existsSync(resolved)) bad('Unknown local factory: ' + name);
    // Fresh require of a local approved module file only.
    delete require.cache[resolved];
    const mod = require(resolved);
    const handler = typeof mod === 'function' ? mod : (mod && typeof mod.handler === 'function' ? mod.handler : null);
    if (!handler) bad('Factory module must export a construct handler function: ' + name);
    return handler;
  }

  function listFactories() {
    if (!fs.existsSync(factoryDir)) return [];
    return fs.readdirSync(factoryDir)
      .filter(f => f.endsWith('.js'))
      .map(f => f.slice(0, -3))
      .filter(n => FACTORY_NAME.test(n));
  }

  const Bootstrap = types.define('Bootstrap', async function (spec) {
    const {name, args, factory, handler} = spec;
    if (!childTypes.has(name)) {
      const Type = Bootstrap.define(name, handler);
      childTypes.set(name, {Type, factory});
    } else if (childTypes.get(name).factory !== factory) {
      bad('Child type name already bound to another factory: ' + name);
    }
    // Required native pattern: define child, then immediately await new this[name](...args).
    const child = await new this[name](...args);
    this.child = child;
    return this;
  });

  function chainOf(inst) {
    const chain = [];
    let p = inst, guard = 0;
    while (p && guard++ < 12) {
      chain.push({constructor: p.constructor && p.constructor.name, own: ownSummary(p)});
      const next = utils.parent(p);
      if (!next || next === p || next === Object.prototype) break;
      p = next;
    }
    return chain;
  }

  function registerInstance(id, inst, typeLabel, parentId) {
    if (instances.has(id)) bad('Instance id already exists: ' + id);
    if (instances.size >= MAX_INSTANCES) bad('Bootstrap instance budget reached');
    instances.set(id, {inst, typePath: typeLabel, parentId: parentId || null});
  }

  async function handle(req) {
    try {
      if (!plainObject(req) || typeof req.op !== 'string') bad('Expected an op object');
      if (req.op === 'bootstrapList') {
        return {ok: true, factories: listFactories(),
          types: [...childTypes.keys()],
          instances: [...instances.entries()].map(([id, x]) => ({id, type: x.typePath, constructor: x.inst.constructor && x.inst.constructor.name}))};
      }
      if (req.op === 'bootstrapInspect') {
        if (typeof req.id !== 'string' || !instances.has(req.id)) bad('Unknown bootstrap instance id');
        return {ok: true, id: req.id, type: instances.get(req.id).typePath, chain: chainOf(instances.get(req.id).inst)};
      }
      if (req.op === 'bootstrap') {
        if (typeof req.id !== 'string' || !ID_NAME.test(req.id)) bad('Invalid instance id');
        if (instances.has(req.id)) bad('Instance id already exists: ' + req.id);
        if (typeof req.name !== 'string' || !TYPE_NAME.test(req.name) || ['Bootstrap', 'Object', 'Constructor'].includes(req.name))
          bad('Invalid child type name');
        if (!Array.isArray(req.args || []) || (req.args || []).length > 32) bad('Bad args');
        const args = (req.args || []).map(x => jsonValue(x));
        const handler = loadFactory(req.factory);
        const nextId = req.nextId === undefined ? req.id + 'Next' : req.nextId;
        if (typeof nextId !== 'string' || !ID_NAME.test(nextId)) bad('Invalid nextId');
        let child, baseReceiver;
        if (req.parentId === undefined || req.parentId === null) {
          baseReceiver = await new Bootstrap({factory: req.factory, name: req.name, args, handler});
          child = baseReceiver.child;
        } else {
          if (typeof req.parentId !== 'string' || !instances.has(req.parentId)) bad('Unknown parentId: ' + req.parentId);
          baseReceiver = instances.get(req.parentId).inst;
          const ParentType = getProps(baseReceiver).__type__;
          if (!childTypes.has(req.name)) {
            const Type = ParentType.define(req.name, handler);
            childTypes.set(req.name, {Type, factory: req.factory});
          } else if (childTypes.get(req.name).factory !== req.factory) {
            bad('Child type name already bound to another factory: ' + req.name);
          }
          child = await new baseReceiver[req.name](...args);
        }
        registerInstance(req.id, child, childTypes.get(req.name) ? req.name : (child.constructor && child.constructor.name), req.parentId || null);
        let nextSummary = null, registeredNextId = null;
        if (child.next && typeof child.next === 'object' && utils.parent(child.next) !== undefined) {
          if (instances.has(nextId)) bad('nextId already exists: ' + nextId);
          registerInstance(nextId, child.next, child.next.constructor && child.next.constructor.name, req.id);
          registeredNextId = nextId;
          nextSummary = ownSummary(child.next);
        }
        return {ok: true, id: req.id, type: instances.get(req.id).typePath, fields: ownSummary(child),
          nextId: registeredNextId, nextFields: nextSummary, chain: chainOf(child)};
      }
      bad('Unknown bootstrap op');
    } catch (e) {
      return {ok: false, error: String(e && e.message || e).slice(0, 200)};
    }
  }

  return {handle, listFactories, _size: () => instances.size};
}
module.exports = {createBootstrap};
