import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BrowserSessionManager } from '../src/browser-session.mjs';
import { JobManager } from '../src/job-manager.mjs';
import { SessionManager } from '../src/session-manager.mjs';
import { startService as startServiceRaw } from '../src/service.mjs';

const TEST_OPERATOR_TOKEN = 'service-test-operator-token';
const startService = options => startServiceRaw({ operatorToken: TEST_OPERATOR_TOKEN, ...options });
const fetch = (input, init = {}) => globalThis.fetch(input, {
  ...init,
  headers: {
    ...(Object.keys(init.headers ?? {}).some(key => key.toLowerCase() === 'authorization') ? {} : { authorization: `Bearer ${TEST_OPERATOR_TOKEN}` }),
    ...init.headers,
  },
});

async function withService(run) {
  const service = await startService({ port: 0 });
  try {
    await run(service);
  } finally {
    await service.stop();
  }
}

async function browserFixture() {
  let clickCount = 0;
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (req.url === '/controls') {
      const extras = Array.from({ length: 70 }, (_, index) => `<button>Extra ${index}</button>`).join('');
      res.end(`<title>service control fixture</title><button>Repeat</button><button>Repeat</button><button aria-label="Click target" onclick="location.href='/clicked'">Click target</button><button hidden aria-label="Hidden control"></button><button disabled>Disabled control</button><input type="checkbox" aria-label="Subscribe"><a href="/next">Continue</a><iframe title="frame" srcdoc="<button>Frame only</button>"></iframe>${extras}`);
      return;
    }
    if (req.url === '/timeout') {
      res.end('<title>blocked click fixture</title><style>#cover{display:none;position:fixed;inset:0;z-index:5}</style><button>Blocked click</button><div id="cover"></div><script>setTimeout(()=>document.querySelector("#cover").style.display="block",100)</script>');
      return;
    }
    if (req.url === '/clicked') {
      clickCount++;
      res.end('<title>Click complete</title>');
      return;
    }
    res.end('<title>service browser fixture</title><main>ready</main>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/`;
  return { server, url, origin: new URL(url).origin, get clickCount() { return clickCount; } };
}
function jobFixture(mode, name = 'project') {
  const root = mkdtempSync(join(tmpdir(), 'spectre-job-'));
  const project = join(root, name);
  mkdirSync(project);
  writeFileSync(join(project, '.spectre-mode'), mode);
  const runner = join(root, 'fake-runner.mjs');
  const contract = {
    schema_version: '1.0',
    run_id: 'fake-run',
    operation: 'test',
    operation_status: 'completed',
    validation: { status: 'passed', complete_report: true, executed: 1, passed: 1, failed: 0, skipped: 0, flaky: 0, selected_scope: 'quick', engine: 'chromium' },
    findings: [],
    evidence_refs: [],
    next_cursor: null,
    truncated: false,
    backend: 'fake-runner',
    engine_version: 'fake',
  };
  writeFileSync(runner, `import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';\nconst mode = readFileSync('.spectre-mode', 'utf8').trim();\nif (mode === 'sleep') setInterval(() => {}, 1000);\nelse if (mode === 'invalid') { mkdirSync('.playwright-fast', { recursive: true }); writeFileSync('.playwright-fast/last-run.json', '{'); }\nelse if (mode === 'pass') { mkdirSync('.playwright-fast', { recursive: true }); writeFileSync('.playwright-fast/last-run.json', ${JSON.stringify(JSON.stringify({ contract, status: 'passed' }))}); }\nelse if (mode === 'nonzero') process.exit(3);\n`);
  return { root, project, runner };
}

async function waitForJob(url, jobId, predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const response = await fetch(`${url}/v1/runs/${jobId}`);
    const job = await response.json();
    if (predicate(job)) return job;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(`job ${jobId} did not reach expected state`);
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
    assert.equal(session.context_id, null);
    assert.equal(Object.hasOwn(session, 'browser_backed'), false);
    assert.equal(Object.hasOwn(session, 'session'), false);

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

test('service marks persisted live browser sessions failed after restart', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { PersistentStore } = await import('../src/storage.mjs');
  const root = mkdtempSync(join(tmpdir(), 'spectre-browser-recovery-'));
  const store = new PersistentStore(join(root, 'state.db'));
  const browserSession = {
    session_id: 's_browser_recovered',
    project_id: 'recovery-project',
    owner: 'local',
    allowed_origins: [],
    browser_engine: 'chromium',
    backend: 'playwright',
    context_id: null,
    state: 'ready',
    created_at: new Date().toISOString(),
    revision: 3,
    capabilities: [],
    browser_backed: true,
  };
  const createdBrowserSession = { ...browserSession, session_id: 's_browser_created', state: 'created', revision: 0 };
  const legacySession = {
    ...browserSession,
    session_id: 's_legacy_recovered',
  };
  delete legacySession.browser_backed;
  store.put('session', browserSession.session_id, browserSession);
  store.put('session', createdBrowserSession.session_id, createdBrowserSession);
  store.put('session', legacySession.session_id, legacySession);
  let opened = 0;
  const browserSessionManager = { open: async () => { opened++; }, closeAll: async () => {} };
  const service = await startService({ port: 0, store, browserSessionManager });
  try {
    const response = await fetch(`${service.url}/v1/sessions`);
    const { sessions } = await response.json();
    const recoveredBrowser = sessions.find(session => session.session_id === browserSession.session_id);
    const recoveredCreated = sessions.find(session => session.session_id === createdBrowserSession.session_id);
    const recoveredLegacy = sessions.find(session => session.session_id === legacySession.session_id);
    assert.equal(recoveredBrowser.state, 'failed');
    assert.equal(recoveredBrowser.revision, 4);
    assert.equal(store.get('session', browserSession.session_id).state, 'failed');
    assert.equal(store.get('session', browserSession.session_id).revision, 4);
    assert.equal(recoveredCreated.state, 'failed');
    assert.equal(recoveredCreated.revision, 1);
    assert.equal(store.get('session', createdBrowserSession.session_id).state, 'failed');
    assert.equal(recoveredLegacy.state, 'ready');
    assert.equal(recoveredLegacy.revision, 3);
    assert.equal(recoveredBrowser.context_id, null);
    assert.equal(opened, 0);
  } finally {
    await service.stop();
    rmSync(root, { recursive: true, force: true });
  }
});


test('M1 service refuses non-loopback binding', async () => {
  await assert.rejects(() => startService({ host: '0.0.0.0', port: 0 }), /loopback/i);
});

test('service opens and closes real Chromium sessions without exposing browser IDs', async () => {
  const fixture = await browserFixture();
  class TrackingBrowserSessionManager extends BrowserSessionManager {
    openedIds = [];
    closedIds = [];
    closeAllCalls = 0;

    async open(options) {
      const session = await super.open(options);
      this.openedIds.push(session.session_id);
      return session;
    }

    async close(sessionId) {
      this.closedIds.push(sessionId);
      return super.close(sessionId);
    }

    async closeAll() {
      this.closeAllCalls++;
      return super.closeAll();
    }
  }
  const browserSessionManager = new TrackingBrowserSessionManager();
  const service = await startService({ port: 0, browserSessionManager });
  try {
    const create = await fetch(`${service.url}/v1/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        project_id: 'browser-service-project',
        allowed_origins: [fixture.origin],
        browser_engine: 'chromium',
        browser_open: { url: fixture.url },
      }),
    });
    const created = await create.json();
    assert.equal(create.status, 201);
    assert.equal(created.session.state, 'ready');
    assert.equal(created.session.browser_backed, true);
    assert.equal(created.session.context_id, null);
    assert.equal(JSON.stringify(created).includes(browserSessionManager.openedIds[0]), false);
    assert.equal(JSON.stringify(created).includes('bs_'), false);

    const close = await fetch(`${service.url}/v1/sessions/${created.session.session_id}/browser/close`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ revision: created.session.revision }),
    });
    const closed = await close.json();
    assert.equal(close.status, 200);
    assert.equal(closed.session.state, 'closed');
    assert.equal(JSON.stringify(closed).includes('bs_'), false);
    const staleClose = await fetch(`${service.url}/v1/sessions/${created.session.session_id}/browser/close`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ revision: created.session.revision }),
    });
    assert.equal(staleClose.status, 409);
    assert.equal((await staleClose.json()).error.code, 'STALE_SESSION_REVISION');
    const repeatClose = await fetch(`${service.url}/v1/sessions/${created.session.session_id}/browser/close`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ revision: closed.session.revision }),
    });
    assert.equal(repeatClose.status, 200);
    assert.equal((await repeatClose.json()).session.state, 'closed');
    assert.deepEqual(browserSessionManager.closedIds, [browserSessionManager.openedIds[0]]);

    const second = await fetch(`${service.url}/v1/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        project_id: 'browser-stop-project',
        allowed_origins: [fixture.origin],
        browser_open: { url: fixture.url },
      }),
    });
    assert.equal((await second.json()).session.state, 'ready');
    await service.stop();
    assert.equal(browserSessionManager.closeAllCalls, 1);
    assert.ok(browserSessionManager.closedIds.includes(browserSessionManager.openedIds[1]));
  } finally {
    try {
      await service.stop();
    } finally {
      await new Promise(resolve => fixture.server.close(resolve));
    }
  }
});

test('service discovers bounded browser controls through the public session route', async () => {
  const fixture = await browserFixture();
  class TrackingBrowserSessionManager extends BrowserSessionManager {
    openedIds = [];

    async open(options) {
      const session = await super.open(options);
      this.openedIds.push(session.session_id);
      return session;
    }
  }
  const browserSessionManager = new TrackingBrowserSessionManager();
  const service = await startService({ port: 0, browserSessionManager });
  try {
    const create = await fetch(`${service.url}/v1/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        project_id: 'browser-controls-project',
        allowed_origins: [fixture.origin],
        browser_engine: 'chromium',
        browser_open: { url: `${fixture.url}controls` },
      }),
    });
    const created = await create.json();
    const route = `${service.url}/v1/sessions/${created.session.session_id}/browser/controls/discover`;
    const discover = async body => fetch(route, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

    const response = await discover({ revision: created.session.revision });
    const result = await response.json();
    assert.equal(response.status, 200);
    assert.equal(result.schema_version, '1.0');
    assert.equal(result.session_id, created.session.session_id);
    assert.equal(result.revision, created.session.revision);
    assert.equal(result.frame_scope, 'main-document-only');
    assert.equal(result.frames_omitted, true);
    assert.equal(result.controls.length, 64);
    assert.equal(result.truncated, true);
    assert.deepEqual(Object.keys(result).sort(), ['controls', 'frame_scope', 'frames_omitted', 'page', 'revision', 'schema_version', 'session_id', 'truncated']);
    assert.deepEqual(Object.keys(result.page).sort(), ['origin', 'title', 'url']);
    assert.equal(result.page.url, `${fixture.url}controls`);
    assert.equal(result.page.origin, fixture.origin);
    assert.equal(result.page.title, 'service control fixture');
    assert.ok(result.controls.every(control => control.accessible_name.length <= 256));
    const controlKeys = ['accessible_name', 'control_ref', 'disabled', 'enabled', 'kind', 'visible'];
    assert.ok(result.controls.every(control => JSON.stringify(Object.keys(control).sort()) === JSON.stringify(controlKeys)));
    assert.equal(result.controls.filter(control => control.accessible_name === 'Repeat').length, 2);
    assert.equal(new Set(result.controls.filter(control => control.accessible_name === 'Repeat').map(control => control.control_ref)).size, 2);
    const hidden = result.controls.find(control => !control.visible);
    assert.ok(hidden);
    assert.equal(hidden.accessible_name, 'Hidden control');
    assert.equal(hidden.enabled, true);
    assert.equal(hidden.disabled, false);
    const disabled = result.controls.find(control => control.accessible_name === 'Disabled control');
    assert.equal(disabled.visible, true);
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.disabled, true);
    assert.equal(result.controls.find(control => control.accessible_name === 'Subscribe')?.kind, 'checkbox');
    assert.equal(result.controls.find(control => control.accessible_name === 'Continue')?.kind, 'link');
    assert.equal(result.controls.some(control => control.accessible_name === 'Frame only'), false);
    const json = JSON.stringify(result);
    assert.equal(json.includes('bs_'), false);
    assert.equal(json.includes('selector'), false);
    assert.equal(json.includes('script'), false);
    assert.ok(Buffer.byteLength(json) <= 64 * 1024);
    const oneControl = await discover({ revision: created.session.revision, limit: 1 });
    assert.equal(oneControl.status, 200);
    const oneControlBody = await oneControl.json();
    assert.equal(oneControlBody.controls.length, 1);
    assert.equal(oneControlBody.truncated, true);

    const stale = await discover({ revision: created.session.revision - 1 });
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).error.code, 'STALE_SESSION_REVISION');
    const tooMany = await discover({ revision: created.session.revision, limit: 65 });
    assert.equal(tooMany.status, 400);
    assert.equal((await tooMany.json()).error.code, 'INVALID_INPUT');
    const tooSmall = await discover({ revision: created.session.revision, limit: 0 });
    assert.equal(tooSmall.status, 400);
    assert.equal((await tooSmall.json()).error.code, 'INVALID_INPUT');
    const unknown = await discover({ revision: created.session.revision, selector: 'button' });
    assert.equal(unknown.status, 400);
    assert.equal((await unknown.json()).error.code, 'INVALID_INPUT');
    const nonbrowser = await fetch(`${service.url}/v1/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ project_id: 'metadata-only-session' }),
    });
    const nonbrowserSession = await nonbrowser.json();
    const rejectedNonbrowser = await fetch(`${service.url}/v1/sessions/${nonbrowserSession.session_id}/browser/controls/discover`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ revision: nonbrowserSession.revision }),
    });
    assert.equal(rejectedNonbrowser.status, 409);
    assert.equal((await rejectedNonbrowser.json()).error.code, 'BROWSER_SESSION_UNAVAILABLE');
    const privateId = browserSessionManager.openedIds[0];
    const privateRoute = `${service.url}/v1/sessions/${privateId}/browser/controls/discover`;
    const privateResponse = await fetch(privateRoute, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ revision: created.session.revision }),
    });
    assert.equal(privateResponse.status, 409);
    const privateError = JSON.stringify(await privateResponse.json());
    assert.equal(privateError.includes(privateId), false);
    assert.equal(privateError.includes('bs_'), false);
    const close = await fetch(`${service.url}/v1/sessions/${created.session.session_id}/browser/close`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ revision: created.session.revision }),
    });
    const closed = await close.json();
    const rejectedClosed = await discover({ revision: closed.session.revision });
    assert.equal(rejectedClosed.status, 409);
    assert.equal((await rejectedClosed.json()).error.code, 'SESSION_CLOSED');
  } finally {
    await service.stop();
    await new Promise(resolve => fixture.server.close(resolve));
  }
});


test('service approval-gates opaque browser clicks and replays idempotently', async () => {
  const fixture = await browserFixture();
  const operatorToken = 'spectre-operator-secret';
  let authorizations = 0;
  const service = await startService({
    port: 0,
    operatorToken,
    authorizeBrowserAction: async request => {
      authorizations++;
      assert.equal(request.action, 'browser.click');
      assert.equal(request.approval.scope, 'browser.click');
      return true;
    },
  });
  const disabledService = await startService({ port: 0 });
  try {
    const disabledResponse = await globalThis.fetch(`${disabledService.url}/v1/sessions/no-session/browser/controls/no-control/click`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ approval: { scope: 'browser.click', confirmed: true }, revision: 0, idempotency_key: 'disabled' }),
    });
    assert.equal(disabledResponse.status, 403);
    assert.equal((await disabledResponse.json()).error.code, 'APPROVAL_REQUIRED');

    const create = await fetch(`${service.url}/v1/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${operatorToken}` },
      body: JSON.stringify({
        project_id: 'browser-click-project',
        allowed_origins: [fixture.origin],
        browser_open: { url: `${fixture.url}controls` },
      }),
    });
    const created = await create.json();
    const discover = await fetch(`${service.url}/v1/sessions/${created.session.session_id}/browser/controls/discover`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ revision: created.session.revision }),
    });
    const discovery = await discover.json();
    const control = discovery.controls.find(item => item.accessible_name === 'Click target');
    const route = `${service.url}/v1/sessions/${created.session.session_id}/browser/controls/${control.control_ref}/click`;
    const requestBody = {
      approval: { scope: 'browser.click', confirmed: true },
      revision: created.session.revision,
      idempotency_key: 'click-once',
    };
    const click = (body, token = operatorToken) => fetch(route, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token ?? ''}` },
      body: JSON.stringify(body),
    });

    for (const token of [null, 'wrong-token']) {
      const denied = await click(requestBody, token);
      assert.equal(denied.status, 403);
      assert.equal((await denied.json()).error.code, 'APPROVAL_REQUIRED');
    }
    const missingApproval = await click({ revision: requestBody.revision, idempotency_key: 'no-approval' });
    assert.equal(missingApproval.status, 403);
    assert.equal((await missingApproval.json()).error.code, 'APPROVAL_REQUIRED');
    const extraField = await click({ ...requestBody, selector: 'button' });
    assert.equal(extraField.status, 400);
    assert.equal((await extraField.json()).error.code, 'INVALID_INPUT');
    const invalidRevision = await click({ ...requestBody, revision: -1 });
    assert.equal(invalidRevision.status, 400);
    assert.equal((await invalidRevision.json()).error.code, 'INVALID_INPUT');
    const missingKey = await click({ approval: requestBody.approval, revision: requestBody.revision });
    assert.equal(missingKey.status, 400);
    assert.equal((await missingKey.json()).error.code, 'INVALID_INPUT');
    assert.equal(authorizations, 0);

    const response = await click(requestBody);
    const result = await response.json();
    assert.equal(response.status, 200);
    assert.equal(result.schema_version, '1.0');
    assert.equal(result.action.kind, 'browser.click');
    assert.equal(result.action.status, 'completed');
    assert.equal(result.action.control_ref, control.control_ref);
    assert.equal(result.session.state, 'ready');
    assert.equal(result.session.revision, created.session.revision + 2);
    assert.deepEqual(result.observation, { url: `${fixture.url}clicked`, origin: fixture.origin, title: 'Click complete' });
    assert.equal(result.truncated, false);
    assert.equal(JSON.stringify(result).includes('bs_'), false);
    assert.equal(JSON.stringify(result).includes('selector'), false);
    assert.equal(JSON.stringify(result).includes(operatorToken), false);
    assert.equal(JSON.stringify(result).includes('Click complete</title>'), false);
    assert.equal(fixture.clickCount, 1);
    assert.equal(authorizations, 1);

    const replay = await click(requestBody);
    assert.equal(replay.status, 200);
    assert.deepEqual(await replay.json(), result);
    assert.equal(fixture.clickCount, 1);
    assert.equal(authorizations, 1);

    const repeatControl = discovery.controls.find(item => item.accessible_name === 'Repeat');
    const conflicting = await fetch(`${service.url}/v1/sessions/${created.session.session_id}/browser/controls/${repeatControl.control_ref}/click`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${operatorToken}` },
      body: JSON.stringify(requestBody),
    });
    assert.equal(conflicting.status, 409);
    assert.equal((await conflicting.json()).error.code, 'IDEMPOTENCY_KEY_CONFLICT');

    const stale = await fetch(route, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${operatorToken}` },
      body: JSON.stringify({ ...requestBody, revision: result.session.revision, idempotency_key: 'stale-ref' }),
    });
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).error.code, 'STALE_REFERENCE');
  } finally {
    await disabledService.stop();
    await service.stop();
    await new Promise(resolve => fixture.server.close(resolve));
  }
});
test('service evicts old settled browser actions', async () => {
  let browserCount = 0;
  const browserSessionManager = {
    async open() { return { session_id: `bs_${++browserCount}` }; },
    async clickControl() {
      return { url: 'http://127.0.0.1:3000/', origin: 'http://127.0.0.1:3000', title: 'fixture' };
    },
    async closeAll() {},
  };
  const service = await startService({ port: 0, browserSessionManager });
  try {
    const created = await fetch(`${service.url}/v1/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        project_id: 'settled-actions',
        allowed_origins: ['http://127.0.0.1:3000'],
        browser_open: { url: 'http://127.0.0.1:3000/' },
      }),
    });
    assert.equal(created.status, 201);
    const session = (await created.json()).session;
    const route = `${service.url}/v1/sessions/${session.session_id}/browser/controls/test-control/click`;
    let revision = session.revision;
    let firstRequest;
    for (let index = 0; index < 257; index++) {
      const request = {
        approval: { scope: 'browser.click', confirmed: true },
        revision,
        idempotency_key: `settled-${index}`,
      };
      if (index === 0) firstRequest = request;
      const response = await fetch(route, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(request),
      });
      assert.equal(response.status, 200);
      revision = (await response.json()).session.revision;
    }
    const evictedReplay = await fetch(route, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(firstRequest),
    });
    assert.equal(evictedReplay.status, 409);
    assert.equal((await evictedReplay.json()).error.code, 'STALE_SESSION_REVISION');
  } finally {
    await service.stop();
  }
});
test('service persists failed state when browser origin is rejected', async () => {
  await withService(async ({ url }) => {
    const response = await fetch(`${url}/v1/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        project_id: 'browser-origin-project',
        allowed_origins: ['http://example.invalid'],
        browser_open: { url: 'http://127.0.0.1:1/' },
      }),
    });
    const error = await response.json();
    assert.equal(response.status, 400);
    assert.equal(error.error.code, 'UNTRUSTED_ORIGIN');
    const sessions = await (await fetch(`${url}/v1/sessions`)).json();
    const failed = sessions.sessions.find(session => session.project_id === 'browser-origin-project');
    assert.equal(failed.state, 'failed');
    assert.equal(failed.revision, 2);
    assert.equal(failed.browser_backed, true);
  });
});

test('service closes a late browser and marks canceled startup failed', async () => {
  const sessionManager = new SessionManager();
  let notifyStarted;
  const started = new Promise(resolve => { notifyStarted = resolve; });
  const closedIds = [];
  let closeAllCalls = 0;
  const browserSessionManager = {
    open({ signal }) {
      notifyStarted();
      return new Promise(resolve => signal.addEventListener('abort', () => resolve({ session_id: 'bs_late' }), { once: true }));
    },
    async close(sessionId) {
      closedIds.push(sessionId);
      return { session_id: sessionId, state: 'closed' };
    },
    async closeAll() {
      closeAllCalls++;
    },
  };
  const service = await startService({ port: 0, sessionManager, browserSessionManager });
  try {
    const pending = fetch(`${service.url}/v1/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        project_id: 'browser-cancel-project',
        allowed_origins: ['http://127.0.0.1:3000'],
        browser_open: { url: 'http://127.0.0.1:3000/' },
      }),
    });
    await started;
    const stopping = service.stop();
    const response = await pending;
    const error = await response.json();
    await stopping;
    assert.equal(response.status, 409);
    assert.equal(error.error.code, 'REQUEST_ABORTED');
    assert.deepEqual(closedIds, ['bs_late']);
    assert.equal(sessionManager.list()[0].state, 'failed');
    assert.equal(closeAllCalls, 1);
  } finally {
    await service.stop();
  }
});

test('service closes browser after ready-state persistence failure', async () => {
  const sessionManager = new SessionManager();
  const persisted = new Map();
  const closedIds = [];
  const store = {
    list: () => [],
    put(kind, id, value) {
      if (kind === 'session' && value.state === 'ready') throw new Error('write failed');
      persisted.set(`${kind}:${id}`, value);
    },
    close() {},
  };
  const browserSessionManager = {
    async open() {
      return { session_id: 'bs_private' };
    },
    async close(sessionId) {
      closedIds.push(sessionId);
      return { session_id: sessionId, state: 'closed' };
    },
    async closeAll() {},
  };
  const service = await startService({ port: 0, sessionManager, browserSessionManager, store });
  try {
    const response = await fetch(`${service.url}/v1/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        project_id: 'browser-persistence-project',
        allowed_origins: ['http://127.0.0.1:3000'],
        browser_open: { url: 'http://127.0.0.1:3000/' },
      }),
    });
    const error = await response.json();
    const session = sessionManager.list()[0];
    assert.equal(response.status, 500);
    assert.equal(error.error.code, 'INTERNAL_ERROR');
    assert.equal(session.state, 'failed');
    assert.equal(persisted.get(`session:${session.session_id}`).state, 'failed');
    assert.deepEqual(closedIds, ['bs_private']);
    assert.equal(JSON.stringify(error).includes('bs_private'), false);
  } finally {
    await service.stop();
  }
});
test('service fails browser-backed sessions after an untrusted post-start navigation', async () => {
  const destination = http.createServer((_req, res) => res.end('<title>outside</title>'));
  await new Promise(resolve => destination.listen(0, '127.0.0.1', resolve));
  const destinationUrl = `http://127.0.0.1:${destination.address().port}/`;
  const source = http.createServer((_req, res) => res.end(`<script>setTimeout(() => location.href = '${destinationUrl}', 250)</script><title>inside</title>`));
  await new Promise(resolve => source.listen(0, '127.0.0.1', resolve));
  const sourceUrl = `http://127.0.0.1:${source.address().port}/`;
  const service = await startService({ port: 0 });
  try {
    const create = await fetch(`${service.url}/v1/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ project_id: 'browser-origin-project', allowed_origins: [new URL(sourceUrl).origin], browser_open: { url: sourceUrl } }),
    });
    const { session } = await create.json();
    assert.equal(create.status, 201);
    await new Promise(resolve => setTimeout(resolve, 1000));
    const response = await fetch(`${service.url}/v1/sessions/${session.session_id}/browser/controls/discover`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ revision: session.revision }),
    });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.code, 'UNTRUSTED_ORIGIN');
    const listed = await (await fetch(`${service.url}/v1/sessions`)).json();
    assert.equal(listed.sessions.find(item => item.session_id === session.session_id).state, 'failed');
  } finally {
    await service.stop();
    await new Promise(resolve => source.close(resolve));
    await new Promise(resolve => destination.close(resolve));
  }
});
test('service rejects requests while shutdown is waiting for browser cleanup', async () => {
  let enterCloseAll;
  let releaseCloseAll;
  const entered = new Promise(resolve => { enterCloseAll = resolve; });
  const gate = new Promise(resolve => { releaseCloseAll = resolve; });
  const browserSessionManager = { closeAll: async () => { enterCloseAll(); await gate; } };
  const service = await startService({ port: 0, browserSessionManager });
  const stopping = service.stop();
  try {
    await entered;
    const response = await fetch(`${service.url}/v1/health`);
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error.code, 'SERVICE_STOPPING');
  } finally {
    releaseCloseAll();
    await stopping;
  }
});

test('service executes explicit runs only after a fresh validated pass report', async () => {
  const fixture = jobFixture('pass');
  const persisted = new Map();
  const store = {
    list: () => [],
    put(kind, id, value) { persisted.set(`${kind}:${id}`, structuredClone(value)); },
    close() {},
  };
  const service = await startService({ port: 0, store, executorOptions: { runnerPath: fixture.runner } });
  try {
    const response = await fetch(`${service.url}/v1/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ project_id: 'explicit-pass', project_path: fixture.project, type: 'test', profile: 'quick', engine: 'chromium' }),
    });
    const accepted = await response.json();
    assert.equal(response.status, 202);
    const completed = await waitForJob(service.url, accepted.run_id, job => job.state === 'completed');
    assert.equal(completed.result.status, 'passed');
    assert.equal(completed.result.report.validation.complete_report, true);
    assert.equal(completed.result.report.validation.passed, 1);
    assert.equal(persisted.get(`job:${completed.job_id}`).state, 'completed');
  } finally {
    await service.stop();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('service never passes malformed or missing run reports', async () => {
  const invalid = jobFixture('invalid');
  const missing = jobFixture('missing');
  const service = await startService({ port: 0, executorOptions: { runnerPath: invalid.runner } });
  try {
    for (const [project, expectedCode] of [[invalid.project, 'RUN_RESULT_INVALID'], [missing.project, 'RUN_RESULT_MISSING']]) {
      const response = await fetch(`${service.url}/v1/runs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ project_id: project, project_path: project, type: 'playwright_test', profile: 'quick', engine: 'chromium' }),
      });
      const accepted = await response.json();
      const terminal = await waitForJob(service.url, accepted.run_id, job => ['completed', 'failed', 'inconclusive', 'canceled'].includes(job.state));
      assert.notEqual(terminal.state, 'completed');
      assert.equal(terminal.result.error.code, expectedCode);
    }
  } finally {
    await service.stop();
    rmSync(invalid.root, { recursive: true, force: true });
    rmSync(missing.root, { recursive: true, force: true });
  }
});

test('service cancels running children, rejects stale revisions, and advances the queue', async () => {
  const first = jobFixture('sleep');
  const second = jobFixture('pass');
  const unsafeName = join(first.root, 'project;touch injected-marker');
  renameSync(first.project, unsafeName);
  const marker = join(unsafeName, 'injected-marker');
  const service = await startService({ port: 0, jobManager: new JobManager({ maxQueued: 4, maxRunning: 1 }), executorOptions: { runnerPath: first.runner } });
  try {
    const firstResponse = await fetch(`${service.url}/v1/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ project_id: 'cancel-first', project_path: unsafeName, type: 'test', profile: 'quick', engine: 'chromium' }),
    });
    const firstAccepted = await firstResponse.json();
    const running = await waitForJob(service.url, firstAccepted.run_id, job => job.state === 'running');
    const secondResponse = await fetch(`${service.url}/v1/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ project_id: 'queue-second', project_path: second.project, type: 'test', profile: 'quick', engine: 'chromium' }),
    });
    const secondAccepted = await secondResponse.json();
    const queued = await (await fetch(`${service.url}/v1/runs/${secondAccepted.run_id}`)).json();
    assert.equal(queued.state, 'queued');
    const stale = await fetch(`${service.url}/v1/runs/${firstAccepted.run_id}/cancel`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ revision: running.revision - 1 }),
    });
    assert.equal(stale.status, 400);
    assert.equal((await stale.json()).error.code, 'STALE_JOB_REVISION');
    const cancel = await fetch(`${service.url}/v1/runs/${firstAccepted.run_id}/cancel`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ revision: running.revision, reason: 'user' }),
    });
    const canceled = await cancel.json();
    assert.equal(canceled.state, 'canceled');
    const completed = await waitForJob(service.url, secondAccepted.run_id, job => job.state === 'completed');
    assert.equal(completed.result.status, 'passed');
    assert.equal(existsSync(marker), false);
  } finally {
    await service.stop();
    rmSync(first.root, { recursive: true, force: true });
    rmSync(second.root, { recursive: true, force: true });
  }
});

test('service stop terminates active run and persists cancellation', async () => {
  const fixture = jobFixture('sleep');
  const jobs = new JobManager();
  const persisted = new Map();
  const store = {
    list: () => [],
    put(kind, id, value) { persisted.set(`${kind}:${id}`, structuredClone(value)); },
    close() {},
  };
  const service = await startService({ port: 0, jobManager: jobs, store, executorOptions: { runnerPath: fixture.runner } });
  let jobId;
  try {
    const response = await fetch(`${service.url}/v1/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ project_id: 'stop-cleanup', project_path: fixture.project, type: 'test', profile: 'quick', engine: 'chromium' }),
    });
    jobId = (await response.json()).run_id;
    await waitForJob(service.url, jobId, job => job.state === 'running');
  } finally {
    await service.stop();
    assert.equal(jobs.get(jobId).state, 'canceled');
    assert.equal(persisted.get(`job:${jobId}`).cancel_reason, 'service_stop');
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('service validates run profile and engine before queueing', async () => {
  await withService(async ({ url }) => {
    for (const body of [{ profile: 'bad' }, { engine: 'bad' }]) {
      const response = await fetch(`${url}/v1/runs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ project_id: 'invalid-run', ...body }),
      });
      assert.equal(response.status, 400);
      assert.equal((await response.json()).error.code, 'INVALID_INPUT');
    }
  });
});
test('service requires operator authorization for run and session creation', async () => {
  const operatorToken = 'service-operator-secret';
  const events = [];
  const service = await startService({ port: 0, operatorToken, onEvent: event => events.push(event) });
  try {
    const unauthorizedStatuses = [];
    let sessionId;
    let runId;
    for (const [path, body] of [
      ['/v1/sessions', { project_id: 'authorized-session' }],
      ['/v1/runs', { project_id: 'authorized-run', type: 'test' }],
    ]) {
      const request = authorization => globalThis.fetch(`${service.url}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(authorization ? { authorization } : {}) },
        body: JSON.stringify(body),
      });
      const denied = await request();
      unauthorizedStatuses.push(denied.status);
      const accepted = await request(`Bearer ${operatorToken}`);
      assert.ok([201, 202].includes(accepted.status), `${path} rejected the configured operator token`);
      const result = await accepted.json();
      if (path === '/v1/sessions') sessionId = result.session_id;
      else runId = result.job_id;
    }
    assert.ok(unauthorizedStatuses.every(status => [401, 403].includes(status)), `unauthorized creation returned ${unauthorizedStatuses}`);
    const cancel = await globalThis.fetch(`${service.url}/v1/runs/${runId}/cancel`, { method: 'POST', body: JSON.stringify({ revision: 0 }) });
    const close = await globalThis.fetch(`${service.url}/v1/sessions/${sessionId}/browser/close`, { method: 'POST' });
    assert.equal(cancel.status, 401);
    assert.equal(close.status, 401);
    assert.ok(events.some(event => event.type === 'session.state'));
    assert.ok(events.some(event => event.type === 'job.state'));
  } finally {
    await service.stop();
  }

  const unconfigured = await startServiceRaw({ port: 0 });
  try {
    const denied = await globalThis.fetch(`${unconfigured.url}/v1/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ project_id: 'must-authenticate' }),
    });
    assert.equal(denied.status, 401);
  } finally {
    await unconfigured.stop();
  }
});
test('service applies dashboard concurrency settings to queued work', async () => {
  const jobs = new JobManager({ maxQueued: 4, maxRunning: 1 });
  const started = [];
  const jobExecutor = {
    start(job) { started.push(job); },
    cancel() {},
    async stop() { return []; },
  };
  const service = await startService({ port: 0, jobManager: jobs, jobExecutor });
  try {
    for (let index = 0; index < 2; index++) {
      const response = await fetch(`${service.url}/v1/runs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ project_id: 'settings-project', project_path: process.cwd(), type: 'test', profile: 'quick', engine: 'chromium' }),
      });
      assert.equal(response.status, 202);
    }
    assert.equal(started.length, 1);

    service.applySettings({ max_concurrent_jobs: 2, retention_days: 30 });
    assert.equal(started.length, 2);
  } finally {
    await service.stop();
  }
});
test('service does not schedule retention when listen fails', async () => {
  const blocker = http.createServer();
  await new Promise(resolve => blocker.listen(0, '127.0.0.1', resolve));
  const originalSetInterval = globalThis.setInterval;
  const scheduledIntervals = [];
  globalThis.setInterval = (callback, delay) => {
    scheduledIntervals.push({ callback, delay });
    return { unref() {} };
  };
  try {
    await assert.rejects(
      startServiceRaw({ host: '127.0.0.1', port: blocker.address().port }),
      { code: 'EADDRINUSE' },
    );
    assert.deepEqual(scheduledIntervals, []);
  } finally {
    globalThis.setInterval = originalSetInterval;
    await new Promise(resolve => blocker.close(resolve));
  }
});

