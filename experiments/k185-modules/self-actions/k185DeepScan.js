module.exports = async function(api, action) {
  const P = process;
  function ensure() {
    if (P.__k185MB && P.__k185MB.v === 3) return P.__k185MB;
    const Mod = P.getBuiltinModule('node:module');
    // Original in k185's worker used createRequire('/app/k185.js'); portable via own filename (or K185_MAIN_PATH in container):
    let mnem;
    try { mnem = Mod.createRequire(process.env.K185_MAIN_PATH || __filename)('mnemonica'); }
    catch (_) { mnem = require('mnemonica'); }
    const col = mnem.createTypesCollection({ blockErrors: false });
    const S = { v: 3, col, mnem, seq: 0, byId: new Map(), inbox: [], outbox: [], wake: [], rules: [], tap: [], tapInstalled: false, tapCb: null,
      stats: { created: 0, replies: 0, acked: 0, errors: 0, rejected: 0, byKind: {}, bySeat: {} } };

    function typeName(inst) {
      try { const p = mnem.getProps(inst); return (p && p.__type__ && p.__type__.TypeName) ? String(p.__type__.TypeName) : ''; } catch (_) { return ''; }
    }
    function parentOf(inst) {
      try { const p = mnem.getProps(inst); if (p && p.__parent__) return p.__parent__; } catch (_) {}
      try { return mnem.utils.parent(inst) || null; } catch (_) { return null; }
    }
    function lineageOf(inst, max) {
      const out = []; let cur = parentOf(inst), n = 0;
      while (cur && n++ < (max || 12)) {
        const id = cur.id || cur.msgId || null;
        out.push({ type: typeName(cur) || (cur.constructor && cur.constructor.name) || '?', id, ownText: typeof cur.text === 'string' ? cur.text.slice(0, 120) : undefined });
        const nx = parentOf(cur); if (!nx || nx === cur) break; cur = nx;
      }
      return out;
    }
    function brief(m) {
      if (!m) return null;
      return { id: m.msgId, type: m.msgType, kind: m.kind, fromSeat: m.fromSeat, toSeat: m.toSeat || null, status: m.status,
        chars: m.chars, words: m.words, urgent: m.urgent, signals: m.signals, flags: m.flags || [], parentMsgId: m.parentMsgId || null,
        depth: m.depth, text: m.text.slice(0, 800), replyText: m.replyText || undefined, replyId: m.replyId || undefined, createdAt: m.createdAt };
    }
    function pushWake(item) { S.wake.push(item); if (S.wake.length > 100) S.wake.shift(); }

    const Inbound = col.define('K185Message', function(kind, fromSeat, text, meta) {
      this.kind = String(kind || 'note');
      this.fromSeat = String(fromSeat || 'unknown');
      this.text = String(text == null ? '' : text);
      this.meta = (meta && typeof meta === 'object' && !Array.isArray(meta)) ? meta : {};
    });
    Inbound.define('Reply', function(text, meta) {
      this.text = String(text == null ? '' : text);
      this.meta = (meta && typeof meta === 'object' && !Array.isArray(meta)) ? meta : {};
    });

    col.registerHook('preCreation', (opts) => {
      const tn = String(opts.TypeName || '');
      if (tn !== 'K185Message' && tn !== 'Reply') return;
      const args = opts.args || [];
      const txt = tn === 'Reply' ? args[0] : args[2];
      if (typeof txt !== 'string' || !txt.trim()) { S.stats.rejected++; throw new Error('Mailbox rejects empty text in preCreation'); }
      if (txt.length > 20000) { S.stats.rejected++; throw new Error('Mailbox message > 20000 chars rejected in preCreation'); }
    });

    col.registerHook('postCreation', (opts) => {
      try {
        const m = opts.inheritedInstance;
        if (!m || typeof m.text !== 'string') return;
        const tn = String(opts.TypeName || '');
        if (tn !== 'K185Message' && tn !== 'Reply') return;
        const parentInst = opts.existentInstance || parentOf(m);
        const lin = lineageOf(m, 12);
        m.msgType = tn;
        m.msgId = 'mb' + (++S.seq).toString(36) + Date.now().toString(36).slice(-4);
        m.chars = m.text.length;
        m.words = m.text.trim().split(/\s+/).length;
        m.createdAt = new Date().toISOString();
        m.depth = lin.length;
        m.lineageTypes = lin.map(x => x.type + (x.id ? '#' + x.id : ''));
        m.signals = {
          question: m.text.includes('?'),
          urgent: !!(m.meta.urgent || /\b(urgent|asap|immediately)\b/i.test(m.text)),
          thanks: /\b(thank|thanks|grateful)\b/i.test(m.text),
          addressedToMe: /(@k185|\bk185\b)/i.test(m.text)
        };
        m.urgent = m.signals.urgent;
        m.flags = [];
        m.parentMsgId = (parentInst && parentInst.msgId) ? parentInst.msgId : null;
        for (const r of S.rules) {
          try {
            if ((!r.contains || m.text.toLowerCase().includes(r.contains)) && (!r.fromSeat || m.fromSeat === r.fromSeat) && (!r.kind || m.kind === r.kind) && m.chars >= (r.minChars || 0)) m.flags.push(r.tag);
          } catch (_) {}
        }
        m.status = 'pending';
        S.byId.set(m.msgId, m);
        if (tn === 'Reply') {
          m.kind = 'reply';
          m.fromSeat = 'k185';
          const target = m.parentMsgId ? S.byId.get(m.parentMsgId) : null;
          m.toSeat = String(m.meta.toSeat || (target && target.fromSeat) || (parentInst && parentInst.fromSeat) || 'unknown');
          if (target) { target.status = 'answered'; target.replyId = m.msgId; target.replyText = m.text.slice(0, 800); }
          S.stats.replies++;
          S.outbox.push(m.msgId);
          if (S.outbox.length > 150) S.outbox.shift();
          pushWake({ op: 'replyCreated', id: m.msgId, inReplyTo: m.parentMsgId, toSeat: m.toSeat, chars: m.chars });
        } else {
          S.inbox.push(m.msgId);
          S.stats.created++;
          S.stats.byKind[m.kind] = (S.stats.byKind[m.kind] || 0) + 1;
          S.stats.bySeat[m.fromSeat] = (S.stats.bySeat[m.fromSeat] || 0) + 1;
          pushWake({ op: 'inbound', id: m.msgId, fromSeat: m.fromSeat, kind: m.kind, urgent: m.urgent, question: m.signals.question, chars: m.chars });
        }
        if (S.byId.size > 500) { for (const [k, val] of S.byId) { if (S.byId.size <= 380) break; if (val.status !== 'pending') S.byId.delete(k); } }
      } catch (e) { S.stats.errors++; S.lastError = String(e && e.message || e).slice(0, 200); }
    });

    S.Inbound = Inbound; S.brief = brief; S.lineageOf = lineageOf;
    P.__k185MB = S;
    return S;
  }

  function installDirectTap(S, col) {
    if (!col || typeof col.registerHook !== 'function') return { ok: false, error: 'collection not resolved' };
    const cb = (opts) => {
      try {
        const inst = opts.inheritedInstance || {};
        const scalars = {};
        for (const k of Object.keys(inst).slice(0, 8)) { const v = inst[k]; if (v === null || typeof v !== 'object') scalars[k] = typeof v === 'string' ? v.slice(0, 120) : v; }
        S.tap.push({ at: new Date().toISOString(), type: String(opts.TypeName || ''), fields: scalars });
        if (S.tap.length > 80) S.tap.shift();
      } catch (_) {}
    };
    col.registerHook('postCreation', cb);
    S.tapCb = cb; S.tapInstalled = true;
    S.directCol = col;
    return { ok: true, tapInstalled: true };
  }

  const S = ensure();
  const op = String(action.op || 'status');

  if (op === 'send') {
    try {
      const m = new S.Inbound(action.kind, action.fromSeat, action.text, Object.assign({}, action.meta || {}, action.urgent ? { urgent: true } : {}));
      return { ok: true, msg: S.brief(m) };
    } catch (e) { return { ok: false, error: String(e.message || e) }; }
  }
  if (op === 'reply') {
    const target = S.byId.get(action.id);
    if (!target) return { ok: false, error: 'Unknown msgId: ' + action.id };
    try {
      const r = new target.Reply(action.text, Object.assign({}, action.meta || {}, action.toSeat ? { toSeat: action.toSeat } : {}));
      return { ok: true, reply: S.brief(r), parentStatus: target.status, replyChain: S.lineageOf(r, 6).map(x => x.type + '#' + x.id) };
    } catch (e) { return { ok: false, error: String(e.message || e) }; }
  }
  if (op === 'peek') {
    const limit = Math.min(Number(action.limit) || 10, 50);
    const list = S.inbox.map(id => S.byId.get(id)).filter(m => m && (m.status === 'pending' || m.status === 'queued'));
    list.sort((a, b) => (b.urgent - a.urgent) || (a.createdAt < b.createdAt ? -1 : 1));
    const slice = list.slice(0, limit);
    if (action.markQueued !== false) slice.forEach(m => { if (m.status === 'pending') m.status = 'queued'; });
    return { ok: true, pendingTotal: list.length, items: slice.map(S.brief) };
  }
  if (op === 'ack') {
    const ids = Array.isArray(action.ids) ? action.ids : [];
    let n = 0;
    for (const id of ids) { const m = S.byId.get(id); if (m && (m.status === 'pending' || m.status === 'queued' || m.status === 'answered')) { m.status = 'acked'; n++; } }
    S.inbox = S.inbox.filter(id => { const m = S.byId.get(id); return m && (m.status === 'pending' || m.status === 'queued'); });
    S.stats.acked += n;
    return { ok: true, acked: n, remainingInbox: S.inbox.length };
  }
  if (op === 'get') {
    const m = S.byId.get(action.id);
    return m ? { ok: true, msg: S.brief(m), lineage: S.lineageOf(m, 8) } : { ok: false, error: 'not found' };
  }
  if (op === 'outbox') return { ok: true, items: S.outbox.map(id => S.brief(S.byId.get(id))).filter(Boolean) };
  if (op === 'drainWake') {
    const limit = Math.min(Number(action.limit) || 20, 100);
    return { ok: true, items: S.wake.splice(0, limit), remaining: S.wake.length };
  }
  if (op === 'addRule') {
    S.rules.push({ name: String(action.name || action.tag || 'rule'), tag: String(action.tag || 'flag'), contains: action.contains ? String(action.contains).toLowerCase() : null, fromSeat: action.fromSeat || null, kind: action.kind || null, minChars: Number(action.minChars) || 0 });
    return { ok: true, rules: S.rules.map(r => ({ name: r.name, tag: r.tag })) };
  }
  if (op === 'tapDirect') {
    if (action.stop && S.tapCb && S.directCol) { S.directCol.unregisterHook('postCreation', S.tapCb); S.tapCb = null; S.tapInstalled = false; }
    if (!S.tapInstalled && !action.stop) {
      if (S.directCol) installDirectTap(S, S.directCol);
      else {
        try {
          const probeId = 'mbTapAnchor' + Date.now().toString(36);
          const r = api.newSync({ type: 'Root.K185Status', id: probeId, parentId: 'root', args: ['k185', 'tap-anchor', 0, 'passive hook tap anchor', 'mailbox'] });
          const inst = r && (r.instance || r.inst) ? (r.instance || r.inst) : null;
          let col = inst ? (S.mnem.getProps(inst) || {}).__collection__ : null;
          if (!col && P.__k185CapInst) col = (S.mnem.getProps(P.__k185CapInst) || {}).__collection__ || null;
          if (!col) return { ok: false, error: 'anchor returned no __collection__', rKeys: r ? Object.keys(r) : null };
          installDirectTap(S, col);
          api.newSync({ type: 'Root.Span', id: 'mbTapSpan' + Date.now().toString(36), parentId: 'root', args: [[11, 2, 20]] });
          return { ok: true, tapInstalled: true, observed: S.tap.slice(-4) };
        } catch (e) { return { ok: false, error: String(e.message || e) }; }
      }
    }
    const items = action.clear ? S.tap.splice(0, S.tap.length) : S.tap.slice(-(Number(action.limit) || 20));
    return { ok: true, tapInstalled: S.tapInstalled, count: items.length, items };
  }
  return { ok: true, stats: S.stats, inbox: S.inbox.length, outbox: S.outbox.length, wakeQueued: S.wake.length, rules: S.rules.map(r => r.name), tapInstalled: S.tapInstalled, lastError: S.lastError || null };
}
