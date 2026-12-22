import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { constants, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { link, mkdir, open, readFile, readdir, rename, rm, lstat, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withServiceUpdateGate } from './service-update-gate.mjs';
import { DEFAULT_DASHBOARD_PORT } from './dashboard-auth.mjs';

export const SERVICE_INSTANCE_PROTOCOL = 1;
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SCRIPT_NAMES = new Set(['spectre-dashboard.mjs', 'spectre-service.mjs']);
const REGISTRY_RECEIPT = '.spectre-service-registry.json';

export function serviceRegistryPath() {
  const stateHome = process.env.XDG_STATE_HOME;
  return join(stateHome && isAbsolute(stateHome) ? stateHome : join(homedir(), '.local', 'state'), 'spectre', 'service-instances');
}

function processStat(pid) {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = text.lastIndexOf(')');
    if (close < 0) return undefined;
    const fields = text.slice(close + 2).trim().split(/\s+/);
    return /^\d+$/.test(fields[19] ?? '') ? fields[19] : undefined;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ESRCH') return null;
    throw error;
  }
}

function generationAt(root) {
  let text;
  try {
    text = readFileSync(join(root, '.spectre-generation.json'), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const marker = JSON.parse(text);
  if (marker?.name !== 'omp-spectre' || typeof marker.generation !== 'string' || !marker.generation) throw new Error('invalid SPECTRE generation marker');
  return marker.generation;
}

async function ensureRegistry(directory, create = true) {
  let created = false;
  if (create) {
    await mkdir(dirname(directory), { recursive: true, mode: 0o700 });
    try {
      await mkdir(directory, { mode: 0o700 });
      created = true;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  let info;
  try { info = await lstat(directory); } catch (error) {
    if (!create && error.code === 'ENOENT') return false;
    throw error;
  }
  if (info.isSymbolicLink() || !info.isDirectory() || realpathSync(directory) !== directory || (info.mode & 0o077) !== 0 || info.uid !== process.getuid()) throw new Error('SPECTRE service registry is not owner-only');
  if (created) {
    const receipt = { name: 'omp-spectre', resource: 'service-instance-registry', schemaVersion: 1, id: randomUUID(), device: String(info.dev), inode: String(info.ino) };
    await writeFileExclusive(join(directory, REGISTRY_RECEIPT), `${JSON.stringify(receipt)}\n`);
  }
  assertRegistryReceipt(directory);
  return true;
}

function canonicalPath(file) {
  const absolute = resolve(file);
  try {
    return realpathSync(absolute);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return join(realpathSync(dirname(absolute)), basename(absolute));
  }
}

async function writeFileExclusive(path, content) {
  const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try { await file.writeFile(content); await file.sync(); } finally { await file.close(); }
}

function assertRegistryReceipt(directory) {
  const info = lstatSync(directory);
  if (info.isSymbolicLink() || !info.isDirectory() || realpathSync(directory) !== directory || (info.mode & 0o077) !== 0 || info.uid !== process.getuid()) throw new Error('SPECTRE service registry is not owner-only');
  const receiptPath = join(directory, REGISTRY_RECEIPT);
  const receiptInfo = lstatSync(receiptPath, { throwIfNoEntry: false });
  if (!receiptInfo || receiptInfo.isSymbolicLink() || !receiptInfo.isFile() || receiptInfo.size > 4096 || (receiptInfo.mode & 0o077) !== 0 || receiptInfo.uid !== process.getuid()) throw new Error('SPECTRE service registry ownership receipt is invalid');
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
  if (receipt.name !== 'omp-spectre' || receipt.resource !== 'service-instance-registry' || receipt.schemaVersion !== 1 ||
      !/^[0-9a-f-]{36}$/.test(receipt.id) || receipt.device !== String(info.dev) || receipt.inode !== String(info.ino)) throw new Error('SPECTRE service registry ownership receipt does not match its directory');
  return { info, receiptInfo, receiptPath, receipt };
}

export function inspectServiceRegistryOwnership() {
  const path = serviceRegistryPath();
  try {
    const directory = lstatSync(path);
    if (directory.isSymbolicLink() || !directory.isDirectory() || realpathSync(path) !== path || (directory.mode & 0o077) !== 0 || directory.uid !== process.getuid()) {
      return { path, status: 'unverified', reason: 'registry directory ownership or permissions are invalid' };
    }
    const receiptPath = join(path, REGISTRY_RECEIPT);
    const receiptInfo = lstatSync(receiptPath);
    if (receiptInfo.isSymbolicLink() || !receiptInfo.isFile() || receiptInfo.size > 4096 || (receiptInfo.mode & 0o077) !== 0 || receiptInfo.uid !== process.getuid()) {
      return { path, status: 'unverified', reason: 'registry ownership receipt is invalid' };
    }
    const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
    if (receipt.name !== 'omp-spectre' || receipt.resource !== 'service-instance-registry' || receipt.schemaVersion !== 1 ||
        !/^[0-9a-f-]{36}$/.test(receipt.id) || receipt.device !== String(directory.dev) || receipt.inode !== String(directory.ino)) {
      return { path, status: 'unverified', reason: 'registry ownership receipt does not match its directory' };
    }
    if (readdirSync(path).length !== 1) return { path, status: 'unverified', reason: 'registry contains resources beyond its ownership receipt' };
    return {
      path,
      status: 'verified',
      receiptPath,
      device: String(directory.dev),
      inode: String(directory.ino),
      receiptSha256: createHash('sha256').update(readFileSync(receiptPath)).digest('hex')
    };
  } catch (error) {
    if (error.code !== 'ENOENT') return { path, status: 'unverified', reason: 'service registry ownership could not be verified' };
    try {
      lstatSync(path);
      return { path, status: 'unverified', reason: 'service registry has no ownership receipt' };
    } catch (directoryError) {
      return directoryError.code === 'ENOENT'
        ? { path, status: 'unavailable', reason: 'service registry does not exist' }
        : { path, status: 'unverified', reason: 'service registry ownership could not be verified' };
    }
  }
}
async function assertLoopbackPortFree(port) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('dashboard port cannot be verified; refusing registry recovery');
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', error => reject(error));
    server.listen({ host: '127.0.0.1', port, exclusive: true }, () => {
      server.close(error => error ? reject(error) : resolve());
    });
  }).catch(error => {
    throw new Error(error.code === 'EADDRINUSE'
      ? `dashboard loopback port ${port} is occupied; refusing registry recovery`
      : `dashboard loopback port ${port} could not be verified; refusing registry recovery`, { cause: error });
  });
}

export async function recoverEmptyServiceRegistry({ port = DEFAULT_DASHBOARD_PORT } = {}) {
  return withServiceUpdateGate(async () => {
    if (process.platform !== 'linux') throw new Error('cannot verify SPECTRE service processes on this platform; refusing registry recovery');
    const directory = serviceRegistryPath();
    const parent = dirname(directory);
    const parentInfo = lstatSync(parent);
    if (parentInfo.isSymbolicLink() || !parentInfo.isDirectory() || realpathSync(parent) !== parent ||
        (parentInfo.mode & 0o077) !== 0 || parentInfo.uid !== process.getuid()) throw new Error('SPECTRE registry parent ownership or permissions are invalid');
    const directoryInfo = lstatSync(directory);
    if (directoryInfo.isSymbolicLink() || !directoryInfo.isDirectory() || realpathSync(directory) !== directory ||
        (directoryInfo.mode & 0o077) !== 0 || directoryInfo.uid !== process.getuid()) throw new Error('SPECTRE service registry is not owner-only');
    const names = await readdir(directory);
    if (names.length !== 1 || names[0] !== REGISTRY_RECEIPT) throw new Error('SPECTRE service registry is not empty apart from its ownership receipt; refusing recovery');
    const receiptPath = join(directory, REGISTRY_RECEIPT);
    const receiptInfo = lstatSync(receiptPath);
    if (receiptInfo.isSymbolicLink() || !receiptInfo.isFile() || receiptInfo.size > 4096 ||
        (receiptInfo.mode & 0o077) !== 0 || receiptInfo.uid !== process.getuid()) throw new Error('SPECTRE ownership receipt is not a private regular file; refusing recovery');
    const receiptBytes = await readFile(receiptPath);
    let receipt;
    try { receipt = JSON.parse(receiptBytes.toString('utf8')); } catch { throw new Error('SPECTRE ownership receipt is malformed; refusing recovery'); }
    const expectedKeys = ['device', 'id', 'inode', 'name', 'resource', 'schemaVersion'];
    if (!receipt || Object.keys(receipt).sort().join(',') !== expectedKeys.join(',') ||
        receipt.name !== 'omp-spectre' || receipt.resource !== 'service-instance-registry' || receipt.schemaVersion !== 1 ||
        !/^[0-9a-f-]{36}$/.test(receipt.id) || !/^\d+$/.test(receipt.device) ||
        receipt.device === String(directoryInfo.dev) || receipt.inode !== String(directoryInfo.ino)) {
      throw new Error('SPECTRE receipt is not an empty device-mismatch stale receipt; refusing recovery');
    }
    const journalPath = join(parent, 'lifecycle-journal.json');
    if (lstatSync(journalPath, { throwIfNoEntry: false })) throw new Error('SPECTRE lifecycle transaction is active; refusing registry recovery');
    const processes = await findUnfencedServiceProcesses(new Set());
    if (processes.length) throw new Error('an unregistered SPECTRE service process is present; refusing registry recovery');
    await assertLoopbackPortFree(port);
    const finalNames = await readdir(directory);
    const finalInfo = lstatSync(receiptPath);
    if (finalNames.length !== 1 || finalNames[0] !== REGISTRY_RECEIPT ||
        finalInfo.dev !== receiptInfo.dev || finalInfo.ino !== receiptInfo.ino ||
        !(await readFile(receiptPath)).equals(receiptBytes)) throw new Error('SPECTRE registry changed during recovery checks; refusing mutation');

    const receiptSha256 = createHash('sha256').update(receiptBytes).digest('hex');
    const suffix = randomUUID();
    const backupPath = join(parent, `${REGISTRY_RECEIPT}.backup-${suffix}`);
    const quarantinePath = join(parent, `${REGISTRY_RECEIPT}.quarantine-${suffix}`);
    await writeFileExclusive(backupPath, receiptBytes);
    const backupInfo = await lstat(backupPath);
    if (!backupInfo.isFile() || backupInfo.isSymbolicLink() || backupInfo.uid !== process.getuid() ||
        (backupInfo.mode & 0o077) !== 0 || !(await readFile(backupPath)).equals(receiptBytes)) {
      throw new Error('SPECTRE ownership receipt backup could not be verified; registry unchanged');
    }
    await link(receiptPath, quarantinePath);
    const quarantineInfo = await lstat(quarantinePath);
    if (quarantineInfo.dev !== receiptInfo.dev || quarantineInfo.ino !== receiptInfo.ino ||
        !(await readFile(quarantinePath)).equals(receiptBytes)) throw new Error('SPECTRE receipt quarantine could not be verified; registry unchanged');
    await unlink(receiptPath);
    const freshReceipt = {
      name: 'omp-spectre',
      resource: 'service-instance-registry',
      schemaVersion: 1,
      id: randomUUID(),
      device: String(directoryInfo.dev),
      inode: String(directoryInfo.ino),
    };
    const temporaryPath = join(directory, `.${REGISTRY_RECEIPT}.${randomUUID()}.tmp`);
    try {
      await writeFileExclusive(temporaryPath, `${JSON.stringify(freshReceipt)}\n`);
      await link(temporaryPath, receiptPath);
      await unlink(temporaryPath);
    } catch (error) {
      await rm(temporaryPath, { force: true });
      if (!lstatSync(receiptPath, { throwIfNoEntry: false })) {
        try { await link(quarantinePath, receiptPath); } catch {}
      }
      throw error;
    }
    const ownership = inspectServiceRegistryOwnership();
    if (ownership.status !== 'verified') throw new Error('fresh SPECTRE service registry receipt could not be verified');
    return {
      schema_version: '1.0',
      status: 'recovered',
      registry_path: directory,
      receipt_path: ownership.receiptPath,
      receipt_sha256: ownership.receiptSha256,
      backup_path: backupPath,
      quarantine_path: quarantinePath,
      backup_sha256: receiptSha256,
    };
  });
}

async function readJson(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); } catch { return null; }
}

function validRow(value) {
  return value && value.protocolVersion === SERVICE_INSTANCE_PROTOCOL && SCRIPT_NAMES.has(value.serviceName) && Number.isSafeInteger(value.pid) && typeof value.starttime === 'string' && /^\d+$/.test(value.starttime) && typeof value.dataPath === 'string' && isAbsolute(value.dataPath) && (value.generation === null || typeof value.generation === 'string');
}

export async function registerServiceInstance({ dataPath, serviceName }) {
  if (typeof dataPath !== 'string' || !dataPath || typeof serviceName !== 'string' || !SCRIPT_NAMES.has(serviceName)) throw new TypeError('invalid SPECTRE service instance');
  return withServiceUpdateGate(async () => {
    const stateHome = process.env.XDG_STATE_HOME;
    const lifecycleDirectory = join(stateHome && isAbsolute(stateHome) ? stateHome : join(homedir(), '.local', 'state'), 'spectre');
    if (lstatSync(join(lifecycleDirectory, 'lifecycle-journal.json'), { throwIfNoEntry: false })) throw new Error('SPECTRE lifecycle recovery is pending');
    const directory = serviceRegistryPath();
    await ensureRegistry(directory);
    const starttime = processStat(process.pid);
    if (typeof starttime !== 'string') throw new Error('cannot establish process start identity');
    const generation = generationAt(ROOT);
    const lifecyclePath = join(lifecycleDirectory, 'lifecycle.json');
    if (generation !== null) {
      const lifecycle = await readJson(lifecyclePath);
      if (lifecycle && lifecycle.generation !== generation) throw new Error('SPECTRE service generation is no longer active');
    }
    const row = { protocolVersion: SERVICE_INSTANCE_PROTOCOL, serviceName, dataPath: canonicalPath(dataPath), generation, pid: process.pid, starttime };
    const id = `${process.pid}-${starttime}-${randomUUID()}.json`;
    const destination = join(directory, id);
    const temporary = join(directory, `.${id}.tmp`);
    await writeFileExclusive(temporary, `${JSON.stringify(row)}\n`);
    await rename(temporary, destination);
    let removed = false;
    return async () => {
      if (removed) return;
      removed = true;
      const current = await readJson(destination);
      if (current && current.pid === row.pid && current.starttime === row.starttime && current.protocolVersion === row.protocolVersion) await rm(destination, { force: true });
    };
  });
}

async function processArgs(pid) {
  try { return (await readFile(`/proc/${pid}/cmdline`)).toString().split('\0').filter(Boolean); }
  catch (error) { if (error.code === 'ENOENT' || error.code === 'ESRCH') return null; throw error; }
}
async function findUnfencedServiceProcesses(registered) {
  const unfenced = [];
  if (process.platform === 'linux') {
    for (const entry of await readdir('/proc', { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
      const pid = Number(entry.name);
      const starttime = processStat(pid);
      if (!starttime || registered.has(`${pid}:${starttime}`)) continue;
      const args = await processArgs(pid);
      const script = args?.[1] && SCRIPT_NAMES.has(args[1].slice(args[1].lastIndexOf('/') + 1)) ? args[1] : null;
      if (script) unfenced.push({ pid, starttime, serviceName: script.slice(script.lastIndexOf('/') + 1), reason: 'missing-current-protocol-registry-record' });
    }
  }
  return unfenced;
}

export async function inspectServiceInstances() {
  const directory = serviceRegistryPath();
  const files = await ensureRegistry(directory, false) ? await readdir(directory) : [];
  const rows = [];
  for (const file of files) {
    if (!file.endsWith('.json')) continue;
    const path = join(directory, file);
    const row = await readJson(path);
    if (!validRow(row)) continue;
    const current = processStat(row.pid);
    if (current === null || (current !== undefined && current !== row.starttime)) {
      await rm(path, { force: true });
      continue;
    }
    if (current === undefined) continue;
    rows.push(row);
  }
  const registered = new Set(rows.map(row => `${row.pid}:${row.starttime}`));
  const unfenced = await findUnfencedServiceProcesses(registered);
  return { instances: rows, unfenced };
}
