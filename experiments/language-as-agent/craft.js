'use strict';
// Bounded constructor crafting. No eval or Function: field values come from a
// small pure expression tree. Each crafted type is a real Mnemonica descendant
// and each non-root instance is built from a named parent INSTANCE.
const {createTypesCollection, utils} = require('mnemonica');

const MAX_TYPES = 200, MAX_INSTANCES = 500;
const TYPE_NAME = /^[A-Z][A-Za-z0-9]{0,31}$/;
const FIELD_NAME = /^[a-z][A-Za-z0-9]{0,31}$/;
const ID_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
const RESERVED_FIELDS = new Set(['then', 'catch', 'finally', 'inspect', 'toJSON']);

function bad(msg) { throw Error(msg); }
function plainObject(v) { return !!v && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype; }
function fieldKey(k) {
  if (typeof k !== 'string' || !FIELD_NAME.test(k) || k in Object.prototype || RESERVED_FIELDS.has(k))
    bad('Invalid field name: ' + k);
  return k;
}
function scalar(v) {
  if (v === null || typeof v === 'boolean') return v;
  if (typeof v === 'string' && v.length <= 200) return v;
  if (typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 1e12) return v;
  bad('Invalid scalar value');
}
function jsonValue(v, depth = 0) {
  if (depth > 6) bad('Value nested too deeply');
  if (v === null || typeof v === 'boolean') return v;
  if (typeof v === 'string') { if (v.length > 200) bad('String too long'); return v; }
  if (typeof v === 'number') { if (!Number.isFinite(v) || Math.abs(v) > 1e12) bad('Bad number'); return v; }
  if (Array.isArray(v)) {
    if (v.length > 32) bad('Array too long');
    return v.map(x => jsonValue(x, depth + 1));
  }
  if (plainObject(v)) {
    const out = {};
    for (const [k, val] of Object.entries(v)) { fieldKey(k); out[k] = jsonValue(val, depth + 1); }
    return out;
  }
  bad('Only JSON scalars, arrays and objects are allowed');
}

function isScalar(v) { return v === null || typeof v === 'boolean' || (typeof v === 'string' && v.length <= 200) || (typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 1e12); }

function validateExpr(node, depth = 0) {
  if (isScalar(node)) return;
  if (depth > 12) bad('Expression too deep');
  if (!plainObject(node) || Object.keys(node).length !== 1) bad('Each expression node must be a one-key object');
  const [op, val] = Object.entries(node)[0];
  if (op === '$lit') { scalar(val); return; }
  if (op === '$arg') { if (!Number.isInteger(val) || val < 0 || val > 31) bad('Bad $arg index'); return; }
  if (op === '$self') { fieldKey(val); return; }
  if (op === '$arr') { if (!Array.isArray(val) || val.length > 32) bad('Bad $arr'); val.forEach(x => validateExpr(x, depth + 1)); return; }
  if (op === '$slice') {
    if (!Array.isArray(val) || val.length !== 3) bad('Bad $slice');
    validateExpr(val[0], depth + 1);
    if (!Number.isInteger(val[1]) || Math.abs(val[1]) > 10000 || !Number.isInteger(val[2]) || val[2] < 0 || val[2] > 64) bad('Bad $slice bounds');
    return;
  }
  if (op === '$get') {
    if (!Array.isArray(val) || val.length !== 2) bad('Bad $get');
    validateExpr(val[0], depth + 1); fieldKey(val[1]); return;
  }
  if (op === '$if') {
    if (!Array.isArray(val) || val.length !== 3) bad('$if expects [cond, then, else]');
    val.forEach(x => validateExpr(x, depth + 1)); return;
  }
  if (op === '$concat') {
    if (!Array.isArray(val) || val.length < 2 || val.length > 16) bad('$concat expects 2..16 operands');
    val.forEach(x => validateExpr(x, depth + 1)); return;
  }
  if (['$add', '$sub', '$mul', '$div', '$min', '$max'].includes(op)) {
    if (!Array.isArray(val) || val.length !== 2) bad('Bad ' + op);
    val.forEach(x => validateExpr(x, depth + 1)); return;
  }
  bad('Unknown expression operator: ' + op);
}

function evalExpr(node, ctx) {
  if (node === null || typeof node !== 'object') return node;
  if ('$lit' in node) return node.$lit;
  if ('$arg' in node) return ctx.args[node.$arg] === undefined ? null : ctx.args[node.$arg];
  if ('$self' in node) return ctx.self[node.$self] === undefined ? null : ctx.self[node.$self];
  if ('$arr' in node) return node.$arr.map(x => evalExpr(x, ctx));
  if ('$slice' in node) {
    const v = evalExpr(node.$slice[0], ctx);
    if (!Array.isArray(v)) bad('$slice expects an array');
    return v.slice(node.$slice[1], node.$slice[1] + node.$slice[2]);
  }
  if ('$get' in node) {
    const v = evalExpr(node.$get[0], ctx);
    if (v === null || typeof v !== 'object') return null;
    const val = v[node.$get[1]];
    return val === undefined ? null : val;
  }
  const op = Object.keys(node)[0];
  if (op === '$if') {
    const cond = evalExpr(node.$if[0], ctx);
    return evalExpr(cond ? node.$if[1] : node.$if[2], ctx);
  }
  if (op === '$concat') {
    const parts = node.$concat.map(x => evalExpr(x, ctx));
    if (parts.every(x => typeof x === 'string' || typeof x === 'number' || typeof x === 'boolean'))
      return scalar(parts.map(x => String(x)).join(''));
    if (parts.every(x => Array.isArray(x))) {
      const joined = [].concat(...parts);
      if (joined.length > 32) bad('$concat array too long');
      return jsonValue(joined);
    }
    bad('$concat operands must be scalars or all be arrays');
  }
  const a = evalExpr(node[op][0], ctx), b = evalExpr(node[op][1], ctx);
  if (typeof a !== 'number' || typeof b !== 'number') bad(op + ' expects numbers');
  let r;
  if (op === '$add') r = a + b; else if (op === '$sub') r = a - b;
  else if (op === '$mul') r = a * b; else if (op === '$div') r = a / b;
  else if (op === '$min') r = Math.min(a, b); else if (op === '$max') r = Math.max(a, b);
  return scalar(r);
}

function brief(v, depth = 0) {
  if (Array.isArray(v)) return depth > 2 ? '[…]' : v.slice(0, 10).map(x => brief(x, depth + 1));
  if (plainObject(v)) {
    if (depth > 2) return '{…}';
    const out = {};
    for (const [k, x] of Object.entries(v).slice(0, 10)) out[k] = brief(x, depth + 1);
    return out;
  }
  return v;
}

function ownFields(inst) {
  const out = {};
  for (const k of Object.keys(inst)) {
    try { if (k !== 'then') out[k] = brief(inst[k]); } catch {}
  }
  return out;
}

function createCraftSpace(options = {}) {
  const enqueue = typeof options.enqueue === 'function' ? options.enqueue : (fn => fn());
  const collection = createTypesCollection(); // strictChain stays ON
  const Root = collection.define('Root', function () {});
  const types = new Map([['Root', {Type: Root, parent: null, fields: [], meaning: 'craft root'}]]);
  const instances = new Map();
  const routes = new Map();
  const timers = new Map();
  const MAX_ACTIVE_TIMERS = 16, MAX_TIMER_RECORDS = 200;
  const TYPE_PATH = /^Root(\.[A-Z][A-Za-z0-9]{0,31})*$/;
  const ROUTE_PATH = /^\/[A-Za-z0-9][A-Za-z0-9._\/-]{0,79}$/;
  instances.set('root', {inst: new Root(), typePath: 'Root', parentId: null});

  function constructOne(typePath, argsInput, parentIdInput, instanceId) {
    if (typeof typePath !== 'string' || !types.has(typePath)) bad('Unknown type: ' + typePath);
    if (typeof instanceId !== 'string' || !ID_NAME.test(instanceId)) bad('Invalid instance id');
    if (instances.has(instanceId)) bad('Instance id already exists: ' + instanceId);
    if (instances.size >= MAX_INSTANCES) bad('Instance budget reached');
    if (!Array.isArray(argsInput || []) || (argsInput || []).length > 32) bad('Bad args');
    const args = (argsInput || []).map(x => jsonValue(x));
    const t = types.get(typePath);
    let inst, parentId = null;
    if (typePath === 'Root') {
      if (parentIdInput !== undefined && parentIdInput !== null) bad('Root instances take no parentId');
      inst = new t.Type(...args);
    } else {
      if (typeof parentIdInput !== 'string' || !instances.has(parentIdInput)) bad('Missing or unknown parentId for non-root type');
      const parentEntry = instances.get(parentIdInput);
      if (parentEntry.typePath !== t.parent) bad('parentId has type ' + parentEntry.typePath + ', expected ' + t.parent);
      parentId = parentIdInput;
      const name = typePath.split('.').at(-1);
      inst = new parentEntry.inst[name](...args);
      if (!(inst instanceof t.Type)) bad('Constructed instance failed type check');
    }
    instances.set(instanceId, {inst, typePath, parentId});
    return {ok: true, id: instanceId, type: typePath, fields: ownFields(inst)};
  }

  function timerView(t) {
    return {id: t.id, afterMs: t.afterMs, type: t.type, parentId: t.parentId, childId: t.childId,
      status: t.status, result: t.result || null};
  }

  // One-shot delayed construction. Resolves type and parent from the live Maps at
  // firing time, runs serialized via enqueue(), and never rearms itself.
  function fireTimer(timerId) {
    const t = timers.get(timerId);
    if (!t || t.status !== 'scheduled') return {skipped: true};
    t.status = 'running';
    try {
      t.result = constructOne(t.type, t.args, t.parentId, t.childId);
      t.status = 'done';
    } catch (e) {
      t.status = 'error';
      t.result = {ok: false, error: String(e && e.message || e).slice(0, 200)};
    }
    t.handle = null;
    return timerView(t);
  }

  function handle(req) {
    try {
      if (!plainObject(req) || typeof req.op !== 'string') bad('Expected an op object');
      if (req.op === 'lineage') {
        return {ok: true,
          types: [...types.entries()].map(([path, t]) => ({path, parent: t.parent, fields: t.fields, meaning: t.meaning})),
          instanceCount: instances.size,
          routes: [...routes.keys()],
          instances: [...instances.entries()].slice(0, 50).map(([id, x]) => ({id, type: x.typePath, parentId: x.parentId}))};
      }
      if (req.op === 'define') {
        if (typeof req.name !== 'string' || !TYPE_NAME.test(req.name) || ['Root', 'Constructor', 'Object', 'Prototype'].includes(req.name))
          bad('Invalid type name');
        const parent = req.parent === undefined ? 'Root' : req.parent;
        if (typeof parent !== 'string' || !types.has(parent)) bad('Unknown parent type path: ' + parent);
        const path = parent + '.' + req.name;
        if (parent.split('.').includes(req.name)) bad('Repeated ancestor name: ' + req.name);
        if (types.has(path)) bad('Already defined: ' + path);
        if (types.size >= MAX_TYPES) bad('Type budget reached');
        if (!plainObject(req.fields || {}) || Object.keys(req.fields || {}).length > 32) bad('Bad fields');
        const fields = {};
        for (const [k, expr] of Object.entries(req.fields || {})) {
          fieldKey(k); validateExpr(expr); fields[k] = expr;
        }
        const meaning = typeof req.meaning === 'string' ? req.meaning.slice(0, 120) : '';
        const baseType = types.get(parent).Type;
        const Type = baseType.define(req.name, function (...args) {
          for (const [k, expr] of Object.entries(fields)) {
            Object.defineProperty(this, k, {value: evalExpr(expr, {args, self: this}), enumerable: true});
          }
        });
        types.set(path, {Type, parent, fields: Object.keys(fields), meaning});
        return {ok: true, defined: path, fields: Object.keys(fields)};
      }
      if (req.op === 'new') {
        return constructOne(req.type, req.args, req.parentId, req.id);
      }
      if (req.op === 'defer') {
        if (typeof req.id !== 'string' || !ID_NAME.test(req.id) || timers.has(req.id)) bad('Invalid or duplicate timer id');
        if (!Number.isInteger(req.afterMs) || req.afterMs < 50 || req.afterMs > 60000) bad('afterMs must be an integer in 50..60000');
        if (typeof req.type !== 'string' || !TYPE_PATH.test(req.type)) bad('Invalid type path for defer');
        const childId = req.childId === undefined ? req.id : req.childId;
        if (typeof childId !== 'string' || !ID_NAME.test(childId)) bad('Invalid childId');
        if (instances.has(childId)) bad('childId already exists: ' + childId);
        if (req.type !== 'Root' && (typeof req.parentId !== 'string' || !ID_NAME.test(req.parentId))) bad('defer on non-root type needs parentId');
        if (!Array.isArray(req.args || []) || (req.args || []).length > 32) bad('Bad args');
        const args = (req.args || []).map(x => jsonValue(x));
        const activeCount = [...timers.values()].filter(x => x.status === 'scheduled' || x.status === 'running').length;
        if (activeCount >= MAX_ACTIVE_TIMERS || timers.size >= MAX_TIMER_RECORDS) bad('Timer budget reached');
        const t = {id: req.id, afterMs: req.afterMs, type: req.type,
          parentId: req.parentId === undefined ? null : req.parentId, childId, args,
          status: 'scheduled', result: null, handle: null};
        t.handle = setTimeout(() => { Promise.resolve(enqueue(() => fireTimer(t.id))).catch(() => {}); }, t.afterMs);
        if (typeof t.handle.unref === 'function') t.handle.unref();
        timers.set(t.id, t);
        return {ok: true, deferred: t.id, childId: t.childId, type: t.type, afterMs: t.afterMs, status: t.status};
      }
      if (req.op === 'timers') {
        return {ok: true, timers: [...timers.values()].map(timerView)};
      }
      if (req.op === 'cancel') {
        const t = timers.get(req.id);
        if (!t) return {ok: false, error: 'Unknown timer id'};
        if (t.status === 'scheduled') {
          clearTimeout(t.handle);
          t.handle = null;
          t.status = 'cancelled';
          t.result = {cancelled: true};
          return {ok: true, id: t.id, cancelled: true};
        }
        return {ok: true, id: t.id, cancelled: false, status: t.status};
      }
      if (req.op === 'route') {
        if (typeof req.path !== 'string' || !ROUTE_PATH.test(req.path) || req.path.includes('..') ||
            req.path.startsWith('/log') || req.path === '/health')
          bad('Invalid or reserved route path');
        if (routes.size >= 100 && !routes.has(req.path)) bad('Route budget reached');
        let expr;
        if (req.expr !== undefined) { validateExpr(req.expr); expr = req.expr; }
        else if (typeof req.field === 'string') { fieldKey(req.field); expr = {$self: req.field}; }
        else bad('Route needs field or expr');
        const instanceId = req.id === undefined ? 'root' : req.id;
        if (typeof instanceId !== 'string' || !instances.has(instanceId)) bad('Unknown instance id for route');
        routes.set(req.path, {expr, instanceId});
        return {ok: true, route: req.path, instance: instanceId};
      }
      if (req.op === 'unroute') {
        if (typeof req.path !== 'string') bad('Invalid route path');
        const removed = routes.delete(req.path);
        return {ok: true, removed: req.path, existed: removed};
      }
      if (req.op === 'inspect') {
        if (typeof req.id !== 'string' || !instances.has(req.id)) bad('Unknown instance id');
        const entry = instances.get(req.id);
        const chain = [];
        let p = entry.inst, guard = 0;
        while (p && guard++ < 32) {
          chain.push({constructor: p.constructor && p.constructor.name, own: ownFields(p)});
          const next = utils.parent(p);
          if (!next || next === p) break;
          p = next;
        }
        return {ok: true, id: req.id, type: entry.typePath, parentId: entry.parentId, chain};
      }
      bad('Unknown craft op');
    } catch (e) {
      return {ok: false, error: String(e && e.message || e).slice(0, 200)};
    }
  }
  function handleHttp(path) {
    if (typeof path !== 'string' || !routes.has(path)) return {status: 404, body: {error: 'Route not found'}};
    const route = routes.get(path);
    const entry = instances.get(route.instanceId);
    if (!entry) return {status: 404, body: {error: 'Route target instance gone'}};
    try {
      const value = evalExpr(route.expr, {args: [], self: entry.inst});
      const body = typeof value === 'string' ? {value} : {value};
      return {status: 200, body};
    } catch (e) {
      return {status: 422, body: {error: String(e && e.message || e).slice(0, 200)}};
    }
  }
  return {handle, handleHttp, fireTimer, _size: () => ({types: types.size, instances: instances.size})};
}
module.exports = {createCraftSpace};
