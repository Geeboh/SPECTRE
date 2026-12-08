import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const entrypoint = resolve(import.meta.dirname, '../bin/spectre-service.mjs');

function start(args) {
  const child = spawn(process.execPath, [entrypoint, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const ready = new Promise((resolveReady, reject) => {
    let output = '';
    const timer = setTimeout(() => reject(new Error(`service did not become ready: ${stderr}`)), 3000);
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
  await assert.rejects(processHandle.ready, /service did not become ready/);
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
