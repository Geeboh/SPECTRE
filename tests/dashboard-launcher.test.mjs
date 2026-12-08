import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const launcher = fileURLToPath(new URL('../bin/spectre-dashboard.mjs', import.meta.url));
const dispatcher = fileURLToPath(new URL('../bin/spectre.mjs', import.meta.url));

function launch(args, env = process.env, executable = launcher) {
  const child = spawn(process.execPath, [executable, ...args], { stdio: ['ignore', 'pipe', 'pipe'], env });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const ready = new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => finish(reject, new Error(`dashboard launcher timed out: ${stderr}`)), 10000);
    const finish = (done, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done(value);
    };
    child.stdout.on('data', () => {
      const newline = stdout.indexOf('\n');
      if (newline === -1) return;
      try {
        finish(resolve, JSON.parse(stdout.slice(0, newline)));
      } catch (error) {
        finish(reject, error);
      }
    });
    child.once('error', error => finish(reject, error));
    child.once('exit', code => finish(reject, new Error(`dashboard launcher exited ${code}: ${stderr}`)));
  });
  return { child, ready, stdout: () => stdout, stderr: () => stderr };
}

async function stop(handle) {
  const { child } = handle;
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  await exited;
}

test('dashboard help works through direct and spectre launchers', () => {
  const direct = spawnSync(process.execPath, [launcher, '--help'], { encoding: 'utf8' });
  assert.equal(direct.status, 0, direct.stderr);
  assert.match(direct.stdout, /--insecure-lan/);
  assert.match(direct.stdout, /bearer tokens are sent without TLS/);
  assert.match(direct.stdout, /--rotate-token/);
  assert.match(direct.stdout, /--data PATH/);
  const routed = spawnSync(process.execPath, [dispatcher, 'dashboard', '--help'], { encoding: 'utf8' });
  assert.equal(routed.status, 0, routed.stderr);
  assert.match(routed.stdout, /--config/);
  assert.match(routed.stdout, /--insecure-lan/);
  assert.match(routed.stdout, /--rotate-token/);
  assert.match(routed.stdout, /--data PATH/);
});

test('spectre dashboard streams readiness JSON and keeps running', async () => {
  const root = await mkdtemp(join(tmpdir(), 'spectre-dashboard-dispatch-'));
  let handle;
  try {
    handle = launch(['dashboard', '--config', join(root, 'auth.json'), '--data', join(root, 'state.db'), '--port', '0'], process.env, dispatcher);
    const ready = await handle.ready;
    assert.equal(ready.status, 'listening');
    assert.equal(handle.child.exitCode, null);
  } finally {
    if (handle) await stop(handle).catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('LAN HTTP requires explicit insecure opt-in', async () => {
  const root = await mkdtemp(join(tmpdir(), 'spectre-dashboard-lan-'));
  try {
    const result = spawnSync(process.execPath, [launcher, '--lan', '--host', '10.0.0.1', '--config', join(root, 'auth.json'), '--data', join(root, 'state.db')], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /non-loopback HTTP requires --insecure-lan/);
    await assert.rejects(stat(join(root, 'auth.json')), { code: 'ENOENT' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('dashboard launcher rejects malformed data paths', () => {
  for (const args of [['--data'], ['--data', '--lan'], ['--data', '   ']]) {
    const result = spawnSync(process.execPath, [launcher, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /--data needs a value/);
  }
});

test('dashboard token rotation fails closed when config is missing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'spectre-dashboard-rotate-missing-'));
  const configPath = join(root, 'missing.json');
  const dataPath = join(root, 'state.db');
  try {
    const result = spawnSync(process.execPath, [launcher, '--rotate-token', '--config', configPath, '--data', dataPath], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /requires an existing dashboard auth config/);
    assert.equal(result.stdout, '');
    await assert.rejects(stat(configPath), { code: 'ENOENT' });
    await assert.rejects(stat(dataPath), { code: 'ENOENT' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('dashboard launcher defaults state under XDG_STATE_HOME', async () => {
  const root = await mkdtemp(join(tmpdir(), 'spectre-dashboard-state-home-'));
  const stateHome = join(root, 'state-home');
  const configPath = join(root, 'dashboard-auth.json');
  let handle;
  try {
    handle = launch(['--config', configPath, '--port', '0'], { ...process.env, XDG_STATE_HOME: stateHome });
    await handle.ready;
    const data = await stat(join(stateHome, 'spectre', 'state.db'));
    assert.equal(data.isFile(), true);
    if (process.platform !== 'win32') assert.equal(data.mode & 0o777, 0o600);
  } finally {
    if (handle) await stop(handle).catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('dashboard launcher shares persistent state with its loopback service', async () => {
  const root = await mkdtemp(join(tmpdir(), 'spectre-dashboard-shared-store-'));
  const configPath = join(root, 'dashboard-auth.json');
  const dataPath = join(root, 'state.db');
  const handle = launch(['--config', configPath, '--data', dataPath, '--port', '0']);
  try {
    const listening = await handle.ready;
    assert.equal(Number.isInteger(listening.service_port), true);
    assert.equal(listening.service_port > 0 && listening.service_port <= 65535, true);
    assert.equal(Object.hasOwn(listening, 'service_url'), false);
    assert.equal(new URL(listening.url).hostname, listening.host);
    assert.equal(Number(new URL(listening.url).port), listening.port);
    assert.notEqual(listening.service_port, listening.port);

    const unauthorized = await fetch(`${listening.url}/v1/overview`);
    assert.equal(unauthorized.status, 401);

    const created = await fetch(`http://127.0.0.1:${listening.service_port}/v1/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ project_id: 'dashboard-shared-store' }),
    });
    assert.equal(created.status, 201);
    const session = await created.json();
    const overview = await fetch(`${listening.url}/v1/overview`, {
      headers: { authorization: `Bearer ${listening.token}` },
    });
    assert.equal(overview.status, 200);
    assert.deepEqual(await overview.json(), {
      schema_version: '1.0',
      sessions: [{ session_id: session.session_id, state: 'created', revision: 0 }],
      jobs: [],
      truncated: false,
    });
  } finally {
    await stop(handle).catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('dashboard launcher writes hashed bootstrap credentials and only prints token once', async () => {
  const root = await mkdtemp(join(tmpdir(), 'spectre-dashboard-launcher-'));
  const configPath = join(root, 'dashboard-auth.json');
  const dataPath = join(root, 'state.db');
  const handles = [];
  try {
    const first = launch(['--config', configPath, '--data', dataPath, '--port', '0']);
    handles.push(first);
    const firstRecord = await first.ready;
    assert.equal(firstRecord.status, 'listening');
    assert.equal(firstRecord.host, '127.0.0.1');
    assert.equal(firstRecord.port > 0, true);
    assert.equal(typeof firstRecord.token, 'string');
    assert.equal(first.stdout().trim().split('\n').length, 1);
    assert.equal(first.stderr(), '');

    const saved = JSON.parse(await readFile(configPath, 'utf8'));
    assert.deepEqual(saved.bind, { host: '127.0.0.1', port: 0 });
    assert.equal(JSON.stringify(saved).includes(firstRecord.token), false);
    assert.equal(saved.credentials[0].token_hash, `sha256:${createHash('sha256').update(firstRecord.token).digest('hex')}`);
    if (process.platform !== 'win32') assert.equal((await stat(configPath)).mode & 0o777, 0o600);
    const me = await fetch(`${firstRecord.url}/v1/me`, { headers: { authorization: `Bearer ${firstRecord.token}` } });
    assert.equal(me.status, 200);
    assert.equal((await me.json()).role, 'administrator');
    await stop(first);

    const second = launch(['--config', configPath, '--data', dataPath]);
    handles.push(second);
    const secondRecord = await second.ready;
    assert.equal(Object.hasOwn(secondRecord, 'token'), false);
    const reused = await fetch(`${secondRecord.url}/v1/me`, { headers: { authorization: `Bearer ${firstRecord.token}` } });
    assert.equal(reused.status, 200);
    await stop(second);

    const viewerToken = 'viewer-token-123456';
    const withViewer = JSON.parse(await readFile(configPath, 'utf8'));
    withViewer.credentials.push({
      id: 'viewer',
      role: 'viewer',
      token_hash: `sha256:${createHash('sha256').update(viewerToken).digest('hex')}`,
      enabled: true,
      created_at: new Date().toISOString(),
    });
    await writeFile(configPath, `${JSON.stringify(withViewer)}\n`, { mode: 0o600 });
    const rotation = launch(['--rotate-token', '--config', configPath, '--data', dataPath]);
    handles.push(rotation);
    const rotated = await rotation.ready;
    assert.equal(rotated.rotated, true);
    assert.equal(typeof rotated.token, 'string');
    assert.equal(rotation.stdout().includes(firstRecord.token), false);
    assert.equal(rotation.stdout().match(new RegExp(rotated.token, 'g'))?.length, 1);
    const oldAdmin = await fetch(`${rotated.url}/v1/me`, { headers: { authorization: `Bearer ${firstRecord.token}` } });
    assert.equal(oldAdmin.status, 401);
    const newAdmin = await fetch(`${rotated.url}/v1/me`, { headers: { authorization: `Bearer ${rotated.token}` } });
    assert.equal(newAdmin.status, 200);
    assert.equal((await newAdmin.json()).role, 'administrator');
    const viewer = await fetch(`${rotated.url}/v1/me`, { headers: { authorization: `Bearer ${viewerToken}` } });
    assert.equal(viewer.status, 200);
    assert.equal((await viewer.json()).role, 'viewer');
    const rotatedConfig = JSON.parse(await readFile(configPath, 'utf8'));
    assert.equal(rotatedConfig.credentials.filter(credential => credential.role === 'administrator').length, 1);
    assert.equal(rotatedConfig.credentials.some(credential => credential.id === 'viewer'), true);
    assert.equal(JSON.stringify(rotatedConfig).includes(rotated.token), false);
  } finally {
    await Promise.all(handles.map(handle => stop(handle).catch(() => {})));
    await rm(root, { recursive: true, force: true });
  }
});
test('dashboard token rotation leaves config unchanged when either server cannot bind', async () => {
  const root = await mkdtemp(join(tmpdir(), 'spectre-dashboard-rotate-bind-'));
  const configPath = join(root, 'auth.json');
  const dataPath = join(root, 'state.db');
  const first = launch(['--config', configPath, '--data', dataPath, '--port', '0']);
  let blocker;
  try {
    await first.ready;
    await stop(first);
    const config = JSON.parse(await readFile(configPath, 'utf8'));
    blocker = createServer();
    await new Promise((resolve, reject) => {
      blocker.once('error', reject);
      blocker.listen(0, '127.0.0.1', resolve);
    });
    config.bind = { host: '127.0.0.1', port: blocker.address().port };
    await writeFile(configPath, `${JSON.stringify(config)}\n`);
    const before = await readFile(configPath);
    const result = spawnSync(process.execPath, [launcher, '--rotate-token', '--config', configPath, '--data', dataPath], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.deepEqual(await readFile(configPath), before);
  } finally {
    await stop(first).catch(() => {});
    if (blocker?.listening) await new Promise(resolve => blocker.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});

test('dashboard launcher rejects caller-supplied tokens', () => {
  const result = spawnSync(process.execPath, [launcher, '--token', 'caller-token'], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--token is forbidden/);
});
