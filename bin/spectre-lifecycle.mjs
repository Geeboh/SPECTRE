#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { closeSync, chmodSync, cpSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, dirname, resolve, basename, relative } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { inspectServiceInstances, inspectServiceRegistryOwnership, serviceRegistryPath } from '../src/service-instance-registry.mjs';
import { dashboardConfigPath, promotionRuntimePaths } from '../src/dashboard-auth.mjs';
import { appendLifecycleDiagnostic, exportLifecycleDiagnostics } from '../src/lifecycle-diagnostics.mjs';
import { withServiceUpdateGate } from '../src/service-update-gate.mjs';
import { cleanupStateMigration, holdStateMigrationLock, prepareStateMigration, recoverStateMigration, swapStateMigration } from '../src/state-migrations.mjs';
import { managedBrowserCachePath } from '../src/browser-cache.mjs';
import { compareSemver, downloadReleaseCandidate, fetchReleaseList, selectRelease } from '../src/release-updates.mjs';

export const PURGE_CONFIRMATION = 'PURGE SPECTRE DATA';

function fail(message, code = 2) {
  const error = new Error(message);
  error.exitCode = code;
  throw error;
}

function absolutePath(value, label) {
  if (typeof value !== 'string' || value.trim() === '' || !isAbsolute(value)) {
    fail(`${label} must be an absolute path`);
  }
  return resolve(value);
}

function statOrNull(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function pathKind(info) {
  if (!info) return 'missing';
  if (info.isSymbolicLink()) return 'symlink';
  if (info.isDirectory()) return 'directory';
  if (info.isFile()) return 'file';
  return 'other';
}

function inspect(path) {
  const info = statOrNull(path);
  return { path, present: Boolean(info), kind: pathKind(info) };
}

function defaultDataPath() {
  const stateHome = process.env.XDG_STATE_HOME;
  const root = stateHome && isAbsolute(stateHome) ? stateHome : join(homedir(), '.local', 'state');
  return join(root, 'spectre', 'state.db');
}

function validateUpdatePaths(sourceValue, targetValue) {
  if (sourceValue == null || targetValue == null) fail('--source and --target must be provided together');
  const source = absolutePath(sourceValue, '--source');
  const target = absolutePath(targetValue, '--target');
  const sourceInfo = statOrNull(source);
  if (!sourceInfo || !sourceInfo.isDirectory() || sourceInfo.isSymbolicLink()) fail('--source must be a regular directory');
  const targetInfo = statOrNull(target);
  if (!targetInfo || (!targetInfo.isDirectory() && !targetInfo.isSymbolicLink())) fail('--target must be an existing directory or symlink');
  const parentInfo = statOrNull(dirname(target));
  if (!parentInfo?.isDirectory()) fail('--target parent must be an existing directory');
  const sourceReal = realpathSync(source);
  const targetReal = realpathSync(target);
  if (sourceReal === targetReal || targetReal.startsWith(`${sourceReal}/`) || sourceReal.startsWith(`${targetReal}/`)) {
    fail('--source and --target must not overlap');
  }
  return { source, target, sourceInfo, targetInfo };
}

export function updateCheck({ source: sourceValue, target: targetValue } = {}) {
  if ((sourceValue == null) !== (targetValue == null)) fail('--source and --target must be provided together');
  if (sourceValue == null) return { ready: false, source: null, target: null, reason: 'staged source and target were not supplied' };
  const source = absolutePath(sourceValue, '--source');
  const target = absolutePath(targetValue, '--target');
  const sourceInfo = inspect(source);
  const targetInfo = inspect(target);
  let ready = sourceInfo.kind === 'directory' && (targetInfo.kind === 'directory' || targetInfo.kind === 'symlink');
  if (ready) {
    try {
      const sourceReal = realpathSync(source);
      const targetReal = realpathSync(target);
      if (sourceReal === targetReal || targetReal.startsWith(`${sourceReal}/`) || sourceReal.startsWith(`${targetReal}/`)) ready = false;
    } catch {
      ready = false;
    }
  }
  return { ready, source: sourceInfo, target: targetInfo, reason: ready ? 'staged activation is available' : 'source or target is not an eligible path' };
}

function backupPath(target) {
  const base = `${target}.backup`;
  if (!statOrNull(base)) return base;
  for (let suffix = 1; ; suffix++) {
    const candidate = `${base}.${suffix}`;
    if (!statOrNull(candidate)) return candidate;
  }
}

export function applyUpdate({ source: sourceValue, target: targetValue }) {
  const { source, target, targetInfo } = validateUpdatePaths(sourceValue, targetValue);
  const backup = backupPath(target);
  const temporary = `${target}.spectre-activation-${process.pid}-${Date.now()}`;
  let activated = false;
  let backedUp = false;
  try {
    if (targetInfo.isSymbolicLink()) symlinkSync(source, temporary, 'dir');
    else cpSync(source, temporary, { recursive: true, errorOnExist: true, force: false });
    renameSync(target, backup);
    backedUp = true;
    renameSync(temporary, target);
    activated = true;
    if (process.env.SPECTRE_TEST_FAIL_ACTIVATION === '1' || process.env.SPECTRE_FAIL_ACTIVATION === '1') {
      throw new Error('activation failed by test request');
    }
    return { source, target, backup, activated: true };
  } catch (error) {
    try { rmSync(temporary, { recursive: true, force: true }); } catch {}
    try {
      if (activated || (backedUp && statOrNull(target))) rmSync(target, { recursive: true, force: true });
      if (backedUp && statOrNull(backup)) renameSync(backup, target);
    } catch (rollbackError) {
      throw new Error(`${error.message}; rollback failed: ${rollbackError.message}`);
    }
    throw error;
  }
}

const PLUGIN_NAME = 'omp-spectre';

function ompInventory({ allowMissing = false } = {}) {
  const result = spawnSync('omp', ['plugin', 'list', '--json', '--scope', 'user'], { encoding: 'utf8', timeout: 10_000, maxBuffer: 1024 * 1024 });
  if (allowMissing && result.error?.code === 'ENOENT') return null;
  if (result.error || result.status !== 0) fail(`cannot verify OMP plugin inventory${result.stderr ? `: ${result.stderr.trim()}` : ''}`);
  let inventory;
  try { inventory = JSON.parse(result.stdout); } catch { fail('OMP plugin inventory is not valid JSON'); }
  if (!inventory || !Array.isArray(inventory.npm) || !Array.isArray(inventory.marketplace)) fail('OMP plugin inventory has an invalid shape');
  const marketplaceMatches = inventory.marketplace.filter(plugin => plugin?.name === PLUGIN_NAME || plugin?.id?.split('@')[0] === PLUGIN_NAME);
  if (marketplaceMatches.length) fail('SPECTRE has a marketplace registration; refusing to remove or change it');
  return inventory;
}

const LEGACY_PLUGIN_NAME = 'omp-playwright-fast';

function legacyRegistration(inventory) {

  if (!Array.isArray(inventory.marketplace)) fail('OMP marketplace inventory is invalid');
  if (inventory.marketplace.some(plugin => plugin?.name === LEGACY_PLUGIN_NAME || plugin?.id?.split('@')[0] === LEGACY_PLUGIN_NAME)) fail('legacy marketplace registration found; refusing migration');
  if (!Array.isArray(inventory.npm) || inventory.npm.some(row => !row || typeof row !== 'object' || (row.name === LEGACY_PLUGIN_NAME && typeof row.path !== 'string'))) fail('OMP plugin inventory cannot verify legacy registration');
  const rows = inventory.npm.filter(row => row.name === LEGACY_PLUGIN_NAME);
  if (rows.length > 1) fail('multiple legacy OMP registrations found; refusing migration');
  if (!rows.length) return null;
  try { return { rawPath: rows[0].path, path: realpathSync(rows[0].path) }; }
  catch { fail(`legacy OMP registration path is unavailable: ${rows[0].path}`); }
}

function assertNoActiveOmpSessions() {
  const stateHome = process.env.XDG_STATE_HOME && isAbsolute(process.env.XDG_STATE_HOME) ? process.env.XDG_STATE_HOME : join(homedir(), '.local', 'state');
  const owners = join(stateHome, 'omp', 'run', 'session-owners');
  let sessions;
  try { sessions = readdirSync(owners); }
  catch (error) { if (error.code === 'ENOENT') return; fail(`cannot inspect OMP session owners: ${error.message}`); }
  if (!sessions.length) return;
  const lease = spawnSync('omp', ['session', 'lease', '--json', '--', ...sessions], { encoding: 'utf8', timeout: 10_000, maxBuffer: 1024 * 1024 });
  if (lease.error || lease.status !== 0) fail('legacy migration deferred: cannot verify OMP session leases');
  let result;
  try { result = JSON.parse(lease.stdout); } catch { fail('legacy migration deferred: OMP session lease response is invalid'); }
  if (!result || !Array.isArray(result.held) || !Array.isArray(result.unknown) || result.held.length || result.unknown.length) fail('legacy migration deferred: an OMP session is active or its lease is unknown');
}

function legacyTreeDigest(root) {
  const hash = createHash('sha256');
  const visit = path => {
    const info = lstatSync(path);
    const relative = path.slice(root.length).replace(/^\//, '');
    if (info.isSymbolicLink() || (!info.isDirectory() && !info.isFile())) fail('legacy install contains a symlink or special file; refusing migration');
    hash.update(`${info.isDirectory() ? 'd' : 'f'}\0${relative}\0`);
    if (info.isFile()) hash.update(readFileSync(path));
    else for (const name of readdirSync(path).sort()) visit(join(path, name));
  };
  visit(root);
  return hash.digest('hex');
}

function setPluginRegistration(name, path, present) {
  const command = present ? ['plugin', 'install', path, '--scope', 'user'] : ['plugin', 'uninstall', name, '--scope', 'user'];
  const result = spawnSync('omp', command, { encoding: 'utf8', timeout: 30_000, maxBuffer: 1024 * 1024 });
  if (result.error || result.status !== 0) fail(`OMP ${present ? 'plugin install' : 'plugin removal'} failed for ${name}${result.stderr ? `: ${result.stderr.trim()}` : ''}`);
}

function pluginPath(inventory, name) {
  if (!Array.isArray(inventory.npm) || inventory.npm.some(row => !row || typeof row !== 'object' || (row.name === name && typeof row.path !== 'string'))) fail(`OMP inventory cannot verify ${name}`);
  const rows = inventory.npm.filter(row => row.name === name);
  if (rows.length > 1) fail(`multiple ${name} OMP registrations found`);
  if (!rows.length) return null;
  try { return realpathSync(rows[0].path); } catch { fail(`${name} OMP registration path is unavailable`); }
}

function installLegacyBackup(roots, legacy) {
  const backupParent = join(dirname(roots.manifest), 'legacy-backups');
  const backup = join(backupParent, randomUUID());
  mkdirSync(backupParent, { recursive: true, mode: 0o700 });
  const parentInfo = lstatSync(backupParent);
  if (!parentInfo.isDirectory() || parentInfo.isSymbolicLink() || (parentInfo.mode & 0o077) || realpathSync(backupParent) !== backupParent) fail('legacy backup directory is not private and owned by SPECTRE');
  if (backup.startsWith(`${legacy.path}/`) || legacy.path.startsWith(`${backup}/`)) fail('legacy backup overlaps the source tree');
  const sourceDigest = legacyTreeDigest(legacy.path);
  for (const name of readdirSync(legacy.path)) cpSync(join(legacy.path, name), join(backup, name), { recursive: true, errorOnExist: true, force: false });
  const backupDigest = legacyTreeDigest(backup);
  if (sourceDigest !== backupDigest || sourceDigest !== legacyTreeDigest(legacy.path)) fail('legacy backup verification failed');
  return { backup, backupDigest };
}


function dataPath(value) {
  return value == null ? defaultDataPath() : absolutePath(value, '--data');
}

function purgePlan(value) {
  const path = dataPath(value);
  if (path !== defaultDataPath()) fail('--purge may remove only the default SPECTRE state database');
  const info = statOrNull(path);
  if (info && (info.isSymbolicLink() || !info.isFile())) fail('--data must be a regular file');
  const sidecars = [`${path}-wal`, `${path}-shm`, `${path}.spectre-active`, `${path}.spectre-restore-lock`];
  const existingSidecars = [];
  for (const sidecar of sidecars) {
    const sidecarInfo = statOrNull(sidecar);
    if (sidecarInfo?.isSymbolicLink()) fail(`refusing to purge symlink sidecar: ${sidecar}`);
    if (sidecarInfo && !sidecarInfo.isFile()) fail(`refusing to purge non-file sidecar: ${sidecar}`);
    if (sidecarInfo) existingSidecars.push(sidecar);
  }
  return { path, info, existingSidecars };
}

function artifactRecord(path, kind, markerPath = null) {
  const info = statOrNull(path);
  if (!info) return null;
  if (info.isSymbolicLink()) fail(`refusing unsafe uninstall target: ${path}`);
  if (kind === 'generation' || kind === 'runtime' || kind === 'service-registry') {
    if (!info.isDirectory() || realpathSync(path) !== path) fail(`refusing unsafe uninstall directory: ${path}`);
  } else if (!info.isFile()) fail(`refusing unsafe uninstall file: ${path}`);
  const artifact = {
    path,
    kind,
    device: String(info.dev),
    inode: String(info.ino),
    state: 'pending'
  };
  if (kind === 'data') {
    artifact.size = info.size;
    artifact.mtimeMs = info.mtimeMs;
  }
  if (kind === 'launcher') {
    artifact.sha256 = createHash('sha256').update(readFileSync(path)).digest('hex');
  }
  if (markerPath) artifact.markerSha256 = createHash('sha256').update(readFileSync(markerPath)).digest('hex');
  return artifact;
}

function makeUninstallJournal(roots, manifest, mode, plan) {
  const artifacts = [];
  for (const path of new Set(manifest.generations ?? [manifest.installRoot])) {
    if (path !== join(roots.generations, path.split('/').at(-1))) fail('SPECTRE generation ownership path is invalid');
    const markerPath = join(path, '.spectre-generation.json');
    const artifact = artifactRecord(path, 'generation', markerPath);
    if (artifact) {
      const marker = JSON.parse(readFileSync(markerPath, 'utf8'));
      if (marker.name !== PLUGIN_NAME || marker.generation !== basename(path)) fail('SPECTRE generation marker is invalid; refusing uninstall');
      artifacts.push(artifact);
    }
  }
  if (manifest.cli && statOrNull(manifest.cli.path)) {
    const launcher = artifactRecord(manifest.cli.path, 'launcher');
    if (launcher.sha256 !== manifest.cli.sha256) fail('SPECTRE CLI launcher was modified; refusing uninstall');
    artifacts.push(launcher);
  }
  if (manifest.cli?.runtime && statOrNull(manifest.cli.runtime.path)) {
    const runtime = artifactRecord(manifest.cli.runtime.path, 'runtime', join(manifest.cli.runtime.path, '.spectre-node-runtime'));
    if (runtime.markerSha256 !== manifest.cli.runtime.markerSha256) fail('SPECTRE managed runtime marker changed; refusing uninstall');
    artifacts.push(runtime);
  }
  const registry = inspectServiceRegistryOwnership();
  if (registry.status === 'verified') artifacts.push(artifactRecord(registry.path, 'service-registry', registry.receiptPath));
  if (mode === 'purge-data' && plan.info) {
    for (const path of [plan.path, ...plan.existingSidecars]) artifacts.push(artifactRecord(path, 'data'));
  }
  return {
    name: PLUGIN_NAME,
    operation: 'uninstall',
    id: randomUUID(),
    mode,
    installRoot: manifest.installRoot,
    manifest,
    manifestSha256: createHash('sha256').update(JSON.stringify(manifest)).digest('hex'),
    manifestState: 'pending',
    dataPath: mode === 'purge-data' ? plan.path : null,
    artifacts
  };
}

function validateUninstallJournal(roots, journal) {
  if (!journal || journal.name !== PLUGIN_NAME || journal.operation !== 'uninstall' ||
      !/^[0-9a-f-]{36}$/.test(journal.id) || !['keep-data', 'purge-data'].includes(journal.mode) ||
      !journal.manifest || journal.manifest.name !== PLUGIN_NAME ||
      journal.installRoot !== journal.manifest.installRoot ||
      journal.installRoot !== join(roots.generations, journal.manifest.generation) ||
      journal.manifestSha256 !== createHash('sha256').update(JSON.stringify(journal.manifest)).digest('hex') ||
      !['pending', 'removing', 'removed'].includes(journal.manifestState) || !Array.isArray(journal.artifacts)) {
    fail('SPECTRE uninstall journal is invalid; refusing mutation');
  }
  const manifest = journal.manifest;
  const generations = manifest.generations ?? [manifest.installRoot];
  if (!Array.isArray(generations) || !generations.includes(manifest.installRoot) ||
      generations.some(path => typeof path !== 'string' || path !== join(roots.generations, path.split('/').at(-1)))) {
    fail('SPECTRE uninstall receipt is invalid; refusing mutation');
  }
  const allowed = new Map(generations.map(path => [path, 'generation']));
  allowed.set(serviceRegistryPath(), 'service-registry');
  if (manifest.cli) {
    if (manifest.cli.path !== launcherPath() || !isAbsolute(manifest.cli.nodePath) || !/^[a-f0-9]{64}$/.test(manifest.cli.sha256)) fail('SPECTRE uninstall CLI receipt is invalid');
    allowed.set(manifest.cli.path, 'launcher');
    if (manifest.cli.runtime) {
      const runtimePath = join(dirname(roots.generations), 'runtimes', basename(manifest.cli.runtime.path));
      if (manifest.cli.runtime.path !== runtimePath || manifest.cli.nodePath !== join(runtimePath, 'bin', 'node') ||
          !/^[a-f0-9]{64}$/.test(manifest.cli.runtime.markerSha256)) fail('SPECTRE uninstall runtime receipt is invalid');
      allowed.set(runtimePath, 'runtime');
    }
  }
  if (journal.mode === 'purge-data') {
    if (journal.dataPath !== defaultDataPath()) fail('SPECTRE uninstall purge scope is invalid');
    for (const path of [journal.dataPath, `${journal.dataPath}-wal`, `${journal.dataPath}-shm`, `${journal.dataPath}.spectre-active`, `${journal.dataPath}.spectre-restore-lock`]) allowed.set(path, 'data');
  } else if (journal.dataPath !== null) fail('SPECTRE uninstall data scope is invalid');
  const seen = new Set();
  for (const artifact of journal.artifacts) {
    if (!artifact || allowed.get(artifact.path) !== artifact.kind || seen.has(artifact.path) ||
        !/^\d+$/.test(artifact.device) || !/^\d+$/.test(artifact.inode) ||
        !['pending', 'removing', 'removed'].includes(artifact.state)) fail('SPECTRE uninstall artifact record is invalid');
    if (artifact.kind === 'data' && (!Number.isSafeInteger(artifact.size) || typeof artifact.mtimeMs !== 'number')) fail('SPECTRE uninstall data identity is invalid');
    if (artifact.kind === 'launcher' && !/^[a-f0-9]{64}$/.test(artifact.sha256)) fail('SPECTRE uninstall launcher identity is invalid');
    if (['generation', 'runtime', 'service-registry'].includes(artifact.kind) && !/^[a-f0-9]{64}$/.test(artifact.markerSha256)) fail('SPECTRE uninstall directory identity is invalid');
    seen.add(artifact.path);
  }
  return journal;
}

function removeUninstallArtifact(roots, journal, artifact) {
  const info = statOrNull(artifact.path);
  if (!info) {
    if (artifact.state === 'pending') fail(`SPECTRE uninstall target disappeared before removal: ${artifact.path}`);
    artifact.state = 'removed';
    atomicJson(roots.journal, journal);
    return;
  }
  if (String(info.dev) !== artifact.device || String(info.ino) !== artifact.inode) {
    fail(`SPECTRE uninstall target identity changed: ${artifact.path}`);
  }
  if (artifact.kind === 'generation' || artifact.kind === 'runtime' || artifact.kind === 'service-registry') {
    if (!info.isDirectory() || realpathSync(artifact.path) !== artifact.path) fail(`SPECTRE uninstall directory changed: ${artifact.path}`);
    const markerName = artifact.kind === 'generation' ? '.spectre-generation.json' : artifact.kind === 'runtime' ? '.spectre-node-runtime' : '.spectre-service-registry.json';
    const markerPath = join(artifact.path, markerName);
    if (statOrNull(markerPath)) {
      if (createHash('sha256').update(readFileSync(markerPath)).digest('hex') !== artifact.markerSha256) fail(`SPECTRE uninstall marker changed: ${artifact.path}`);
    } else if (artifact.state === 'pending') fail(`SPECTRE uninstall marker disappeared: ${artifact.path}`);
  } else {
    if (!info.isFile()) fail(`SPECTRE uninstall file changed: ${artifact.path}`);
    if (artifact.kind === 'launcher' && createHash('sha256').update(readFileSync(artifact.path)).digest('hex') !== artifact.sha256) fail(`SPECTRE CLI launcher was modified: ${artifact.path}`);
    if (artifact.kind === 'data' && (info.size !== artifact.size || info.mtimeMs !== artifact.mtimeMs)) fail(`SPECTRE purge target changed: ${artifact.path}`);
  }
  if (artifact.state === 'pending') {
    artifact.state = 'removing';
    atomicJson(roots.journal, journal);
  }
  if (process.env.SPECTRE_TEST_FAIL_UNINSTALL_KIND === artifact.kind) fail(`injected uninstall failure before removing ${artifact.kind}`);
  rmSync(artifact.path, { recursive: info.isDirectory(), force: true });
  artifact.state = 'removed';
  atomicJson(roots.journal, journal);
}

function retainedResources(roots, includeOwned = false) {
  const resources = new Map();
  const add = (path, reason, ownership = 'unverified') => {
    if (!statOrNull(path)) return;
    if (!resources.has(path) || ownership === 'verified') resources.set(path, { path, ownership, state: 'retained', reason });
  };
  const stateRoot = dirname(roots.manifest);
  try {
    for (const name of readdirSync(stateRoot)) {
      const path = join(stateRoot, name);
      if (path !== roots.manifest && path !== roots.journal) add(path, 'preserved user state; no uninstall ownership receipt');
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const runtimeParent = join(dirname(roots.generations), 'runtimes');
  add(runtimeParent, 'shared runtime parent has no ownership receipt; preserved');
  for (const directory of [dirname(roots.generations), roots.generations, runtimeParent]) {
    try {
      for (const name of readdirSync(directory)) {
        const path = join(directory, name);
        add(path, 'not named by the active lifecycle receipt; preserved without inspection');
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  const configDirectory = dirname(dashboardConfigPath());
  add(configDirectory, 'SPECTRE config directory and user-managed contents are preserved because no ownership receipt proves they are SPECTRE-owned');
  add(dashboardConfigPath(), 'preserved dashboard configuration; no uninstall ownership receipt');
  const promotionSocket = promotionRuntimePaths(dashboardConfigPath()).socketPath;
  add(promotionSocket, 'preserved promotion socket; no durable owner receipt proves SPECTRE ownership');
  const registry = inspectServiceRegistryOwnership();
  if (registry.status !== 'unavailable') {
    add(registry.path, registry.status === 'verified' ? 'owned service registry retained after incomplete lifecycle operation' : registry.reason, registry.status === 'verified' ? 'verified' : 'unverified');
  }
  if (includeOwned && statOrNull(roots.manifest)) {
    try {
      const manifest = validateOwnedManifest(roots, readJson(roots.manifest, 'SPECTRE lifecycle manifest'));
      add(roots.manifest, 'owned lifecycle receipt retained after incomplete operation', 'verified');
      for (const path of [...(manifest.generations ?? [manifest.installRoot]), manifest.cli?.path, manifest.cli?.runtime?.path].filter(Boolean)) {
        add(path, 'owned resource retained after incomplete lifecycle operation', 'verified');
      }
    } catch {
      add(roots.manifest, 'lifecycle receipt could not be verified; preserved without mutation');
    }
  }
  if (statOrNull(roots.journal)) {
    try {
      const journal = readJson(roots.journal, 'SPECTRE lifecycle journal');
      if (journal.operation !== 'uninstall') throw new Error();
      validateUninstallJournal(roots, journal);
      add(roots.journal, 'owned uninstall journal retained for retry', 'verified');
      const manifest = statOrNull(roots.manifest) ? readJson(roots.manifest, 'SPECTRE lifecycle manifest') : null;
      if (manifest) {
        const manifestVerified = createHash('sha256').update(JSON.stringify(manifest)).digest('hex') === journal.manifestSha256;
        add(roots.manifest, manifestVerified ? 'owned lifecycle receipt retained for uninstall retry' : 'lifecycle receipt changed; preserved without mutation', manifestVerified ? 'verified' : 'unverified');
      }
      for (const artifact of journal.artifacts) {
        const info = statOrNull(artifact.path);
        if (!info) continue;
        const sameIdentity = String(info.dev) === artifact.device && String(info.ino) === artifact.inode;
        add(artifact.path, sameIdentity ? `owned ${artifact.kind} retained for uninstall retry` : 'uninstall target identity changed; preserved without mutation', sameIdentity ? 'verified' : 'unverified');
      }
    } catch {
      add(roots.journal, 'lifecycle journal could not be verified; preserved without mutation');
    }
  }
  const diagnostics = exportLifecycleDiagnostics(stateRoot);
  if (diagnostics.status === 'verified') add(diagnostics.path, 'SPECTRE lifecycle diagnostics are retained for operator review', 'verified');
  return [...resources.values()];
}

function resumeUninstall(roots, journalValue, mode, confirmation) {
  const journal = validateUninstallJournal(roots, journalValue);
  if (journal.mode === 'purge-data' && (mode !== 'purge-data' || confirmation !== PURGE_CONFIRMATION)) {
    fail(`pending purge requires --purge and exact confirmation ${PURGE_CONFIRMATION}`);
  }
  if (journal.mode === 'keep-data' && mode !== 'keep-data') fail('finish the pending data-preserving uninstall before purging');
  const inventory = ompInventory({ allowMissing: true });
  const registration = inventory === null ? null : registeredRoot(inventory);
  const standalone = integrationMode(journal.manifest) === 'standalone';
  if (standalone ? registration !== null : inventory === null || (registration !== null && registration !== journal.installRoot)) fail('OMP registration does not match the owned SPECTRE generation; refusing mutation');
  if (!standalone && registration === journal.installRoot) changeRegistration(journal.installRoot, null);
  for (const artifact of journal.artifacts.filter(item => item.kind !== 'data')) removeUninstallArtifact(roots, journal, artifact);
  const manifestInfo = statOrNull(roots.manifest);
  if (manifestInfo) {
    if (createHash('sha256').update(JSON.stringify(readJson(roots.manifest, 'SPECTRE lifecycle manifest'))).digest('hex') !== journal.manifestSha256) fail('SPECTRE lifecycle manifest changed during uninstall');
    journal.manifestState = 'removing';
    atomicJson(roots.journal, journal);
    rmSync(roots.manifest);
    journal.manifestState = 'removed';
    atomicJson(roots.journal, journal);
  } else if (journal.manifestState === 'pending') fail('SPECTRE lifecycle manifest disappeared before uninstall');
  for (const artifact of journal.artifacts.filter(item => item.kind === 'data')) removeUninstallArtifact(roots, journal, artifact);
  rmSync(roots.journal, { force: true });
  const removed = [
    ...journal.artifacts.filter(item => item.state === 'removed').map(({ path, kind }) => ({ path, kind, ownership: 'verified', state: 'removed' })),
    { path: roots.manifest, kind: 'lifecycle-manifest', ownership: 'verified', state: 'removed' },
    { path: roots.journal, kind: 'lifecycle-journal', ownership: 'verified', state: 'removed' },
    ...(standalone ? [] : [{ path: journal.installRoot, kind: 'omp-registration', ownership: 'verified', state: 'removed' }]),
  ];
  return {
    mode,
    data: mode === 'keep-data' ? { path: defaultDataPath(), preserved: true } : { path: journal.dataPath, removed: journal.artifacts.some(item => item.kind === 'data') },
    removed_resources: removed,
    retained_resources: retainedResources(roots),
    pluginRemoved: !standalone,
    diagnostic: { operation: 'uninstall', status: 'verified', result: 'completed', resources_removed: removed.length }
  };
}

export function purgeData(value) {
  const plan = purgePlan(value);
  if (!plan.info) return { path: plan.path, removed: false };
  rmSync(plan.path);
  for (const sidecar of plan.existingSidecars) rmSync(sidecar);
  return { path: plan.path, removed: true };
}

export function uninstall({ mode = 'keep-data', data, confirmation } = {}) {
  if (mode !== 'keep-data' && mode !== 'purge-data') fail('uninstall requires --keep-data or --purge-data');
  if (mode === 'purge-data' && confirmation !== PURGE_CONFIRMATION) fail(`--confirm must exactly equal ${PURGE_CONFIRMATION}`);
  const roots = lifecycleRoots();
  verifyLifecycleRoots(roots);
  if (statOrNull(roots.journal)) {
    const journal = readJson(roots.journal, 'SPECTRE lifecycle journal');
    if (journal.operation === 'uninstall') return resumeUninstall(roots, journal, mode, confirmation);
    recoverLifecycle(roots);
  } else recoverLifecycle(roots);
  const inventory = ompInventory({ allowMissing: true });
  const manifest = statOrNull(roots.manifest) ? validateOwnedManifest(roots, readJson(roots.manifest, 'SPECTRE lifecycle manifest')) : null;

  if (!manifest) {
    if (inventory && registeredRoot(inventory)) fail('SPECTRE OMP registration has no lifecycle manifest; refusing to remove it');
    const retained = retainedResources(roots);
    if (mode === 'keep-data') return { mode, data: { path: dataPath(data), preserved: true }, pluginRemoved: false, removed_resources: [], retained_resources: retained, diagnostic: { operation: 'uninstall', status: 'verified', result: 'no_owned_installation', resources_removed: 0 } };
    return { mode, data: purgeData(data), pluginRemoved: false, removed_resources: [], retained_resources: retainedResources(roots), diagnostic: { operation: 'uninstall', status: 'verified', result: 'no_owned_installation', resources_removed: 0 } };
  }
  currentInstall(roots, inventory);
  const plan = mode === 'purge-data' ? purgePlan(data) : null;
  const journal = makeUninstallJournal(roots, manifest, mode, plan);
  atomicJson(roots.journal, journal);
  return resumeUninstall(roots, journal, mode, confirmation);
}
function lifecycleRoots() {
  const dataHome = process.env.XDG_DATA_HOME && isAbsolute(process.env.XDG_DATA_HOME) ? process.env.XDG_DATA_HOME : join(homedir(), '.local', 'share');
  const stateHome = process.env.XDG_STATE_HOME && isAbsolute(process.env.XDG_STATE_HOME) ? process.env.XDG_STATE_HOME : join(homedir(), '.local', 'state');
  const data = join(dataHome, 'spectre');
  const state = join(stateHome, 'spectre');
  return { generations: join(data, 'generations'), manifest: join(state, 'lifecycle.json'), journal: join(state, 'lifecycle-journal.json') };
}
function launcherPath() {
  return join(homedir(), '.local', 'bin', 'spectre');
}

function launcherContents(roots, nodePath) {
  const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
  const program = [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "import { spawnSync } from 'node:child_process';",
    "const [manifestPath, generationsRoot, ...args] = process.argv.slice(1);",
    "try {",
    "  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));",
    "  const root = path.join(generationsRoot, manifest.generation);",
    "  const marker = JSON.parse(fs.readFileSync(path.join(root, '.spectre-generation.json'), 'utf8'));",
    "  if (manifest.name !== 'omp-spectre' || manifest.installRoot !== root || marker.name !== manifest.name || marker.generation !== manifest.generation || fs.realpathSync(root) !== root) throw new Error();",
    "  const entry = path.join(root, 'bin', 'spectre.mjs');",
    "  if (!fs.lstatSync(entry).isFile()) throw new Error();",
    "  const result = spawnSync(process.execPath, [entry, ...args], { stdio: 'inherit' });",
    "  process.exit(result.status ?? 1);",
    "} catch { console.error('SPECTRE installation is unavailable; reinstall or run the installer from its source checkout.'); process.exit(2); }"
  ].join(' ');
  return `#!/bin/sh\n# SPECTRE-OWNED-CLI v1\nPATH=${quote(dirname(nodePath))}:$PATH\nexport PATH\nexec ${quote(nodePath)} --input-type=module -e ${quote(program)} ${quote(roots.manifest)} ${quote(roots.generations)} "$@"\n`;
}

function managedRuntimeRecord(roots, nodePath) {
  const root = dirname(dirname(nodePath));
  const runtimeParent = join(dirname(roots.generations), 'runtimes');
  if (dirname(root) !== runtimeParent) return null;
  if (nodePath !== join(root, 'bin', 'node')) fail('managed Node runtime path is invalid');
  const info = statOrNull(root);
  const markerPath = join(root, '.spectre-node-runtime');
  const marker = statOrNull(markerPath);
  if (!info?.isDirectory() || info.isSymbolicLink() || !marker?.isFile() || marker.isSymbolicLink()) fail('managed Node runtime ownership marker is missing or unsafe');
  const bytes = readFileSync(markerPath);
  const fields = new Set(bytes.toString('utf8').trim().split('\n'));
  if (!fields.has('name=omp-spectre') || ![...fields].some(value => /^version=v\d+\.\d+\.\d+$/.test(value)) ||
      ![...fields].some(value => value === 'architecture=x64' || value === 'architecture=arm64') ||
      ![...fields].some(value => /^sha256=[a-f0-9]{64}$/.test(value))) fail('managed Node runtime ownership marker is invalid');
  return { path: root, markerSha256: createHash('sha256').update(bytes).digest('hex') };
}

function validateManagedRuntime(roots, cli) {
  if (!cli.runtime) return;
  const expectedParent = join(dirname(roots.generations), 'runtimes');
  const runtimePath = cli.runtime.path;
  if (dirname(runtimePath) !== expectedParent || cli.nodePath !== join(runtimePath, 'bin', 'node') || !/^[a-f0-9]{64}$/.test(cli.runtime.markerSha256)) fail('SPECTRE managed runtime ownership record is invalid');
  const info = statOrNull(runtimePath);
  if (!info) return;
  const markerPath = join(runtimePath, '.spectre-node-runtime');
  const marker = statOrNull(markerPath);
  if (!info.isDirectory() || info.isSymbolicLink() || !marker?.isFile() || marker.isSymbolicLink() ||
      createHash('sha256').update(readFileSync(markerPath)).digest('hex') !== cli.runtime.markerSha256) fail('SPECTRE managed runtime marker changed; refusing mutation');
}

function launcherRecord(roots, previous) {
  const file = launcherPath();
  for (const directory of [dirname(dirname(file)), dirname(file)]) {
    const info = statOrNull(directory);
    if (!info) mkdirSync(directory, { mode: 0o700 });
    else if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.()) fail(`refusing unsafe CLI directory: ${directory}`);
  }
  const nodePath = previous?.cli?.nodePath ?? process.execPath;
  if (!isAbsolute(nodePath)) fail('SPECTRE CLI runtime path is invalid');
  const content = launcherContents(roots, nodePath);
  const current = statOrNull(file);
  if (current) {
    if (!current.isFile() || current.isSymbolicLink() || current.uid !== process.getuid?.()) fail(`refusing to replace unowned CLI path: ${file}`);
    const digest = createHash('sha256').update(readFileSync(file)).digest('hex');
    if (previous?.cli?.path !== file || previous.cli.sha256 !== digest) fail(`refusing to replace unowned CLI path: ${file}`);
  }
  const runtime = managedRuntimeRecord(roots, nodePath);
  return { record: { path: file, sha256: createHash('sha256').update(content).digest('hex'), nodePath, runtime }, content };
}

function writeLauncher(launcher) {
  const temporary = `${launcher.record.path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporary, launcher.content, { flag: 'wx', mode: 0o700 });
  renameSync(temporary, launcher.record.path);
}

function removeLauncher(record) {
  if (!record) return;
  const info = statOrNull(record.path);
  if (!info) return;
  if (!info.isFile() || info.isSymbolicLink() || createHash('sha256').update(readFileSync(record.path)).digest('hex') !== record.sha256) {
    fail(`refusing to remove modified SPECTRE CLI path: ${record.path}`);
  }
  rmSync(record.path);
}
function verifyLauncher(record) {
  const info = statOrNull(record.path);
  if (!info?.isFile() || info.isSymbolicLink() || !(info.mode & 0o111) ||
      createHash('sha256').update(readFileSync(record.path)).digest('hex') !== record.sha256) {
    fail(`SPECTRE CLI launcher verification failed: ${record.path}`);
  }
}

function verifyLifecycleRoots(roots) {
  for (const path of [dirname(roots.generations), roots.generations, dirname(roots.manifest)]) {
    const info = statOrNull(path);
    if (info && (!info.isDirectory() || info.isSymbolicLink())) fail(`refusing unsafe SPECTRE lifecycle directory: ${path}`);
  }
  for (const path of [roots.manifest, roots.journal]) {
    const info = statOrNull(path);
    if (info && (!info.isFile() || info.isSymbolicLink())) fail(`refusing unsafe SPECTRE lifecycle file: ${path}`);
  }
}

function atomicJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value)}\n`, { flag: 'wx', mode: 0o600 });
  const file = openSync(temporary, 'r');
  try { fsyncSync(file); } finally { closeSync(file); }
  renameSync(temporary, path);
  const directory = openSync(dirname(path), 'r');
  try { fsyncSync(directory); } finally { closeSync(directory); }
}

function readJson(path, label) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { fail(`${label} is missing or invalid`); }
}

function readPackage(value) {
  const source = absolutePath(value, '--source');
  const info = statOrNull(source);
  if (!info?.isDirectory() || lstatSync(source).isSymbolicLink()) fail('--source must be a regular package directory');
  const packageFile = join(source, 'package.json');
  const entryFile = join(source, 'bin', 'spectre.mjs');
  if (!statOrNull(packageFile)?.isFile() || lstatSync(packageFile).isSymbolicLink() || !statOrNull(entryFile)?.isFile() || lstatSync(entryFile).isSymbolicLink()) fail('--source package must contain regular package.json and bin/spectre.mjs files');
  const manifest = readJson(packageFile, 'source package manifest');
  if (manifest.name !== PLUGIN_NAME || typeof manifest.version !== 'string' || !manifest.version) fail(`--source package must declare name ${PLUGIN_NAME} and a version`);
  const lockFile = join(source, 'package-lock.json');
  if (!statOrNull(lockFile)?.isFile() || lstatSync(lockFile).isSymbolicLink()) fail('SPECTRE source package lockfile must be a regular file');
  const lockBytes = readFileSync(lockFile);
  let lock;
  try { lock = JSON.parse(lockBytes); } catch { fail('SPECTRE source package lockfile is missing or invalid'); }
  const lockSha512 = createHash('sha512').update(lockBytes).digest('hex');
  return { source: realpathSync(source), version: manifest.version, updateContract: manifest.spectre?.updateContract, engines: manifest.engines, lockfileVersion: lock.lockfileVersion, lock, lockBytes, lockSha512 };
}

function versionTuple(value) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-rc\.(\d+))?$/.exec(value);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3]), match[4] === undefined ? Number.MAX_SAFE_INTEGER : Number(match[4])] : null;
}

function validateUpdateCompatibility(packageInfo) {
  const contract = packageInfo.updateContract;
  if (!contract || contract.schemaVersion !== 1 || contract.entrypoint !== 'bin/spectre.mjs' ||
      contract.requiredNodeMajor !== 24 || packageInfo.engines?.node !== '>=24' ||
      contract.lockfileVersion !== 3 || packageInfo.lockfileVersion !== 3 ||
      typeof contract.packageLockSha512 !== 'string' ||
      contract.provenance !== 'npm-pack-sha512' ||
      typeof contract.minimumLauncherVersion !== 'string' || contract.platform !== `${process.platform}-${process.arch}`) {
    fail('candidate package has no compatible SPECTRE update contract');
  }
  if (contract.packageLockSha512 !== packageInfo.lockSha512) fail('candidate package lockfile digest does not match its update contract');
  const minimum = versionTuple(contract.minimumLauncherVersion);
  const running = versionTuple(readJson(new URL('../package.json', import.meta.url), 'running SPECTRE package manifest').version);
  if (!minimum || !running || running.some((part, index) => part < minimum[index] && running.slice(0, index).every((value, prior) => value === minimum[prior]))) {
    fail(`candidate requires SPECTRE launcher ${contract.minimumLauncherVersion} or later; install it once from the candidate package`);
  }
  if (Number.parseInt(process.versions.node, 10) < 24 || process.platform !== 'linux' || process.arch !== 'x64') {
    fail('candidate update contract supports Node.js 24+ on linux-x64 only');
  }
}
function verifyNoDowngrade(candidateVersion, currentVersion) {
  if (compareSemver(candidateVersion, currentVersion) < 0) {
    const error = new Error(`SPECTRE update cannot downgrade from ${currentVersion} to ${candidateVersion}`);
    error.exitCode = 2;
    error.spectrePrivateDiagnosticOnly = true;
    throw error;
  }
}

function inventoryRows(inventory) {
  if (!Array.isArray(inventory.npm) || inventory.npm.some(row => !row || typeof row !== 'object' || (row.name === PLUGIN_NAME && typeof row.path !== 'string'))) fail('OMP plugin inventory cannot verify SPECTRE registration');
  return inventory.npm.filter(row => row.name === PLUGIN_NAME);
}

function registeredRoot(inventory) {
  const rows = inventoryRows(inventory);
  if (!rows.length) return null;
  if (rows.length !== 1) fail('cannot verify unique SPECTRE OMP registration');
  try { return realpathSync(rows[0].path); } catch { fail('SPECTRE OMP registration path is unavailable'); }
}

function isOwnedGenerationId(value) {
  return typeof value === 'string' && /^\d+-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value);
}

function isOwnedGenerationRoot(roots, value) {
  if (typeof value !== 'string' || !value.startsWith(`${roots.generations}/`)) return false;
  const generation = value.slice(roots.generations.length + 1);
  return isOwnedGenerationId(generation) && value === join(roots.generations, generation);
}

function validateOwnedManifest(roots, manifest) {
  if (manifest.name !== PLUGIN_NAME || !isOwnedGenerationId(manifest.generation) || manifest.installRoot !== join(roots.generations, manifest.generation) ||
      (manifest.integrationMode !== undefined && !['standalone', 'registered'].includes(manifest.integrationMode)) ||
      (manifest.updateChannel !== undefined && !['stable', 'prerelease'].includes(manifest.updateChannel))) fail('SPECTRE lifecycle manifest is invalid; refusing mutation');
  if (manifest.packageSha256 !== undefined && !/^[a-f0-9]{64}$/.test(manifest.packageSha256)) fail('SPECTRE package ownership record is invalid; refusing mutation');
  if (manifest.generations !== undefined &&
      (!Array.isArray(manifest.generations) || new Set(manifest.generations).size !== manifest.generations.length ||
       !manifest.generations.includes(manifest.installRoot) || manifest.generations.some(path => !isOwnedGenerationRoot(roots, path)))) {
    fail('SPECTRE generation ownership record is invalid; refusing mutation');
  }
  const rollbackTarget = manifest.rollbackTarget;
  if (rollbackTarget !== undefined && rollbackTarget !== null &&
      (rollbackTarget.schemaVersion !== 1 || !isOwnedGenerationId(rollbackTarget.generation) ||
       !isOwnedGenerationRoot(roots, rollbackTarget.installRoot) || !Array.isArray(manifest.generations) ||
       !manifest.generations.includes(rollbackTarget.installRoot) || rollbackTarget.generation === manifest.generation ||
       !versionTuple(rollbackTarget.version) || compareSemver(rollbackTarget.version, manifest.version) > 0 ||
       !/^[a-f0-9]{64}$/.test(rollbackTarget.packageSha256 ?? '') ||
       !['standalone', 'registered'].includes(rollbackTarget.integrationMode) ||
       !['stable', 'prerelease'].includes(rollbackTarget.updateChannel))) {
    fail('SPECTRE rollback receipt is invalid; refusing mutation');
  }
  if (manifest.browserCache !== undefined) {
    const cache = manifest.browserCache;
    if (!cache || cache.schemaVersion !== 1 || cache.name !== PLUGIN_NAME || cache.resource !== 'playwright-browser-cache' ||
        cache.path !== join(manifest.installRoot, 'browser-cache') || cache.relativePath !== 'browser-cache' ||
        cache.ownerGeneration !== manifest.generation || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(cache.playwrightVersion ?? '') ||
        !/^\d+$/.test(cache.chromiumRevision ?? '') || !/^\d+\.\d+\.\d+\.\d+$/.test(cache.browserVersion ?? '')) {
      fail('SPECTRE managed browser cache receipt is invalid; refusing mutation');
    }
    try {
      if (managedBrowserCachePath(manifest.installRoot) !== cache.path) throw new Error();
    } catch { fail('SPECTRE managed browser cache ownership is unverified; refusing mutation'); }
  }
  if (manifest.browserSmoke !== undefined) {
    const smoke = manifest.browserSmoke;
    const validDate = smoke?.checkedAt === null || (typeof smoke?.checkedAt === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(smoke.checkedAt) && !Number.isNaN(Date.parse(smoke.checkedAt)) && new Date(smoke.checkedAt).toISOString() === smoke.checkedAt);
    if (smoke?.schemaVersion !== 1 || smoke.source !== 'install_smoke' || !['verified', 'unavailable'].includes(smoke.status) || !validDate ||
        (smoke.status === 'verified' ? smoke.checkedAt === null || smoke.browser !== 'chromium' || smoke.reason !== null : smoke.checkedAt !== null || smoke.browser !== null || smoke.reason !== 'playwright_dependency_missing')) fail('SPECTRE browser smoke receipt is invalid; refusing mutation');
  }
  if (manifest.selfTest !== undefined) {
    const selfTest = manifest.selfTest;
    const validDate = typeof selfTest?.checkedAt === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(selfTest.checkedAt) &&
      !Number.isNaN(Date.parse(selfTest.checkedAt)) && new Date(selfTest.checkedAt).toISOString() === selfTest.checkedAt;
    if (selfTest?.schemaVersion !== 1 || selfTest.status !== 'verified' || selfTest.source !== 'staged_selftest' ||
        !validDate || !/^[0-9a-f-]{36}$/i.test(selfTest.runId ?? '') || selfTest.version !== manifest.version ||
        selfTest.inferenceRequests !== 0 || !selfTest.levels || ['S0', 'S1'].some(key => selfTest.levels[key] !== 'passed') ||
        ['S2', 'S3'].some(key => !['passed', 'failed', 'unsupported', 'not_run', 'blocked_by_host', 'inconclusive'].includes(selfTest.levels[key]))) {
      fail('SPECTRE model-independent selftest receipt is invalid; refusing mutation');
    }
  }
  try {
    const marker = JSON.parse(readFileSync(join(manifest.installRoot, '.spectre-generation.json'), 'utf8'));
    if (marker.name !== PLUGIN_NAME || marker.generation !== manifest.generation || realpathSync(manifest.installRoot) !== manifest.installRoot) throw new Error();
  } catch { fail('SPECTRE install generation marker is invalid; refusing mutation'); }
  if (manifest.cli) {
    if (manifest.cli.path !== launcherPath() || !isAbsolute(manifest.cli.nodePath) || !/^[a-f0-9]{64}$/.test(manifest.cli.sha256)) fail('SPECTRE CLI ownership record is invalid; refusing mutation');
    const cli = statOrNull(manifest.cli.path);
    if (cli && (!cli.isFile() || cli.isSymbolicLink() || createHash('sha256').update(readFileSync(manifest.cli.path)).digest('hex') !== manifest.cli.sha256)) fail('SPECTRE CLI launcher was modified; refusing mutation');
    validateManagedRuntime(roots, manifest.cli);
  }
  return manifest;
}

function integrationMode(manifest) {
  return manifest.integrationMode ?? 'registered';
}

function journalOldMode(journal) {
  return journal.oldIntegrationMode ?? (journal.oldRoot === null ? null : 'registered');
}

function journalNewMode(journal) {
  return journal.newIntegrationMode ?? 'registered';
}

function currentInstall(roots, inventory) {
  const manifest = statOrNull(roots.manifest) ? validateOwnedManifest(roots, readJson(roots.manifest, 'SPECTRE lifecycle manifest')) : null;
  const root = inventory === null ? null : registeredRoot(inventory);
  if (!manifest) {
    if (root) fail('an unowned OMP registration named omp-spectre already exists');
    return null;
  }
  if (integrationMode(manifest) === 'registered' ? root !== manifest.installRoot : root !== null) fail('OMP registration does not match the owned SPECTRE generation; refusing mutation');
  return manifest;
}

export function inspectLifecycle() {
  const roots = lifecycleRoots();
  try {
    verifyLifecycleRoots(roots);
    const manifestExists = Boolean(statOrNull(roots.manifest));
    const journalExists = Boolean(statOrNull(roots.journal));
    const inventoryResult = spawnSync('omp', ['plugin', 'list', '--json', '--scope', 'user'], { encoding: 'utf8', timeout: 2_000, maxBuffer: 1024 * 1024 });
    const ompMissing = inventoryResult.error?.code === 'ENOENT';
    const ompAvailable = !inventoryResult.error && inventoryResult.status === 0;
    if (!ompAvailable && !ompMissing) return { state: 'recovery_required' };
    let inventory = null;
    if (ompAvailable) {
      try { inventory = JSON.parse(inventoryResult.stdout); } catch { return { state: 'recovery_required' }; }
      if (!inventory || !Array.isArray(inventory.npm) || !Array.isArray(inventory.marketplace)) return { state: 'recovery_required' };
    }
    const manifest = manifestExists ? validateOwnedManifest(roots, readJson(roots.manifest, 'SPECTRE lifecycle manifest')) : null;
    const registration = inventory ? registeredRoot(inventory) : null;
    if (journalExists) {
      const journal = readJson(roots.journal, 'SPECTRE lifecycle journal');
      if (journal.name !== PLUGIN_NAME || typeof journal.newRoot !== 'string' || !(journal.oldRoot === null || typeof journal.oldRoot === 'string') ||
          !(journal.newIntegrationMode === undefined || ['standalone', 'registered'].includes(journal.newIntegrationMode)) ||
          !(journal.oldIntegrationMode === undefined || journal.oldIntegrationMode === null || ['standalone', 'registered'].includes(journal.oldIntegrationMode))) throw new Error();
      for (const path of [journal.oldRoot, journal.newRoot]) {
        if (path === null) continue;
        const generation = path.split('/').at(-1);
        if (!generation || path !== join(roots.generations, generation)) throw new Error();
        if (!statOrNull(path)) {
          if (path === journal.oldRoot) throw new Error();
          continue;
        }
        const marker = JSON.parse(readFileSync(join(path, '.spectre-generation.json'), 'utf8'));
        if (marker.name !== PLUGIN_NAME || marker.generation !== generation || realpathSync(path) !== path) throw new Error();
      }
      const oldCommitted = journal.oldRoot === null
        ? !manifestExists && registration === null
        : manifest?.installRoot === journal.oldRoot && integrationMode(manifest) === journalOldMode(journal) &&
          (journalOldMode(journal) === 'registered' ? registration === journal.oldRoot : registration === null);
      return { state: oldCommitted && (ompAvailable || journalOldMode(journal) === 'standalone' || journalOldMode(journal) === null) ? 'rolled_back' : 'recovery_required' };
    }
    if (!manifest) return { state: registration ? 'recovery_required' : 'not_installed' };
    if (manifest.cli && !statOrNull(manifest.cli.path)) return { state: 'recovery_required' };
    if (integrationMode(manifest) === 'standalone') return registration ? { state: 'recovery_required' } : { state: 'standalone' };
    if (!ompAvailable) return { state: 'recovery_required' };
    if (!registration) return { state: 'disabled' };
    return { state: currentInstall(roots, inventory) ? 'enabled' : 'not_installed' };
  } catch {
    return { state: 'recovery_required' };
  }
}
export function summarizeLifecycle(state) {
  const status = {
    enabled: 'verified',
    standalone: 'verified',
    disabled: 'deferred',
    not_installed: 'unavailable',
    rolled_back: 'rolled_back',
    recovery_required: 'degraded',
  }[state.state] ?? 'unverified';
  return {
    state: state.state,
    status,
    next_step: state.state === 'disabled'
      ? 'Enable the SPECTRE OMP plugin.'
      : state.state === 'recovery_required'
        ? 'Review lifecycle diagnostics.'
        : null,
  };
}
function projectSelfTestReceipt(manifest) {
  const receipt = manifest?.selfTest;
  if (!receipt) return {
    status: manifest ? 'unverified' : 'unavailable',
    checked_at: null,
    run_id: null,
    version: manifest?.version ?? null,
    levels: null,
    reason: manifest ? 'staged model-independent selftest receipt is missing' : 'no owned installation',
  };
  return {
    status: 'verified',
    checked_at: receipt.checkedAt,
    run_id: receipt.runId,
    version: receipt.version,
    levels: receipt.levels,
    reason: null,
  };
}

export function inspectSelfTestStatus() {
  const roots = lifecycleRoots();
  if (!statOrNull(roots.manifest)) return projectSelfTestReceipt(null);
  try { return projectSelfTestReceipt(validateOwnedManifest(roots, readJson(roots.manifest, 'SPECTRE lifecycle manifest'))); }
  catch { return { status: 'failed', checked_at: null, run_id: null, version: null, levels: null, reason: 'lifecycle receipt could not be verified' }; }
}

export async function inspectLifecycleDashboard() {
  const roots = lifecycleRoots();
  const state = inspectLifecycle();
  const history = exportLifecycleDiagnostics(dirname(roots.manifest));
  let manifest = null;
  try {
    if (statOrNull(roots.manifest)) manifest = validateOwnedManifest(roots, readJson(roots.manifest, 'SPECTRE lifecycle manifest'));
  } catch {}
  const inventoryResult = spawnSync('omp', ['plugin', 'list', '--json', '--scope', 'user'], { encoding: 'utf8', timeout: 2_000, maxBuffer: 1024 * 1024 });
  const ompStatus = inventoryResult.error?.code === 'ENOENT' ? 'unavailable' : inventoryResult.error || inventoryResult.status !== 0 ? 'failed' : 'verified';
  let registrationStatus = ompStatus;
  let registeredPath = null;
  if (ompStatus === 'verified') {
    try {
      const inventory = JSON.parse(inventoryResult.stdout);
      registeredPath = registeredRoot(inventory);
      registrationStatus = integrationMode(manifest ?? {}) === 'standalone' ? (registeredPath === null ? 'verified' : 'failed') : registeredPath === (manifest?.installRoot ?? null) ? 'verified' : 'failed';
    } catch { registrationStatus = 'failed'; }
  }
  const nodePath = manifest?.cli?.nodePath;
  const runtimeCheck = nodePath && statOrNull(nodePath)?.isFile()
    ? spawnSync(nodePath, ['--version'], { encoding: 'utf8', timeout: 2_000 })
    : null;
  const serviceStatus = await inspectServiceInstances().then(activity => ({
    status: activity.unfenced.length ? 'unverified' : 'verified',
    owned: activity.instances.map(({ pid, serviceName, dataPath, generation }) => ({ pid, service: serviceName, data_path: dataPath, generation })),
    unfenced: activity.unfenced.map(({ pid, serviceName, reason }) => ({ pid, service: serviceName, ownership: 'unverified', reason })),
  })).catch(() => ({ status: 'failed', owned: [], unfenced: [] }));
  const journal = statOrNull(roots.journal) ? readJson(roots.journal, 'SPECTRE lifecycle journal') : null;
  const lastOperation = history.records.at(-1) ?? null;
  const modelIndependentSelfTest = projectSelfTestReceipt(manifest);
  const retained = retainedResources(roots);
  return {
    schema_version: '1.0',
    model_independent_selftest: modelIndependentSelfTest,
    installation: {
      status: manifest ? (state.state === 'enabled' || state.state === 'standalone' ? 'verified' : state.state === 'disabled' ? 'deferred' : 'failed') : state.state === 'not_installed' ? 'unavailable' : 'failed',
      integration_mode: manifest ? integrationMode(manifest) : null,
      version: manifest?.version ?? null,
      path: manifest?.installRoot ?? null,
    },
    omp: { registration_status: registrationStatus, registered_path: registrationStatus === 'verified' ? registeredPath : null },
    dependencies: {
      node: { status: runtimeCheck && !runtimeCheck.error && runtimeCheck.status === 0 ? 'verified' : nodePath ? 'failed' : 'unavailable', path: nodePath ?? null, version: runtimeCheck?.stdout?.trim() || null },
      browser: {
        status: manifest ? 'unverified' : 'unavailable',
        reason: manifest ? 'current browser runtime has not been probed' : 'no owned installation',
        install_smoke: manifest?.browserSmoke ? {
          status: manifest.browserSmoke.status,
          checked_at: manifest.browserSmoke.checkedAt,
          browser: manifest.browserSmoke.browser,
          reason: manifest.browserSmoke.reason,
        } : { status: 'unverified', checked_at: null, browser: null, reason: 'historical smoke evidence is not recorded' },
      },
    },
    pending: {
      upgrade: { status: 'unavailable', reason: 'no authenticated release manifest is available' },
      migration: journal ? { status: 'deferred', operation: journal.operation ?? 'unknown' } : { status: 'verified', operation: 'none' },
    },
    services: serviceStatus,
    retained_resources: retained,
    last_operation: lastOperation,
    diagnostics: { ...history, model_independent_selftest: modelIndependentSelfTest },
    warnings: [serviceStatus.status === 'unverified' ? 'unfenced SPECTRE service process requires operator review' : null, history.status === 'failed' ? history.reason : null].filter(Boolean),
    blockers: [state.state === 'recovery_required' ? 'lifecycle recovery is required' : null, registrationStatus === 'unavailable' ? 'OMP is not available in this process' : null].filter(Boolean),
  };
}



function changeRegistration(expected, replacement) {
  if (registeredRoot(ompInventory()) !== expected) fail('OMP registration changed during lifecycle operation; refusing mutation');
  if (expected) {
    const removed = spawnSync('omp', ['plugin', 'uninstall', PLUGIN_NAME, '--scope', 'user'], { encoding: 'utf8' });
    if (removed.error || removed.status !== 0) fail(`OMP plugin removal failed${removed.stderr ? `: ${removed.stderr.trim()}` : ''}`);
    if (registeredRoot(ompInventory()) !== null) fail('OMP still reports SPECTRE registered after removal');
  }
  if (replacement) {
    const added = spawnSync('omp', ['plugin', 'install', replacement, '--scope', 'user'], { encoding: 'utf8' });
    if (added.error || added.status !== 0) fail(`OMP plugin install failed${added.stderr ? `: ${added.stderr.trim()}` : ''}`);
    if (registeredRoot(ompInventory()) !== replacement) fail('OMP registration did not resolve to the staged SPECTRE generation');
  }
}

function rollbackLifecycle(roots, journal) {
  if (journal.stateMigration) recoverStateMigration(journal.stateMigration, false);
  const inventory = ompInventory({ allowMissing: true });
  const oldMode = journalOldMode(journal);
  const newMode = journalNewMode(journal);
  if (inventory === null && [oldMode, newMode].includes('registered')) fail('OMP is unavailable; refusing recovery of a registered lifecycle transaction');
  const actual = inventory === null ? null : registeredRoot(inventory);
  const expectedOld = oldMode === 'registered' ? journal.oldRoot : null;
  const expectedNew = newMode === 'registered' ? journal.newRoot : null;
  if (actual !== expectedOld && actual !== expectedNew && actual !== null) fail('OMP registration changed outside lifecycle transaction; refusing rollback');
  if (actual === expectedNew && expectedNew !== expectedOld) changeRegistration(expectedNew, expectedOld);
  else if (actual === null && expectedOld !== null && expectedOld !== expectedNew) changeRegistration(null, expectedOld);
  if (journal.newRoot !== journal.oldRoot && journal.newRoot && statOrNull(journal.newRoot)) rmSync(journal.newRoot, { recursive: true, force: true });
  if (journal.stateMigration) cleanupStateMigration(journal.stateMigration);
  rmSync(roots.journal, { force: true });
}

function recoverLegacyMigration(roots, journal) {
  const backupRoot = join(dirname(roots.manifest), 'legacy-backups');
  if (journal.name !== PLUGIN_NAME || journal.operation !== 'legacy-migration' || journal.legacyName !== LEGACY_PLUGIN_NAME ||
      typeof journal.legacyPath !== 'string' || !isAbsolute(journal.legacyPath) ||
      typeof journal.backup !== 'string' || dirname(journal.backup) !== backupRoot || journal.backup !== resolve(journal.backup) ||
      !/^[a-f0-9]{64}$/.test(journal.backupDigest) ||
      typeof journal.newRoot !== 'string' || !isOwnedGenerationRoot(roots, journal.newRoot) ||
      (journal.launcher !== undefined && (!journal.launcher || journal.launcher.path !== launcherPath() ||
        !/^[a-f0-9]{64}$/.test(journal.launcher.sha256) || typeof journal.launcher.nodePath !== 'string' ||
        !isAbsolute(journal.launcher.nodePath)))) fail('legacy migration journal is invalid; refusing recovery');
  const backupInfo = statOrNull(journal.backup);
  if (!backupInfo?.isDirectory() || backupInfo.isSymbolicLink() || realpathSync(journal.backup) !== journal.backup || legacyTreeDigest(journal.backup) !== journal.backupDigest) fail('legacy migration backup is missing or changed; refusing recovery');
  assertNoActiveOmpSessions();
  const inventory = ompInventory();
  const legacy = pluginPath(inventory, LEGACY_PLUGIN_NAME);
  const current = registeredRoot(inventory);
  if ((legacy && legacy !== journal.legacyPath) || (current && current !== journal.newRoot)) fail('OMP inventory changed outside legacy migration; refusing recovery');
  const manifest = statOrNull(roots.manifest) ? readJson(roots.manifest, 'SPECTRE lifecycle manifest') : null;
  if (manifest?.installRoot === journal.newRoot && current === journal.newRoot && !legacy) {
    const launcher = launcherRecord(roots, manifest);
    if (launcher.record.path !== manifest.cli?.path || launcher.record.sha256 !== manifest.cli?.sha256 ||
        (journal.launcher && (journal.launcher.path !== launcher.record.path || journal.launcher.sha256 !== launcher.record.sha256))) fail('committed legacy migration launcher record is invalid');
    if (!statOrNull(launcher.record.path)) writeLauncher(launcher);
    verifyLauncher(launcher.record);
    rmSync(roots.journal, { force: true });
    return;
  }
  if (current === journal.newRoot) changeRegistration(journal.newRoot, null);
  if (!statOrNull(journal.legacyPath)) {
    mkdirSync(dirname(journal.legacyPath), { recursive: true });
    cpSync(journal.backup, journal.legacyPath, { recursive: true, errorOnExist: true, force: false });
  }
  if (legacyTreeDigest(journal.legacyPath) !== journal.backupDigest) fail('legacy install changed during recovery; refusing registration');
  if (!pluginPath(ompInventory(), LEGACY_PLUGIN_NAME)) setPluginRegistration(LEGACY_PLUGIN_NAME, journal.legacyPath, true);
  if (registeredRoot(ompInventory())) fail('SPECTRE registration remains after legacy migration rollback');
  if (journal.launcher) removeLauncher(journal.launcher);
  if (statOrNull(journal.newRoot)) rmSync(journal.newRoot, { recursive: true, force: true });
  rmSync(roots.journal, { force: true });
}

function recoverLifecycle(roots) {
  if (!statOrNull(roots.journal)) return;
  const journal = readJson(roots.journal, 'SPECTRE lifecycle journal');
  if (journal.operation === 'legacy-migration') {
    recoverLegacyMigration(roots, journal);
    return;
  }
  if (journal.name !== PLUGIN_NAME || typeof journal.newRoot !== 'string' || !(journal.oldRoot === null || typeof journal.oldRoot === 'string') ||
      !(journal.newIntegrationMode === undefined || ['standalone', 'registered'].includes(journal.newIntegrationMode)) ||
      !(journal.oldIntegrationMode === undefined || journal.oldIntegrationMode === null || ['standalone', 'registered'].includes(journal.oldIntegrationMode))) fail('SPECTRE lifecycle journal is invalid');
  if (journal.stateMigration) {
    if (journal.stateMigration.database !== dataPath(null) || journal.stateMigration.operationId !== journal.stateMigration.transactionId || !Number.isSafeInteger(journal.stateMigration.sourceVersion) || !Number.isSafeInteger(journal.stateMigration.targetVersion) || journal.stateMigration.targetVersion <= journal.stateMigration.sourceVersion || !['prepared', 'state-swapped'].includes(journal.stateMigration.phase)) fail('SPECTRE state migration journal is invalid');
    holdStateMigrationLock(journal.stateMigration.database);
  }
  for (const path of [journal.oldRoot, journal.newRoot]) {
    if (path === null) continue;
    if (!isOwnedGenerationRoot(roots, path)) fail('SPECTRE lifecycle journal path is invalid');
    const generation = basename(path);
    if (!statOrNull(path)) {
      if (path === journal.oldRoot) fail('SPECTRE previous generation is missing; refusing recovery');
      continue;
    }
    try {
      const marker = JSON.parse(readFileSync(join(path, '.spectre-generation.json'), 'utf8'));
      if (marker.name !== PLUGIN_NAME || marker.generation !== generation || realpathSync(path) !== path) throw new Error();
    } catch { fail('SPECTRE lifecycle journal generation marker is invalid'); }
  }
  const manifest = statOrNull(roots.manifest) ? readJson(roots.manifest, 'SPECTRE lifecycle manifest') : null;
  const committed = manifest?.installRoot === journal.newRoot && integrationMode(manifest) === journalNewMode(journal) &&
    (!journal.stateMigration || manifest.stateMigration?.transactionId === journal.stateMigration.transactionId && manifest.stateMigration?.schemaVersion === journal.stateMigration.targetVersion && manifest.stateMigration?.digest === journal.stateMigration.stagedIdentity.sha256);
  if (committed) {
    const inventory = ompInventory({ allowMissing: true });
    if (inventory === null ? journalNewMode(journal) !== 'standalone' : (journalNewMode(journal) === 'registered' ? registeredRoot(inventory) !== journal.newRoot : registeredRoot(inventory) !== null)) fail('committed SPECTRE generation does not match OMP inventory');
    if (journal.stateMigration) {
      recoverStateMigration(journal.stateMigration, true);
      cleanupStateMigration(journal.stateMigration);
    }
    rmSync(roots.journal, { force: true });
    return;
  }
  rollbackLifecycle(roots, journal);
}
function packPackage(source, version, packDirectory) {
  mkdirSync(packDirectory);
  const sourceLock = join(source, 'package-lock.json');
  const lockInfo = statOrNull(sourceLock);
  if (!lockInfo?.isFile() || lockInfo.isSymbolicLink()) throw new Error('SPECTRE source package must include a regular package-lock.json');
  const lockBytes = readFileSync(sourceLock);
  const lock = JSON.parse(lockBytes);
  const sourceManifest = readJson(join(source, 'package.json'), 'SPECTRE source package manifest');
  if (sourceManifest.spectre?.updateContract?.packageLockSha512 !== createHash('sha512').update(lockBytes).digest('hex')) throw new Error('SPECTRE source package lockfile digest does not match its update contract');
  if (lock.lockfileVersion !== 3 || lock.name !== PLUGIN_NAME || lock.version !== version || lock.packages?.['']?.name !== PLUGIN_NAME || lock.packages[''].version !== version) throw new Error('SPECTRE package lockfile identity or version is incompatible');
  const packed = spawnSync('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', packDirectory, source], {
    cwd: source, encoding: 'utf8', timeout: 120_000, maxBuffer: 4 * 1024 * 1024
  });
  if (packed.error || packed.status !== 0) throw new Error(`npm pack failed${packed.stderr ? `: ${packed.stderr.trim()}` : ''}`, { cause: packed.error });
  let metadata;
  try {
    const result = JSON.parse(packed.stdout);
    if (!Array.isArray(result) || result.length !== 1 || result[0].name !== PLUGIN_NAME || typeof result[0].filename !== 'string') throw new Error();
    metadata = result[0];
  } catch {
    throw new Error('npm pack returned invalid SPECTRE package metadata');
  }
  if (metadata.version !== version || metadata.filename !== basename(metadata.filename)) throw new Error('npm pack returned unexpected SPECTRE package identity');
  const archive = join(packDirectory, metadata.filename);
  if (!statOrNull(archive)?.isFile() || dirname(realpathSync(archive)) !== realpathSync(packDirectory)) throw new Error('npm pack archive is missing or outside its staging directory');
  const archiveBytes = readFileSync(archive);
  const integrity = `sha512-${createHash('sha512').update(archiveBytes).digest('base64')}`;
  if (metadata.integrity !== integrity) throw new Error('npm pack artifact integrity is missing or invalid');
  return { archive, lock: lockBytes, sha256: createHash('sha256').update(archiveBytes).digest('hex'), integrity };
}

function handoffUpdate(options) {
  const packageInfo = readPackage(options.source);
  validateUpdateCompatibility(packageInfo);
  verifyNoDowngrade(packageInfo.version, installedUpdateState().manifest.version);
  const temporary = mkdtempSync(join(tmpdir(), 'spectre-update-handoff-'));
  try {
    const artifact = packPackage(packageInfo.source, packageInfo.version, join(temporary, 'pack'));
    if (!artifact.integrity.startsWith('sha512-')) fail('candidate npm-pack provenance is invalid');
    const candidate = join(temporary, 'candidate');
    mkdirSync(candidate);
    const extracted = spawnSync('tar', ['-xzf', artifact.archive, '-C', candidate, '--strip-components=1', '--no-same-owner', '--no-same-permissions'], {
      encoding: 'utf8', timeout: 60_000, maxBuffer: 1024 * 1024
    });
    if (extracted.error || extracted.status !== 0) fail(`candidate package extraction failed${extracted.stderr ? `: ${extracted.stderr.trim()}` : ''}`);
    writeFileSync(join(candidate, 'package-lock.json'), artifact.lock, { flag: 'wx' });
    const verified = readPackage(candidate);
    if (verified.version !== packageInfo.version || verified.lockfileVersion !== packageInfo.lockfileVersion ||
        verified.lockSha512 !== packageInfo.lockSha512 ||
        verified.engines?.node !== packageInfo.engines?.node || JSON.stringify(verified.updateContract) !== JSON.stringify(packageInfo.updateContract)) {
      fail('packed candidate metadata does not match the validated update contract');
    }
    const entry = join(candidate, verified.updateContract.entrypoint);
    if (!lstatSync(entry).isFile()) fail('packed candidate lifecycle entrypoint is not a regular file');
    appendLifecycleDiagnostic(dirname(lifecycleRoots().manifest), {
      operation: 'update_handoff',
      status: 'verified',
      result: 'incoming_lifecycle_handoff_verified',
      duration_ms: 0,
      version: verified.version,
      warnings: [`candidate archive sha256=${artifact.sha256}`, `candidate integrity=${artifact.integrity}`, `target=${verified.updateContract.platform}`]
    });
    const handoffNonce = randomUUID();
    const args = [entry, 'update', '--source', candidate, ...(options.channel ? ['--channel', options.channel] : []), '--internal-update-handoff', handoffNonce, ...(options.json ? ['--json'] : [])];
    const childEnv = { ...process.env, SPECTRE_UPDATE_HANDOFF_NONCE: handoffNonce };
    delete childEnv.SPECTRE_INTERNAL_UPDATE_HANDOFF;
    const result = spawnSync(process.execPath, args, {
      cwd: process.cwd(),
      env: childEnv,
      stdio: 'inherit',
      timeout: 900_000
    });
    if (result.error) fail(`incoming SPECTRE lifecycle failed to start (${result.error.code ?? 'spawn_failed'})`);
    return result.status ?? 1;
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

function installedUpdateState() {
  const roots = lifecycleRoots();
  verifyLifecycleRoots(roots);
  const inventory = ompInventory({ allowMissing: true });
  const manifest = currentInstall(roots, inventory);
  if (!manifest) fail('automatic update requires an installed SPECTRE generation');
  return { roots, inventory, manifest };
}

async function persistUpdateChannel(state, channel) {
  await withServiceUpdateGate(async () => {
    const activity = await inspectServiceInstances();
    if (activity.unfenced.length) fail('update deferred: an unfenced SPECTRE service process is running');
      assertNoActiveLiveLabWork(activity, 'update');
    if (activity.instances.length) fail('update deferred: a SPECTRE service is running');
    const current = currentInstall(state.roots, state.inventory);
    if (!current || current.generation !== state.manifest.generation) fail('SPECTRE installation changed during update-channel selection');
    atomicJson(state.roots.manifest, { ...current, updateChannel: channel });
  });
}

async function updateFromGitHub(options, checkOnly = false) {
  const state = installedUpdateState();
  const channel = options.channel ?? state.manifest.updateChannel ?? 'stable';
  if (!['stable', 'prerelease'].includes(channel)) fail('SPECTRE update channel must be stable or prerelease');
  const controller = new AbortController();
  const abort = signal => {
    const error = new Error(`SPECTRE update acquisition interrupted by ${signal}`);
    error.exitCode = signal === 'SIGINT' ? 130 : 143;
    controller.abort(error);
  };
  const onInterrupt = () => abort('SIGINT');
  const onTerminate = () => abort('SIGTERM');
  process.once('SIGINT', onInterrupt);
  process.once('SIGTERM', onTerminate);
  let temporary;
  let incomingHandoffStarted = false;
  try {
    const releases = await fetchReleaseList({ signal: controller.signal });
    const candidate = selectRelease(releases, { channel, currentVersion: state.manifest.version, platform: `${process.platform}-${process.arch}`, targetVersion: options.version });
    const noCandidateReason = options.version
      ? `requested ${channel} release ${options.version} is not available or is not newer`
      : `no compatible higher ${channel} SPECTRE release is published`;
    if (checkOnly) return {
      ready: Boolean(candidate),
      version: state.manifest.version,
      channel,
      candidateVersion: candidate?.version ?? null,
      requestedVersion: options.version ?? null,
      reason: candidate ? `newer ${channel} release ${candidate.version} is available` : noCandidateReason,
    };
    if (!candidate) {
      const channelChanged = options.channel !== undefined && options.channel !== null &&
        (state.manifest.updateChannel ?? 'stable') !== channel;
      if (channelChanged) await persistUpdateChannel(state, channel);
      return { ready: false, updated: false, version: state.manifest.version, channel, channelChanged, requestedVersion: options.version ?? null, reason: noCandidateReason };
    }
    temporary = mkdtempSync(join(tmpdir(), 'spectre-release-'));
    const acquired = await downloadReleaseCandidate(candidate, temporary, { signal: controller.signal });
    incomingHandoffStarted = true;
    return handoffUpdate({ ...options, source: acquired.source, channel });
  } catch (error) {
    if (!checkOnly && !incomingHandoffStarted && error instanceof Error) error.spectrePrivateDiagnosticOnly = true;
    if (controller.signal.aborted) throw controller.signal.reason ?? error;
    throw error;
  } finally {
    process.off('SIGINT', onInterrupt);
    process.off('SIGTERM', onTerminate);
    if (temporary) rmSync(temporary, { recursive: true, force: true });
  }
}
function parseStagedSelfTest(stdout, status, expectedVersion, browserCachePath, browserCache) {
  let report;
  try { report = JSON.parse(stdout); } catch {}
  const statuses = new Set(['passed', 'failed', 'unsupported', 'not_run', 'blocked_by_host', 'inconclusive']);
  const validDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value;
  const validLevel = value => value && statuses.has(value.status) && Array.isArray(value.checks);
  if (!report || report.schema_version !== '1.0' || report.operation !== 'selftest' || report.product !== 'SPECTRE' ||
      report.version !== expectedVersion || !/^[0-9a-f-]{36}$/i.test(report.run_id ?? '') ||
      !validDate(report.started_at) || !validDate(report.completed_at) || report.truncated !== false ||
      report.inference_requests !== 0 || !Array.isArray(report.artifacts) ||
      !['S0', 'S1', 'S2', 'S3'].every(key => validLevel(report.levels?.[key]))) {
    throw new Error('SPECTRE staged selftest returned an invalid or incomplete report');
  }
  const required = ['S0', 'S1'].map(key => report.levels[key]);
  if (status !== 0 || required.some(level => level.status !== 'passed' || level.reason !== null || level.checks.length === 0 ||
      level.checks.some(item => item?.status !== 'passed'))) {
    const failures = [
      ...required.map(level => level.reason).filter(reason => typeof reason === 'string'),
      ...required.flatMap(level => level.checks).filter(item => item?.status !== 'passed')
        .map(item => `${item.id}: ${String(item.summary ?? 'check failed').slice(0, 160)}`),
    ].slice(0, 6).join('; ');
    throw new Error(`SPECTRE staged selftest did not pass required S0/S1 checks (run_id=${report.run_id}${failures ? `; ${failures}` : ''})`);
  }
  const chromiumCheck = report.levels.S0.checks.find(item => item?.id === 'chromium_dependency');
  const browserCheck = report.levels.S1.checks.find(item => item?.id === 'browser_dom');
  const executablePath = typeof chromiumCheck?.path === 'string' ? resolve(chromiumCheck.path) : '';
  const relativeExecutable = executablePath ? relative(browserCachePath, executablePath) : '..';
  if (chromiumCheck?.status !== 'passed' || relativeExecutable === '' || relativeExecutable.startsWith('..') ||
      isAbsolute(relativeExecutable) || browserCheck?.status !== 'passed' ||
      browserCheck.browser_version !== browserCache.browserVersion) {
    throw new Error('SPECTRE staged selftest did not verify the pinned Chromium binary inside the managed browser cache');
  }
  return {
    schemaVersion: 1,
    status: 'verified',
    source: 'staged_selftest',
    checkedAt: report.completed_at,
    runId: report.run_id,
    version: report.version,
    levels: Object.fromEntries(['S0', 'S1', 'S2', 'S3'].map(key => [key, report.levels[key].status])),
    inferenceRequests: 0,
  };
}

function stagePackage(artifact, destination, expectedVersion, generation) {
  mkdirSync(destination);
  const extracted = spawnSync('tar', ['-xzf', artifact.archive, '-C', destination, '--strip-components=1', '--no-same-owner', '--no-same-permissions'], {
    encoding: 'utf8', timeout: 60_000, maxBuffer: 1024 * 1024
  });
  if (extracted.error || extracted.status !== 0) throw new Error(`SPECTRE package extraction failed${extracted.stderr ? `: ${extracted.stderr.trim()}` : ''}`, { cause: extracted.error });
  const manifest = JSON.parse(readFileSync(join(destination, 'package.json'), 'utf8'));
  if (!manifest.dependencies?.playwright) throw new Error('SPECTRE staged package is missing its required Playwright dependency');
  writeFileSync(join(destination, 'package-lock.json'), artifact.lock, { flag: 'wx' });
  const installed = spawnSync('npm', ['ci', '--omit=dev', '--ignore-scripts'], {
    cwd: destination, encoding: 'utf8', timeout: 300_000, maxBuffer: 4 * 1024 * 1024
  });
  if (installed.error || installed.status !== 0) throw new Error(`SPECTRE browser dependency installation failed${installed.stderr ? `: ${installed.stderr.trim()}` : ''}`, { cause: installed.error });
  const playwrightManifest = JSON.parse(readFileSync(join(destination, 'node_modules', 'playwright', 'package.json'), 'utf8'));
  const chromium = JSON.parse(readFileSync(join(destination, 'node_modules', 'playwright-core', 'browsers.json'), 'utf8')).browsers.find(browser => browser.name === 'chromium');
  if (playwrightManifest.version !== manifest.dependencies.playwright || !chromium ||
      typeof chromium.revision !== 'string' || typeof chromium.browserVersion !== 'string') {
    throw new Error('SPECTRE pinned Playwright Chromium metadata is invalid');
  }
  const browserCachePath = join(destination, 'browser-cache');
  mkdirSync(browserCachePath, { mode: 0o700 });
  chmodSync(browserCachePath, 0o700);
  const browserCache = {
    schemaVersion: 1,
    name: PLUGIN_NAME,
    resource: 'playwright-browser-cache',
    relativePath: 'browser-cache',
    ownerGeneration: generation,
    playwrightVersion: playwrightManifest.version,
    chromiumRevision: chromium.revision,
    browserVersion: chromium.browserVersion,
  };
  const browserEnv = { ...process.env, PLAYWRIGHT_BROWSERS_PATH: browserCachePath };
  const browser = spawnSync(process.execPath, [join(destination, 'node_modules', 'playwright', 'cli.js'), 'install', 'chromium'], {
    cwd: destination, env: browserEnv, encoding: 'utf8', timeout: 300_000, maxBuffer: 4 * 1024 * 1024
  });
  if (browser.error || browser.status !== 0) throw new Error(`SPECTRE Chromium installation failed${browser.stderr ? `: ${browser.stderr.trim()}` : ''}`, { cause: browser.error });
  writeFileSync(join(browserCachePath, '.spectre-browser-cache.json'), `${JSON.stringify(browserCache)}\n`, { flag: 'wx', mode: 0o600 });
  const selftest = spawnSync(process.execPath, [join(destination, 'bin', 'spectre.mjs'), 'selftest', '--json'], {
    cwd: destination, env: browserEnv, encoding: 'utf8', timeout: 300_000, maxBuffer: 4 * 1024 * 1024
  });
  if (selftest.error) throw new Error(`SPECTRE staged selftest could not start (${selftest.error.code ?? 'spawn_failed'})`, { cause: selftest.error });
  const selfTest = parseStagedSelfTest(selftest.stdout, selftest.status, expectedVersion, browserCachePath, browserCache);
  return {
    browserSmoke: { schemaVersion: 1, status: 'verified', source: 'install_smoke', checkedAt: selfTest.checkedAt, browser: 'chromium', reason: null },
    selfTest,
    browserCache,
  };
}

export function assertNoActiveLiveLabWork(activity, operation = 'update') {
  for (const instance of activity.instances) {
    const dataPath = instance.dataPath;
    let info;
    try { info = typeof dataPath === 'string' ? lstatSync(dataPath) : null; } catch {}
    if (!info?.isFile() || info.isSymbolicLink()) fail(`${operation} deferred: cannot verify active SPECTRE browser-session state`);
    let database;
    let active = null;
    try {
      database = new DatabaseSync(dataPath, { readOnly: true, timeout: 1_000 });
      active = Boolean(database.prepare("SELECT 1 FROM records WHERE kind = 'session' AND json_extract(payload, '$.state') IN ('created', 'starting', 'ready', 'busy', 'closing') LIMIT 1").get()) ||
        Boolean(database.prepare("SELECT 1 FROM records WHERE kind = 'lab_workflow' AND json_extract(payload, '$.state') IN ('planning', 'candidate_work', 'reviewer_review', 'integrator_acceptance') LIMIT 1").get());
    } catch { active = null; }
    try { database?.close(); } catch { active = null; }
    if (active === null) fail(`${operation} deferred: cannot verify active SPECTRE browser-session state`);
    if (active) fail(`${operation} deferred: a SPECTRE browser session or Live Lab workflow is active`);
  }
}

function activateLegacyMigration(roots, legacy, installRoot, generation, packageInfo, packageSha256, launcher, authorizeLegacyPath, browserSmoke, selfTest, browserCache, updateChannel) {
  if (!authorizeLegacyPath) fail(`legacy install found at ${legacy.path}; preserve it or pass --authorize-legacy-path ${legacy.path} to migrate this exact registration`);
  let authorized;
  try { authorized = realpathSync(absolutePath(authorizeLegacyPath, '--authorize-legacy-path')); } catch { fail('--authorize-legacy-path must identify an existing directory'); }
  if (authorized !== legacy.path) fail(`legacy path mismatch; discovered ${legacy.path}`);
  const inventory = ompInventory();
  const marketplace = inventory.marketplace.filter(row => row?.name === LEGACY_PLUGIN_NAME || row?.id?.split('@')[0] === LEGACY_PLUGIN_NAME);
  if (marketplace.length) fail('legacy marketplace registration found; refusing migration');
  if (pluginPath(inventory, LEGACY_PLUGIN_NAME) !== legacy.path || registeredRoot(inventory)) fail('OMP inventory changed before legacy migration');
  assertNoActiveOmpSessions();
  const { backup, backupDigest } = installLegacyBackup(roots, legacy);
  const journal = {
    name: PLUGIN_NAME, operation: 'legacy-migration', legacyName: LEGACY_PLUGIN_NAME,
    legacyPath: legacy.path, legacyRawPath: legacy.rawPath, backup, backupDigest, newRoot: installRoot, launcher: launcher.record
  };
  atomicJson(roots.journal, journal);
  try {
    assertNoActiveOmpSessions();
    const beforeRemoval = ompInventory();
    if (pluginPath(beforeRemoval, LEGACY_PLUGIN_NAME) !== legacy.path || registeredRoot(beforeRemoval)) fail('OMP inventory changed during legacy migration');
    setPluginRegistration(LEGACY_PLUGIN_NAME, legacy.path, false);
    if (process.env.SPECTRE_TEST_CRASH_AFTER_LEGACY_UNREGISTER === '1') process.exit(86);
    assertNoActiveOmpSessions();
    if (pluginPath(ompInventory(), LEGACY_PLUGIN_NAME)) fail('legacy OMP registration remains after removal');
    changeRegistration(null, installRoot);
    writeLauncher(launcher);
    verifyLauncher(launcher.record);
    if (process.env.SPECTRE_TEST_FAIL_BEFORE_MANIFEST_COMMIT === '1') throw new Error('activation failed before lifecycle manifest commit by test request');
    const generations = [installRoot];
  atomicJson(roots.manifest, { name: PLUGIN_NAME, integrationMode: 'registered', updateChannel, generation, installRoot, generations, version: packageInfo.version, packageSha256, cli: launcher.record, browserSmoke, selfTest, browserCache: { ...browserCache, path: join(installRoot, browserCache.relativePath) } });
    rmSync(roots.journal, { force: true });
    return { installed: true, updated: false, migrated: true, backup, generation, installRoot, version: packageInfo.version };
  } catch (error) {
    recoverLegacyMigration(roots, journal);
    throw error;
  }
}
async function lifecycleInstall(sourceValue, updating, authorizeLegacyPath = null, requestedUpdateChannel = null, rollback = null) {
  const explicitInstall = !updating;
  const packageInfo = readPackage(sourceValue);
  const roots = lifecycleRoots();
  verifyLifecycleRoots(roots);
  if (statOrNull(roots.journal)) {
    await withServiceUpdateGate(async () => {
      const activity = await inspectServiceInstances();
      if (activity.unfenced.length) fail('update deferred: an unfenced SPECTRE service process is running');
      assertNoActiveLiveLabWork(activity, 'update');
      if (activity.instances.length) fail('update deferred: a SPECTRE service is running');
      recoverLifecycle(roots);
    });
  }
  const inventory = process.env.SPECTRE_STANDALONE_INSTALL === '1' ? null : ompInventory({ allowMissing: true });
  const previous = currentInstall(roots, inventory);
  if (previous) {
    updating = true;
    if (rollback) {
      if (previous.generation !== rollback.fromGeneration) fail('SPECTRE installation changed before rollback could activate');
    } else verifyNoDowngrade(packageInfo.version, previous.version);
  }
  const updateChannel = requestedUpdateChannel ?? previous?.updateChannel ?? 'stable';
  if (!['stable', 'prerelease'].includes(updateChannel)) fail('SPECTRE update channel must be stable or prerelease');
  if (updating) validateUpdateCompatibility(packageInfo);
  const targetIntegrationMode = rollback?.target.integrationMode ?? (previous && !explicitInstall ? integrationMode(previous) : inventory === null ? 'standalone' : 'registered');
  const pendingLegacy = inventory && !updating && !previous ? legacyRegistration(inventory) : null;
  if (pendingLegacy && !authorizeLegacyPath) fail(`legacy install found at ${pendingLegacy.path}; preserve it or pass --authorize-legacy-path ${pendingLegacy.path} to migrate this exact registration`);
  if (pendingLegacy) {
    let authorized;
    try { authorized = realpathSync(absolutePath(authorizeLegacyPath, '--authorize-legacy-path')); } catch { fail('--authorize-legacy-path must identify an existing directory'); }
    if (authorized !== pendingLegacy.path) fail(`legacy path mismatch; discovered ${pendingLegacy.path}`);
    assertNoActiveOmpSessions();
  }
  const launcher = launcherRecord(roots, previous);
  if (updating && !previous) fail('cannot update SPECTRE because no owned installation exists');
  if (!updating && previous && previous.version !== packageInfo.version) fail('SPECTRE is already installed; use update --source');
  const source = packageInfo.source;
  const generationsRoot = resolve(roots.generations);
  if (!rollback && (source === generationsRoot || source.startsWith(`${generationsRoot}/`) || generationsRoot.startsWith(`${source}/`))) fail('--source must not overlap the SPECTRE install root');
  mkdirSync(roots.generations, { recursive: true });
  mkdirSync(dirname(roots.manifest), { recursive: true });
  const generation = `${Date.now()}-${randomUUID()}`;
  const temporary = join(roots.generations, `.stage-${generation}`);
  const packDirectory = join(roots.generations, `.pack-${generation}`);
  const installRoot = join(roots.generations, generation);
  let artifact;
  let browserSmoke;
  let selfTest;
  let browserCache;
  try {
    artifact = packPackage(source, packageInfo.version, packDirectory);
    if (rollback && artifact.sha256 !== rollback.target.packageSha256) fail('previous SPECTRE generation does not match its rollback receipt');
    if (previous?.integrationMode === targetIntegrationMode && previous?.version === packageInfo.version && previous.packageSha256 === artifact.sha256) {
      if (!statOrNull(launcher.record.path)) writeLauncher(launcher);
      verifyLauncher(launcher.record);
      atomicJson(roots.manifest, { ...previous, integrationMode: targetIntegrationMode, updateChannel, packageSha256: artifact.sha256, cli: launcher.record });
      return { installed: true, updated: false, generation: previous.generation, installRoot: previous.installRoot, version: previous.version };
    }
    if (!updating && previous && !(integrationMode(previous) === 'standalone' && targetIntegrationMode === 'registered' && previous.version === packageInfo.version && previous.packageSha256 === artifact.sha256)) fail('SPECTRE is already installed; use update --source');
    ({ browserSmoke, selfTest, browserCache } = stagePackage(artifact, temporary, packageInfo.version, generation));
    writeFileSync(join(temporary, '.spectre-generation.json'), `${JSON.stringify({ name: PLUGIN_NAME, generation, version: packageInfo.version, browserCache })}\n`, { flag: 'wx', mode: 0o444 });
    renameSync(temporary, installRoot);
  } catch (error) {
    rmSync(temporary, { recursive: true, force: true });
    throw error;
  } finally {
    rmSync(packDirectory, { recursive: true, force: true });
  }
  const health = spawnSync(process.execPath, [join(installRoot, 'bin', 'spectre.mjs'), 'version'], { encoding: 'utf8' });
  if (health.error || health.status !== 0) {
    rmSync(installRoot, { recursive: true, force: true });
    fail('staged SPECTRE package failed its health check');
  }
  if (!updating) {
    const legacy = inventory && legacyRegistration(inventory);
    if (legacy) return activateLegacyMigration(roots, legacy, installRoot, generation, packageInfo, artifact.sha256, launcher, authorizeLegacyPath, browserSmoke, selfTest, browserCache, updateChannel);
  }
  try {
    const activate = async () => {
      const stateDatabase = dataPath(null);
      const stateMigration = updating
        ? await prepareStateMigration(installRoot, stateDatabase, join(dirname(stateDatabase), `.spectre-migration-${randomUUID()}`))
        : null;
      const journal = {
        name: PLUGIN_NAME,
        oldRoot: previous?.installRoot ?? null,
        newRoot: installRoot,
        oldIntegrationMode: previous ? integrationMode(previous) : null,
        newIntegrationMode: targetIntegrationMode,
        ...(stateMigration ? { stateMigration } : {})
      };
      try { atomicJson(roots.journal, journal); }
      catch (error) { if (stateMigration) cleanupStateMigration(stateMigration); throw error; }
      if (process.env.SPECTRE_TEST_CRASH_AFTER_JOURNAL === '1') process.exit(86);
      let launcherWritten = false;
      try {
        if (stateMigration) {
          swapStateMigration(stateMigration);
          stateMigration.phase = 'state-swapped';
          atomicJson(roots.journal, journal);
          if (process.env.SPECTRE_TEST_CRASH_AFTER_STATE_SWAP === '1') process.exit(86);
        }
        if (targetIntegrationMode === 'registered') changeRegistration(previous && integrationMode(previous) === 'registered' ? previous.installRoot : null, installRoot);
        if (process.env.SPECTRE_TEST_FAIL_ACTIVATION === '1') throw new Error('activation failed by test request');
        if (stateMigration && process.env.SPECTRE_TEST_FAIL_BEFORE_MANIFEST_COMMIT === '1') throw new Error('activation failed before lifecycle manifest commit by test request');
        const currentLauncher = statOrNull(launcher.record.path);
        if (!currentLauncher || createHash('sha256').update(readFileSync(launcher.record.path)).digest('hex') !== launcher.record.sha256) {
          writeLauncher(launcher);
          launcherWritten = true;
        }
        verifyLauncher(launcher.record);
        if (targetIntegrationMode === 'standalone' && process.env.SPECTRE_STANDALONE_INSTALL !== '1' && ompInventory({ allowMissing: true }) !== null) fail('OMP became available during standalone activation; refusing to commit an unregistered installation');
        const generations = [...new Set([...(previous?.generations ?? (previous ? [previous.installRoot] : [])), installRoot])];
        const rollbackTarget = previous && compareSemver(previous.version, packageInfo.version) <= 0 && /^[a-f0-9]{64}$/.test(previous.packageSha256 ?? '') ? {
          schemaVersion: 1,
          generation: previous.generation,
          installRoot: previous.installRoot,
          version: previous.version,
          packageSha256: previous.packageSha256,
          integrationMode: integrationMode(previous),
          updateChannel: previous.updateChannel ?? 'stable',
        } : null;
        atomicJson(roots.manifest, {
          name: PLUGIN_NAME, integrationMode: targetIntegrationMode, updateChannel, generation, installRoot, generations,
          version: packageInfo.version, packageSha256: artifact.sha256, rollbackTarget, cli: launcher.record,
          browserSmoke, selfTest, browserCache: { ...browserCache, path: join(installRoot, browserCache.relativePath) },
          ...(stateMigration ? { stateMigration: { transactionId: stateMigration.transactionId, schemaVersion: stateMigration.targetVersion, digest: stateMigration.stagedIdentity.sha256 } } : {}),
        });
        if (stateMigration) {
          recoverStateMigration(stateMigration, true);
          cleanupStateMigration(stateMigration);
        }
        rmSync(roots.journal, { force: true });
        return { installed: true, updated: Boolean(previous), generation, installRoot, version: packageInfo.version };
      } catch (error) {
        try {
          recoverLifecycle(roots);
        } catch (recoveryError) {
          throw new AggregateError([error, recoveryError], `Activation failed: ${error.message}; recovery failed: ${recoveryError.message}`, { cause: error });
        }
        if (launcherWritten && !previous?.cli) removeLauncher(launcher.record);
        throw error;
      }
    };
    if (!updating) return await activate();
    return await withServiceUpdateGate(async () => {
      const activity = await inspectServiceInstances();
      if (activity.unfenced.length) fail('update deferred: an unfenced SPECTRE service process is running');
      assertNoActiveLiveLabWork(activity, 'update');
      if (activity.instances.length) fail('update deferred: a SPECTRE service is running');
      return activate();
    });
  } catch (error) {
    if (!statOrNull(roots.journal)) rmSync(installRoot, { recursive: true, force: true });
    throw error;
  }
}


async function lifecycleRollback() {
  const roots = lifecycleRoots();
  verifyLifecycleRoots(roots);
  const current = currentInstall(roots, ompInventory({ allowMissing: true }));
  if (!current) fail('SPECTRE is not installed; rollback is unavailable');
  const target = current.rollbackTarget;
  if (!target || !current.generations?.includes(target.installRoot)) fail('no previous verified SPECTRE generation is available for rollback');
  let marker;
  try {
    const info = lstatSync(target.installRoot);
    if (!info.isDirectory() || info.isSymbolicLink() || realpathSync(target.installRoot) !== target.installRoot) throw new Error();
    marker = readJson(join(target.installRoot, '.spectre-generation.json'), 'previous SPECTRE generation marker');
  } catch { fail('previous SPECTRE generation is missing or unsafe; refusing rollback'); }
  if (marker.name !== PLUGIN_NAME || marker.generation !== target.generation || marker.version !== target.version) {
    fail('previous SPECTRE generation marker does not match its rollback receipt');
  }
  const result = await lifecycleInstall(target.installRoot, true, null, target.updateChannel, {
    fromGeneration: current.generation,
    target,
  });
  return { ...result, rolledBack: true, fromVersion: current.version };
}

function parseArgs(args) {
  const command = ['install', 'update', 'rollback', 'uninstall'].includes(args[0]) ? args[0] : null;
  const start = command ? 1 : 0;
  const options = { command, json: false, check: false, apply: false, source: null, target: null, mode: null, data: null, confirmation: null, authorizeLegacyPath: null, internalHandoff: null, channel: null, version: null };
  for (let index = start; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--json') { if (options.json) fail('duplicate option --json'); options.json = true; continue; }
    if (arg === '--check') { if (options.check) fail('duplicate option --check'); options.check = true; continue; }
    if (arg === '--apply') { if (options.apply) fail('duplicate option --apply'); options.apply = true; continue; }
    if (arg === '--keep-data' || arg === '--purge') { if (options.mode) fail('choose exactly one uninstall mode'); options.mode = arg === '--purge' ? 'purge-data' : 'keep-data'; continue; }
    if (['--source', '--target', '--data', '--confirm', '--confirmation', '--authorize-legacy-path', '--internal-update-handoff', '--channel', '--version'].includes(arg)) {
      const key = arg === '--confirm' || arg === '--confirmation' ? 'confirmation' : arg === '--authorize-legacy-path' ? 'authorizeLegacyPath' : arg === '--internal-update-handoff' ? 'internalHandoff' : arg.slice(2);
      if (options[key] !== null) fail(`duplicate option ${arg}`);
      const value = args[++index];
      if (!value || value.startsWith('-')) fail(`${arg} needs a value`);
      options[key] = value;
      continue;
    }
    if (arg === '--help' || arg === '-h') return { help: true };
    fail(`unknown option ${arg}`);
  }
  return options;
}

async function executeCli(options) {
  if (options.help) {
    console.log('Usage: spectre install --source <local-package-dir> [--channel stable|prerelease] [--authorize-legacy-path <exact-path>]\n       spectre update [--channel stable|prerelease] [--version VERSION] [--check] [--json]\n       spectre update --source <local-package-dir> [--channel stable|prerelease]\n       spectre rollback\n       spectre uninstall [--keep-data]\n       spectre uninstall --purge --confirm "PURGE SPECTRE DATA"');
    return 0;
  }
  if (options.internalHandoff !== null &&
      (options.command !== 'update' || options.check || options.apply || options.internalHandoff !== process.env.SPECTRE_UPDATE_HANDOFF_NONCE)) {
    fail('invalid internal update handoff');
  }
  if (options.version !== null && options.command !== 'update') fail('--version is only valid with update');
  if (options.version !== null && options.source) fail('choose --version or --source for SPECTRE update');
  if (options.channel !== null && !['stable', 'prerelease'].includes(options.channel)) fail('SPECTRE update channel must be stable or prerelease');
  let result;
  if (options.command === 'install') {
    if (!options.source || options.target || options.mode || options.check || options.apply) fail('install requires --source; use --channel or --authorize-legacy-path only with --source');
    result = await lifecycleInstall(options.source, false, options.authorizeLegacyPath, options.channel);
  } else if (options.command === 'update' && options.check && !options.apply && !options.source && !options.target) {
    if (options.mode || options.authorizeLegacyPath || options.internalHandoff !== null) fail('remote update check accepts only --channel, --version and --json');
    result = await updateFromGitHub(options, true);
  } else if (options.command === 'update' && !options.check && !options.apply) {
    if (options.target || options.mode || options.authorizeLegacyPath) fail('update accepts only --source');
    if (!options.source) {
      const remoteResult = await updateFromGitHub(options, false);
      if (typeof remoteResult === 'number') return remoteResult;
      result = remoteResult;
    } else if (options.internalHandoff === null) return handoffUpdate(options);
    else result = await lifecycleInstall(options.source, true, null, options.channel);
  } else if (options.command === 'update' || options.check || options.apply) {
    if (options.command === 'uninstall' || options.mode || options.authorizeLegacyPath || options.channel || (options.check && options.apply)) fail('choose one update action');
    if (!options.check && !options.apply) fail('update requires --source <local-package-dir>');
    result = options.check ? updateCheck(options) : applyUpdate(options);
  } else if (options.command === 'rollback') {
    if (options.source || options.target || options.mode || options.data || options.confirmation || options.authorizeLegacyPath || options.internalHandoff !== null || options.channel || options.version !== null || options.check || options.apply) {
      fail('rollback accepts only --json');
    }
    result = await lifecycleRollback();
  } else if (options.command === 'uninstall' || options.mode) {
    if (options.source || options.target || options.check || options.apply || options.authorizeLegacyPath || options.channel) fail('--source, --target, --check, --apply, --channel and --authorize-legacy-path are only valid for install or update');
    result = await withServiceUpdateGate(async () => {
      const activity = await inspectServiceInstances();
      if (activity.unfenced.length) fail('uninstall deferred: an unfenced SPECTRE service process is running');
      assertNoActiveLiveLabWork(activity, 'uninstall');
      if (activity.instances.length) fail('uninstall deferred: a SPECTRE service is running');
      return uninstall({ ...options, mode: options.mode ?? 'keep-data' });
    });
  } else {
    fail('expected install, update, rollback or uninstall command');
  }
  const checkOnly = options.command === 'update' && options.check && !options.apply;
  if (!checkOnly) {
  const diagnostics = appendLifecycleDiagnostic(dirname(lifecycleRoots().manifest), {
    operation: options.command ?? (options.apply ? 'update' : 'update_check'),
    status: 'verified',
    duration_ms: Math.max(0, Date.now() - options.startedAt),
    version: result.version,
    installation_path: result.installRoot ?? result.target,
    resources_removed: result.removed_resources ?? [],
    resources_retained: result.retained_resources ?? [],
  });
  result.diagnostic_history = diagnostics;
  if (diagnostics.status === 'verified') {
    const retained = new Map((result.retained_resources ?? []).map(resource => [resource.path, resource]));
    retained.set(diagnostics.path, { path: diagnostics.path, ownership: 'verified', state: 'retained', reason: 'SPECTRE lifecycle diagnostics are retained for operator review' });
    result.retained_resources = [...retained.values()];
  }
  }
  if (options.json) console.log(JSON.stringify(result));
  else if (result.updated === false && result.channel) console.log(`SPECTRE ${result.version} unchanged; tracking ${result.channel} channel${result.channelChanged ? ' (preference saved)' : ''}.`);
  else if (result.ready != null) console.log(`SPECTRE update check: ${result.ready ? 'ready' : 'not ready'}; ${result.reason}`);
  else if (result.mode === 'keep-data') console.log(`SPECTRE uninstall: data preserved at ${result.data.path}; ${result.pluginRemoved ? 'OMP plugin unregistered' : 'no plugin was removed'}`);
  else if (result.mode === 'purge-data') console.log(`SPECTRE uninstall: data ${result.data.removed ? 'purged' : 'already absent'}; ${result.pluginRemoved ? 'OMP plugin unregistered' : 'no plugin was removed'}`);
  else if (result.migrated) console.log(`SPECTRE installed: ${result.installRoot}; legacy backup=${result.backup}`);
  else if (result.rolledBack) console.log(`SPECTRE rollback complete: ${result.fromVersion} -> ${result.version}; ${result.installRoot}`);
  else if (result.installed) console.log(`SPECTRE ${result.updated ? 'update' : 'install'} complete: ${result.installRoot}`);
  else console.log(`SPECTRE update applied: ${result.target}; backup=${result.backup}`);
  if (!options.json) for (const resource of result.retained_resources ?? []) {
    console.log(`Retained resource (${resource.ownership}) ${resource.path}: ${resource.reason}`);
  }
  return 0;
}

export async function runCli(args) {
  const options = parseArgs(args);
  options.startedAt = Date.now();
  try {
    return await executeCli(options);
  } catch (error) {
    if (!error.spectrePrivateDiagnosticOnly && !(options.command === 'update' && options.check && !options.apply) && ['install', 'update', 'rollback', 'uninstall'].includes(options.command)) {
      const deferred = /deferred/i.test(error.message);
      let retained = [];
      let retainedStatus = 'verified';
      try { retained = retainedResources(lifecycleRoots(), true); }
      catch { retainedStatus = 'failed'; }
      error.lifecycleDiagnostic = appendLifecycleDiagnostic(dirname(lifecycleRoots().manifest), {
        operation: options.command,
        status: deferred ? 'deferred' : 'failed',
        result: deferred ? 'operation_deferred' : 'operation_failed',
        failure: { name: error.name, code: error.code ?? null },
        blockers: [deferred ? 'active SPECTRE service or workflow' : 'lifecycle operation failed', ...(retainedStatus === 'failed' ? ['retained-resource inventory failed'] : [])],
        resources_retained: retained,
        resources_retained_status: retainedStatus,
        duration_ms: Math.max(0, Date.now() - options.startedAt),
      });
    }
    throw error;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)) {
  try { process.exitCode = await runCli(process.argv.slice(2)); }
  catch (error) { console.error(`ERROR: ${error.message}`); process.exitCode = error.exitCode ?? 1; }
}
