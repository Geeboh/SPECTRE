import { createHash, randomUUID } from 'node:crypto';
import { constants, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { mkdir, open, readFile, readdir, rename, rm, lstat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withServiceUpdateGate } from './service-update-gate.mjs';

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
  return { instances: rows, unfenced };
}
