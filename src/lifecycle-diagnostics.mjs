import { constants } from 'node:fs';
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export const LIFECYCLE_DIAGNOSTIC_LIMIT_BYTES = 1024 * 1024;
const HEADER = JSON.stringify({ record_type: 'header', schema_version: '1.0', owner: 'omp-spectre-lifecycle' });
const SENSITIVE_KEY = /token|secret|password|authorization|cookie|api.?key|private.?key/i;
const MAX_EVENT_BYTES = 8192;
const MAX_EVENTS = 128;

export function lifecycleDiagnosticsPath(stateDirectory) {
  return join(resolve(stateDirectory), 'lifecycle-history.jsonl');
}
export function openLifecycleDiagnosticDescriptor(stateDirectory) {
  const path = lifecycleDiagnosticsPath(stateDirectory);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  let descriptor;
  try {
    descriptor = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
    validateFile(descriptor);
    writeSync(descriptor, `${HEADER}\n`);
  } catch (error) {
    if (error.code !== 'EEXIST') {
      if (descriptor !== undefined) closeSync(descriptor);
      throw error;
    }
    const linkInfo = lstatSync(path);
    if (linkInfo.isSymbolicLink() || !linkInfo.isFile() || linkInfo.uid !== process.getuid() || (linkInfo.mode & 0o077) !== 0) {
      throw new Error('diagnostic file ownership is invalid');
    }
    descriptor = openSync(path, constants.O_RDWR | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0));
    const info = validateFile(descriptor);
    if (info.dev !== linkInfo.dev || info.ino !== linkInfo.ino) {
      closeSync(descriptor);
      throw new Error('diagnostic file changed during open');
    }
    const content = readFileSync(descriptor, 'utf8');
    if (content.split('\n', 1)[0] !== HEADER || !content.endsWith('\n')) {
      closeSync(descriptor);
      throw new Error('diagnostic file has an invalid header or partial final row');
    }
  }
  return descriptor;
}

export function closeLifecycleDiagnosticDescriptor(descriptor) {
  closeSync(descriptor);
}

export function writeBrowserGuardianDiagnostic(descriptor, input) {
  const event = input?.event;
  const allowed = {
    browser_process_started: [],
    browser_cleanup_started: [],
    browser_cleanup_forced: ['reason'],
    browser_kill_reported_error: ['reason'],
    browser_cleanup_verified: ['browser_exit', 'elapsed_ms'],
    browser_cleanup_unverified: ['browser_exit', 'elapsed_ms', 'reason'],
    browser_ready_sent: [],
    browser_startup_failed: ['stage'],
  };
  if (!Object.hasOwn(allowed, event) || !/^[A-Za-z0-9._:-]{1,128}$/.test(input.run_id) ||
      !/^[A-Za-z0-9._:-]{1,128}$/.test(input.session_id) || !Number.isSafeInteger(input.generation) ||
      !Number.isSafeInteger(input.sequence) || input.sequence < 1) return false;
  const details = {};
  for (const key of allowed[event]) {
    const value = input.details?.[key];
    if (key === 'reason' && ['timeout', 'close_error', 'termination_unverified', 'descendant_ownership_unverified'].includes(value)) details.reason = value;
    else if (key === 'stage' && ['validate', 'launch', 'process', 'endpoint'].includes(value)) details.stage = value;
    else if (key === 'elapsed_ms' && Number.isSafeInteger(value) && value >= 0 && value <= 300_000) details.elapsed_ms = value;
    else if (key === 'browser_exit' && value && (value.code === null || Number.isInteger(value.code)) &&
        (value.signal === null || ['SIGKILL', 'SIGTERM', 'SIGINT', 'SIGABRT', 'SIGSEGV', 'SIGTRAP'].includes(value.signal))) {
      details.browser_exit = { code: value.code, signal: value.signal };
    }
  }
  const record = {
    record_type: 'browser_guardian', schema_version: '1.0',
    run_id: input.run_id.slice(0, 128), session_id: input.session_id.slice(0, 128),
    generation: input.generation, sequence: input.sequence,
    timestamp: new Date().toISOString(), event, details,
  };
  const line = `${JSON.stringify(record)}\n`;
  if (Buffer.byteLength(line) > MAX_EVENT_BYTES) return false;
  try {
    const info = validateFile(descriptor);
    if (info.size + Buffer.byteLength(line) > LIFECYCLE_DIAGNOSTIC_LIMIT_BYTES) return false;
    writeSync(descriptor, line);
    return true;
  } catch {
    return false;
  }
}


function redactPath(path) {
  const home = homedir();
  const expanded = home && (path === home || path.startsWith(`${home}/`)) ? `~${path.slice(home.length)}` : path;
  return expanded.split('/').map(part => SENSITIVE_KEY.test(part) ? '[REDACTED]' : part).join('/');
}

function redact(value, key = '') {
  if (SENSITIVE_KEY.test(key)) return '[REDACTED]';
  if (Array.isArray(value)) return value.slice(0, MAX_EVENTS).map(item => redact(item));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).slice(0, 64).map(([childKey, child]) => [childKey, redact(child, childKey)]));
  if (typeof value === 'string') return key === 'path' || key.endsWith('_path') ? redactPath(value) : value.slice(0, 1024);
  return value;
}

function validateFile(descriptor) {
  const info = fstatSync(descriptor);
  if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077) !== 0 || info.size > LIFECYCLE_DIAGNOSTIC_LIMIT_BYTES) throw new Error('diagnostic file is not owner-only or exceeds its size limit');
  return info;
}

function readOwnedFile(path) {
  const linkInfo = lstatSync(path);
  if (linkInfo.isSymbolicLink() || !linkInfo.isFile() || linkInfo.uid !== process.getuid() || (linkInfo.mode & 0o077) !== 0 || linkInfo.size > LIFECYCLE_DIAGNOSTIC_LIMIT_BYTES) throw new Error('diagnostic file ownership or size is invalid');
  const descriptor = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const fileInfo = validateFile(descriptor);
    if (fileInfo.dev !== linkInfo.dev || fileInfo.ino !== linkInfo.ino) throw new Error('diagnostic file changed during read');
    return readFileSync(descriptor, 'utf8');
  } finally {
    closeSync(descriptor);
  }
}

export function appendLifecycleDiagnostic(stateDirectory, input) {
  const path = lifecycleDiagnosticsPath(stateDirectory);
  const record = redact({
    record_type: 'operation',
    schema_version: '1.0',
    timestamp: new Date().toISOString(),
    operation: input.operation,
    status: input.status,
    result: input.result,
    failure: input.failure,
    duration_ms: input.duration_ms,
    resources_retained_status: input.resources_retained_status,
    version: input.version,
    installation_path: input.installation_path,
    resources_removed: input.resources_removed,
    resources_retained: input.resources_retained,
    warnings: input.warnings,
    blockers: input.blockers,
  });
  const line = `${JSON.stringify(record)}\n`;
  if (Buffer.byteLength(line) > MAX_EVENT_BYTES) return { status: 'unavailable', reason: 'diagnostic event exceeds its size limit', path };
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    try {
      const descriptor = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
      try { validateFile(descriptor); writeSync(descriptor, `${HEADER}\n${line}`); } finally { closeSync(descriptor); }
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const descriptor = openSync(path, constants.O_RDWR | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0));
      try {
        const info = validateFile(descriptor);
        const content = readFileSync(descriptor, 'utf8');
        if (content.split('\n', 1)[0] !== HEADER) return { status: 'unavailable', reason: 'diagnostic file has no SPECTRE ownership header', path };
        if (info.size + Buffer.byteLength(line) > LIFECYCLE_DIAGNOSTIC_LIMIT_BYTES) return { status: 'unavailable', reason: 'diagnostic history reached its size limit', path };
        writeSync(descriptor, line);
      } finally { closeSync(descriptor); }
    }
    return { status: 'verified', path };
  } catch {
    return { status: 'failed', reason: 'diagnostic history could not be safely written', path };
  }
}

function validBrowserGuardianRecord(record) {
  const events = {
    browser_process_started: [],
    browser_cleanup_started: [],
    browser_cleanup_forced: ['reason'],
    browser_kill_reported_error: ['reason'],
    browser_cleanup_verified: ['browser_exit', 'elapsed_ms'],
    browser_cleanup_unverified: ['browser_exit', 'elapsed_ms', 'reason'],
    browser_ready_sent: [],
    browser_startup_failed: ['stage'],
  };
  if (Object.keys(record).sort().join(',') !== 'details,event,generation,record_type,run_id,schema_version,sequence,session_id,timestamp' ||
      !/^[A-Za-z0-9._:-]{1,128}$/.test(record.run_id) ||
      !/^[A-Za-z0-9._:-]{1,128}$/.test(record.session_id) ||
      !Number.isSafeInteger(record.generation) || record.generation < 1 ||
      !Number.isSafeInteger(record.sequence) || record.sequence < 1 ||
      typeof record.timestamp !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(record.timestamp) ||
      !Object.hasOwn(events, record.event) || !record.details || typeof record.details !== 'object' || Array.isArray(record.details)) return false;
  const keys = Object.keys(record.details).sort();
  if (keys.some(key => !events[record.event].includes(key))) return false;
  const { reason, stage, elapsed_ms: elapsed, browser_exit: exit } = record.details;
  if (reason !== undefined && !['timeout', 'close_error', 'termination_unverified', 'descendant_ownership_unverified'].includes(reason)) return false;
  if (stage !== undefined && !['validate', 'launch', 'process', 'endpoint'].includes(stage)) return false;
  if (elapsed !== undefined && (!Number.isSafeInteger(elapsed) || elapsed < 0 || elapsed > 300_000)) return false;
  return exit === undefined || (Object.keys(exit).sort().join(',') === 'code,signal' &&
    (exit.code === null || Number.isInteger(exit.code)) &&
    (exit.signal === null || ['SIGKILL', 'SIGTERM', 'SIGINT', 'SIGABRT', 'SIGSEGV', 'SIGTRAP'].includes(exit.signal)));
}

export function exportLifecycleDiagnostics(stateDirectory) {
  const path = lifecycleDiagnosticsPath(stateDirectory);
  try {
    const content = readOwnedFile(path);
    const completeContent = content.endsWith('\n') ? content : content.slice(0, content.lastIndexOf('\n') + 1);
    const lines = completeContent.split('\n').slice(1).filter(Boolean).slice(-MAX_EVENTS);
    const records = [];
    for (const line of lines) {
      try {
        const record = JSON.parse(line);
        if (record.schema_version !== '1.0') throw new Error();
        if (record.record_type === 'operation') records.push(redact(record));
        else if (record.record_type === 'browser_guardian' && validBrowserGuardianRecord(record)) records.push(record);
        else throw new Error();
      } catch {
        return { status: 'failed', path, records: [], reason: 'diagnostic history contains an invalid record' };
      }
    }
    return { status: 'verified', path, redacted: true, records, truncated: !content.endsWith('\n') || content.split('\n').filter(Boolean).length > MAX_EVENTS };
  } catch (error) {
    return error.code === 'ENOENT'
      ? { status: 'unavailable', path, records: [], reason: 'no lifecycle operation history is available' }
      : { status: 'failed', path, records: [], reason: 'diagnostic history could not be safely read' };
  }
}
