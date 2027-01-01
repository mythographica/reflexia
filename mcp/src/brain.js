'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { loadMnemonica } = require('./deps');

const TOOL_NAME_RE = /^[a-z][a-zA-Z0-9_]{1,47}$/;
const METHOD_NAME_RE = /^[a-z][a-zA-Z0-9_]{1,31}$/;
const DENIED_METHODS = new Set(['then', 'constructor', '__proto__', 'prototype']);

function validateAgainstSchema(schema, value) {
  if (!schema || typeof schema !== 'object') return { ok: true };
  if (Array.isArray(schema.enum) && !schema.enum.some(e => JSON.stringify(e) === JSON.stringify(value))) {
    return { ok: false, error: 'Value not in enum: ' + JSON.stringify(value) };
  }
  const t = schema.type;
  if (t === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, error: 'Expected object' };
    for (const req of (schema.required || [])) {
      if (value[req] === undefined) return { ok: false, error: 'Missing required field: ' + req };
    }
    if (value._unparsed) return { ok: false, error: 'Tool arguments were not valid JSON: ' + value._unparsed.slice(0, 120) };
    const props = schema.properties || {};
    for (const [k, v] of Object.entries(value)) {
      if (props[k]) {
        const sub = validateAgainstSchema(props[k], v);
        if (!sub.ok) return { ok: false, error: 'Field "' + k + '": ' + sub.error };
      } else if (schema.additionalProperties === false) {
        return { ok: false, error: 'Unexpected additional field: ' + k };
      }
    }
    return { ok: true };
  }
  if (t === 'string' && typeof value !== 'string') return { ok: false, error: 'Expected string' };
  if (t === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) return { ok: false, error: 'Expected number' };
  if (t === 'integer' && !Number.isInteger(value)) return { ok: false, error: 'Expected integer' };
  if (t === 'boolean' && typeof value !== 'boolean') return { ok: false, error: 'Expected boolean' };
  if (t === 'array') {
    if (!Array.isArray(value)) return { ok: false, error: 'Expected array' };
    if (schema.items) {
      for (let i = 0; i < value.length; i++) {
        const sub = validateAgainstSchema(schema.items, value[i]);
        if (!sub.ok) return { ok: false, error: 'Item ' + i + ': ' + sub.error };
      }
    }
    return { ok: true };
  }
  return { ok: true };
}

/**
 * The agent's self-augmenting Mnemonica brain — lives in the main Node V8 realm.
 * Tool definitions are Mnemonica instances (Tool type) with version/stats/lineage;
 * compiled handlers are kept in a runtime Map (functions stay out of JSON persistence).
 */
function createBrain(options = {}) {
  const mnem = loadMnemonica(options.mnemonica);
  const stateDir = options.stateDir || path.resolve(__dirname, '..', 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const statePath = path.join(stateDir, 'brain-state.json');
  const journalPath = path.join(stateDir, 'journal.jsonl');
  const asyncTimeoutMs = Number(options.asyncTimeoutMs) > 0 ? Number(options.asyncTimeoutMs) : 20000;
  const reservedNames = options.reservedNames || new Set();
  const onEvent = options.onEvent || (() => {});
  const onToolsChanged = options.onToolsChanged || (() => {});

  const col = mnem.createTypesCollection({ strictChain: false, blockErrors: true });
  const Root = col.define('SelfBrain', function (name) { this.name = String(name || 'reflexia-agent'); });
  const rootInst = new Root('self');

  const handlers = new Map(); // name -> {inst, fn}
  const liveToolInstances = []; // all versions (Mnemonica lineage instances)
  const dynamicMethods = {}; // typeName -> { methodName: sourceString }

  function compileFn(src, label) {
    if (typeof src !== 'string' || !src.trim()) throw new Error('Handler source required for ' + label);
    if (src.length > 60000) throw new Error('Handler source too large (max 60000 chars)');
    const fn = vm.runInThisContext('(' + src + ')', { timeout: 1500, filename: 'brain-' + label + '.js' });
    if (typeof fn !== 'function') throw new Error('Source must evaluate to a function');
    return fn;
  }

  function appendJournal(rec) {
    try {
      fs.appendFileSync(journalPath, JSON.stringify(Object.assign({ at: new Date().toISOString() }, rec)) + '\n', 'utf8');
    } catch (_) {}
  }

  function saveState() {
    const tools = [];
    for (const [name, entry] of handlers) {
      const i = entry.inst;
      tools.push({
        name, description: i.description, schema: JSON.parse(i.schemaJson),
        source: i.handlerSource, version: i.version, uses: i.uses, okCount: i.okCount,
        errCount: i.errCount, activation: i.activation, originText: i.originText, createdAt: i.createdAt,
      });
    }
    const notes = noteInstances.map(n => ({ id: n.id, text: n.text, tags: n.tags, author: n.author, createdAt: n.createdAt }));
    const payload = { version: 1, tools, notes, dynamicMethods, promptFacets };
    const tmp = statePath + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
    fs.renameSync(tmp, statePath);
  }

  const ToolType = col.define('Tool', function (s) {
    this.name = s.name;
    this.description = s.description;
    this.schemaJson = JSON.stringify(s.schema || { type: 'object', properties: {} });
    this.handlerSource = s.source;
    this.version = s.version || 1;
    this.uses = s.uses || 0;
    this.okCount = s.okCount || 0;
    this.errCount = s.errCount || 0;
    this.lastError = '';
    this.activation = typeof s.activation === 'number' ? s.activation : 1;
    this.originText = s.originText || '';
    this.createdAt = s.createdAt || Date.now();
  });

  const NoteType = col.define('Note', function (text, tags, author, meta) {
    this.text = String(text);
    this.tags = Array.isArray(tags) ? tags.map(String) : [];
    this.author = author ? String(author) : 'self';
    const m = meta || {};
    this.id = m.id || ('note_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6));
    this.createdAt = m.createdAt || Date.now();
  });

  const noteInstances = [];
  let promptFacets = {}; // name -> {text, version, updatedAt, prevText}

  // Per-type dynamic methods applied to every instance via postCreation hook (new instances automatically):
  const compiledByType = {};
  col.registerHook('postCreation', (hookData) => {
    const inst = hookData.inheritedInstance;
    const byType = compiledByType[hookData.TypeName];
    if (!byType || !inst) return;
    for (const [mname, fn] of Object.entries(byType)) inst[mname] = fn;
  });

  function makeCtx() {
    return { brain: api, mnemonica: mnem, rootInst, peers: options.getPeers ? options.getPeers() : null };
  }

  async function runHandler(fn, args, label) {
    let timer = null;
    const timeoutP = new Promise((_, rej) => {
      timer = setTimeout(() => rej(new Error(label + ' timed out after ' + asyncTimeoutMs + 'ms')), asyncTimeoutMs);
    });
    try {
      const r = await Promise.race([Promise.resolve().then(() => fn(args, makeCtx())), timeoutP]);
      return r;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  const api = {
    col,
    mnemonica: mnem,
    rootInst,
    get promptFacets() { return promptFacets; },

    promptFacetsText() {
      return Object.entries(promptFacets).map(([k, v]) => `[facet ${k} v${v.version}] ${v.text}`).join('\n');
    },

    evolvePromptFacet(name, text) {
      const key = String(name || '').trim();
      if (!key || key.length > 40) throw new Error('Facet name required (<=40 chars)');
      const prev = promptFacets[key];
      promptFacets[key] = { text: String(text), version: (prev ? prev.version : 0) + 1, prevText: prev ? prev.text : null, updatedAt: Date.now() };
      saveState();
      appendJournal({ op: 'evolvePromptFacet', name: key, version: promptFacets[key].version, prevText: prev ? prev.text : null });
      return { ok: true, name: key, version: promptFacets[key].version };
    },

    revertPromptFacet(name) {
      const cur = promptFacets[name];
      if (!cur || cur.prevText === null) return { ok: false, error: 'No previous version to revert for ' + name };
      cur.text = cur.prevText;
      cur.prevText = null;
      cur.version += 1;
      saveState();
      appendJournal({ op: 'revertPromptFacet', name });
      return { ok: true, name, text: cur.text };
    },

    async defineTool({ name, description, schema, source, testSource, reason } = {}) {
      if (!TOOL_NAME_RE.test(String(name || ''))) return { ok: false, error: 'Invalid tool name (must match ^[a-z][a-zA-Z0-9_]{1,47}$)' };
      if (reservedNames.has(name)) return { ok: false, error: 'Tool name "' + name + '" is reserved by built-in tool' };
      if (typeof description !== 'string' || !description.trim()) return { ok: false, error: 'description required' };
      const normSchema = schema && typeof schema === 'object' ? Object.assign({ type: 'object', properties: {} }, schema) : { type: 'object', properties: {} };
      let fn;
      try { fn = compileFn(source, name); } catch (e) { return { ok: false, error: 'Compile error: ' + e.message }; }

      // Optional pre-promotion self-test (Dot witness: test before promoting into live tool set):
      if (testSource) {
        let testFn;
        try { testFn = compileFn(testSource, name + '-test'); }
        catch (e) { return { ok: false, error: 'Test compile error: ' + e.message }; }
        try {
          const caller = (argsObj) => runHandler(fn, argsObj || {}, 'test:' + name);
          let testTimer = null;
          let passed;
          try {
            passed = await Promise.race([
              Promise.resolve(testFn(caller, makeCtx())),
              new Promise((_, rej) => { testTimer = setTimeout(() => rej(new Error('test timed out')), asyncTimeoutMs); }),
            ]);
          } finally {
            if (testTimer) clearTimeout(testTimer);
          }
          if (passed === false || (passed && typeof passed === 'object' && passed.ok === false)) {
            return { ok: false, error: 'Self-test rejected promotion: ' + JSON.stringify(passed).slice(0, 500) };
          }
        } catch (e) {
          appendJournal({ op: 'defineToolRejected', name, reason: String(e.message || e) });
          return { ok: false, error: 'Self-test failed — tool NOT promoted: ' + String(e.message || e).slice(0, 500) };
        }
      }

      const prev = handlers.get(name);
      const version = prev ? prev.inst.version + 1 : 1;
      const inst = new ToolType({
        name, description, schema: normSchema, source, version,
        originText: String(reason || '').slice(0, 1500),
        uses: prev ? prev.inst.uses : 0, okCount: prev ? prev.inst.okCount : 0, errCount: prev ? prev.inst.errCount : 0,
      });
      // Dynamic methods already registered for Tool type should attach to new instance immediately:
      if (compiledByType.Tool) {
        for (const [mn, mfn] of Object.entries(compiledByType.Tool)) inst[mn] = mfn;
      }
      liveToolInstances.push(inst);
      handlers.set(name, { inst, fn });
      saveState();
      appendJournal({ op: 'defineTool', name, version, reason: reason || '', tested: Boolean(testSource) });
      onEvent({ kind: 'tool-defined', name, version, replaced: Boolean(prev) });
      onToolsChanged();
      return { ok: true, name, version, replaced: Boolean(prev), message: 'Tool "' + name + '" v' + version + ' is now callable directly on your next model step.' };
    },

    removeTool(name, reason) {
      if (!handlers.has(name)) return { ok: false, error: 'No active tool named ' + name };
      handlers.delete(name);
      saveState();
      appendJournal({ op: 'removeTool', name, reason: reason || '' });
      onEvent({ kind: 'tool-removed', name });
      onToolsChanged();
      return { ok: true, removed: name };
    },

    addTypeMethod({ typeName = 'Note', methodName, source } = {}) {
      if (!['Note', 'Tool'].includes(typeName)) return { ok: false, error: 'typeName must be Note or Tool' };
      if (!METHOD_NAME_RE.test(String(methodName || '')) || DENIED_METHODS.has(methodName)) return { ok: false, error: 'Invalid method name' };
      let fn;
      try { fn = compileFn(source, typeName + '.' + methodName); } catch (e) { return { ok: false, error: 'Method compile error: ' + e.message }; }
      dynamicMethods[typeName] = dynamicMethods[typeName] || {};
      dynamicMethods[typeName][methodName] = source;
      compiledByType[typeName] = compiledByType[typeName] || {};
      compiledByType[typeName][methodName] = fn;
      // Attach to existing live instances of this type:
      const targets = typeName === 'Note' ? noteInstances : Array.from(handlers.values()).map(h => h.inst);
      for (const inst of targets) inst[methodName] = fn;
      saveState();
      appendJournal({ op: 'addTypeMethod', typeName, methodName });
      return { ok: true, typeName, methodName, appliedToLive: targets.length, note: 'Method callable as instance.' + methodName + '(...)' };
    },

    addNote(text, tags = [], author = 'self') {
      const inst = new NoteType(text, tags, author);
      if (compiledByType.Note) for (const [mn, mfn] of Object.entries(compiledByType.Note)) inst[mn] = mfn;
      noteInstances.push(inst);
      // Ring bound of live memory note instances (persisted capped at last 500 notes):
      if (noteInstances.length > 500) noteInstances.shift();
      saveState();
      return { ok: true, id: inst.id, totalNotes: noteInstances.length };
    },

    searchNotes(query, limit = 10) {
      const q = String(query || '').toLowerCase().trim();
      const words = q ? q.split(/\s+/).filter(Boolean) : [];
      const scored = [];
      for (const n of noteInstances) {
        if (!q) { scored.push({ n, s: 1 }); continue; }
        const hay = (n.text + ' ' + n.tags.join(' ')).toLowerCase();
        let s = 0;
        for (const w of words) if (hay.includes(w)) s += 1;
        if (s > 0) scored.push({ n, s });
      }
      scored.sort((a, b) => b.s - a.s || b.n.createdAt - a.n.createdAt);
      const out = scored.slice(0, Math.min(Number(limit) || 10, 30)).map(x => ({ id: x.n.id, text: x.n.text, tags: x.n.tags, author: x.n.author, createdAt: x.n.createdAt }));
      return out;
    },

    listToolsDetailed() {
      return Array.from(handlers.values()).map(({ inst }) => ({
        name: inst.name, description: inst.description, version: inst.version, uses: inst.uses,
        okCount: inst.okCount, errCount: inst.errCount, activation: Number(inst.activation.toFixed(3)),
        lastError: inst.lastError, originText: inst.originText,
      }));
    },

    listTypes() {
      return col.subtypes ? Array.from(col.subtypes.keys()) : ['SelfBrain', 'Tool', 'Note'];
    },

    modelToolSpecs() {
      return Array.from(handlers.values()).map(({ inst }) => ({
        type: 'function',
        function: { name: inst.name, description: inst.description, parameters: JSON.parse(inst.schemaJson) },
      }));
    },

    mcpDynamicToolDescriptors() {
      return Array.from(handlers.values()).map(({ inst }) => ({
        name: 'dyn_' + inst.name,
        description: '[self-authored v' + inst.version + '] ' + inst.description,
        inputSchema: JSON.parse(inst.schemaJson),
      }));
    },

    hasMcpDynamic(mcpToolName) {
      return String(mcpToolName || '').startsWith('dyn_') && handlers.has(String(mcpToolName).slice(4));
    },

    async executeTool(name, rawArgs) {
      const entry = handlers.get(name);
      if (!entry) return { ok: false, error: 'Unknown self-authored tool: ' + name };
      const inst = entry.inst;
      const args = rawArgs || {};
      const vcheck = validateAgainstSchema(JSON.parse(inst.schemaJson), args);
      if (!vcheck.ok) {
        inst.errCount += 1;
        inst.lastError = 'schema: ' + vcheck.error;
        return { ok: false, error: 'Argument schema error: ' + vcheck.error };
      }
      const t0 = Date.now();
      inst.uses += 1;
      try {
        const out = await runHandler(entry.fn, args, 'tool:' + name);
        const ms = Date.now() - t0;
        inst.okCount += 1;
        inst.activation = 0.85 * inst.activation + 0.2 * 1; // lambda=0.85 memory, beta=+0.2 value reinforcement
        inst.totalMs = (inst.totalMs || 0) + ms;
        saveState();
        return { ok: true, result: out === undefined ? null : out, durationMs: ms, toolVersion: inst.version };
      } catch (e) {
        const ms = Date.now() - t0;
        inst.errCount += 1;
        inst.lastError = String(e && e.message || e).slice(0, 500);
        inst.activation = Math.max(0, 0.85 * inst.activation - 0.2); // negative outcome damps activation
        saveState();
        return { ok: false, error: inst.lastError, durationMs: ms };
      }
    },

    stats() {
      return { toolsCount: handlers.size, totalToolVersions: liveToolInstances.length, notesCount: noteInstances.length, promptFacetsCount: Object.keys(promptFacets).length };
    },

    // Append-only audit journal for tool executions and external runtime events (survives /clear and history trim):
    journalEntry(entry) {
      appendJournal(entry && typeof entry === 'object' ? entry : { op: 'event', value: String(entry) });
      return { ok: true };
    },

    // Read-only snapshot for Mnemographica .tactica export: field/method NAMES and instance IDs only —
    // never field values (note text) or handler source code (privacy-by-design exporter contract).
    graphSnapshot() {
      const types = [];
      const instances = [];
      const fieldsOf = (inst) => {
        try {
          return Object.keys(inst).map(k => ({ name: k, type: typeof inst[k] === 'function' ? 'method' : 'field', optional: false }));
        } catch (_) { return []; }
      };
      const walk = (subMap, parentPath) => {
        if (!(subMap instanceof Map)) return;
        for (const [rawName, Ctor] of subMap.entries()) {
          const name = String(rawName);
          const fullPath = parentPath ? parentPath + '.' + name : name;
          let fields = [];
          if (name === 'SelfBrain' && !parentPath) {
            fields = fieldsOf(rootInst);
            instances.push({ id: String(rootInst.name || 'self'), fullPath, shortName: name, code: 'new ' + name + '()  // ' + String(rootInst.name || 'self') });
          } else if (name === 'Tool' && !parentPath) {
            const active = Array.from(handlers.values());
            if (active.length) fields = fieldsOf(active[0].inst);
            for (const [tn, entry] of handlers.entries()) {
              const tag = tn + ' v' + entry.inst.version;
              instances.push({ id: tag, fullPath, shortName: name, code: 'new ' + name + '()  // ' + tag });
            }
          } else if (name === 'Note' && !parentPath) {
            if (noteInstances.length) fields = fieldsOf(noteInstances[0]);
            for (const n of noteInstances) {
              instances.push({ id: String(n.id), fullPath, shortName: name, code: 'new ' + name + '()  // ' + String(n.id) });
            }
          }
          types.push({ name, fullPath, parent: parentPath || null, fields });
          if (Ctor && Ctor.subtypes instanceof Map && Ctor.subtypes.size) walk(Ctor.subtypes, fullPath);
        }
      };
      walk(col.subtypes, '');
      return { types, instances };
    },
  };

  // Restore persisted state (replay notes and active tools with tests not re-run on replay — they were tested at promotion):
  let restored = false;
  if (fs.existsSync(statePath)) {
    try {
      const st = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      for (const n of st.notes || []) {
        const inst = new NoteType(n.text, n.tags, n.author, { id: n.id, createdAt: n.createdAt });
        noteInstances.push(inst);
      }
      promptFacets = st.promptFacets || {};
      for (const [tn, mmap] of Object.entries(st.dynamicMethods || {})) {
        dynamicMethods[tn] = mmap;
        compiledByType[tn] = compiledByType[tn] || {};
        for (const [mn, src] of Object.entries(mmap)) {
          try {
            const fn = compileFn(src, tn + '.' + mn);
            compiledByType[tn][mn] = fn;
          } catch (_) {}
        }
      }
      for (const ts of st.tools || []) {
        try {
          const fn = compileFn(ts.source, ts.name);
          const inst = new ToolType(Object.assign({}, ts, { version: ts.version || 1 }));
          if (compiledByType.Tool) for (const [mn, mfn] of Object.entries(compiledByType.Tool)) inst[mn] = mfn;
          liveToolInstances.push(inst);
          handlers.set(ts.name, { inst, fn });
        } catch (e) {
          appendJournal({ op: 'restoreToolError', name: ts.name, error: String(e.message || e) });
        }
      }
      restored = true;
      // Re-apply methods to instances created during replay (dynamic methods were compiled after Note creation above):
      for (const inst of noteInstances) {
        if (compiledByType.Note) for (const [mn, mfn] of Object.entries(compiledByType.Note)) inst[mn] = mfn;
      }
      appendJournal({ op: 'restore', tools: handlers.size, notes: noteInstances.length });
    } catch (e) {
      onEvent({ kind: 'restore-error', error: String(e.message || e) });
    }
  }

  return api;
}

module.exports = { createBrain, validateAgainstSchema };
