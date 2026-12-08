const MAX_TEXT = 4096;
const MAX_ITEMS = 128;
const MAX_JSON_BYTES = 64 * 1024;
const OPERATION_STATUSES = new Set(['planned', 'queued', 'running', 'completed', 'failed', 'inconclusive', 'canceled', 'timed_out', 'infrastructure_error']);
const VALIDATION_STATUSES = new Set(['passed', 'passed_with_warnings', 'failed', 'inconclusive', 'not_applicable']);
const SUPPORT_LEVELS = new Set(['supported', 'partial', 'unsupported']);

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function checkText(value, field, errors, required = false) {
  if (value == null) {
    if (required) errors.push(`${field} is required`);
    return;
  }
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_TEXT) errors.push(`${field} must be a non-empty string of at most ${MAX_TEXT} characters`);
}

function checkItems(value, field, errors, limit = MAX_ITEMS) {
  if (!Array.isArray(value) || value.length > limit) {
    errors.push(`${field} must be an array of at most ${limit} items`);
    return;
  }
  for (const [index, item] of value.entries()) checkText(item, `${field}[${index}]`, errors, true);
}

function checkNumber(value, field, errors) {
  if (!Number.isFinite(value) || value < 0) errors.push(`${field} must be a non-negative number`);
}

function checkCount(value, field, errors) {
  if (!Number.isInteger(value) || value < 0) errors.push(`${field} must be a non-negative integer`);
}

function checkSize(value, errors) {
  try {
    if (Buffer.byteLength(JSON.stringify(value), 'utf8') > MAX_JSON_BYTES) errors.push(`result exceeds ${MAX_JSON_BYTES} JSON bytes`);
  } catch {
    errors.push('result must be JSON-serializable');
  }
}

export function validateCommandResult(value) {
  const errors = [];
  if (!isObject(value)) return { valid: false, errors: ['result must be an object'] };
  checkSize(value, errors);
  if (value.schema_version !== '1.0') errors.push('schema_version must be 1.0');
  checkText(value.run_id, 'run_id', errors, true);
  checkText(value.operation, 'operation', errors, true);
  if (!OPERATION_STATUSES.has(value.operation_status)) errors.push('operation_status is unsupported');
  if (value.request_id !== undefined) checkText(value.request_id, 'request_id', errors, true);
  if (value.duration_ms !== undefined) checkNumber(value.duration_ms, 'duration_ms', errors);
  const findings = value.findings ?? [];
  checkItems(findings, 'findings', errors);
  if (Array.isArray(findings)) {
    for (const [index, finding] of findings.entries()) {
      if (!isObject(finding)) {
        errors.push(`findings[${index}] must be an object`);
        continue;
      }
      checkText(finding.id, `findings[${index}].id`, errors, true);
      checkText(finding.severity, `findings[${index}].severity`, errors, true);
      if (!['info', 'warning', 'error', 'critical'].includes(finding.severity)) errors.push(`findings[${index}].severity is unsupported`);
      checkText(finding.summary, `findings[${index}].summary`, errors, true);
      if (finding.evidence_refs !== undefined) checkItems(finding.evidence_refs, `findings[${index}].evidence_refs`, errors);
    }
  }
  checkItems(value.evidence_refs ?? [], 'evidence_refs', errors);
  if (value.next_cursor !== undefined && value.next_cursor !== null) checkText(value.next_cursor, 'next_cursor', errors, true);
  if (typeof value.truncated !== 'boolean') errors.push('truncated must be boolean');
  if (value.backend !== undefined) checkText(value.backend, 'backend', errors, true);
  if (value.engine_version !== undefined) checkText(value.engine_version, 'engine_version', errors, true);
  if (value.error !== undefined) {
    if (!isObject(value.error)) errors.push('error must be an object');
    else {
      checkText(value.error.code, 'error.code', errors, true);
      checkText(value.error.message, 'error.message', errors, true);
      if (value.error.recoverable !== undefined && typeof value.error.recoverable !== 'boolean') errors.push('error.recoverable must be boolean');
    }
  }
  if (value.validation !== undefined) {
    const validation = value.validation;
    if (!isObject(validation)) errors.push('validation must be an object');
    else {
      if (!VALIDATION_STATUSES.has(validation.status)) errors.push('validation.status is unsupported');
      if (typeof validation.complete_report !== 'boolean') errors.push('validation.complete_report must be boolean');
      for (const field of ['executed', 'passed', 'failed', 'skipped', 'flaky']) checkCount(validation[field], `validation.${field}`, errors);
      checkText(validation.selected_scope, 'validation.selected_scope', errors, true);
      checkText(validation.engine, 'validation.engine', errors, true);
      if (validation.status === 'passed' && (!validation.complete_report || validation.executed < 1 || validation.passed < 1 || validation.failed !== 0)) errors.push('passed validation requires complete report, executed tests, a pass, and no failures');
    }
  }
  return { valid: errors.length === 0, errors };
}

export function createCommandResult(input) {
  const result = {
    schema_version: '1.0',
    ...(input.requestId ? { request_id: input.requestId } : {}),
    run_id: input.runId,
    operation: input.operation,
    operation_status: input.operationStatus,
    ...(input.validation ? { validation: input.validation } : {}),
    ...(input.durationMs === undefined ? {} : { duration_ms: input.durationMs }),
    findings: input.findings ?? [],
    evidence_refs: input.evidenceRefs ?? [],
    next_cursor: input.nextCursor ?? null,
    truncated: Boolean(input.truncated),
    ...(input.error ? { error: input.error } : {}),
    ...(input.backend ? { backend: input.backend } : {}),
    ...(input.engineVersion ? { engine_version: input.engineVersion } : {}),
  };
  const check = validateCommandResult(result);
  if (!check.valid) throw new Error(`Invalid command result: ${check.errors.join('; ')}`);
  return result;
}

export function validateCapabilityReport(value) {
  const errors = [];
  if (!isObject(value)) return { valid: false, errors: ['capability report must be an object'] };
  checkSize(value, errors);
  if (value.schema_version !== '1.0') errors.push('schema_version must be 1.0');
  checkText(value.backend, 'backend', errors, true);
  checkText(value.backend_version, 'backend_version', errors, true);
  checkText(value.engine, 'engine', errors, true);
  if (!isObject(value.features)) errors.push('features must be an object');
  else {
    for (const [name, feature] of Object.entries(value.features)) {
      checkText(name, 'feature name', errors, true);
      if (!isObject(feature)) {
        errors.push(`features.${name} must be an object`);
        continue;
      }
      if (!SUPPORT_LEVELS.has(feature.support)) errors.push(`features.${name}.support is unsupported`);
      if (feature.reason !== undefined) checkText(feature.reason, `features.${name}.reason`, errors, true);
      if (feature.permissions !== undefined) checkItems(feature.permissions, `features.${name}.permissions`, errors);
    }
  }
  return { valid: errors.length === 0, errors };
}

export function createCapabilityReport(input) {
  const report = {
    schema_version: '1.0',
    backend: input.backend,
    backend_version: input.backendVersion,
    engine: input.engine,
    features: input.features ?? {},
  };
  const check = validateCapabilityReport(report);
  if (!check.valid) throw new Error(`Invalid capability report: ${check.errors.join('; ')}`);
  return report;
}
