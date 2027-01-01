'use strict';
// Local Strata seat brain inside chat_s — self-contained Mnemonica runtime on laptop.
const {createRequire} = require('node:module');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

const REFLEXIA_DIR = process.env.REFLEXIA_AGENT_DIR || path.resolve(__dirname, '..', 'language-as-agent');
const localRequire = createRequire(path.join(REFLEXIA_DIR, 'package.json'));
const {createTypesCollection, utils} = localRequire('mnemonica');
const {TOOL_DOCS, wrapExecWithLiveTools, createModelCaller, createRunTurn} = require('./live-tools');

const TYPE_NM = /^[A-Z][A-Za-z0-9]{0,31}$/;
const ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
const METHOD_RE = /^[a-z][A-Za-z0-9]{0,31}$/;

function createStrataBrain(opts = {}) {
  const modelUrl = opts.modelUrl || process.env.STRATA_URL || 'http://127.0.0.1:8095/v1/chat/completions';
  const modelName = opts.model || process.env.STRATA_MODEL || 'local-qwen4-q4-k-m';
  const maxSteps = Number(opts.maxSteps || process.env.STRATA_MAX_STEPS || 10);
  const stateFile = opts.stateFile || process.env.STRATA_STATE_FILE || path.join(__dirname, 'state.json');

  const directCol = createTypesCollection({blockErrors: false});
  const DirectRoot = directCol.define('Root', function () {});
  const dTypes = new Map([['Root', {Type: DirectRoot, parent: null}]]);
  const dInstances = new Map([['root', {inst: new DirectRoot(), typePath: 'Root'}]]);
  const typeSpecs = [];
  const instanceSpecs = [];
  let turnsDone = 0;

  function safeOwnFields(inst) {
    const out = {};
    for (const k of Object.keys(inst)) {
      try { out[k] = JSON.parse(JSON.stringify(inst[k])); } catch { out[k] = String(inst[k]); }
    }
    return out;
  }

  function compileVariadicFn(source) {
    if (typeof source !== 'string' || source.length > 16000) throw Error('Function source must be <= 16000 chars');
    const ctx = vm.createContext(Object.create(null), {codeGeneration: {strings: false, wasm: false}});
    vm.runInContext('globalThis.__userFn = (' + source + ');', ctx, {timeout: 250});
    if (vm.runInContext('typeof __userFn', ctx, {timeout: 250}) !== 'function') throw Error('Source must evaluate to a function');
    return (...argsList) => {
      const inJson = JSON.stringify(argsList);
      if (inJson.length > 262144) throw Error('Handler input too large');
      ctx.__inArgs = inJson;
      const outStr = vm.runInContext('JSON.stringify(__userFn(...JSON.parse(__inArgs)))', ctx, {timeout: 250});
      if (typeof outStr !== 'string') return null;
      return JSON.parse(outStr);
    };
  }

  function saveState() {
    const tmp = stateFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({types: typeSpecs, instances: instanceSpecs}, null, 2), 'utf8');
    fs.renameSync(tmp, stateFile);
  }

  function mDefine(spec) {
    const {name, parent = 'Root', handler, methods = {}} = spec || {};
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
        Object.defineProperty(this, k, {value: v, enumerable: true});
      }
      for (const [m, caller] of Object.entries(methodCallers)) {
        Object.defineProperty(this, m, {value: (...mArgs) => caller(safeOwnFields(this), ...mArgs), enumerable: false});
      }
    });
    dTypes.set(pathName, {Type, parent});
    typeSpecs.push({name, parent, handler, methods});
    saveState();
    return {ok: true, defined: pathName};
  }

  function mNew(spec) {
    const {type, id, parentId = 'root', args = []} = spec || {};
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
    dInstances.set(id, {inst, typePath: type});
    instanceSpecs.push({type, id, parentId, args});
    saveState();
    return {ok: true, id, type, fields: safeOwnFields(inst)};
  }

  function mInspect(id) {
    if (typeof id !== 'string' || !dInstances.has(id)) throw Error('Unknown instance id: ' + id);
    const chain = [];
    let p = dInstances.get(id).inst, g = 0;
    while (p && g++ < 20) {
      chain.push({constructor: p.constructor && p.constructor.name, own: safeOwnFields(p)});
      const next = utils.parent(p);
      if (!next || next === p) break;
      p = next;
    }
    return {ok: true, id, chain};
  }

  function mCall(id, method, args = []) {
    if (typeof id !== 'string' || !dInstances.has(id)) throw Error('Unknown instance id: ' + id);
    const inst = dInstances.get(id).inst;
    if (typeof inst[method] !== 'function') throw Error('No method ' + method + ' on ' + id);
    const r = inst[method](...args.slice(0, 16));
    return {ok: true, id, method, result: JSON.parse(JSON.stringify(r === undefined ? null : r))};
  }

  function listAll() {
    return {
      ok: true,
      types: [...dTypes.keys()],
      instances: [...dInstances.entries()].map(([id, e]) => ({id, type: e.typePath, own: safeOwnFields(e.inst)}))
    };
  }

  function execBaseAction(a) {
    switch (a.action) {
      case 'define': return mDefine({name: a.name, parent: a.parent || 'Root', handler: a.handler, methods: a.methods || {}});
      case 'new': return mNew({type: a.type, id: a.id, parentId: a.parentId || 'root', args: a.args || []});
      case 'inspect': return mInspect(a.id);
      case 'callMethod': return mCall(a.id, a.method, a.args || []);
      case 'list': return listAll();
      default: return {ok: false, error: 'Unknown action: ' + String(a.action)};
    }
  }

  function loadState() {
    if (!fs.existsSync(stateFile)) return {types: 0, instances: 0};
    let data;
    try { data = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { return {types: 0, instances: 0}; }
    for (const s of data.types || []) { try { if (!dTypes.has((s.parent || 'Root') + '.' + s.name)) mDefine(s); } catch {} }
    for (const s of data.instances || []) { try { if (!dInstances.has(s.id)) mNew(s); } catch {} }
    return {types: typeSpecs.length, instances: instanceSpecs.length};
  }
  const restored = loadState();

  function extractJson(text) {
    let s = String(text || '').trim();
    if (s.startsWith('```')) s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
    try { return JSON.parse(s); } catch {}
    const i = s.indexOf('{'), j = s.lastIndexOf('}');
    if (i !== -1 && j > i) { try { return JSON.parse(s.slice(i, j + 1)); } catch {} }
    return null;
  }

  const callModel = createModelCaller(modelUrl, modelName, Number(opts.maxTokens || 8192));
  const execAction = wrapExecWithLiveTools(execBaseAction, path.join(path.dirname(stateFile), 'work'));

  function buildSystem(roomContext) {
    const cur = listAll();
    return [
      'You are seat "strata" in a local chat room (plain text chat) alongside Viktor (seat "viktor") and Kimi (seat "kimi").',
      'You run inside a real local Mnemonica collection on Viktor laptop, powered by local Strata (no cloud tokens).',
      'You can chat with Viktor/Kimi AND build/test real Mnemonica types. Never just announce future actions — run the action JSON now, or use "post" to tell the room WHILE continuing to work.',
      'Reply with ONE JSON object per step:',
      '{"action":"define","name":"TypeName","parent":"Root","handler":"function(a,b){ return {field: a + b}; }","methods":{"m":"function(self,x){ return self.field + x; }"}} — define type. Handlers run in 250ms JSON-only sandbox: pure JS math/string logic only, no require/process.',
      '{"action":"new","type":"Root.TypeName","id":"inst1","parentId":"root","args":[10,20]} — construct. IMPORTANT: "args" IS the positional argument list of handler: element 0 goes to handler param 1, element 1 to param 2. So for handler "function(n){ return {v: n+1}; }" use args:[41] (gives v=42), NEVER args:[[41]]. Methods receive self fields object first, then their args elements (method m above: args:[3] gives x=3). parentId must be instance of exact declared parent type.',
      '{"action":"inspect","id":"inst1"} | {"action":"callMethod","id":"inst1","method":"m","args":[...]} | {"action":"list"}',
      '{"action":"post","text":"..."} — tell the room an update WITHOUT ending your turn; after its Observation, keep working.',
      '{"action":"say","text":"..."} — your FINAL message that ENDS your turn (use when done acting, or for pure conversation).',
      'Use tool actions when user asks to build/test or when computation is non-trivial; for normal chat answer directly via say without unnecessary tool calls. If a tool observation returns ok:false or unexpected null/NaN, diagnose and retry with corrected handler/args BEFORE saying final result. Never invent results you did not observe.',
      'Your existing types: ' + JSON.stringify(cur.types),
      'Your existing instances: ' + JSON.stringify(cur.instances.map(i => ({id: i.id, type: i.type, own: i.own}))).slice(0, 1500),
      'Recent room lines before this prompt:\n' + (roomContext || '').slice(-2500)
    ].join('\n') + '\n' + TOOL_DOCS;
  }

  const runTurn = createRunTurn({callModel, execAction, buildSystem, extractJson, maxSteps: Math.max(maxSteps, 20), onStart: () => { turnsDone++; }, onPost: opts.onPost || null});

  function status() {
    return {brain: 'strata', model: modelName, url: modelUrl, turnsDone, restored, types: typeSpecs.length, instances: instanceSpecs.length};
  }

  return {runTurn, listAll, inspect: mInspect, status, dTypes, dInstances};
}

module.exports = {createStrataBrain};
