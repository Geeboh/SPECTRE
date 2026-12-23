import { createHash } from 'node:crypto';
import { closeSync, fsyncSync, linkSync, mkdirSync, mkdtempSync, openSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const MAX_EXPORT_ENTRIES = 128;
const SENSITIVE_KEY = /token|secret|password|authorization|cookie|body|value|api.?key|private.?key/i;

function redact(value, key = '', path = '', truncated = []) {
  if (SENSITIVE_KEY.test(key)) return '[REDACTED]';
  if (Array.isArray(value)) {
    if (value.length > MAX_EXPORT_ENTRIES) truncated.push(path || '/');
    return value.slice(0, MAX_EXPORT_ENTRIES).map((item, index) => redact(item, '', `${path}/${index}`, truncated));
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value);
    if (entries.length > MAX_EXPORT_ENTRIES) truncated.push(path || '/');
    return Object.fromEntries(entries.slice(0, MAX_EXPORT_ENTRIES).map(([childKey, childValue]) => [
      childKey,
      redact(childValue, childKey, `${path}/${childKey.replaceAll('~', '~0').replaceAll('/', '~1')}`, truncated),
    ]));
  }
  return value;
}

export function redactText(value, maxLength = 512) {
  return String(value)
    .replace(/(https?:\/\/)[^/\s:@]+:[^/@\s]+@/gi, '$1[REDACTED]@')
    .replace(/\bBearer\s+[^\s"'`,;]+/gi, 'Bearer [REDACTED]')
    .replace(/([?&](?:token|secret|password|authorization|cookie|api[-_]?key|access[-_]?token|session[-_]?id)=)[^&#\s]*/gi, '$1[REDACTED]')
    .replace(/(\b(?:token|secret|password|authorization|cookie|api[-_]?key|access[-_]?token|session[-_]?id)\b\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1[REDACTED]')
    .slice(0, maxLength);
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
  const descriptor = openSync(directory, 'r');
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

export function exportRedacted(store, destination) {
  const target = resolve(destination);
  mkdirSync(dirname(target), { recursive: true });
  const truncations = [];
  const records = store.records().map(record => {
    const paths = [];
    const payload = redact(record.payload, '', '', paths);
    if (paths.length) truncations.push({ kind: record.kind, id: record.id, paths });
    return { kind: record.kind, id: record.id, updated_at: record.updated_at, payload };
  });
  const payload = {
    schema_version: '1.0',
    exported_at: new Date().toISOString(),
    redacted: true,
    records,
    truncation: { max_entries: MAX_EXPORT_ENTRIES, records: truncations },
  };
  const content = `${JSON.stringify(payload, null, 2)}\n`;
  const staging = mkdtempSync(join(dirname(target), '.spectre-export-'));
  const stagedFile = join(staging, 'evidence.json');
  try {
    writeFileSync(stagedFile, content, { flag: 'wx', mode: 0o600 });
    syncFile(stagedFile);
    try {
      linkSync(stagedFile, target);
    } catch (error) {
      if (error.code === 'EEXIST') throw new Error('export destination already exists');
      throw error;
    }
    unlinkSync(stagedFile);
    syncDirectory(dirname(target));
    return { path: destination, bytes: Buffer.byteLength(content), sha256: createHash('sha256').update(content).digest('hex') };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
