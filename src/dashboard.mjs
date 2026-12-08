import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { networkInterfaces } from 'node:os';

const DEFAULT_PORT = 4173;
const ROLES = new Set(['viewer', 'operator', 'administrator']);
const DASHBOARD_HTML = '<!doctype html><html><head><meta charset="utf-8"><title>SPECTRE dashboard</title></head><body><main><h1>SPECTRE dashboard</h1><p>Authenticated local visibility is ready.</p></main></body></html>';

function isPrivateIpv4(address) {
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  return parts[0] === 127 || parts[0] === 10 || (parts[0] === 192 && parts[1] === 168) || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31);
}

export function discoverLanHost() {
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal && isPrivateIpv4(entry.address)) return entry.address;
    }
  }
  throw new Error('no private IPv4 interface is available');
}

function validHost(host) {
  return host === '127.0.0.1' || isPrivateIpv4(host);
}

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'cache-control': 'no-store', 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}

function closeServer(server) {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

function authorized(req, token) {
  const value = req.headers.authorization;
  const prefix = 'Bearer ';
  if (typeof value !== 'string' || !value.startsWith(prefix)) return false;
  const actual = Buffer.from(value.slice(prefix.length));
  const expected = Buffer.from(token);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export async function startDashboard({ host = discoverLanHost(), port = DEFAULT_PORT, token = randomBytes(24).toString('hex'), overview, sessionManager, jobManager, store } = {}) {
  if (!validHost(host)) throw new Error('dashboard host must be loopback or a private IPv4 interface');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('dashboard port must be an integer from 0 to 65535');
  if (typeof token !== 'string' || token.length < 8) throw new Error('dashboard token must contain at least 8 characters');
  const overviewProvider = overview ?? (() => ({ sessions: store ? store.list('session') : sessionManager?.list() ?? [], jobs: store ? store.list('job') : jobManager?.list() ?? [] }));
  const events = [];
  const clients = new Set();
  let nextEventId = 1;
  const publishEvent = ({ type, summary }) => {
    const event = { id: String(nextEventId++), type: String(type).slice(0, 64), summary: String(summary).slice(0, 4096) };
    events.push(event);
    if (events.length > 128) events.shift();
    const payload = `id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify({ id: event.id, summary: event.summary })}\n\n`;
    for (const client of clients) client.write(payload);
    return event;
  };
  const server = http.createServer((req, res) => {
    if (!authorized(req, token)) {
      res.writeHead(401, { 'cache-control': 'no-store', 'content-type': 'application/json; charset=utf-8', 'www-authenticate': 'Bearer' });
      return res.end(JSON.stringify({ schema_version: '1.0', error: { code: 'AUTH_REQUIRED', message: 'authentication required' }, truncated: false }));
    }
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (req.method !== 'GET') return json(res, 405, { schema_version: '1.0', error: { code: 'METHOD_NOT_ALLOWED', message: 'only GET is supported' }, truncated: false });
    if (pathname === '/') {
      res.writeHead(200, { 'cache-control': 'no-store', 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'", 'content-length': Buffer.byteLength(DASHBOARD_HTML) });
      return res.end(DASHBOARD_HTML);
    }
    if (pathname === '/v1/overview') {
      const snapshot = overviewProvider() ?? {};
      const sessions = Array.isArray(snapshot.sessions) ? snapshot.sessions.slice(0, 64).map(session => ({ session_id: session.session_id, state: session.state, revision: session.revision })) : [];
      const jobs = Array.isArray(snapshot.jobs) ? snapshot.jobs.slice(0, 64).map(job => ({ job_id: job.job_id, state: job.state, revision: job.revision })) : [];
      return json(res, 200, { schema_version: '1.0', sessions, jobs, truncated: (snapshot.sessions?.length ?? 0) > 64 || (snapshot.jobs?.length ?? 0) > 64 });
    }
    if (pathname === '/v1/events') {
      const cursor = Number(new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.get('cursor') ?? 0);
      if (!Number.isInteger(cursor) || cursor < 0) return json(res, 400, { schema_version: '1.0', error: { code: 'INVALID_CURSOR', message: 'cursor must be a non-negative integer' }, truncated: false });
      res.writeHead(200, { 'cache-control': 'no-store', 'content-type': 'text/event-stream; charset=utf-8', connection: 'keep-alive', 'x-accel-buffering': 'no' });
      clients.add(res);
      res.on('close', () => clients.delete(res));
      for (const event of events) if (Number(event.id) > cursor) res.write(`id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify({ id: event.id, summary: event.summary })}\n\n`);
      return;
    }
    if (pathname === '/v1/health') return json(res, 200, { schema_version: '1.0', status: 'ok', service: 'spectre-dashboard', host, port: server.address()?.port ?? port, auth: 'bearer' });
    if (pathname === '/v1/admin') {
      const role = typeof req.headers['x-spectre-role'] === 'string' && ROLES.has(req.headers['x-spectre-role']) ? req.headers['x-spectre-role'] : 'viewer';
      if (role !== 'administrator') return json(res, 403, { schema_version: '1.0', error: { code: 'PERMISSION_DENIED', message: 'administrator role required' }, truncated: false });
      return json(res, 200, { schema_version: '1.0', status: 'ok', role });
    }
    return json(res, 404, { schema_version: '1.0', error: { code: 'NOT_FOUND', message: 'route not found' }, truncated: false });
  });
  await new Promise((resolve, reject) => {
    const onError = error => { server.off('listening', onListening); reject(error); };
    const onListening = () => { server.off('error', onError); resolve(); };
    server.once('error', onError);
    server.listen(port, host, onListening);
  });
  const address = server.address();
  const boundPort = typeof address === 'object' && address ? address.port : port;
  const stop = async () => {
    for (const client of clients) client.end();
    clients.clear();
    await closeServer(server);
  };
  return { host, port: boundPort, token, url: `http://${host}:${boundPort}`, publishEvent, stop };
}
