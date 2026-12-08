import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { PersistentStore } from '../src/storage.mjs';

const cli = resolve(import.meta.dirname, '../bin/spectre.mjs');

function run(args, cwd) {
  return spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8' });
}

test('spectre data help exits before reading or creating paths', () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-data-cli-'));
  const missing = join(root, 'not-created', 'state.db');
  try {
    const result = run(['backup', '--help', '--data', missing, '--out', join(root, 'backup.db')], root);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /spectre backup --data PATH --out PATH/);
    assert.equal(existsSync(join(root, 'not-created')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('spectre data parser rejects missing values and unknown options before file access', () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-data-cli-'));
  const missing = join(root, 'not-created', 'state.db');
  try {
    const missingValue = run(['backup', '--data', '--out', join(root, 'backup.db')], root);
    assert.equal(missingValue.status, 2);
    assert.match(missingValue.stderr, /--data needs a value/);
    const unknownOption = run(['restore', '--data', missing, '--from', missing, '--extra'], root);
    assert.equal(unknownOption.status, 2);
    assert.match(unknownOption.stderr, /unknown option --extra/);
    assert.equal(existsSync(join(root, 'not-created')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('spectre performs offline backup and replacement restore', () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-data-cli-'));
  const source = join(root, 'source.db');
  const backup = join(root, 'backup.db');
  const destination = join(root, 'current.db');
  const previous = join(root, 'previous.db');
  const sourceStore = new PersistentStore(source);
  const destinationStore = new PersistentStore(destination);
  try {
    sourceStore.put('job', 'j_source', { state: 'queued' });
    destinationStore.put('job', 'j_previous', { state: 'running' });
    sourceStore.close();
    destinationStore.close();

    const created = run(['backup', '--data', source, '--out', backup], root);
    assert.equal(created.status, 0, created.stderr);
    assert.match(created.stdout, /Backup created:/);

    const restored = run(['restore', '--data', destination, '--from', backup, '--backup', previous], root);
    assert.equal(restored.status, 0, restored.stderr);
    assert.match(restored.stdout, /previous database backed up to/);

    const currentStore = new PersistentStore(destination);
    const previousStore = new PersistentStore(previous);
    try {
      assert.deepEqual(currentStore.get('job', 'j_source'), { state: 'queued' });
      assert.equal(currentStore.get('job', 'j_previous'), null);
      assert.deepEqual(previousStore.get('job', 'j_previous'), { state: 'running' });
    } finally {
      currentStore.close();
      previousStore.close();
    }
  } finally {
    sourceStore.close();
    destinationStore.close();
    rmSync(root, { recursive: true, force: true });
  }
});
