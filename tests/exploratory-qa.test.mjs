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
async function assertManagedCacheRequired({ name, url, mode = 'A', withNativePlaywright = false, expectedText, clickName }) {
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
    assert.equal(doctorReport.managedExploratory.status, 'browser_cache_missing');
    assert.equal(doctorReport.projectNative.ready, false);
    assert.equal(doctorReport.projectNative.playwrightInstalled, withNativePlaywright);
    assert.equal(doctorReport.projectNative.configPresent, false);

    const plan = call(project, root, 'plan');
    assert.equal(plan.status, 1, plan.stderr || plan.stdout);
    const planReport = JSON.parse(plan.stdout);
    assert.equal(planReport.available, false);
    assert.equal(planReport.managedExploratory.status, 'browser_cache_missing');

    const command = mode === 'B' ? ['test', '--mode', 'managed', '--url', url] : ['explore', '--url', url, ...(clickName ? ['--click', clickName] : [])];
    const result = await callAsync(project, root, ...command);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /SPECTRE-managed Chromium cache is unavailable \(browser_cache_missing\)/);
    assert.equal(result.stdout, '');
    assert.deepEqual(snapshot(project), before, 'managed QA changed consumer files');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('Mode A refuses external browser cache for static consumers', async () => {
  const fixture = await startSelfTestFixture();
  try { await assertManagedCacheRequired({ name: 'static', url: fixture.url, expectedText: 'A sign worth reading' }); }
  finally { await fixture.stop(); }
});

test('Mode A refuses external browser cache for Python-served consumers', async () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-python-fixture-'));
  const project = join(root, 'consumer');
  mkdirSync(project);
  writeFileSync(join(root, 'index.html'), '<!doctype html><title>Python fixture</title><body>python server fixture</body>');
  let server;
  try {
    server = await startPythonServer(root);
    await assertManagedCacheRequired({ name: 'python', url: server.url, expectedText: 'python server fixture' });
  } finally {
    await server?.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Mode A refuses external browser cache for Node-served consumers', async () => {
  const server = await startNodeServer('<!doctype html><title>Node fixture</title><body>node server fixture</body>');
  try { await assertManagedCacheRequired({ name: 'node', url: server.url, expectedText: 'node server fixture' }); }
  finally { await server.stop(); }
});

test('Mode A refuses consumer Playwright when SPECTRE cache is missing', async () => {
  const server = await startNodeServer('<!doctype html><title>Existing Playwright fixture</title><body>pre-existing Playwright fixture</body>');
  try { await assertManagedCacheRequired({ name: 'existing-playwright', url: server.url, withNativePlaywright: true, expectedText: 'pre-existing Playwright fixture' }); }
  finally { await server.stop(); }

});
test('managed navigation fails closed before launch without owned cache', async () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-explore-failure-'));
  const project = join(root, 'consumer');
  mkdirSync(project);
  const before = snapshot(project);
  try {
    const result = await callAsync(project, root, 'explore', '--url', 'http://127.0.0.1:1/');
    assert.equal(result.status, 2);
    assert.match(result.stderr, /SPECTRE-managed Chromium cache is unavailable \(browser_cache_missing\)/);
    assert.deepEqual(snapshot(project), before);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test('Mode B refuses external browser cache for managed consumer tests', async () => {
  const server = await startNodeServer('<!doctype html><title>Managed test fixture</title><body>managed QA fixture</body>');
  try { await assertManagedCacheRequired({ name: 'managed-test', url: server.url, mode: 'B', expectedText: 'managed QA fixture' }); }
  finally { await server.stop(); }
});
test('click interaction cannot bypass browser-cache ownership', async () => {
  const server = await startFindingServer('<title>Before click</title><button aria-label="Increment">Increment</button>');
  try {
    await assertManagedCacheRequired({ name: 'click', url: server.url, expectedText: 'Before click', clickName: 'Increment' });
  } finally { await server.stop(); }
});
test('exploration does not contact target or write consumer files without owned cache', async () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-explore-cancel-'));
  const project = join(root, 'consumer');
  mkdirSync(project);
  const before = snapshot(project);
  let requests = 0;
  const server = createServer((_request, response) => { requests++; response.end('target'); });
  await new Promise((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  try {
    const url = `http://127.0.0.1:${server.address().port}/`;
    const result = await callAsync(project, root, 'explore', '--url', url);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /SPECTRE-managed Chromium cache is unavailable \(browser_cache_missing\)/);
    assert.equal(requests, 0);
    assert.deepEqual(snapshot(project), before);
  } finally {
    if (server.listening) await new Promise((resolveClose, reject) => server.close(error => error ? reject(error) : resolveClose()));
    rmSync(root, { recursive: true, force: true });
  }
});
