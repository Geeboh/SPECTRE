import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const entrypoint = resolve(import.meta.dirname, '../bin/spectre-service.mjs');

function start(args, env) {
  const childEnv = { ...process.env, ...env };
  if (!env || !Object.hasOwn(env, 'SPECTRE_OPERATOR_TOKEN')) childEnv.SPECTRE_OPERATOR_TOKEN = 'service-process-test-token';
  const child = spawn(process.execPath, [entrypoint, ...args], { stdio: ['ignore', 'pipe', 'pipe'], env: childEnv });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const ready = new Promise((resolveReady, reject) => {
    let output = '';
    const timer = setTimeout(() => reject(new Error(`service did not become ready: ${stderr}`)), 3000);
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`service exited before readiness (${code ?? signal}): ${stderr}`));
    });
    child.stdout.setEncoding('utf8').on('data', chunk => {
      output += chunk;
      for (const line of output.split('\n').slice(0, -1)) {
        try {
          const message = JSON.parse(line);
          if (message.status === 'listening') {
            clearTimeout(timer);
            resolveReady(message);
            return;
          }
        } catch {}
      }
      output = output.slice(output.lastIndexOf('\n') + 1);
    });
    child.once('error', reject);
  });
  const closed = new Promise(resolveClosed => child.once('close', (code, signal) => resolveClosed({ code, signal })));
  return { child, ready, closed };
}

test('M1 service process starts, serves health, and stops cleanly', async () => {
  const processHandle = start(['--host', '127.0.0.1', '--port', '0']);
  const ready = await processHandle.ready;
  assert.match(ready.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  const response = await fetch(`${ready.url}/v1/health`);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).status, 'ok');
  processHandle.child.kill('SIGTERM');
  assert.deepEqual(await processHandle.closed, { code: 0, signal: null });
});

test('M1 service process rejects non-loopback host', async () => {
  const processHandle = start(['--host', '0.0.0.0', '--port', '0']);
  await assert.rejects(processHandle.ready, /service exited before readiness \(1\): ERROR: service host must be loopback/);
});

test('M1 service process creates its explicit persistent store', async () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-service-process-'));
  const data = join(root, 'state.db');
  const processHandle = start(['--host', '127.0.0.1', '--port', '0', '--data', data]);
  await processHandle.ready;
  processHandle.child.kill('SIGTERM');
  assert.deepEqual(await processHandle.closed, { code: 0, signal: null });
  assert.equal(existsSync(data), true);
  rmSync(root, { recursive: true, force: true });
});

test('M1 service process accepts its operator token from the environment without printing it', async () => {
  const operatorToken = 'process-operator-secret';
  const processHandle = start(['--host', '127.0.0.1', '--port', '0'], { ...process.env, SPECTRE_OPERATOR_TOKEN: operatorToken });
  try {
    const ready = await processHandle.ready;
    assert.equal(JSON.stringify(ready).includes(operatorToken), false);
    const create = await fetch(`${ready.url}/v1/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${operatorToken}` },
      body: JSON.stringify({ project_id: 'process-operator-auth' }),
    });
    const session = await create.json();
    const response = await fetch(`${ready.url}/v1/sessions/${session.session_id}/browser/controls/not-a-control/click`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${operatorToken}` },
      body: JSON.stringify({ approval: { scope: 'browser.click', confirmed: true }, revision: session.revision, idempotency_key: 'environment-token' }),
    });
    assert.equal(response.status, 409);
    const result = await response.json();
    assert.equal(result.error.code, 'BROWSER_SESSION_UNAVAILABLE');
    assert.equal(JSON.stringify(result).includes(operatorToken), false);
  } finally {
    processHandle.child.kill('SIGTERM');
    await processHandle.closed;
  }
});

test('M1 service process refuses to start without an operator token', async () => {
  const processHandle = start(['--host', '127.0.0.1', '--port', '0'], { ...process.env, SPECTRE_OPERATOR_TOKEN: '' });
  await assert.rejects(processHandle.ready, /SPECTRE_OPERATOR_TOKEN is required/);
  assert.deepEqual(await processHandle.closed, { code: 2, signal: null });
});
