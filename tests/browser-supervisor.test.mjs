import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { startLiveLabFixture } from './live-lab/fixture-server.mjs';
import { BrowserSessionManager } from '../src/browser-session.mjs';
import { exportLifecycleDiagnostics } from '../src/lifecycle-diagnostics.mjs';
import { createDashboardCredential } from '../src/dashboard-auth.mjs';
import { startDashboard } from '../src/dashboard.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const diagnostics = join(root, '.runtime', 'diagnostics', `browser-supervisor-${Date.now()}-${process.pid}.jsonl`);

function record(event, details = {}) {
  mkdirSync(dirname(diagnostics), { recursive: true, mode: 0o700 });
  appendFileSync(diagnostics, `${JSON.stringify({ at: new Date().toISOString(), event, ...details })}\n`, { mode: 0o600 });
}

function procIdentity(pid) {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  return {
    pid,
    state: fields[0],
    process_group: Number(fields[2]),
    session: Number(fields[3]),
    start_time: fields[19],
    cgroup: readFileSync(`/proc/${pid}/cgroup`, 'utf8'),
  };
}

function sameProcess(identity) {
  try {
    return procIdentity(identity.pid).start_time === identity.start_time;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

function processGroupExists(group) {
  try {
    process.kill(-group, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    if (error.code === 'EPERM') return true;
    throw error;
  }
}


async function waitForExit(identity) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (!sameProcess(identity)) return;
    await new Promise(resolveWait => setTimeout(resolveWait, 50));
  }
  throw new Error(`owned process ${identity.pid} remained after cleanup`);
}

async function waitForEmptyGroup(group) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (!processGroupExists(group)) return;
    await new Promise(resolveWait => setTimeout(resolveWait, 50));
  }
  throw new Error(`owned browser process group ${group} remained after cleanup`);
}

function bounded(promise, milliseconds, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), milliseconds);
      timer.unref();
    }),
  ]).finally(() => clearTimeout(timer));
}

test('owner SIGKILL retains an explicit descendant-cleanup gap', { skip: process.platform !== 'linux' }, async () => {
  const fixture = await startLiveLabFixture();
  const sockets = new Set();
  fixture.server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  const stateDirectory = `${diagnostics}.state`;
  const source = `
    import { BrowserSessionManager } from ${JSON.stringify(new URL('../src/browser-session.mjs', import.meta.url).href)};
    import { openLifecycleDiagnosticDescriptor } from ${JSON.stringify(new URL('../src/lifecycle-diagnostics.mjs', import.meta.url).href)};
    const manager = new BrowserSessionManager({ diagnosticFd: openLifecycleDiagnosticDescriptor(${JSON.stringify(stateDirectory)}) });
    try {
      const session = await manager.open({ url: ${JSON.stringify(fixture.url)}, allowedOrigins: [${JSON.stringify(fixture.origin)}] });
      process.send({ type: 'ready', state: session.state, resource: manager.retainedResources()[0] });
      setInterval(() => {}, 1000);
    } catch (error) {
      process.send({ type: 'startup_failed', error: error.message, resources: manager.retainedResources() }, () => process.exit(1));
    }
  `;
  const owner = spawn(process.execPath, ['--input-type=module', '-e', source], {
    cwd: root,
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let diagnosticBuffer = '';
  let cleanupDiagnosticResolve;
  const cleanupDiagnostic = new Promise(resolveDiagnostic => { cleanupDiagnosticResolve = resolveDiagnostic; });
  owner.stderr.setEncoding('utf8').on('data', chunk => {
    const lines = `${diagnosticBuffer}${chunk}`.split('\n');
    diagnosticBuffer = lines.pop();
    for (const line of lines) {
      try {
        const diagnostic = JSON.parse(line);
        if (diagnostic.event === 'browser_cleanup_unverified') cleanupDiagnosticResolve(diagnostic);
      } catch {}
    }
  });
  try {
    const ready = await bounded(new Promise((resolveReady, reject) => {
      owner.once('message', resolveReady);
      owner.once('error', reject);
      owner.once('exit', (code, signal) => reject(new Error(`owner exited before ready (${code}, ${signal})`)));
    }), 40_000, 'owner did not open fixture-backed browser');
    assert.equal(ready.type, 'ready', JSON.stringify(ready));
    assert.equal(ready.state, 'ready');
    const browserDiagnostic = ready.resource.guardian_diagnostics.find(({ event }) => event === 'browser_process_started');
    const guardianDiagnostic = ready.resource.guardian_diagnostics.find(({ event }) => event === 'browser_process_started');
    assert.ok(Number.isInteger(browserDiagnostic?.browser_pid), 'guardian retained its exact BrowserServer process identity');
    assert.ok(Number.isInteger(guardianDiagnostic?.guardian_pid), 'guardian retained its process identity');
    const browserIdentity = procIdentity(browserDiagnostic.browser_pid);
    const guardianIdentity = procIdentity(guardianDiagnostic.guardian_pid);
    assert.equal(browserIdentity.process_group, browserIdentity.pid);
    assert.equal(browserIdentity.session, browserIdentity.pid);
    assert.equal(processGroupExists(browserIdentity.process_group), true, 'owned browser process group remains present before owner loss');
    const activeSockets = [...sockets];
    assert.ok(activeSockets.length > 0, 'fixture had an active browser connection');
    const socketsClosed = Promise.all(activeSockets.map(socket => socket.destroyed
      ? Promise.resolve()
      : new Promise(resolveClose => socket.once('close', resolveClose))));
    const exited = new Promise(resolveExit => owner.once('exit', (code, signal) => resolveExit({ code, signal })));
    owner.kill('SIGKILL');
    const exit = await bounded(exited, 8000, 'controlled owner process did not exit');
    assert.equal(exit.signal, 'SIGKILL');
    await bounded(socketsClosed, 8000, 'fixture connection remained open after guardian cleanup');
    const cleanup = await bounded(cleanupDiagnostic, 12_000, 'guardian cleanup result was not reported');
    assert.equal(cleanup.reason, 'descendant_ownership_unverified');
    assert.ok(cleanup.browser_exit && (cleanup.browser_exit.code === null || Number.isInteger(cleanup.browser_exit.code)));
    const exported = exportLifecycleDiagnostics(stateDirectory);
    assert.equal(exported.status, 'verified');
    const persisted = exported.records.filter(record => record.record_type === 'browser_guardian');
    assert.ok(persisted.some(({ event, details }) => event === 'browser_cleanup_unverified' && details.reason === cleanup.reason));
    assert.ok(persisted.every(record => record.session_id === ready.resource.session_id && record.generation === ready.resource.generation));
    assert.equal(JSON.stringify(persisted).includes('ws://'), false);
    const dashboard = await startDashboard({
      host: '127.0.0.1',
      port: 0,
      credentials: [createDashboardCredential({ id: 'life09-test', role: 'operator', token: 'life09-test-token' })],
      lifecycle: async () => ({ diagnostics: exportLifecycleDiagnostics(stateDirectory) }),
    });
    try {
      const response = await fetch(`${dashboard.url}/v1/lifecycle/diagnostics`, {
        headers: { authorization: 'Bearer life09-test-token' },
      });
      assert.equal(response.status, 200);
      const operatorExport = await response.json();
      assert.ok(operatorExport.records.some(({ event, details }) => event === 'browser_cleanup_unverified' && details.reason === cleanup.reason));
    } finally {
      await dashboard.stop();
    }
    await waitForExit(browserIdentity);
    await waitForExit(guardianIdentity);
    await waitForEmptyGroup(browserIdentity.process_group);
    await fixture.stop();
    record('owner-sigkill-cleanup-unverified', {
      owner_exit: exit.signal,
      browser_pid: browserDiagnostic.browser_pid,
      browser_exit: cleanup.browser_exit,
      reason: cleanup.reason,
      fixture_connections_closed: true,
      browser_process_exited: true,
      guardian_process_exited: true,
      browser_process_group_empty: true,
    });
  } finally {
    if (owner.exitCode === null && owner.signalCode === null) owner.kill('SIGKILL');
    for (const socket of sockets) socket.destroy();
    await fixture.stop().catch(() => {});
    owner.stderr.destroy();
  }
});


test('supervised session closes idempotently and retains no endpoint', async () => {
  const fixture = await startLiveLabFixture();
  const manager = new BrowserSessionManager();
  let session;
  try {
    session = await manager.open({ url: fixture.url, allowedOrigins: [fixture.origin] });
    assert.equal(session.state, 'ready');
    let browserIdentity = null;
    if (process.platform === 'linux') {
      const started = manager.retainedResources()[0].guardian_diagnostics.find(({ event }) => event === 'browser_process_started');
      assert.ok(Number.isInteger(started?.browser_pid), 'guardian reported the owned BrowserServer process');
      browserIdentity = procIdentity(started.browser_pid);
      assert.equal(browserIdentity.process_group, browserIdentity.pid);
      assert.equal(browserIdentity.session, browserIdentity.pid);
      assert.equal(processGroupExists(browserIdentity.process_group), true, 'owned browser process group remains present before close');
    }
    assert.deepEqual(manager.retainedResources().map(({ state, session_id, generation }) => ({ state, session_id, generation })), [
      { state: 'ready', session_id: session.session_id, generation: 1 },
    ]);
    assert.equal(JSON.stringify(manager.retainedResources()).includes('wsEndpoint'), false);
    assert.equal(Object.hasOwn(manager.retainedResources()[0], 'endpoint'), false);
    assert.equal((await manager.close(session.session_id)).state, 'closed');
    assert.equal((await manager.close(session.session_id)).state, 'closed');
    if (browserIdentity) {
      await waitForExit(browserIdentity);
      await waitForEmptyGroup(browserIdentity.process_group);
      record('normal-close-descendants', { browser_pid: browserIdentity.pid, process_group_empty: true });
    }
    const resource = manager.retainedResources()[0];
    assert.equal(resource.state, 'closed');
    assert.equal(Number.isInteger(resource.browser_exit_status?.code), true);
    assert.equal(resource.browser_exit_status.signal, null);
    assert.deepEqual(resource.guardian_exit_status, { code: 0, signal: null });
    record('normal-close', { state: resource.state, browser_exit_status: resource.browser_exit_status, guardian_exit_status: resource.guardian_exit_status, repeated: true });
  } finally {
    if (session) await manager.close(session.session_id).catch(() => {});
    await fixture.stop();
  }
});

test('aborted startup converges through one bounded guardian close', async () => {
  const fixture = await startLiveLabFixture();
  const manager = new BrowserSessionManager();
  const controller = new AbortController();
  const opening = manager.open({ url: fixture.url, allowedOrigins: [fixture.origin], signal: controller.signal });
  const abortTimer = setTimeout(() => controller.abort(), 25);
  try {
    await assert.rejects(opening, error => error.code === 'REQUEST_ABORTED');
    clearTimeout(abortTimer);
    const [resource] = manager.retainedResources();
    assert.equal(resource?.state, 'closed');
    record('aborted-startup', { state: resource.state });
  } finally {
    clearTimeout(abortTimer);
    await manager.closeAll().catch(() => {});
    await fixture.stop();
  }
});
