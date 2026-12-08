import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const SENSITIVE_KEY = /token|secret|password|authorization|cookie|body|value/i;

function redact(value, key = '') {
  if (SENSITIVE_KEY.test(key)) return '[REDACTED]';
  if (Array.isArray(value)) return value.slice(0, 128).map(item => redact(item));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).slice(0, 128).map(([childKey, childValue]) => [childKey, redact(childValue, childKey)]));
  return value;
}

export function exportRedacted(store, destination) {
  if (existsSync(destination)) throw new Error('export destination already exists');
  mkdirSync(dirname(destination), { recursive: true });
  const payload = {
    schema_version: '1.0',
    exported_at: new Date().toISOString(),
    redacted: true,
    records: store.records().map(record => ({ kind: record.kind, id: record.id, updated_at: record.updated_at, payload: redact(record.payload) })),
  };
  const content = `${JSON.stringify(payload, null, 2)}\n`;
  writeFileSync(destination, content, { flag: 'wx', mode: 0o600 });
  return { path: destination, bytes: Buffer.byteLength(content), sha256: createHash('sha256').update(content).digest('hex') };
}
