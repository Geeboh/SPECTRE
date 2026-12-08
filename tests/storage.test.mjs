import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PersistentStore } from '../src/storage.mjs';

test('GA storage persists bounded records across reopen with WAL enabled', () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-storage-'));
  const file = join(root, 'state.db');
  try {
    const first = new PersistentStore(file);
    first.put('session', 's_1', { session_id: 's_1', state: 'ready' });
    first.put('job', 'j_1', { job_id: 'j_1', state: 'queued' });
    assert.equal(first.get('session', 's_1').state, 'ready');
    assert.equal(first.journalMode(), 'wal');
    first.close();

    const second = new PersistentStore(file);
    assert.deepEqual(second.get('session', 's_1'), { session_id: 's_1', state: 'ready' });
    assert.deepEqual(second.list('job'), [{ job_id: 'j_1', state: 'queued' }]);
    second.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('GA storage creates non-overwriting restorable backups', () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-storage-'));
  const file = join(root, 'state.db');
  const backup = join(root, 'backup', 'state.db');
  const store = new PersistentStore(file);
  try {
    store.put('job', 'j_backup', { job_id: 'j_backup', state: 'queued' });
    assert.equal(store.backup(backup), backup);
    assert.equal(store.pruneBefore('job', new Date(Date.now() + 1000).toISOString()), 1);
  } finally {
    store.close();
    const restored = new PersistentStore(backup);
    assert.deepEqual(restored.get('job', 'j_backup'), { job_id: 'j_backup', state: 'queued' });
    restored.close();
    rmSync(root, { recursive: true, force: true });
  }
});


test('GA evidence export redacts sensitive fields and refuses overwrite', async () => {
  const { exportRedacted } = await import('../src/evidence.mjs');
  const root = mkdtempSync(join(tmpdir(), 'spectre-export-'));
  const store = new PersistentStore(join(root, 'state.db'));
  const destination = join(root, 'export', 'evidence.json');
  try {
    store.put('job', 'j_export', { job_id: 'j_export', state: 'queued', token: 'secret-token', value: 'secret-value', safe: 'visible' });
    const result = exportRedacted(store, destination);
    const content = (await import('node:fs')).readFileSync(destination, 'utf8');
    assert.equal(result.bytes, Buffer.byteLength(content));
    assert.match(content, /REDACTED/);
    assert.doesNotMatch(content, /secret-token|secret-value/);
    assert.throws(() => exportRedacted(store, destination), /already exists/);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
test('GA storage rejects oversized or invalid records', () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-storage-'));
  const store = new PersistentStore(join(root, 'state.db'));
  try {
    assert.throws(() => store.put('', 'id', {}), /kind/);
    assert.throws(() => store.put('session', '', {}), /id/);
    assert.throws(() => store.put('session', 's_1', { value: 'x'.repeat(70_000) }), /bounded/i);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
