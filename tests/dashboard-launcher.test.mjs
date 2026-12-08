import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const launcher = fileURLToPath(new URL('../bin/spectre-dashboard.mjs', import.meta.url));
const dispatcher = fileURLToPath(new URL('../bin/spectre.mjs', import.meta.url));

function launch(args) {
  const child = spawn(process.execPath, [launcher, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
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
  assert.match(direct.stdout, /--lan/);
  const routed = spawnSync(process.execPath, [dispatcher, 'dashboard', '--help'], { encoding: 'utf8' });
  assert.equal(routed.status, 0, routed.stderr);
  assert.match(routed.stdout, /--config/);
});

test('dashboard launcher writes hashed bootstrap credentials and only prints token once', async () => {
  const root = await mkdtemp(join(tmpdir(), 'spectre-dashboard-launcher-'));
  const configPath = join(root, 'dashboard-auth.json');
  const handles = [];
  try {
    const first = launch(['--config', configPath, '--port', '0']);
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

    const second = launch(['--config', configPath]);
    handles.push(second);
    const secondRecord = await second.ready;
    assert.equal(Object.hasOwn(secondRecord, 'token'), false);
    const reused = await fetch(`${secondRecord.url}/v1/me`, { headers: { authorization: `Bearer ${firstRecord.token}` } });
    assert.equal(reused.status, 200);
  } finally {
    await Promise.all(handles.map(handle => stop(handle).catch(() => {})));
    await rm(root, { recursive: true, force: true });
  }
});
test('dashboard launcher rejects caller-supplied tokens', () => {
  const result = spawnSync(process.execPath, [launcher, '--token', 'caller-token'], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--token is forbidden/);
});
