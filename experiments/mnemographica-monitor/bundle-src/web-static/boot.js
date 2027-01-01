/* Browser host stub for Mnemographica webview.js (based on extension EXPORT_BOOT_STUB pattern). */
const SHOW_PROPERTIES_PLACEHOLDER = true;

const K185_UI_SETTINGS = {invocationPathFilter: '', alwaysShowCollectionSelector: false};

window.__k185FetchGraph = function () {
  return fetch('/graph.json?t=' + Date.now(), {cache: 'no-store'})
    .then(function (r) { return r.json(); })
    .then(function (g) {
      window.postMessage({command: 'updateGraph', data: g, settings: K185_UI_SETTINGS}, '*');
      return fetch('/meta.json?t=' + Date.now(), {cache: 'no-store'}).then(function (r) { return r.json(); });
    })
    .then(function (m) {
      const el = document.getElementById('k185-live-banner');
      if (el && m && m.ok) {
        el.textContent = 'k185 live Mnemonica graph — nodes: ' + m.nodes + ' · links: ' + m.links + ' · refreshed ' + new Date().toLocaleTimeString() + ' (auto-refresh 15s)';
      }
      return m;
    })
    .catch(function (err) {
      const el = document.getElementById('k185-live-banner');
      if (el) el.textContent = 'k185 graph fetch retrying… (' + String(err && err.message || err).slice(0, 60) + ')';
    });
};

window.acquireVsCodeApi = function () {
  return {
    getState: function () { return null; },
    setState: function () {},
    postMessage: function (msg) {
      if (!msg || typeof msg !== 'object') return;
      if (msg.command === 'ready' || msg.command === 'refreshGraph') {
        window.__k185FetchGraph();
      }
      // goToDefinition / saveLayout / viewState etc. intentionally ignored: read-only public view.
    }
  };
};

setInterval(window.__k185FetchGraph, 15000);
