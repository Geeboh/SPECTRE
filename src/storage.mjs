import { backup as sqliteBackup, DatabaseSync } from 'node:sqlite';
import { existsSync, linkSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';

const MAX_RECORD_BYTES = 64 * 1024;

function required(value, field) {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${field} is required`);
  return value;
}

export class PersistentStore {
  #db;
  #file;
  #put;
  #get;
  #list;
  #records;
  #delete;
  constructor(file) {
    this.#file = file;
    mkdirSync(dirname(file), { recursive: true });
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
    this.#delete = this.#db.prepare('DELETE FROM records WHERE kind = ? AND updated_at < ?');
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

  pruneBefore(kind, before) {
    required(kind, 'kind');
    required(before, 'before');
    return Number(this.#delete.run(kind, before).changes);
  }

  async backup(destination) {
    required(destination, 'destination');
    if (existsSync(destination)) throw new Error('backup destination already exists');
    mkdirSync(dirname(destination), { recursive: true });
    const staging = mkdtempSync(join(dirname(destination), '.spectre-backup-'));
    const stagedFile = join(staging, 'backup.db');
    try {
      await sqliteBackup(this.#db, stagedFile);
      const backupDb = new DatabaseSync(stagedFile, { readOnly: true });
      try {
        if (backupDb.prepare('PRAGMA integrity_check(1)').get().integrity_check !== 'ok') {
          throw new Error('backup integrity check failed');
        }
      } finally {
        backupDb.close();
      }
      try {
        linkSync(stagedFile, destination);
      } catch (error) {
        if (error.code === 'EEXIST') throw new Error('backup destination already exists');
        throw error;
      }
      return destination;
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }
  integrityCheck() {
    return this.#db.prepare('PRAGMA integrity_check(1)').get().integrity_check === 'ok';
  }
  close() {
    if (!this.#db) return;
    this.#put.close();
    this.#get.close();
    this.#list.close();
    this.#records.close();
    this.#delete.close();
    this.#db.close();
    this.#db = null;
  }

  journalMode() {
    return this.#db.prepare('PRAGMA journal_mode').get().journal_mode;
  }
}
