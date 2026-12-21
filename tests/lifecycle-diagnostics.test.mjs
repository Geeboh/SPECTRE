import assert from 'node:assert/strict';
import { chmodSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { appendLifecycleDiagnostic, exportLifecycleDiagnostics, lifecycleDiagnosticsPath } from '../src/lifecycle-diagnostics.mjs';

test('lifecycle history is bounded, owner-only, redacted, and exportable', () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-diagnostics-'));
  try {
    const state = join(root, 'state');
    const event = {
      operation: 'uninstall', status: 'verified', result: 'completed',
      resources_retained: [{ path: '/tmp/credentials/token-value/state.db', ownership: 'unverified' }],
      warnings: [{ api_key: 'must-not-leak' }],
    };
    assert.equal(appendLifecycleDiagnostic(state, event).status, 'verified');
    assert.equal(appendLifecycleDiagnostic(state, { operation: 'update', status: 'deferred', result: 'active_service' }).status, 'verified');
    const path = lifecycleDiagnosticsPath(state);
    assert.equal(lstatSync(path).mode & 0o777, 0o600);
    const exported = exportLifecycleDiagnostics(state);
    assert.equal(exported.status, 'verified');
    assert.equal(exported.redacted, true);
    assert.equal(exported.records.length, 2);
    assert.equal(exported.records[0].warnings[0].api_key, '[REDACTED]');
    assert.equal(exported.records[0].resources_retained[0].path.includes('token-value'), false);
    assert.equal(JSON.stringify(exported).includes('must-not-leak'), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('lifecycle history refuses foreign files and symlinks without changing their targets', () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-diagnostics-'));
  try {
    const state = join(root, 'state');
    mkdirSync(state);
    const path = lifecycleDiagnosticsPath(state);
    writeFileSync(path, 'foreign\n', { mode: 0o600 });
    assert.equal(appendLifecycleDiagnostic(state, { operation: 'install', status: 'verified', result: 'done' }).status, 'unavailable');
    assert.equal(readFileSync(path, 'utf8'), 'foreign\n');

    const target = join(root, 'target');
    writeFileSync(target, 'user data');
    rmSync(path);
    symlinkSync(target, path);
    assert.equal(appendLifecycleDiagnostic(state, { operation: 'install', status: 'verified', result: 'done' }).status, 'failed');
    assert.equal(readFileSync(target, 'utf8'), 'user data');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('lifecycle history reports unavailable or failed states explicitly', () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-diagnostics-'));
  try {
    const state = join(root, 'state');
    assert.equal(exportLifecycleDiagnostics(state).status, 'unavailable');
    assert.equal(appendLifecycleDiagnostic(state, { operation: 'uninstall', status: 'verified', result: 'record' }).status, 'verified');
    assert.equal(appendLifecycleDiagnostic(state, { operation: 'uninstall', status: 'verified', resources_retained: Array.from({ length: 128 }, () => ({ path: 'x'.repeat(1024) })) }).status, 'unavailable');
    const path = lifecycleDiagnosticsPath(state);
    chmodSync(path, 0o644);
    assert.equal(exportLifecycleDiagnostics(state).status, 'failed');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
