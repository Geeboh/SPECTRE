import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCapabilityReport, createCommandResult, validateCommandResult } from '../src/contracts.mjs';

const validation = (status, overrides = {}) => ({
  status,
  complete_report: status !== 'inconclusive',
  executed: status === 'inconclusive' ? 0 : 1,
  passed: status === 'passed' ? 1 : 0,
  failed: status === 'failed' ? 1 : 0,
  skipped: status === 'inconclusive' ? 3 : 0,
  flaky: 0,
  selected_scope: 'quick',
  engine: 'chromium',
  ...overrides,
});

test('M1 command result accepts verified pass and failure envelopes', () => {
  const passed = createCommandResult({
    runId: 'run-pass',
    operation: 'test',
    operationStatus: 'completed',
    validation: validation('passed'),
    durationMs: 12,
    evidenceRefs: ['ev-pass'],
  });
  const failed = createCommandResult({
    runId: 'run-fail',
    operation: 'test',
    operationStatus: 'failed',
    validation: validation('failed'),
    error: { code: 'TEST_FAILED', message: 'one assertion failed', recoverable: false },
  });
  assert.equal(validateCommandResult(passed).valid, true);
  assert.equal(validateCommandResult(failed).valid, true);
  assert.equal(passed.validation.passed, 1);
  assert.equal(failed.error.code, 'TEST_FAILED');
});

test('M1 command result preserves inconclusive skipped state', () => {
  const result = createCommandResult({
    runId: 'run-skipped',
    operation: 'test',
    operationStatus: 'inconclusive',
    validation: validation('inconclusive'),
    error: { code: 'NO_EXECUTED_TESTS', message: 'all selected tests skipped' },
  });
  assert.equal(result.validation.executed, 0);
  assert.equal(result.validation.skipped, 3);
  assert.equal(validateCommandResult(result).valid, true);
});

test('M1 command result rejects a false passed envelope', () => {
  const result = createCommandResult({
    runId: 'run-invalid-source',
    operation: 'test',
    operationStatus: 'inconclusive',
    validation: validation('inconclusive'),
  });
  const invalid = { ...result, validation: validation('passed', { executed: 0, passed: 0 }) };
  const check = validateCommandResult(invalid);
  assert.equal(check.valid, false);
  assert.ok(check.errors.some(error => error.includes('passed validation')));
  assert.equal(validateCommandResult({ ...result, findings: {} }).valid, false);
});

test('M1 capability report exposes bounded support levels', () => {
  const report = createCapabilityReport({
    backend: 'pw-smart',
    backendVersion: '2.0.3',
    engine: 'chromium',
    features: {
      plan: { support: 'supported' },
      run: { support: 'partial', reason: 'browser package is unavailable' },
    },
  });
  assert.equal(report.schema_version, '1.0');
  assert.equal(report.features.run.support, 'partial');
});
