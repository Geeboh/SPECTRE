import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtemp, mkdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { addDashboardOperatorCredential, createDashboardConfig, readDashboardConfig, writeDashboardConfig } from '../src/dashboard-auth.mjs';

const root = resolve(import.meta.dirname, '..');
const cli = join(root, 'bin', 'spectre.mjs');

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'spectre-operator-'));
  return {
    directory,
    home: join(directory, 'home'),
    configHome: join(directory, 'config'),
    stateHome: join(directory, 'state'),
    configPath: join(directory, 'config', 'spectre', 'dashboard-auth.json'),
    env: { ...process.env, HOME: join(directory, 'home'), XDG_CONFIG_HOME: join(directory, 'config'), XDG_STATE_HOME: join(directory, 'state') },
  };
}

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

function runProvision(f) {
  return spawnSync(process.execPath, [cli, 'dashboard', '--provision-operator', '--config', f.configPath], {
    cwd: root, env: f.env, encoding: 'utf8',
  });
}

function startDashboard(f, port) {
  const child = spawn(process.execPath, [cli, 'dashboard', '--port', String(port)], {
    cwd: root, env: f.env, stdio: ['ignore', 'ignore', 'ignore'],
  });
  const exit = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  return { process: child, exit };
}

async function waitForDashboard(port) {
  for (let count = 0; count < 200; count++) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/`)).status === 200) return;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail('isolated dashboard did not become ready');
}

async function stopDashboard(service) {
  if (service.process.exitCode !== null) return;
  service.process.kill('SIGTERM');
  const result = await service.exit;
  assert.equal(result.code, 0, 'isolated dashboard did not stop cleanly');
}

test('clean dashboard startup provisions operator without token output and preserves admin/data', async t => {
  const f = await fixture();
  let service;
  t.after(async () => {
    if (service && service.process.exitCode === null) await stopDashboard(service).catch(() => {});
    await rm(f.directory, { recursive: true, force: true });
  });
  await mkdir(f.home, { recursive: true, mode: 0o700 });
  const port = await freePort();
  service = startDashboard(f, port);
  await waitForDashboard(port);
  const before = await readDashboardConfig(f.configPath);
  const administrator = before.credentials.find(credential => credential.role === 'administrator');
  assert.ok(administrator?.enabled);
  await stopDashboard(service);
  const dataPath = join(f.stateHome, 'spectre', 'state.db');
  const beforeData = await stat(dataPath);

  const result = runProvision(f);
  assert.equal(result.status, 0);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report, {
    schema_version: '1.0', status: 'operator_added', config_path: f.configPath,
    credential_roles: ['administrator', 'operator'],
  });
  assert.doesNotMatch(result.stdout, /[a-f0-9]{64}/i);
  const after = await readDashboardConfig(f.configPath);
  const updatedAdministrator = after.credentials.find(credential => credential.role === 'administrator');
  assert.equal(updatedAdministrator.id, administrator.id);
  assert.equal(updatedAdministrator.role, administrator.role);
  assert.ok(updatedAdministrator.token_hash === administrator.token_hash, 'administrator credential was changed');
  assert.ok(after.credentials.find(credential => credential.role === 'operator')?.enabled);
  const afterData = await stat(dataPath);
  assert.equal(afterData.ino, beforeData.ino);
  assert.equal(afterData.size, beforeData.size);
  assert.equal(afterData.mtimeMs, beforeData.mtimeMs);
});

test('operator provisioning refuses an existing operator without changing config', async t => {
  const f = await fixture();
  t.after(() => rm(f.directory, { recursive: true, force: true }));
  const { config } = createDashboardConfig({ port: 4173 });
  const withOperator = addDashboardOperatorCredential(config);
  await writeDashboardConfig(f.configPath, withOperator);
  const before = await readFile(f.configPath);
  const result = runProvision(f);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /operator dashboard credential already exists; refusing to overwrite it/);
  assert.doesNotMatch(result.stderr, /[a-f0-9]{64}/i);
  assert.ok((await readFile(f.configPath)).equals(before), 'existing config bytes changed');
});

test('operator provisioning refuses missing config without bootstrapping credentials', async t => {
  const f = await fixture();
  t.after(() => rm(f.directory, { recursive: true, force: true }));
  const result = runProvision(f);
  assert.notEqual(result.status, 0);
  await assert.rejects(stat(f.configPath), { code: 'ENOENT' });
  assert.doesNotMatch(result.stderr, /[a-f0-9]{64}/i);
});
