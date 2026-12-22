import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { test } from 'node:test';
import { startSelfTestFixture } from '../src/selftest/fixture-server.mjs';
const runner = resolve(import.meta.dirname, '../bin/spectre.mjs');
const browserCache = dirname(dirname(dirname(chromium.executablePath())));

function snapshot(directory) {
  return readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).map(entry => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return [entry.name, snapshot(path)];
    if (entry.isSymbolicLink()) return [entry.name, 'link', readFileSync(path).toString('base64')];
    return [entry.name, 'file', readFileSync(path).toString('base64')];
  });
}

function env(root) {
  return {
    ...process.env,
    HOME: join(root, 'home'),
    XDG_CONFIG_HOME: join(root, 'config'),
    XDG_CACHE_HOME: join(root, 'cache'),
    XDG_DATA_HOME: join(root, 'data'),
    XDG_STATE_HOME: join(root, 'state'),
    PLAYWRIGHT_BROWSERS_PATH: browserCache,
  };
}

function call(project, root, ...args) {
  return spawnSync(process.execPath, [runner, ...args], {
    cwd: project,
    env: env(root),
    encoding: 'utf8',
    timeout: 45_000,
  });
}
function spawnCall(project, root, ...args) {
  const child = spawn(process.execPath, [runner, ...args], { cwd: project, env: env(root), stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  let timedOut = false;
  const result = new Promise((resolveCall, reject) => {
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGTERM'); }, 60_000);
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', code => {
      clearTimeout(timer);
      resolveCall({ status: timedOut ? 124 : code ?? 1, stdout, stderr });
    });
  });
  return { child, result };
}

function callAsync(project, root, ...args) {
  return spawnCall(project, root, ...args).result;
}

async function startNodeServer(body) {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(body);
  });
  await new Promise((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolveListen();
    });
  });
  return {
    url: `http://127.0.0.1:${server.address().port}/`,
    async stop() { await new Promise((resolveClose, reject) => server.close(error => error ? reject(error) : resolveClose())); },
  };
}
async function startFindingServer(body) {
  const server = createServer((request, response) => {
    if (request.url === '/__spectre-http-error') {
      response.writeHead(503, { 'content-type': 'text/plain' });
      response.end('synthetic HTTP failure');
      return;
    }
    if (request.url === '/__spectre-network-failure') {
      response.destroy();
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(body);
  });
  await new Promise((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolveListen();
    });
  });
  return {
    url: `http://127.0.0.1:${server.address().port}/`,
    async stop() { await new Promise((resolveClose, reject) => server.close(error => error ? reject(error) : resolveClose())); },
  };
}

async function startPythonServer(directory) {
  const child = spawn('python3', ['-c', "from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer; server = ThreadingHTTPServer(('127.0.0.1', 0), SimpleHTTPRequestHandler); print(server.server_port, flush=True); server.serve_forever()"], { cwd: directory, stdio: ['ignore', 'pipe', 'pipe'] });
  let port;
  try {
    port = await new Promise((resolveReady, reject) => {
      let output = '';
      const timer = setTimeout(() => reject(new Error(`python HTTP server did not start: ${output}`)), 5000);
      const onData = chunk => {
        output += chunk.toString();
        const match = output.match(/(?:^|\n)(\d+)\r?\n/);
        if (match) { clearTimeout(timer); resolveReady(Number(match[1])); }
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('exit', code => { clearTimeout(timer); reject(new Error(`python HTTP server exited ${code}: ${output}`)); });
    });
  } catch (error) {
    if (child.pid && child.exitCode === null) {
      child.kill('SIGTERM');
      await once(child, 'exit');
    }
    throw error;
  }
  return {
    url: `http://127.0.0.1:${port}/`,
    async stop() {
      if (child.pid && child.exitCode === null) {
        child.kill('SIGTERM');
        await once(child, 'exit');
      }
    },
  };
}
async function assertManagedExploration({ name, url, mode = 'A', withNativePlaywright = false, expectedText }) {
  const root = mkdtempSync(join(tmpdir(), `spectre-explore-${name}-`));
  const project = join(root, 'consumer');
  mkdirSync(project);
  if (withNativePlaywright) {
    const bin = join(project, 'node_modules', '.bin');
    mkdirSync(bin, { recursive: true });
    symlinkSync(resolve(import.meta.dirname, '../node_modules/.bin/playwright'), join(bin, 'playwright'));
  }
  const before = snapshot(project);
  try {
    assert.equal(new URL(url).hostname, '127.0.0.1');
    const fixtureResponse = await fetch(url);
    assert.equal(fixtureResponse.status, 200, 'fixture server did not serve its target URL');
    assert.match(await fixtureResponse.text(), new RegExp(expectedText), 'fixture content did not match the expected target');
    const doctor = call(project, root, 'doctor');
    assert.equal(doctor.status, 0, doctor.stderr || doctor.stdout);
    const doctorReport = JSON.parse(doctor.stdout);
    assert.equal(doctorReport.managedExploratory.status, 'ready');
    assert.equal(doctorReport.projectNative.ready, false);
    assert.equal(doctorReport.projectNative.playwrightInstalled, withNativePlaywright);
    assert.equal(doctorReport.projectNative.configPresent, false);

    const plan = call(project, root, 'plan');
    assert.equal(plan.status, 0, plan.stderr || plan.stdout);
    assert.equal(JSON.parse(plan.stdout).mode, 'A');

    const command = mode === 'B' ? ['test', '--mode', 'managed', '--url', url] : ['explore', '--url', url];
    const result = await callAsync(project, root, ...command);
    assert.equal(result.status, 0, `stdout: ${result.stdout}\nstderr: ${result.stderr}`);
    const report = JSON.parse(result.stdout);
    assert.equal(report.mode, mode);
    assert.equal(report.operation, mode === 'B' ? 'test' : 'explore');
    if (mode === 'B') assert.ok(report.checks.length > 0 && report.checks.every(check => check.status === 'passed'));
    assert.equal(report.status, 'passed');
    assert.equal(report.cleanup.status, 'verified');
    assert.equal(report.cleanup.owned_sessions.length, 1);
    assert.equal(report.cleanup.owned_sessions[0].state, 'closed');
    assert.deepEqual(report.cleanup.owned_sessions[0].browser_exit_status, { code: 0, signal: null });
    assert.deepEqual(report.cleanup.owned_sessions[0].guardian_exit_status, { code: 0, signal: null });
    assert.equal(report.browser.engine, 'chromium');
    assert.match(report.viewports.desktop.body_text, new RegExp(expectedText));
    assert.match(report.viewports.mobile.body_text, new RegExp(expectedText));
    assert.ok(report.viewports.desktop.body.box.width > 0);
    assert.ok(report.viewports.mobile.body.box.width > 0);
    assert.ok(report.network.request_count > 0);
    assert.ok(report.artifacts.every(path => path.startsWith(join(root, 'state', 'spectre', 'exploratory-qa'))));
    for (const viewport of Object.values(report.viewports)) {
      const screenshot = readFileSync(join(report.evidence_directory, viewport.screenshot));
      assert.equal(screenshot.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    }
    assert.deepEqual(snapshot(project), before, 'exploration changed consumer files');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('Mode A explores static fixture with no consumer package or Playwright config', async () => {
  const fixture = await startSelfTestFixture();
  try { await assertManagedExploration({ name: 'static', url: fixture.url, expectedText: 'A sign worth reading' }); }
  finally { await fixture.stop(); }
});

test('Mode A explores Python-served site without consumer dependencies', async () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-python-fixture-'));
  const project = join(root, 'consumer');
  mkdirSync(project);
  writeFileSync(join(root, 'index.html'), '<!doctype html><title>Python fixture</title><body>python server fixture</body>');
  let server;
  try {
    server = await startPythonServer(root);
    await assertManagedExploration({ name: 'python', url: server.url, expectedText: 'python server fixture' });
  } finally {
    await server?.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Mode A explores Node-served site without consumer Playwright', async () => {
  const server = await startNodeServer('<!doctype html><title>Node fixture</title><body>node server fixture</body>');
  try { await assertManagedExploration({ name: 'node', url: server.url, expectedText: 'node server fixture' }); }
  finally { await server.stop(); }
});

test('Mode A leaves pre-existing consumer Playwright untouched when config is absent', async () => {
  const server = await startNodeServer('<!doctype html><title>Existing Playwright fixture</title><body>pre-existing Playwright fixture</body>');
  try { await assertManagedExploration({ name: 'existing-playwright', url: server.url, withNativePlaywright: true, expectedText: 'pre-existing Playwright fixture' }); }
  finally { await server.stop(); }

});
test('failed managed navigation records verified browser and guardian exit', async () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-explore-failure-'));
  const project = join(root, 'consumer');
  mkdirSync(project);
  const before = snapshot(project);
  try {
    const result = await callAsync(project, root, 'explore', '--url', 'http://127.0.0.1:1/');
    assert.equal(result.status, 1, result.stdout + result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.status, 'failed');
    assert.equal(report.cleanup.status, 'verified');
    assert.equal(report.cleanup.owned_sessions.length, 1);
    assert.deepEqual(report.cleanup.owned_sessions[0].browser_exit_status, { code: 0, signal: null });
    assert.deepEqual(report.cleanup.owned_sessions[0].guardian_exit_status, { code: 0, signal: null });
    assert.deepEqual(snapshot(project), before);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test('Mode B runs managed browser checks without consumer package or config', async () => {
  const server = await startNodeServer('<!doctype html><title>Managed test fixture</title><body>managed QA fixture</body>');
  try { await assertManagedExploration({ name: 'managed-test', url: server.url, mode: 'B', expectedText: 'managed QA fixture' }); }
  finally { await server.stop(); }
});
test('Mode A reports bounded findings and performs an accessible click', async () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-explore-interaction-'));
  const project = join(root, 'consumer');
  mkdirSync(project);
  const before = snapshot(project);
  const server = await startFindingServer(`<!doctype html>
    <title>Before click</title>
    <button aria-label="Increment">Increment</button>
    <output>Count: 0</output>
    <script>
      console.error('token=fixture-secret-value');
      fetch('/__spectre-http-error').catch(() => {});
      fetch('/__spectre-network-failure').catch(() => {});
      document.querySelector('button').addEventListener('click', () => {
        document.querySelector('output').textContent = 'Count: 1';
        document.title = 'After click';
      });
    </script>`);
  try {
    const result = await callAsync(project, root, 'explore', '--url', server.url, '--click', 'Increment');
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    const report = JSON.parse(result.stdout);
    assert.equal(report.status, 'passed');
    assert.equal(report.interactions[0].status, 'passed');
    assert.equal(report.interactions[0].title, 'After click');
    assert.match(report.interactions[0].body_text, /Count: 1/);
    assert.ok(report.accessibility.role_counts.button > 0);
    assert.ok(report.accessibility.controls.count > 0);
    assert.ok(report.console.error_count > 0);
    assert.ok(report.console.errors.some(message => message.includes('[REDACTED]')));
    assert.ok(report.console.errors.every(message => !message.includes('fixture-secret-value')));
    assert.ok(report.network.http_errors.some(error => error.status === 503));
    assert.ok(report.network.request_failures.length > 0);
    assert.equal(report.cleanup.status, 'verified');
    assert.equal(report.cleanup.owned_sessions[0].state, 'closed');
    assert.deepEqual(report.cleanup.owned_sessions[0].browser_exit_status, { code: 0, signal: null });
    assert.deepEqual(report.cleanup.owned_sessions[0].guardian_exit_status, { code: 0, signal: null });
    assert.deepEqual(snapshot(project), before);
  } finally {
    await server.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
test('canceled exploration records exact CLI and browser cleanup owners', async t => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-explore-cancel-'));
  const project = join(root, 'consumer');
  mkdirSync(project);
  const before = snapshot(project);
  let observeRequest;
  const requestSeen = new Promise(resolveRequest => { observeRequest = resolveRequest; });
  let pendingResponse;
  const server = createServer((_request, response) => {
    pendingResponse = response;
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.write('<!doctype html><title>waiting for cancellation</title><body>pending fixture');
    observeRequest();
  });
  await new Promise((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  const url = `http://127.0.0.1:${server.address().port}/`;
  let run;
  try {
    run = spawnCall(project, root, 'explore', '--url', url);
    let timer;
    try {
      await Promise.race([
        requestSeen,
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('managed browser did not request fixture')), 15_000); }),
        new Promise((_, reject) => run.child.once('close', code => reject(new Error(`exploration exited before fixture request: ${code}`)))),
      ]);
    } finally {
      clearTimeout(timer);
    }
    t.diagnostic(JSON.stringify({ event: 'SIGTERM', cli_pid: run.child.pid, fixture_request_observed: true }));
    assert.equal(run.child.kill('SIGTERM'), true);
    const result = await run.result;
    assert.equal(result.status, 143, `${result.stdout}\n${result.stderr}`);
    const report = JSON.parse(result.stdout);
    assert.equal(report.status, 'cancelled');
    assert.match(report.run_id, /^[0-9a-f-]{36}$/);
    assert.equal(report.cleanup.status, 'verified');
    assert.equal(report.cleanup.owned_sessions.length, 1);
    const [session] = report.cleanup.owned_sessions;
    assert.equal(session.state, 'closed');
    assert.ok(Number.isSafeInteger(session.browser_pid));
    assert.ok(Number.isSafeInteger(session.guardian_pid));
    assert.deepEqual(session.browser_exit_status, { code: 0, signal: null });
    assert.deepEqual(session.guardian_exit_status, { code: 0, signal: null });
    assert.deepEqual(snapshot(project), before);
    t.diagnostic(JSON.stringify({
      run_id: report.run_id,
      cli_pid: run.child.pid,
      session_id: session.session_id,
      browser_pid: session.browser_pid,
      guardian_pid: session.guardian_pid,
      browser_exit_status: session.browser_exit_status,
      guardian_exit_status: session.guardian_exit_status,
    }));
  } finally {
    if (run && run.child.exitCode === null && run.child.signalCode === null) {
      run.child.kill('SIGTERM');
      await run.result.catch(() => {});
    }
    pendingResponse?.end();
    if (server.listening) await new Promise((resolveClose, reject) => server.close(error => error ? reject(error) : resolveClose()));
    assert.equal(server.listening, false);
    rmSync(root, { recursive: true, force: true });
  }
});
