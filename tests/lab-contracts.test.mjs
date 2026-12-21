import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LAB_OPERATIONS, validateLabCommand, validateLabResult } from '../src/lab-contracts.mjs';

const expected = { session_revision: 4, candidate_revision: 2, document_generation: 3 };
const command = (operation, input = {}, overrides = {}) => ({
  schema_version: '1.0',
  request_id: 'request-1',
  operation,
  session_id: 'session-1',
  candidate_id: 'candidate-1',
  expected,
  idempotency_key: 'idem-1',
  input,
  ...overrides,
});

function assertInvalid(value, fragment) {
  const result = validateLabCommand(value);
  assert.equal(result.valid, false);
  assert.ok(result.errors.some(error => error.includes(fragment)), result.errors.join('; '));
}

function assertInvalidResult(value, fragment) {
  const result = validateLabResult(value);
  assert.equal(result.valid, false);
  assert.ok(result.errors.some(error => error.includes(fragment)), result.errors.join('; '));
}

test('Live Lab command registry covers the RFC operations', () => {
  assert.deepEqual(LAB_OPERATIONS, [
    'start', 'inspect', 'patch', 'undo', 'redo', 'reset', 'history', 'viewport',
    'capture', 'fork', 'compare', 'export', 'verify-source', 'close',
  ]);
});

test('start binds an HTTP(S) URL to exact allowed origins and bounded viewport', () => {
  const start = command('start', {
    project_id: 'limen',
    url: 'http://127.0.0.1:4173/',
    allowed_origins: ['http://127.0.0.1:4173'],
    baseline_hash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    viewport: { width: 1280, height: 800, reduced_motion: true },
  }, { session_id: undefined, candidate_id: undefined, expected: undefined });
  assert.deepEqual(validateLabCommand(start), { valid: true, errors: [] });

  assertInvalid({ ...start, input: { ...start.input, allowed_origins: ['*'] } }, 'absolute origin');
  assertInvalid({ ...start, input: { ...start.input, allowed_origins: ['http://127.0.0.1:4174'] } }, 'must include the target URL origin');
  assertInvalid({ ...start, input: { ...start.input, viewport: { width: 0, height: 800 } } }, 'input.viewport.width');
});

test('candidate mutations require idempotency and all relevant revisions', () => {
  const validPatch = command('patch', {
    selector: '.welcome-sign',
    declarations: [
      { property: 'width', value: '860px' },
      { property: 'opacity', value: '0.72' },
      { property: 'color', value: '#f0e8d5' },
    ],
  });
  assert.deepEqual(validateLabCommand(validPatch), { valid: true, errors: [] });

  assertInvalid({ ...validPatch, idempotency_key: undefined }, 'idempotency_key');
  assertInvalid({ ...validPatch, expected: { session_revision: 4, document_generation: 3 } }, 'expected.candidate_revision');
});

test('Lab commands reject caller-supplied authority and open-ended operation input', () => {
  const inspect = command('inspect', { selector: 'h1' });
  assertInvalid({ ...inspect, actor_id: 'operator' }, 'actor_id is not allowed');
  assertInvalid({ ...inspect, role: 'integrator' }, 'role is not allowed');
  assertInvalid({ ...inspect, input: { selector: 'h1', script: 'document.cookie' } }, 'input.script is not allowed');
});

test('CSS patches reject unlisted properties, raw CSS, and external resources', () => {
  const patch = command('patch', { selector: '.title', declarations: [{ property: 'width', value: '800px' }] });
  assert.deepEqual(validateLabCommand(patch), { valid: true, errors: [] });
  assertInvalid({ ...patch, input: { ...patch.input, declarations: [{ property: 'background-image', value: 'url(https://example.test/x)' }] } }, 'property is not permitted');
  assertInvalid({ ...patch, input: { ...patch.input, declarations: [{ property: 'color', value: 'red; display:none' }] } }, 'not a permitted CSS value');
  assertInvalid({ ...patch, input: { ...patch.input, declarations: [{ property: 'opacity', value: '2' }] } }, 'number from 0 to 1');
  assertInvalid({ ...patch, input: { ...patch.input, media: '@media (max-width: 600px)' } }, 'media condition');
});

test('candidate compare accepts one to three distinct identities', () => {
  const compare = command('compare', { candidate_ids: ['candidate-a'] }, { candidate_id: undefined, expected: { session_revision: 4 } });
  assert.deepEqual(validateLabCommand(compare), { valid: true, errors: [] });
  assertInvalid({ ...compare, input: { candidate_ids: [] } }, '1 to 3 candidate IDs');
  assertInvalid({ ...compare, input: { candidate_ids: ['candidate-a', 'candidate-a'] } }, 'is duplicated');
  assertInvalid({ ...compare, input: { candidate_ids: ['a', 'b', 'c', 'd'] } }, '1 to 3 candidate IDs');
});

test('result envelopes distinguish completion from typed failures and cap JSON', () => {
  const completed = {
    schema_version: '1.0', request_id: 'request-1', run_id: 'run-1', operation: 'patch',
    operation_status: 'completed', session_id: 'session-1', candidate_id: 'candidate-1',
    revision: 3, document_generation: 4, duration_ms: 12, truncated: false,
    result: { declarations: [{ property: 'width', before: '900px', after: '860px' }] },
  };
  assert.deepEqual(validateLabResult(completed), { valid: true, errors: [] });
  assertInvalidResult({ ...completed, operation_status: 'canceled' }, 'requires an error');
  assertInvalidResult({ ...completed, operation_status: 'completed', error: { code: 'FAILED', message: 'no', recoverable: false } }, 'cannot contain an error');
  assert.equal(validateLabResult({ ...completed, result: 'x'.repeat(66_000) }).valid, false);
});
