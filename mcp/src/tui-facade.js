'use strict';
const { createTui } = require('./tui');

const METHODS = [
  'writeLine', 'writeRawLine', 'info', 'user', 'model', 'tool', 'peer', 'error',
  'setPrompt', 'beginStream', 'streamToken', 'endStream', 'attachImageFile', 'toggleTimestamps', 'seedChat', 'scrollPane', 'scrollToBottom', 'setPaneFocus', 'close',
];
const GETTERS = [
  'isTty', 'closed', 'timestamps', 'cutBuffer', 'pendingImages',
  'draftLines', 'chatLines', 'toolLines', 'hiddenBannerCount', 'scrollOffsets', 'paneFocus',
];

// Dynamic delegator: reads getPrimary()/getFallback() on EVERY call/get so `current` can be swapped live:
function makeDelegator(getPrimary, getFallback) {
  const obj = {};
  for (const m of METHODS) {
    obj[m] = function (...args) {
      const p = getPrimary();
      if (p && typeof p[m] === 'function') return p[m].apply(p, args);
      const f = getFallback && getFallback();
      if (f && typeof f[m] === 'function') return f[m].apply(f, args);
      return undefined;
    };
  }
  for (const g of GETTERS) {
    Object.defineProperty(obj, g, {
      enumerable: true,
      get() {
        const p = getPrimary();
        if (p && g in Object(p)) return p[g];
        const f = getFallback && getFallback();
        return f && g in Object(f) ? f[g] : undefined;
      },
    });
  }
  return obj;
}

/**
 * Live-swappable TUI facade. `app.tui` IS this facade — replacing its backend does NOT require
 * restarting the process, model loop or chat rooms, and all app.js call sites keep working.
 *
 * Reachable live from inside the process via:
 *  - TUI keyboard `!<js>` REPL binding `ui` (or `tui`), e.g. `ui.replace(myBackendObj)`
 *  - MCP `repl_eval` binding `ui` / `tui`
 *  - tail REPL backdoor binding `ui` / `tui`
 *  - CDP Runtime.evaluate `globalThis.reflexia.tui`
 *
 * Modes of `replace(next, opts)`:
 *  - `replace(factoryFn)` or `replace(backendObj)` (default `closePrevious: true`): full replacement.
 *    Factory receives `{ previous, options }` and returns a new backend (close old happens BEFORE factory runs
 *    so terminal/raw-mode/stdio hooks are released before new ones attach).
 *  - `replace(partialObj, { closePrevious: false })`: decorator mode — old backend STAYS running underneath;
 *    methods/getters present on `partialObj` override it and everything else delegates down to old backend.
 *    Chainable: multiple partial replacements compose. `reset()` closes whatever is current and restores a
 *    fresh default TUI created with the original options (updated with the last prompt label).
 */
function createTuiFacade(tuiOptions = {}, factory) {
  const makeImpl = factory || createTui;
  let lastPrompt = tuiOptions.prompt || 'you> ';
  let current = makeImpl(Object.assign({}, tuiOptions));

  const facade = makeDelegator(() => current, () => null);

  function replace(nextOrFactory, opts = {}) {
    const old = current;
    const closePrevious = opts.closePrevious !== false;

    if (typeof nextOrFactory === 'function') {
      if (closePrevious) { try { old.close(); } catch (_) {} }
      const next = nextOrFactory({
        previous: old,
        options: Object.assign({}, tuiOptions, { prompt: lastPrompt }),
      });
      if (!next || typeof next !== 'object') throw new Error('tui facade factory must return a backend object');
      current = next;
      return facade;
    }

    if (!nextOrFactory || typeof nextOrFactory !== 'object') {
      throw new Error('tui facade replace expects a backend object or a factory function');
    }
    if (closePrevious) {
      try { old.close(); } catch (_) {}
      current = nextOrFactory;
    } else {
      // Decorator chain: override methods fall back to previous (still-open) backend on miss; base stays open:
      const base = old;
      current = makeDelegator(() => nextOrFactory, () => base);
    }
    return facade;
  }

  function reset() {
    try { current.close(); } catch (_) {}
    current = makeImpl(Object.assign({}, tuiOptions, { prompt: lastPrompt }));
    return facade;
  }

  // Wrap setPrompt to remember last prompt label across full replacements:
  const origSetPrompt = facade.setPrompt;
  facade.setPrompt = function setPrompt(p) {
    lastPrompt = String(p || 'you> ');
    return origSetPrompt(p);
  };
  // Expose control methods on facade (`backend` = front-end UI implementation plugged into the one unchanged brain):
  facade.replace = replace;
  facade.replaceFrontend = replace;
  facade.reset = reset;
  facade.getBackend = () => current;
  facade.getFrontend = () => current;

  return facade;
}

module.exports = { createTuiFacade };
