import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PersistentStore, restoreDatabase } from '../src/storage.mjs';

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

test('GA storage rejects backups inside the active-store registry', async () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-storage-'));
  const file = join(root, 'state.db');
  const store = new PersistentStore(file);
  try {
    await assert.rejects(store.backup(join(`${file}.spectre-active`, 'backup.db')), /active-store registry/);
    assert.deepEqual(readdirSync(`${file}.spectre-active`).filter(name => name.startsWith('.spectre-backup-')), []);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('GA storage restores a verified backup into an absent destination', async () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-restore-'));
  const source = join(root, 'source.db');
  const destination = join(root, 'restored.db');
  const store = new PersistentStore(source);
  try {
    store.put('job', 'j_source', { state: 'queued' });
    store.close();
    const result = await restoreDatabase(source, destination);
    assert.deepEqual(result, { source, destination, backup: null });
    const restored = new PersistentStore(destination);
    try {
      assert.deepEqual(restored.get('job', 'j_source'), { state: 'queued' });
      assert.equal(restored.integrityCheck(), true);
    } finally {
      restored.close();
    }
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('GA storage replaces an existing database only after creating a backup', async () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-restore-'));
  const source = join(root, 'source.db');
  const destination = join(root, 'current.db');
  const backup = join(root, 'previous.db');
  const sourceStore = new PersistentStore(source);
  const destinationStore = new PersistentStore(destination);
  try {
    sourceStore.put('job', 'j_source', { state: 'queued' });
    destinationStore.put('job', 'j_previous', { state: 'running' });
    sourceStore.close();
    destinationStore.close();
    await assert.rejects(restoreDatabase(source, destination), /provide --backup/);
    const result = await restoreDatabase(source, destination, { backup });
    assert.deepEqual(result, { source, destination, backup });
    const restored = new PersistentStore(destination);
    const previous = new PersistentStore(backup);
    try {
      assert.deepEqual(restored.get('job', 'j_source'), { state: 'queued' });
      assert.equal(restored.get('job', 'j_previous'), null);
      assert.deepEqual(previous.get('job', 'j_previous'), { state: 'running' });
      assert.equal(previous.get('job', 'j_source'), null);
    } finally {
      restored.close();
      previous.close();
    }
  } finally {
    sourceStore.close();
    destinationStore.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('GA storage refuses a pre-existing named restore backup without changing it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-restore-'));
  const source = join(root, 'source.db');
  const destination = join(root, 'current.db');
  const backup = join(root, 'previous.db');
  const sourceStore = new PersistentStore(source);
  const destinationStore = new PersistentStore(destination);
  try {
    sourceStore.put('job', 'j_source', { state: 'queued' });
    destinationStore.put('job', 'j_previous', { state: 'running' });
    sourceStore.close();
    destinationStore.close();
    writeFileSync(backup, 'keep this backup');
    await assert.rejects(restoreDatabase(source, destination, { backup }), /already exists/);
    assert.equal(readFileSync(backup, 'utf8'), 'keep this backup');
    const unchanged = new PersistentStore(destination);
    try {
      assert.deepEqual(unchanged.get('job', 'j_previous'), { state: 'running' });
      assert.equal(unchanged.get('job', 'j_source'), null);
    } finally {
      unchanged.close();
    }
  } finally {
    sourceStore.close();
    destinationStore.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('GA storage rejects corrupt restore sources and preserves source and target', async () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-restore-'));
  const source = join(root, 'corrupt.db');
  const destination = join(root, 'current.db');
  const store = new PersistentStore(destination);
  try {
    store.put('job', 'j_previous', { state: 'running' });
    store.close();
    writeFileSync(source, 'not a SQLite database');
    const originalSource = readFileSync(source);
    await assert.rejects(restoreDatabase(source, destination, { backup: join(root, 'previous.db') }));
    assert.deepEqual(readFileSync(source), originalSource);
    const unchanged = new PersistentStore(destination);
    try {
      assert.deepEqual(unchanged.get('job', 'j_previous'), { state: 'running' });
    } finally {
      unchanged.close();
    }
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('GA storage rejects restore when source and destination are the same file', async () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-restore-'));
  const source = join(root, 'source.db');
  const alias = join(root, 'alias.db');
  const store = new PersistentStore(source);
  try {
    store.put('job', 'j_source', { state: 'queued' });
    store.close();
    linkSync(source, alias);
    await assert.rejects(restoreDatabase(source, alias), /same file/);
    const unchanged = new PersistentStore(source);
    try {
      assert.deepEqual(unchanged.get('job', 'j_source'), { state: 'queued' });
    } finally {
      unchanged.close();
    }
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('GA storage refuses to restore over an active store', async () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-restore-'));
  const source = join(root, 'source.db');
  const destination = join(root, 'current.db');
  const backup = join(root, 'previous.db');
  const sourceStore = new PersistentStore(source);
  const destinationStore = new PersistentStore(destination);
  try {
    sourceStore.put('job', 'j_source', { state: 'queued' });
    sourceStore.close();
    await assert.rejects(restoreDatabase(source, destination, { backup }), /active or open store/);
    assert.equal(existsSync(backup), false);
  } finally {
    sourceStore.close();
    destinationStore.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('GA storage removes restore staging files and preserves databases after a late failure', async () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-restore-'));
  const source = join(root, 'source.db');
  const destination = join(root, 'current.db');
  const blockedParent = join(root, 'not-a-directory');
  const store = new PersistentStore(destination);
  const sourceStore = new PersistentStore(source);
  try {
    store.put('job', 'j_previous', { state: 'running' });
    sourceStore.put('job', 'j_source', { state: 'queued' });
    store.close();
    sourceStore.close();
    writeFileSync(blockedParent, 'block');
    const originalSource = readFileSync(source);
    await assert.rejects(restoreDatabase(source, destination, { backup: join(blockedParent, 'previous.db') }));
    assert.deepEqual(readFileSync(source), originalSource);
    assert.deepEqual(readdirSync(root).filter(name => name.startsWith('.spectre-restore-') || name.startsWith('.spectre-backup-')), []);
    const unchanged = new PersistentStore(destination);
    try {
      assert.deepEqual(unchanged.get('job', 'j_previous'), { state: 'running' });
      assert.equal(unchanged.get('job', 'j_source'), null);
    } finally {
      unchanged.close();
    }
  } finally {
    store.close();
    sourceStore.close();
    rmSync(root, { recursive: true, force: true });
  }
});


test('GA evidence export redacts sensitive fields and refuses overwrite', async () => {
  const { exportRedacted } = await import('../src/evidence.mjs');
  const root = mkdtempSync(join(tmpdir(), 'spectre-export-'));
  const store = new PersistentStore(join(root, 'state.db'));
  const destination = join(root, 'export', 'evidence.json');
  try {
    store.put('job', 'j_export', {
      job_id: 'j_export',
      state: 'queued',
      token: 'secret-token',
      value: 'secret-value',
      api_key: 'secret-api-key',
      apiKey: 'secret-apiKey',
      private_key: 'secret-private-key',
      privateKey: 'secret-privateKey',
      safe: 'visible',
      items: Array.from({ length: 130 }, (_, index) => index),
    });
    const result = exportRedacted(store, destination);
    const content = (await import('node:fs')).readFileSync(destination, 'utf8');
    const exported = JSON.parse(content);
    assert.equal(result.bytes, Buffer.byteLength(content));
    assert.match(content, /REDACTED/);
    assert.doesNotMatch(content, /secret-token|secret-value|secret-api-key|secret-apiKey|secret-private-key|secret-privateKey/);
    assert.deepEqual(exported.records[0].payload, {
      job_id: 'j_export',
      state: 'queued',
      token: '[REDACTED]',
      value: '[REDACTED]',
      api_key: '[REDACTED]',
      apiKey: '[REDACTED]',
      private_key: '[REDACTED]',
      privateKey: '[REDACTED]',
      safe: 'visible',
      items: Array.from({ length: 128 }, (_, index) => index),
    });
    assert.deepEqual(exported.truncation, { max_entries: 128, records: [{ kind: 'job', id: 'j_export', paths: ['/items'] }] });
    assert.deepEqual(readdirSync(join(root, 'export')), ['evidence.json']);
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
test('storage retention preserves active records and prunes old terminal records', () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-storage-retention-'));
  const store = new PersistentStore(join(root, 'state.db'));
  try {
    store.put('job', 'j_queued', { job_id: 'j_queued', state: 'queued', created_at: '2020-01-01T00:00:00.000Z' });
    store.put('job', 'j_done', { job_id: 'j_done', state: 'completed', created_at: '2020-01-01T00:00:00.000Z' });
    store.put('session', 's_ready', { session_id: 's_ready', state: 'ready', created_at: '2020-01-01T00:00:00.000Z' });
    store.put('session', 's_closed', { session_id: 's_closed', state: 'closed', created_at: '2020-01-01T00:00:00.000Z' });
    const cutoff = new Date(Date.now() + 1000).toISOString();

    assert.equal(store.pruneBefore('job', cutoff, ['queued', 'running'], 'created_at'), 1);
    assert.equal(store.pruneBefore('session', cutoff, ['starting', 'ready', 'busy', 'closing'], 'created_at'), 1);
    assert.equal(store.get('job', 'j_queued').state, 'queued');
    assert.equal(store.get('session', 's_ready').state, 'ready');
    assert.equal(store.get('job', 'j_done'), null);
    assert.equal(store.get('session', 's_closed'), null);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
