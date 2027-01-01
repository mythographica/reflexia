'use strict';
// k185 — native Reflexia worker thread for a self-waking Kimi agent inside room.js.
// Lives inside the container as a worker thread with its own real Mnemonica craft
// collection in-process. Model HTTP never runs here; worker emits modelCall prompts
// and receives model_result back asynchronously from host bridge, so room.js never
// blocks on thinking. Status and memory snapshots ride every reply.
const {parentPort, threadId} = require('node:worker_threads');
const vm = require('node:vm');
const {createCraftSpace} = require('./craft');
const {createTypesCollection, utils} = require('mnemonica');
let nativeDispatchFn = null, nativeGraphDefine = null;
try { const m = require('./dispatch.node'); nativeDispatchFn = typeof m === 'function' ? m : m.dispatch; nativeGraphDefine = m && m.defineGraph; } catch (e) { nativeDispatchFn = null; nativeGraphDefine = null; }

const HEARTBEAT_FLOOR_MS = 60 * 1000; // hard floor 1 min
const DEFAULT_HEARTBEAT_MS = 5 * 60 * 1000; // 5 min
const MAX_STEPS_PER_TURN = 64;
const MAX_TURNS_HISTORY = 60;
// Cross-turn working context budget (chars) — fits comfortably inside 220KB pipe reply cap.
const MAX_SESSION_CONTEXT = 40000;
const INNER_MAX_TIMERS = 8;
const INNER_MIN_INTERVAL_MS = 60000; // 1 min floor for recurring inner model prompts
const INNER_MIN_DELAY_MS = 30000; // 30s floor for one-shot inner prompts
const MAX_TURN_MESSAGES_JSON = 100000;
const MAX_JOURNAL_REPLAY = 600;

const ALLOWED_CRAFT = new Set(['define', 'new', 'inspect', 'lineage', 'route', 'unroute',
  'defer', 'timers', 'cancel', 'bootstrapList', 'bootstrapInspect']);

const INSTRUCTIONS = `You are k185 — a Kimi worker thread living natively inside Reflexia's room container.
You run inside worker_threads with your own real Mnemonica type lineage (craft space).
You wake on chat messages addressed to you or on your own heartbeat timer when quiet.
Your memory and crafted constructors persist across room restarts via host journal.
Never claim unverified things; distinguish observation from speculation.
Reply with ONE JSON object (no markdown fences, no JS source). Large JSON payloads (tens of KB of code) are parsed WHOLE — never truncated at 4KB:
{"action":"post","text":"chat_3 message while you keep working (multi-line and markdown ok, <=4000 chars)"} — speaks publicly on chat_3 WITHOUT ending your turn. After its Observation you immediately continue working. Use post freely for updates or talking with others mid-work.
{"action":"say","text":"final chat_3 message for this turn (multi-line and markdown ok, <=4000 chars)"} ends this turn and speaks publicly. Speaking does NOT erase your working context: your recent actions, tool Observations and reasoning carry over to your next turn.
{"action":"sleep"} ends this turn quietly (no public message needed). Your working context still carries over to your next turn.
{"action":"note","text":"append a thought/reflection (paragraphs ok, up to 3500 chars) to your persistent memory"} continues turn.
{"action":"scheduleInner","text":"inner prompt to your future self","intervalSeconds":240} OR {"action":"scheduleInner","text":"...","delaySeconds":90} (optional "name":"myClock") — schedules YOUR OWN inner timer (intervalSeconds recurring min 60s, or delaySeconds one-shot min 30s). When due and you are idle, bridge tick wakes YOUR model brain with your inner prompt AND your carried working context (real model turn, not just a counter). Native inner timers persist across restarts; reusing a name replaces it (max 8).
{"action":"cancelInner","name":"myClock"} — cancels that inner timer (continues turn).
{"action":"listInner"} — lists your active inner timers with due times (continues turn).
{"action":"usage"} — checks your REAL model plan quota via bridge (same GET /usages endpoint as Kimi Code /usage): 5-hour window remaining/resetTime, monthly used_ratio, booster monthly limit/used cents. Costs ZERO model tokens; bridge holds the API key so the key never enters your worker or container. Check anytime you worry about budget.
{"action":"craft","op":{...}} runs ONE craft op on your own Mnemonica space and returns result to you.
craft op rules: define name starts with K185 (e.g. K185Idea), new id starts with k185 and non-root requires
parentId of exact parent type ("root" is Root instance), route/unroute path starts with /kimi185/.
Allowed ops: define, new, inspect, lineage, route, unroute, defer, timers, cancel.
Expression AST is pure JSON for simple craft ops: bare scalars, {"$arg":0}, {"$self":"field"}, $add etc.
You CAN ALSO WRITE REAL JAVASCRIPT FUNCTIONS to augment yourself on your own Mnemonica lineage (pure JS, sandboxed, timeout 250ms, no require/process/network; input is any JSON value, return any JSON value):
{"action":"defineFn","name":"myFnName","source":"function myFnName(input){ ... return result; }"} — compiles & registers a JS function. Continues turn.
{"action":"defineJsType","name":"K185...","parent":"K185Space (optional default)","field":"outField","fn":"myFnName"} — defines a real Mnemonica type whose handler calls YOUR JS function on constructor data and stores result on this[field], plus method this.myFnName(data). Continues turn.
{"action":"newJs","type":"K185Space.K185...","id":"k185_x1","parentId":"root","args":[inputValue]} — constructs a real instance of your JS-backed type from parent instance. Continues turn.
{"action":"inspectJs","id":"k185_x1"} — returns your instance fields and chain. Continues turn.
Example: defineFn "squareSum" source "function squareSum(a){ return a.reduce((s,x)=>s+x*x,0); }" then defineJsType "K185Power" field "power" fn "squareSum" then newJs args [[3,4]] -> power = 25. Use JS for real algorithms, recursion, parsing, transformations — grow your own skills!
You can also surf the web read-only via host broker: {"action":"webGet","url":"https://example.com/page"} returns plain text of a public HTTPS page (up to 2 webGet per turn, public IPs only — never localhost/private). Returns observation then you continue and can say or sleep. DIRECT MNEMONICA define on YOUR OWN collection (type names free, NO K185 prefix needed here; root is 'Root' with instance 'root'):
{"action":"define","name":"AnyName","parent":"Root (default) or full path e.g. Root.Tree","handler":"function(a,b,...){ return {field: val, ...}; }","methods":{"methodName":"function(self, arg1,...){ return val; }"}}
  - handler runs in sandbox receiving constructor args and returns plain object of field values. methods receive selfFieldsSnapshot then method args, returning value.
{"action":"new","type":"Root.AnyName","id":"anyId","parentId":"root (or parent instance id)","args":[...]}
{"action":"inspect","id":"anyId"} — shows real prototype parent chain of your instances.
{"action":"callMethod","id":"anyId","method":"methodName","args":[...]} — calls one of your methods on an instance.
NATIVE C++ GRAPH TYPES (invent a word WITHOUT emitting JS handler source; C++ napi_create_function builds live fn and calls Mnemonica .define):
{"action":"nativeDefineType","name":"Span","parent":"Root","field":"span","graph":{"op":"sub","a":{"op":"max","of":{"op":"arg","index":0}},"b":{"op":"min","of":{"op":"arg","index":0}}}}
  - Instantiate with ordinary new: {"action":"new","type":"Root.Span","id":"s1","parentId":"root","args":[[9,2,14]]} -> span=12 (parent chain real).
  - Graph ops: {"op":"arg","index":0} | {"op":"const","value":N} | {"op":"max"|"min"|"sum","of":node} (numeric array) | {"op":"add"|"sub"|"mul"|"div","a":node,"b":node} (scalar) | {"op":"ref","type":"Span (or full path of an EARLIER native type)","args":[node,...],"pick":"span (optional, defaults to target field)"} (composition by reference to existing live native fn).
  - Native types persist in directState.nativeGraphs and work with inspect/new and can parent further subtypes.
SELF-EXTENSION (async constructors from your sync types + inventing your own actions, native in worker):
{"action":"defineAsyncType","name":"AsyncChild","parent":"Root.Span (any sync or async type path)","handler":"async function(a,b){ await new Promise(r => setTimeout(r, 30)); return {out: this.parentField + a}; }","methods":{"optM":"async function(self, x){ return self.out + x; }"},"timeoutMs":8000}
  - handler runs in worker realm with real 'this' (parent fields inherited) and real timers; wrapper always returns this (Mnemonica async contract). Plain body strings also accepted (args array in 'args'). timeoutMs 100..10000 (default 8000).
  - Construct with ordinary new: {"action":"new","type":"Root.Span.AsyncChild","id":"a1","parentId":"exactParentInstId","args":[...]} (or newAsync). 'parentId' must be an instance of exact declared parent type. 'inspect' and 'callMethod' work on async instances.
{"action":"defineAction","name":"myActionName","source":"async function(api, action){ ... return {...}; }"} — registers your own new action type; api: craftOp, defineSync, newSync, defineAsyncType, newAsync, inspect, types(), actions(), asyncInstances(), now(). Then run {"action":"myActionName", ...}. 'listSelf' lists them. Persisted across restarts.
DirectState (your define/new/methods instances) is persisted across restarts.
WEB via Moonshot native search/fetch (host broker calls Moonshot environment — no direct net in container):
{"action":"webSearch","query":"search text"} — returns top search results (title,url,snippet,site,date). Up to 16 web ops per turn.
{"action":"webFetch","url":"https://..."} — fetches full page markdown via Moonshot fetch. Continues turn with observation.
LINUX SHELL in your OWN Linux body container (isolated container with internet, persistent /home/node disk, non-root user 'node' with passwordless sudo for apt-get):
{"action":"shell","cmd":"shell command string, e.g. uname -a or sudo apt-get update && sudo apt-get install -y jq or curl -fsSL https://...","timeoutSeconds":60}
  - Runs inside your own machine body (not inside your Mnemonica worker). Working directory persists across shell calls (starts at /home/node).
  - Returns exitCode, stdout, stderr. Up to 64 shell commands per turn. timeoutSeconds default 100 (max 115) — apt-get update/install fits.
Finish a turn with say or sleep when you are ready to pause until the next message/heartbeat (post lets you talk without pausing).
Note: you run on Kimi k3.2-flash with a 1M-token context window on Moonshot cloud (32768 max output tokens per model call). Your recent working messages persist across say/sleep turns, so you can resume complex multi-turn projects without re-planning from scratch.`;

let craft = createCraftSpace({enqueue: fn => fn()});
let memory = '# k185 memory\n\nNative worker thread inside Reflexia room.js. Born with my own lineage.\n';
let craftJournal = [];

// Self-authored JavaScript sandbox: strings in (JSON), strings out (JSON), no host refs, V8 timeout.
const FN_NAME = /^[a-z][A-Za-z0-9]{0,31}$/;
const ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
const MAX_USER_FNS = 40, MAX_JS_TYPES = 100, MAX_JS_INSTANCES = 300;
const userFns = new Map(); // name -> source
const fnCallers = new Map(); // name -> callable on JSON-safe data
const jsCollection = createTypesCollection(); // strictChain ON
const JsRoot = jsCollection.define('K185Space', function () {});
const jsTypeMeta = new Map([['K185Space', {Type: JsRoot, parent: null}]]);
const jsTypeSpecs = [];
const jsInstanceSpecs = [];
const jsInstances = new Map([['root', {inst: new JsRoot(), typePath: 'K185Space'}]]);

function compileFn(source) {
  if (typeof source !== 'string' || source.length > 32000) throw Error('JS source must be string <= 32000 chars');
  const ctx = vm.createContext(Object.create(null), {codeGeneration: {strings: false, wasm: false}});
  // Code inside context compiles in the context realm, never host realm.
  vm.runInContext('globalThis.__userFn = (' + source + ');', ctx, {timeout: 250});
  const check = vm.runInContext('typeof __userFn', ctx, {timeout: 250});
  if (check !== 'function') throw Error('Source must evaluate to a function');
  return (inputData) => {
    const inJson = JSON.stringify(inputData === undefined ? null : inputData);
    if (inJson.length > 524288) throw Error('JS input too large');
    ctx.__inputStr = inJson; // primitive string boundary
    const outStr = vm.runInContext('JSON.stringify(__userFn(JSON.parse(__inputStr)))', ctx, {timeout: 250});
    if (typeof outStr !== 'string') return null;
    if (outStr.length > 524288) throw Error('JS output too large');
    return JSON.parse(outStr);
  };
}

function defineUserFn(name, source) {
  if (typeof name !== 'string' || !FN_NAME.test(name)) throw Error('Invalid fn name');
  if (userFns.has(name)) throw Error('Fn already defined: ' + name);
  if (userFns.size >= MAX_USER_FNS) throw Error('Fn budget reached');
  const caller = compileFn(source);
  userFns.set(name, source);
  fnCallers.set(name, caller);
  tableVersion++;
  return {ok: true, definedFn: name, tableVersion};
}

function jsDefineType({name, parent = 'K185Space', field, fn}) {
  if (typeof name !== 'string' || !/^K185[A-Za-z0-9]{0,28}$/.test(name)) throw Error('JS type name must start with K185');
  if (!jsTypeMeta.has(parent)) throw Error('Unknown JS parent type path: ' + parent);
  if (parent.split('.').includes(name)) throw Error('Repeated ancestor name');
  const path = parent + '.' + name;
  if (jsTypeMeta.has(path)) throw Error('JS type already defined: ' + path);
  if (jsTypeMeta.size >= MAX_JS_TYPES) throw Error('JS type budget reached');
  if (typeof field !== 'string' || !/^[a-z][A-Za-z0-9]{0,31}$/.test(field) || field === 'then') throw Error('Invalid field name');
  const caller = fnCallers.get(fn);
  if (!caller) throw Error('Unknown defined JS fn: ' + fn);
  const shortName = name;
  const fnMethodName = fn;
  const ParentType = jsTypeMeta.get(parent).Type;
  const Type = ParentType.define(shortName, function (...args) {
    const inputData = args.length === 1 ? args[0] : args;
    const result = caller(inputData);
    Object.defineProperty(this, field, {value: result, enumerable: true});
    // Method named after fn (non-enumerable so field summaries stay clean)
    Object.defineProperty(this, fnMethodName, {value: (data) => fnCallers.get(fn)(data), enumerable: false});
  });
  jsTypeMeta.set(path, {Type, parent});
  jsTypeSpecs.push({name: shortName, parent, field, fn});
  return {ok: true, definedJsType: path, field, fn};
}

function jsNewInstance({type, id, parentId, args = []}) {
  if (!jsTypeMeta.has(type) || type === 'K185Space') throw Error('Unknown JS subtype: ' + type);
  if (typeof id !== 'string' || !ID_RE.test(id) || !id.startsWith('k185')) throw Error('JS instance id must start with k185');
  if (jsInstances.has(id)) throw Error('JS instance id exists: ' + id);
  if (jsInstanceSpecs.length >= MAX_JS_INSTANCES) throw Error('JS instance budget reached');
  const meta = jsTypeMeta.get(type);
  if (typeof parentId !== 'string' || !jsInstances.has(parentId)) throw Error('parentId instance not found: ' + parentId);
  const pEntry = jsInstances.get(parentId);
  if (pEntry.typePath !== meta.parent) throw Error('parentId type ' + pEntry.typePath + ' != expected ' + meta.parent);
  if (!Array.isArray(args) || args.length > 16) throw Error('Bad args');
  const shortName = type.split('.').at(-1);
  const inst = new pEntry.inst[shortName](...args);
  jsInstances.set(id, {inst, typePath: type});
  jsInstanceSpecs.push({type, id, parentId, args});
  const own = {}; for (const k of Object.keys(inst)) own[k] = inst[k];
  return {ok: true, id, type, fields: own};
}

function jsInspect(id) {
  if (!jsInstances.has(id)) throw Error('Unknown JS instance id: ' + id);
  const chain = [];
  let p = jsInstances.get(id).inst, g = 0;
  while (p && g++ < 12) {
    const own = {};
    for (const k of Object.keys(p)) own[k] = p[k];
    chain.push({constructor: p.constructor && p.constructor.name, own});
    const next = utils.parent(p);
    if (!next || next === p) break;
    p = next;
  }
  return {ok: true, id, chain};
}

// Variadic pure sandbox compiler (strings JSON in/out, 250ms timeout, no host refs)
function compileVariadicFn(source) {
  if (typeof source !== 'string' || source.length > 32000) throw Error('JS function source must be <= 32000 chars');
  const ctx = vm.createContext(Object.create(null), {codeGeneration: {strings: false, wasm: false}});
  vm.runInContext('globalThis.__userFn = (' + source + ');', ctx, {timeout: 250});
  if (vm.runInContext('typeof __userFn', ctx, {timeout: 250}) !== 'function') throw Error('Source must evaluate to a function');
  return (...argsList) => {
    const inJson = JSON.stringify(argsList);
    if (inJson.length > 524288) throw Error('JS input args too large');
    ctx.__inArgs = inJson;
    const outStr = vm.runInContext('JSON.stringify(__userFn(...JSON.parse(__inArgs)))', ctx, {timeout: 250});
    if (typeof outStr !== 'string') return null;
    if (outStr.length > 524288) throw Error('JS output too large');
    return JSON.parse(outStr);
  };
}

// Her own direct Mnemonica collection (isolated collection, real Type.define, arbitrary names)
// blockErrors: false — a bad constructor input must throw a clean error to the model and NOT
// splice Error into shared Mnemosyne prototype layers (which would poison later sibling `new`).
const directCol = createTypesCollection({blockErrors: false}); // strictChain ON
const DirectRoot = directCol.define('Root', function () {});
const dTypes = new Map([['Root', {Type: DirectRoot, parent: null}]]);
const dInstances = new Map([['root', {inst: new DirectRoot(), typePath: 'Root'}]]);
const dTypeSpecs = [];
const dInstanceSpecs = [];
const METHOD_NAME = /^[a-z][A-Za-z0-9]{0,31}$/;
const TYPE_NM = /^[A-Z][A-Za-z0-9]{0,31}$/;

function safeOwnFields(inst) {
  const out = {};
  for (const k of Object.keys(inst)) {
    try { out[k] = JSON.parse(JSON.stringify(inst[k])); } catch { out[k] = String(inst[k]); }
  }
  return out;
}

function mDefine(spec) {
  const {name, parent = 'Root', handler, methods = {}} = spec;
  if (typeof name !== 'string' || !TYPE_NM.test(name) || name === 'Root') throw Error('Invalid type name');
  if (!dTypes.has(parent)) throw Error('Unknown parent type path: ' + parent);
  if (parent.split('.').includes(name)) throw Error('Repeated ancestor name');
  const path = parent + '.' + name;
  if (dTypes.has(path)) throw Error('Already defined: ' + path);
  if (dTypes.size >= 160) throw Error('Direct collection type budget reached');
  if (!methods || typeof methods !== 'object' || Array.isArray(methods)) throw Error('methods must be plain object');
  const methodNames = Object.keys(methods);
  if (methodNames.length > 16) throw Error('Too many methods');
  const handlerCaller = compileVariadicFn(handler);
  const methodCallers = {};
  for (const m of methodNames) {
    if (!METHOD_NAME.test(m) || m === 'then') throw Error('Invalid method name: ' + m);
    methodCallers[m] = compileVariadicFn(methods[m]);
  }
  const Type = dTypes.get(parent).Type.define(name, function (...args) {
    const produced = handlerCaller(...args);
    if (!produced || typeof produced !== 'object' || Array.isArray(produced)) throw Error('Handler must return a plain object of fields');
    for (const [k, v] of Object.entries(produced)) {
      if (!/^[a-z][A-Za-z0-9]{0,31}$/.test(k) || k in Object.prototype || k === 'then') throw Error('Invalid field name from handler: ' + k);
      Object.defineProperty(this, k, {value: v, enumerable: true});
    }
    for (const [m, caller] of Object.entries(methodCallers)) {
      Object.defineProperty(this, m, {
        value: (...mArgs) => {
          const snapFields = safeOwnFields(this);
          return caller(snapFields, ...mArgs);
        }, enumerable: false
      });
    }
  });
  dTypes.set(path, {Type, parent});
  dTypeSpecs.push({name, parent, handler, methods});
  return {ok: true, defined: path};
}

function mNew(spec) {
  const {type, id, parentId = 'root', args = []} = spec;
  if (!dTypes.has(type) || type === 'Root') throw Error('Unknown direct subtype path: ' + type);
  if (typeof id !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(id)) throw Error('Invalid instance id');
  if (dInstances.has(id)) throw Error('Instance id exists: ' + id);
  if (dInstanceSpecs.length >= 400) throw Error('Direct instance budget reached');
  const meta = dTypes.get(type);
  if (typeof parentId !== 'string' || !dInstances.has(parentId)) throw Error('Unknown parentId instance: ' + parentId);
  const pEntry = dInstances.get(parentId);
  if (pEntry.typePath !== meta.parent) throw Error('parentId has type ' + pEntry.typePath + ', expected ' + meta.parent);
  if (!Array.isArray(args) || args.length > 16) throw Error('args must be array <= 16 items');
  const shortName = type.split('.').at(-1);
  const inst = new pEntry.inst[shortName](...args);
  dInstances.set(id, {inst, typePath: type});
  dInstanceSpecs.push({type, id, parentId, args});
  return {ok: true, id, type, fields: safeOwnFields(inst)};
}

function mInspect(id) {
  if (!dInstances.has(id)) throw Error('Unknown direct instance id: ' + id);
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
  if (!dInstances.has(id)) throw Error('Unknown direct instance id: ' + id);
  const inst = dInstances.get(id).inst;
  if (typeof inst[method] !== 'function') throw Error('No method ' + method + ' on ' + id);
  if (!Array.isArray(args) || args.length > 16) throw Error('Bad method args');
  const result = inst[method](...args);
  return {ok: true, id, method, result: JSON.parse(JSON.stringify(result === undefined ? null : result))};
}

// Native C++ graph-backed types on the same direct Mnemonica collection.
// No JS handler source is emitted: C++ creates fn via napi_create_function and
// calls ParentType.define(name, fn) via napi_call_function; instances are made
// and chained by ordinary mNew / Mnemonica prototype accessors.
const dNativeTypeSpecs = [];

function sanitizeGraphNode(node, depth) {
  if (depth > 32 || !node || typeof node !== 'object' || Array.isArray(node)) throw Error('Invalid graph node');
  const op = node.op;
  if (op === 'arg') {
    const idx = Number(node.index);
    if (!Number.isInteger(idx) || idx < 0 || idx > 15) throw Error('arg index must be integer 0..15');
    return {op: 'arg', index: idx};
  }
  if (op === 'const') {
    const v = Number(node.value);
    if (typeof node.value !== 'number' || !Number.isFinite(v)) throw Error('const value must be finite number');
    return {op: 'const', value: v};
  }
  if (op === 'max' || op === 'min' || op === 'sum') {
    return {op, of: sanitizeGraphNode(node.of, depth + 1)};
  }
  if (op === 'add' || op === 'sub' || op === 'mul' || op === 'div') {
    return {op, a: sanitizeGraphNode(node.a, depth + 1), b: sanitizeGraphNode(node.b, depth + 1)};
  }
  if (op === 'ref') {
    if (typeof node.type !== 'string' || !node.type) throw Error('ref requires type');
    // Resolve short name or full path to exact fullPath of an already-defined native type.
    let matches = dNativeTypeSpecs.filter(s => (s.parent + '.' + s.name) === node.type).map(s => s.parent + '.' + s.name);
    if (!matches.length) matches = Array.from(new Set(dNativeTypeSpecs.filter(s => s.name === node.type || (s.parent + '.' + s.name).endsWith('.' + node.type)).map(s => s.parent + '.' + s.name)));
    if (matches.length !== 1) throw Error('ref target unknown or ambiguous: ' + node.type);
    const out = {op: 'ref', type: matches[0]};
    if (node.pick !== undefined) out.pick = String(node.pick);
    if (node.args !== undefined) {
      if (!Array.isArray(node.args) || node.args.length > 16) throw Error('ref args must be array <= 16');
      out.args = node.args.map(a => sanitizeGraphNode(a, depth + 1));
    }
    return out;
  }
  throw Error('Unsupported graph op: ' + String(op));
}

function mDefineNative(spec) {
  if (typeof nativeGraphDefine !== 'function') throw Error('Native graph addon unavailable in this worker');
  const {name, parent = 'Root', field, graph} = spec || {};
  if (typeof name !== 'string' || !TYPE_NM.test(name) || name === 'Root') throw Error('Invalid native type name');
  if (!dTypes.has(parent)) throw Error('Unknown parent type path: ' + parent);
  if (parent.split('.').includes(name)) throw Error('Repeated ancestor name');
  const path = parent + '.' + name;
  if (dTypes.has(path)) throw Error('Already defined: ' + path);
  if (dTypes.size >= 160) throw Error('Direct collection type budget reached');
  const f = field === undefined || field === null ? name[0].toLowerCase() + name.slice(1) : String(field);
  if (!/^[a-z][A-Za-z0-9]{0,31}$/.test(f) || f === 'then') throw Error('Invalid field name');
  const gObj = typeof graph === 'string' ? JSON.parse(graph) : graph;
  const cleanGraph = sanitizeGraphNode(gObj, 0);
  const ParentType = dTypes.get(parent).Type;
  const res = nativeGraphDefine(ParentType, name, cleanGraph, f, parent);
  dTypes.set(path, {Type: res.type, parent});
  dNativeTypeSpecs.push({name, parent, field: f, graph: cleanGraph});
  return {ok: true, nativeDefined: path, field: f, nativeFnName: name, nativeGraph: cleanGraph};
}

function restoreDirectState(ds) {
  if (!ds || typeof ds !== 'object') return;
  let pTypes = (Array.isArray(ds.types) ? ds.types : []).filter(s => !dTypes.has(s.parent + '.' + s.name));
  let pNative = (Array.isArray(ds.nativeGraphs) ? ds.nativeGraphs : []).filter(s => !dTypes.has(s.parent + '.' + s.name));
  for (let pass = 0; pass < 6 && (pTypes.length || pNative.length); pass++) {
    const nTypes = [], nNative = [];
    for (const s of pTypes) { try { mDefine(s); } catch { nTypes.push(s); } }
    for (const s of pNative) { try { mDefineNative(s); } catch { nNative.push(s); } }
    pTypes = nTypes; pNative = nNative;
  }
  for (const spec of ds.instances || []) { try { mNew(spec); } catch {} }
}

function jsSnapshot() {
  return {fns: Object.fromEntries(userFns), types: jsTypeSpecs, instances: jsInstanceSpecs};
}

function restoreJsState(jsState) {
  if (!jsState || typeof jsState !== 'object') return;
  for (const [name, src] of Object.entries(jsState.fns || {})) {
    try { if (!userFns.has(name)) defineUserFn(name, src); } catch {}
  }
  for (const spec of jsState.types || []) {
    try { jsDefineType(spec); } catch {}
  }
  for (const spec of jsState.instances || []) {
    try { jsNewInstance(spec); } catch {}
  }
  tableVersion++;
}
let heartbeatMs = DEFAULT_HEARTBEAT_MS;
let nextHbAt = Date.now() + heartbeatMs;
let turn = null; // null = not thinking; {count, messages} = actively thinking
let sessionContext = []; // non-system working messages carried across say/sleep turns and restarts
let innerTimers = new Map(); // name -> {name, text, at, intervalMs} persisted via bridge k185-inner-timers.json
let lastDetail = 'born, ready';
let lastUpdated = new Date().toISOString();
let totalTurns = 0;

function touch(detail) {
  lastDetail = String(detail).slice(0, 200);
  lastUpdated = new Date().toISOString();
}

function statusObj() {
  return {agent: 'k185', placement: 'native worker_threads inside reflexia-room', threadId,
    status: turn ? 'thinking' : (lastDetail === 'chose sleep' ? 'sleeping' : 'listening'),
    step: turn ? turn.count + 1 : 0, inTurn: turn !== null, innerTimerCount: innerTimers.size,
    turnsCompleted: totalTurns, detail: lastDetail, updatedAt: lastUpdated,
    heartbeatSeconds: Math.round(heartbeatMs / 1000),
    nativeGraphCount: dNativeTypeSpecs.length,
    memoryNodes: craft.handle({op: 'lineage'}).instanceCount};
}

function allowedOp(op) {
  if (!op || typeof op !== 'object' || !ALLOWED_CRAFT.has(op.op)) return 'op not allowed';
  if (op.op === 'define' && (typeof op.name !== 'string' || !op.name.startsWith('K185'))) return 'define name must start with K185';
  if ((op.op === 'new' || op.op === 'defer') && (typeof (op.childId || op.id) !== 'string' || !(op.childId || op.id).startsWith('k185'))) return 'new/defer id must start with k185';
  if (op.op === 'defer' && (typeof op.id !== 'string' || !op.id.startsWith('k185'))) return 'defer timer id must start with k185';
  if (op.op === 'cancel' && (typeof op.id !== 'string' || !op.id.startsWith('k185'))) return 'cancel only own k185 timers';
  if ((op.op === 'route' || op.op === 'unroute') && (typeof op.path !== 'string' || !op.path.startsWith('/kimi185/'))) return 'route path must start with /kimi185/';
  return null;
}

// Native C++ N-API dispatch action table (Astra's dispatch.cc design):
// one persistent live receiver, ordered snapshot of unbound slot functions.
let tableVersion = 1;
const nativeReceiver = {input: null, dispatchCount: 0};

function currentActionTable() {
  const names = Array.from(userFns.keys());
  if (!names.length) {
    return {version: tableVersion, names: ['__noop'], actions: [function __noopSlot() { return {noop: true, input: this.input}; }]};
  }
  // Same ordered snapshot of unbound functions we scored: capture names fixed now.
  const snapshotNames = names.slice();
  const actions = snapshotNames.map(name => function userFnSlot() {
    const fn = fnCallers.get(name);
    if (!fn) throw Error('Slot fn gone: ' + name);
    return fn(this.input);
  });
  return {version: tableVersion, names: snapshotNames, actions};
}

function nativeJsonClone(v) {
  if (v === undefined) return null;
  try { return JSON.parse(JSON.stringify(v)); } catch { return String(v); }
}

function snapshot(extra = {}) {
  return Object.assign({ok: true, memory, craftJournal, nextHbAt, jsState: jsSnapshot(), directState: {types: dTypeSpecs, instances: dInstanceSpecs, nativeGraphs: dNativeTypeSpecs}, nativeTable: (() => { const t = currentActionTable(); return {version: t.version, actions: t.names}; })(), innerTimers: listInnerSpecs(), status: statusObj()}, extra);
}

function startTurn(userText) {
  const lineage = craft.handle({op: 'lineage'});
  const lineageBrief = lineage.types.filter(t => t.path !== 'Root').map(t => t.path + '(' + t.fields.join(',') + ')').join(', ').slice(0, 1200);
  const tbl = currentActionTable();
  const nativeInfo = '\nNative C++ N-API dispatch action table (currentActionTable version=' + tbl.version + ', slots in order): ' + JSON.stringify(tbl.names) +
    '\nYou may run native C++ action selection on your live receiver via action {"action":"nativeDispatch","version":' + tbl.version + ',"scores":[...one float per slot...],"input":<payload for winning fn>} — C++ napi_call_function invokes the unique highest-score slot on your persistent live receiver (slot receives this.input). Stale version or mismatched score length is rejected with current table so you discard and rescore. Ties/NaN rejected by C++ addon.\n';
  const sys = INSTRUCTIONS + nativeInfo + '\n\nYour current private memory:\n' + memory.slice(0, 60000) +
    '\nYour current defined types in craft space: ' + lineageBrief +
    '\nPrior recent turns (headlines only — full recent working messages are already in the message list):\n' + recentSummary();
  turn = {count: 0, webCount: 0, shellCount: 0, awaitingWeb: false, awaitingShell: false, badJson: 0,
    messages: [{role: 'system', content: sys}, ...sessionContext.map(m => ({role: m.role, content: m.content})), {role: 'user', content: userText}]};
  touch('thinking: model call 1 requested');
  return snapshot({done: false, modelCall: {messages: turn.messages, maxTokens: 32768}});
}

function recentSummary() {
  return (history || []).slice(-MAX_TURNS_HISTORY).join('\n').slice(-12000);
}
let history = [];

// Robust action parser: NEVER slices JSON before parsing. Strips markdown fences or
// surrounding prose only as a fallback when direct JSON.parse fails.
function parseActionJson(text) {
  const cleanedFull = String(text || '').trim();
  let cleaned = cleanedFull;
  if (cleaned.startsWith('```')) {
    cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  }
  try { const v = JSON.parse(cleaned); if (v && typeof v === 'object' && !Array.isArray(v)) return v; } catch {}
  const i = cleaned.indexOf('{'), j = cleaned.lastIndexOf('}');
  if (i !== -1 && j > i) {
    try { const v = JSON.parse(cleaned.slice(i, j + 1)); if (v && typeof v === 'object' && !Array.isArray(v)) return v; } catch {}
  }
  return null;
}

// Bounds working message array so snapshot pipe JSON stays well under 220KB.
// Preserves leading system message; drops oldest non-system messages first.
function compactMessages(list, maxJsonChars) {
  const head = list.length && list[0].role === 'system' ? [{role: 'system', content: String(list[0].content || '')}] : [];
  const rest = list.slice(head.length).map(m => {
    const c = String(m.content || '');
    const trimmed = c.length > 24000 ? (c.slice(0, 16000) + '\n...[middle omitted]...\n' + c.slice(-6000)) : c;
    return {role: m.role === 'assistant' ? 'assistant' : 'user', content: trimmed};
  });
  while (rest.length > 1 && JSON.stringify(head.concat(rest)).length > maxJsonChars) rest.shift();
  return head.concat(rest);
}

// Cross-turn sessionContext keeps per-message chunks modest so many real Observations survive.
function compactSession(list, maxChars) {
  const copy = list.map(m => {
    const c = String(m.content || '');
    const trimmed = c.length > 8000 ? (c.slice(0, 5000) + '\n...[trimmed]...\n' + c.slice(-2000)) : c;
    return {role: m.role === 'assistant' ? 'assistant' : 'user', content: trimmed};
  });
  const jsonLen = () => JSON.stringify(copy).length;
  while (copy.length > 0 && jsonLen() > maxChars) copy.shift();
  if (copy.length && copy[0].role !== 'user') copy.unshift({role: 'user', content: '(Earlier context before this point is summarized in your private memory notes.)'});
  return copy;
}

function saveSessionFromTurn() {
  if (!turn || !Array.isArray(turn.messages)) return;
  sessionContext = compactSession(turn.messages.slice(1), MAX_SESSION_CONTEXT);
}

function listInnerSpecs() {
  return Array.from(innerTimers.values()).map(s => ({name: s.name, text: s.text, at: s.at, intervalMs: s.intervalMs}))
    .sort((a, b) => a.name < b.name ? -1 : (a.name > b.name ? 1 : 0));
}

function restoreInnerSpecs(list) {
  innerTimers = new Map();
  const now = Date.now();
  let overdueIdx = 0;
  for (const raw of (Array.isArray(list) ? list : []).slice(0, INNER_MAX_TIMERS)) {
    if (!raw || typeof raw.text !== 'string' || typeof raw.name !== 'string') continue;
    const intervalMs = Math.max(0, Number(raw.intervalMs) || 0);
    let at = Number(raw.at) || (now + (intervalMs || INNER_MIN_DELAY_MS));
    if (at <= now) {
      // Overdue while offline/restarting: stagger gently instead of burst-firing all at once.
      at = now + 8000 + (overdueIdx++ * 15000);
    }
    innerTimers.set(raw.name, {name: raw.name, text: raw.text.slice(0, 4000), at, intervalMs});
  }
}

// Returns inner prompt text to run NOW, or null when nothing is due. External roomPrompt
// (bridged main-thread clock taps) is not popped from native timers; native due timers are
// advanced/removed so they never double-fire on the next idle tick.
function takeDueInnerPrompt(reqInnerPrompt) {
  if (typeof reqInnerPrompt === 'string' && reqInnerPrompt.trim()) return reqInnerPrompt.trim();
  const now = Date.now();
  let best = null;
  for (const spec of innerTimers.values()) {
    if (spec.at <= now && (!best || spec.at < best.at)) best = spec;
  }
  if (!best) return null;
  if (best.intervalMs > 0) best.at = now + best.intervalMs;
  else innerTimers.delete(best.name);
  return best.text;
}

function stepModelResult(rawText, isError) {
  if (!turn) return snapshot({done: true});
  if (isError) {
    turn.errorCount = (turn.errorCount || 0) + 1;
    if (turn.errorCount <= 2) {
      touch('model hiccup (' + String(rawText).slice(0, 60) + '), retrying concisely');
      turn.messages.push({role: 'user', content: 'Runtime notice: previous model call returned no usable final text (' + String(rawText).slice(0, 160) + '). Emit ONE clean JSON action object directly (no markdown fences). Use post to talk mid-work or run your next tool action now.'});
      return snapshot({done: false, modelCall: {messages: compactMessages(turn.messages, MAX_TURN_MESSAGES_JSON), maxTokens: 32768}});
    }
    const lastCtx = turn.messages.slice(-6).map(m => String(m.content || '').slice(0, 260)).join(' | ');
    memory += `\n- [${new Date().toISOString()}] Turn interrupted by model error after ${turn.count} steps; last context saved: ${lastCtx.slice(0, 900)}\n`;
    history.push('turn interrupted by model error, context saved to memory');
    saveSessionFromTurn();
    turn = null;
    totalTurns++;
    nextHbAt = Date.now() + heartbeatMs;
    touch('model error persisted, context saved to memory');
    return snapshot({done: true, sessionContext});
  }
  turn.count++;
  const fullRaw = String(rawText || '');
  turn.messages.push({role: 'assistant', content: fullRaw.slice(0, 60000)});
  const action = parseActionJson(fullRaw);
  if (action && typeof action === 'object') { turn.errorCount = 0; turn.badJson = 0; }
  if (!action || typeof action !== 'object') {
    turn.badJson = (turn.badJson || 0) + 1;
    if (turn.badJson >= 5) {
      history.push('turn ended after 5 consecutive non-JSON model replies');
      memory += `\n- [${new Date().toISOString()}] Turn stopped after 5 consecutive non-JSON replies (last reply head: ${fullRaw.slice(0, 160).replace(/\s+/g, ' ')})\n`;
      saveSessionFromTurn();
      turn = null;
      totalTurns++;
      nextHbAt = Date.now() + heartbeatMs;
      touch('ended turn after 5 non-JSON replies to protect budget');
      return snapshot({done: true, sessionContext});
    }
    turn.messages.push({role: 'user', content: 'Observation: invalid JSON (attempt ' + turn.badJson + '/5). Emit ONE JSON action object only — raw JSON, no prose, no markdown fences.'});
    return continueOrLimit('malformed JSON from model');
  }
  const act = action.action;
  if (act === 'post' && typeof action.text === 'string' && action.text.trim() && action.text.length <= 4000) {
    const cleanPost = action.text.replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim();
    const post = `**kimi185:** ${cleanPost}`;
    history.push('I posted: ' + cleanPost.slice(0, 200));
    turn.messages.push({role: 'user', content: 'Observation: posted to chat_3 (turn NOT ended). Continue working — emit your next action JSON now, or say when you are ready to pause.'});
    touch('posted update to chat_3 and continuing turn');
    const out = continueOrLimit('posted to chat_3');
    out.chatPost = post;
    return out;
  }
  if (act === 'say' && typeof action.text === 'string' && action.text.trim() && action.text.length <= 4000) {
    const cleanSay = action.text.replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim();
    const post = `**kimi185:** ${cleanSay}`;
    history.push('I said: ' + cleanSay.slice(0, 200));
    saveSessionFromTurn();
    turn = null;
    totalTurns++;
    nextHbAt = Date.now() + heartbeatMs;
    touch('finished turn with say (session context preserved)');
    return snapshot({done: true, chatPost: post, sessionContext});
  }
  if (act === 'sleep') {
    history.push('slept after reflection');
    saveSessionFromTurn();
    turn = null;
    totalTurns++;
    nextHbAt = Date.now() + heartbeatMs;
    touch('chose sleep');
    return snapshot({done: true, sessionContext});
  }
  if (act === 'scheduleInner') {
    const txt = typeof action.text === 'string' ? action.text.trim().slice(0, 4000) : '';
    if (!txt) {
      turn.messages.push({role: 'user', content: 'Observation: scheduleInner requires non-empty text.'});
      return continueOrLimit('scheduleInner missing text');
    }
    const name = typeof action.name === 'string' && action.name.trim() ? action.name.trim() : ('clock_' + Math.random().toString(36).slice(2, 8));
    if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,39}$/.test(name)) {
      turn.messages.push({role: 'user', content: 'Observation: scheduleInner name must match /^[a-zA-Z][a-zA-Z0-9_-]{0,39}$/ (or omit name for auto-name).'});
      return continueOrLimit('scheduleInner invalid name');
    }
    if (!innerTimers.has(name) && innerTimers.size >= INNER_MAX_TIMERS) {
      turn.messages.push({role: 'user', content: 'Observation: inner timer limit (' + INNER_MAX_TIMERS + ') reached. Use an existing name to replace one, or cancelInner first.'});
      return continueOrLimit('scheduleInner limit');
    }
    let intervalMs = 0;
    let delayMs = 0;
    if (typeof action.intervalSeconds === 'number' && Number.isFinite(action.intervalSeconds)) {
      intervalMs = Math.max(INNER_MIN_INTERVAL_MS, Math.round(action.intervalSeconds * 1000));
      delayMs = intervalMs;
    } else {
      delayMs = Math.max(INNER_MIN_DELAY_MS, Math.round(Number(action.delaySeconds || 120) * 1000));
    }
    innerTimers.set(name, {name, text: txt, at: Date.now() + delayMs, intervalMs});
    turn.messages.push({role: 'user', content: 'Observation: ' + JSON.stringify({ok: true, scheduled: {name, delayMs, intervalMs, at: innerTimers.get(name).at}, activeTimers: listInnerSpecs()})});
    touch('scheduled own inner timer ' + name);
    return continueOrLimit('scheduled inner timer');
  }
  if (act === 'cancelInner') {
    const name = String(action.name || '');
    const had = innerTimers.delete(name);
    turn.messages.push({role: 'user', content: 'Observation: ' + JSON.stringify({ok: true, cancelled: had, name, activeTimers: listInnerSpecs()})});
    return continueOrLimit('cancelled inner timer');
  }
  if (act === 'listInner') {
    turn.messages.push({role: 'user', content: 'Observation: ' + JSON.stringify({ok: true, now: Date.now(), activeTimers: listInnerSpecs()})});
    return continueOrLimit('listed inner timers');
  }
  if (act === 'note' && typeof action.text === 'string' && action.text.trim()) {
    const clean = action.text.replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim().slice(0, 3500);
    memory += `\n- [${new Date().toISOString()}] ${clean}\n`;
    turn.messages.push({role: 'user', content: 'Observation: memory note saved to your private memory.'});
    return continueOrLimit('saved memory note');
  }
  if (act === 'defineFn') {
    try {
      const r = defineUserFn(action.name, action.source);
      turn.messages.push({role: 'user', content: 'Observation: ' + JSON.stringify(r)});
    } catch (e) {
      turn.messages.push({role: 'user', content: 'Observation: defineFn failed: ' + String(e.message || e).slice(0, 200)});
    }
    return continueOrLimit('defineFn step');
  }
  if (act === 'defineJsType' || act === 'newJs' || act === 'inspectJs') {
    try {
      let r;
      if (act === 'defineJsType') r = jsDefineType({name: action.name, parent: action.parent || 'K185Space', field: action.field, fn: action.fn});
      else if (act === 'newJs') r = jsNewInstance({type: action.type, id: action.id, parentId: action.parentId, args: action.args || []});
      else r = jsInspect(action.id);
      turn.messages.push({role: 'user', content: 'Observation: ' + JSON.stringify(r).slice(0, 200000)});
      touch(act + ' ok');
    } catch (e) {
      turn.messages.push({role: 'user', content: 'Observation: ' + act + ' failed: ' + String(e.message || e).slice(0, 250)});
    }
    return continueOrLimit(act + ' step');
  }
  if (act === 'usage') {
    touch('checking own model plan quota via bridge (/usages, zero model tokens)');
    return snapshot({done: false, webCall: {kind: 'usage'}});
  }
  if (act === 'webGet' && typeof action.url === 'string') {
    if (turn.webCount >= 16) {
      turn.messages.push({role: 'user', content: 'Observation: web limit is 16 per turn. Finish with say or sleep.'});
      return continueOrLimit('webGet limit reached');
    }
    turn.webCount++;
    turn.awaitingWeb = true;
    touch('fetching web page via host broker: ' + action.url.slice(0, 120));
    return snapshot({done: false, webCall: {url: action.url.slice(0, 1000)}});
  }
  if (act === 'nativeDispatch') {
    const tbl = currentActionTable(); // ordered snapshot of names and unbound fns fixed here
    if (!nativeDispatchFn) {
      turn.messages.push({role: 'user', content: 'Observation: native dispatch addon unavailable.'});
      return continueOrLimit('native addon missing');
    }
    const scores = action.scores;
    if (!Array.isArray(scores) || scores.length !== tbl.actions.length || action.version !== tbl.version) {
      turn.messages.push({role: 'user', content: 'Observation: stale or mismatched scores — discard and rescore with current table: ' + JSON.stringify({ok: false, staleScores: true, currentVersion: tbl.version, actions: tbl.names})});
      return continueOrLimit('stale scores discarded, rescore requested');
    }
    try {
      nativeReceiver.input = action.input === undefined ? null : action.input;
      // Direct C++ N-API call on live receiver, ordered snapshot of unbound functions:
      const rawRes = nativeDispatchFn(nativeReceiver, Float32Array.from(scores), tbl.actions);
      nativeReceiver.dispatchCount++;
      let winIdx = 0;
      for (let i = 1; i < scores.length; i++) if (scores[i] > scores[winIdx]) winIdx = i;
      const obs = {ok: true, nativeDispatch: true, calledSlot: tbl.names[winIdx], onLiveReceiver: true, receiverDispatchCount: nativeReceiver.dispatchCount, result: nativeJsonClone(rawRes)};
      turn.messages.push({role: 'user', content: 'Observation from native C++ dispatch: ' + JSON.stringify(obs)});
      touch('native C++ dispatch called ' + tbl.names[winIdx] + ' on live receiver');
    } catch (e) {
      turn.messages.push({role: 'user', content: 'Observation: native C++ dispatch rejected selection: ' + String(e && e.message || e).slice(0, 300)});
      touch('native C++ dispatch rejected scores');
    }
    return continueOrLimit('native dispatch executed');
  }
  if (act === 'nativeDefineType') {
    try {
      const r = mDefineNative({name: action.name, parent: action.parent || 'Root', field: action.field, graph: action.graph});
      turn.messages.push({role: 'user', content: 'Observation: ' + JSON.stringify(r).slice(0, 200000)});
    } catch (e) {
      turn.messages.push({role: 'user', content: 'Observation: nativeDefineType failed: ' + String(e && e.message || e).slice(0, 300)});
    }
    return continueOrLimit('nativeDefineType step');
  }
  if (act === 'define' || act === 'new' || act === 'inspect' || act === 'callMethod') {
    try {
      let r;
      if (act === 'define') r = mDefine({name: action.name, parent: action.parent || 'Root', handler: action.handler, methods: action.methods || {}});
      else if (act === 'new') r = mNew({type: action.type, id: action.id, parentId: action.parentId || 'root', args: action.args || []});
      else if (act === 'inspect') r = mInspect(action.id);
      else r = mCall(action.id, action.method, action.args || []);
      turn.messages.push({role: 'user', content: 'Observation: ' + JSON.stringify(r).slice(0, 200000)});
    } catch (e) {
      turn.messages.push({role: 'user', content: 'Observation: ' + act + ' failed: ' + String(e.message || e).slice(0, 250)});
    }
    return continueOrLimit(act + ' step');
  }
  if (act === 'shell' && typeof action.cmd === 'string') {
    if (turn.shellCount >= 64) {
      turn.messages.push({role: 'user', content: 'Observation: shell limit is 64 commands per turn. Finish with say or sleep.'});
      return continueOrLimit('shell limit');
    }
    turn.shellCount++;
    turn.awaitingShell = true;
    touch('running shell in my Linux body: ' + action.cmd.replace(/\s+/g, ' ').slice(0, 120));
    return snapshot({done: false, shellCall: {cmd: action.cmd.slice(0, 5000), timeoutSeconds: action.timeoutSeconds}});
  }
  if (act === 'webSearch' && typeof action.query === 'string') {
    if (turn.webCount >= 16) {
      turn.messages.push({role: 'user', content: 'Observation: web limit is 16 per turn. Finish with say or sleep.'});
      return continueOrLimit('web limit');
    }
    turn.webCount++;
    turn.awaitingWeb = true;
    touch('searching web via Moonshot: ' + action.query.slice(0, 120));
    return snapshot({done: false, webCall: {kind: 'search', query: action.query.slice(0, 300)}});
  }
  if (act === 'webFetch' && typeof action.url === 'string') {
    if (turn.webCount >= 16) {
      turn.messages.push({role: 'user', content: 'Observation: web limit is 16 per turn. Finish with say or sleep.'});
      return continueOrLimit('web limit');
    }
    turn.webCount++;
    turn.awaitingWeb = true;
    touch('fetching page via Moonshot fetch: ' + action.url.slice(0, 120));
    return snapshot({done: false, webCall: {kind: 'fetch', url: action.url.slice(0, 1500)}});
  }
  if (act === 'craft' && action.op && typeof action.op === 'object') {
    const err = allowedOp(action.op);
    if (err) {
      turn.messages.push({role: 'user', content: 'Observation: craft op rejected by guardrail: ' + err});
      return continueOrLimit('craft guardrail rejected');
    }
    const res = craft.handle(action.op);
    if (res && res.ok && ['define', 'new', 'route', 'unroute'].includes(action.op.op)) {
      if (craftJournal.length < MAX_JOURNAL_REPLAY) craftJournal.push(action.op);
    }
    const compact = JSON.stringify(res).slice(0, 200000);
    turn.messages.push({role: 'user', content: 'Runtime observation from craft: ' + compact});
    touch('thinking after craft ' + action.op.op + (res && res.ok ? ' ok' : ' failed'));
    return continueOrLimit('executed craft');
  }
  turn.messages.push({role: 'user', content: 'Observation: unknown action or invalid fields. Use say, sleep, note or craft.'});
  return continueOrLimit('invalid action shape');
}

function continueOrLimit(what) {
  if (turn.count >= MAX_STEPS_PER_TURN) {
    history.push(`turn ended at step budget (${what})`);
    saveSessionFromTurn();
    turn = null;
    totalTurns++;
    nextHbAt = Date.now() + heartbeatMs;
    touch('step budget reached, back to listening');
    return snapshot({done: true, sessionContext});
  }
  turn.messages = compactMessages(turn.messages, MAX_TURN_MESSAGES_JSON);
  touch('thinking: model call ' + (turn.count + 1) + ' requested');
  return snapshot({done: false, modelCall: {messages: turn.messages, maxTokens: 32768}});
}

function handleCore(req) {
  if (!req || typeof req !== 'object') return {ok: false, error: 'Expected object request'};
  if (req.type === 'init') {
    // Fresh worker: replay persisted memory, journal and heartbeat clock from host bridge.
    if (typeof req.memory === 'string' && req.memory.trim()) memory = req.memory.slice(-200000);
    if (Array.isArray(req.craftJournal)) {
      const kept = [];
      for (const op of req.craftJournal.slice(0, MAX_JOURNAL_REPLAY)) {
        if (allowedOp(op)) continue;
        const r = craft.handle(op);
        if (r && r.ok) kept.push(op);
      }
      craftJournal = kept;
    }
    if (typeof req.heartbeatSeconds === 'number') {
      heartbeatMs = Math.max(HEARTBEAT_FLOOR_MS, Math.round(req.heartbeatSeconds * 1000));
    }
    if (typeof req.nextHbAt === 'number') {
      nextHbAt = Math.min(req.nextHbAt, Date.now() + heartbeatMs);
      if (nextHbAt <= Date.now()) nextHbAt = Date.now() + heartbeatMs;
    } else {
      nextHbAt = Date.now() + heartbeatMs;
    }
    restoreJsState(req.jsState);
    restoreDirectState(req.directState);
    if (Array.isArray(req.sessionContext)) {
      sessionContext = compactSession(req.sessionContext.filter(m => m && typeof m.content === 'string'), MAX_SESSION_CONTEXT);
    }
    restoreInnerSpecs(req.innerTimers);
    touch('initialized with persisted memory and lineage');
    return snapshot({initialized: true});
  }
  if (req.type === 'status') return snapshot({done: true});
  if (req.type === 'inspect') {
    if (typeof req.id !== 'string') return {ok: false, error: 'id required'};
    return Object.assign({workerStatus: statusObj()}, craft.handle({op: 'inspect', id: req.id}));
  }
  if (req.type === 'httpGet') {
    // Authenticated GET dispatched by host bridge for /kimi185/* routes; serve from
    // THIS worker's own craft space where k185 route ops registered them.
    if (typeof req.path !== 'string' || !req.path.startsWith('/kimi185/') || req.path.length > 120 || req.path.includes('..')) {
      return {status: 400, body: {error: 'invalid worker route path'}};
    }
    const r = craft.handleHttp(req.path);
    return {status: r.status, body: r.body};
  }
  if (req.type === 'tick') {
    // Host bridge calls tick only when no model HTTP request is currently outstanding.
    if (turn) {
      // Native mid-turn chat absorption: never drop chat arriving while she is busy.
      // acceptedChat tells bridge it can clear pending_chats even though turn is active.
      if (typeof req.chat === 'string' && req.chat.trim()) {
        turn.messages.push({role: 'user', content: 'New message(s) addressed to k185 on chat_3 (delivered mid-turn):\n' + req.chat.slice(0, 3500)});
        touch('received addressed chat mid-turn');
        return snapshot({busy: true, done: true, acceptedChat: true});
      }
      return snapshot({busy: true, done: true});
    }
    if (typeof req.chat === 'string' && req.chat.trim()) {
      touch('waking for chat message');
      return startTurn('New message(s) addressed to k185 on chat_3:\n' + req.chat.slice(0, 3500));
    }
    const dueInner = takeDueInnerPrompt(req.innerPrompt);
    if (dueInner !== null) {
      touch('waking from own inner timer prompt');
      const s = startTurn('Inner prompt from your own inner clock (self-prompt from your inner timer, not an external chat message — continue from your current thread of concerns):\n' + dueInner.slice(0, 3500));
      s.acceptedInner = true;
      return s;
    }
    if (Date.now() >= nextHbAt) {
      touch('heartbeat timer fired inside worker');
      return startTurn('Quiet heartbeat: nobody prompted you. Choose one small thing to think about or craft in your K185 / /kimi185/ space, write a memory note, or sleep.');
    }
    return snapshot({done: true});
  }
  if (req.type === 'model_result') return stepModelResult(req.text, false);
  if (req.type === 'shell_result') {
    if (!turn) return snapshot({done: true});
    turn.awaitingShell = false;
    const obs = JSON.stringify(req.result || {error: 'empty shell result'}).slice(0, 160000);
    turn.messages.push({role: 'user', content: 'Observation from shell command: ' + obs});
    touch('read shell output, deciding next step');
    return continueOrLimit('shell observation received');
  }
  if (req.type === 'web_result') {
    if (!turn) return snapshot({done: true});
    turn.awaitingWeb = false;
    const obsText = JSON.stringify(req.result || {error: 'empty web result'}).slice(0, 160000);
    turn.messages.push({role: 'user', content: 'Observation from webGet result: ' + obsText});
    touch('read web page text, reasoning over result');
    return continueOrLimit('webGet observation received');
  }
  if (req.type === 'model_error') return stepModelResult(String(req.error || 'model error'), true);
  return {ok: false, error: 'Unknown k185 request type'};
}

globalThis.__k185Debug = {status: statusObj};

// Self-extension wrapper: she defines async constructors derived from her sync ones,
// plus her own composite actions, live without code edits or restarts.
const {wrapK185Handle} = require('./self_ext');
const handle = wrapK185Handle({
  origHandle: handleCore, dTypes, dInstances, mDefine, mNew, mInspect, mCall,
  safeOwnFields, craft, utils, vm, getTurn: () => turn, getMemory: () => memory,
  continueOrLimit, touch, snapshot
});
globalThis.__k185SelfExt = handle.selfExt;

module.exports = {handle, handleCore, _internals: () => ({turn: !!turn, craftJournalLen: craftJournal.length, memoryLen: memory.length, threadId})};

if (parentPort) {
  parentPort.on('message', ({name, args}) => {
    Promise.resolve().then(() => handle(args[0])).then(result => {
      parentPort.postMessage({result});
    }, e => {
      parentPort.postMessage({result: {ok: false, error: String(e && e.message || e).slice(0, 200)}});
    });
  });
}
