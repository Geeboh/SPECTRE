import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

const ROLES = new Set(['viewer', 'operator', 'administrator']);
export const DEFAULT_DASHBOARD_PORT = 4173;

export function isPrivateIpv4(address) {
  if (typeof address !== 'string') return false;
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  return parts[0] === 127 || parts[0] === 10 || (parts[0] === 192 && parts[1] === 168) || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31);
}

export function isAllowedDashboardHost(host) {
  if (typeof host !== 'string') return false;
  return host === '127.0.0.1' || isPrivateIpv4(host);
}

export function dashboardConfigPath() {
  const root = process.env.XDG_CONFIG_HOME;
  return join(root && isAbsolute(root) ? root : join(homedir(), '.config'), 'spectre', 'dashboard-auth.json');
}

export function promotionRuntimePaths(configPath = dashboardConfigPath()) {
  if (typeof process.getuid !== 'function') throw new Error('promotion IPC requires a local OS user ID');
  const uid = process.getuid();
  const key = createHash('sha256').update(resolve(configPath)).digest('hex').slice(0, 24);
  const directory = join(tmpdir(), `spectre-${uid}`);
  return { directory, socketPath: join(directory, `promotion-${key}.sock`) };
}

export function hashDashboardToken(token) {
  if (typeof token !== 'string') throw new Error('dashboard token must be a string');
  return `sha256:${createHash('sha256').update(token).digest('hex')}`;
}

export function createDashboardCredential({ id, role, token, createdAt = new Date().toISOString() }) {
  if (typeof token !== 'string' || token.length < 8) throw new Error('dashboard token must contain at least 8 characters');
  if (typeof id !== 'string' || !id || typeof role !== 'string' || !ROLES.has(role)) throw new Error('invalid dashboard credential');
  return { id, role, token_hash: hashDashboardToken(token), enabled: true, created_at: createdAt };
}

export function validateDashboardCredentials(credentials) {
  if (!Array.isArray(credentials) || credentials.length === 0) throw new Error('dashboard config needs at least one credential');
  const ids = new Set();
  const hashes = new Set();
  for (const credential of credentials) {
    if (!credential || typeof credential !== 'object' || Array.isArray(credential) ||
        typeof credential.id !== 'string' || !credential.id || typeof credential.role !== 'string' || !ROLES.has(credential.role) ||
        typeof credential.token_hash !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(credential.token_hash) ||
        typeof credential.enabled !== 'boolean' || typeof credential.created_at !== 'string' || !credential.created_at ||
        Object.hasOwn(credential, 'token')) throw new Error('invalid dashboard credential');
    if (ids.has(credential.id) || hashes.has(credential.token_hash)) throw new Error('duplicate dashboard credential');
    ids.add(credential.id);
    hashes.add(credential.token_hash);
  }
  return credentials;
}

export function validateDashboardConfig(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config) || config.schema_version !== 1 ||
      !config.bind || typeof config.bind !== 'object' || Array.isArray(config.bind) ||
      !isAllowedDashboardHost(config.bind.host) || !Number.isInteger(config.bind.port) || config.bind.port < 0 || config.bind.port > 65535) {
    throw new Error('invalid dashboard auth config');
  }
  validateDashboardCredentials(config.credentials);
  return config;
}

export function createDashboardConfig({ host = '127.0.0.1', port = DEFAULT_DASHBOARD_PORT } = {}) {
  const token = randomBytes(32).toString('hex');
  const config = validateDashboardConfig({
    schema_version: 1,
    bind: { host, port },
    credentials: [createDashboardCredential({ id: 'administrator', role: 'administrator', token })],
  });
  return { config, token };
}

export function rotateDashboardConfig(config) {
  const token = randomBytes(32).toString('hex');
  return {
    config: validateDashboardConfig({
      ...config,
      credentials: [
        ...config.credentials.filter(credential => credential.role !== 'administrator'),
        createDashboardCredential({ id: 'administrator', role: 'administrator', token }),
      ],
    }),
    token,
  };
}
export function addDashboardOperatorCredential(config) {
  const current = validateDashboardConfig(config);
  if (current.credentials.some(credential => credential.role === 'operator')) {
    throw new Error('operator dashboard credential already exists; refusing to overwrite it');
  }
  const credential = createDashboardCredential({
    id: randomUUID(),
    role: 'operator',
    token: randomBytes(32).toString('hex'),
  });
  return validateDashboardConfig({ ...current, credentials: [...current.credentials, credential] });
}

export function credentialForDashboardToken(credentials, token) {
  if (typeof token !== 'string') return null;
  const digest = Buffer.from(hashDashboardToken(token).slice('sha256:'.length), 'hex');
  for (const credential of credentials) {
    if (!credential.enabled) continue;
    const expected = Buffer.from(credential.token_hash.slice('sha256:'.length), 'hex');
    if (digest.length === expected.length && timingSafeEqual(digest, expected)) {
      return { credential_id: credential.id, role: credential.role };
    }
  }
  return null;
}

export function credentialForDashboardHash(credentials, tokenHash) {
  if (typeof tokenHash !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(tokenHash)) return null;
  const digest = Buffer.from(tokenHash.slice('sha256:'.length), 'hex');
  for (const credential of credentials) {
    if (!credential.enabled) continue;
    const expected = Buffer.from(credential.token_hash.slice('sha256:'.length), 'hex');
    if (digest.length === expected.length && timingSafeEqual(digest, expected)) {
      return { credential_id: credential.id, role: credential.role };
    }
  }
  return null;
}

function assertPrivatePermissions(stats, message) {
  if (process.platform !== 'win32' && (stats.mode & 0o077)) throw new Error(message);
}

export async function readDashboardConfig(path) {
  const fileInfo = await lstat(path);
  if (!fileInfo.isFile()) throw new Error('invalid dashboard auth config file');
  assertPrivatePermissions(fileInfo, 'dashboard auth config file permissions must be private');
  const directoryInfo = await lstat(dirname(path));
  if (!directoryInfo.isDirectory()) throw new Error('invalid dashboard auth config directory');
  assertPrivatePermissions(directoryInfo, 'dashboard auth config directory permissions must be private');
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const openedInfo = await file.stat();
    if (!openedInfo.isFile() || openedInfo.dev !== fileInfo.dev || openedInfo.ino !== fileInfo.ino) {
      throw new Error('invalid dashboard auth config file');
    }
    assertPrivatePermissions(openedInfo, 'dashboard auth config file permissions must be private');
    return validateDashboardConfig(JSON.parse(await file.readFile('utf8')));
  } finally {
    await file.close();
  }
}

export async function writeDashboardConfig(path, config, { replace = false } = {}) {
  validateDashboardConfig(config);
  const directory = dirname(path);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const directoryInfo = await lstat(directory);
  if (!directoryInfo.isDirectory()) throw new Error('invalid dashboard auth config directory');
  assertPrivatePermissions(directoryInfo, 'dashboard auth config directory permissions must be private');
  const temporaryPath = `${path}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    await writeFile(temporaryPath, `${JSON.stringify(config, null, 2)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    if (replace) await rename(temporaryPath, path);
    else await link(temporaryPath, path);
  } finally {
    await rm(temporaryPath, { force: true }).catch(() => {});
  }
}
