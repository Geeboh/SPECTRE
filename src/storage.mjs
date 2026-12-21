import { randomUUID } from 'node:crypto';
import { backup as sqliteBackup, DatabaseSync } from 'node:sqlite';
import { closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
const MAX_RECORD_BYTES = 64 * 1024;

function required(value, field) {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${field} is required`);
  return value;
}
function lstatOrNull(file) {
  try {
    return lstatSync(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function canonicalDatabasePath(file) {
  const absolute = resolve(file);
  try {
    return realpathSync(absolute);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return join(realpathSync(dirname(absolute)), basename(absolute));
  }
}

function restoreLockPath(file) {
  return `${file}.spectre-restore-lock`;
}

function restoreLockIsActive(file) {
  const info = lstatOrNull(file);
  if (!info) return false;
  if (!info.isFile()) return true;
  const pid = Number(readFileSync(file, 'utf8'));
  if (!Number.isSafeInteger(pid) || pid < 1) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code !== 'ESRCH') return true;
  }
  try {
    unlinkSync(file);
    return false;
  } catch (error) {
    return error.code !== 'ENOENT';
  }
}

function acquireStoreLease(file) {
  const database = canonicalDatabasePath(file);
  const directory = `${database}.spectre-active`;
  mkdirSync(directory, { recursive: true });
  if (!lstatSync(directory).isDirectory()) throw new Error('database active-store registry is not a directory');
  const lease = join(directory, `${process.pid}-${randomUUID()}.lock`);
  writeFileSync(lease, '', { flag: 'wx', mode: 0o600 });
  if (restoreLockIsActive(restoreLockPath(database))) {
    unlinkSync(lease);
    throw new Error('database restore is in progress');
  }
  return lease;
}

function releaseStoreLease(lease) {
  if (lease) rmSync(lease, { force: true });
}

function assertNoActiveStore(database) {
  const directory = `${database}.spectre-active`;
  const directoryInfo = lstatOrNull(directory);
  if (!directoryInfo) return;
  if (!directoryInfo.isDirectory()) throw new Error('destination database has an active-store conflict');
  for (const name of readdirSync(directory)) {
    const match = /^(\d+)-[0-9a-f-]+\.lock$/.exec(name);
    const lease = join(directory, name);
    const info = lstatSync(lease);
    if (!match || !info.isFile()) throw new Error('destination database has an active-store conflict');
    const pid = Number(match[1]);
    let active = true;
    try {
      process.kill(pid, 0);
    } catch (error) {
      active = error.code !== 'ESRCH';
    }
    if (active) throw new Error('destination database is an active or open store');
    unlinkSync(lease);
  }
}

function acquireRestoreLock(database) {
  const lock = restoreLockPath(database);
  for (let attempt = 0; attempt < 2; attempt++) {
    if (restoreLockIsActive(lock)) throw new Error('destination database is locked or active');
    try {
      writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
      return lock;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  throw new Error('destination database is locked or active');
}
export function acquireStateMigrationLock(file) {
  const database = canonicalDatabasePath(file);
  const lock = acquireRestoreLock(database);
  try {
    assertNoActiveStore(database);
    for (const suffix of ['-wal', '-shm', '-journal']) if (lstatOrNull(`${database}${suffix}`)) throw new Error(`destination database has SQLite sidecars (${suffix})`);
  } catch (error) {
    rmSync(lock, { force: true });
    throw error;
  }
  return () => rmSync(lock, { force: true });
}

function regularDatabaseFile(file, label) {
  const info = lstatSync(file);
  if (!info.isFile()) throw new Error(`${label} must be a regular file`);
  return { path: realpathSync(file), info };
}

function assertIntegrity(database, label) {
  if (database.prepare('PRAGMA integrity_check(1)').get()?.integrity_check !== 'ok') {
    throw new Error(`${label} integrity check failed`);
  }
}

function syncFile(file) {
  const descriptor = openSync(file, 'r');
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

function syncDirectory(directory) {
  let descriptor;
  try {
    descriptor = openSync(directory, 'r');
    fsyncSync(descriptor);
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

async function writeBackup(database, destination, activeDatabase) {
  required(destination, 'destination');
  const target = resolve(destination);
  if (activeDatabase) {
    const registry = `${canonicalDatabasePath(activeDatabase)}.spectre-active`;
    if (target === registry || target.startsWith(`${registry}${sep}`)) {
      throw new Error('backup destination cannot be inside the active-store registry');
    }
  }
  if (lstatOrNull(target)) throw new Error('backup destination already exists');
  mkdirSync(dirname(target), { recursive: true });
  const staging = mkdtempSync(join(dirname(target), '.spectre-backup-'));
  const stagedFile = join(staging, 'backup.db');
  try {
    await sqliteBackup(database, stagedFile);
    const backupDb = new DatabaseSync(stagedFile, { readOnly: true });
    try {
      assertIntegrity(backupDb, 'backup');
    } finally {
      backupDb.close();
    }
    syncFile(stagedFile);
    try {
      linkSync(stagedFile, target);
    } catch (error) {
      if (error.code === 'EEXIST') throw new Error('backup destination already exists');
      throw error;
    }
    syncDirectory(dirname(target));
    return destination;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

export async function backupDatabase(source, destination) {
  required(source, 'source');
  const sourceFile = regularDatabaseFile(source, 'backup source').path;
  const database = new DatabaseSync(sourceFile, { readOnly: true });
  try {
    assertIntegrity(database, 'backup source');
    await writeBackup(database, destination, sourceFile);
    return { source: sourceFile, destination: resolve(destination) };
  } finally {
    database.close();
  }
}

export async function restoreDatabase(source, destination, { backup } = {}) {
  required(source, 'source');
  required(destination, 'destination');
  if (backup !== undefined) required(backup, 'backup');

  const sourceFile = regularDatabaseFile(source, 'restore source');
  mkdirSync(dirname(resolve(destination)), { recursive: true });
  const targetPath = resolve(destination);
  const targetInfo = lstatOrNull(targetPath);
  if (targetInfo && !targetInfo.isFile()) throw new Error('restore destination must be a regular file');
  if (targetInfo && targetInfo.dev === sourceFile.info.dev && targetInfo.ino === sourceFile.info.ino) {
    throw new Error('restore source and destination are the same file');
  }
  const databasePath = targetInfo ? realpathSync(targetPath) : canonicalDatabasePath(targetPath);
  const backupPath = backup === undefined ? undefined : resolve(backup);
  if (targetInfo && backup === undefined) throw new Error('restore destination exists; provide --backup PATH');
  if (!targetInfo && backup !== undefined) throw new Error('--backup requires an existing restore destination');
  if (backupPath && lstatOrNull(backupPath)) throw new Error('backup destination already exists');

  const sourceDb = new DatabaseSync(sourceFile.path, { readOnly: true });
  let targetDb;
  let staging;
  let lock;
  try {
    assertIntegrity(sourceDb, 'restore source');
    lock = acquireRestoreLock(databasePath);
    assertNoActiveStore(databasePath);
    staging = mkdtempSync(join(dirname(databasePath), '.spectre-restore-'));
    const stagedFile = join(staging, 'restore.db');
    await sqliteBackup(sourceDb, stagedFile);
    const stagedDb = new DatabaseSync(stagedFile, { readOnly: true });
    try {
      assertIntegrity(stagedDb, 'restore copy');
    } finally {
      stagedDb.close();
    }
    syncFile(stagedFile);

    if (targetInfo) {
      const current = lstatOrNull(databasePath);
      if (!current || current.dev !== targetInfo.dev || current.ino !== targetInfo.ino) {
        throw new Error('restore destination changed during operation');
      }
      targetDb = new DatabaseSync(databasePath);
      await writeBackup(targetDb, backupPath, databasePath);
      targetDb.close();
      targetDb = null;
      for (const suffix of ['-wal', '-shm', '-journal']) {
        if (lstatOrNull(`${databasePath}${suffix}`)) throw new Error('destination database is still open or has SQLite sidecars');
      }
      const beforeReplace = lstatOrNull(databasePath);
      if (!beforeReplace || beforeReplace.dev !== targetInfo.dev || beforeReplace.ino !== targetInfo.ino) {
        throw new Error('restore destination changed during operation');
      }
      renameSync(stagedFile, databasePath);
    } else {
      if (lstatOrNull(databasePath)) throw new Error('restore destination appeared during operation');
      try {
        linkSync(stagedFile, databasePath);
      } catch (error) {
        if (error.code === 'EEXIST') throw new Error('restore destination appeared during operation');
        throw error;
      }
      unlinkSync(stagedFile);
    }
    syncDirectory(dirname(databasePath));
    return { source: sourceFile.path, destination: databasePath, backup: backupPath ?? null };
  } finally {
    if (targetDb) {
      try {
        targetDb.exec('ROLLBACK');
      } catch {}
      try {
        targetDb.close();
      } catch {}
    }
    sourceDb.close();
    if (staging) rmSync(staging, { recursive: true, force: true });
    if (lock) rmSync(lock, { force: true });
  }
}


export class PersistentStore {
  #db;
  #lease;
  #file;
  #put;
  #get;
  #list;
  #records;
  constructor(file) {
    const stateHome = process.env.XDG_STATE_HOME;
    const lifecycleDirectory = join(stateHome && resolve(stateHome) === stateHome ? stateHome : join(homedir(), '.local', 'state'), 'spectre');
    if (lstatOrNull(join(lifecycleDirectory, 'lifecycle-journal.json'))) throw new Error('SPECTRE lifecycle recovery is pending');
    this.#file = file;
    mkdirSync(dirname(file), { recursive: true });
    this.#lease = acquireStoreLease(file);
    try {
      this.#db = new DatabaseSync(file);
      this.#db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        CREATE TABLE IF NOT EXISTS records (
          kind TEXT NOT NULL,
          id TEXT NOT NULL,
          payload TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (kind, id)
        ) STRICT;
      `);
      this.#put = this.#db.prepare('INSERT INTO records (kind, id, payload, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(kind, id) DO UPDATE SET payload=excluded.payload, updated_at=excluded.updated_at');
      this.#get = this.#db.prepare('SELECT payload FROM records WHERE kind = ? AND id = ?');
      this.#list = this.#db.prepare('SELECT payload FROM records WHERE kind = ? ORDER BY id');
      this.#records = this.#db.prepare('SELECT kind, id, payload, updated_at FROM records ORDER BY kind, id');
    } catch (error) {
      try { this.#db?.close(); } catch {}
      this.#db = null;
      releaseStoreLease(this.#lease);
      this.#lease = null;
      throw error;
    }
  }

  put(kind, id, value) {
    required(kind, 'kind');
    required(id, 'id');
    const payload = JSON.stringify(value);
    if (Buffer.byteLength(payload, 'utf8') > MAX_RECORD_BYTES) throw new Error(`record must be bounded to ${MAX_RECORD_BYTES} bytes`);
    this.#put.run(kind, id, payload, new Date().toISOString());
  }

  get(kind, id) {
    required(kind, 'kind');
    required(id, 'id');
    const row = this.#get.get(kind, id);
    return row ? JSON.parse(row.payload) : null;
  }

  list(kind) {
    required(kind, 'kind');
    return this.#list.all(kind).map(row => JSON.parse(row.payload));
  }
  records() {
    return this.#records.all().map(row => ({ kind: row.kind, id: row.id, updated_at: row.updated_at, payload: JSON.parse(row.payload) }));
  }

  pruneBefore(kind, before, preserveStates = [], ageField = 'updated_at') {
    required(kind, 'kind');
    required(before, 'before');
    if (!Array.isArray(preserveStates) || preserveStates.some(state => typeof state !== 'string')) throw new TypeError('preserveStates must be an array of strings');
    if (!['updated_at', 'created_at'].includes(ageField)) throw new TypeError('ageField must be updated_at or created_at');
    const ageExpression = ageField === 'created_at' ? "json_extract(payload, '$.created_at')" : 'updated_at';
    const stateFilter = preserveStates.length
      ? ` AND COALESCE(json_extract(payload, '$.state'), '') NOT IN (${preserveStates.map(() => '?').join(', ')})`
      : '';
    return Number(this.#db.prepare(`DELETE FROM records WHERE kind = ? AND ${ageExpression} < ?${stateFilter}`).run(kind, before, ...preserveStates).changes);
  }

  async backup(destination) {
    return writeBackup(this.#db, destination, this.#file);
  }
  integrityCheck() {
    return this.#db.prepare('PRAGMA integrity_check(1)').get().integrity_check === 'ok';
  }
  close() {
    if (!this.#db) {
      releaseStoreLease(this.#lease);
      this.#lease = null;
      return;
    }
    this.#put.close();
    this.#get.close();
    this.#list.close();
    this.#records.close();
    this.#db.close();
    this.#db = null;
    releaseStoreLease(this.#lease);
    this.#lease = null;
  }

  journalMode() {
    return this.#db.prepare('PRAGMA journal_mode').get().journal_mode;
  }
}
