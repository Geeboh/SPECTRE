import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startService } from '../src/service.mjs';

async function withService(run) {
  const service = await startService({ port: 0 });
  try {
    await run(service);
  } finally {
    await service.stop();
  }
}

test('M1 service returns bounded health and capability JSON', async () => {
  await withService(async ({ url }) => {
    const healthResponse = await fetch(`${url}/v1/health`);
    const health = await healthResponse.json();
    assert.equal(healthResponse.status, 200);
    assert.equal(health.schema_version, '1.0');
    assert.equal(health.status, 'ok');

    const capabilityResponse = await fetch(`${url}/v1/capabilities`);
    const capabilities = await capabilityResponse.json();
    assert.equal(capabilityResponse.status, 200);
    assert.equal(capabilities.schema_version, '1.0');
    assert.equal(capabilities.features.health.support, 'supported');
});
});

test('M1 service rejects unsupported routes and methods', async () => {
  await withService(async ({ url }) => {
    const missing = await fetch(`${url}/v1/missing`);
    const missingBody = await missing.json();
    assert.equal(missing.status, 404);
    assert.equal(missingBody.error.code, 'NOT_FOUND');

    const method = await fetch(`${url}/v1/health`, { method: 'POST' });
    const methodBody = await method.json();
    assert.equal(method.status, 405);
    assert.equal(methodBody.error.code, 'METHOD_NOT_ALLOWED');
  });
});

test('M1 service creates and lists bounded session records', async () => {
  await withService(async ({ url }) => {
    const create = await fetch(`${url}/v1/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ project_id: 'project-api', owner: 'test', allowed_origins: ['http://127.0.0.1:3000'] }),
    });
    const session = await create.json();
    assert.equal(create.status, 201);
    assert.equal(session.project_id, 'project-api');
    assert.equal(session.state, 'created');

    const list = await fetch(`${url}/v1/sessions`);
    const body = await list.json();
    assert.equal(list.status, 200);
    assert.equal(body.sessions.length, 1);
    assert.equal(body.sessions[0].session_id, session.session_id);
  });
});

test('M1 service rejects invalid session JSON', async () => {
  await withService(async ({ url }) => {
    const response = await fetch(`${url}/v1/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{',
    });
    const body = await response.json();
    assert.equal(response.status, 400);
    assert.equal(body.error.code, 'INVALID_INPUT');
  });
});

test('M1 service queues, reports, and cancels a run', async () => {
  await withService(async ({ url }) => {
    const create = await fetch(`${url}/v1/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ project_id: 'project-run', type: 'playwright_test', profile: 'quick', engine: 'chromium' }),
    });
    const queued = await create.json();
    assert.equal(create.status, 202);
    assert.equal(queued.schema_version, '1.0');
    assert.equal(queued.operation_status, 'queued');
    assert.equal(queued.validation.status, 'inconclusive');

    const status = await fetch(`${url}/v1/runs/${queued.run_id}`);
    const statusBody = await status.json();
    assert.equal(status.status, 200);
    assert.equal(statusBody.state, 'queued');

    const cancel = await fetch(`${url}/v1/runs/${queued.run_id}/cancel`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ revision: statusBody.revision }),
    });
    const canceled = await cancel.json();
    assert.equal(cancel.status, 200);
    assert.equal(canceled.state, 'canceled');
    assert.equal(canceled.cancel_reason, 'user');
  });
});

test('M1 service restores sessions and jobs from persistent storage', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { PersistentStore } = await import('../src/storage.mjs');
  const root = mkdtempSync(join(tmpdir(), 'spectre-service-store-'));
  const file = join(root, 'state.db');
  const firstStore = new PersistentStore(file);
  const first = await startService({ port: 0, store: firstStore });
  let sessionId;
  let jobId;
  try {
    const sessionResponse = await fetch(`${first.url}/v1/sessions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ project_id: 'persistent-project' }) });
    sessionId = (await sessionResponse.json()).session_id;
    const jobResponse = await fetch(`${first.url}/v1/runs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ project_id: 'persistent-project', type: 'test' }) });
    jobId = (await jobResponse.json()).run_id;
  } finally {
    await first.stop();
  }
  const secondStore = new PersistentStore(file);
  const second = await startService({ port: 0, store: secondStore });
  try {
    const sessions = await (await fetch(`${second.url}/v1/sessions`)).json();
    const job = await (await fetch(`${second.url}/v1/runs/${jobId}`)).json();
    assert.equal(sessions.sessions.some(session => session.session_id === sessionId), true);
    assert.equal(job.job_id, jobId);
    assert.equal(job.state, 'queued');
  } finally {
    await second.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
test('service recovers persisted running jobs as incomplete', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { PersistentStore } = await import('../src/storage.mjs');
  const { JobManager } = await import('../src/job-manager.mjs');
  const root = mkdtempSync(join(tmpdir(), 'spectre-service-recovery-'));
  const store = new PersistentStore(join(root, 'state.db'));
  const job = { job_id: 'j_recovered', project_id: 'recovery-project', type: 'test', state: 'running', revision: 4, result: null };
  store.put('job', job.job_id, job);
  const jobs = new JobManager();
  const service = await startService({ port: 0, store, jobManager: jobs });
  try {
    const response = await fetch(`${service.url}/v1/runs/${job.job_id}`);
    const recovered = await response.json();
    assert.equal(response.status, 200);
    assert.equal(recovered.state, 'incomplete');
    assert.equal(recovered.revision, 5);
    assert.equal(store.get('job', job.job_id).state, 'incomplete');
    assert.throws(() => jobs.complete(job.job_id, recovered.revision, { status: 'passed' }), error => error.code === 'INVALID_JOB_TRANSITION');
  } finally {
    await service.stop();
    rmSync(root, { recursive: true, force: true });
  }
});


test('M1 service refuses non-loopback binding', async () => {
  await assert.rejects(() => startService({ host: '0.0.0.0', port: 0 }), /loopback/i);
});
