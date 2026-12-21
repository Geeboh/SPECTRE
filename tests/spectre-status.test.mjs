import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { createDashboardConfig, writeDashboardConfig } from '../src/dashboard-auth.mjs';
import { PersistentStore } from '../src/storage.mjs';

const cli = resolve(import.meta.dirname, '../bin/spectre.mjs');
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

function run(args, cwd, env = process.env) {
  const isolated = { ...env, HOME: cwd, XDG_STATE_HOME: join(cwd, 'state'), XDG_DATA_HOME: join(cwd, 'data'), XDG_CONFIG_HOME: join(cwd, 'config') };
  return spawnSync(process.execPath, [cli, ...args], { cwd, env: isolated, encoding: 'utf8' });
}

test('spectre status leaves missing config and data paths absent', () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-status-'));
  const config = join(root, 'missing', 'config.json');
  const data = join(root, 'missing', 'state.db');
  try {
    const result = run(['status', '--json', '--config', config, '--data', data], root);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      schema_version: '1.0', status: 'not_configured', version,
      lifecycle: { state: 'not_installed', status: 'unavailable', next_step: null },
      config: { present: false, bind: null, credential_roles: [] },
      data: { present: false, integrity: null, record_counts: { session: 0, job: 0 } },
      service: { mode: 'not_started' },
    });
    assert.equal(existsSync(join(root, 'missing')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('spectre status reports config roles and database counts without credential material', async () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-status-'));
  const configPath = join(root, 'config', 'dashboard.json');
  const dataPath = join(root, 'state.db');
  const { config, token } = createDashboardConfig();
  await writeDashboardConfig(configPath, config);
  const store = new PersistentStore(dataPath);
  store.put('session', 's1', { state: 'ready' });
  store.put('job', 'j1', { state: 'queued' });
  store.put('job', 'j2', { state: 'running' });
  store.close();
  try {
    const result = run(['status', '--json', '--config', configPath, '--data', dataPath], root);
    assert.equal(result.status, 0, result.stderr);
    const status = JSON.parse(result.stdout);
    assert.equal(status.status, 'ok');
    assert.deepEqual(status.config, { present: true, bind: { host: '127.0.0.1', port: 4173 }, credential_roles: ['administrator'] });
    assert.deepEqual(status.data, { present: true, integrity: true, record_counts: { session: 1, job: 2 } });
    assert.deepEqual(status.service, { mode: 'not_started' });
    assert.equal(result.stdout.includes(token), false);
    assert.equal(result.stdout.includes(config.credentials[0].token_hash), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('spectre status reports malformed config as degraded JSON', () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-status-'));
  const configPath = join(root, 'config.json');
  const dataPath = join(root, 'missing.db');
  try {
    writeFileSync(configPath, '{not json', { mode: 0o600 });
    const result = run(['status', '--json', '--config', configPath, '--data', dataPath], root);
    assert.equal(result.status, 0, result.stderr);
    const status = JSON.parse(result.stdout);
    assert.equal(status.status, 'degraded');
    assert.equal(status.config.present, true);
    assert.deepEqual(status.config.error, { code: 'CONFIG_INVALID', message: 'Dashboard configuration is invalid or unreadable.' });
    assert.equal(result.stdout.includes('{not json'), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('spectre status reports unreadable databases as degraded JSON', () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-status-'));
  const configPath = join(root, 'missing-config.json');
  const dataPath = join(root, 'corrupt.db');
  try {
    writeFileSync(dataPath, 'not a SQLite database');
    const result = run(['status', '--json', '--config', configPath, '--data', dataPath], root);
    assert.equal(result.status, 0, result.stderr);
    const status = JSON.parse(result.stdout);
    assert.equal(status.status, 'degraded');
    assert.deepEqual(status.data.error, { code: 'DATA_INVALID', message: 'Database is corrupt or unreadable.' });
    assert.equal(status.data.integrity, false);
    assert.equal(result.stdout.includes('not a SQLite database'), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('spectre status help and concise human output work', () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-status-'));
  try {
    const help = run(['status', '--help', '--config', join(root, 'absent')], root);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /Usage: spectre status/);
    assert.equal(help.stderr, '');
    const status = run(['status', '--config', join(root, 'absent-config'), '--data', join(root, 'absent-data')], root);
    assert.equal(status.status, 0, status.stderr);
    assert.equal(status.stdout, 'SPECTRE not_configured; config=missing; data=missing; lifecycle=not_installed; service=not_started\n');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('spectre status rejects bad arguments before touching paths', () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-status-'));
  const missing = join(root, 'not-created', 'config.json');
  try {
    const unknown = run(['status', '--config', missing, '--unknown'], root);
    assert.equal(unknown.status, 2);
    const missingValue = run(['status', '--data'], root);
    assert.equal(missingValue.status, 2);
    assert.equal(existsSync(join(root, 'not-created')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
