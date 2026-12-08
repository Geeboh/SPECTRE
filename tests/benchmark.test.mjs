import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { test } from 'node:test';

const script = resolve(import.meta.dirname, '../scripts/benchmark-m3.mjs');

function run(args) {
  return spawnSync(process.execPath, [script, ...args], { cwd: resolve(import.meta.dirname, '..'), encoding: 'utf8' });
}

test('benchmark help exposes iterations and artifact output', () => {
  const result = run(['--help']);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /--iterations N/);
  assert.match(result.stdout, /--out PATH/);
});

test('benchmark rejects fewer than twenty iterations before launching workloads', () => {
  const result = run(['--iterations', '19']);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /iterations must be 20\.\.100/);
});
