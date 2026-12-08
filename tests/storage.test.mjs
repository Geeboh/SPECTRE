import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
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

test('GA storage creates non-overwriting restorable backups', async () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-storage-'));
  const file = join(root, 'state.db');
  const backup = join(root, 'backup', 'state.db');
  const store = new PersistentStore(file);
  try {
    store.put('job', 'j_backup', { job_id: 'j_backup', state: 'queued' });
    assert.equal(await store.backup(backup), backup);
    const originalBackup = readFileSync(backup);
    await assert.rejects(store.backup(backup), /already exists/);
    assert.deepEqual(readFileSync(backup), originalBackup);
    assert.equal(store.pruneBefore('job', new Date(Date.now() + 1000).toISOString()), 1);
    store.close();

    const restored = new PersistentStore(backup);
    try {
      assert.deepEqual(restored.get('job', 'j_backup'), { job_id: 'j_backup', state: 'queued' });
      assert.equal(restored.integrityCheck(), true);
    } finally {
      restored.close();
    }
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('GA storage backup includes latest WAL writes and passes integrity check', async () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-storage-'));
  const file = join(root, 'state.db');
  const backup = join(root, 'backup.db');
  const store = new PersistentStore(file);
  try {
    store.put('job', 'j_first', { job_id: 'j_first', state: 'queued' });
    store.put('job', 'j_latest', { job_id: 'j_latest', state: 'running' });
    assert.equal(await store.backup(backup), backup);
    assert.equal(store.integrityCheck(), true);

    const restored = new PersistentStore(backup);
    try {
      assert.deepEqual(restored.get('job', 'j_latest'), { job_id: 'j_latest', state: 'running' });
      assert.equal(restored.integrityCheck(), true);
    } finally {
      restored.close();
    }
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('GA storage removes staged backup artifacts after backup failure', async () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-storage-'));
  const file = join(root, 'state.db');
  const store = new PersistentStore(file);
  try {
    store.close();
    await assert.rejects(store.backup(join(root, 'failed.db')));
    assert.deepEqual(readdirSync(root).filter(name => name.startsWith('.spectre-backup-')), []);
  } finally {
    store.close();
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
