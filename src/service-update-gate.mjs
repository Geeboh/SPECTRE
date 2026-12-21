import { DatabaseSync } from 'node:sqlite';
import { chmodSync, mkdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

function gatePath() {
  const stateHome = process.env.XDG_STATE_HOME;
  const state = join(stateHome && isAbsolute(stateHome) ? stateHome : join(homedir(), '.local', 'state'), 'spectre', 'service-update-gate');
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const info = statSync(state);
  if ((info.mode & 0o077) !== 0 || info.uid !== process.getuid()) throw new Error('SPECTRE service update gate is not owner-only');
  return join(state, 'gate.db');
}

export async function withServiceUpdateGate(action) {
  if (typeof action !== 'function') throw new TypeError('service update gate action must be a function');
  const path = gatePath();
  const db = new DatabaseSync(path, { timeout: 5000 });
  chmodSync(path, 0o600);
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = await action();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  } finally {
    db.close();
  }
}
