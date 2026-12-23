import http from 'node:http';
import https from 'node:https';
import { createConnection } from 'node:net';
import { chmod, link, lstat, mkdir, realpath, unlink } from 'node:fs/promises';
import { randomBytes, randomUUID } from 'node:crypto';
import { dirname, isAbsolute } from 'node:path';
import { networkInterfaces } from 'node:os';
import { DEFAULT_DASHBOARD_PORT, credentialForDashboardHash, credentialForDashboardToken, isAllowedDashboardHost, isPrivateIpv4, validateDashboardCredentials } from './dashboard-auth.mjs';
import { DASHBOARD_HTML } from './dashboard-ui.mjs';

const MAX_LAB_BODY_BYTES = 64 * 1024;

export function discoverLanHost() {
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal && isPrivateIpv4(entry.address)) return entry.address;
    }
  }
  throw new Error('no private IPv4 interface is available');
}
function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'cache-control': 'no-store', 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let bytes = 0;
    let oversized = false;
    const chunks = [];
    req.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > MAX_LAB_BODY_BYTES) {
        oversized = true;
        chunks.length = 0;
      } else if (!oversized) {
        chunks.push(chunk);
      }
    });
    req.once('aborted', () => reject(Object.assign(new Error('request body was aborted'), { code: 'REQUEST_ABORTED' })));
    req.once('error', reject);
    req.once('end', () => {
      if (oversized) return reject(Object.assign(new Error('request body exceeds 64 KiB'), { code: 'BODY_TOO_LARGE' }));
      if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) return reject(Object.assign(new Error('content type must be application/json'), { code: 'INVALID_INPUT' }));
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('request body must be a JSON object');
        resolve(value);
      } catch (error) {
        reject(Object.assign(new Error(error.message), { code: 'INVALID_INPUT' }));
      }
    });
  });
}
function workflowErrorStatus(error) {
  if (error.code === 'BODY_TOO_LARGE' || error.code === 'RESPONSE_TOO_LARGE') return error.code === 'BODY_TOO_LARGE' ? 413 : 502;
  if (error.code === 'PERMISSION_DENIED') return 403;
  if (error.code === 'INVALID_INPUT') return 400;
  if (['REQUEST_ABORTED', 'REQUEST_CANCELLED'].includes(error.code)) return 409;
  if (['WORKFLOW_NOT_FOUND', 'CANDIDATE_NOT_FOUND', 'SESSION_NOT_FOUND'].includes(error.code)) return 404;
  if (['BROWSER_SESSION_UNAVAILABLE', 'STALE_WORKFLOW_REVISION', 'STALE_PROMOTION_REVISION', 'STALE_CANDIDATE_REVISION', 'IDEMPOTENCY_KEY_CONFLICT', 'WORKSPACE_DRIFT', 'WORKFLOW_NOT_ACCEPTED', 'WORKFLOW_CONFLICT', 'WORKFLOW_EXISTS', 'WORKFLOW_TERMINAL', 'INVALID_WORKFLOW_TRANSITION', 'CANDIDATE_CONFLICT', 'CANDIDATE_LIMIT', 'CANDIDATE_EXISTS', 'CANDIDATES_REQUIRED', 'REVIEWER_NOT_INDEPENDENT', 'REVIEWER_ALREADY_ASSIGNED', 'INVALID_CANDIDATE', 'REPAIR_LIMIT', 'REVIEWER_GATE_REQUIRED', 'CANDIDATE_SELECTION_MISMATCH', 'STALE_SESSION_REVISION'].includes(error.code)) return 409;
  return 500;
}
function isLoopbackAddress(address) {
  return address === '::1' || address?.startsWith('127.') || address?.startsWith('::ffff:127.');
}
const workflowFields = {
  create: ['mode', 'session_id', 'baseline_revision'],
  add_candidate: ['workflow_id', 'expected_revision', 'candidate_id'],
  start_candidate_work: ['workflow_id', 'expected_revision'],
  complete_candidate: ['workflow_id', 'expected_revision', 'candidate_id', 'evidence'],
  review: ['workflow_id', 'expected_revision', 'decision', 'evidence', 'selected_candidate_id', 'candidate_ids'],
  assign_reviewer: ['workflow_id', 'expected_revision'],
  accept: ['workflow_id', 'expected_revision', 'selected_candidate_id'],
  cancel: ['workflow_id', 'expected_revision'],
  get: ['workflow_id'],
};
const workflowRoles = {
  create: 'main', add_candidate: 'sub', start_candidate_work: 'main',
  complete_candidate: 'sub', assign_reviewer: 'sub', review: 'sub',
  accept: 'main', cancel: 'main', get: 'main',
};
function labErrorStatus(error) {
  if (error.code === 'BODY_TOO_LARGE') return 413;
  if (error.code === 'PERMISSION_DENIED') return 403;
  if (error.code === 'CANDIDATE_NOT_FOUND') return 404;
  if (error.code === 'INVALID_INPUT') return 400;
  if (['STALE_SESSION_REVISION', 'STALE_CANDIDATE_REVISION', 'STALE_DOCUMENT_GENERATION', 'CANDIDATE_CONFLICT', 'NO_HISTORY', 'IDEMPOTENCY_KEY_CONFLICT', 'BROWSER_SESSION_UNAVAILABLE', 'PINNED_VIEWPORT'].includes(error.code)) return 409;
  if (['BROWSER_DISCONNECTED', 'BROWSER_ACTION_FAILED', 'RESPONSE_TOO_LARGE'].includes(error.code)) return 502;
  return 500;
}

function nativeLabContext(req, credentials) {
  const hash = req.headers['x-spectre-dashboard-hash'];
  const credential = credentialForDashboardHash(credentials, hash);
  if (!credential || credential.role !== 'operator') {
    return { error: { status: 401, code: 'AUTH_REQUIRED', message: 'operator credential required' } };
  }
  const agentId = req.headers['x-spectre-agent-id'];
  const agentKind = req.headers['x-spectre-agent-kind'];
  if (typeof agentId !== 'string' || agentId.length > 128 || !agentId.trim() ||
      /[\u0000-\u001f\u007f]/.test(agentId) || !['main', 'sub'].includes(agentKind)) {
    return { error: { status: 400, code: 'INVALID_AGENT', message: 'valid trusted agent headers required' } };
  }
  return {
    hash,
    credential,
    actor: { credential_id: credential.credential_id, role: credential.role, agent_id: agentId, agent_kind: agentKind },
  };
}

function requiredFields(command, fields, action) {
  const missing = fields.filter(field => command[field] === undefined ||
    (typeof command[field] === 'string' && !command[field].trim()));
  if (missing.length) throw Object.assign(new Error(`${action} requires ${missing.join(', ')}`), { code: 'INVALID_INPUT' });
}

function nativeLabErrorStatus(error) {
  if (error.code === 'BODY_TOO_LARGE') return 413;
  if (['PERMISSION_DENIED', 'UNTRUSTED_ORIGIN'].includes(error.code)) return 403;
  if (['SESSION_NOT_FOUND', 'CANDIDATE_NOT_FOUND', 'WORKFLOW_NOT_FOUND'].includes(error.code)) return 404;
  if (error.code === 'INVALID_INPUT') return 400;
  if ([
    'REQUEST_ABORTED', 'REQUEST_CANCELLED', 'STALE_SESSION_REVISION', 'STALE_CANDIDATE_REVISION',
    'STALE_DOCUMENT_GENERATION', 'IDEMPOTENCY_KEY_CONFLICT', 'BROWSER_SESSION_UNAVAILABLE',
    'CANDIDATE_CONFLICT', 'CANDIDATE_LIMIT', 'CANDIDATE_EXISTS', 'CANDIDATES_REQUIRED',
    'INVALID_WORKFLOW_TRANSITION', 'WORKFLOW_TERMINAL', 'NO_HISTORY', 'PINNED_VIEWPORT',
  ].includes(error.code)) return 409;
  if (['BROWSER_DISCONNECTED', 'BROWSER_ACTION_FAILED', 'RESPONSE_TOO_LARGE'].includes(error.code)) return 502;
  return 500;
}

const workflowRequiredFields = {
  create: ['mode', 'session_id', 'baseline_revision'],
  add_candidate: ['workflow_id', 'expected_revision', 'candidate_id'],
  start_candidate_work: ['workflow_id', 'expected_revision'],
  complete_candidate: ['workflow_id', 'expected_revision', 'candidate_id', 'evidence'],
  assign_reviewer: ['workflow_id', 'expected_revision'],
  review: ['workflow_id', 'expected_revision', 'decision', 'evidence'],
  accept: ['workflow_id', 'expected_revision', 'selected_candidate_id'],
  cancel: ['workflow_id', 'expected_revision'],
  get: ['workflow_id'],
};
function closeServer(server) {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}
export async function quarantineStalePromotionSocket({ directory, socketPath }) {
  if (typeof process.getuid !== 'function' || typeof directory !== 'string' || typeof socketPath !== 'string' ||
      !isAbsolute(directory) || !isAbsolute(socketPath) || dirname(socketPath) !== directory) {
    throw new Error('promotion socket path cannot be verified; refusing cleanup');
  }
  const directoryInfo = await lstat(directory);
  if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink() || await realpath(directory) !== directory || directoryInfo.uid !== process.getuid() || (directoryInfo.mode & 0o077)) throw new Error('promotion runtime directory must be an owner-only directory owned by this user');
  let socketInfo;
  try { socketInfo = await lstat(socketPath); } catch (error) {
    if (error.code === 'ENOENT') return { status: 'not_present' };
    throw error;
  }
  if (!socketInfo.isSocket() || socketInfo.uid !== process.getuid() || (socketInfo.mode & 0o077)) {
    throw new Error('promotion socket path is occupied by an unsafe resource');
  }
  const active = await new Promise((resolve, reject) => {
    const client = createConnection(socketPath);
    let settled = false;
    const finish = (error, connected) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.destroy();
      if (error) reject(error);
      else resolve(connected);
    };
    const timer = setTimeout(() => finish(new Error('promotion socket liveness could not be verified; refusing cleanup')), 1000);
    client.once('connect', () => finish(null, true));
    client.once('error', error => {
      if (error.code === 'ECONNREFUSED' || error.code === 'ENOENT') finish(null, false);
      else finish(error);
    });
  });
  if (active) throw new Error('promotion socket path is already active');
  const quarantinePath = `${socketPath}.stale-${randomBytes(8).toString('hex')}`;
  await link(socketPath, quarantinePath);
  const quarantineInfo = await lstat(quarantinePath);
  if (!quarantineInfo.isSocket() || quarantineInfo.uid !== process.getuid() ||
      quarantineInfo.dev !== socketInfo.dev || quarantineInfo.ino !== socketInfo.ino) {
    throw new Error('promotion socket quarantine could not be verified; refusing removal');
  }
  let current;
  try { current = await lstat(socketPath); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (current && (!current.isSocket() || current.uid !== process.getuid() ||
      current.dev !== socketInfo.dev || current.ino !== socketInfo.ino)) {
    throw new Error('promotion socket changed during quarantine; refusing removal');
  }
  if (current) await unlink(socketPath);
  return {
    status: 'quarantined',
    quarantine_path: quarantinePath,
    device: String(quarantineInfo.dev),
    inode: String(quarantineInfo.ino),
    uid: quarantineInfo.uid,
    mode: (quarantineInfo.mode & 0o777).toString(8),
  };
}

async function startPromotionIpc({ directory, socketPath, credentials, liveLab }) {
  if (!directory || !socketPath || !liveLab?.promotion || typeof liveLab.promotion.manifest !== 'function' ||
      typeof liveLab.promotion.propose !== 'function' || typeof process.getuid !== 'function') {
    throw new Error('promotion IPC configuration is unavailable');
  }
  const socketName = socketPath.slice(directory.length + 1);
  if (socketPath.slice(0, directory.length + 1) !== `${directory}/` || !socketName || socketName.includes('/') || socketName === '.' || socketName === '..') {
    throw new Error('promotion socket must be a direct child of its runtime directory');
  }
  try {
    await mkdir(directory, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const directoryInfo = await lstat(directory);
  if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink() || directoryInfo.uid !== process.getuid() || (directoryInfo.mode & 0o077)) {
    throw new Error('promotion runtime directory must be an owner-only directory owned by this user');
  }
  await quarantineStalePromotionSocket({ directory, socketPath });
  const server = http.createServer((req, res) => {
    const reply = (status, payload) => {
      const body = JSON.stringify(payload);
      if (Buffer.byteLength(body) > MAX_LAB_BODY_BYTES) return json(res, 502, { error: { code: 'RESPONSE_TOO_LARGE', message: 'promotion response exceeds 64 KiB' } });
      res.writeHead(status, { 'cache-control': 'no-store', 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
      res.end(body);
    };
    if (req.method !== 'POST' || !['/v1/promotion/manifest', '/v1/promotion/commit'].includes(new URL(req.url ?? '/', 'http://localhost').pathname)) {
      return reply(404, { error: { code: 'NOT_FOUND', message: 'promotion IPC route not found' } });
    }
    const credential = credentialForDashboardHash(credentials, req.headers['x-spectre-dashboard-hash']);
    const agentId = req.headers['x-spectre-agent-id'];
    const agentKind = req.headers['x-spectre-agent-kind'];
    if (!credential || credential.role !== 'operator' || typeof agentId !== 'string' ||
        !agentId.trim() || agentId.length > 128 || /[\u0000-\u001f\u007f]/.test(agentId) || agentKind !== 'main') {
      return reply(403, { error: { code: 'PERMISSION_DENIED', message: 'authorized main-agent operator required' } });
    }
    const controller = new AbortController();
    const cancel = () => { if (!res.writableEnded) controller.abort(); };
    req.once('aborted', cancel);
    res.once('close', cancel);
    void readJsonBody(req).then(command => {
      const actor = { credential_id: credential.credential_id, role: credential.role, agent_id: agentId, agent_kind: agentKind };
      if (controller.signal.aborted) throw Object.assign(new Error('promotion request canceled'), { code: 'REQUEST_CANCELLED' });
      if (req.url === '/v1/promotion/manifest') {
        if (Object.keys(command).some(key => !['workflow_id', 'expected_candidate_revision'].includes(key)) ||
            typeof command.workflow_id !== 'string' || !Number.isSafeInteger(command.expected_candidate_revision) || command.expected_candidate_revision < 0) {
          throw Object.assign(new Error('invalid manifest request'), { code: 'INVALID_INPUT' });
        }
        return liveLab.promotion.manifest(command.workflow_id, command.expected_candidate_revision, actor);
      }
      const fields = ['workflow_id', 'candidate_id', 'expected_workflow_revision', 'expected_promotion_revision', 'expected_candidate_revision', 'manifest_digest', 'fingerprint_before', 'fingerprint_after', 'idempotency_key'];
      if (Object.keys(command).some(key => !fields.includes(key)) || fields.some(key => !Object.hasOwn(command, key)) ||
          !['workflow_id', 'candidate_id', 'idempotency_key'].every(key => typeof command[key] === 'string' && command[key].length <= 128) ||
          !['expected_workflow_revision', 'expected_promotion_revision', 'expected_candidate_revision'].every(key => Number.isSafeInteger(command[key]) && command[key] >= 0) ||
          !/^[a-f0-9]{64}$/.test(command.manifest_digest) ||
          !/^[a-f0-9]{64}$/.test(command.fingerprint_before) || !/^[a-f0-9]{64}$/.test(command.fingerprint_after)) {
        throw Object.assign(new Error('invalid promotion commit'), { code: 'INVALID_INPUT' });
      }
      if (command.fingerprint_before !== command.fingerprint_after) {
        throw Object.assign(new Error('workspace fingerprints differ'), { code: 'WORKSPACE_DRIFT' });
      }
      return liveLab.promotion.propose({
        workflow_id: command.workflow_id,
        candidate_id: command.candidate_id,
        expected_workflow_revision: command.expected_workflow_revision,
        expected_promotion_revision: command.expected_promotion_revision,
        expected_candidate_revision: command.expected_candidate_revision,
        manifest_digest: command.manifest_digest,
        fingerprint_before: command.fingerprint_before,
        fingerprint_after: command.fingerprint_after,
        idempotency_key: command.idempotency_key,
      }, actor, controller.signal);
    }).then(result => {
      if (!controller.signal.aborted && !res.destroyed) reply(200, result);
    }).catch(error => {
      if (!controller.signal.aborted && !res.destroyed) reply(workflowErrorStatus(error), { error: { code: error.code ?? 'INTERNAL_ERROR', message: String(error.message).slice(0, 256) } });
    });
  });
  await new Promise((resolve, reject) => {
    const onError = error => { server.off('listening', onListening); reject(error); };
    const onListening = () => { server.off('error', onError); resolve(); };
    server.once('error', onError);
    server.listen(socketPath, onListening);
  });
  let ownedIdentity;
  try {
    const boundInfo = await lstat(socketPath);
    if (!boundInfo.isSocket() || boundInfo.uid !== process.getuid()) throw new Error('promotion socket ownership is unsafe');
    ownedIdentity = { dev: boundInfo.dev, ino: boundInfo.ino };
    await chmod(socketPath, 0o600);
    const socketInfo = await lstat(socketPath);
    if (!socketInfo.isSocket() || socketInfo.uid !== process.getuid() || (socketInfo.mode & 0o077) ||
        socketInfo.dev !== ownedIdentity.dev || socketInfo.ino !== ownedIdentity.ino) throw new Error('promotion socket permissions are unsafe');
    return {
      server,
      stop: async () => {
        await closeServer(server);
        try {
          const current = await lstat(socketPath);
          if (current.isSocket() && current.uid === process.getuid() && current.dev === ownedIdentity.dev && current.ino === ownedIdentity.ino) await unlink(socketPath);
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
      },
    };
  } catch (error) {
    await closeServer(server).catch(() => {});
    if (ownedIdentity) {
      try {
        const current = await lstat(socketPath);
        if (current.isSocket() && current.uid === process.getuid() && current.dev === ownedIdentity.dev && current.ino === ownedIdentity.ino) await unlink(socketPath);
      } catch {}
    }
    throw error;
  }
}
function previewErrorStatus(error) {
  if (error.code === 'PERMISSION_DENIED' || error.code === 'APPROVAL_REQUIRED') return 403;
  if (error.code === 'SESSION_NOT_FOUND') return 404;
  if (error.code === 'ACTION_TIMEOUT') return 504;
  if (error.code === 'CANDIDATE_NOT_FOUND') return 404;
  if (['BROWSER_DISCONNECTED', 'BROWSER_ACTION_FAILED', 'RESPONSE_TOO_LARGE'].includes(error.code)) return 502;
  if (['INVALID_INPUT'].includes(error.code)) return 400;
  if (['BROWSER_SESSION_UNAVAILABLE', 'PREVIEW_CAPTURE_IN_PROGRESS', 'REQUEST_ABORTED', 'SESSION_BUSY', 'SESSION_CLOSED', 'STALE_SESSION_REVISION', 'STALE_DOCUMENT_GENERATION'].includes(error.code)) return 409;
  return 500;
}

function principalFor(req, credentials) {
  const value = req.headers.authorization;
  const prefix = 'Bearer ';
  if (typeof value !== 'string' || !value.startsWith(prefix)) return null;
  return credentialForDashboardToken(credentials, value.slice(prefix.length));
}
function validateDashboardTls(tls) {
  if (tls === undefined) return;
  if (!tls || typeof tls !== 'object' || Array.isArray(tls) ||
      ![tls.key, tls.cert].every(value => Buffer.isBuffer(value) || typeof value === 'string')) {
    throw new Error('dashboard TLS requires string or Buffer key and cert');
  }
}

export async function startDashboard({ host = '127.0.0.1', port = DEFAULT_DASHBOARD_PORT, credentials, overview, sessionManager, jobManager, store, sessions, runs, evidence, settings = {}, onSettingsChange, livePreview, liveLab, lifecycle, tls, promotionRuntimePaths } = {}) {
  if (!isAllowedDashboardHost(host)) throw new Error('dashboard host must be loopback or a private IPv4 interface');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('dashboard port must be an integer from 0 to 65535');
  validateDashboardCredentials(credentials);
  if (!isLoopbackAddress(host) && tls === undefined) throw new Error('dashboard TLS is required for non-loopback binds');
  if (onSettingsChange !== undefined && typeof onSettingsChange !== 'function') throw new Error('onSettingsChange must be a function');
  if (lifecycle !== undefined && typeof lifecycle !== 'function') throw new Error('lifecycle must be a function');
  const overviewProvider = overview ?? (() => ({ sessions: store ? store.list('session') : sessions ? sessions() : sessionManager?.list() ?? [], jobs: store ? store.list('job') : runs ? runs() : jobManager?.list() ?? [] }));
  const sessionProvider = sessions ?? (() => store ? store.list('session') : sessionManager?.list() ?? []);
  const runProvider = runs ?? (() => store ? store.list('job') : jobManager?.list() ?? []);
  const evidenceProvider = evidence ?? (() => null);
  const dashboardSettings = { theme: 'system', retention_days: 30, max_concurrent_jobs: 1, ...settings };
  const uiNonce = randomBytes(18).toString('base64');
  const events = [];
  const clients = new Set();
  const activeNativeRequests = new Set();
  let stopping = false;
  let nextEventId = 1;
  const publishEvent = ({ type, summary }) => {
    const event = { id: String(nextEventId++), type: String(type).slice(0, 64), summary: String(summary).slice(0, 4096) };
    events.push(event);
    if (events.length > 128) events.shift();
    const payload = `id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify({ id: event.id, summary: event.summary })}\n\n`;
    for (const client of clients) client.write(payload);
    return event;
  };
  const requestHandler = (req, res) => {
    const requestUrl = new URL(`${tls === undefined ? 'http' : 'https'}://${host}:${server.address()?.port ?? port}`);
    if (req.headers.host?.toLowerCase() !== requestUrl.host.toLowerCase()) {
      return json(res, 421, { schema_version: '1.0', error: { code: 'MISDIRECTED_REQUEST', message: 'Host does not match dashboard address' }, truncated: false });
    }
    if (req.method !== 'GET' && req.headers.origin !== undefined && req.headers.origin !== requestUrl.origin) {
      return json(res, 403, { schema_version: '1.0', error: { code: 'ORIGIN_FORBIDDEN', message: 'origin does not match dashboard origin' }, truncated: false });
    }
    const pathname = new URL(req.url ?? '/', requestUrl).pathname;
    if (pathname === '/v1/lab/workflows') {
      if (req.method !== 'POST') {
        res.setHeader('allow', 'POST');
        return json(res, 405, { schema_version: '1.0', error: { code: 'METHOD_NOT_ALLOWED', message: 'workflow bridge accepts POST' }, truncated: false });
      }
      if (!['127.0.0.1', '::1'].includes(host) || !isLoopbackAddress(req.socket.remoteAddress)) {
        return json(res, 403, { schema_version: '1.0', error: { code: 'LOOPBACK_REQUIRED', message: 'workflow bridge requires a loopback dashboard' }, truncated: false });
      }
      const hash = req.headers['x-spectre-dashboard-hash'];
      const credential = credentialForDashboardHash(credentials, hash);
      const agentId = req.headers['x-spectre-agent-id'];
      const agentKind = req.headers['x-spectre-agent-kind'];
      if (!credential || credential.role !== 'operator') {
        return json(res, 401, { schema_version: '1.0', error: { code: 'AUTH_REQUIRED', message: 'operator workflow credential required' }, truncated: false });
      }
      if (typeof agentId !== 'string' || agentId.length > 128 || !agentId.trim() || /[\u0000-\u001f\u007f]/.test(agentId) || !['main', 'sub'].includes(agentKind)) {
        return json(res, 400, { schema_version: '1.0', error: { code: 'INVALID_AGENT', message: 'valid trusted agent headers required' }, truncated: false });
      }
      if (!liveLab?.workflow || typeof liveLab.workflow.execute !== 'function') {
        return json(res, 503, { schema_version: '1.0', error: { code: 'LIVE_LAB_UNAVAILABLE', message: 'workflow bridge is unavailable' }, truncated: false });
      }
      const controller = new AbortController();
      const cancel = () => controller.abort();
      req.once('aborted', cancel);
      res.once('close', () => { cancel(); req.socket.off('close', cancel); });
      req.socket.once('close', cancel);
      void readJsonBody(req).then(command => {
        if (!Object.hasOwn(workflowFields, command.action)) throw Object.assign(new Error('unsupported workflow action'), { code: 'INVALID_INPUT' });
        if (Object.keys(command).some(key => !['action', ...workflowFields[command.action]].includes(key))) {
          throw Object.assign(new Error('unsupported workflow command field'), { code: 'INVALID_INPUT' });
        }
        requiredFields(command, workflowRequiredFields[command.action], `workflow ${command.action}`);
        if (command.action === 'review') {
          if (command.decision === 'approve') requiredFields(command, ['selected_candidate_id'], 'review approve');
          else if (command.decision === 'request_changes') requiredFields(command, ['candidate_ids'], 'review request_changes');
          else throw Object.assign(new Error('review decision must be approve or request_changes'), { code: 'INVALID_INPUT' });
        }
        const requiredRole = workflowRoles[command.action];
        if (requiredRole !== 'any' && requiredRole !== agentKind) {
          throw Object.assign(new Error(`${requiredRole} agent required for workflow action`), { code: 'PERMISSION_DENIED' });
        }
        const actor = { credential_id: credential.credential_id, role: credential.role, agent_id: agentId, agent_kind: agentKind };
        if (controller.signal.aborted) throw Object.assign(new Error('workflow request canceled'), { code: 'REQUEST_CANCELLED' });
        return liveLab.workflow.execute(command, actor, controller.signal);
      }).then(result => {
        if (controller.signal.aborted || res.destroyed || res.writableEnded) return;
        const payload = JSON.stringify(result);
        if (Buffer.byteLength(payload) > MAX_LAB_BODY_BYTES) return json(res, 502, { schema_version: '1.0', error: { code: 'RESPONSE_TOO_LARGE', message: 'workflow response exceeds 64 KiB' }, truncated: false });
        res.writeHead(200, { 'cache-control': 'no-store', 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload) });
        res.end(payload);
      }).catch(error => {
        if (controller.signal.aborted || res.destroyed || res.writableEnded) return;
        const message = String(error.message).replaceAll(hash, '[redacted]').replace(/sha256:[0-9a-f]{64}/g, '[redacted]').slice(0, 256);
        json(res, workflowErrorStatus(error), { schema_version: '1.0', error: { code: error.code ?? 'INTERNAL_ERROR', message }, truncated: false });
      });
      return;
    }
    if (pathname === '/v1/lab/native') {
      if (stopping) return json(res, 503, { schema_version: '1.0', error: { code: 'DASHBOARD_STOPPING', message: 'dashboard is stopping' }, truncated: false });
      if (req.method !== 'POST') {
        res.setHeader('allow', 'POST');
        return json(res, 405, { schema_version: '1.0', error: { code: 'METHOD_NOT_ALLOWED', message: 'native Live Lab bridge accepts POST' }, truncated: false });
      }
      if (!['127.0.0.1', '::1'].includes(host) || !isLoopbackAddress(req.socket.remoteAddress)) {
        return json(res, 403, { schema_version: '1.0', error: { code: 'LOOPBACK_REQUIRED', message: 'native Live Lab bridge requires a loopback dashboard' }, truncated: false });
      }
      const context = nativeLabContext(req, credentials);
      if (context.error) return json(res, context.error.status, { schema_version: '1.0', error: { code: context.error.code, message: context.error.message }, truncated: false });
      if (!liveLab?.sessions || typeof liveLab.sessions.open !== 'function' ||
          typeof liveLab.executeForWorkflow !== 'function' || typeof liveLab.previewCandidate !== 'function') {
        return json(res, 503, { schema_version: '1.0', error: { code: 'LIVE_LAB_UNAVAILABLE', message: 'native Live Lab operations are unavailable' }, truncated: false });
      }
      const controller = new AbortController();
      const cancel = () => controller.abort();
      let finishNativeRequest;
      const nativeRequest = { controller, response: res, done: new Promise(resolve => { finishNativeRequest = resolve; }) };
      activeNativeRequests.add(nativeRequest);
      req.once('aborted', cancel);
      res.once('close', cancel);
      req.socket.once('close', cancel);
      void readJsonBody(req).then(command => {
        if (!command || typeof command !== 'object' || Array.isArray(command) || typeof command.type !== 'string') {
          throw Object.assign(new Error('native Live Lab command type is required'), { code: 'INVALID_INPUT' });
        }
        const fields = {
          session_open: ['project_id', 'target_url'],
          session_get: ['session_id'],
          session_inspect: ['session_id', 'expected_revision', 'source'],
          session_close: ['session_id', 'expected_revision'],
          candidate_action: ['workflow_id', 'operation', 'session_revision', 'candidate_revision', 'document_generation'],
          candidate_preview: ['workflow_id', 'candidate_id'],
        }[command.type];
        if (!fields) throw Object.assign(new Error('native Live Lab command type is unsupported'), { code: 'INVALID_INPUT' });
        const allowed = new Set(['type', ...fields, ...(command.type === 'session_inspect' ? ['selector'] : []),
          ...(command.type === 'candidate_action' ? ['candidate_id', 'idempotency_key', 'input'] : [])]);
        if (Object.keys(command).some(key => !allowed.has(key))) {
          throw Object.assign(new Error('native Live Lab command contains unsupported fields'), { code: 'INVALID_INPUT' });
        }
        requiredFields(command, fields.filter(field => !['session_revision', 'candidate_revision', 'document_generation'].includes(field)), command.type);
        if (command.type.startsWith('session_') && context.actor.agent_kind !== 'main') {
          throw Object.assign(new Error('managed session operations require the main agent'), { code: 'PERMISSION_DENIED' });
        }
        if (command.type === 'session_open') {
          return liveLab.sessions.open({ projectId: command.project_id, targetUrl: command.target_url }, context.actor, controller.signal);
        }
        if (command.type === 'session_get') return liveLab.sessions.get(command.session_id, context.actor);
        if (command.type === 'session_inspect') {
          if (!Number.isSafeInteger(command.expected_revision) || command.expected_revision < 0) {
            throw Object.assign(new Error('session_inspect requires a nonnegative expected_revision'), { code: 'INVALID_INPUT' });
          }
          if (command.type === 'session_inspect' && command.source === 'css') requiredFields(command, ['selector'], command.type);
          return liveLab.sessions.inspect(command.session_id, command.expected_revision, command.source, command.selector, context.actor, controller.signal);
        }
        if (command.type === 'session_close') {
          if (!Number.isSafeInteger(command.expected_revision) || command.expected_revision < 0) {
            throw Object.assign(new Error('session_close requires a nonnegative expected_revision'), { code: 'INVALID_INPUT' });
          }
          return liveLab.sessions.close(command.session_id, command.expected_revision, context.actor);
        }
        if (command.type === 'candidate_preview') {
          return liveLab.previewCandidate(command.workflow_id, command.candidate_id, context.actor, controller.signal);
        }
        if (!Number.isSafeInteger(command.session_revision) || command.session_revision < 0 ||
            !Number.isSafeInteger(command.candidate_revision) || command.candidate_revision < 0 ||
            !Number.isSafeInteger(command.document_generation) || command.document_generation < 0) {
          throw Object.assign(new Error('candidate_action requires nonnegative session_revision, candidate_revision and document_generation'), { code: 'INVALID_INPUT' });
        }
        requiredFields(command, ['candidate_id'], 'candidate_action');
        if (['fork', 'patch', 'undo', 'redo', 'reset'].includes(command.operation) &&
            (typeof command.idempotency_key !== 'string' || !command.idempotency_key.trim())) {
          throw Object.assign(new Error(`${command.operation} requires idempotency_key`), { code: 'INVALID_INPUT' });
        }
        const labCommand = {
          schema_version: '1.0',
          request_id: randomUUID(),
          operation: command.operation,
          ...(command.candidate_id !== undefined ? { candidate_id: command.candidate_id } : {}),
          expected: {
            session_revision: command.session_revision,
            candidate_revision: command.candidate_revision,
            document_generation: command.document_generation,
          },
          ...(command.idempotency_key !== undefined ? { idempotency_key: command.idempotency_key } : {}),
          input: command.input ?? {},
        };
        return liveLab.executeForWorkflow(command.workflow_id, labCommand, context.actor, controller.signal);
      }).then(result => {
        if (controller.signal.aborted || res.destroyed || res.writableEnded) return;
        const payload = JSON.stringify(result);
        if (Buffer.byteLength(payload) > MAX_LAB_BODY_BYTES) return json(res, 502, { schema_version: '1.0', error: { code: 'RESPONSE_TOO_LARGE', message: 'native Live Lab response exceeds 64 KiB' }, truncated: false });
        res.writeHead(200, { 'cache-control': 'no-store', 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload) });
        res.end(payload);
      }).catch(error => {
        if (controller.signal.aborted || res.destroyed || res.writableEnded) return;
        const message = String(error.message).replaceAll(context.hash, '[redacted]').replace(/sha256:[0-9a-f]{64}/g, '[redacted]').slice(0, 256);
        json(res, nativeLabErrorStatus(error), { schema_version: '1.0', error: { code: error.code ?? 'INTERNAL_ERROR', message }, truncated: false });
      }).finally(() => {
        req.off('aborted', cancel);
        res.off('close', cancel);
        req.socket.off('close', cancel);
        activeNativeRequests.delete(nativeRequest);
        finishNativeRequest();
      });
      return;
    }
    const principal = pathname === '/' ? null : principalFor(req, credentials);
    if (pathname !== '/' && !principal) {
      res.writeHead(401, { 'cache-control': 'no-store', 'content-type': 'application/json; charset=utf-8', 'www-authenticate': 'Bearer' });
      return res.end(JSON.stringify({ schema_version: '1.0', error: { code: 'AUTH_REQUIRED', message: 'authentication required' }, truncated: false }));
    }
    if (pathname === '/') {
      const dashboardHtml = DASHBOARD_HTML.replaceAll('__SPECTRE_NONCE__', uiNonce);
      res.writeHead(200, { 'cache-control': 'no-store', 'content-type': 'text/html; charset=utf-8', 'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${uiNonce}'; connect-src 'self'; img-src blob:`, 'content-length': Buffer.byteLength(dashboardHtml) });
      return res.end(dashboardHtml);
    }
    if (pathname === '/v1/me') return json(res, 200, { schema_version: '1.0', ...principal });
    if (pathname === '/v1/overview') {
      const snapshot = overviewProvider() ?? {};
      const sessions = Array.isArray(snapshot.sessions) ? snapshot.sessions.slice(0, 64).map(session => ({ session_id: session.session_id, state: session.state, revision: session.revision })) : [];
      const jobs = Array.isArray(snapshot.jobs) ? snapshot.jobs.slice(0, 64).map(job => ({ job_id: job.job_id, state: job.state, revision: job.revision })) : [];
      return json(res, 200, { schema_version: '1.0', sessions, jobs, truncated: (snapshot.sessions?.length ?? 0) > 64 || (snapshot.jobs?.length ?? 0) > 64 });
    }
    if (pathname === '/v1/lifecycle' || pathname === '/v1/lifecycle/diagnostics') {
      if (req.method !== 'GET') {
        res.setHeader('allow', 'GET');
        return json(res, 405, { schema_version: '1.0', error: { code: 'METHOD_NOT_ALLOWED', message: 'lifecycle status accepts GET' }, truncated: false });
      }
      if (!['operator', 'administrator'].includes(principal.role)) {
        return json(res, 403, { schema_version: '1.0', error: { code: 'PERMISSION_DENIED', message: 'operator authorization required' }, truncated: false });
      }
      if (typeof lifecycle !== 'function') return json(res, 503, { schema_version: '1.0', error: { code: 'LIFECYCLE_UNAVAILABLE', message: 'lifecycle inspection is unavailable' }, truncated: false });
      void Promise.resolve().then(() => lifecycle()).then(snapshot => {
        const body = pathname.endsWith('/diagnostics')
          ? { schema_version: '1.0', ...snapshot.diagnostics }
          : {
            ...snapshot,
            active_sessions: (overviewProvider()?.sessions ?? []).slice(0, 64).map(({ session_id, state, revision }) => ({ session_id, state, revision })),
            active_jobs: (overviewProvider()?.jobs ?? []).slice(0, 64).map(({ job_id, state, revision }) => ({ job_id, state, revision })),
          };
        const payload = JSON.stringify(body);
        if (Buffer.byteLength(payload) > 1024 * 1024) return json(res, 413, { schema_version: '1.0', error: { code: 'RESPONSE_TOO_LARGE', message: 'lifecycle response exceeds 1 MiB' }, truncated: false });
        if (pathname.endsWith('/diagnostics')) {
          res.writeHead(200, { 'cache-control': 'no-store', 'content-type': 'application/json; charset=utf-8', 'content-disposition': 'attachment; filename=\"spectre-diagnostics.json\"', 'content-length': Buffer.byteLength(payload) });
          res.end(payload);
          return;
        }
        return json(res, 200, body);
      }).catch(() => {
        if (!res.destroyed && !res.writableEnded) json(res, 503, { schema_version: '1.0', error: { code: 'LIFECYCLE_UNAVAILABLE', message: 'lifecycle inspection failed' }, truncated: false });
      });
      return;
    }
    const previewMatch = pathname.match(/^\/v1\/sessions\/([^/]+)\/live-preview(\/(?:frame|selection))?$/);
    if (previewMatch) {
      const action = previewMatch[2] ?? '';
      const frame = action === '/frame';
      const selection = action === '/selection';
      const sessionId = decodeURIComponent(previewMatch[1]);
      if ((frame || selection) ? req.method !== 'GET' : !['PUT', 'DELETE'].includes(req.method)) {
        res.setHeader('allow', (frame || selection) ? 'GET' : 'PUT, DELETE');
        return json(res, 405, { schema_version: '1.0', error: { code: 'METHOD_NOT_ALLOWED', message: 'unsupported live preview method' }, truncated: false });
      }
      if (req.headers.origin !== undefined && req.headers.origin !== requestUrl.origin) {
        return json(res, 403, { schema_version: '1.0', error: { code: 'ORIGIN_FORBIDDEN', message: 'origin does not match dashboard origin' }, truncated: false });
      }
      if (!livePreview) return json(res, 503, { schema_version: '1.0', error: { code: 'LIVE_PREVIEW_UNAVAILABLE', message: 'live preview is unavailable' }, truncated: false });
      const identity = { sessionId, credentialId: principal.credential_id, role: principal.role };
      if (selection) {
        const selector = new URL(req.url ?? '/', requestUrl).searchParams.get('selector');
        if (!selector || selector.length > 256) return json(res, 400, { schema_version: '1.0', error: { code: 'INVALID_INPUT', message: 'target selector must be 1 to 256 characters' }, truncated: false });
        if (typeof livePreview.select !== 'function') return json(res, 503, { schema_version: '1.0', error: { code: 'LIVE_PREVIEW_UNAVAILABLE', message: 'target selection is unavailable' }, truncated: false });
        void livePreview.select({ ...identity, selector }).then(result => json(res, 200, { schema_version: '1.0', ...result, truncated: false })).catch(error => {
          if (!res.destroyed && !res.writableEnded) json(res, previewErrorStatus(error), { schema_version: '1.0', error: { code: error.code ?? 'INTERNAL_ERROR', message: String(error.message).slice(0, 256) }, truncated: false });
        });
        return;
      }
      if (!frame) {
        void livePreview.grant({ ...identity, enabled: req.method === 'PUT' }).then(result => json(res, 200, { schema_version: '1.0', ...result, truncated: false })).catch(error => {
          if (!res.destroyed && !res.writableEnded) json(res, previewErrorStatus(error), { schema_version: '1.0', error: { code: error.code ?? 'INTERNAL_ERROR', message: String(error.message).slice(0, 256) }, truncated: false });
        });
        return;
      }
      const controller = new AbortController();
      const cancel = () => { if (!res.writableEnded) controller.abort(); };
      req.once('aborted', cancel);
      res.once('close', cancel);
      void livePreview.capture({ ...identity, signal: controller.signal }).then(result => {
        if (controller.signal.aborted || res.destroyed) return;
        res.writeHead(200, {
          'cache-control': 'no-store',
          'content-type': 'image/png',
          'content-length': result.png.length,
          'x-spectre-captured-at': result.captured_at,
          'x-spectre-session-revision': String(result.revision),
          'x-spectre-document-generation': String(result.document_generation),
        });
        res.end(result.png);
      }).catch(error => {
        if (!res.destroyed && !res.writableEnded) json(res, previewErrorStatus(error), { schema_version: '1.0', error: { code: error.code ?? 'INTERNAL_ERROR', message: String(error.message).slice(0, 256) }, truncated: false });
      });
      return;
    }
    const candidatePreviewMatch = pathname.match(/^\/v1\/sessions\/([^/]+)\/candidates\/([^/]+)\/(frame|consent)$/);
    if (candidatePreviewMatch) {
      const [, rawSessionId, rawCandidateId, action] = candidatePreviewMatch;
      const sessionId = decodeURIComponent(rawSessionId);
      const candidateId = decodeURIComponent(rawCandidateId);
      const identity = { sessionId, candidateId, credentialId: principal.credential_id, role: principal.role };
      if (!liveLab || typeof liveLab.grantCandidateFrame !== 'function') return json(res, 503, { schema_version: '1.0', error: { code: 'LIVE_LAB_UNAVAILABLE', message: 'candidate frames are unavailable' }, truncated: false });
      if (action === 'consent') {
        if (!['PUT', 'DELETE'].includes(req.method)) return json(res, 405, { schema_version: '1.0', error: { code: 'METHOD_NOT_ALLOWED', message: 'candidate consent accepts PUT or DELETE' }, truncated: false });
        void liveLab.grantCandidateFrame({ ...identity, enabled: req.method === 'PUT' }).then(result => json(res, 200, { schema_version: '1.0', ...result, truncated: false })).catch(error => {
          if (!res.destroyed && !res.writableEnded) json(res, previewErrorStatus(error), { schema_version: '1.0', error: { code: error.code ?? 'INTERNAL_ERROR', message: String(error.message).slice(0, 256) }, truncated: false });
        });
        return;
      }
      if (req.method !== 'GET') return json(res, 405, { schema_version: '1.0', error: { code: 'METHOD_NOT_ALLOWED', message: 'candidate frame accepts GET' }, truncated: false });
      const controller = new AbortController();
      const cancel = () => { if (!res.writableEnded) controller.abort(); };
      req.once('aborted', cancel);
      res.once('close', cancel);
      void liveLab.captureCandidateFrame({ ...identity, signal: controller.signal }).then(result => {
        if (controller.signal.aborted || res.destroyed) return;
        res.writeHead(200, { 'cache-control': 'no-store', 'content-type': 'image/png', 'content-length': result.png.length, 'x-spectre-captured-at': result.captured_at, 'x-spectre-session-revision': String(result.revision), 'x-spectre-document-generation': String(result.document_generation), 'x-spectre-candidate-id': candidateId });
        res.end(result.png);
      }).catch(error => {
        if (!res.destroyed && !res.writableEnded) json(res, previewErrorStatus(error), { schema_version: '1.0', error: { code: error.code ?? 'INTERNAL_ERROR', message: String(error.message).slice(0, 256) }, truncated: false });
      });
      return;
    }
    if (pathname === '/v1/lab') {
      if (req.method !== 'POST') {
        res.setHeader('allow', 'POST');
        return json(res, 405, { schema_version: '1.0', error: { code: 'METHOD_NOT_ALLOWED', message: 'Live Lab accepts POST' }, truncated: false });
      }
      if (!liveLab || typeof liveLab.execute !== 'function') return json(res, 503, { schema_version: '1.0', error: { code: 'LIVE_LAB_UNAVAILABLE', message: 'Live Lab is unavailable' }, truncated: false });
      void readJsonBody(req).then(command => liveLab.execute(command, principal)).then(result => {
        if (res.destroyed || res.writableEnded) return;
        const payload = JSON.stringify(result);
        if (Buffer.byteLength(payload) > MAX_LAB_BODY_BYTES) return json(res, 502, { schema_version: '1.0', error: { code: 'RESPONSE_TOO_LARGE', message: 'Live Lab response exceeds 64 KiB' }, truncated: false });
        res.writeHead(200, { 'cache-control': 'no-store', 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload) });
        res.end(payload);
      }).catch(error => {
        if (!res.destroyed && !res.writableEnded) json(res, labErrorStatus(error), { schema_version: '1.0', error: { code: error.code ?? 'INTERNAL_ERROR', message: String(error.message).slice(0, 256) }, truncated: false });
      });
      return;
    }
    const sessionMatch = pathname.match(/^\/v1\/sessions\/([^/]+)$/);
    if (sessionMatch && req.method === 'GET') {
      const session = sessionProvider().find(item => item.session_id === decodeURIComponent(sessionMatch[1]));
      return session ? json(res, 200, { ...session, source: 'metadata' }) : json(res, 404, { schema_version: '1.0', error: { code: 'SESSION_NOT_FOUND', message: 'session not found' }, truncated: false });
    }
    const runMatch = pathname.match(/^\/v1\/runs\/([^/]+)$/);
    if (runMatch && req.method === 'GET') {
      const run = runProvider().find(item => (item.run_id ?? item.job_id) === decodeURIComponent(runMatch[1]));
      return run ? json(res, 200, run) : json(res, 404, { schema_version: '1.0', error: { code: 'RUN_NOT_FOUND', message: 'run not found' }, truncated: false });
    }
    const evidenceMatch = pathname.match(/^\/v1\/evidence\/([^/]+)$/);
    if (evidenceMatch && req.method === 'GET') {
      const item = evidenceProvider(decodeURIComponent(evidenceMatch[1]));
      return item ? json(res, 200, item) : json(res, 404, { schema_version: '1.0', error: { code: 'EVIDENCE_NOT_FOUND', message: 'evidence not found' }, truncated: false });
    }
    if (pathname === '/v1/settings') {
      if (req.method === 'GET') return json(res, 200, { schema_version: '1.0', ...dashboardSettings });
      if (req.method !== 'PATCH') {
        res.setHeader('allow', 'GET, PATCH');
        return json(res, 405, { schema_version: '1.0', error: { code: 'METHOD_NOT_ALLOWED', message: 'settings accepts GET and PATCH' }, truncated: false });
      }
      if (principal.role !== 'administrator') return json(res, 403, { schema_version: '1.0', error: { code: 'PERMISSION_DENIED', message: 'administrator role required' }, truncated: false });
      let body = '';
      req.on('data', chunk => { body += chunk; if (Buffer.byteLength(body) > 64 * 1024) req.destroy(); });
      req.on('end', () => {
        try {
          const patch = JSON.parse(body);
          for (const [key, value] of Object.entries(patch)) {
            if (!['theme', 'retention_days', 'max_concurrent_jobs', 'browser_engine'].includes(key)) throw new Error(`unsupported setting ${key}`);
            if (key === 'theme' || key === 'browser_engine') {
              if (typeof value !== 'string' || value.length > 64) throw new Error(`invalid ${key}`);
            } else if (!Number.isInteger(value) || value < 1 || value > (key === 'retention_days' ? 3650 : 32)) throw new Error(`invalid ${key}`);
          }
          onSettingsChange?.({ ...dashboardSettings, ...patch });
          Object.assign(dashboardSettings, patch);
          publishEvent({ type: 'settings.changed', summary: 'dashboard settings updated' });
          json(res, 200, { schema_version: '1.0', ...dashboardSettings });
        } catch (error) {
          json(res, 400, { schema_version: '1.0', error: { code: 'INVALID_INPUT', message: String(error.message).slice(0, 256) }, truncated: false });
        }
      });
      return;
    }
    if (pathname === '/v1/events') {
      const cursor = Number(new URL(req.url ?? '/', requestUrl).searchParams.get('cursor') ?? 0);
      if (!Number.isInteger(cursor) || cursor < 0) return json(res, 400, { schema_version: '1.0', error: { code: 'INVALID_CURSOR', message: 'cursor must be a non-negative integer' }, truncated: false });
      res.writeHead(200, { 'cache-control': 'no-store', 'content-type': 'text/event-stream; charset=utf-8', connection: 'keep-alive', 'x-accel-buffering': 'no' });
      clients.add(res);
      res.on('close', () => clients.delete(res));
      for (const event of events) if (Number(event.id) > cursor) res.write(`id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify({ id: event.id, summary: event.summary })}\n\n`);
      return;
    }
    if (pathname === '/v1/health') return json(res, 200, { schema_version: '1.0', status: 'ok', service: 'spectre-dashboard', host, port: server.address()?.port ?? port, auth: 'bearer' });
    if (pathname === '/v1/admin') {
      if (principal.role !== 'administrator') return json(res, 403, { schema_version: '1.0', error: { code: 'PERMISSION_DENIED', message: 'administrator role required' }, truncated: false });
      return json(res, 200, { schema_version: '1.0', status: 'ok', role: principal.role });
    }
    return json(res, 404, { schema_version: '1.0', error: { code: 'NOT_FOUND', message: 'route not found' }, truncated: false });
  };
  const server = tls === undefined ? http.createServer(requestHandler) : https.createServer({ key: tls.key, cert: tls.cert }, requestHandler);
  await new Promise((resolve, reject) => {
    const onError = error => { server.off('listening', onListening); reject(error); };
    const onListening = () => { server.off('error', onError); resolve(); };
    server.once('error', onError);
    server.listen(port, host, onListening);
  });
  let promotionIpc;
  try {
    if (promotionRuntimePaths) promotionIpc = await startPromotionIpc({ ...promotionRuntimePaths, credentials, liveLab });
  } catch (error) {
    await closeServer(server).catch(() => {});
    throw error;
  }
  const address = server.address();
  const boundPort = typeof address === 'object' && address ? address.port : port;
  const stop = async () => {
    stopping = true;
    const pending = [...activeNativeRequests];
    for (const request of pending) {
      request.controller.abort();
      if (!request.response.destroyed && !request.response.writableEnded) {
        json(request.response, 409, { schema_version: '1.0', error: { code: 'REQUEST_ABORTED', message: 'dashboard shutdown canceled the native Live Lab request' }, truncated: false });
      }
    }
    await Promise.allSettled(pending.map(request => request.done));
    try {
      await closeServer(server);
    } finally {
      await promotionIpc?.stop();
    }
  };
  return { host, port: boundPort, url: `${tls === undefined ? 'http' : 'https'}://${host}:${boundPort}`, publishEvent, stop };
}
