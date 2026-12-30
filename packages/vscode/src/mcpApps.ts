/**
 * Self-contained, zero-dependency MCP App HTML views (SEP-1865 /
 * `io.modelcontextprotocol/ui`) served as `text/html;profile=mcp-app`
 * resources. All styling uses standard MCP App host CSS variables with safe
 * dark/light fallbacks, and all dynamic data is rendered via DOM text nodes so
 * no untrusted project strings are ever interpolated as HTML.
 */

export const PROJECT_DASHBOARD_URI = 'ui://wicker/project-dashboard.html';
export const PAGE_GRAPH_URI = 'ui://wicker/page-graph.html';

const SHARED_CSS = `
:root {
  color-scheme: light dark;
  --bg: var(--color-background-primary, #1e1e1e);
  --bg-card: var(--color-background-secondary, #252526);
  --bg-pill: var(--color-background-tertiary, #2d2d30);
  --fg: var(--color-text-primary, #e4e4e7);
  --fg-muted: var(--color-text-secondary, #a1a1aa);
  --border: var(--color-border-primary, #3f3f46);
  --accent: var(--color-text-info, #4ec9b0);
  --warn: var(--color-text-warning, #f59e0b);
  --err: var(--color-text-danger, #f87171);
  --ok: var(--color-text-success, #4ade80);
  --font: var(--font-sans, system-ui, -apple-system, Segoe UI, Roboto, sans-serif);
  --mono: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
}
* { box-sizing: border-box; }
body {
  margin: 0;
  padding: 12px 14px;
  background: var(--bg);
  color: var(--fg);
  font-family: var(--font);
  font-size: 13px;
  line-height: 1.45;
}
.header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 12px;
}
.title { font-size: 14px; font-weight: 600; display: flex; align-items: center; gap: 6px; }
.actions { display: flex; gap: 6px; }
button {
  background: var(--bg-pill);
  color: var(--fg);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 4px 10px;
  font-size: 12px;
  cursor: pointer;
}
button:hover { border-color: var(--accent); }
button:disabled { opacity: 0.5; cursor: default; }
.card {
  background: var(--bg-card);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 10px 12px;
  margin-bottom: 10px;
}
.card-title { font-weight: 600; margin-bottom: 6px; display: flex; justify-content: space-between; gap: 8px; }
.mono { font-family: var(--mono); font-size: 12px; }
.muted { color: var(--fg-muted); font-size: 12px; }
.grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(110px, 1fr));
  gap: 8px;
  margin: 8px 0;
}
.stat {
  background: var(--bg-pill);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 7px 9px;
}
.stat-num { font-size: 17px; font-weight: 700; color: var(--accent); }
.stat-label { font-size: 11px; color: var(--fg-muted); text-transform: uppercase; letter-spacing: 0.03em; }
.badge {
  display: inline-block;
  font-size: 11px;
  padding: 1px 7px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--bg-pill);
}
.badge.ok { color: var(--ok); }
.badge.warn { color: var(--warn); }
.badge.err { color: var(--err); }
ul.list { list-style: none; padding: 0; margin: 4px 0 0; }
ul.list li { padding: 3px 0; border-top: 1px solid var(--border); display: flex; justify-content: space-between; gap: 8px; }
ul.list li:first-child { border-top: none; }
.section-label { font-size: 11px; font-weight: 600; text-transform: uppercase; color: var(--fg-muted); margin: 8px 0 4px; }
`;

const BRIDGE_SCRIPT = `
const pending = new Map();
let nextId = 1;
function post(msg) { window.parent.postMessage(msg, '*'); }
function rpc(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    post({ jsonrpc: '2.0', id, method, params });
  });
}
function applyContext(ctx) {
  if (!ctx) return;
  if (ctx.theme) document.documentElement.dataset.theme = ctx.theme;
  if (ctx.styles && ctx.styles.variables) {
    for (const [k, v] of Object.entries(ctx.styles.variables)) {
      if (typeof v === 'string') document.documentElement.style.setProperty(k, v);
    }
  }
}
function parseResult(result) {
  if (!result) return null;
  if (result.structuredContent && typeof result.structuredContent === 'object') return result.structuredContent;
  const text = result.content && result.content[0] && result.content[0].text;
  if (typeof text === 'string') { try { return JSON.parse(text); } catch { return null; } }
  return null;
}
function reportSize() {
  const height = Math.ceil(document.documentElement.scrollHeight);
  post({ jsonrpc: '2.0', method: 'ui/notifications/size-changed', params: { height } });
}
function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = String(text);
  return node;
}
window.addEventListener('message', (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== 'object') return;
  if (msg.id !== undefined && pending.has(msg.id)) {
    const entry = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) entry.reject(new Error(msg.error.message || 'RPC error'));
    else entry.resolve(msg.result);
    return;
  }
  if (msg.method === 'ping' && msg.id !== undefined) {
    post({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'ui/notifications/host-context-changed') {
    applyContext(msg.params);
  } else if (msg.method === 'ui/notifications/tool-input') {
    if (typeof onToolInput === 'function') onToolInput(msg.params);
  } else if (msg.method === 'ui/notifications/tool-result') {
    const data = parseResult(msg.params);
    if (data && typeof renderData === 'function') { renderData(data); reportSize(); }
  }
});
if (typeof ResizeObserver !== 'undefined') {
  new ResizeObserver(() => reportSize()).observe(document.documentElement);
}
rpc('ui/initialize', {
  appInfo: { name: 'wicker-mcp-app', version: '1.0.0' },
  appCapabilities: {},
  protocolVersion: '2026-01-26'
}).then((res) => {
  if (res && res.hostContext) applyContext(res.hostContext);
  post({ jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} });
  reportSize();
}).catch(() => {});
`;

export function projectDashboardAppHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Wicker Symfony Dashboard</title>
<style>${SHARED_CSS}</style>
</head>
<body>
<div class="header">
  <div class="title"><span>Wicker · Symfony Project Overview</span></div>
  <div class="actions">
    <button id="btn-diag" type="button">Check Diagnostics</button>
    <button id="btn-reindex" type="button">Reindex</button>
  </div>
</div>
<div id="root"><div class="card muted">Waiting for project overview data...</div></div>
<div id="diag-panel"></div>
<script>
${BRIDGE_SCRIPT}
const root = document.getElementById('root');
const diagPanel = document.getElementById('diag-panel');
const btnReindex = document.getElementById('btn-reindex');
const btnDiag = document.getElementById('btn-diag');

function renderData(data) {
  root.replaceChildren();
  const projects = Array.isArray(data.projects) ? data.projects : [];
  if (projects.length === 0) {
    root.append(el('div', 'card muted', 'No Symfony projects detected in this workspace.'));
    return;
  }
  for (const p of projects) {
    const card = el('div', 'card');
    const head = el('div', 'card-title');
    head.append(el('span', 'mono', p.root || 'Symfony project'));
    const badgeCls = p.consolePending ? 'badge warn' : (p.loaderSource === 'console' ? 'badge ok' : 'badge warn');
    const badgeText = p.consolePending ? 'console pending' : ('source: ' + (p.loaderSource || 'unknown'));
    head.append(el('span', badgeCls, badgeText));
    card.append(head);

    const grid = el('div', 'grid');
    const stats = [
      ['Templates', p.templates ? p.templates.files : 0],
      ['Routes', p.routes ? p.routes.count : 0],
      ['Components', p.components ? p.components.count : 0],
      ['Stimulus', p.stimulus ? p.stimulus.count : 0],
      ['Twig Filters', p.twigCallables ? p.twigCallables.filters : '-'],
      ['Twig Functions', p.twigCallables ? p.twigCallables.functions : '-'],
    ];
    for (const [label, val] of stats) {
      const box = el('div', 'stat');
      box.append(el('div', 'stat-num', val));
      box.append(el('div', 'stat-label', label));
      grid.append(box);
    }
    card.append(grid);
    if (p.importMap) card.append(el('div', 'muted', 'Import map: ' + p.importMap));
    if (p.consoleTimings) card.append(el('div', 'muted', 'Console: ' + p.consoleTimings));
    if (p.consoleError) card.append(el('div', 'badge err', 'Console error: ' + p.consoleError));
    root.append(card);
  }
}

btnReindex.addEventListener('click', async () => {
  btnReindex.disabled = true;
  btnReindex.textContent = 'Reindexing...';
  try {
    await rpc('tools/call', { name: 'wicker_reindex', arguments: {} });
    const res = await rpc('tools/call', { name: 'wicker_project_overview', arguments: {} });
    const data = parseResult(res);
    if (data) renderData(data);
  } finally {
    btnReindex.disabled = false;
    btnReindex.textContent = 'Reindex';
    reportSize();
  }
});

btnDiag.addEventListener('click', async () => {
  btnDiag.disabled = true;
  try {
    const res = await rpc('tools/call', { name: 'wicker_diagnostics', arguments: {} });
    const data = parseResult(res);
    diagPanel.replaceChildren();
    const card = el('div', 'card');
    const items = (data && Array.isArray(data.diagnostics)) ? data.diagnostics : [];
    card.append(el('div', 'card-title', 'Open-document Diagnostics (' + items.length + ')'));
    if (items.length === 0) {
      card.append(el('div', 'muted', 'No active Wicker diagnostics on open documents.'));
    } else {
      const list = el('ul', 'list');
      for (const d of items.slice(0, 30)) {
        const li = el('li');
        li.append(el('span', 'mono', (d.file || '') + ':' + (d.line || 1) + ': ' + (d.message || '')));
        li.append(el('span', 'badge ' + (d.severity === 'error' ? 'err' : 'warn'), d.severity || 'info'));
        list.append(li);
      }
      card.append(list);
    }
    diagPanel.append(card);
  } finally {
    btnDiag.disabled = false;
    reportSize();
  }
});
</script>
</body>
</html>`;
}

export function pageGraphAppHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Wicker Page Dependency Graph</title>
<style>${SHARED_CSS}</style>
</head>
<body>
<div class="header">
  <div class="title"><span>Wicker · Page Dependency Graph</span></div>
</div>
<div id="root"><div class="card muted">Waiting for page dependency data...</div></div>
<script>
${BRIDGE_SCRIPT}
const root = document.getElementById('root');

function onToolInput(params) {
  const args = params && params.arguments;
  if (args && args.template) {
    root.replaceChildren(el('div', 'card muted', 'Tracing dependencies for ' + args.template + '...'));
    reportSize();
  }
}

function addListSection(parent, label, items, renderItem) {
  parent.append(el('div', 'section-label', label + ' (' + items.length + ')'));
  if (items.length === 0) {
    parent.append(el('div', 'muted', 'None'));
    return;
  }
  const ul = el('ul', 'list');
  for (const item of items) { ul.append(renderItem(item)); }
  parent.append(ul);
}

function renderData(data) {
  root.replaceChildren();
  if (data.error) {
    root.append(el('div', 'card badge err', data.error));
    return;
  }
  const header = el('div', 'card');
  header.append(el('div', 'card-title mono', data.template || 'Template'));
  if (data.projectPath) header.append(el('div', 'muted mono', data.projectPath));
  root.append(header);

  const assets = el('div', 'card');
  addListSection(assets, 'Importmap Entrypoints', data.entrypoints || [], (ep) => {
    const li = el('li');
    li.append(el('span', 'mono', typeof ep === 'string' ? ep : (ep.name || ep.specifier || JSON.stringify(ep))));
    if (ep && ep.projectPath) li.append(el('span', 'muted mono', ep.projectPath));
    return li;
  });
  addListSection(assets, 'Scripts', data.scripts || [], (s) => {
    const li = el('li');
    li.append(el('span', 'mono', s.projectPath || String(s)));
    if (s.reason) li.append(el('span', 'muted', s.reason));
    return li;
  });
  addListSection(assets, 'Stylesheets', data.styles || [], (s) => {
    const li = el('li');
    li.append(el('span', 'mono', s.projectPath || String(s)));
    if (s.reason) li.append(el('span', 'muted', s.reason));
    return li;
  });
  root.append(assets);

  const ctrls = data.stimulusControllers || [];
  const stim = el('div', 'card');
  addListSection(stim, 'Stimulus Controllers', ctrls, (c) => {
    const li = el('li');
    const left = el('div');
    left.append(el('span', 'mono', c.name));
    if (c.projectPath) left.append(el('div', 'muted mono', c.projectPath));
    li.append(left);
    const wiringCount = Array.isArray(c.wiring) ? c.wiring.length : 0;
    li.append(el('span', 'badge ok', wiringCount + ' bindings'));
    return li;
  });
  root.append(stim);
}
</script>
</body>
</html>`;
}
