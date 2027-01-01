/* Browser host stub for Mnemographica webview.js embedded under /3d/ inside reflexia/mcp.
 * Relative fetch paths so the page works mounted under /3d/ (not at origin root).
 */
const SHOW_PROPERTIES_PLACEHOLDER = true;

const MCP_3D_SETTINGS = {invocationPathFilter: '', alwaysShowCollectionSelector: false};

function mcp3dFetchGraph() {
  return fetch('graph.json?t=' + Date.now(), {cache: 'no-store'})
    .then(function (r) { return r.json(); })
    .then(function (g) {
      window.postMessage({command: 'updateGraph', data: g, settings: MCP_3D_SETTINGS}, '*');
      return fetch('meta.json?t=' + Date.now(), {cache: 'no-store'}).then(function (r) { return r.json(); });
    })
    .then(function (m) {
      const el = document.getElementById('k185-live-banner');
      if (el && m) {
        if (m.ok) {
          el.textContent = 'reflexia/mcp live Mnemographica 3D — nodes: ' + m.nodes + ' · links: ' + m.links +
            ' · refreshed ' + new Date().toLocaleTimeString() + ' (auto-refresh 10s, ⟳ Refresh rebuilds from live memory)';
        } else {
          el.textContent = 'reflexia/mcp 3D not ready: ' + String(m.lastError || 'initializing…').slice(0, 140);
        }
      }
      return m;
    })
    .catch(function (err) {
      const el = document.getElementById('k185-live-banner');
      if (el) el.textContent = 'reflexia/mcp 3D fetch retrying… (' + String(err && err.message || err).slice(0, 80) + ')';
    });
}

function mcp3dRefreshNow() {
  return fetch('refresh-now?t=' + Date.now(), {cache: 'no-store'})
    .then(function () { return mcp3dFetchGraph(); })
    .catch(function () { return mcp3dFetchGraph(); });
}

window.__mcp3dFetchGraph = mcp3dFetchGraph;

window.acquireVsCodeApi = function () {
  return {
    getState: function () { return null; },
    setState: function () {},
    postMessage: function (msg) {
      if (!msg || typeof msg !== 'object') return;
      if (msg.command === 'ready') {
        mcp3dFetchGraph();
      } else if (msg.command === 'refreshGraph') {
        mcp3dRefreshNow();
      }
      // goToDefinition / saveLayout / viewState etc. intentionally ignored: read-only view.
    }
  };
};

setInterval(mcp3dFetchGraph, 10000);
