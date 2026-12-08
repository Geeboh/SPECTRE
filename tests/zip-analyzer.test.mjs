import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { analyzeZip, ZipAnalysisError } from '../src/zip-analyzer.mjs';

const dataCli = resolve(import.meta.dirname, '../bin/spectre-data.mjs');

function zip(entries) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const body = Buffer.from(entry.body ?? '');
    const local = Buffer.alloc(30 + name.length + body.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(entry.flags ?? 0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(entry.crc32 ?? 0, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(entry.uncompressedSize ?? body.length, 22);
    local.writeUInt16LE(name.length, 26);
    name.copy(local, 30);
    body.copy(local, 30 + name.length);
    locals.push(local);

    const record = Buffer.alloc(46 + name.length);
    record.writeUInt32LE(0x02014b50, 0);
    record.writeUInt16LE(entry.versionMadeBy ?? 20, 4);
    record.writeUInt16LE(20, 6);
    record.writeUInt16LE(entry.flags ?? 0x0800, 8);
    record.writeUInt16LE(0, 10);
    record.writeUInt32LE(entry.crc32 ?? 0, 16);
    record.writeUInt32LE(body.length, 20);
    record.writeUInt32LE(entry.uncompressedSize ?? body.length, 24);
    record.writeUInt16LE(name.length, 28);
    record.writeUInt16LE(0, 30);
    record.writeUInt16LE(0, 32);
    record.writeUInt16LE(0, 34);
    record.writeUInt32LE(entry.externalAttributes ?? 0, 38);
    record.writeUInt32LE(offset, 42);
    name.copy(record, 46);
    central.push(record);
    offset += local.length;
  }
  const centralBytes = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBytes.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBytes, eocd]);
}

function assertCode(callback, code) {
  assert.throws(callback, error => error instanceof ZipAnalysisError && error.code === code);
}

test('analyzes bounded ZIP metadata without extracting entries', () => {
  const result = analyzeZip(zip([
    { name: 'logs/run.jsonl', body: '{}\n' },
    { name: 'screens/', body: '' },
  ]));
  assert.equal(result.entry_count, 2);
  assert.equal(result.file_count, 1);
  assert.equal(result.directory_count, 1);
  assert.equal(result.entries[0].name, 'logs/run.jsonl');
  assert.equal(result.entries[1].type, 'directory');
});

test('rejects traversal, absolute, backslash, and symlink entries', () => {
  for (const name of ['../outside', '/absolute', 'C:outside', 'dir\\file']) {
    assertCode(() => analyzeZip(zip([{ name, body: 'x' }])), 'UNSAFE_ENTRY_PATH');
  }
  assertCode(() => analyzeZip(zip([{ name: 'link', body: '', versionMadeBy: 3 << 8, externalAttributes: 0xa0000000 }])), 'UNSAFE_ENTRY_TYPE');
});

test('rejects malformed central directory and contradictory local metadata', () => {
  const valid = zip([{ name: 'run.jsonl', body: '{}' }]);
  const malformed = Buffer.from(valid);
  const central = malformed.lastIndexOf(Buffer.from('PK\x01\x02', 'binary'));
  malformed.writeUInt32LE(0, central);
  assertCode(() => analyzeZip(malformed), 'MALFORMED_CENTRAL_DIRECTORY');

  const contradictory = zip([{ name: 'run.jsonl', body: '{}' }]);
  const local = contradictory.indexOf(Buffer.from('PK\x03\x04', 'binary'));
  contradictory.writeUInt32LE(9, local + 18);
  assertCode(() => analyzeZip(contradictory), 'CONTRADICTORY_ENTRY_METADATA');
});

test('enforces expansion and entry limits', () => {
  assertCode(() => analyzeZip(zip([{ name: 'large', body: 'x', uncompressedSize: 2000 }]), { limits: { maxEntryUncompressedBytes: 100, maxExpansionRatio: 5000 } }), 'SIZE_LIMIT_EXCEEDED');
  assertCode(() => analyzeZip(zip([{ name: 'ratio', body: 'x', uncompressedSize: 2000 }]), { limits: { maxExpansionRatio: 2 } }), 'EXPANSION_LIMIT_EXCEEDED');
});

test('data CLI prints bounded JSON summary and typed errors', () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-zip-'));
  const archive = join(root, 'evidence.zip');
  try {
    writeFileSync(archive, zip([{ name: 'run.jsonl', body: '{}' }]));
    const ok = spawnSync(process.execPath, [dataCli, 'evidence', 'analyze', archive, '--summary', '--json'], { encoding: 'utf8' });
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(JSON.parse(ok.stdout).entry_count, 1);
    const bad = spawnSync(process.execPath, [dataCli, 'evidence', 'analyze', join(root, 'missing.zip'), '--summary'], { encoding: 'utf8' });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /ERROR \[ZIP_READ_FAILED\]/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
