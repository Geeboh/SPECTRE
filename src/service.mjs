import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { statSync } from 'node:fs';
import http from 'node:http';
import { isAbsolute } from 'node:path';
import { createCapabilityReport, createCommandResult } from './contracts.mjs';
import { LabCandidateManager } from './lab-candidates.mjs';
import { LabOrchestrator } from './lab-orchestrator.mjs';
import { JobExecutor } from './job-executor.mjs';
import { JobManager } from './job-manager.mjs';
import { BrowserSessionManager } from './browser-session.mjs';
import { SessionManager } from './session-manager.mjs';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1']);
const MAX_URL_LENGTH = 2048;
const MAX_RESPONSE_BYTES = 64 * 1024;
export const SERVICE_VERSION = '3.0.0-rc.4';
const VALID_RUN_PROFILES = new Set(['quick', 'smoke', 'affected', 'failed', 'matrix', 'full']);
const VALID_RUN_ENGINES = new Set(['chromium', 'firefox', 'webkit', 'all']);
// shortcut: Replay stays process-local; persist a bounded ledger only if cross-restart replay is required.
const MAX_BROWSER_ACTIONS = 256;

function runRequest(body) {
  const profile = body.profile === undefined ? 'quick' : body.profile;
  const engine = body.engine === undefined ? 'chromium' : body.engine;
  if (!VALID_RUN_PROFILES.has(profile)) throw serviceError('INVALID_INPUT', 'profile is unsupported');
  if (!VALID_RUN_ENGINES.has(engine)) throw serviceError('INVALID_INPUT', 'engine is unsupported');
  let projectPath;
  if (body.project_path !== undefined) {
    if (typeof body.project_path !== 'string' || !isAbsolute(body.project_path)) throw serviceError('INVALID_INPUT', 'project_path must be an absolute directory');
    try {
      if (!statSync(body.project_path).isDirectory()) throw new Error('not a directory');
    } catch {
      throw serviceError('INVALID_INPUT', 'project_path must be an absolute existing directory');
    }
    projectPath = body.project_path;
  }
  return { profile, engine, projectPath };
}

function executableJob(job) {
  return ['playwright_test', 'test'].includes(job.type) && typeof job.payload?.project_path === 'string';
}

function writeJsonBody(res, status, body) {
  res.writeHead(status, {
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function json(res, status, payload, maxBytes) {
  const body = JSON.stringify(payload);
  if (maxBytes !== undefined && Buffer.byteLength(body) > maxBytes) return false;
  writeJsonBody(res, status, body);
  return true;
}

function boundedJson(res, status, payload) {
  if (json(res, status, payload, MAX_RESPONSE_BYTES)) return true;
  json(res, 502, errorBody('RESPONSE_TOO_LARGE', 'browser response exceeds the service limit'));
  return false;
}

function errorBody(code, message) {
  return { schema_version: '1.0', error: { code, message }, truncated: false };
}
function serviceError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function browserOpenUrl(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => key !== 'url') ||
      typeof value.url !== 'string' || value.url.trim() === '') {
    throw serviceError('INVALID_INPUT', 'browser_open must contain only a non-empty url');
  }
  return value.url;
}
function operatorTokenMatches(req, operatorToken) {
  const match = typeof req.headers.authorization === 'string'
    ? req.headers.authorization.match(/^Bearer ([^\s]+)$/i)
    : null;
  if (!operatorToken || !match) return false;
  const provided = Buffer.from(match[1]);
  const expected = Buffer.from(operatorToken);
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}


function publicBrowserError(error) {
  if (['SESSION_NOT_FOUND', 'SESSION_CLOSED'].includes(error.code)) {
    return serviceError('BROWSER_SESSION_UNAVAILABLE', 'browser session is unavailable');
  }
  return error;
}

async function runBrowserOpen(body, service, signal) {
  if (service.stopping || signal?.aborted) throw serviceError('REQUEST_ABORTED', 'browser session opening was canceled');
  const url = browserOpenUrl(body.browser_open);
  let session;
  let browserSessionId;
  try {
    session = service.sessionManager.create({
      projectId: body.project_id,
      owner: body.owner,
      allowedOrigins: body.allowed_origins,
      browserEngine: body.browser_engine,
      backend: body.backend,
      capabilities: body.capabilities,
      browserBacked: true,
    });
    service.store?.put('session', session.session_id, session);
    session = service.sessionManager.transition(session.session_id, session.revision, 'starting');
    service.store?.put('session', session.session_id, session);
    const browserSession = await service.browserSessionManager.open({
      engine: session.browser_engine,
      url,
      allowedOrigins: session.allowed_origins,
      signal,
    });
    browserSessionId = browserSession.session_id;
    service.browserSessions.set(session.session_id, browserSessionId);
    if (signal?.aborted || service.stopping) throw serviceError('REQUEST_ABORTED', 'browser session opening was canceled');
    const current = service.sessionManager.get(session.session_id);
    if (current.state !== 'starting') throw serviceError('BROWSER_DISCONNECTED', 'browser session became unavailable during startup');
    const ready = service.sessionManager.transition(session.session_id, current.revision, 'ready');
    if (Buffer.byteLength(JSON.stringify({ schema_version: '1.0', session: ready, truncated: false })) > MAX_RESPONSE_BYTES) {
      throw serviceError('RESPONSE_TOO_LARGE', 'browser response exceeds the service limit');
    }
    service.store?.put('session', ready.session_id, ready);
    service.emitEvent('session.state', `Session ${ready.session_id} ready`);
    return ready;
  } catch (error) {
    if (browserSessionId) {
      try {
        const closed = await service.browserSessionManager.close(browserSessionId);
        if (closed.state === 'closed') service.browserSessions.delete(session.session_id);
      } catch {}
    }
    if (session) {
      try {
        let current = service.sessionManager.get(session.session_id);
        if (!['failed', 'closed'].includes(current.state)) {
          current = service.sessionManager.transition(session.session_id, current.revision, 'failed');
        }
        service.store?.put('session', session.session_id, current);
      } catch {}
    }
    throw error;
  }
}

async function openManagedBrowserSession(body, service, signal) {
  if (service.stopping) throw serviceError('REQUEST_ABORTED', 'service is stopping');
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  service.activeBrowserOpens.add(controller);
  const operation = runBrowserOpen(body, service, controller.signal);
  service.pendingBrowserOpens.add(operation);
  try {
    return await operation;
  } finally {
    service.pendingBrowserOpens.delete(operation);
    service.activeBrowserOpens.delete(controller);
    signal?.removeEventListener('abort', abort);
  }
}

async function openBrowserSession(req, res, body, service) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  req.once('aborted', cancel);
  res.once('close', cancel);
  req.socket.once('close', cancel);
  try {
    const session = await openManagedBrowserSession(body, service, controller.signal);
    if (controller.signal.aborted || res.destroyed) return;
    return boundedJson(res, 201, { schema_version: '1.0', session, truncated: false });
  } finally {
    req.off('aborted', cancel);
    res.off('close', cancel);
    req.socket.off('close', cancel);
  }
}

async function closeManagedBrowserSession(sessionId, revision, service) {
  const current = service.sessionManager.get(sessionId);
  if (!Number.isSafeInteger(revision) || revision < 0) throw serviceError('INVALID_INPUT', 'revision must be a nonnegative safe integer');
  if (revision !== current.revision) throw serviceError('STALE_SESSION_REVISION', `session ${sessionId} revision is ${current.revision}`);
  if (!current.browser_backed) throw serviceError('BROWSER_SESSION_UNAVAILABLE', 'session is not browser-backed');
  if (current.state === 'closed') return current;
  if (!['ready', 'failed'].includes(current.state)) throw serviceError('SESSION_CLOSED', 'browser session is not ready to close');

  service.clearCandidatePreviewSession(sessionId);
  let failure;
  try { await service.labCandidates.closeForBaseline(sessionId); } catch (error) { failure = error; }
  let latest = current;
  if (current.state === 'ready') {
    latest = service.sessionManager.transition(sessionId, current.revision, 'closing');
    try {
      service.store?.put('session', sessionId, latest);
    } catch (error) {
      failure = error;
    }
  }

  const browserSessionId = service.browserSessions.get(sessionId);
  if (browserSessionId) {
    try {
      const closed = await service.browserSessionManager.close(browserSessionId);
      if (closed.state === 'closed') service.browserSessions.delete(sessionId);
    } catch (error) {
      failure ??= publicBrowserError(error);
    }
  } else if (current.state === 'ready') {
    failure ??= serviceError('BROWSER_SESSION_UNAVAILABLE', 'browser session is unavailable');
  }

  if (failure) {
    latest = service.sessionManager.get(sessionId);
    if (latest.state === 'closing') {
      latest = service.sessionManager.transition(sessionId, latest.revision, 'failed');
      try {
        service.store?.put('session', sessionId, latest);
      } catch {}
    }
    throw failure;
  }

  latest = service.sessionManager.get(sessionId);
  latest = service.sessionManager.transition(sessionId, latest.revision, 'closed');
  service.store?.put('session', sessionId, latest);
  service.emitEvent('session.state', `Session ${sessionId} closed`);
  return latest;
}

async function closeBrowserSession(req, res, sessionId, service) {
  const body = await readJson(req);
  const session = await closeManagedBrowserSession(sessionId, body.revision, service);
  return boundedJson(res, 200, { schema_version: '1.0', session, truncated: false });
}

async function discoverBrowserControls(req, res, publicSessionId, service) {
  const body = await readJson(req);
  if (Object.keys(body).some(key => !['revision', 'limit'].includes(key))) throw serviceError('INVALID_INPUT', 'control discovery accepts only revision and limit');
  if (!Number.isInteger(body.revision)) throw serviceError('INVALID_INPUT', 'revision must be an integer');
  if (body.limit !== undefined && (!Number.isInteger(body.limit) || body.limit < 1 || body.limit > 64)) throw serviceError('INVALID_INPUT', 'limit must be an integer from 1 to 64');

  let current;
  try {
    current = service.sessionManager.get(publicSessionId);
  } catch (error) {
    throw publicBrowserError(error);
  }
  if (body.revision !== current.revision) throw serviceError('STALE_SESSION_REVISION', `session ${publicSessionId} revision is ${current.revision}`);
  if (!current.browser_backed) throw serviceError('BROWSER_SESSION_UNAVAILABLE', 'session is not browser-backed');
  if (current.state !== 'ready') throw serviceError('SESSION_CLOSED', 'browser session is not ready');

  const browserSessionId = service.browserSessions.get(publicSessionId);
  if (!browserSessionId) throw serviceError('BROWSER_SESSION_UNAVAILABLE', 'browser session is unavailable');
  let discovery;
  try {
    discovery = await service.browserSessionManager.discoverControls(browserSessionId, { limit: body.limit, publicSessionId });
  } catch (error) {
    throw publicBrowserError(error);
  }

  let latest;
  try {
    latest = service.sessionManager.get(publicSessionId);
  } catch (error) {
    throw publicBrowserError(error);
  }
  if (latest.revision !== body.revision) throw serviceError('STALE_SESSION_REVISION', `session ${publicSessionId} revision is ${latest.revision}`);
  if (latest.state !== 'ready') throw serviceError('SESSION_CLOSED', 'browser session is not ready');
  return boundedJson(res, 200, {
    schema_version: '1.0',
    session_id: publicSessionId,
    revision: latest.revision,
    frame_scope: 'main-document-only',
    page: discovery.page,
    controls: discovery.controls,
    frames_omitted: true,
    truncated: discovery.truncated,
  });
}

async function runBrowserClick(publicSessionId, controlRef, body, service) {
  if (service.stopping) throw serviceError('REQUEST_ABORTED', 'service is stopping');
  let current;
  try {
    current = service.sessionManager.get(publicSessionId);
  } catch (error) {
    throw publicBrowserError(error);
  }
  if (body.revision !== current.revision) throw serviceError('STALE_SESSION_REVISION', `session ${publicSessionId} revision is ${current.revision}`);
  if (!current.browser_backed) throw serviceError('BROWSER_SESSION_UNAVAILABLE', 'session is not browser-backed');
  if (current.state !== 'ready') throw serviceError('SESSION_BUSY', 'browser session is not ready');
  const browserSessionId = service.browserSessions.get(publicSessionId);
  if (!browserSessionId) throw serviceError('BROWSER_SESSION_UNAVAILABLE', 'browser session is unavailable');

  if (service.authorizeBrowserAction) {
    let authorized = false;
    try {
      authorized = await service.authorizeBrowserAction({
        action: 'browser.click',
        session: current,
        control_ref: controlRef,
        revision: body.revision,
        approval: body.approval,
      });
    } catch {}
    if (authorized !== true) throw serviceError('APPROVAL_REQUIRED', 'browser click was not approved');
  }
  if (service.stopping) throw serviceError('REQUEST_ABORTED', 'service is stopping');
  try {
    current = service.sessionManager.get(publicSessionId);
  } catch (error) {
    throw publicBrowserError(error);
  }
  if (current.revision !== body.revision) throw serviceError('STALE_SESSION_REVISION', `session ${publicSessionId} revision is ${current.revision}`);
  if (current.state !== 'ready') throw serviceError('SESSION_BUSY', 'browser session is not ready');

  const busy = service.sessionManager.transition(publicSessionId, current.revision, 'busy');
  try {
    service.store?.put('session', publicSessionId, busy);
  } catch (error) {
    const latest = service.sessionManager.get(publicSessionId);
    if (latest.state === 'busy') {
      const ready = service.sessionManager.transition(publicSessionId, latest.revision, 'ready');
      try {
        service.store?.put('session', publicSessionId, ready);
      } catch {}
    }
    throw error;
  }

  try {
    const observation = await service.browserSessionManager.clickControl(browserSessionId, controlRef, { publicSessionId });
    let latest = service.sessionManager.get(publicSessionId);
    if (latest.state !== 'busy') throw serviceError('BROWSER_SESSION_UNAVAILABLE', 'browser session is unavailable');
    latest = service.sessionManager.transition(publicSessionId, latest.revision, 'ready');
    service.store?.put('session', publicSessionId, latest);
    return {
      status: 200,
      payload: {
        schema_version: '1.0',
        action: { action_id: randomUUID(), kind: 'browser.click', status: 'completed', control_ref: controlRef },
        session: { session_id: latest.session_id, state: latest.state, revision: latest.revision },
        observation,
        truncated: false,
      },
    };
  } catch (error) {
    try {
      const latest = service.sessionManager.get(publicSessionId);
      if (latest.state === 'busy') {
        const terminal = ['UNTRUSTED_ORIGIN', 'ACTION_TIMEOUT', 'BROWSER_ACTION_FAILED', 'BROWSER_DISCONNECTED', 'BROWSER_CLOSE_FAILED'].includes(error.code);
        const next = service.sessionManager.transition(publicSessionId, latest.revision, terminal ? 'failed' : 'ready');
        try {
          service.store?.put('session', publicSessionId, next);
        } catch {}
      }
    } catch {}
    throw publicBrowserError(error);
  }
}

function trimBrowserActions(service) {
  if (service.browserActions.size <= MAX_BROWSER_ACTIONS) return;
  for (const [key, action] of service.browserActions) {
    if (!action.pending) service.browserActions.delete(key);
  }
}

async function clickBrowserControl(req, res, publicSessionId, controlRef, service) {
  const body = await readJson(req);
  if (Object.keys(body).some(key => !['approval', 'revision', 'idempotency_key'].includes(key))) {
    throw serviceError('INVALID_INPUT', 'browser click accepts only approval, revision, and idempotency_key');
  }
  if (!Number.isInteger(body.revision) || body.revision < 0) throw serviceError('INVALID_INPUT', 'revision must be a non-negative integer');
  if (typeof body.idempotency_key !== 'string' || body.idempotency_key.trim() === '' || body.idempotency_key.length > 128) {
    throw serviceError('INVALID_INPUT', 'idempotency_key must be a non-empty string of at most 128 characters');
  }
  if (body.approval !== undefined && body.approval !== null && typeof body.approval === 'object' && !Array.isArray(body.approval) &&
      Object.keys(body.approval).some(key => !['scope', 'confirmed'].includes(key))) {
    throw serviceError('INVALID_INPUT', 'approval accepts only scope and confirmed');
  }
  if (!body.approval || typeof body.approval !== 'object' || Array.isArray(body.approval) ||
      body.approval.scope !== 'browser.click' || body.approval.confirmed !== true ||
      !operatorTokenMatches(req, service.operatorToken)) {
    throw serviceError('APPROVAL_REQUIRED', 'browser click requires operator approval');
  }
  if (service.stopping) throw serviceError('REQUEST_ABORTED', 'service is stopping');

  const fingerprint = JSON.stringify([publicSessionId, controlRef, body.revision, body.approval.scope, body.approval.confirmed]);
  const previous = service.browserActions.get(body.idempotency_key);
  if (previous) {
    if (previous.fingerprint !== fingerprint) throw serviceError('IDEMPOTENCY_KEY_CONFLICT', 'idempotency_key was already used for a different browser action');
    const result = await previous.operation;
    return boundedJson(res, result.status, result.payload);
  }

  const entry = { fingerprint, pending: true };
  const operation = runBrowserClick(publicSessionId, controlRef, body, service).catch(error => {
    const mapped = publicBrowserError(error);
    const status = errorStatus(mapped);
    return {
      status,
      payload: errorBody(status === 500 ? 'INTERNAL_ERROR' : mapped.code, String(mapped.message).slice(0, 256)),
    };
  });
  entry.operation = operation;
  service.browserActions.set(body.idempotency_key, entry);
  service.pendingBrowserActions.add(operation);
  try {
    const result = await operation;
    entry.pending = false;
    trimBrowserActions(service);
    return boundedJson(res, result.status, result.payload);
  } finally {
    service.pendingBrowserActions.delete(operation);
  }
}

function errorStatus(error) {
  if (error.code === 'BODY_TOO_LARGE') return 413;
  if (['APPROVAL_REQUIRED', 'PERMISSION_DENIED'].includes(error.code)) return 403;
  if (error.code === 'PREVIEW_RATE_LIMITED') return 429;
  if (error.code === 'ACTION_TIMEOUT') return 504;
  if (['INVALID_INPUT', 'INVALID_SESSION', 'INVALID_JOB', 'INVALID_JOB_TRANSITION', 'STALE_JOB_REVISION', 'UNTRUSTED_ORIGIN', 'UNSUPPORTED_CAPABILITY'].includes(error.code)) return 400;
  if (['JOB_NOT_FOUND', 'SESSION_NOT_FOUND', 'CANDIDATE_NOT_FOUND'].includes(error.code)) return 404;
  if (['STALE_SESSION_REVISION', 'STALE_CANDIDATE_REVISION', 'STALE_DOCUMENT_GENERATION', 'CANDIDATE_CONFLICT', 'NO_HISTORY', 'INVALID_SESSION_TRANSITION', 'SESSION_CLOSED', 'SESSION_BUSY', 'PREVIEW_CAPTURE_IN_PROGRESS', 'STALE_REFERENCE', 'CONTROL_NOT_ACTIONABLE', 'IDEMPOTENCY_KEY_CONFLICT', 'BROWSER_SESSION_UNAVAILABLE', 'REQUEST_ABORTED'].includes(error.code)) return 409;
  if (['BROWSER_LAUNCH_FAILED', 'BROWSER_CLOSE_FAILED', 'BROWSER_DISCONNECTED', 'BROWSER_ACTION_FAILED', 'RESPONSE_TOO_LARGE'].includes(error.code)) return 502;
  return 500;
}


function closeServer(server) {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  });
}
async function readJson(req) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (Buffer.byteLength(body, 'utf8') > 64 * 1024) {
      const error = new Error('request body exceeds the service limit');
      error.code = 'BODY_TOO_LARGE';
      throw error;
    }
  }
  try {
    const value = JSON.parse(body);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('request body must be a JSON object');
    return value;
  } catch {
    const error = new Error('request body must be a JSON object');
    error.code = 'INVALID_INPUT';
    throw error;
  }
}

async function handleRequest(req, res, service) {
  const { sessionManager, jobManager, capabilityReport, store } = service;
  if (service.stopping) return json(res, 503, errorBody('SERVICE_STOPPING', 'service is stopping'));
  if ((req.url ?? '').length > MAX_URL_LENGTH) return json(res, 414, errorBody('URI_TOO_LONG', 'request URL exceeds the service limit'));
  const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
  const runMatch = pathname.match(/^\/v1\/runs\/([^/]+)(?:\/cancel)?$/);
  if (pathname === '/v1/health') {
    if (req.method !== 'GET') return json(res, 405, errorBody('METHOD_NOT_ALLOWED', 'only GET is supported'));
    return json(res, 200, { schema_version: '1.0', status: 'ok', service: 'spectre', version: SERVICE_VERSION });
  }
  if (pathname === '/v1/capabilities') {
    if (req.method !== 'GET') return json(res, 405, errorBody('METHOD_NOT_ALLOWED', 'only GET is supported'));
    return json(res, 200, capabilityReport);
  }
  if (pathname === '/v1/lab') {
    if (req.method !== 'POST') return json(res, 405, errorBody('METHOD_NOT_ALLOWED', 'Live Lab accepts POST'));
    if (!operatorTokenMatches(req, service.operatorToken)) return json(res, 401, errorBody('AUTH_REQUIRED', 'operator authorization required'));
    const command = await readJson(req);
    const result = await service.labCandidates.execute(command, { credential_id: 'service-operator', role: 'operator' });
    return boundedJson(res, 200, result);
  }
  if (pathname === '/v1/runs' && req.method === 'POST') {
    if (!operatorTokenMatches(req, service.operatorToken)) return json(res, 401, errorBody('AUTH_REQUIRED', 'operator authorization required'));
    const body = await readJson(req);
    const request = runRequest(body);
    const job = jobManager.submit({
      projectId: body.project_id,
      type: body.type ?? 'playwright_test',
      payload: {
        profile: request.profile,
        engine: request.engine,
        ...(request.projectPath ? { project_path: request.projectPath } : {}),
      },
    });
    store?.put('job', job.job_id, job);
    service.pumpJobs();
    const current = jobManager.get(job.job_id);
    service.emitEvent('job.state', `Job ${current.job_id} ${current.state}`);
    const result = createCommandResult({
      runId: current.job_id,
      operation: 'test',
      operationStatus: current.state === 'queued' ? 'queued' : current.state === 'running' ? 'running' : current.state === 'canceled' ? 'canceled' : current.state === 'completed' ? 'completed' : current.state,
      validation: { status: 'inconclusive', complete_report: false, executed: 0, passed: 0, failed: 0, skipped: 0, flaky: 0, selected_scope: request.profile, engine: request.engine },
      backend: 'spectre-service',
      engineVersion: SERVICE_VERSION,
    });
    return json(res, 202, { ...result, job_id: current.job_id });
  }
  if (runMatch) {
    const jobId = decodeURIComponent(runMatch[1]);
    if (req.method === 'GET' && !pathname.endsWith('/cancel')) return json(res, 200, jobManager.get(jobId));
    if (req.method === 'POST' && pathname.endsWith('/cancel')) {
      if (!operatorTokenMatches(req, service.operatorToken)) return json(res, 401, errorBody('AUTH_REQUIRED', 'operator authorization required'));
      const body = await readJson(req);
      const current = jobManager.get(jobId);
      if (current.revision !== body.revision) jobManager.cancel(jobId, body.revision, body.reason ?? 'user');
      if (current.state === 'running') await service.jobExecutor.cancel(jobId);
      const canceled = jobManager.cancel(jobId, body.revision, body.reason ?? 'user');
      store?.put('job', canceled.job_id, canceled);
      service.emitEvent('job.state', `Job ${canceled.job_id} ${canceled.state}`);
      service.pumpJobs();
      return json(res, 200, canceled);
    }
    return json(res, 405, errorBody('METHOD_NOT_ALLOWED', 'run supports GET and POST cancel'));
  }
  const browserControlClickMatch = pathname.match(/^\/v1\/sessions\/([^/]+)\/browser\/controls\/([^/]+)\/click$/);
  if (browserControlClickMatch) {
    if (req.method !== 'POST') return json(res, 405, errorBody('METHOD_NOT_ALLOWED', 'browser control click supports POST'));
    return clickBrowserControl(req, res, browserControlClickMatch[1], browserControlClickMatch[2], service);
  }
  const browserControlsMatch = pathname.match(/^\/v1\/sessions\/([^/]+)\/browser\/controls\/discover$/);
  if (browserControlsMatch) {
    if (req.method !== 'POST') return json(res, 405, errorBody('METHOD_NOT_ALLOWED', 'browser control discovery supports POST'));
    return discoverBrowserControls(req, res, browserControlsMatch[1], service);
  }
  const browserCloseMatch = pathname.match(/^\/v1\/sessions\/([^/]+)\/browser\/close$/);
  if (browserCloseMatch) {
    if (req.method !== 'POST') return json(res, 405, errorBody('METHOD_NOT_ALLOWED', 'browser close supports POST'));
    if (!operatorTokenMatches(req, service.operatorToken)) return json(res, 401, errorBody('AUTH_REQUIRED', 'operator authorization required'));
    return closeBrowserSession(req, res, browserCloseMatch[1], service);
  }
  if (pathname === '/v1/sessions') {
    if (req.method === 'GET') {
      const sessions = sessionManager.list();
      return json(res, 200, { schema_version: '1.0', sessions: sessions.slice(0, 64), truncated: sessions.length > 64 });
    }
    if (req.method === 'POST') {
      if (!operatorTokenMatches(req, service.operatorToken)) return json(res, 401, errorBody('AUTH_REQUIRED', 'operator authorization required'));
      const body = await readJson(req);
      if (Object.hasOwn(body, 'browser_open')) return openBrowserSession(req, res, body, service);
      const session = sessionManager.create({
        projectId: body.project_id,
        owner: body.owner,
        allowedOrigins: body.allowed_origins,
        browserEngine: body.browser_engine,
        backend: body.backend,
        capabilities: body.capabilities,
      });
      store?.put('session', session.session_id, session);
      service.emitEvent('session.state', `Session ${session.session_id} ${session.state}`);
      return json(res, 201, session);
    }
    return json(res, 405, errorBody('METHOD_NOT_ALLOWED', 'only GET and POST are supported'));
  }
  return json(res, 404, errorBody('NOT_FOUND', 'route not found'));
}

export async function startService({ host = '127.0.0.1', port, capabilities, sessionManager = new SessionManager(), jobManager = new JobManager(), browserSessionManager, diagnosticFd = null, store, operatorToken, authorizeBrowserAction, onEvent, retentionDays = 30, jobExecutor, executorOptions = {} } = {}) {
  browserSessionManager ??= new BrowserSessionManager({ diagnosticFd });
  if (!LOOPBACK_HOSTS.has(host)) throw new Error('service host must be loopback');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('service port must be an integer from 0 to 65535');
  if (operatorToken !== undefined && (typeof operatorToken !== 'string' || operatorToken.trim() === '' || /\s/.test(operatorToken))) throw new Error('operatorToken must be a non-empty token without whitespace');
  if (authorizeBrowserAction !== undefined && typeof authorizeBrowserAction !== 'function') throw new Error('authorizeBrowserAction must be a function');
  if (onEvent !== undefined && typeof onEvent !== 'function') throw new Error('onEvent must be a function');
  if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650) throw new Error('retentionDays must be from 1 to 3650');
  const pruneRecords = days => {
    const cutoff = new Date(Date.now() - days * 86400000).toISOString();
    sessionManager.pruneBefore(cutoff);
    jobManager.pruneBefore(cutoff);
    if (typeof store?.pruneBefore === 'function') {
      store.pruneBefore('session', cutoff, ['starting', 'ready', 'busy', 'closing'], 'created_at');
      store.pruneBefore('job', cutoff, ['queued', 'running'], 'created_at');
    }
  };
  pruneRecords(retentionDays);
  if (store) {
    for (const session of store.list('session')) {
      const restored = sessionManager.restore(session);
      if (restored.browser_backed === true && ['created', 'starting', 'ready', 'busy', 'closing'].includes(restored.state)) {
        const failed = sessionManager.transition(restored.session_id, restored.revision, 'failed');
        store.put('session', failed.session_id, failed);
      }
    }
    for (const job of store.list('job')) {
      const restored = jobManager.restore(job);
      if (restored.state !== job.state || restored.revision !== job.revision) store.put('job', restored.job_id, restored);
    }
    for (const group of store.list('lab_group')) {
      if (['active', 'closing'].includes(group.state)) {
        group.state = 'failed';
        store.put('lab_group', group.session_id, group);
      }
    }
  }
  const capabilityReport = capabilities ?? createCapabilityReport({
    backend: 'spectre-service',
    backendVersion: SERVICE_VERSION,
    engine: 'none',
    features: {
      health: { support: 'supported' },
      capabilities: { support: 'supported' },
      sessions: { support: 'supported' },
      jobs: { support: 'supported' },
    },
  });
  const executor = jobExecutor ?? new JobExecutor(executorOptions);
  const service = {
    sessionManager,
    jobManager,
    browserSessionManager,
    jobExecutor: executor,
    browserSessions: new Map(),
    activeBrowserOpens: new Set(),
    pendingBrowserOpens: new Set(),
    capabilityReport,
    store,
    stopping: false,
    operatorToken,
    authorizeBrowserAction,
    onEvent,
    emitEvent(type, summary) {
      try { onEvent?.({ type, summary }); } catch {}
    },
    browserActions: new Map(),
    pendingBrowserActions: new Set(),
    pumpJobs: () => {},
  };
  service.livePreviewGrants = new Map();
  service.livePreviewCaptures = new Map();
  service.livePreviewLastCapture = new Map();
  service.clearLivePreviewSession = sessionId => {
    let revoked = false;
    for (const [key, grant] of service.livePreviewGrants) {
      if (grant.session_id === sessionId) {
        service.livePreviewGrants.delete(key);
        revoked = true;
      }
    }
    if (revoked && !service.stopping) service.emitEvent('preview.state', `Live preview stopped for session ${sessionId}`);
    service.livePreviewCaptures.get(sessionId)?.controller.abort();
    service.livePreviewLastCapture.delete(sessionId);
  };
  service.candidatePreviewGrants = new Map();
  service.candidatePreviewCaptures = new Map();
  service.candidatePreviewLastCapture = new Map();
  service.pendingCandidatePreviewCaptures = new Set();
  service.clearCandidatePreviewSession = sessionId => {
    for (const [key, grant] of service.candidatePreviewGrants) if (grant.session_id === sessionId) service.candidatePreviewGrants.delete(key);
    for (const [key, capture] of service.candidatePreviewCaptures) {
      if (capture.session_id === sessionId) {
        capture.controller.abort();
        service.candidatePreviewCaptures.delete(key);
      }
    }
    for (const key of service.candidatePreviewLastCapture.keys()) if (JSON.parse(key)[0] === sessionId) service.candidatePreviewLastCapture.delete(key);
  };
  service.livePreview = Object.freeze({
    async grant({ sessionId, credentialId, enabled }) {
      if (typeof credentialId !== 'string' || credentialId === '' || typeof sessionId !== 'string' || typeof enabled !== 'boolean') {
        throw serviceError('INVALID_INPUT', 'credentialId, sessionId, and enabled are required');
      }
      const session = sessionManager.get(sessionId);
      if (!session.browser_backed || session.state !== 'ready') throw serviceError('BROWSER_SESSION_UNAVAILABLE', 'session is not a ready browser session');
      const key = JSON.stringify([credentialId, sessionId]);
      if (!enabled) {
        const revoked = service.livePreviewGrants.delete(key);
        const capture = service.livePreviewCaptures.get(sessionId);
        if (capture?.grant_key === key) capture.controller.abort();
        if (revoked) service.emitEvent('preview.state', `Live preview disabled for session ${sessionId}`);
        return { session_id: sessionId, enabled: false };
      }
      const alreadyGranted = service.livePreviewGrants.has(key);
      service.livePreviewGrants.set(key, { credential_id: credentialId, session_id: sessionId });
      if (!alreadyGranted) service.emitEvent('preview.state', `Live preview enabled for session ${sessionId}`);
      return { session_id: sessionId, enabled: true };
    },
    async select({ sessionId, credentialId, selector }) {
      const key = JSON.stringify([credentialId, sessionId]);
      if (!service.livePreviewGrants.has(key)) throw serviceError('APPROVAL_REQUIRED', 'live preview consent is required');
      const session = sessionManager.get(sessionId);
      if (!session.browser_backed || session.state !== 'ready') throw serviceError('BROWSER_SESSION_UNAVAILABLE', 'session is not a ready browser session');
      const browserSessionId = service.browserSessions.get(sessionId);
      if (!browserSessionId) throw serviceError('BROWSER_SESSION_UNAVAILABLE', 'browser session is unavailable');
      const target = await browserSessionManager.inspectPreviewTarget(browserSessionId, selector);
      const latest = sessionManager.get(sessionId);
      if (latest.state !== 'ready' || latest.revision !== session.revision) throw serviceError('STALE_SESSION_REVISION', 'session changed during target selection');
      service.emitEvent('preview.target', `Target outlined for session ${sessionId}`);
      return { session_id: sessionId, revision: latest.revision, selector: target.selector, box: target.box };
    },
    async capture({ sessionId, credentialId, signal }) {
      const key = JSON.stringify([credentialId, sessionId]);
      if (!service.livePreviewGrants.has(key)) throw serviceError('APPROVAL_REQUIRED', 'live preview consent is required');
      if (service.stopping) throw serviceError('REQUEST_ABORTED', 'service is stopping');
      if (signal?.aborted) throw serviceError('REQUEST_ABORTED', 'preview capture was canceled');
      if (service.livePreviewCaptures.has(sessionId)) throw serviceError('PREVIEW_CAPTURE_IN_PROGRESS', 'a preview capture is already running');
      const session = sessionManager.get(sessionId);
      if (!session.browser_backed || session.state !== 'ready') throw serviceError('BROWSER_SESSION_UNAVAILABLE', 'session is not a ready browser session');
      const browserSessionId = service.browserSessions.get(sessionId);
      if (!browserSessionId) throw serviceError('BROWSER_SESSION_UNAVAILABLE', 'browser session is unavailable');
      const startedAt = Date.now();
      if (startedAt - (service.livePreviewLastCapture.get(sessionId) ?? 0) < 250) throw serviceError('PREVIEW_RATE_LIMITED', 'preview captures are limited to 4 per second');
      service.livePreviewLastCapture.set(sessionId, startedAt);
      const controller = new AbortController();
      const abort = () => controller.abort();
      signal?.addEventListener('abort', abort, { once: true });
      const capture = { controller, grant_key: key };
      service.livePreviewCaptures.set(sessionId, capture);
      const operation = (async () => {
        try {
          const frame = await browserSessionManager.capturePreview(browserSessionId, { signal: controller.signal });
          if (controller.signal.aborted) throw serviceError('REQUEST_ABORTED', 'preview capture was canceled');
          const latest = sessionManager.get(sessionId);
          if (latest.state !== 'ready' || latest.revision !== session.revision) throw serviceError('STALE_SESSION_REVISION', 'session changed during preview capture');
          return { ...frame, session_id: sessionId, revision: latest.revision };
        } catch (error) {
          if (service.livePreviewGrants.delete(key)) service.emitEvent('preview.state', `Live preview capture failed for session ${sessionId}`);
          throw error;
        } finally {
          signal?.removeEventListener('abort', abort);
          if (service.livePreviewCaptures.get(sessionId) === capture) service.livePreviewCaptures.delete(sessionId);
        }
      })();
      capture.operation = operation;
      service.pendingLivePreviewCaptures.add(operation);
      try {
        return await operation;
      } finally {
        service.pendingLivePreviewCaptures.delete(operation);
      }
    },
  });
  service.pendingLivePreviewCaptures = new Set();
  service.labCandidates = new LabCandidateManager({
    store, sessionManager, browserSessionManager,
    browserSessions: service.browserSessions,
    emitEvent: (type, summary) => service.emitEvent(type, summary),
  });
  service.labOrchestrator = new LabOrchestrator({
    store,
    emitEvent: ({ type, summary }) => service.emitEvent(type, summary),
  });
  const workflowOwner = (workflowId, actor, { checkBaseline = true } = {}) => {
    if (!actor || typeof actor.credential_id !== 'string' || !['operator', 'administrator'].includes(actor.role)) {
      throw serviceError('PERMISSION_DENIED', 'operator role required for workflow coordination');
    }
    const workflow = service.labOrchestrator.getWorkflow(workflowId);
    if (actor.role !== 'administrator' && workflow.integrator_id !== actor.credential_id) {
      throw serviceError('PERMISSION_DENIED', 'workflow belongs to another dashboard credential');
    }
    const baseline = sessionManager.get(workflow.session_id);
    if (actor.agent_kind === 'main' && typeof actor.agent_id === 'string' && baseline.owner !== actor.agent_id) {
      throw serviceError('PERMISSION_DENIED', 'workflow belongs to another main agent');
    }
    if (checkBaseline && baseline.revision !== workflow.baseline_revision) {
      throw serviceError('STALE_SESSION_REVISION', 'workflow baseline session changed');
    }
    return workflow;
  };
  const workflowAgent = (workflowId, actor) => {
    if (!actor || typeof actor.credential_id !== 'string' || !['operator', 'administrator'].includes(actor.role) ||
        typeof actor.agent_id !== 'string' || actor.agent_id.trim() === '') {
      throw serviceError('PERMISSION_DENIED', 'authenticated workflow agent identity is required');
    }
    const workflow = service.labOrchestrator.getWorkflow(workflowId);
    if (actor.role !== 'administrator' && workflow.integrator_id !== actor.credential_id) {
      throw serviceError('PERMISSION_DENIED', 'workflow belongs to another dashboard credential');
    }
    if (sessionManager.get(workflow.session_id).revision !== workflow.baseline_revision) {
      throw serviceError('STALE_SESSION_REVISION', 'workflow baseline session changed');
    }
    return workflow;
  };
  const workflowApi = {
    create({ workflow_id = randomUUID(), mode, session_id, baseline_revision }, actor) {
      if (!actor || typeof actor.credential_id !== 'string' || !['operator', 'administrator'].includes(actor.role)) {
        throw serviceError('PERMISSION_DENIED', 'operator role required for workflow coordination');
      }
      if (!['small', 'complex'].includes(mode)) throw serviceError('INVALID_INPUT', 'mode must be small or complex');
      if (typeof session_id !== 'string' || !session_id.trim()) throw serviceError('INVALID_INPUT', 'session_id is required');
      if (!Number.isSafeInteger(baseline_revision) || baseline_revision < 0) {
        throw serviceError('INVALID_INPUT', 'baseline_revision must be a nonnegative safe integer');
      }
      const baseline = sessionManager.get(session_id);
      if (!baseline.browser_backed || baseline.state !== 'ready') throw serviceError('BROWSER_SESSION_UNAVAILABLE', 'workflow baseline must be a ready managed browser session');
      if (baseline.revision !== baseline_revision) throw serviceError('STALE_SESSION_REVISION', 'workflow baseline session changed');
      if (typeof actor.agent_id === 'string' && baseline.owner !== actor.agent_id) throw serviceError('PERMISSION_DENIED', 'workflow baseline belongs to another agent');
      return service.labOrchestrator.createWorkflow({
        workflowId: workflow_id, mode, integratorId: actor.credential_id,
        sessionId: session_id, baselineRevision: baseline.revision,
      });
    },
    get(workflowId, actor) {
      workflowOwner(workflowId, actor);
      return service.labOrchestrator.getWorkflow(workflowId);
    },
    async addCandidate(workflowId, candidateId, actor, options, signal) {
      const workflow = workflowOwner(workflowId, actor);
      if (typeof actor.agent_id !== 'string' || actor.agent_id.trim() === '') throw serviceError('PERMISSION_DENIED', 'authenticated workflow agent identity is required');
      await service.labCandidates.candidateSessionId(workflow.session_id, candidateId, actor.credential_id, actor.role);
      if (signal?.aborted) throw serviceError('REQUEST_CANCELLED', 'workflow request canceled');
      return service.labOrchestrator.addCandidate(workflowId, { candidateId, agentId: actor.agent_id }, options);
    },
    startCandidateWork(workflowId, actor, options) {
      workflowOwner(workflowId, actor);
      return service.labOrchestrator.startCandidateWork(workflowId, options);
    },
    completeCandidate(workflowId, candidateId, evidence, actor, options) {
      const workflow = workflowAgent(workflowId, actor);
      const candidate = workflow.candidates.find(item => item.candidate_id === candidateId);
      if (!candidate || candidate.agent_id !== actor.agent_id) throw serviceError('PERMISSION_DENIED', 'only the assigned candidate agent can submit its work');
      return service.labOrchestrator.completeCandidate(workflowId, { candidateId, agentId: actor.agent_id, evidence }, options);
    },
    assignReviewer(workflowId, actor, options) {
      workflowOwner(workflowId, actor);
      if (actor.agent_kind !== 'sub' || typeof actor.agent_id !== 'string' || actor.agent_id.trim() === '') {
        throw serviceError('PERMISSION_DENIED', 'independent reviewer subagent identity is required');
      }
      return service.labOrchestrator.assignReviewer(workflowId, { reviewerId: actor.agent_id }, options);
    },
    review(workflowId, input, actor, options) {
      const workflow = workflowAgent(workflowId, actor);
      if (workflow.reviewer?.agent_id !== actor.agent_id) throw serviceError('PERMISSION_DENIED', 'only the assigned independent reviewer can submit a review');
      return service.labOrchestrator.reviewWorkflow(workflowId, { ...input, reviewerId: actor.agent_id }, options);
    },
    accept(workflowId, candidateId, actor, options) {
      workflowOwner(workflowId, actor);
      return service.labOrchestrator.acceptWorkflow(workflowId, {
        actorId: actor.credential_id, role: 'integrator', selectedCandidateId: candidateId,
      }, options);
    },
    async cancel(workflowId, actor, options) {
      const workflow = workflowOwner(workflowId, actor, { checkBaseline: false });
      let canceled = workflow;
      if (workflow.state === 'cancelled') {
        if (options?.expectedRevision !== undefined && options.expectedRevision !== workflow.revision) {
          throw serviceError('STALE_WORKFLOW_REVISION', 'workflow revision changed');
        }
      } else {
        canceled = service.labOrchestrator.cancelWorkflow(workflowId, {
          actorId: actor.credential_id, role: 'integrator',
        }, options);
      }
      service.clearCandidatePreviewSession(workflow.session_id);
      try {
        await service.labCandidates.closeForBaseline(workflow.session_id);
      } catch (error) {
        service.emitEvent('lab.workflow_action', `Workflow ${workflowId} cancel by agent ${actor.agent_id} revision ${canceled.revision} candidate cleanup failed`);
        throw error;
      }
      return canceled;
    },
  };
  workflowApi.execute = async (command, actor, signal) => {
    if (!command || typeof command !== 'object' || Array.isArray(command) ||
        !actor || typeof actor.credential_id !== 'string' ||
        !['operator', 'administrator'].includes(actor.role) ||
        typeof actor.agent_id !== 'string' || actor.agent_id.trim() === '' || actor.agent_id.length > 128 || !['main', 'sub'].includes(actor.agent_kind)) {
      throw serviceError('PERMISSION_DENIED', 'authenticated workflow command context is required');
    }
    if (signal?.aborted) throw serviceError('REQUEST_CANCELLED', 'workflow request canceled');
    const { action, workflow_id: workflowId, expected_revision: revision } = command;
    const options = revision === undefined ? {} : { expectedRevision: revision };
    const announce = operation => Promise.resolve(operation).then(record => {
      if (action !== 'get') {
        service.emitEvent('lab.workflow_action', `Workflow ${record.workflow_id} ${action} by agent ${actor.agent_id} revision ${record.revision}`);
      }
      return actor.agent_kind === 'sub' && ['add_candidate', 'complete_candidate'].includes(action)
        ? { ...record, candidates: record.candidates.filter(candidate => candidate.agent_id === actor.agent_id) }
        : record;
    });
    const requireMain = () => {
      if (actor.agent_kind !== 'main') throw serviceError('PERMISSION_DENIED', 'only the invoking agent can coordinate this workflow action');
    };
    const requireSub = () => {
      if (actor.agent_kind !== 'sub') throw serviceError('PERMISSION_DENIED', 'only an assigned subagent can submit candidate or review work');
    };
    switch (action) {
      case 'create':
        requireMain();
        return announce(workflowApi.create({
          workflow_id: randomUUID(), mode: command.mode,
          session_id: command.session_id, baseline_revision: command.baseline_revision,
        }, actor));
      case 'get':
        requireMain();
        return workflowApi.get(workflowId, actor);
      case 'add_candidate':
        requireSub();
        return announce(workflowApi.addCandidate(workflowId, command.candidate_id, actor, options, signal));
      case 'start_candidate_work':
        requireMain();
        return announce(workflowApi.startCandidateWork(workflowId, actor, options));
      case 'complete_candidate':
        requireSub();
        return announce(workflowApi.completeCandidate(workflowId, command.candidate_id, command.evidence, actor, options));
      case 'assign_reviewer':
        requireSub();
        return announce(workflowApi.assignReviewer(workflowId, actor, options));
      case 'review':
        requireSub();
        return announce(workflowApi.review(workflowId, {
          decision: command.decision, evidence: command.evidence,
          selectedCandidateId: command.selected_candidate_id, candidateIds: command.candidate_ids,
        }, actor, options));
      case 'accept':
        requireMain();
        return announce(workflowApi.accept(workflowId, command.selected_candidate_id, actor, options));
      case 'cancel':
        requireMain();
        return announce(workflowApi.cancel(workflowId, actor, options));
      default:
        throw serviceError('INVALID_INPUT', 'unsupported workflow action');
    }
  };

  const promotionApi = Object.freeze({
    async manifest(workflowId, candidateRevision, actor) {
      if (actor?.role !== 'operator' || actor.agent_kind !== 'main' || typeof actor.agent_id !== 'string' ||
          !actor.agent_id.trim() || actor.agent_id.length > 128 || /[\u0000-\u001f\u007f]/.test(actor.agent_id)) {
        throw serviceError('PERMISSION_DENIED', 'authorized main-agent operator identity required');
      }
      const workflow = workflowOwner(workflowId, actor);
      if (workflow.state !== 'accepted' || !workflow.accepted_candidate_id) throw serviceError('WORKFLOW_NOT_ACCEPTED', 'workflow has no accepted candidate');
      const manifest = await service.labCandidates.readManifest(
        workflow.session_id, workflow.accepted_candidate_id, actor.credential_id, actor.role, candidateRevision,
      );
      return { workflow_revision: workflow.revision, promotion_revision: service.labOrchestrator.getPromotion(workflowId).revision, manifest };
    },
    async propose(input, actor, signal) {
      if (actor?.role !== 'operator' || actor.agent_kind !== 'main' || typeof actor.agent_id !== 'string' ||
          !actor.agent_id.trim() || actor.agent_id.length > 128 || /[\u0000-\u001f\u007f]/.test(actor.agent_id)) {
        throw serviceError('PERMISSION_DENIED', 'authorized main-agent operator identity required');
      }
      if (signal?.aborted) throw serviceError('REQUEST_CANCELLED', 'promotion request canceled');
      if (typeof input.fingerprint_before !== 'string' || !/^[a-f0-9]{64}$/.test(input.fingerprint_before) ||
          typeof input.fingerprint_after !== 'string' || input.fingerprint_before !== input.fingerprint_after) {
        throw serviceError('WORKSPACE_DRIFT', 'workspace fingerprints differ');
      }
      const workflow = workflowOwner(input.workflow_id, actor);
      if (workflow.state !== 'accepted' || workflow.accepted_candidate_id !== input.candidate_id) {
        throw serviceError('WORKFLOW_NOT_ACCEPTED', 'workflow has no accepted candidate selected');
      }
      const expectedProposal = {
        actorId: actor.credential_id,
        role: actor.role,
        expectedWorkflowRevision: input.expected_workflow_revision,
        expectedPromotionRevision: input.expected_promotion_revision,
        candidateId: input.candidate_id,
        candidateRevision: input.expected_candidate_revision,
        manifestDigest: input.manifest_digest,
        workspaceFingerprint: input.fingerprint_after,
        idempotencyKey: input.idempotency_key,
      };
      if (service.labOrchestrator.getPromotion(input.workflow_id).records.some(record => record.idempotency_key === input.idempotency_key)) {
        return service.labOrchestrator.proposePromotion(input.workflow_id, expectedProposal);
      }
      const manifest = await service.labCandidates.readManifest(
        workflow.session_id, workflow.accepted_candidate_id, actor.credential_id, actor.role, input.expected_candidate_revision,
      );
      if (signal?.aborted) throw serviceError('REQUEST_CANCELLED', 'promotion request canceled');
      const manifestDigest = createHash('sha256').update(JSON.stringify(manifest)).digest('hex');
      if (manifestDigest !== input.manifest_digest) throw serviceError('STALE_CANDIDATE_REVISION', 'accepted candidate manifest changed');
      return service.labOrchestrator.proposePromotion(input.workflow_id, { ...expectedProposal, manifestDigest });
    },
  });
  Object.freeze(workflowApi);
  
  service.liveLab = Object.freeze({
    workflow: workflowApi,
  sessions: Object.freeze({
    async open({ projectId, targetUrl }, actor, signal) {
      if (!actor || actor.role !== 'operator' || actor.agent_kind !== 'main' ||
          typeof actor.agent_id !== 'string' || !actor.agent_id.trim()) {
        throw serviceError('PERMISSION_DENIED', 'main-agent operator identity required to open a session');
      }
      if (typeof projectId !== 'string' || !projectId.trim() || !isAbsolute(projectId)) {
        throw serviceError('INVALID_INPUT', 'project_id must be an absolute path from the OMP session');
      }
      if (typeof targetUrl !== 'string' || targetUrl.length > 2048) throw serviceError('INVALID_INPUT', 'target_url must be an HTTP(S) URL');
      let target;
      try {
        target = new URL(targetUrl);
      } catch {
        throw serviceError('INVALID_INPUT', 'target_url must be an HTTP(S) URL');
      }
      if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) {
        throw serviceError('INVALID_INPUT', 'target_url must be an HTTP(S) URL without embedded credentials');
      }
      const session = await openManagedBrowserSession({
        project_id: projectId,
        owner: actor.agent_id,
        allowed_origins: [target.origin],
        browser_engine: 'chromium',
        browser_open: { url: target.href },
      }, service, signal);
      return service.liveLab.sessions.get(session.session_id, actor);
    },
    async get(sessionId, actor) {
      if (!actor || actor.role !== 'operator' || actor.agent_kind !== 'main' ||
          typeof actor.agent_id !== 'string' || !actor.agent_id.trim()) {
        throw serviceError('PERMISSION_DENIED', 'main-agent operator identity required for session access');
      }
      const session = sessionManager.get(sessionId);
      if (session.owner !== actor.agent_id) throw serviceError('PERMISSION_DENIED', 'session belongs to another agent');
      const browserId = service.browserSessions.get(sessionId);
      if (!browserId) return {
        session_id: session.session_id, state: session.state, revision: session.revision,
        browser_backed: session.browser_backed, browser_engine: session.browser_engine,
      };
      const [summary, documentGeneration] = await Promise.all([
        browserSessionManager.inspect(browserId, 'summary'),
        browserSessionManager.documentGeneration(browserId),
      ]);
      const latest = sessionManager.get(sessionId);
      if (latest.revision !== session.revision) throw serviceError('STALE_SESSION_REVISION', 'session changed during inspection');
      return {
        session_id: latest.session_id, state: latest.state, revision: latest.revision,
        browser_backed: latest.browser_backed, browser_engine: latest.browser_engine,
        url: summary.url, document_generation: documentGeneration,
      };
    },
    async inspect(sessionId, expectedRevision, source, selector, actor, signal) {
      const session = sessionManager.get(sessionId);
      if (!actor || actor.role !== 'operator' || actor.agent_kind !== 'main' ||
          typeof actor.agent_id !== 'string' || !actor.agent_id.trim()) {
        throw serviceError('PERMISSION_DENIED', 'main-agent operator identity required for session inspection');
      }
      if (session.owner !== actor.agent_id) throw serviceError('PERMISSION_DENIED', 'session belongs to another agent');
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
        throw serviceError('INVALID_INPUT', 'expected_revision must be a nonnegative safe integer');
      }
      if (session.revision !== expectedRevision) throw serviceError('STALE_SESSION_REVISION', 'session revision changed');
      if (!session.browser_backed || session.state !== 'ready') throw serviceError('BROWSER_SESSION_UNAVAILABLE', 'session is not a ready browser session');
      if (!['summary', 'dom', 'css', 'a11y'].includes(source)) throw serviceError('INVALID_INPUT', 'source must be summary, dom, css or a11y');
      if (source === 'css' && (typeof selector !== 'string' || !selector.trim() || selector.length > 256)) {
        throw serviceError('INVALID_INPUT', 'selector is required for CSS inspection and must be at most 256 characters');
      }
      if (signal?.aborted || service.stopping) throw serviceError('REQUEST_ABORTED', 'session inspection was canceled');
      const browserId = service.browserSessions.get(sessionId);
      if (!browserId) throw serviceError('BROWSER_SESSION_UNAVAILABLE', 'browser session is unavailable');
      const inspection = await browserSessionManager.inspect(browserId, source, source === 'css' ? { selector } : {});
      if (signal?.aborted || service.stopping) throw serviceError('REQUEST_ABORTED', 'session inspection was canceled');
      const latest = sessionManager.get(sessionId);
      if (latest.revision !== expectedRevision || latest.state !== 'ready') {
        throw serviceError('STALE_SESSION_REVISION', 'session changed during inspection');
      }
      return { session_id: latest.session_id, state: latest.state, revision: latest.revision, document_generation: await browserSessionManager.documentGeneration(browserId), inspection };
    },
    async close(sessionId, expectedRevision, actor) {
      if (!actor || actor.role !== 'operator' || actor.agent_kind !== 'main' ||
          typeof actor.agent_id !== 'string' || !actor.agent_id.trim()) {
        throw serviceError('PERMISSION_DENIED', 'main-agent operator identity required to close a session');
      }
      const current = sessionManager.get(sessionId);
      if (current.owner !== actor.agent_id) throw serviceError('PERMISSION_DENIED', 'session belongs to another agent');
      const session = await closeManagedBrowserSession(sessionId, expectedRevision, service);
      return { session_id: session.session_id, state: session.state, revision: session.revision };
    },
  }),
    promotion: promotionApi,
    execute: async (command, principal, signal) => {
      if (command.operation === 'close') service.clearCandidatePreviewSession(command.session_id);
      return service.labCandidates.execute(command, principal, signal);
    },
  async executeForWorkflow(workflowId, command, actor, signal) {
    if (!actor || typeof actor.agent_id !== 'string' || !actor.agent_id.trim() || !['main', 'sub'].includes(actor.agent_kind)) {
      throw serviceError('PERMISSION_DENIED', 'verified OMP agent identity required for candidate operations');
    }
    const workflow = workflowOwner(workflowId, actor);
    if (signal?.aborted) throw serviceError('REQUEST_CANCELLED', 'candidate operation canceled');
    if (!command || typeof command !== 'object' || Array.isArray(command) ||
        !['fork', 'inspect', 'patch', 'undo', 'redo', 'reset', 'history'].includes(command.operation)) {
      throw serviceError('INVALID_INPUT', 'candidate operation is unsupported');
    }
    if (command.operation === 'fork') {
      if (actor.agent_kind !== 'main') throw serviceError('PERMISSION_DENIED', 'only the main agent can fork a candidate');
      if (workflow.state !== 'planning') throw serviceError('INVALID_WORKFLOW_TRANSITION', 'candidates can only be forked while planning');
    } else {
      const candidate = workflow.candidates.find(item => item.candidate_id === command.candidate_id);
      if (!candidate) throw serviceError('CANDIDATE_NOT_FOUND', 'candidate is not part of this workflow');
      const assignedCandidate = actor.agent_kind === 'sub' && candidate.agent_id === actor.agent_id;
      const assignedReviewer = actor.agent_kind === 'sub' && workflow.reviewer?.agent_id === actor.agent_id;
      const mutation = ['patch', 'undo', 'redo', 'reset'].includes(command.operation);
      if (mutation && (!assignedCandidate || workflow.state !== 'candidate_work')) {
        throw serviceError('PERMISSION_DENIED', 'only the assigned candidate subagent can refine this candidate');
      }
      if (!mutation && actor.agent_kind !== 'main' && !assignedCandidate && !assignedReviewer) {
        throw serviceError('PERMISSION_DENIED', 'candidate inspection requires an assigned candidate, reviewer or integrator');
      }
    }
    const result = await service.labCandidates.execute({
      ...command,
      session_id: workflow.session_id,
    }, { credential_id: actor.credential_id, role: actor.role }, signal);
    if (signal?.aborted) throw serviceError('REQUEST_CANCELLED', 'candidate operation canceled');
    return result;
  },
  async previewCandidate(workflowId, candidateId, actor, signal) {
    if (!actor || typeof actor.agent_id !== 'string' || !actor.agent_id.trim() || !['main', 'sub'].includes(actor.agent_kind)) {
      throw serviceError('PERMISSION_DENIED', 'verified OMP agent identity required for candidate preview');
    }
    const workflow = workflowOwner(workflowId, actor);
    const candidate = workflow.candidates.find(item => item.candidate_id === candidateId);
    if (!candidate) throw serviceError('CANDIDATE_NOT_FOUND', 'candidate is not part of this workflow');
    const assignedCandidate = actor.agent_kind === 'sub' && candidate.agent_id === actor.agent_id;
    const assignedReviewer = actor.agent_kind === 'sub' && workflow.reviewer?.agent_id === actor.agent_id;
    if (actor.agent_kind !== 'main' && !assignedCandidate && !assignedReviewer) {
      throw serviceError('PERMISSION_DENIED', 'candidate preview requires an assigned candidate, reviewer or integrator');
    }
    const identity = { sessionId: workflow.session_id, candidateId, credentialId: actor.credential_id, role: actor.role };
    await service.liveLab.grantCandidateFrame({ ...identity, enabled: true });
    try {
      const frame = await service.liveLab.captureCandidateFrame({ ...identity, signal });
      const png = Buffer.from(frame.png);
      return {
        session_id: workflow.session_id, candidate_id: candidateId, revision: frame.revision,
        document_generation: frame.document_generation, captured_at: frame.captured_at,
        preview: { mime_type: 'image/png', width: png.readUInt32BE(16), height: png.readUInt32BE(20), byte_length: png.length, sha256: createHash('sha256').update(png).digest('hex') },
      };
    } finally {
      await service.liveLab.grantCandidateFrame({ ...identity, enabled: false });
    }
  },
    async grantCandidateFrame({ sessionId, candidateId, credentialId, role, enabled }) {
      if (typeof enabled !== 'boolean' || !credentialId || !sessionId || !candidateId) throw serviceError('INVALID_INPUT', 'candidate frame consent identity is required');
      const key = JSON.stringify([credentialId, sessionId, candidateId]);
      if (!enabled) {
        service.candidatePreviewGrants.delete(key);
        for (const capture of service.candidatePreviewCaptures.values()) if (capture.grant_key === key) capture.controller.abort();
        return { session_id: sessionId, candidate_id: candidateId, enabled: false };
      }
      const candidateSessionId = await service.labCandidates.candidateSessionId(sessionId, candidateId, credentialId, role);
      service.candidatePreviewGrants.set(key, { credential_id: credentialId, session_id: sessionId, candidate_id: candidateId, candidate_session_id: candidateSessionId });
      return { session_id: sessionId, candidate_id: candidateId, enabled: true };
    },
    async captureCandidateFrame({ sessionId, candidateId, credentialId, role, signal }) {
      const grantKey = JSON.stringify([credentialId, sessionId, candidateId]);
      const captureKey = JSON.stringify([sessionId, candidateId]);
      const grant = service.candidatePreviewGrants.get(grantKey);
      if (!grant) throw serviceError('APPROVAL_REQUIRED', 'candidate frame consent is required');
      if (service.stopping || signal?.aborted) throw serviceError('REQUEST_ABORTED', 'candidate frame capture was canceled');
      if (service.candidatePreviewCaptures.has(captureKey)) throw serviceError('PREVIEW_CAPTURE_IN_PROGRESS', 'a candidate frame capture is already running');
      const now = Date.now();
      if (now - (service.candidatePreviewLastCapture.get(captureKey) ?? 0) < 250) throw serviceError('PREVIEW_RATE_LIMITED', 'candidate preview captures are limited to 4 per second');
      service.candidatePreviewLastCapture.set(captureKey, now);
      const controller = new AbortController();
      const abort = () => controller.abort();
      signal?.addEventListener('abort', abort, { once: true });
      const capture = { controller, session_id: sessionId, grant_key: grantKey };
      service.candidatePreviewCaptures.set(captureKey, capture);
      const operation = (async () => {
        try {
          const candidateSessionId = await service.labCandidates.candidateSessionId(sessionId, candidateId, credentialId, role);
          const candidate = sessionManager.get(candidateSessionId);
          if (candidate.state !== 'ready') throw serviceError('BROWSER_SESSION_UNAVAILABLE', 'candidate browser session is unavailable');
          const browserId = service.browserSessions.get(candidateSessionId);
          if (!browserId) throw serviceError('BROWSER_SESSION_UNAVAILABLE', 'candidate browser session is unavailable');
          const frame = await browserSessionManager.capturePreview(browserId, { signal: controller.signal });
          if (controller.signal.aborted || service.candidatePreviewGrants.get(grantKey) !== grant) throw serviceError('REQUEST_ABORTED', 'candidate frame capture was canceled');
          await service.labCandidates.candidateSessionId(sessionId, candidateId, credentialId, role);
          const latest = sessionManager.get(candidateSessionId);
          if (latest.state !== 'ready' || latest.revision !== candidate.revision) throw serviceError('STALE_SESSION_REVISION', 'candidate session changed during capture');
          return { ...frame, session_id: sessionId, candidate_id: candidateId, revision: latest.revision };
        } catch (error) {
          if (service.candidatePreviewGrants.get(grantKey) === grant) service.candidatePreviewGrants.delete(grantKey);
          throw error;
        } finally {
          signal?.removeEventListener('abort', abort);
          if (service.candidatePreviewCaptures.get(captureKey) === capture) service.candidatePreviewCaptures.delete(captureKey);
        }
      })();
      service.pendingCandidatePreviewCaptures.add(operation);
      try {
        return await operation;
      } finally {
        service.pendingCandidatePreviewCaptures.delete(operation);
      }
    },
  });
  const finishJob = ({ job, state, result }) => {
    try {
      const current = jobManager.get(job.job_id);
      if (current.state !== 'running' || current.revision !== job.revision) return;
      const finished = jobManager.finish(job.job_id, job.revision, state, result);
      store?.put('job', finished.job_id, finished);
      service.emitEvent('job.state', `Job ${finished.job_id} ${finished.state}`);
    } finally {
      service.pumpJobs();
    }
  };
  service.pumpJobs = () => {
    if (service.stopping) return;
    while (true) {
      const started = jobManager.startNext(executableJob);
      if (!started) return;
      store?.put('job', started.job_id, started);
      service.emitEvent('job.state', `Job ${started.job_id} ${started.state}`);
      try {
        executor.start(started, finishJob);
      } catch (error) {
        finishJob({
          job: started,
          state: 'failed',
          result: {
            status: 'failed',
            exit_code: null,
            signal: null,
            report: null,
            stdout_tail: '',
            stderr_tail: '',
            error: { code: error.code ?? 'RUNNER_SPAWN_FAILED', message: String(error.message).slice(0, 256) },
          },
        });
      }
    }
  };
  service.applySettings = ({ max_concurrent_jobs: maxRunning, retention_days: days }) => {
    jobManager.setMaxRunning(maxRunning);
    retentionDays = days;
    pruneRecords(retentionDays);
    service.pumpJobs();
  };
  browserSessionManager.on?.('failed', browserSessionId => {
    const sessionId = [...service.browserSessions].find(([, id]) => id === browserSessionId)?.[0];
    if (!sessionId) return;
    service.clearLivePreviewSession(sessionId);
    service.browserSessions.delete(sessionId);
    try {
      const current = sessionManager.get(sessionId);
      if (!['starting', 'ready', 'busy'].includes(current.state)) return;
      const failed = sessionManager.transition(sessionId, current.revision, 'failed');
      store?.put('session', sessionId, failed);
    } catch {}
  });
  const server = http.createServer((req, res) => {
    void handleRequest(req, res, service).catch(error => {
      if (res.destroyed || res.writableEnded) return;
      const status = errorStatus(error);
      const code = status === 500 ? 'INTERNAL_ERROR' : error.code;
      json(res, status, errorBody(code, String(error.message).slice(0, 256)));
    });
  });
  await new Promise((resolve, reject) => {
    const onError = error => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.listen(port, host, onListening);
  });
  service.pumpJobs();
  const address = server.address();
  const boundPort = typeof address === 'object' && address ? address.port : port;
  const urlHost = host === '::1' ? `[${host}]` : host;
  const retentionTimer = setInterval(() => pruneRecords(retentionDays), 86400000);
  retentionTimer.unref();
  let stopPromise;
  const stop = () => {
    if (!stopPromise) {
      service.stopping = true;
      clearInterval(retentionTimer);
      stopPromise = (async () => {
        for (const controller of service.activeBrowserOpens) controller.abort();
        service.browserActions.clear();
        for (const sessionId of service.browserSessions.keys()) {
          service.clearLivePreviewSession(sessionId);
          service.clearCandidatePreviewSession(sessionId);
        }
        await service.labCandidates.closeAllGroups();
        const activeJobIds = await executor.stop();
        for (const jobId of activeJobIds) {
          try {
            const current = jobManager.get(jobId);
            if (current.state !== 'running') continue;
            const canceled = jobManager.cancel(jobId, current.revision, 'service_stop');
            store?.put('job', canceled.job_id, canceled);
          } catch {}
        }
        await Promise.allSettled([...service.pendingBrowserActions, ...service.pendingBrowserOpens, ...service.pendingLivePreviewCaptures, ...service.pendingCandidatePreviewCaptures]);
        try {
          await browserSessionManager.closeAll();
        } finally {
          try {
            await closeServer(server);
          } finally {
            store?.close();
          }
        }
      })();
    }
    return stopPromise;
  };
  return { server, url: `http://${urlHost}:${boundPort}`, stop, applySettings: service.applySettings, livePreview: service.livePreview, liveLab: service.liveLab };
}
