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
 .preview-frame { display:block; width:min(100%,1280px); max-height:720px; object-fit:contain; border:1px solid #475569; background:#0b1220; }
 .preview-wrap { position:relative; width:min(100%,1280px); overflow:hidden; }
 .preview-outline { position:absolute; box-sizing:border-box; border:2px solid #fb923c; pointer-events:none; }
 .preview-selector { display:grid; grid-template-columns:minmax(0,1fr) auto; gap:.5rem; align-items:end; }
.lab-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(180px,1fr)); gap:.5rem; align-items:end; }
.lab-grid .field { margin:0; }
.candidate-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(260px,1fr)); gap:.75rem; margin-top:.75rem; }
.candidate-grid img { width:100%; max-height:360px; }
.login { max-width:480px; margin:8vh auto; }
.alert { color:#fecaca; background:#450a0a; border:1px solid #991b1b; border-radius:.45rem; padding:.7rem; margin:.75rem 0; }
@media (max-width:760px) { .preview-selector { grid-template-columns:1fr; } }
.event-list { max-height:260px; overflow:auto; display:grid; gap:.4rem; }
.event { border-left:3px solid #38bdf8; padding:.4rem .6rem; background:#0f172a; }
@media (max-width:760px) { .layout { grid-template-columns:1fr; } nav { display:flex; overflow:auto; gap:.4rem; border-right:0; border-bottom:1px solid #334155; } nav button { min-width:max-content; margin:0; } main { padding:.8rem; } }
</style>
</head>
<body>
<header class="topbar"><div class="brand">SPECTRE</div><div id="connection" class="status">Disconnected</div></header>
<div id="login" class="login panel">
  <h1>Connect to SPECTRE</h1><p class="muted">Enter the local dashboard token. No browser cookies or page content are shown here.</p>
  <form id="login-form"><label class="field">Token<input id="token" type="password" autocomplete="off" required></label><button>Connect</button></form><p id="login-error" class="alert" hidden></p>
</div>
<div id="app" class="layout" hidden>
<nav aria-label="Dashboard views"><button data-view="overview" aria-current="true">Overview</button><button data-view="sessions">Sessions</button><button data-view="runs">Runs &amp; audits</button><button data-view="evidence">Evidence</button><button data-view="settings">Settings</button><button data-view="system">System</button></nav>
<main>
<section id="view-overview" class="view active"><h1>Overview</h1><div class="toolbar"><button id="refresh">Refresh</button><span class="muted">Live metadata. Raw browser data stays local.</span></div><div class="cards"><div class="card">Sessions<strong id="session-count">0</strong></div><div class="card">Jobs<strong id="job-count">0</strong></div><div class="card">Ready sessions<strong id="ready-count">0</strong></div><div class="card">Queued jobs<strong id="queued-count">0</strong></div></div><div class="panel"><h2>Session activity</h2><p class="muted">Operator, session, and preview events. Live CSS experiments run in isolated candidate sessions.</p><div id="events" class="event-list"><span class="muted">No events yet.</span></div></div></section>
<section id="view-sessions" class="view"><h1>Sessions</h1><div id="sessions-table" class="table-wrap"></div><div id="session-detail" class="panel" hidden></div></section>
<section id="view-runs" class="view"><h1>Runs &amp; audits</h1><div id="runs-table" class="table-wrap"></div><div id="run-detail" class="panel" hidden></div></section>
<section id="view-evidence" class="view"><h1>Evidence</h1><div id="evidence-detail" class="panel"><p class="muted">Select an evidence reference from a run.</p></div></section>
<section id="view-settings" class="view"><h1>Settings</h1><form id="settings-form" class="panel"><label class="field">Theme<select id="setting-theme"><option value="system">System</option><option value="dark">Dark</option><option value="light">Light</option></select></label><label class="field">Retention days<input id="setting-retention" type="number" min="1" max="3650"></label><label class="field">Maximum concurrent jobs<input id="setting-jobs" type="number" min="1" max="32"></label><button>Save settings</button><p id="settings-message" class="muted"></p></form></section>
<section id="view-system" class="view"><h1>System lifecycle</h1><p class="muted">Installation and service health. Unknown states remain explicit; page content is never included.</p><div class="toolbar"><button id="lifecycle-refresh">Refresh status</button><button id="lifecycle-export">Download redacted diagnostics</button></div><p id="lifecycle-message" role="status"></p><section id="lifecycle-status" aria-label="Lifecycle status" aria-live="polite">Not loaded.</section></section>
</main></div>
<script nonce="__SPECTRE_NONCE__">
(() => {
  const state = { token: sessionStorage.getItem('spectre-token') || '', cursor: 0, sessions: [], jobs: [], role: '', lab: null, candidateFrames: new Map(), preview: { sessionId: '', enabled: false, timer: null, freshnessTimer: null, controller: null, objectUrl: '', lastStarted: 0 } };
  sessionStorage.removeItem('spectre-role');
  const $ = id => document.getElementById(id);
  const escapeHtml = value => String(value ?? '').replace(/[&<>'"]/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[char]));
  const authHeaders = () => ({ authorization: 'Bearer ' + state.token });
  async function request(path, options = {}) {
    const response = await fetch(path, { ...options, headers: { ...authHeaders(), ...(options.headers || {}) } });
    if (response.status === 401) throw new Error('AUTH_REQUIRED');
    const body = await response.json();
    if (!response.ok) throw new Error(body.error?.message || 'Request failed');
    return body;
  }
  function showLogin(message = '') { $('login').hidden = false; $('app').hidden = true; $('login-error').hidden = !message; $('login-error').textContent = message; }
  function showApp(role) { state.role = role; $('login').hidden = true; $('app').hidden = false; $('connection').textContent = 'Connected as ' + role; }
  async function connectEvents() {
    const response = await fetch('/v1/events?cursor=' + state.cursor, { headers: authHeaders() });
    if (!response.ok || !response.body) throw new Error('Event feed unavailable');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let pending = '';
    while (state.token) {
      const { done, value } = await reader.read();
      if (done) return;
      pending += decoder.decode(value, { stream: true });
      let boundary;
      while ((boundary = pending.indexOf('\n\n')) !== -1) {
        const message = pending.slice(0, boundary);
        pending = pending.slice(boundary + 2);
        let type = 'message';
        let data = '';
        for (const line of message.split('\n')) {
          if (line.startsWith('id:')) state.cursor = Number(line.slice(3).trim()) || state.cursor;
          else if (line.startsWith('event:')) type = line.slice(6).trim();
          else if (line.startsWith('data:')) data += line.slice(5).trim();
        }
        if (!data) continue;
        let detail;
        try { detail = JSON.parse(data); } catch { continue; }
        const item = document.createElement('div');
        item.className = 'event';
        item.textContent = type + ': ' + String(detail.summary ?? '').slice(0, 256);
        $('events').prepend(item);
        while ($('events').children.length > 50) $('events').lastElementChild.remove();
      }
    }
  }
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
  function setPreviewStatus(status, time = '') { $('preview-status').textContent = status; $('preview-time').textContent = time ? 'Captured ' + new Date(time).toLocaleTimeString() : ''; }
  async function stopPreview(disable = true) {
    const preview = state.preview;
    clearTimeout(preview.timer);
    clearTimeout(preview.freshnessTimer);
    preview.controller?.abort();
    preview.controller = null;
    if (disable && preview.sessionId) {
      request('/v1/sessions/' + encodeURIComponent(preview.sessionId) + '/live-preview', { method: 'DELETE' }).catch(() => {});
    }
    preview.enabled = false;
    preview.sessionId = '';
    if ($('preview-outline')) $('preview-outline').hidden = true;
    if ($('preview-geometry')) $('preview-geometry').textContent = '';
    if (preview.objectUrl) URL.revokeObjectURL(preview.objectUrl);
    preview.objectUrl = '';
    if ($('preview-frame')) { $('preview-frame').src = ''; $('preview-frame').hidden = true; }
    if ($('preview-status')) setPreviewStatus('Disconnected');
  }
  async function capturePreview() {
    const preview = state.preview;
    if (!preview.enabled || preview.controller) return;
    const delay = Math.max(0, 250 - (Date.now() - preview.lastStarted));
    if (delay) {
      clearTimeout(preview.timer);
      preview.timer = setTimeout(capturePreview, delay);
      return;
    }
    preview.lastStarted = Date.now();
    const controller = new AbortController();
    preview.controller = controller;
    try {
      const response = await fetch('/v1/sessions/' + encodeURIComponent(preview.sessionId) + '/live-preview/frame', { headers: authHeaders(), signal: controller.signal, cache: 'no-store' });
      if (!response.ok) {
        const body = await response.json();
        const code = body.error?.code || '';
        if (code === 'ACTION_TIMEOUT' && preview.objectUrl) {
          setPreviewStatus('Stale', $('preview-time').dataset.captured || '');
        } else {
          if (preview.objectUrl) URL.revokeObjectURL(preview.objectUrl);
          preview.objectUrl = '';
          $('preview-frame').src = '';
          $('preview-frame').hidden = true;
          $('preview-outline').hidden = true;
          $('preview-geometry').textContent = '';
          setPreviewStatus('Disconnected');
        }
        preview.enabled = false;
        request('/v1/sessions/' + encodeURIComponent(preview.sessionId) + '/live-preview', { method: 'DELETE' }).catch(() => {});
        return;
      }
      const blob = await response.blob();
      if (controller.signal.aborted || !preview.enabled) return;
      if (preview.objectUrl) URL.revokeObjectURL(preview.objectUrl);
      preview.objectUrl = URL.createObjectURL(blob);
      $('preview-frame').src = preview.objectUrl;
      $('preview-frame').hidden = false;
      const captured = response.headers.get('x-spectre-captured-at');
      $('preview-time').dataset.captured = captured || '';
      const documentGeneration = Number(response.headers.get('x-spectre-document-generation'));
      if (state.lab?.sessionId === preview.sessionId && Number.isInteger(documentGeneration)) {
        state.lab.baselineDocumentGeneration = documentGeneration;
        sessionStorage.setItem('spectre-lab:' + state.lab.sessionId, JSON.stringify(state.lab));
      }
      setPreviewStatus('LIVE', captured || '');
      clearTimeout(preview.freshnessTimer);
      preview.freshnessTimer = setTimeout(() => {
        if (preview.enabled && preview.objectUrl) setPreviewStatus('Stale', $('preview-time').dataset.captured || '');
      }, 1000);
    } catch (error) {
      if (error.name !== 'AbortError') {
        setPreviewStatus(preview.objectUrl ? 'Stale' : 'Disconnected', $('preview-time').dataset.captured || '');
        preview.enabled = false;
        request('/v1/sessions/' + encodeURIComponent(preview.sessionId) + '/live-preview', { method: 'DELETE' }).catch(() => {});
      }
    } finally {
      if (preview.controller === controller) preview.controller = null;
      if (preview.enabled) {
        preview.timer = setTimeout(capturePreview, Math.max(0, 250 - (Date.now() - preview.lastStarted)));
      }
    }
  }
  async function selectPreviewTarget() {
    const preview = state.preview;
    const selector = $('preview-selector').value.trim();
    if (!selector || selector.length > 256) { $('preview-geometry').textContent = 'Enter a CSS selector up to 256 characters.'; return; }
    const image = $('preview-frame');
    if (!image.naturalWidth) { $('preview-geometry').textContent = 'Start Live Lab and wait for a frame first.'; return; }
    try {
      const target = await request('/v1/sessions/' + encodeURIComponent(preview.sessionId) + '/live-preview/selection?selector=' + encodeURIComponent(selector));
      const scaleX = image.clientWidth / image.naturalWidth;
      const scaleY = image.clientHeight / image.naturalHeight;
      const outline = $('preview-outline');
      outline.style.left = target.box.x * scaleX + 'px';
      outline.style.top = target.box.y * scaleY + 'px';
      outline.style.width = target.box.width * scaleX + 'px';
      outline.style.height = target.box.height * scaleY + 'px';
      outline.hidden = false;
      $('preview-geometry').textContent = 'Selected ' + target.selector + ': x=' + target.box.x.toFixed(1) + ' y=' + target.box.y.toFixed(1) + ' width=' + target.box.width.toFixed(1) + ' height=' + target.box.height.toFixed(1);
    } catch (error) {
      $('preview-outline').hidden = true;
      $('preview-geometry').textContent = error.message || 'Target selection failed.';
    }
  }
  async function enablePreview() {
    const preview = state.preview;
    if (!preview.sessionId || preview.enabled) return;
    try {
      await request('/v1/sessions/' + encodeURIComponent(preview.sessionId) + '/live-preview', { method: 'PUT' });
      preview.enabled = true;
      setPreviewStatus('Waiting for frame');
      capturePreview();
    } catch (error) { setPreviewStatus('Disconnected'); }
  }
  function activeLabCandidate() {
    return state.lab.candidates.find(candidate => candidate.candidateId === state.lab.activeCandidateId);
  }
  async function runLab(operation, input = {}) {
    const lab = state.lab;
    const candidate = activeLabCandidate();
    const noCandidate = operation === 'compare' || operation === 'close';
    const expected = noCandidate
      ? { session_revision: lab.sessionRevision }
      : operation === 'fork'
        ? { session_revision: lab.sessionRevision, candidate_revision: 0, document_generation: lab.baselineDocumentGeneration }
        : { session_revision: lab.sessionRevision, candidate_revision: candidate.revision, document_generation: candidate.documentGeneration };
    const command = {
      schema_version: '1.0',
      request_id: crypto.randomUUID(),
      operation,
      session_id: lab.sessionId,
      ...(!noCandidate ? { candidate_id: lab.activeCandidateId } : {}),
      ...( ['patch', 'undo', 'redo', 'reset', 'viewport', 'fork', 'compare'].includes(operation) ? { idempotency_key: operation === 'fork' ? (candidate.forkKey ||= crypto.randomUUID()) : crypto.randomUUID() } : {}),
      expected,
      input,
    };
    const result = await request('/v1/lab', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(command) });
    if (operation === 'fork') {
      candidate.candidateSessionId = result.result.candidate_session_id;
      candidate.revision = result.result.candidate_revision;
      candidate.documentGeneration = result.result.document_generation;
    } else if (!noCandidate) {
      candidate.revision = result.revision;
      candidate.documentGeneration = result.document_generation;
    }
    sessionStorage.setItem('spectre-lab:' + lab.sessionId, JSON.stringify(lab));
    return result;
  }
  function labCandidateFrame(candidate) {
    const key = JSON.stringify([state.lab.sessionId, candidate.candidateId]);
    let frame = state.candidateFrames.get(key);
    if (!frame) {
      frame = { consented: false, objectUrl: '', status: '', image: null, statusElement: null, controller: null, lastStarted: 0 };
      state.candidateFrames.set(key, frame);
    }
    return frame;
  }
  function clearOtherCandidateFrames(sessionId) {
    for (const [key, frame] of state.candidateFrames) {
      const [candidateSessionId, candidateId] = JSON.parse(key);
      if (candidateSessionId === sessionId) continue;
      frame.controller?.abort();
      if (frame.consented) {
        const consent = '/v1/sessions/' + encodeURIComponent(candidateSessionId) + '/candidates/' + encodeURIComponent(candidateId) + '/consent';
        request(consent, { method: 'DELETE' }).catch(() => {});
      }
      if (frame.objectUrl) URL.revokeObjectURL(frame.objectUrl);
      state.candidateFrames.delete(key);
    }
  }
  function saveLabState() {
    sessionStorage.setItem('spectre-lab:' + state.lab.sessionId, JSON.stringify(state.lab));
  }
  function renderLabCandidates() {
    const select = $('lab-candidate');
    const grid = $('candidate-grid');
    select.replaceChildren();
    grid.replaceChildren();
    for (const [index, candidate] of state.lab.candidates.entries()) {
      const option = document.createElement('option');
      option.value = candidate.candidateId;
      option.textContent = 'Candidate ' + (index + 1) + ' (' + candidate.candidateId + ')';
      select.append(option);
      const card = document.createElement('article');
      card.className = 'panel';
      card.dataset.candidateId = candidate.candidateId;
      const heading = document.createElement('h5');
      heading.textContent = option.textContent;
      const label = document.createElement('label');
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.disabled = !candidate.candidateSessionId;
      checkbox.setAttribute('aria-label', 'Allow this dashboard to view ' + option.textContent + ' frame');
      const frame = labCandidateFrame(candidate);
      checkbox.checked = frame.consented;
      label.append(checkbox, document.createTextNode(' Allow frame access'));
      const status = document.createElement('p');
      status.setAttribute('role', 'status');
      status.textContent = frame.status || 'No candidate frame captured.';
      const image = document.createElement('img');
      image.className = 'preview-frame';
      image.alt = option.textContent + ' viewport';
      image.hidden = !frame.objectUrl;
      if (frame.objectUrl) image.src = frame.objectUrl;
      image.dataset.candidateFrame = candidate.candidateId;
      frame.image = image;
      frame.statusElement = status;
      checkbox.addEventListener('change', () => changeCandidateFrameConsent(candidate, checkbox, frame));
      card.append(heading, label, status, image);
      grid.append(card);
    }
    if (!state.lab.candidates.length) {
      const empty = document.createElement('p');
      empty.textContent = 'Create a candidate to begin an isolated experiment.';
      grid.append(empty);
      $('candidate-capture-status').textContent = '';
      select.disabled = true;
    } else {
      select.disabled = false;
      select.value = state.lab.activeCandidateId;
    }
  }
  async function changeCandidateFrameConsent(candidate, checkbox, frame) {
    const consent = '/v1/sessions/' + encodeURIComponent(state.lab.sessionId) + '/candidates/' + encodeURIComponent(candidate.candidateId) + '/consent';
    try {
      await request(consent, { method: checkbox.checked ? 'PUT' : 'DELETE' });
      frame.consented = checkbox.checked;
      if (!checkbox.checked) {
        if (frame.objectUrl) URL.revokeObjectURL(frame.objectUrl);
        frame.controller?.abort();
        frame.controller = null;
        frame.objectUrl = '';
        frame.image.hidden = true;
        frame.image.removeAttribute('src');
        frame.status = 'Frame consent revoked.';
      } else {
        frame.status = 'Consent granted. Capture this candidate frame when ready.';
      }
      frame.statusElement.textContent = frame.status;
    } catch (error) {
      checkbox.checked = !checkbox.checked;
      frame.statusElement.textContent = error.message;
    }
  }
  async function forkLabCandidate() {
    const candidate = activeLabCandidate();
    if (!candidate) throw new Error('Create a candidate before editing.');
    if (candidate.candidateSessionId) return;
    await runLab('fork');
    $('lab-message').textContent = 'Isolated candidate forked at the baseline viewport.';
    renderLabCandidates();
  }
  async function addLabCandidate() {
    if (!state.lab.baselineDocumentGeneration) {
      $('lab-message').textContent = 'Start Live Lab and wait for a frame before creating a candidate.';
      return;
    }
    if (state.lab.candidates.length >= 3) {
      $('lab-message').textContent = 'A baseline can have at most three candidates.';
      return;
    }
    const candidate = { candidateId: 'candidate-' + crypto.randomUUID(), candidateSessionId: '', revision: 0, documentGeneration: 0 };
    state.lab.candidates.push(candidate);
    state.lab.activeCandidateId = candidate.candidateId;
    saveLabState();
    renderLabCandidates();
    try {
      await forkLabCandidate();
    } catch (error) {
      $('lab-message').textContent = error.message;
    }
  }
  async function ensureLabCandidate() {
    if (!state.lab.candidates.length) {
      if (!state.lab.baselineDocumentGeneration) throw new Error('Start Live Lab and wait for a frame before creating a candidate.');
      await addLabCandidate();
      if (!state.lab.candidates.length) throw new Error('Candidate limit reached.');
    }
    await forkLabCandidate();
  }
  async function showLabComparison() {
    try {
      await ensureLabCandidate();
      const candidates = state.lab.candidates.filter(candidate => candidate.candidateSessionId);
      const selected = candidates.filter(candidate => labCandidateFrame(candidate).consented);
      if (!selected.length) {
        $('candidate-capture-status').textContent = 'Grant frame consent for at least one candidate.';
        return;
      }
      const comparison = await runLab('compare', { candidate_ids: candidates.map(candidate => candidate.candidateId) });
      const revisions = new Map(comparison.result.candidates.map(candidate => [candidate.candidate_id, candidate.revision]));
      for (const candidate of candidates) candidate.revision = revisions.get(candidate.candidateId) ?? candidate.revision;
      saveLabState();
      let captured = 0;
      for (const candidate of selected) {
        const frame = labCandidateFrame(candidate);
        if (!frame.consented || frame.controller) continue;
        frame.status = 'Capturing candidate revision ' + candidate.revision + '.';
        frame.statusElement.textContent = frame.status;
        const path = '/v1/sessions/' + encodeURIComponent(state.lab.sessionId) + '/candidates/' + encodeURIComponent(candidate.candidateId);
        const controller = new AbortController();
        frame.controller = controller;
        try {
          const delay = Math.max(0, 300 - (Date.now() - frame.lastStarted));
          if (delay) await new Promise(resolve => {
            const timer = setTimeout(resolve, delay);
            controller.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
          });
          if (controller.signal.aborted || !frame.consented) continue;
          frame.lastStarted = Date.now();
          const response = await fetch(path + '/frame', { headers: authHeaders(), cache: 'no-store', signal: controller.signal });
          if (!response.ok) throw new Error((await response.json()).error?.message || 'Candidate frame failed');
          const blob = await response.blob();
          if (controller.signal.aborted || !frame.consented || !frame.image.isConnected) continue;
          const objectUrl = URL.createObjectURL(blob);
          if (frame.objectUrl) URL.revokeObjectURL(frame.objectUrl);
          frame.objectUrl = objectUrl;
          frame.image.src = objectUrl;
          frame.image.hidden = false;
          candidate.documentGeneration = Number(response.headers.get('x-spectre-document-generation')) || candidate.documentGeneration;
          frame.status = 'Candidate revision ' + candidate.revision + ' captured.';
          frame.statusElement.textContent = frame.status;
          captured += 1;
          saveLabState();
        } catch (error) {
          if (error.name !== 'AbortError') {
            frame.status = error.message;
            frame.statusElement.textContent = frame.status;
          }
        } finally {
          if (frame.controller === controller) frame.controller = null;
        }
      }
      $('candidate-capture-status').textContent = 'Captured ' + captured + ' consented candidate frame' + (captured === 1 ? '' : 's') + '.';
    } catch (error) {
      $('candidate-capture-status').textContent = error.message;
    }
  }
  async function refreshConsentedCandidateFrames() {
    if (state.lab.candidates.some(candidate => labCandidateFrame(candidate).consented)) await showLabComparison();
  }
  async function applyLabStyle() {
    try {
      await ensureLabCandidate();
      const result = await runLab('patch', { selector: $('preview-selector').value.trim(), declarations: [{ property: $('lab-property').value, value: $('lab-value').value.trim() }] });
      $('lab-message').textContent = 'Candidate revision ' + result.revision + ' applied. No source file changed.';
      await refreshConsentedCandidateFrames();
    } catch (error) { $('lab-message').textContent = error.message; }
  }
  async function changeLabHistory(operation) {
    try {
      await ensureLabCandidate();
      const result = await runLab(operation);
      $('lab-message').textContent = operation + ' completed at candidate revision ' + result.revision + '.';
      await refreshConsentedCandidateFrames();
    } catch (error) { $('lab-message').textContent = error.message; }
  }
  async function inspectLab() {
    try {
      await ensureLabCandidate();
      const result = await runLab('inspect', { selector: $('preview-selector').value.trim() });
      $('lab-result').textContent = JSON.stringify({ selector: result.result.selector, computed: result.result.computed, box: result.result.box }, null, 2);
    } catch (error) { $('lab-result').textContent = error.message; }
  }
  async function showLabHistory() {
    try {
      await ensureLabCandidate();
      const result = await runLab('history');
      $('lab-result').textContent = JSON.stringify(result.result.history, null, 2);
    } catch (error) { $('lab-result').textContent = error.message; }
  }
  async function setLabViewport() {
    try {
      await ensureLabCandidate();
      const result = await runLab('viewport', { width: Number($('lab-viewport-width').value), height: Number($('lab-viewport-height').value), reduced_motion: $('lab-reduced-motion').checked });
      $('lab-message').textContent = 'Viewport updated at candidate revision ' + result.revision + '.';
      await refreshConsentedCandidateFrames();
    } catch (error) { $('lab-message').textContent = error.message; }
  }
  async function openSession(id) {
    await stopPreview();
    const body = await request('/v1/sessions/' + encodeURIComponent(id));
    clearOtherCandidateFrames(id);
    state.preview.sessionId = id;
    const savedLab = JSON.parse(sessionStorage.getItem('spectre-lab:' + id) || 'null');
    const previous = savedLab?.sessionId === id ? savedLab : null;
    const restored = Array.isArray(previous?.candidates) ? previous.candidates : previous?.candidateId ? [{
      candidateId: previous.candidateId, candidateSessionId: previous.candidateSessionId || '',
      revision: previous.revision || 0, documentGeneration: previous.candidateSessionId ? previous.documentGeneration || 0 : 0,
    }] : [];
    const candidates = restored.filter(candidate => candidate && typeof candidate.candidateId === 'string').map(candidate => ({
      candidateId: !candidate.candidateSessionId && candidate.candidateId.startsWith('lab-') ? 'candidate-' + crypto.randomUUID() : candidate.candidateId,
      candidateSessionId: candidate.candidateSessionId || '', revision: candidate.revision || 0, documentGeneration: candidate.documentGeneration || 0,
    }));
    const requestedActive = previous?.activeCandidateId || previous?.candidateId;
    state.lab = {
      sessionId: id, sessionRevision: body.revision,
      baselineDocumentGeneration: previous?.baselineDocumentGeneration ?? (previous?.candidateSessionId ? 0 : previous?.documentGeneration || 0),
      activeCandidateId: candidates.some(candidate => candidate.candidateId === requestedActive) ? requestedActive : candidates[0]?.candidateId || '',
      candidates,
    };
    saveLabState();
    const canPreview = ['viewer', 'operator', 'administrator'].includes(state.role);
    const controls = canPreview
      ? '<div class="toolbar"><button id="preview-enable">Start Live Lab</button><button id="preview-refresh">Refresh frame</button></div>'
      : '';
    const selectionTools = canPreview
      ? '<div class="preview-selector"><label class="field">Target CSS selector<input id="preview-selector" maxlength="256" autocomplete="off" value="main"></label><button id="preview-select">Outline selected target</button></div><p id="preview-geometry" class="muted" aria-live="polite"></p>'
      : '';
    $('session-detail').hidden = false;
    const canEdit = ['operator', 'administrator'].includes(state.role);
    const labTools = canPreview
      ? '<section class="panel" aria-label="CSS scratchpad"><h4>Temporary CSS scratchpad</h4><div class="lab-grid"><label class="field">Property<select id="lab-property"><option>width</option><option>margin</option><option>margin-top</option><option>color</option><option>background-color</option><option>opacity</option></select></label><label class="field">Value<input id="lab-value" maxlength="128" value="240px"></label></div><div class="toolbar">' + (canEdit ? '<button id="lab-apply">Apply CSS</button><button id="lab-undo">Undo</button><button id="lab-redo">Redo</button><button id="lab-reset">Reset</button>' : '') + '<button id="lab-inspect">Inspect computed style</button><button id="lab-history-button">Show history</button></div><div class="lab-grid"><label class="field">Viewport width<input id="lab-viewport-width" type="number" min="1" max="4096" value="1280"></label><label class="field">Viewport height<input id="lab-viewport-height" type="number" min="1" max="4096" value="720"></label><label><input id="lab-reduced-motion" type="checkbox"> Reduced motion</label>' + (canEdit ? '<button id="lab-viewport">Set viewport</button>' : '') + '</div><p id="lab-message" role="status"></p><pre id="lab-result"></pre></section>'
      : '';
    $('session-detail').innerHTML = '<h2>Live session metadata</h2><div class="detail-grid"><div>Session<strong>' + escapeHtml(body.session_id) + '</strong></div><div>State<strong>' + badge(body.state) + '</strong></div><div>URL<strong>' + escapeHtml(body.url || 'not available') + '</strong></div><div>Source<strong>' + escapeHtml(body.source || 'metadata') + '</strong></div></div><section class="panel" aria-label="Live Lab"><h3>Live Lab</h3><p id="preview-status" role="status">Disconnected</p><p id="preview-time" class="muted"></p><div class="preview-wrap"><img id="preview-frame" class="preview-frame" alt="Current browser session viewport" hidden><div id="preview-outline" class="preview-outline" aria-hidden="true" hidden></div></div>' + selectionTools + controls + labTools + '</section>';
    if (canPreview) {
      const comparisonPanel = document.createElement('section');
      comparisonPanel.className = 'panel';
      comparisonPanel.setAttribute('aria-label', 'Candidate comparison');
      comparisonPanel.innerHTML = '<h4>Candidate comparison</h4><label class="field">Active candidate<select id="lab-candidate"></select></label><div class="toolbar">' + (canEdit ? '<button id="candidate-add">Add candidate</button>' : '') + '<button id="candidate-compare">Capture checked candidate frames</button></div><p id="candidate-capture-status" role="status"></p><div id="candidate-grid" class="candidate-grid"></div>';
      $('session-detail').querySelector('[aria-label="Live Lab"]').append(comparisonPanel);
      $('candidate-compare').addEventListener('click', showLabComparison);
      if (canEdit) $('candidate-add').addEventListener('click', addLabCandidate);
      $('lab-candidate').addEventListener('change', () => {
        state.lab.activeCandidateId = $('lab-candidate').value;
        saveLabState();
      });
      renderLabCandidates();
    }
    if ($('preview-enable')) $('preview-enable').addEventListener('click', enablePreview);
    if ($('lab-apply')) $('lab-apply').addEventListener('click', applyLabStyle);
    if ($('lab-undo')) $('lab-undo').addEventListener('click', () => changeLabHistory('undo'));
    if ($('lab-redo')) $('lab-redo').addEventListener('click', () => changeLabHistory('redo'));
    if ($('lab-reset')) $('lab-reset').addEventListener('click', () => changeLabHistory('reset'));
    if ($('lab-inspect')) $('lab-inspect').addEventListener('click', inspectLab);
    if ($('lab-history-button')) $('lab-history-button').addEventListener('click', showLabHistory);
    if ($('lab-viewport')) $('lab-viewport').addEventListener('click', setLabViewport);
    if ($('preview-refresh')) $('preview-refresh').addEventListener('click', capturePreview);
    if ($('preview-select')) $('preview-select').addEventListener('click', selectPreviewTarget);
    switchView('sessions');
  }
  async function openRun(id) { const body = await request('/v1/runs/' + encodeURIComponent(id)); $('run-detail').hidden = false; $('run-detail').innerHTML = '<h2>Run drilldown</h2><pre>' + escapeHtml(JSON.stringify(body, null, 2)) + '</pre>'; switchView('runs'); }
  async function loadSettings() { const body = await request('/v1/settings'); $('setting-theme').value = body.theme || 'system'; $('setting-retention').value = body.retention_days || 30; $('setting-jobs').value = body.max_concurrent_jobs || 1; }
  async function loadLifecycle() { try { const body = await request('/v1/lifecycle'); const lastDiagnostic = body.diagnostics?.records?.at(-1); const diagnosticSummary = body.diagnostics?.records ? body.diagnostics.records.length + ' records' + (lastDiagnostic ? '; latest: ' + (lastDiagnostic.operation ?? 'unknown') + ' ' + (lastDiagnostic.status ?? 'unknown') : '') : body.diagnostics?.redacted ? 'redacted' : ''; const smoke = body.dependencies?.browser?.install_smoke; const smokeDetail = smoke?.status === 'verified' ? (smoke.checked_at || '') : ''; const selftest = body.model_independent_selftest; const selftestLevels = [['S0 static checks', selftest?.levels?.S0?.status], ['S1 executable local checks', selftest?.levels?.S1?.status], ['S2 OMP registration', selftest?.levels?.S2?.status], ['S3 authorized model invocation', selftest?.levels?.S3?.status]]; const rows = [['Lifecycle', body.lifecycle?.status, body.lifecycle?.state], ['Installation', body.installation?.status], ['Version', body.installation?.version], ['Install path', body.installation?.path], ['OMP plugin', body.omp?.registration_status], ['Node runtime', body.dependencies?.node?.status], ['Browser runtime', body.dependencies?.browser?.status], ['Browser install smoke', smoke?.status ?? 'unverified', smokeDetail], ['Model-independent selftest status', selftest?.status], ['Model-independent selftest checked time', selftest?.checked_at], ['Model-independent selftest release version', selftest?.version], ['Model-independent selftest reason', selftest?.reason], ...selftestLevels, ['Pending upgrade', body.pending?.upgrade?.status], ['Pending migration', body.pending?.migration?.status, body.pending?.migration?.operation], ['Owned services', body.services?.status, body.services?.owned?.map(item => item.service).join(', ')], ['Active sessions', body.active_sessions?.length ?? 'unavailable', body.active_sessions?.map(item => item.state).join(', ')], ['Active jobs', body.active_jobs?.length ?? 'unavailable', body.active_jobs?.map(item => item.state).join(', ')], ['Unfenced services', body.services?.unfenced?.length], ['Retained resources', body.retained_resources?.length ?? 'unavailable', body.retained_resources?.map(item => item.path + ' [' + item.ownership + ']: ' + item.reason).join('; ')], ['Last operation', body.last_operation?.operation, body.last_operation?.status], ['Diagnostics', body.diagnostics?.status, diagnosticSummary], ['Warnings', body.warnings?.join('; ')], ['Blockers', body.blockers?.join('; ')]]; const status = $('lifecycle-status'); status.replaceChildren(); for (const [label, value, detail] of rows) { const row = document.createElement('p'); row.textContent = label + ': ' + (value ?? 'unavailable') + (detail ? ' (' + detail + ')' : ''); status.append(row); } if (body.lifecycle?.next_step) { const next = document.createElement('p'); next.textContent = 'Next step: ' + body.lifecycle.next_step; status.append(next); } $('lifecycle-message').textContent = 'Lifecycle status loaded.'; } catch (error) { $('lifecycle-message').textContent = 'Lifecycle status ' + (error.message === 'AUTH_REQUIRED' ? 'unavailable: authentication required' : 'failed: ' + error.message); } }
  async function exportLifecycle() { try { const response = await fetch('/v1/lifecycle/diagnostics', { headers: authHeaders() }); if (!response.ok) throw new Error(response.status === 503 ? 'unavailable' : 'request failed'); const blob = await response.blob(); const url = URL.createObjectURL(blob); const link = document.createElement('a'); link.href = url; link.download = 'spectre-diagnostics.json'; link.click(); URL.revokeObjectURL(url); $('lifecycle-message').textContent = 'Redacted diagnostics downloaded.'; } catch (error) { $('lifecycle-message').textContent = 'Diagnostic export ' + error.message + '.'; } }
  function switchView(name) { if (name !== 'sessions') stopPreview(); document.querySelectorAll('.view').forEach(view => view.classList.toggle('active', view.id === 'view-' + name)); document.querySelectorAll('nav button').forEach(button => button.setAttribute('aria-current', String(button.dataset.view === name))); if (name === 'settings') loadSettings().catch(error => { $('settings-message').textContent = error.message; }); if (name === 'system') loadLifecycle(); }
  document.querySelectorAll('nav button').forEach(button => button.addEventListener('click', () => switchView(button.dataset.view)));
  $('lifecycle-refresh').addEventListener('click', loadLifecycle);
  $('lifecycle-export').addEventListener('click', exportLifecycle);
  $('refresh').addEventListener('click', () => loadOverview().catch(error => showLogin(error.message)));
  $('login-form').addEventListener('submit', event => { event.preventDefault(); state.token = $('token').value; sessionStorage.setItem('spectre-token', state.token); Promise.all([loadOverview(), request('/v1/me')]).then(([, principal]) => { showApp(principal.role); connectEvents().catch(() => { $('connection').textContent = 'Connected. Event feed unavailable'; }); }).catch(error => showLogin(error.message)); });
  $('settings-form').addEventListener('submit', async event => { event.preventDefault(); try { const body = await request('/v1/settings', { method:'PATCH', headers:{'content-type':'application/json'}, body:JSON.stringify({ theme:$('setting-theme').value, retention_days:Number($('setting-retention').value), max_concurrent_jobs:Number($('setting-jobs').value) }) }); $('settings-message').textContent = 'Saved at ' + new Date().toLocaleTimeString(); $('setting-retention').value = body.retention_days; } catch (error) { $('settings-message').textContent = error.message; } });
  if (state.token) Promise.all([loadOverview(), request('/v1/me')]).then(([, principal]) => { showApp(principal.role); connectEvents().catch(() => { $('connection').textContent = 'Connected. Event feed unavailable'; }); }).catch(() => showLogin('Authentication required'));
})();
</script>
</body>
</html>`;
