import http from 'node:http';
import { createCapabilityReport, createCommandResult } from './contracts.mjs';
import { JobManager } from './job-manager.mjs';
import { SessionManager } from './session-manager.mjs';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1']);
const MAX_URL_LENGTH = 2048;
export const SERVICE_VERSION = '0.1.0';

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function errorBody(code, message) {
  return { schema_version: '1.0', error: { code, message }, truncated: false };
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

async function handleRequest(req, res, sessionManager, jobManager, capabilityReport, store) {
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
  if (pathname === '/v1/sessions') {
    if (req.method === 'GET') {
      const sessions = sessionManager.list();
      return json(res, 200, { schema_version: '1.0', sessions: sessions.slice(0, 64), truncated: sessions.length > 64 });
    }
    if (req.method === 'POST') {
      const body = await readJson(req);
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

export async function startService({ host = '127.0.0.1', port, capabilities, sessionManager = new SessionManager(), jobManager = new JobManager(), store } = {}) {
  if (!LOOPBACK_HOSTS.has(host)) throw new Error('service host must be loopback');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('service port must be an integer from 0 to 65535');
  if (store) {
    for (const session of store.list('session')) sessionManager.restore(session);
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
  const server = http.createServer((req, res) => {
    void handleRequest(req, res, sessionManager, jobManager, capabilityReport, store).catch(error => {
      const status = error.code === 'BODY_TOO_LARGE' ? 413 : ['INVALID_INPUT', 'INVALID_SESSION', 'INVALID_JOB', 'STALE_JOB_REVISION', 'INVALID_JOB_TRANSITION'].includes(error.code) ? 400 : error.code === 'JOB_NOT_FOUND' ? 404 : 500;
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
  const stop = async () => {
    await closeServer(server);
    store?.close();
  };
  return { server, url: `http://${urlHost}:${boundPort}`, stop };
}
