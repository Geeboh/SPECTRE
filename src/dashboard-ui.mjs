export const DASHBOARD_HTML = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>SPECTRE dashboard</title>
<style>
:root { color-scheme: dark; font-family: system-ui, sans-serif; background:#0f172a; color:#e2e8f0; }
* { box-sizing:border-box; }
[hidden] { display:none !important; }
body { margin:0; min-height:100vh; background:#0f172a; }
button, input, select { font:inherit; }
button { cursor:pointer; }
.topbar { display:flex; justify-content:space-between; gap:1rem; align-items:center; padding:1rem 1.25rem; border-bottom:1px solid #334155; background:#111827; position:sticky; top:0; z-index:2; }
.brand { font-weight:800; letter-spacing:.04em; }
.status { color:#94a3b8; font-size:.9rem; }
.layout { display:grid; grid-template-columns:220px minmax(0,1fr); min-height:calc(100vh - 65px); }
nav { padding:1rem .75rem; border-right:1px solid #334155; background:#111827; }
nav button { width:100%; text-align:left; color:#cbd5e1; background:transparent; border:0; border-radius:.5rem; padding:.65rem .75rem; margin-bottom:.3rem; }
nav button[aria-current=true], nav button:hover { background:#1e293b; color:#fff; }
main { max-width:1280px; width:100%; padding:1.25rem; margin:0 auto; }
.view { display:none; }
.view.active { display:block; }
.cards { display:grid; grid-template-columns:repeat(auto-fit,minmax(170px,1fr)); gap:.75rem; margin:1rem 0; }
.card, .panel { background:#111827; border:1px solid #334155; border-radius:.65rem; padding:1rem; }
.card strong { display:block; font-size:1.6rem; margin-top:.3rem; }
.muted { color:#94a3b8; }
.table-wrap { overflow:auto; border:1px solid #334155; border-radius:.65rem; }
table { width:100%; border-collapse:collapse; min-width:560px; }
th, td { padding:.7rem .8rem; text-align:left; border-bottom:1px solid #1e293b; }
th { color:#94a3b8; font-size:.8rem; text-transform:uppercase; letter-spacing:.05em; }
tr[data-clickable=true] { cursor:pointer; }
tr[data-clickable=true]:hover { background:#1e293b; }
.badge { display:inline-block; border-radius:999px; padding:.2rem .55rem; font-size:.78rem; background:#334155; }
.badge.ready, .badge.passed { background:#14532d; color:#bbf7d0; }
.badge.failed, .badge.canceled { background:#7f1d1d; color:#fecaca; }
.badge.queued, .badge.inconclusive { background:#78350f; color:#fde68a; }
.toolbar { display:flex; flex-wrap:wrap; align-items:center; gap:.5rem; margin:1rem 0; }
.toolbar button, form button { border:1px solid #475569; border-radius:.45rem; padding:.55rem .75rem; color:#e2e8f0; background:#1e293b; }
.field { display:grid; gap:.35rem; max-width:360px; margin-bottom:1rem; }
.field input, .field select { color:#e2e8f0; background:#0f172a; border:1px solid #475569; border-radius:.4rem; padding:.55rem; }
pre { overflow:auto; white-space:pre-wrap; word-break:break-word; background:#0b1220; padding:.75rem; border-radius:.45rem; }
.detail-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(230px,1fr)); gap:.75rem; }
.login { max-width:480px; margin:8vh auto; }
.alert { color:#fecaca; background:#450a0a; border:1px solid #991b1b; border-radius:.45rem; padding:.7rem; margin:.75rem 0; }
.event-list { max-height:260px; overflow:auto; display:grid; gap:.4rem; }
.event { border-left:3px solid #38bdf8; padding:.4rem .6rem; background:#0f172a; }
@media (max-width:760px) { .layout { grid-template-columns:1fr; } nav { display:flex; overflow:auto; gap:.4rem; border-right:0; border-bottom:1px solid #334155; } nav button { min-width:max-content; margin:0; } main { padding:.8rem; } }
</style>
</head>
<body>
<header class="topbar"><div class="brand">SPECTRE</div><div id="connection" class="status">Disconnected</div></header>
<div id="login" class="login panel">
  <h1>Connect to SPECTRE</h1><p class="muted">Enter the local dashboard token. No browser cookies or page content are shown here.</p>
  <form id="login-form"><label class="field">Token<input id="token" type="password" autocomplete="off" required></label><label class="field">Role<select id="role"><option>viewer</option><option>operator</option><option>administrator</option></select></label><button>Connect</button></form><p id="login-error" class="alert" hidden></p>
</div>
<div id="app" class="layout" hidden>
<nav aria-label="Dashboard views"><button data-view="overview" aria-current="true">Overview</button><button data-view="sessions">Sessions</button><button data-view="runs">Runs &amp; audits</button><button data-view="evidence">Evidence</button><button data-view="settings">Settings</button></nav>
<main>
<section id="view-overview" class="view active"><h1>Overview</h1><div class="toolbar"><button id="refresh">Refresh</button><span class="muted">Live metadata. Raw browser data stays local.</span></div><div class="cards"><div class="card">Sessions<strong id="session-count">0</strong></div><div class="card">Jobs<strong id="job-count">0</strong></div><div class="card">Ready sessions<strong id="ready-count">0</strong></div><div class="card">Queued jobs<strong id="queued-count">0</strong></div></div><div class="panel"><h2>Event stream</h2><div id="events" class="event-list"><span class="muted">No events yet.</span></div></div></section>
<section id="view-sessions" class="view"><h1>Sessions</h1><div id="sessions-table" class="table-wrap"></div><div id="session-detail" class="panel" hidden></div></section>
<section id="view-runs" class="view"><h1>Runs &amp; audits</h1><div id="runs-table" class="table-wrap"></div><div id="run-detail" class="panel" hidden></div></section>
<section id="view-evidence" class="view"><h1>Evidence</h1><div id="evidence-detail" class="panel"><p class="muted">Select an evidence reference from a run.</p></div></section>
<section id="view-settings" class="view"><h1>Settings</h1><form id="settings-form" class="panel"><label class="field">Theme<select id="setting-theme"><option value="system">System</option><option value="dark">Dark</option><option value="light">Light</option></select></label><label class="field">Retention days<input id="setting-retention" type="number" min="1" max="3650"></label><label class="field">Maximum concurrent jobs<input id="setting-jobs" type="number" min="1" max="32"></label><button>Save settings</button><p id="settings-message" class="muted"></p></form></section>
</main></div>
<script nonce="__SPECTRE_NONCE__">
(() => {
  const state = { token: sessionStorage.getItem('spectre-token') || '', role: sessionStorage.getItem('spectre-role') || 'viewer', cursor: 0, sessions: [], jobs: [] };
  const $ = id => document.getElementById(id);
  const escapeHtml = value => String(value ?? '').replace(/[&<>'"]/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[char]));
  const authHeaders = () => ({ authorization: 'Bearer ' + state.token, 'x-spectre-role': state.role });
  async function request(path, options = {}) {
    const response = await fetch(path, { ...options, headers: { ...authHeaders(), ...(options.headers || {}) } });
    if (response.status === 401) throw new Error('AUTH_REQUIRED');
    const body = await response.json();
    if (!response.ok) throw new Error(body.error?.message || 'Request failed');
    return body;
  }
  function showLogin(message = '') { $('login').hidden = false; $('app').hidden = true; $('login-error').hidden = !message; $('login-error').textContent = message; }
  function showApp() { $('login').hidden = true; $('app').hidden = false; $('connection').textContent = 'Connected as ' + state.role; }
  function badge(value) { return '<span class="badge ' + escapeHtml(value) + '">' + escapeHtml(value) + '</span>'; }
  function renderTables() {
    $('session-count').textContent = state.sessions.length; $('job-count').textContent = state.jobs.length;
    $('ready-count').textContent = state.sessions.filter(item => item.state === 'ready').length; $('queued-count').textContent = state.jobs.filter(item => item.state === 'queued').length;
    $('sessions-table').innerHTML = '<table><thead><tr><th>Session</th><th>State</th><th>Engine</th><th>Source</th></tr></thead><tbody>' + state.sessions.map(item => '<tr data-clickable="true" data-session="' + escapeHtml(item.session_id) + '"><td>' + escapeHtml(item.session_id) + '</td><td>' + badge(item.state) + '</td><td>' + escapeHtml(item.browser_engine || item.engine || 'unknown') + '</td><td>metadata</td></tr>').join('') + '</tbody></table>';
    $('runs-table').innerHTML = '<table><thead><tr><th>Run</th><th>Status</th><th>Revision</th></tr></thead><tbody>' + state.jobs.map(item => '<tr data-clickable="true" data-run="' + escapeHtml(item.job_id || item.run_id) + '"><td>' + escapeHtml(item.job_id || item.run_id) + '</td><td>' + badge(item.state || item.status) + '</td><td>' + escapeHtml(item.revision) + '</td></tr>').join('') + '</tbody></table>';
    document.querySelectorAll('[data-session]').forEach(row => row.addEventListener('click', () => openSession(row.dataset.session)));
    document.querySelectorAll('[data-run]').forEach(row => row.addEventListener('click', () => openRun(row.dataset.run)));
  }
  async function loadOverview() { const body = await request('/v1/overview'); state.sessions = body.sessions || []; state.jobs = body.jobs || []; renderTables(); }
  async function openSession(id) { const body = await request('/v1/sessions/' + encodeURIComponent(id)); $('session-detail').hidden = false; $('session-detail').innerHTML = '<h2>Live session metadata</h2><div class="detail-grid"><div>Session<strong>' + escapeHtml(body.session_id) + '</strong></div><div>State<strong>' + badge(body.state) + '</strong></div><div>URL<strong>' + escapeHtml(body.url || 'not available') + '</strong></div><div>Source<strong>' + escapeHtml(body.source || 'metadata') + '</strong></div></div><p class="muted">Live browser content is not streamed in this view.</p>'; switchView('sessions'); }
  async function openRun(id) { const body = await request('/v1/runs/' + encodeURIComponent(id)); $('run-detail').hidden = false; $('run-detail').innerHTML = '<h2>Run drilldown</h2><pre>' + escapeHtml(JSON.stringify(body, null, 2)) + '</pre>'; switchView('runs'); }
  async function loadSettings() { const body = await request('/v1/settings'); $('setting-theme').value = body.theme || 'system'; $('setting-retention').value = body.retention_days || 30; $('setting-jobs').value = body.max_concurrent_jobs || 1; }
  async function connectEvents() { try { const response = await fetch('/v1/events?cursor=' + state.cursor, { headers: authHeaders() }); if (!response.ok || !response.body) return; const reader = response.body.getReader(); const decoder = new TextDecoder(); let buffer = ''; while (true) { const part = await reader.read(); if (part.done) break; buffer += decoder.decode(part.value, { stream: true }); const blocks = buffer.split('\n\n'); buffer = blocks.pop(); blocks.forEach(block => { const id = block.match(/^id: (.+)$/m)?.[1]; const event = block.match(/^event: (.+)$/m)?.[1]; const data = block.match(/^data: (.+)$/m)?.[1]; if (id) state.cursor = Number(id); if (data) { const item = JSON.parse(data); const node = document.createElement('div'); node.className = 'event'; node.textContent = (event || 'event') + ': ' + item.summary; $('events').prepend(node); } }); } } catch {} }
  function switchView(name) { document.querySelectorAll('.view').forEach(view => view.classList.toggle('active', view.id === 'view-' + name)); document.querySelectorAll('nav button').forEach(button => button.setAttribute('aria-current', String(button.dataset.view === name))); if (name === 'settings') loadSettings().catch(error => { $('settings-message').textContent = error.message; }); }
  document.querySelectorAll('nav button').forEach(button => button.addEventListener('click', () => switchView(button.dataset.view)));
  $('refresh').addEventListener('click', () => loadOverview().catch(error => showLogin(error.message)));
  $('login-form').addEventListener('submit', event => { event.preventDefault(); state.token = $('token').value; state.role = $('role').value; sessionStorage.setItem('spectre-token', state.token); sessionStorage.setItem('spectre-role', state.role); loadOverview().then(() => { showApp(); connectEvents(); }).catch(error => showLogin(error.message)); });
  $('settings-form').addEventListener('submit', async event => { event.preventDefault(); try { const body = await request('/v1/settings', { method:'PATCH', headers:{'content-type':'application/json'}, body:JSON.stringify({ theme:$('setting-theme').value, retention_days:Number($('setting-retention').value), max_concurrent_jobs:Number($('setting-jobs').value) }) }); $('settings-message').textContent = 'Saved at ' + new Date().toLocaleTimeString(); $('setting-retention').value = body.retention_days; } catch (error) { $('settings-message').textContent = error.message; } });
  if (state.token) loadOverview().then(() => { showApp(); connectEvents(); }).catch(() => showLogin('Authentication required'));
})();
</script>
</body>
</html>`;
