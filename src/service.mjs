import http from 'node:http';
import { createCapabilityReport, createCommandResult } from './contracts.mjs';
import { JobManager } from './job-manager.mjs';
import { BrowserSessionManager } from './browser-session.mjs';
import { SessionManager } from './session-manager.mjs';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1']);
const MAX_URL_LENGTH = 2048;
const MAX_RESPONSE_BYTES = 64 * 1024;
export const SERVICE_VERSION = '0.1.0';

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
    discovery = await service.browserSessionManager.discoverControls(browserSessionId, { limit: body.limit });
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

function errorStatus(error) {
  if (error.code === 'BODY_TOO_LARGE') return 413;
  if (['INVALID_INPUT', 'INVALID_SESSION', 'INVALID_JOB', 'INVALID_JOB_TRANSITION', 'STALE_JOB_REVISION', 'UNTRUSTED_ORIGIN', 'UNSUPPORTED_CAPABILITY'].includes(error.code)) return 400;
  if (['JOB_NOT_FOUND', 'SESSION_NOT_FOUND'].includes(error.code)) return 404;
  if (['STALE_SESSION_REVISION', 'INVALID_SESSION_TRANSITION', 'SESSION_CLOSED', 'BROWSER_SESSION_UNAVAILABLE', 'REQUEST_ABORTED'].includes(error.code)) return 409;
  if (['BROWSER_LAUNCH_FAILED', 'BROWSER_CLOSE_FAILED', 'BROWSER_DISCONNECTED', 'RESPONSE_TOO_LARGE'].includes(error.code)) return 502;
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
  if (pathname === '/v1/health') {
    if (req.method !== 'GET') return json(res, 405, errorBody('METHOD_NOT_ALLOWED', 'only GET is supported'));
    return json(res, 200, { schema_version: '1.0', status: 'ok', service: 'spectre', version: SERVICE_VERSION });
  }
  if (pathname === '/v1/capabilities') {
    if (req.method !== 'GET') return json(res, 405, errorBody('METHOD_NOT_ALLOWED', 'only GET is supported'));
    return json(res, 200, capabilityReport);
  }
  const runMatch = pathname.match(/^\/v1\/runs\/([^/]+)(?:\/cancel)?$/);
  if (pathname === '/v1/runs' && req.method === 'POST') {
    const body = await readJson(req);
    const job = jobManager.submit({ projectId: body.project_id, type: body.type ?? 'playwright_test', payload: { profile: body.profile ?? 'quick', engine: body.engine ?? 'chromium' } });
    store?.put('job', job.job_id, job);
    const result = createCommandResult({
      runId: job.job_id,
      operation: 'test',
      operationStatus: 'queued',
      validation: { status: 'inconclusive', complete_report: false, executed: 0, passed: 0, failed: 0, skipped: 0, flaky: 0, selected_scope: body.profile ?? 'quick', engine: body.engine ?? 'chromium' },
      backend: 'spectre-service',
      engineVersion: SERVICE_VERSION,
    });
    return json(res, 202, { ...result, job_id: job.job_id });
  }
  if (runMatch) {
    const jobId = decodeURIComponent(runMatch[1]);
    if (req.method === 'GET' && !pathname.endsWith('/cancel')) return json(res, 200, jobManager.get(jobId));
    if (req.method === 'POST' && pathname.endsWith('/cancel')) {
      const body = await readJson(req);
      const canceled = jobManager.cancel(jobId, body.revision, body.reason ?? 'user');
      store?.put('job', canceled.job_id, canceled);
      return json(res, 200, canceled);
    }
    return json(res, 405, errorBody('METHOD_NOT_ALLOWED', 'run supports GET and POST cancel'));
  }
  const browserControlsMatch = pathname.match(/^\/v1\/sessions\/([^/]+)\/browser\/controls\/discover$/);
  if (browserControlsMatch) {
    if (req.method !== 'POST') return json(res, 405, errorBody('METHOD_NOT_ALLOWED', 'browser control discovery supports POST'));
    return discoverBrowserControls(req, res, browserControlsMatch[1], service);
  }
  const browserCloseMatch = pathname.match(/^\/v1\/sessions\/([^/]+)\/browser\/close$/);
  if (browserCloseMatch) {
    if (req.method !== 'POST') return json(res, 405, errorBody('METHOD_NOT_ALLOWED', 'browser close supports POST'));
    return closeBrowserSession(req, res, browserCloseMatch[1], service);
  }
  if (pathname === '/v1/sessions') {
    if (req.method === 'GET') {
      const sessions = sessionManager.list();
      return json(res, 200, { schema_version: '1.0', sessions: sessions.slice(0, 64), truncated: sessions.length > 64 });
    }
    if (req.method === 'POST') {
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
      return json(res, 201, session);
    }
    return json(res, 405, errorBody('METHOD_NOT_ALLOWED', 'only GET and POST are supported'));
  }
  return json(res, 404, errorBody('NOT_FOUND', 'route not found'));
}

export async function startService({ host = '127.0.0.1', port, capabilities, sessionManager = new SessionManager(), jobManager = new JobManager(), browserSessionManager = new BrowserSessionManager(), store } = {}) {
  if (!LOOPBACK_HOSTS.has(host)) throw new Error('service host must be loopback');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('service port must be an integer from 0 to 65535');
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
  const service = {
    sessionManager,
    jobManager,
    browserSessionManager,
    browserSessions: new Map(),
    activeBrowserOpens: new Set(),
    pendingBrowserOpens: new Set(),
    capabilityReport,
    store,
    stopping: false,
  };
  browserSessionManager.on?.('failed', browserSessionId => {
    const sessionId = [...service.browserSessions].find(([, id]) => id === browserSessionId)?.[0];
    if (!sessionId) return;
    service.browserSessions.delete(sessionId);
    try {
      const current = sessionManager.get(sessionId);
      if (!['starting', 'ready'].includes(current.state)) return;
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
  const address = server.address();
  const boundPort = typeof address === 'object' && address ? address.port : port;
  const urlHost = host === '::1' ? `[${host}]` : host;
  let stopPromise;
  const stop = () => {
    if (!stopPromise) {
      service.stopping = true;
      stopPromise = (async () => {
        for (const controller of service.activeBrowserOpens) controller.abort();
        await Promise.allSettled([...service.pendingBrowserOpens]);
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
  return { server, url: `http://${urlHost}:${boundPort}`, stop };
}
