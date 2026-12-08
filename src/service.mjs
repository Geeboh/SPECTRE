import { randomUUID, timingSafeEqual } from 'node:crypto';
import { statSync } from 'node:fs';
import http from 'node:http';
import { isAbsolute } from 'node:path';
import { createCapabilityReport, createCommandResult } from './contracts.mjs';
import { JobExecutor } from './job-executor.mjs';
import { JobManager } from './job-manager.mjs';
import { BrowserSessionManager } from './browser-session.mjs';
import { SessionManager } from './session-manager.mjs';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1']);
const MAX_URL_LENGTH = 2048;
const MAX_RESPONSE_BYTES = 64 * 1024;
export const SERVICE_VERSION = '3.0.0-preview.1';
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

async function runBrowserOpen(res, body, service, controller) {
  const abortOpen = () => {
    if (!res.writableEnded) controller.abort();
  };
  res.once('close', abortOpen);
  if (res.destroyed) controller.abort();

  let session;
  let browserSessionId;
  try {
    if (service.stopping || controller.signal.aborted) throw serviceError('REQUEST_ABORTED', 'browser session opening was canceled');
    const url = browserOpenUrl(body.browser_open);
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
      signal: controller.signal,
    });
    browserSessionId = browserSession.session_id;
    service.browserSessions.set(session.session_id, browserSessionId);
    if (controller.signal.aborted || service.stopping || res.destroyed) {
      throw serviceError('REQUEST_ABORTED', 'browser session opening was canceled');
    }
    const current = service.sessionManager.get(session.session_id);
    if (current.state !== 'starting') throw serviceError('BROWSER_DISCONNECTED', 'browser session became unavailable during startup');
    const ready = service.sessionManager.transition(session.session_id, current.revision, 'ready');
    const payload = { schema_version: '1.0', session: ready, truncated: false };
    const responseBody = JSON.stringify(payload);
    if (Buffer.byteLength(responseBody) > MAX_RESPONSE_BYTES) {
      throw serviceError('RESPONSE_TOO_LARGE', 'browser response exceeds the service limit');
    }
    service.store?.put('session', ready.session_id, ready);
    writeJsonBody(res, 201, responseBody);
    return true;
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
  } finally {
    res.off('close', abortOpen);
  }
}

async function openBrowserSession(res, body, service) {
  if (service.stopping) throw serviceError('REQUEST_ABORTED', 'service is stopping');
  const controller = new AbortController();
  service.activeBrowserOpens.add(controller);
  const operation = runBrowserOpen(res, body, service, controller);
  service.pendingBrowserOpens.add(operation);
  try {
    return await operation;
  } finally {
    service.pendingBrowserOpens.delete(operation);
    service.activeBrowserOpens.delete(controller);
  }
}


async function closeBrowserSession(req, res, sessionId, service) {
  const body = await readJson(req);
  const current = service.sessionManager.get(sessionId);
  if (!Number.isInteger(body.revision)) throw serviceError('INVALID_INPUT', 'revision must be an integer');
  if (body.revision !== current.revision) {
    throw serviceError('STALE_SESSION_REVISION', `session ${sessionId} revision is ${current.revision}`);
  }
  if (!current.browser_backed) throw serviceError('BROWSER_SESSION_UNAVAILABLE', 'session is not browser-backed');
  if (current.state === 'closed') return boundedJson(res, 200, { schema_version: '1.0', session: current, truncated: false });
  if (!['ready', 'failed'].includes(current.state)) throw serviceError('SESSION_CLOSED', 'browser session is not ready to close');

  let failure;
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
  return boundedJson(res, 200, { schema_version: '1.0', session: latest, truncated: false });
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
  if (error.code === 'APPROVAL_REQUIRED') return 403;
  if (error.code === 'ACTION_TIMEOUT') return 504;
  if (['INVALID_INPUT', 'INVALID_SESSION', 'INVALID_JOB', 'INVALID_JOB_TRANSITION', 'STALE_JOB_REVISION', 'UNTRUSTED_ORIGIN', 'UNSUPPORTED_CAPABILITY'].includes(error.code)) return 400;
  if (['JOB_NOT_FOUND', 'SESSION_NOT_FOUND'].includes(error.code)) return 404;
  if (['STALE_SESSION_REVISION', 'INVALID_SESSION_TRANSITION', 'SESSION_CLOSED', 'SESSION_BUSY', 'STALE_REFERENCE', 'CONTROL_NOT_ACTIONABLE', 'IDEMPOTENCY_KEY_CONFLICT', 'BROWSER_SESSION_UNAVAILABLE', 'REQUEST_ABORTED'].includes(error.code)) return 409;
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
      if (Object.hasOwn(body, 'browser_open')) return openBrowserSession(res, body, service);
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

export async function startService({ host = '127.0.0.1', port, capabilities, sessionManager = new SessionManager(), jobManager = new JobManager(), browserSessionManager = new BrowserSessionManager(), store, operatorToken, authorizeBrowserAction, onEvent, retentionDays = 30, jobExecutor, executorOptions = {} } = {}) {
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
  const retentionTimer = setInterval(() => pruneRecords(retentionDays), 86400000);
  retentionTimer.unref();
  browserSessionManager.on?.('failed', browserSessionId => {
    const sessionId = [...service.browserSessions].find(([, id]) => id === browserSessionId)?.[0];
    if (!sessionId) return;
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
  let stopPromise;
  const stop = () => {
    if (!stopPromise) {
      service.stopping = true;
      clearInterval(retentionTimer);
      stopPromise = (async () => {
        const activeJobIds = await executor.stop();
        for (const jobId of activeJobIds) {
          try {
            const current = jobManager.get(jobId);
            if (current.state !== 'running') continue;
            const canceled = jobManager.cancel(jobId, current.revision, 'service_stop');
            store?.put('job', canceled.job_id, canceled);
          } catch {}
        }
        for (const controller of service.activeBrowserOpens) controller.abort();
        service.browserActions.clear();
        await Promise.allSettled([...service.pendingBrowserActions, ...service.pendingBrowserOpens]);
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
  return { server, url: `http://${urlHost}:${boundPort}`, stop, applySettings: service.applySettings };
}
