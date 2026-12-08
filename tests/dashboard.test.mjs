import assert from 'node:assert/strict';
import { test } from 'node:test';
import { discoverLanHost, startDashboard } from '../src/dashboard.mjs';

test('M4 dashboard serves login shell before auth and protects API routes', async () => {
  const dashboard = await startDashboard({ host: '127.0.0.1', port: 0, token: 'test-token' });
  try {
    const unauthenticated = await fetch(`${dashboard.url}/`);
    assert.equal(unauthenticated.status, 200);
    assert.match(await unauthenticated.text(), /SPECTRE dashboard/);

    const unauthenticatedHealth = await fetch(`${dashboard.url}/v1/health`);
    assert.equal(unauthenticatedHealth.status, 401);

    const authenticated = await fetch(`${dashboard.url}/`, { headers: { authorization: 'Bearer test-token' } });
    assert.equal(authenticated.status, 200);
    assert.match(await authenticated.text(), /SPECTRE dashboard/);

    const health = await fetch(`${dashboard.url}/v1/health`, { headers: { authorization: 'Bearer test-token' } });
    assert.equal(health.status, 200);
    assert.equal((await health.json()).status, 'ok');
  } finally {
    await dashboard.stop();
  }
});

test('M4 dashboard enforces roles and private interface binding', async () => {
  const dashboard = await startDashboard({ host: '127.0.0.1', port: 0, token: 'test-token' });
  try {
    const viewer = await fetch(`${dashboard.url}/v1/admin`, { headers: { authorization: 'Bearer test-token', 'x-spectre-role': 'viewer' } });
    assert.equal(viewer.status, 403);
    const admin = await fetch(`${dashboard.url}/v1/admin`, { headers: { authorization: 'Bearer test-token', 'x-spectre-role': 'administrator' } });
    assert.equal(admin.status, 200);
  } finally {
    await dashboard.stop();
  }
  await assert.rejects(() => startDashboard({ host: '0.0.0.0', port: 0, token: 'test-token' }), /private|loopback/i);
  assert.match(discoverLanHost(), /^\d+\.\d+\.\d+\.\d+$/);
});

test('M4 dashboard serves bounded session and job overview metadata', async () => {
  const dashboard = await startDashboard({
    host: '127.0.0.1',
    port: 0,
    token: 'test-token',
    overview: () => ({ sessions: [{ session_id: 's_1', state: 'ready' }], jobs: [{ job_id: 'j_1', state: 'queued' }] }),
  });
  try {
    const response = await fetch(`${dashboard.url}/v1/overview`, { headers: { authorization: 'Bearer test-token' } });
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.sessions[0].session_id, 's_1');
    assert.equal(body.jobs[0].job_id, 'j_1');
    assert.equal(Object.hasOwn(body.sessions[0], 'body'), false);
  } finally {
    await dashboard.stop();
  }
});

test('M4 dashboard overview reads live session and job managers', async () => {
  const { SessionManager } = await import('../src/session-manager.mjs');
  const { JobManager } = await import('../src/job-manager.mjs');
  const sessions = new SessionManager();
  const jobs = new JobManager();
  const session = sessions.create({ projectId: 'dashboard-project' });
  const job = jobs.submit({ projectId: 'dashboard-project', type: 'test' });
  const dashboard = await startDashboard({ host: '127.0.0.1', port: 0, token: 'test-token', sessionManager: sessions, jobManager: jobs });
  try {
    const response = await fetch(`${dashboard.url}/v1/overview`, { headers: { authorization: 'Bearer test-token' } });
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.sessions[0].session_id, session.session_id);
    assert.equal(body.jobs[0].job_id, job.job_id);
  } finally {
    await dashboard.stop();
  }
});

test('M4 dashboard overview reads persistent records', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { PersistentStore } = await import('../src/storage.mjs');
  const root = mkdtempSync(join(tmpdir(), 'spectre-dashboard-store-'));
  const store = new PersistentStore(join(root, 'state.db'));
  store.put('session', 's_store', { session_id: 's_store', state: 'ready', revision: 1 });
  store.put('job', 'j_store', { job_id: 'j_store', state: 'queued', revision: 0 });
  const dashboard = await startDashboard({ host: '127.0.0.1', port: 0, token: 'test-token', store });
  try {
    const response = await fetch(`${dashboard.url}/v1/overview`, { headers: { authorization: 'Bearer test-token' } });
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.sessions[0].session_id, 's_store');
    assert.equal(body.jobs[0].job_id, 'j_store');
  } finally {
    await dashboard.stop();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('M4 dashboard streams authenticated events after a cursor', async () => {
  const dashboard = await startDashboard({ host: '127.0.0.1', port: 0, token: 'test-token' });
  dashboard.publishEvent({ type: 'job.state', summary: 'queued' });
  try {
    const response = await fetch(`${dashboard.url}/v1/events?cursor=0`, { headers: { authorization: 'Bearer test-token' } });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/event-stream/);
    const reader = response.body.getReader();
    const chunk = await reader.read();
    const text = new TextDecoder().decode(chunk.value);
    assert.match(text, /event: job\.state/);
    assert.match(text, /queued/);
    await reader.cancel();
  } finally {
    await dashboard.stop();
  }
});

test('M4 dashboard serves drilldowns and administrator settings', async () => {
  const dashboard = await startDashboard({
    host: '127.0.0.1',
    port: 0,
    token: 'test-token',
    settings: { theme: 'system', retention_days: 30 },
    evidence: () => ({ evidence_id: 'ev_1', kind: 'console', summary: 'one error' }),
    sessions: () => [{ session_id: 's_1', state: 'ready', url: 'http://127.0.0.1:3000/' }],
    runs: () => [{ run_id: 'r_1', status: 'failed', evidence_refs: ['ev_1'] }],
  });
  try {
    const headers = { authorization: 'Bearer test-token' };
    const session = await fetch(`${dashboard.url}/v1/sessions/s_1`, { headers });
    assert.equal(session.status, 200);
    assert.equal((await session.json()).session_id, 's_1');
    const run = await fetch(`${dashboard.url}/v1/runs/r_1`, { headers });
    assert.equal(run.status, 200);
    assert.equal((await run.json()).run_id, 'r_1');
    const evidence = await fetch(`${dashboard.url}/v1/evidence/ev_1`, { headers });
    assert.equal(evidence.status, 200);
    assert.equal((await evidence.json()).kind, 'console');
    const settings = await fetch(`${dashboard.url}/v1/settings`, { headers });
    assert.equal(settings.status, 200);
    assert.equal((await settings.json()).retention_days, 30);
    const denied = await fetch(`${dashboard.url}/v1/settings`, { method: 'PATCH', headers: { ...headers, 'x-spectre-role': 'viewer', 'content-type': 'application/json' }, body: JSON.stringify({ retention_days: 7 }) });
    assert.equal(denied.status, 403);
    const updated = await fetch(`${dashboard.url}/v1/settings`, { method: 'PATCH', headers: { ...headers, 'x-spectre-role': 'administrator', 'content-type': 'application/json' }, body: JSON.stringify({ retention_days: 7 }) });
    assert.equal(updated.status, 200);
    assert.equal((await updated.json()).retention_days, 7);
  } finally {
    await dashboard.stop();
  }
});
