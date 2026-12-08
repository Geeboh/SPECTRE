import assert from 'node:assert/strict';
import { get as httpGet } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { discoverLanHost, startDashboard } from '../src/dashboard.mjs';
import { createDashboardConfig, createDashboardCredential, credentialForDashboardToken, readDashboardConfig, writeDashboardConfig } from '../src/dashboard-auth.mjs';

import { startService } from '../src/service.mjs';
const dashboardCredential = (id, role, token) => createDashboardCredential({ id, role, token });
const testCredentials = [dashboardCredential('test-admin', 'administrator', 'test-token')];

test('M4 dashboard serves login shell before auth and protects API routes', async () => {
  const dashboard = await startDashboard({ host: '127.0.0.1', port: 0, credentials: testCredentials });
  try {
    const unauthenticated = await fetch(`${dashboard.url}/`);
    assert.equal(unauthenticated.status, 200);
    assert.match(await unauthenticated.text(), /SPECTRE dashboard/);

    const unauthenticatedHealth = await fetch(`${dashboard.url}/v1/health`);
    assert.equal(unauthenticatedHealth.status, 401);
    const invalidToken = await fetch(`${dashboard.url}/v1/health`, { headers: { authorization: 'Bearer invalid-token' } });
    assert.equal(invalidToken.status, 401);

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

test('dashboard rejects mismatched Host headers for shell and API requests', async () => {
  const dashboard = await startDashboard({ host: '127.0.0.1', port: 0, credentials: testCredentials });
  try {
    const expectedHost = `${dashboard.host}:${dashboard.port}`;
    const requestStatus = (path, headers) => new Promise((resolve, reject) => {
      const request = httpGet(`${dashboard.url}${path}`, { headers }, response => {
        response.resume();
        response.once('end', () => resolve(response.statusCode));
      });
      request.once('error', reject);
    });
    assert.equal(await requestStatus('/', { host: 'attacker.example', 'x-forwarded-host': expectedHost }), 421);

    const wrongPort = dashboard.port === 65535 ? dashboard.port - 1 : dashboard.port + 1;
    assert.equal(await requestStatus('/v1/health', {
      authorization: 'Bearer test-token',
      host: `${dashboard.host}:${wrongPort}`,
      'x-forwarded-host': expectedHost,
    }), 421);
  } finally {
    await dashboard.stop();
  }
});

test('M4 dashboard enforces roles and private interface binding', async () => {
  const credentials = [dashboardCredential('viewer', 'viewer', 'viewer-token'), dashboardCredential('admin', 'administrator', 'admin-token'), { ...dashboardCredential('disabled', 'operator', 'disabled-token'), enabled: false }];
  const dashboard = await startDashboard({ port: 0, credentials });
  try {
    assert.equal(dashboard.host, '127.0.0.1');
    const viewer = await fetch(`${dashboard.url}/v1/admin`, { headers: { authorization: 'Bearer viewer-token', 'x-spectre-role': 'administrator' } });
    assert.equal(viewer.status, 403);
    const viewerMe = await fetch(`${dashboard.url}/v1/me`, { headers: { authorization: 'Bearer viewer-token', 'x-spectre-role': 'administrator' } });
    assert.deepEqual(await viewerMe.json(), { schema_version: '1.0', credential_id: 'viewer', role: 'viewer' });
    const disabled = await fetch(`${dashboard.url}/v1/health`, { headers: { authorization: 'Bearer disabled-token' } });
    assert.equal(disabled.status, 401);
    const admin = await fetch(`${dashboard.url}/v1/admin`, { headers: { authorization: 'Bearer admin-token', 'x-spectre-role': 'viewer' } });
    assert.equal(admin.status, 200);
    assert.equal((await admin.json()).role, 'administrator');
  } finally {
    await dashboard.stop();
  }
  await assert.rejects(() => startDashboard({ host: '0.0.0.0', port: 0, credentials: testCredentials }), /private|loopback/i);
  assert.match(discoverLanHost(), /^\d+\.\d+\.\d+\.\d+$/);
});

test('M4 dashboard serves bounded session and job overview metadata', async () => {
  const dashboard = await startDashboard({
    host: '127.0.0.1',
    port: 0,
    credentials: testCredentials,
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
  const dashboard = await startDashboard({ host: '127.0.0.1', port: 0, credentials: testCredentials, sessionManager: sessions, jobManager: jobs });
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
  const dashboard = await startDashboard({ host: '127.0.0.1', port: 0, credentials: testCredentials, store });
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
  const dashboard = await startDashboard({ host: '127.0.0.1', port: 0, credentials: testCredentials });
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

test('dashboard forwards service state events to the authenticated stream', async () => {
  let dashboard;
  const service = await startService({
    port: 0,
    operatorToken: 'dashboard-service-operator-token',
    onEvent: event => dashboard?.publishEvent(event),
  });
  dashboard = await startDashboard({ host: '127.0.0.1', port: 0, credentials: testCredentials });
  try {
    const created = await fetch(`${service.url}/v1/sessions`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer dashboard-service-operator-token',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ project_id: 'dashboard-event-project', allowed_origins: ['http://127.0.0.1:3000'] }),
    });
    assert.equal(created.status, 201);

    const response = await fetch(`${dashboard.url}/v1/events?cursor=0`, {
      headers: { authorization: 'Bearer test-token' },
    });
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    try {
      const chunk = await reader.read();
      const text = new TextDecoder().decode(chunk.value);
      assert.match(text, /event: session\.state/);
      assert.match(text, /created/);
    } finally {
      await reader.cancel();
    }
  } finally {
    await dashboard.stop();
    await service.stop();
  }
});

test('M4 dashboard serves drilldowns and administrator settings', async () => {
  const credentials = [dashboardCredential('viewer', 'viewer', 'viewer-token'), dashboardCredential('admin', 'administrator', 'admin-token')];
  const settingsUpdates = [];
  const dashboard = await startDashboard({
    host: '127.0.0.1',
    port: 0,
    credentials,
    settings: { theme: 'system', retention_days: 30 },
    onSettingsChange: settings => settingsUpdates.push(settings),
    evidence: () => ({ evidence_id: 'ev_1', kind: 'console', summary: 'one error' }),
    sessions: () => [{ session_id: 's_1', state: 'ready', url: 'http://127.0.0.1:3000/' }],
    runs: () => [{ run_id: 'r_1', status: 'failed', evidence_refs: ['ev_1'] }],
  });
  try {
    const headers = { authorization: 'Bearer admin-token' };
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
    const methodDenied = await fetch(`${dashboard.url}/v1/settings`, { method: 'POST', headers: { ...headers, origin: 'http://attacker.example', 'content-type': 'application/json' }, body: JSON.stringify({ retention_days: 12 }) });
    assert.equal(methodDenied.status, 403);
    const unsupportedMethod = await fetch(`${dashboard.url}/v1/settings`, { method: 'PUT', headers });
    assert.equal(unsupportedMethod.status, 405);
    const denied = await fetch(`${dashboard.url}/v1/settings`, { method: 'PATCH', headers: { authorization: 'Bearer viewer-token', 'x-spectre-role': 'administrator', 'content-type': 'application/json' }, body: JSON.stringify({ retention_days: 7 }) });
    assert.equal(denied.status, 403);
    const updated = await fetch(`${dashboard.url}/v1/settings`, { method: 'PATCH', headers: { ...headers, 'x-spectre-role': 'viewer', 'content-type': 'application/json' }, body: JSON.stringify({ retention_days: 7 }) });
    assert.equal(updated.status, 200);
    assert.equal((await updated.json()).retention_days, 7);
    const crossOrigin = await fetch(`${dashboard.url}/v1/settings`, { method: 'PATCH', headers: { ...headers, origin: 'http://attacker.example', 'content-type': 'application/json' }, body: JSON.stringify({ retention_days: 11 }) });
    assert.equal(crossOrigin.status, 403);
    const sameOrigin = await fetch(`${dashboard.url}/v1/settings`, { method: 'PATCH', headers: { ...headers, origin: dashboard.url, 'content-type': 'application/json' }, body: JSON.stringify({ retention_days: 14 }) });
    assert.equal(sameOrigin.status, 200);
    assert.equal((await sameOrigin.json()).retention_days, 14);
    assert.equal(settingsUpdates.at(-1).retention_days, 14);
    assert.equal(settingsUpdates.at(-1).max_concurrent_jobs, 1);
  } finally {
    await dashboard.stop();
  }
});

test('dashboard auth config round-trips hashed credentials without plaintext tokens', async () => {
  const root = await mkdtemp(join(tmpdir(), 'spectre-dashboard-auth-'));
  const directory = join(root, 'private');
  const path = join(directory, 'dashboard-auth.json');
  const { config, token } = createDashboardConfig({ host: '127.0.0.1', port: 0 });
  try {
    await writeDashboardConfig(path, config);
    const saved = JSON.parse(await readFile(path, 'utf8'));
    assert.deepEqual(await readDashboardConfig(path), config);
    assert.equal(JSON.stringify(saved).includes(token), false);
    assert.deepEqual(credentialForDashboardToken(saved.credentials, token), { credential_id: 'administrator', role: 'administrator' });
    if (process.platform !== 'win32') {
      assert.equal((await stat(path)).mode & 0o777, 0o600);
      assert.equal((await stat(directory)).mode & 0o077, 0);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('dashboard auth config rejects malformed, linked, and readable config files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'spectre-dashboard-auth-secure-'));
  const config = createDashboardConfig().config;
  try {
    const malformedPath = join(root, 'malformed.json');
    await writeFile(malformedPath, '{invalid', { mode: 0o600 });
    await assert.rejects(readDashboardConfig(malformedPath));
    await assert.rejects(writeDashboardConfig(malformedPath, config));
    assert.equal(await readFile(malformedPath, 'utf8'), '{invalid');

    if (process.platform !== 'win32') {
      const readablePath = join(root, 'readable.json');
      await writeFile(readablePath, JSON.stringify(config), { mode: 0o644 });
      if ((await stat(readablePath)).mode & 0o077) {
        await assert.rejects(readDashboardConfig(readablePath), /permissions/i);
      }

      const publicDirectory = join(root, 'public');
      await mkdir(publicDirectory, { mode: 0o755 });
      if ((await stat(publicDirectory)).mode & 0o077) {
        await assert.rejects(writeDashboardConfig(join(publicDirectory, 'dashboard-auth.json'), config), /permissions/i);
      }

      const targetPath = join(root, 'target.json');
      const linkedPath = join(root, 'linked.json');
      await writeDashboardConfig(targetPath, config);
      await symlink(targetPath, linkedPath);
      await assert.rejects(readDashboardConfig(linkedPath), /config file/i);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
