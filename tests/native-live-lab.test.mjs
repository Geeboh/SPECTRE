import assert from 'node:assert/strict';
import http from 'node:http';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as nodeModule from 'node:module';
import { test } from 'node:test';
import { createDashboardCredential, writeDashboardConfig } from '../src/dashboard-auth.mjs';
import { startDashboard } from '../src/dashboard.mjs';
import { BrowserSessionManager } from '../src/browser-session.mjs';
import { startService } from '../src/service.mjs';
import { PersistentStore } from '../src/storage.mjs';

function agent(kind, id) { return { kind, id }; }

async function listen(server) {
  await new Promise((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  return server.address().port;
}

async function close(server) {
  if (!server?.listening) return;
  await new Promise((resolveClose, reject) => server.close(error => error ? reject(error) : resolveClose()));
}

test('native Live Lab opens owned sessions and completes authenticated candidate workflow', { timeout: 120_000 }, async t => {
  if (typeof nodeModule.stripTypeScriptTypes !== 'function') {
    t.skip('Node 24+ is required for native OMP extension integration');
    return;
  }

  const root = mkdtempSync(join(tmpdir(), 'spectre-native-live-lab-'));
  const extensionRoot = join(root, 'extension');
  const configHome = join(root, 'config');
  const configPath = join(configHome, 'spectre', 'dashboard-auth.json');
  const previousConfigHome = process.env.XDG_CONFIG_HOME;
  let dashboardSlowResolve;
  const dashboardSlowRequested = new Promise(resolveSlow => { dashboardSlowResolve = resolveSlow; });
  let serviceSlowResolve;
  const serviceSlowRequested = new Promise(resolveSlow => { serviceSlowResolve = resolveSlow; });
  let serverPort;
  const fixtureServer = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', `http://127.0.0.1:${serverPort}`).pathname;
    if (pathname === '/slow-dashboard' || pathname === '/slow-service') {
      (pathname === '/slow-dashboard' ? dashboardSlowResolve : serviceSlowResolve)();
      const timer = setTimeout(() => { if (!res.destroyed) res.end('<title>slow fixture</title><main>ready</main>'); }, 5000);
      req.once('close', () => clearTimeout(timer));
      return;
    }
    if (pathname === '/redirect') {
      res.writeHead(302, { location: `http://localhost:${serverPort}/` });
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head><title>Native Live Lab fixture</title><style>h1{color:#536477}</style></head><body><main><h1>Disposable Live Lab fixture</h1><button id="action">Run fixture action</button><p id="status">Original status</p></main><script>document.querySelector("#action").addEventListener("click",()=>document.querySelector("#status").textContent="Fixture action completed")</script></body></html>');
  });

  let service;
  let dashboard;
  let serviceStopped = false;
  let dashboardStopped = false;
  try {
    serverPort = await listen(fixtureServer);
    const fixtureUrl = `http://127.0.0.1:${serverPort}/`;
    const fixtureOrigin = new URL(fixtureUrl).origin;

    mkdirSync(join(extensionRoot, 'src'), { recursive: true });
    copyFileSync(resolve(import.meta.dirname, '../src/dashboard-auth.mjs'), join(extensionRoot, 'src/dashboard-auth.mjs'));
    const source = await import('node:fs/promises').then(fs => fs.readFile(resolve(import.meta.dirname, '../src/main.ts'), 'utf8'));
    writeFileSync(join(extensionRoot, 'src/main.mjs'), nodeModule.stripTypeScriptTypes(source, { mode: 'strip' }));
    const { default: registerExtension } = await import(`${pathToFileURL(join(extensionRoot, 'src/main.mjs')).href}?native-live-lab=${Date.now()}`);
    const chain = {
      optional() { return this; }, describe() { return this; }, min() { return this; }, max() { return this; }, int() { return this; },
    };
    const tools = new Map();
    let commandName;
    registerExtension({
      zod: {
        object: () => chain, enum: () => chain, number: () => chain, string: () => chain,
        boolean: () => chain, array: () => chain, any: () => chain,
      },
      registerTool: tool => tools.set(tool.name, tool),
      registerCommand: name => { commandName = name; },
      sendMessage() {},
    });
    const lab = tools.get('spectre_lab');
    assert.ok(lab?.execute);
    assert.equal(commandName, 'spectre');
    assert.equal(tools.has('playwright_fast'), false);

    const credential = createDashboardCredential({ id: 'native-live-lab-operator', role: 'operator', token: 'test-only-operator-token' });
    const store = new PersistentStore(join(root, 'state.db'));
    const browserManager = new BrowserSessionManager();
    service = await startService({ port: 0, store, browserSessionManager: browserManager });
    dashboard = await startDashboard({
      host: '127.0.0.1', port: 0, credentials: [credential], store,
      livePreview: service.livePreview, liveLab: service.liveLab,
    });
    const dashboardPort = Number(new URL(dashboard.url).port);
    process.env.XDG_CONFIG_HOME = configHome;
    await writeDashboardConfig(configPath, {
      schema_version: 1,
      bind: { host: '127.0.0.1', port: dashboardPort },
      credentials: [credential],
    });
    const main = agent('main', 'native-main-owner');
    const candidateAgent = agent('sub', 'native-candidate-agent');
    const reviewer = agent('sub', 'native-reviewer-agent');
    const invoke = (params, caller = main, signal) => lab.execute('native-live-lab-test', params, signal, undefined, { cwd: root, agent: caller });
    const parse = result => JSON.parse(result.content[0].text);

    const unauthenticated = await fetch(`${dashboard.url}/v1/lab/native`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'session_open', project_id: root, target_url: fixtureUrl }),
    });
    assert.equal(unauthenticated.status, 401);
    const missingWorkflowField = await fetch(`${dashboard.url}/v1/lab/workflows`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-spectre-dashboard-hash': credential.token_hash, 'x-spectre-agent-id': main.id, 'x-spectre-agent-kind': main.kind },
      body: JSON.stringify({ action: 'create', mode: 'small', baseline_revision: 0 }),
    });
    assert.equal(missingWorkflowField.status, 400);
    assert.match((await missingWorkflowField.json()).error.message, /session_id/);
    const standaloneUnauthenticated = await fetch(`${service.url}/v1/sessions`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ project_id: root, owner: 'spoofed', allowed_origins: [fixtureOrigin], browser_engine: 'chromium', browser_open: { url: fixtureUrl } }),
    });
    assert.equal(standaloneUnauthenticated.status, 401);
    await assert.rejects(() => invoke({ action: 'session_open', target_url: fixtureUrl }, agent('sub', 'wrong-role')), /requires a main agent/);
    const unauthorizedRole = await fetch(`${dashboard.url}/v1/lab/native`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-spectre-dashboard-hash': credential.token_hash, 'x-spectre-agent-id': 'wrong-role', 'x-spectre-agent-kind': 'sub' },
      body: JSON.stringify({ type: 'session_open', project_id: root, target_url: fixtureUrl }),
    });
    assert.equal(unauthorizedRole.status, 403);
    await assert.rejects(() => invoke({ action: 'session_open', target_url: 'file:///tmp/not-authorized.html' }), /target_url must be an HTTP\(S\) URL/);
    await assert.rejects(() => invoke({ action: 'session_open', target_url: `http://127.0.0.1:${serverPort}/redirect` }), /UNTRUSTED_ORIGIN/);
    await assert.rejects(() => invoke({ action: 'create', mode: 'small', baseline_revision: 0 }), /SPECTRE Lab create requires session_id/);
    await assert.rejects(() => invoke({ action: 'start_candidate_work', workflow_id: 'missing', }, agent('main', 'wrong-role')), /requires expected_revision/);

    const opened = parse(await invoke({ action: 'session_open', target_url: fixtureUrl }));
    assert.equal(opened.state, 'ready');
    assert.equal(opened.browser_backed, true);
    assert.equal(opened.browser_engine, 'chromium');
    assert.equal(opened.url, fixtureUrl);
    assert.ok(Number.isSafeInteger(opened.revision));
    assert.ok(Number.isSafeInteger(opened.document_generation));
    assert.match(opened.session_id, /^s_/);
    const retrieved = parse(await invoke({ action: 'session_get', session_id: opened.session_id }));
    assert.equal(retrieved.session_id, opened.session_id);
    assert.equal(retrieved.state, 'ready');
    assert.equal(retrieved.revision, opened.revision);
    await assert.rejects(() => invoke({ action: 'session_get', session_id: opened.session_id }, agent('main', 'another-owner')), /session belongs to another agent/);
    await assert.rejects(() => invoke({ action: 'session_inspect', session_id: opened.session_id, expected_revision: opened.revision - 1, source: 'dom' }), /STALE_SESSION_REVISION/);
    const dom = parse(await invoke({ action: 'session_inspect', session_id: opened.session_id, expected_revision: opened.revision, source: 'dom' }));
    assert.match(dom.inspection.body_text, /Disposable Live Lab fixture/);
    const baselineStyle = parse(await invoke({ action: 'session_inspect', session_id: opened.session_id, expected_revision: opened.revision, source: 'css', selector: 'h1' }));
    assert.match(JSON.stringify(baselineStyle.inspection), /83,\s*100,\s*119/);

    const workflow = parse(await invoke({ action: 'create', mode: 'small', session_id: opened.session_id, baseline_revision: opened.revision }));
    assert.equal(workflow.state, 'planning');
    assert.equal(workflow.session_id, opened.session_id);
    const candidateId = 'candidate-a';
    const fork = parse(await invoke({
      action: 'candidate_action', workflow_id: workflow.workflow_id, operation: 'fork', candidate_id: candidateId,
      session_revision: opened.revision, candidate_revision: 0, document_generation: opened.document_generation, idempotency_key: 'fork-a',
    }));
    assert.ok(fork.result.candidate_session_id);
    const added = parse(await invoke({ action: 'add_candidate', workflow_id: workflow.workflow_id, expected_revision: workflow.revision, candidate_id: candidateId }, candidateAgent));
    const started = parse(await invoke({ action: 'start_candidate_work', workflow_id: workflow.workflow_id, expected_revision: added.revision }));
    assert.equal(started.state, 'candidate_work');
    await assert.rejects(() => invoke({
      action: 'candidate_action', workflow_id: workflow.workflow_id, operation: 'patch', candidate_id: candidateId,
      session_revision: opened.revision, candidate_revision: 0, document_generation: fork.document_generation,
      idempotency_key: 'wrong-agent-patch', input: { selector: 'h1', declarations: [{ property: 'color', value: '#c80000' }] },
    }), /assigned subagent/);

    const patched = parse(await invoke({
      action: 'candidate_action', workflow_id: workflow.workflow_id, operation: 'patch', candidate_id: candidateId,
      session_revision: opened.revision, candidate_revision: 0, document_generation: fork.document_generation,
      idempotency_key: 'patch-red', input: { selector: 'h1', declarations: [{ property: 'color', value: '#c80000' }] },
    }, candidateAgent));
    const redStyle = parse(await invoke({
      action: 'candidate_action', workflow_id: workflow.workflow_id, operation: 'inspect', candidate_id: candidateId,
      session_revision: opened.revision, candidate_revision: patched.revision, document_generation: patched.document_generation,
      input: { selector: 'h1' },
    }, candidateAgent));
    assert.match(JSON.stringify(redStyle.result), /200,\s*0,\s*0/);

    const undone = parse(await invoke({
      action: 'candidate_action', workflow_id: workflow.workflow_id, operation: 'undo', candidate_id: candidateId,
      session_revision: opened.revision, candidate_revision: patched.revision, document_generation: patched.document_generation,
      idempotency_key: 'undo-red',
    }, candidateAgent));
    const undoneStyle = parse(await invoke({
      action: 'candidate_action', workflow_id: workflow.workflow_id, operation: 'inspect', candidate_id: candidateId,
      session_revision: opened.revision, candidate_revision: undone.revision, document_generation: undone.document_generation,
      input: { selector: 'h1' },
    }, candidateAgent));
    assert.match(JSON.stringify(undoneStyle.result), /83,\s*100,\s*119/);
    const patchedAgain = parse(await invoke({
      action: 'candidate_action', workflow_id: workflow.workflow_id, operation: 'patch', candidate_id: candidateId,
      session_revision: opened.revision, candidate_revision: undone.revision, document_generation: undone.document_generation,
      idempotency_key: 'patch-green', input: { selector: 'h1', declarations: [{ property: 'color', value: '#00c800' }] },
    }, candidateAgent));
    const reset = parse(await invoke({
      action: 'candidate_action', workflow_id: workflow.workflow_id, operation: 'reset', candidate_id: candidateId,
      session_revision: opened.revision, candidate_revision: patchedAgain.revision, document_generation: patchedAgain.document_generation,
      idempotency_key: 'reset-green',
    }, candidateAgent));
    const resetStyle = parse(await invoke({
      action: 'candidate_action', workflow_id: workflow.workflow_id, operation: 'inspect', candidate_id: candidateId,
      session_revision: opened.revision, candidate_revision: reset.revision, document_generation: reset.document_generation,
      input: { selector: 'h1' },
    }, candidateAgent));
    assert.match(JSON.stringify(resetStyle.result), /83,\s*100,\s*119/);
    const completed = parse(await invoke({
      action: 'complete_candidate', workflow_id: workflow.workflow_id, expected_revision: started.revision,
      candidate_id: candidateId, evidence: 'Computed style verified; undo and reset restored the baseline.',
    }, candidateAgent));
    const assigned = parse(await invoke({ action: 'assign_reviewer', workflow_id: workflow.workflow_id, expected_revision: completed.revision }, reviewer));
    const reviewerPreview = parse(await invoke({ action: 'candidate_preview', workflow_id: workflow.workflow_id, candidate_id: candidateId }, reviewer));
    assert.equal(reviewerPreview.preview.mime_type, 'image/png');
    assert.match(reviewerPreview.preview.sha256, /^[a-f0-9]{64}$/);
    await assert.rejects(() => service.liveLab.captureCandidateFrame({
      sessionId: opened.session_id, candidateId, credentialId: credential.id, role: 'operator',
    }), error => error?.code === 'APPROVAL_REQUIRED');
    const reviewed = parse(await invoke({
      action: 'review', workflow_id: workflow.workflow_id, expected_revision: assigned.revision,
      decision: 'approve', evidence: `Candidate preview ${reviewerPreview.preview.sha256} and computed style inspected; reversible changes verified.`, selected_candidate_id: candidateId,
    }, reviewer));
    const accepted = parse(await invoke({ action: 'accept', workflow_id: workflow.workflow_id, expected_revision: reviewed.revision, selected_candidate_id: candidateId }));
    assert.equal(accepted.state, 'accepted');
    assert.equal(parse(await invoke({ action: 'get', workflow_id: workflow.workflow_id })).state, 'accepted');

    const closed = parse(await invoke({ action: 'session_close', session_id: opened.session_id, expected_revision: opened.revision }));
    assert.equal(closed.state, 'closed');
    const closedAgain = parse(await invoke({ action: 'session_close', session_id: opened.session_id, expected_revision: closed.revision }));
    assert.equal(closedAgain.state, 'closed');

    const cancelSession = parse(await invoke({ action: 'session_open', target_url: fixtureUrl }));
    const secondWorkflow = parse(await invoke({ action: 'create', mode: 'small', session_id: cancelSession.session_id, baseline_revision: cancelSession.revision }));
    const canceled = parse(await invoke({ action: 'cancel', workflow_id: secondWorkflow.workflow_id, expected_revision: secondWorkflow.revision }));
    assert.equal(canceled.state, 'cancelled');
    const cancelClosed = parse(await invoke({ action: 'session_close', session_id: cancelSession.session_id, expected_revision: cancelSession.revision }));
    assert.equal(cancelClosed.state, 'closed');
    assert.ok(browserManager.retainedResources().every(resource => resource.state === 'closed'));

    const dashboardStartup = invoke({ action: 'session_open', target_url: `http://127.0.0.1:${serverPort}/slow-dashboard` });
    const dashboardStartupFailure = assert.rejects(dashboardStartup, /REQUEST_ABORTED|dashboard shutdown canceled/);
    await dashboardSlowRequested;
    await dashboard.stop();
    dashboardStopped = true;
    await dashboardStartupFailure;
    assert.ok(browserManager.retainedResources().every(resource => resource.state === 'closed'));

    const serviceStartup = service.liveLab.sessions.open(
      { projectId: root, targetUrl: `http://127.0.0.1:${serverPort}/slow-service` },
      { credential_id: credential.id, role: 'operator', agent_id: main.id, agent_kind: main.kind },
    );
    const serviceStartupFailure = assert.rejects(serviceStartup, error => error?.code === 'REQUEST_ABORTED');
    await serviceSlowRequested;
    await service.stop();
    serviceStopped = true;
    await serviceStartupFailure;
    assert.ok(browserManager.retainedResources().every(resource => resource.state === 'closed'));
  } finally {
    try {
      if (!dashboardStopped) await dashboard?.stop();
    } finally {
      try {
        if (service && !serviceStopped) await service.stop();
      } finally {
        if (previousConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
        else process.env.XDG_CONFIG_HOME = previousConfigHome;
        await close(fixtureServer);
        rmSync(root, { recursive: true, force: true });
      }
    }
  }
});
