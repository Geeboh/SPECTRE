const MAX_TEXT = 4096;
const MAX_JSON_BYTES = 64 * 1024;
const MAX_TIMEOUT_MS = 30_000;
const MAX_CANDIDATES = 3;
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CSS_LENGTH = /^-?(?:0|(?:\d+(?:\.\d+)?|\.\d+)(?:px|rem|em|vw|vh|vmin|vmax|%|ch))$/i;
const CSS_COLOR = /^(?:#[\da-f]{3,4}|#[\da-f]{6}|#[\da-f]{8}|transparent|currentcolor|[a-z]{1,32}|(?:rgb|rgba|hsl|hsla)\([\d.%\s,+/()-]{1,96}\))$/i;
const MEDIA_QUERY = /^\(\s*(?:min|max)-(?:width|height)\s*:\s*(?:\d+(?:\.\d+)?)(?:px|rem|em|vw|vh)\s*\)$/i;
const CSS_LENGTH_PROPERTIES = new Set([
  'width', 'height', 'min-width', 'max-width', 'min-height', 'max-height',
  'margin', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
  'padding', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
  'font-size', 'border-radius',
]);
const CSS_COLOR_PROPERTIES = new Set(['color', 'background-color']);
const CSS_PROPERTIES = new Set([...CSS_LENGTH_PROPERTIES, ...CSS_COLOR_PROPERTIES, 'opacity', 'line-height']);
const INSPECT_FIELDS = new Set(['box', 'computed', 'accessible_name', 'overflow', 'focus', 'text_visibility', 'console']);
const OPERATION_FIELDS = {
  start: { session: false, candidate: false, expected: [], requiresIdempotency: true, input: ['project_id', 'url', 'allowed_origins', 'engine', 'baseline_hash', 'viewport'] },
  inspect: { session: true, candidate: true, expected: ['session_revision', 'candidate_revision', 'document_generation'], input: ['selector', 'fields'] },
  patch: { session: true, candidate: true, expected: ['session_revision', 'candidate_revision', 'document_generation'], requiresIdempotency: true, input: ['selector', 'media', 'declarations'] },
  undo: { session: true, candidate: true, expected: ['session_revision', 'candidate_revision', 'document_generation'], requiresIdempotency: true, input: [] },
  redo: { session: true, candidate: true, expected: ['session_revision', 'candidate_revision', 'document_generation'], requiresIdempotency: true, input: [] },
  reset: { session: true, candidate: true, expected: ['session_revision', 'candidate_revision', 'document_generation'], requiresIdempotency: true, input: [] },
  history: { session: true, candidate: true, expected: ['session_revision', 'candidate_revision', 'document_generation'], input: ['after_revision', 'limit'] },
  viewport: { session: true, candidate: true, expected: ['session_revision', 'candidate_revision', 'document_generation'], requiresIdempotency: true, input: ['width', 'height', 'device_scale_factor', 'reduced_motion'] },
  capture: { session: true, candidate: true, expected: ['session_revision', 'candidate_revision', 'document_generation'], requiresIdempotency: true, input: ['scope'] },
  fork: { session: true, candidate: true, expected: ['session_revision', 'candidate_revision', 'document_generation'], requiresIdempotency: true, input: [] },
  compare: { session: true, candidate: false, expected: ['session_revision'], requiresIdempotency: true, input: ['candidate_ids'] },
  export: { session: true, candidate: true, expected: ['session_revision', 'candidate_revision', 'document_generation'], requiresIdempotency: true, input: ['format'] },
  'verify-source': { session: true, candidate: true, expected: ['session_revision', 'candidate_revision', 'document_generation'], requiresIdempotency: true, input: ['source_hash'] },
  close: { session: true, candidate: false, expected: ['session_revision'], requiresIdempotency: true, input: [] },
};

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOnlyKeys(value, keys, field, errors) {
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) errors.push(`${field}.${key} is not allowed`);
  }
}

function checkText(value, field, errors, { max = MAX_TEXT, pattern } = {}) {
  if (typeof value !== 'string' || value.length === 0 || value.length > max || (pattern && !pattern.test(value))) {
    errors.push(`${field} must be a non-empty string of at most ${max} characters`);
  }
}

function checkInteger(value, field, errors, min = 0, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < min || value > max) errors.push(`${field} must be an integer from ${min} to ${max}`);
}

function checkViewport(value, field, errors, { requireSize = false } = {}) {
  if (!isObject(value)) {
    errors.push(`${field} must be an object`);
    return;
  }
  hasOnlyKeys(value, ['width', 'height', 'device_scale_factor', 'reduced_motion'], field, errors);
  if (requireSize || value.width !== undefined) checkInteger(value.width, `${field}.width`, errors, 1, 4096);
  if (requireSize || value.height !== undefined) checkInteger(value.height, `${field}.height`, errors, 1, 4096);
  if (value.device_scale_factor !== undefined && (!Number.isFinite(value.device_scale_factor) || value.device_scale_factor < 0.5 || value.device_scale_factor > 3)) {
    errors.push(`${field}.device_scale_factor must be between 0.5 and 3`);
  }
  if (value.reduced_motion !== undefined && typeof value.reduced_motion !== 'boolean') errors.push(`${field}.reduced_motion must be boolean`);
}

function checkOriginList(value, url, errors) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 8) {
    errors.push('input.allowed_origins must contain 1 to 8 origins');
    return;
  }
  const origins = new Set();
  for (const [index, item] of value.entries()) {
    if (typeof item !== 'string') {
      errors.push(`input.allowed_origins[${index}] must be an absolute origin`);
      continue;
    }
    let parsed;
    try {
      parsed = new URL(item);
    } catch {
      errors.push(`input.allowed_origins[${index}] must be an absolute origin`);
      continue;
    }
    if (typeof item !== 'string' || !['http:', 'https:'].includes(parsed.protocol) || parsed.origin !== item || parsed.username || parsed.password) {
      errors.push(`input.allowed_origins[${index}] must be an exact HTTP(S) origin`);
      continue;
    }
    if (origins.has(item)) errors.push(`input.allowed_origins[${index}] is duplicated`);
    origins.add(item);
  }
  try {
    const target = new URL(url);
    if (!origins.has(target.origin)) errors.push('input.allowed_origins must include the target URL origin');
  } catch {}
}

function checkCssValue(property, value, field, errors) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128 || /[;{}\\\u0000-\u001f]|!important|@import|url\s*\(|expression\s*\(|javascript:/i.test(value)) {
    errors.push(`${field} is not a permitted CSS value`);
    return;
  }
  if (property === 'opacity') {
    if (!/^(?:0(?:\.\d+)?|1(?:\.0+)?)$/.test(value)) errors.push(`${field} must be a number from 0 to 1`);
  } else if (property === 'line-height') {
    if (!/^(?:0|(?:\d+(?:\.\d+)?|\.\d+)(?:px|rem|em|%)?)$/i.test(value)) errors.push(`${field} must be a unitless number or CSS length`);
  } else if (CSS_LENGTH_PROPERTIES.has(property)) {
    const allowsAuto = property.startsWith('margin');
    const allowsNegative = allowsAuto;
    if (!(CSS_LENGTH.test(value) || (allowsAuto && value === 'auto'))) errors.push(`${field} must be a CSS length${allowsAuto ? ' or auto' : ''}`);
    if (!allowsNegative && value.startsWith('-')) errors.push(`${field} cannot be negative`);
  } else if (CSS_COLOR_PROPERTIES.has(property) && !CSS_COLOR.test(value)) {
    errors.push(`${field} must be a CSS color`);
  }
}

function checkInput(operation, input, errors) {
  const allowed = OPERATION_FIELDS[operation].input;
  if (!isObject(input)) {
    errors.push('input must be an object');
    return;
  }
  hasOnlyKeys(input, allowed, 'input', errors);
  const required = {
    start: ['project_id', 'url', 'allowed_origins', 'baseline_hash', 'viewport'],
    inspect: ['selector'], patch: ['selector', 'declarations'],
    history: [], viewport: ['width', 'height'], capture: ['scope'],
    compare: ['candidate_ids'], export: ['format'], 'verify-source': ['source_hash'],
  }[operation] ?? [];
  for (const key of required) if (!Object.hasOwn(input, key)) errors.push(`input.${key} is required`);

  if (operation === 'start') {
    checkText(input.project_id, 'input.project_id', errors, { max: 128, pattern: SESSION_ID });
    checkText(input.url, 'input.url', errors, { max: 2048 });
    try {
      const target = new URL(input.url);
      if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) errors.push('input.url must be an HTTP(S) URL without credentials');
    } catch {
      errors.push('input.url must be an absolute HTTP(S) URL');
    }
    checkOriginList(input.allowed_origins, input.url, errors);
    if (input.engine !== undefined && input.engine !== 'chromium') errors.push('input.engine must be chromium');
    if (!/^[a-f\d]{64}$/i.test(input.baseline_hash ?? '')) errors.push('input.baseline_hash must be a 64-character SHA-256 hash');
    checkViewport(input.viewport, 'input.viewport', errors, { requireSize: true });
  } else if (operation === 'inspect') {
    checkText(input.selector, 'input.selector', errors, { max: 256 });
    if (input.fields !== undefined && (!Array.isArray(input.fields) || input.fields.length > INSPECT_FIELDS.size || input.fields.some(field => !INSPECT_FIELDS.has(field)))) {
      errors.push('input.fields contains an unsupported inspection field');
    }
  } else if (operation === 'patch') {
    checkText(input.selector, 'input.selector', errors, { max: 256 });
    if (input.media !== undefined && (typeof input.media !== 'string' || input.media.length > 128 || !MEDIA_QUERY.test(input.media))) errors.push('input.media must be one bounded width or height media condition');
    if (!Array.isArray(input.declarations) || input.declarations.length < 1 || input.declarations.length > 16) {
      errors.push('input.declarations must contain 1 to 16 declarations');
    } else {
      const names = new Set();
      for (const [index, declaration] of input.declarations.entries()) {
        const field = `input.declarations[${index}]`;
        if (!isObject(declaration)) {
          errors.push(`${field} must be an object`);
          continue;
        }
        hasOnlyKeys(declaration, ['property', 'value'], field, errors);
        checkText(declaration.property, `${field}.property`, errors, { max: 32 });
        if (!CSS_PROPERTIES.has(declaration.property)) errors.push(`${field}.property is not permitted`);
        if (names.has(declaration.property)) errors.push(`${field}.property is duplicated`);
        names.add(declaration.property);
        checkCssValue(declaration.property, declaration.value, `${field}.value`, errors);
      }
    }
  } else if (operation === 'history') {
    if (input.after_revision !== undefined) checkInteger(input.after_revision, 'input.after_revision', errors);
    if (input.limit !== undefined) checkInteger(input.limit, 'input.limit', errors, 1, 100);
  } else if (operation === 'viewport') {
    checkInteger(input.width, 'input.width', errors, 1, 4096);
    checkInteger(input.height, 'input.height', errors, 1, 4096);
    if (input.device_scale_factor !== undefined && (!Number.isFinite(input.device_scale_factor) || input.device_scale_factor < 0.5 || input.device_scale_factor > 3)) errors.push('input.device_scale_factor must be between 0.5 and 3');
    if (input.reduced_motion !== undefined && typeof input.reduced_motion !== 'boolean') errors.push('input.reduced_motion must be boolean');
  } else if (operation === 'capture' && !['viewport', 'full_page'].includes(input.scope)) {
    errors.push('input.scope must be viewport or full_page');
  } else if (operation === 'compare') {
    if (!Array.isArray(input.candidate_ids) || input.candidate_ids.length < 1 || input.candidate_ids.length > MAX_CANDIDATES) errors.push('input.candidate_ids must contain 1 to 3 candidate IDs');
    else {
      const ids = new Set();
      for (const [index, id] of input.candidate_ids.entries()) {
        checkText(id, `input.candidate_ids[${index}]`, errors, { max: 128, pattern: SESSION_ID });
        if (ids.has(id)) errors.push(`input.candidate_ids[${index}] is duplicated`);
        ids.add(id);
      }
    }
  } else if (operation === 'export' && !['css', 'json'].includes(input.format)) {
    errors.push('input.format must be css or json');
  } else if (operation === 'verify-source' && !/^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(input.source_hash ?? '')) {
    errors.push('input.source_hash must be a 40- or 64-character hexadecimal hash');
  }
}

export function validateLabCommand(value) {
  const errors = [];
  if (!isObject(value)) return { valid: false, errors: ['command must be an object'] };
  try {
    if (Buffer.byteLength(JSON.stringify(value), 'utf8') > MAX_JSON_BYTES) errors.push(`command exceeds ${MAX_JSON_BYTES} JSON bytes`);
  } catch {
    errors.push('command must be JSON-serializable');
  }
  const operation = value.operation;
  const rule = OPERATION_FIELDS[operation];
  if (!rule) return { valid: false, errors: ['operation is unsupported'] };
  hasOnlyKeys(value, ['schema_version', 'request_id', 'operation', 'session_id', 'candidate_id', 'expected', 'idempotency_key', 'timeout_ms', 'input'], 'command', errors);
  if (value.schema_version !== '1.0') errors.push('schema_version must be 1.0');
  checkText(value.request_id, 'request_id', errors, { max: 128, pattern: REQUEST_ID });
  if (rule.session) checkText(value.session_id, 'session_id', errors, { max: 128, pattern: SESSION_ID });
  else if (value.session_id !== undefined) errors.push('session_id is not allowed for this operation');
  if (rule.candidate) checkText(value.candidate_id, 'candidate_id', errors, { max: 128, pattern: SESSION_ID });
  else if (value.candidate_id !== undefined) errors.push('candidate_id is not allowed for this operation');
  if (rule.requiresIdempotency) checkText(value.idempotency_key, 'idempotency_key', errors, { max: 128, pattern: REQUEST_ID });
  else if (value.idempotency_key !== undefined) checkText(value.idempotency_key, 'idempotency_key', errors, { max: 128, pattern: REQUEST_ID });
  if (value.timeout_ms !== undefined) checkInteger(value.timeout_ms, 'timeout_ms', errors, 1, MAX_TIMEOUT_MS);

  if (rule.expected.length) {
    if (!isObject(value.expected)) errors.push('expected must be an object');
    else {
      hasOnlyKeys(value.expected, ['session_revision', 'candidate_revision', 'document_generation'], 'expected', errors);
      for (const field of rule.expected) checkInteger(value.expected[field], `expected.${field}`, errors);
      for (const field of ['session_revision', 'candidate_revision', 'document_generation']) {
        if (!rule.expected.includes(field) && value.expected[field] !== undefined) errors.push(`expected.${field} is not used by this operation`);
      }
    }
  } else if (value.expected !== undefined) errors.push('expected is not allowed for this operation');
  checkInput(operation, value.input, errors);
  return { valid: errors.length === 0, errors };
}

export function validateLabResult(value) {
  const errors = [];
  if (!isObject(value)) return { valid: false, errors: ['result must be an object'] };
  try {
    if (Buffer.byteLength(JSON.stringify(value), 'utf8') > MAX_JSON_BYTES) errors.push(`result exceeds ${MAX_JSON_BYTES} JSON bytes`);
  } catch {
    errors.push('result must be JSON-serializable');
  }
  hasOnlyKeys(value, ['schema_version', 'request_id', 'run_id', 'operation', 'operation_status', 'session_id', 'candidate_id', 'revision', 'document_generation', 'duration_ms', 'truncated', 'result', 'error'], 'result', errors);
  if (value.schema_version !== '1.0') errors.push('schema_version must be 1.0');
  checkText(value.request_id, 'request_id', errors, { max: 128, pattern: REQUEST_ID });
  checkText(value.run_id, 'run_id', errors, { max: 128, pattern: REQUEST_ID });
  if (!Object.hasOwn(OPERATION_FIELDS, value.operation)) errors.push('operation is unsupported');
  if (!['completed', 'failed', 'canceled', 'timed_out', 'inconclusive'].includes(value.operation_status)) errors.push('operation_status is unsupported');
  checkText(value.session_id, 'session_id', errors, { max: 128, pattern: SESSION_ID });
  if (value.candidate_id !== undefined) checkText(value.candidate_id, 'candidate_id', errors, { max: 128, pattern: SESSION_ID });
  checkInteger(value.revision, 'revision', errors);
  checkInteger(value.document_generation, 'document_generation', errors);
  if (!Number.isFinite(value.duration_ms) || value.duration_ms < 0) errors.push('duration_ms must be a non-negative number');
  if (typeof value.truncated !== 'boolean') errors.push('truncated must be boolean');
  if (value.error !== undefined) {
    if (!isObject(value.error)) errors.push('error must be an object');
    else {
      hasOnlyKeys(value.error, ['code', 'message', 'recoverable'], 'error', errors);
      checkText(value.error.code, 'error.code', errors, { max: 64, pattern: /^[A-Z][A-Z0-9_]*$/ });
      checkText(value.error.message, 'error.message', errors, { max: 256 });
      if (typeof value.error.recoverable !== 'boolean') errors.push('error.recoverable must be boolean');
    }
  }
  if (value.operation_status === 'completed' && value.error !== undefined) errors.push('completed result cannot contain an error');
  if (value.operation_status !== 'completed' && value.error === undefined) errors.push('non-completed result requires an error');
  return { valid: errors.length === 0, errors };
}

export const LAB_OPERATIONS = Object.freeze(Object.keys(OPERATION_FIELDS));
