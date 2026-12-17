import { createHash } from 'node:crypto';
import { closeSync, fsyncSync, lstatSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { acquireStateMigrationLock, backupDatabase } from './storage.mjs';

const MANIFEST = 'src/migrations/manifest.json';
const info = file => { try { return lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };
const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const migrationLocks = new Map();
export function holdStateMigrationLock(databasePath) {
  const database = resolve(databasePath);
  if (migrationLocks.has(database)) return () => {};
  const release = acquireStateMigrationLock(database);
  migrationLocks.set(database, release);
  return () => releaseStateMigrationLock(database);
}
export function releaseStateMigrationLock(databasePath) {
  const database = resolve(databasePath);
  const release = migrationLocks.get(database);
  if (release) {
    migrationLocks.delete(database);
    release();
  }
}
function syncDirectory(directory) {
  const descriptor = openSync(directory, 'r');
  try { fsyncSync(descriptor); } finally { closeSync(descriptor); }
}

function clearBackupReadSidecars(database, identity, sha256) {
  const live = info(database);
  if (!live || live.dev !== identity.dev || live.ino !== identity.ino || hash(database) !== sha256) throw new Error('state database changed while making migration copy');
  for (const [suffix, maximumSize] of [['-wal', 32], ['-shm', 32768]]) {
    const file = `${database}${suffix}`;
    const sidecar = info(file);
    if (!sidecar) continue;
    if (!sidecar.isFile() || sidecar.isSymbolicLink() || sidecar.uid !== process.getuid?.() || sidecar.size > maximumSize) throw new Error('state database acquired unexpected SQLite sidecars');
    unlinkSync(file);
  }
  if (info(`${database}-journal`)) throw new Error('state database acquired an unexpected SQLite journal');
  syncDirectory(dirname(database));
}
export function readStateMigrations(packageRoot) {
  const root = resolve(packageRoot);
  if (realpathSync(root) !== root) throw new Error('state migration package path is unsafe');
  const manifestPath = join(root, MANIFEST);
  const manifestInfo = info(manifestPath);
  if (!manifestInfo?.isFile() || manifestInfo.isSymbolicLink()) throw new Error('state migration manifest is missing or unsafe');
  let manifest;
  try { manifest = JSON.parse(readFileSync(manifestPath, 'utf8')); } catch { throw new Error('state migration manifest is invalid'); }
  if (manifest?.format !== 1 || !Array.isArray(manifest.migrations)) throw new Error('state migration manifest is invalid');
  let previous = 0;
  return manifest.migrations.map(entry => {
    if (!entry || !Number.isSafeInteger(entry.version) || entry.version !== previous + 1 || typeof entry.file !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*\.sql$/.test(entry.file) || !/^[a-f0-9]{64}$/.test(entry.sha256)) throw new Error('state migration manifest is invalid');
    previous = entry.version;
    const file = join(root, 'src', 'migrations', entry.file);
    const fileInfo = info(file);
    if (!fileInfo?.isFile() || fileInfo.isSymbolicLink() || dirname(resolve(file)) !== join(root, 'src', 'migrations') || hash(file) !== entry.sha256) throw new Error(`state migration ${entry.version} is missing or changed`);
    return { version: entry.version, file, sha256: entry.sha256 };
  });
}

export async function prepareStateMigration(packageRoot, databasePath, transactionDirectory) {
  const database = resolve(databasePath);
  const originalInfo = info(database);
  if (!originalInfo) return null;
  if (!originalInfo.isFile() || originalInfo.isSymbolicLink() || realpathSync(database) !== database) throw new Error('state database path is unsafe');
  const migrations = readStateMigrations(packageRoot);
  if (!migrations.length) return null;
  const transaction = resolve(transactionDirectory);
  const transactionName = transaction.slice(transaction.lastIndexOf('/') + 1);
  if (dirname(transaction) !== dirname(database) || !/^\.spectre-migration-[a-f0-9-]{36}$/.test(transactionName) || info(transaction)) throw new Error('state migration transaction path is unsafe');
  holdStateMigrationLock(database);
  const originalDigest = hash(database);
  const stagedDatabase = join(transaction, 'staged.db');
  const originalDatabase = join(transaction, 'original.db');
  try {
    mkdirSync(transaction, { mode: 0o700 });
    await backupDatabase(database, stagedDatabase);
    clearBackupReadSidecars(database, originalInfo, originalDigest);
    const staged = new DatabaseSync(stagedDatabase);
    let sourceVersion;
    try {
      sourceVersion = staged.prepare('PRAGMA user_version').get().user_version;
      if (!Number.isSafeInteger(sourceVersion) || sourceVersion > migrations.at(-1).version) throw new Error('state database schema version is unsupported');
      const applied = staged.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'spectre_schema_migrations'").get();
      if (sourceVersion && !applied) throw new Error('state migration history is missing');
      if (applied) {
        const rows = staged.prepare('SELECT version, sha256 FROM spectre_schema_migrations ORDER BY version').all();
        if (rows.length !== sourceVersion || rows.some((row, index) => row.version !== index + 1 || migrations[index]?.sha256 !== row.sha256)) throw new Error('applied state migration digest does not match package manifest');
      }
      for (const migration of migrations.filter(item => item.version > sourceVersion)) {
        staged.exec('BEGIN IMMEDIATE');
        try {
          staged.exec(readFileSync(migration.file, 'utf8'));
          staged.exec('CREATE TABLE IF NOT EXISTS spectre_schema_migrations (version INTEGER PRIMARY KEY, sha256 TEXT NOT NULL) STRICT');
          staged.prepare('INSERT INTO spectre_schema_migrations (version, sha256) VALUES (?, ?)').run(migration.version, migration.sha256);
          staged.exec(`PRAGMA user_version = ${migration.version}`);
          staged.exec('COMMIT');
        } catch (error) {
          try { staged.exec('ROLLBACK'); } catch {}
          throw error;
        }
      }
      staged.exec('PRAGMA journal_mode = DELETE');
      if (staged.prepare('PRAGMA integrity_check(1)').get().integrity_check !== 'ok') throw new Error('migrated state database integrity check failed');
    } finally { staged.close(); }
    const stagedInfo = info(stagedDatabase);
    const file = openSync(stagedDatabase, 'r');
    try { fsyncSync(file); } finally { closeSync(file); }
    syncDirectory(transaction);
    if (sourceVersion === migrations.at(-1).version) { rmSync(transaction, { recursive: true, force: true }); releaseStateMigrationLock(database); return null; }
    return {
      operationId: transactionName,
      transactionId: transactionName,
      database, transactionDirectory: transaction, stagedDatabase, originalDatabase,
      oldIdentity: { dev: originalInfo.dev, ino: originalInfo.ino, sha256: originalDigest },
      stagedIdentity: { dev: stagedInfo.dev, ino: stagedInfo.ino, sha256: hash(stagedDatabase) },
      sourceVersion, targetVersion: migrations.at(-1).version, phase: 'prepared'
    };
  } catch (error) {
    rmSync(transaction, { recursive: true, force: true });
    releaseStateMigrationLock(database);
    throw error;
  }
}

export function swapStateMigration(migration) {
  const live = info(migration.database);
  const staged = info(migration.stagedDatabase);
  if (!live || live.dev !== migration.oldIdentity.dev || live.ino !== migration.oldIdentity.ino || hash(migration.database) !== migration.oldIdentity.sha256 || !staged || staged.dev !== migration.stagedIdentity.dev || staged.ino !== migration.stagedIdentity.ino || hash(migration.stagedDatabase) !== migration.stagedIdentity.sha256) throw new Error('state migration database identity changed');
  renameSync(migration.database, migration.originalDatabase);
  syncDirectory(dirname(migration.database));
  renameSync(migration.stagedDatabase, migration.database);
  syncDirectory(dirname(migration.database));
}

export function recoverStateMigration(migration, committed) {
  if (!migration || typeof migration.database !== 'string' || typeof migration.transactionDirectory !== 'string' || dirname(migration.transactionDirectory) !== dirname(migration.database) || migration.originalDatabase !== join(migration.transactionDirectory, 'original.db') || migration.stagedDatabase !== join(migration.transactionDirectory, 'staged.db') || migration.transactionId !== migration.transactionDirectory.slice(migration.transactionDirectory.lastIndexOf('/') + 1) || !/^\.spectre-migration-[a-f0-9-]{36}$/.test(migration.transactionId) || realpathSync(dirname(migration.database)) !== dirname(migration.database)) throw new Error('state migration journal is invalid');
  const expected = committed ? migration.stagedIdentity : migration.oldIdentity;
  const directory = info(migration.transactionDirectory);
  const live = info(migration.database);
  if (!directory) {
    if (live?.isFile() && !live.isSymbolicLink() && live.dev === expected.dev && live.ino === expected.ino && hash(migration.database) === expected.sha256) return;
    throw new Error('state migration transaction artifacts are missing');
  }
  if (!directory.isDirectory() || directory.isSymbolicLink() || directory.uid !== process.getuid?.() || (directory.mode & 0o077) !== 0) throw new Error('state migration transaction directory is unsafe');
  if (readdirSync(migration.transactionDirectory).some(name => !['original.db', 'staged.db'].includes(name))) throw new Error('state migration transaction contains unowned artifacts');
  const original = info(migration.originalDatabase);
  const staged = info(migration.stagedDatabase);
  if (original && (!original.isFile() || original.isSymbolicLink() || original.dev !== migration.oldIdentity.dev || original.ino !== migration.oldIdentity.ino || hash(migration.originalDatabase) !== migration.oldIdentity.sha256)) throw new Error('state migration rollback database identity changed');
  if (staged && (!staged.isFile() || staged.isSymbolicLink() || staged.dev !== migration.stagedIdentity.dev || staged.ino !== migration.stagedIdentity.ino || hash(migration.stagedDatabase) !== migration.stagedIdentity.sha256)) throw new Error('staged state database identity changed');
  if (committed) {
    if (!live?.isFile() || live.isSymbolicLink() || hash(migration.database) !== migration.stagedIdentity.sha256) throw new Error('committed state database does not match lifecycle journal');
    return;
  }
  if (original) {
    if (live) {
      if (!live.isFile() || live.isSymbolicLink()) throw new Error('state database changed during migration recovery');
      if (hash(migration.database) === migration.stagedIdentity.sha256) {
        if (staged) throw new Error('duplicate staged state database artifacts');
        renameSync(migration.database, migration.stagedDatabase);
        syncDirectory(dirname(migration.database));
      } else if (live.dev !== migration.oldIdentity.dev || live.ino !== migration.oldIdentity.ino || hash(migration.database) !== migration.oldIdentity.sha256) throw new Error('state database changed during migration recovery');
    }
    if (!info(migration.database)) {
      linkSync(migration.originalDatabase, migration.database);
      syncDirectory(dirname(migration.database));
    }
  } else if (!live || live.dev !== migration.oldIdentity.dev || live.ino !== migration.oldIdentity.ino || hash(migration.database) !== migration.oldIdentity.sha256) throw new Error('original state database is missing; refusing recovery');
}

export function cleanupStateMigration(migration) {
  const directory = info(migration.transactionDirectory);
  if (directory) {
    if (!directory.isDirectory() || directory.isSymbolicLink() || directory.uid !== process.getuid?.() || (directory.mode & 0o077) !== 0 || readdirSync(migration.transactionDirectory).some(name => !['original.db', 'staged.db'].includes(name))) throw new Error('state migration transaction directory is unsafe');
    rmSync(migration.transactionDirectory, { recursive: true, force: true });
    syncDirectory(dirname(migration.database));
  }
  releaseStateMigrationLock(migration.database);
}
