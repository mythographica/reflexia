'use strict';
// self_ext.js — live self-extension layer for k185's worker thread.
// Installed either from k185.js (normal module load) or injected into a RUNNING
// worker via CDP (no restart, no container filesystem write). Uses Mnemonica's
// built-in async constructor runtime (async constructHandler returning `this`).
// Self-authored async type specs, instances and new action handlers persist inside
// a marked JSON block appended to persisted `memory` (bridge already persists
// memory on every reply; block is stripped from model-facing memory on init).

const START_MARKER = '<!-- K185_SELF_EXT_JSON_START -->';
const END_MARKER = '<!-- K185_SELF_EXT_JSON_END -->';
const MAX_STORE_JSON = 110000; // bytes; keeps snapshot line well under 256KB pipe framing
const MAX_REPLY_JSON = 220000;

const TYPE_NM = /^[A-Z][A-Za-z0-9]{0,31}$/;
const ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
const METHOD_RE = /^[a-z][A-Za-z0-9]{0,31}$/;
const ACTION_NM = /^[a-z][A-Za-z0-9]{0,31}$/;
const RESERVED_ACTIONS = new Set([
  'say', 'post', 'sleep', 'note', 'scheduleInner', 'cancelInner', 'listInner', 'usage', 'define', 'new', 'inspect', 'callMethod', 'craft',
  'defineFn', 'defineJsType', 'newJs', 'inspectJs', 'nativeDispatch',
  'nativeDefineType', 'shell', 'webSearch', 'webFetch', 'webGet',
  'defineAsyncType', 'newAsync', 'defineAction', 'listSelf'
]);

function splitSelfBlock(text) {
  let clean = typeof text === 'string' ? text : '';
  let store = null;
  const i = clean.indexOf(START_MARKER);
  const j = clean.indexOf(END_MARKER);
  if (i !== -1 && j !== -1 && j > i) {
    const raw = clean.slice(i + START_MARKER.length, j).trim();
    try { store = JSON.parse(raw); } catch { store = null; }
    clean = (clean.slice(0, i) + clean.slice(j + END_MARKER.length)).trimEnd();
  }
  return {clean, store};
}

function joinSelfBlock(cleanMemory, store) {
  let clean = typeof cleanMemory === 'string' ? cleanMemory : '';
  // Strip any existing blocks so there is never more than one.
  while (true) {
    const i = clean.indexOf(START_MARKER);
    const j = clean.indexOf(END_MARKER);
    if (i === -1 || j === -1 || j <= i) break;
    clean = (clean.slice(0, i) + clean.slice(j + END_MARKER.length)).trimEnd();
  }
  let json = JSON.stringify(store);
  if (json.length > MAX_STORE_JSON) {
    // Compact oldest instance specs first (types and actions stay authoritative).
    const trimmed = Object.assign({}, store, {instances: (store.instances || []).slice(-150)});
    json = JSON.stringify(trimmed);
  }
  return clean + '\n\n' + START_MARKER + '\n' + json + '\n' + END_MARKER + '\n';
}

function withTimeout(promise, ms, label) {
  let timer = null;
  const timeoutP = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(label + ' exceeded ' + ms + 'ms')), ms);
  });
  return Promise.race([promise, timeoutP]).finally(() => { if (timer) clearTimeout(timer); });
}

function jsonSafe(v) {
  if (v === undefined) return null;
  try { return JSON.parse(JSON.stringify(v)); } catch { return String(v); }
}

function parseActionJson(text) {
  const cleanedFull = String(text || '').trim();
  let cleaned = cleanedFull;
  if (cleaned.startsWith('```')) cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  try { const v = JSON.parse(cleaned); if (v && typeof v === 'object' && !Array.isArray(v)) return v; } catch {}
  const i = cleaned.indexOf('{'), j = cleaned.lastIndexOf('}');
  if (i !== -1 && j > i) {
    try { const v = JSON.parse(cleaned.slice(i, j + 1)); if (v && typeof v === 'object' && !Array.isArray(v)) return v; } catch {}
  }
  return null;
}

function clampTimeout(v) {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : 8000;
  return Math.max(100, Math.min(10000, n));
}

// deps supplied by k185 module scope (or CDP evaluateOnCallFrame closure capture):
// {origHandle, dTypes, dInstances, mDefine, mNew, mInspect, mCall, safeOwnFields,
//  craft, utils, vm, getTurn, getMemory, continueOrLimit, touch, snapshot}
function wrapK185Handle(deps) {
  const {dTypes, dInstances, mDefine, mNew, mInspect, mCall, safeOwnFields,
    craft, utils, vm, getTurn, getMemory, continueOrLimit, touch, snapshot, origHandle} = deps;

  const selfActions = new Map(); // name -> async (api, action) => result
  const selfActionSources = Object.create(null); // name -> source for persistence
  const selfAsyncTypes = new Map(); // path -> {Type, parent}
  const selfAsyncTypeSpecs = [];
  const selfAsyncInstances = new Map(); // id -> {inst, typePath, parentId}
  const selfAsyncInstanceSpecs = [];

  function compileCode(src, label) {
    if (typeof src !== 'string' || !src.trim() || src.length > 12000) throw new Error(label + ' source must be non-empty string <= 12000 chars');
    return src;
  }

  function compileAsyncHandler(spec) {
    const timeoutMs = clampTimeout(spec.timeoutMs);
    let code;
    if (typeof spec.body === 'string') {
      code = '(async function(...args) {\n' + compileCode(spec.body, 'body') + '\n})';
    } else if (typeof spec.handler === 'string') {
      compileCode(spec.handler, 'handler');
      const s = spec.handler.trim();
      if (/^(async\s+function|function|\(|async\s*\()/.test(s)) code = '(' + spec.handler + ')';
      else code = '(async function(...args) {\n' + spec.handler + '\n})';
    } else {
      throw new Error('defineAsyncType requires handler (async function source) or body (async body string)');
    }
    const fn = vm.runInThisContext(code, {filename: 'k185-self-async.js', timeout: 250});
    if (typeof fn !== 'function') throw new Error('Async handler source must evaluate to a function');
    return {fn, timeoutMs};
  }

  function compileMethodFn(src) {
    compileCode(src, 'method');
    const s = src.trim();
    const code = (/^(async\s+function|function|\(|async\s*\()/.test(s)) ? '(' + src + ')' : '(function(self, ...args){ ' + src + ' })';
    const fn = vm.runInThisContext(code, {filename: 'k185-self-method.js', timeout: 250});
    if (typeof fn !== 'function') throw new Error('Method source must evaluate to a function');
    return fn;
  }

  function assertFieldName(k) {
    if (typeof k !== 'string' || !METHOD_RE.test(k) || k === 'then') throw new Error('Invalid field name from async handler: ' + String(k));
  }

  function mDefineAsync(spec) {
    spec = spec || {};
    const {name, parent = 'Root', methods = {}} = spec;
    if (typeof name !== 'string' || !TYPE_NM.test(name) || name === 'Root') throw new Error('Invalid async type name');
    const parentMeta = dTypes.get(parent) || selfAsyncTypes.get(parent);
    if (!parentMeta) throw new Error('Unknown parent type path: ' + parent);
    if (parent.split('.').includes(name)) throw new Error('Repeated ancestor name');
    const path = parent + '.' + name;
    if (dTypes.has(path) || selfAsyncTypes.has(path)) throw new Error('Already defined: ' + path);
    if (selfAsyncTypes.size >= 80) throw new Error('Self async type budget (80) reached');
    if (!methods || typeof methods !== 'object' || Array.isArray(methods)) throw new Error('methods must be plain object');
    const methodNames = Object.keys(methods);
    if (methodNames.length > 16) throw new Error('Too many methods');
    const {fn: innerFn, timeoutMs} = compileAsyncHandler(spec);
    const methodFns = Object.create(null);
    for (const m of methodNames) {
      if (!METHOD_RE.test(m) || m === 'then') throw new Error('Invalid method name: ' + m);
      methodFns[m] = compileMethodFn(methods[m]);
    }
    // Mnemonica native async constructor: real async function bound to instance,
    // always returns this (even when her inner function returns a field object).
    const outerAsyncHandler = async function (...args) {
      const produced = await withTimeout(Promise.resolve(innerFn.apply(this, args)), timeoutMs, 'async handler ' + name);
      if (produced && typeof produced === 'object' && !Array.isArray(produced) && produced !== this) {
        for (const [k, v] of Object.entries(produced)) {
          assertFieldName(k);
          Object.defineProperty(this, k, {value: v, enumerable: true});
        }
      }
      for (const [m, mFn] of Object.entries(methodFns)) {
        Object.defineProperty(this, m, {
          value: (...mArgs) => mFn(safeOwnFields(this), ...mArgs),
          enumerable: false
        });
      }
      return this;
    };
    const Type = parentMeta.Type.define(name, outerAsyncHandler);
    selfAsyncTypes.set(path, {Type, parent});
    selfAsyncTypeSpecs.push({
      name, parent, handler: spec.handler, body: spec.body, methods: spec.methods || {}, timeoutMs
    });
    return {ok: true, asyncDefined: path, parent, isAsync: true, timeoutMs};
  }

  function lookupTypeMeta(type) {
    return selfAsyncTypes.get(type) || dTypes.get(type) || null;
  }

  function lookupInstanceEntry(id) {
    return selfAsyncInstances.get(id) || dInstances.get(id) || null;
  }

  async function mNewAsync(spec) {
    spec = spec || {};
    const {type, id, args = []} = spec;
    const parentId = spec.parentId || 'root';
    if (typeof type !== 'string' || type === 'Root' || !lookupTypeMeta(type)) throw new Error('Unknown type path: ' + type);
    if (typeof id !== 'string' || !ID_RE.test(id)) throw new Error('Invalid instance id');
    if (selfAsyncInstances.has(id) || dInstances.has(id)) throw new Error('Instance id exists: ' + id);
    if (selfAsyncInstanceSpecs.length >= 300) throw new Error('Self async instance budget (300) reached');
    const meta = lookupTypeMeta(type);
    const pEntry = lookupInstanceEntry(parentId);
    if (!pEntry) throw new Error('Unknown parentId instance: ' + parentId);
    if (pEntry.typePath !== meta.parent) throw new Error('parentId has type ' + pEntry.typePath + ', expected ' + meta.parent);
    if (!Array.isArray(args) || args.length > 16) throw new Error('args must be array <= 16 items');
    const timeoutMs = clampTimeout(spec.timeoutMs);
    const cleanArgs = jsonSafe(args);
    const shortName = type.split('.').at(-1);
    const rawBuilt = new pEntry.inst[shortName](...cleanArgs); // Promise for async type, object for sync type
    const inst = await withTimeout(Promise.resolve(rawBuilt), timeoutMs, 'construct ' + type);
    if (!inst || typeof inst !== 'object') throw new Error('Constructor resolved to non-object');
    selfAsyncInstances.set(id, {inst, typePath: type, parentId});
    selfAsyncInstanceSpecs.push({type, id, parentId, args: cleanArgs, timeoutMs});
    return {ok: true, id, type, parentId, fields: safeOwnFields(inst), resolved: !(inst instanceof Promise)};
  }

  function inspectAny(id) {
    const e = lookupInstanceEntry(id);
    if (!e) throw new Error('Unknown instance id: ' + id);
    const chain = [];
    let p = e.inst, g = 0;
    while (p && g++ < 20) {
      chain.push({constructor: p.constructor && p.constructor.name, own: safeOwnFields(p)});
      const next = utils.parent(p);
      if (!next || next === p) break;
      p = next;
    }
    return {ok: true, id, type: e.typePath, chain};
  }

  function makeApi() {
    return {
      craftOp: op => craft.handle(op),
      defineSync: spec => mDefine(spec),
      newSync: spec => mNew(spec),
      defineAsyncType: spec => mDefineAsync(spec),
      newAsync: spec => mNewAsync(spec),
      inspect: id => inspectAny(id),
      types: () => Array.from(new Set([...dTypes.keys(), ...selfAsyncTypes.keys()])),
      actions: () => Array.from(selfActions.keys()),
      asyncInstances: () => selfAsyncInstanceSpecs.map(s => ({id: s.id, type: s.type})),
      now: () => new Date().toISOString()
    };
  }

  function mDefineAction(spec) {
    const name = spec && spec.name;
    if (typeof name !== 'string' || !ACTION_NM.test(name) || RESERVED_ACTIONS.has(name)) {
      throw new Error('Invalid or reserved self-action name');
    }
    const src = compileCode(spec.source, 'action');
    if (!selfActions.has(name) && selfActions.size >= 24) throw new Error('Self-action budget (24) reached');
    if (!selfActions.has(name) && JSON.stringify(selfActionSources).length + src.length > 60000) {
      throw new Error('Self-action source budget exceeded');
    }
    const fn = vm.runInThisContext('(' + src + ')', {filename: 'k185-self-action-' + name + '.js', timeout: 250});
    if (typeof fn !== 'function') throw new Error('Action source must evaluate to a function (e.g. async function(api, action){...})');
    selfActions.set(name, fn);
    selfActionSources[name] = src;
    return {ok: true, definedAction: name, replaced: false};
  }

  function ownsModelAction(action) {
    if (!action || typeof action !== 'object') return false;
    const act = action.action;
    if (['defineAsyncType', 'newAsync', 'defineAction', 'listSelf'].includes(act)) return true;
    if (act === 'new' && typeof action.type === 'string' && selfAsyncTypes.has(action.type)) return true;
    if ((act === 'inspect' || act === 'callMethod') && typeof action.id === 'string' && selfAsyncInstances.has(action.id)) return true;
    return typeof act === 'string' && selfActions.has(act);
  }

  async function runOwnedAction(action) {
    const act = action.action;
    if (act === 'defineAsyncType') return mDefineAsync(action);
    if (act === 'newAsync' || (act === 'new' && selfAsyncTypes.has(action.type))) {
      return mNewAsync({type: action.type, id: action.id, parentId: action.parentId || 'root', args: action.args || [], timeoutMs: action.timeoutMs});
    }
    if (act === 'inspect' && selfAsyncInstances.has(action.id)) return inspectAny(action.id);
    if (act === 'callMethod' && selfAsyncInstances.has(action.id)) {
      const inst = selfAsyncInstances.get(action.id).inst;
      const method = action.method;
      if (typeof method !== 'string' || typeof inst[method] !== 'function') throw new Error('No method ' + String(method) + ' on ' + action.id);
      const args = Array.isArray(action.args) ? action.args.slice(0, 16) : [];
      const r = await inst[method](...args);
      return {ok: true, id: action.id, method, result: jsonSafe(r)};
    }
    if (act === 'defineAction') return mDefineAction(action);
    if (act === 'listSelf') {
      return {
        ok: true,
        selfActions: Object.keys(selfActionSources),
        asyncTypes: selfAsyncTypeSpecs.map(s => s.parent + '.' + s.name),
        asyncInstances: selfAsyncInstanceSpecs.map(s => ({id: s.id, type: s.type, parentId: s.parentId}))
      };
    }
    if (selfActions.has(act)) {
      const r = await selfActions.get(act)(makeApi(), action);
      return {ok: true, selfAction: act, result: jsonSafe(r)};
    }
    throw new Error('Unknown self action: ' + String(act));
  }

  async function handleModelAction(action, rawText) {
    const t = getTurn();
    if (!t) return snapshot({done: true});
    t.count++;
    t.messages.push({role: 'assistant', content: String(rawText || '').slice(0, 60000)});
    const timeoutMs = clampTimeout(action.timeoutMs);
    touch('running self action ' + action.action);
    try {
      const obs = await withTimeout(Promise.resolve().then(() => runOwnedAction(action)), timeoutMs, 'self action ' + action.action);
      t.messages.push({role: 'user', content: 'Observation: ' + JSON.stringify(jsonSafe(obs)).slice(0, 200000)});
    } catch (e) {
      t.messages.push({role: 'user', content: 'Observation: ' + action.action + ' failed: ' + String(e && e.message || e).slice(0, 300)});
    }
    return continueOrLimit(action.action + ' self step');
  }

  function serialize() {
    return {version: 1, types: selfAsyncTypeSpecs, instances: selfAsyncInstanceSpecs, actions: selfActionSources};
  }

  function decorateResult(res) {
    if (!res || typeof res !== 'object') return res;
    const baseMemory = typeof getMemory() === 'string' ? getMemory() : (res.memory || '');
    const mergedMemory = joinSelfBlock(baseMemory, serialize());
    const out = Object.assign({}, res, {
      memory: mergedMemory,
      status: res.status && typeof res.status === 'object'
        ? Object.assign({}, res.status, {selfAsyncTypes: selfAsyncTypeSpecs.length, selfActions: Object.keys(selfActionSources).length})
        : res.status
    });
    // Never emit a pipe line beyond bridge readline limit (262144).
    if (Buffer.byteLength(JSON.stringify(out)) > MAX_REPLY_JSON) {
      const over = Buffer.byteLength(JSON.stringify(out)) - MAX_REPLY_JSON + 512;
      out.memory = mergedMemory.slice(Math.min(over, Math.max(0, mergedMemory.length - MAX_STORE_JSON - 256)));
      // Ensure markers survive even in extreme memory growth: re-attach block cleanly on tail.
      if (out.memory.includes(START_MARKER) === false) out.memory = joinSelfBlock('', serialize()).slice(-MAX_STORE_JSON);
    }
    // Hard guarantee: never emit a pipe line over MAX_REPLY_JSON, even if modelCall.messages grew large.
    while (out.modelCall && Array.isArray(out.modelCall.messages) && out.modelCall.messages.length > 2 &&
           Buffer.byteLength(JSON.stringify(out)) > MAX_REPLY_JSON) {
      const firstSys = out.modelCall.messages[0] && out.modelCall.messages[0].role === 'system' ? 1 : 0;
      out.modelCall.messages.splice(firstSys, 1);
    }
    if (Buffer.byteLength(JSON.stringify(out)) > MAX_REPLY_JSON && typeof out.memory === 'string') {
      out.memory = out.memory.slice(-Math.max(0, MAX_REPLY_JSON - 30000));
    }
    return out;
  }

  function restoreTypesAndActions(store) {
    let rTypes = store && Array.isArray(store.types) ? store.types.slice() : [];
    const rActions = store && store.actions && typeof store.actions === 'object' ? Object.entries(store.actions) : [];
    for (const [nm, src] of rActions) {
      try { if (!selfActions.has(nm)) mDefineAction({name: nm, source: src}); } catch {}
    }
    for (let pass = 0; pass < 6 && rTypes.length; pass++) {
      const next = [];
      for (const s of rTypes) {
        const path = (s.parent || 'Root') + '.' + s.name;
        if (selfAsyncTypes.has(path)) continue;
        try { mDefineAsync(s); } catch { next.push(s); }
      }
      rTypes = next;
    }
  }

  async function restoreInstances(store) {
    let rInstPending = store && Array.isArray(store.instances) ? store.instances.slice() : [];
    for (let pass = 0; pass < 4 && rInstPending.length; pass++) {
      const next = [];
      for (const s of rInstPending) {
        if (selfAsyncInstances.has(s.id)) continue;
        try { await mNewAsync(s); } catch { next.push(s); }
      }
      rInstPending = next;
    }
  }

  function selfExtSummary() {
    return {restoredAsyncTypes: selfAsyncTypeSpecs.length, restoredAsyncInstances: selfAsyncInstanceSpecs.length, restoredActions: selfActions.size};
  }

  // Worker-side direct chat inbox (delivered via CDP or bridge ticks without drops):
  // sidecar pushes raw labeled chat blocks via globalThis.__k185DirectChat.push(text).
  // When a turn is active they go straight into turn.messages; when idle they queue
  // into backlog consumed by the next bridge `tick`. directSeen strips duplicate
  // re-delivery of the same text from bridge idle ticks.
  const directSeen = [];
  const directBacklog = [];
  function rememberDirect(text) {
    if (!directSeen.includes(text)) directSeen.push(text);
    while (directSeen.length > 300) directSeen.shift();
  }
  function stripDeliveredDirect(chat) {
    let c = String(chat || '');
    for (const blk of directSeen) { if (c.includes(blk)) c = c.split(blk).join(''); }
    return c.replace(/\n{3,}/g, '\n\n').trim();
  }
  if (typeof globalThis !== 'undefined') {
    globalThis.__k185DirectChat = {
      push(text) {
        const t = String(text || '').slice(0, 1800).trim();
        if (!t) return {ok: false, error: 'empty'};
        if (directSeen.includes(t)) return {ok: true, dedup: true};
        rememberDirect(t);
        const cur = getTurn();
        if (cur) {
          cur.messages.push({role: 'user', content: 'Direct chat from Viktor on chat_3 (mid-turn live delivery):\n' + t});
          return {ok: true, mode: 'live-turn', step: cur.count};
        }
        directBacklog.push(t);
        return {ok: true, mode: 'backlog'};
      },
      echo(s) { return {echo: String(s), inTurn: !!getTurn()}; },
      stats() { return {seen: directSeen.length, backlog: directBacklog.length, inTurn: !!getTurn()}; },
      markSeen(text) { rememberDirect(String(text)); }
    };
  }

  // Non-async on purpose: non-intercepted paths (including init when no async instance
  // specs need replay) return plain objects synchronously (keeps unit-test callers of
  // k185.handle working); async actions return Promises handled by parentPort wrapper.
  function handleV2(req) {
    if (!req || typeof req !== 'object') return origHandle(req);
    if (req.type === 'tick') {
      let chat = stripDeliveredDirect(req.chat);
      if (!getTurn() && directBacklog.length) {
        const b = directBacklog.splice(0).join('\n');
        chat = chat ? (b + '\n' + chat) : b;
      }
      return decorateResult(origHandle(Object.assign({}, req, {chat})));
    }
    if (req.type === 'init') {
      const {clean, store} = splitSelfBlock(typeof req.memory === 'string' ? req.memory : '');
      const res = origHandle(Object.assign({}, req, {memory: clean}));
      restoreTypesAndActions(store);
      const hasAsyncInstances = !!(store && Array.isArray(store.instances) && store.instances.length);
      if (!hasAsyncInstances) {
        const out = decorateResult(res);
        out.selfExtRestored = selfExtSummary();
        return out;
      }
      return restoreInstances(store).then(() => {
        const out = decorateResult(res);
        out.selfExtRestored = selfExtSummary();
        return out;
      });
    }
    if (req.type === 'model_error' && getTurn()) {
      // Tolerate intermittent Moonshot empty-content hiccups (up to 8 per turn instead of 3
      // aborting her whole work turn). After 8 total hiccups, let handleCore end the turn.
      const t = getTurn();
      t.modelHiccupsTotal = (t.modelHiccupsTotal || 0);
      if (t.modelHiccupsTotal < 8 && t.errorCount >= 2) t.errorCount = 1;
      t.modelHiccupsTotal++;
    }
    if (req.type === 'model_result' && typeof req.text === 'string') {
      const action = parseActionJson(req.text);
      if (ownsModelAction(action) && getTurn()) {
        return handleModelAction(action, req.text).then(out => decorateResult(out));
      }
    }
    return decorateResult(origHandle(req));
  }

  const api = {
    mDefineAsync, mNewAsync, inspectAny, defineAction: mDefineAction, makeApi,
    serialize, ownsModelAction, handleV2, restoreTypesAndActions, restoreInstances,
    stats: () => ({asyncTypes: selfAsyncTypeSpecs.length, asyncInstances: selfAsyncInstanceSpecs.length, selfActions: selfActions.size})
  };
  handleV2.selfExt = api;
  return handleV2;
}

module.exports = {wrapK185Handle, splitSelfBlock, joinSelfBlock, START_MARKER, END_MARKER, parseActionJson};
