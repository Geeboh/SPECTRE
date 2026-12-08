#!/usr/bin/env node
import { cpSync, lstatSync, realpathSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, dirname, resolve } from 'node:path';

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

function dataPath(value) {
  return value == null ? defaultDataPath() : absolutePath(value, '--data');
}

export function purgeData(value) {
  const path = dataPath(value);
  const info = statOrNull(path);
  if (!info) return { path, removed: false };
  if (info.isSymbolicLink() || !info.isFile()) fail('--data must be a regular file');
  const sidecars = [`${path}-wal`, `${path}-shm`, `${path}.spectre-active`, `${path}.spectre-restore-lock`];
  const existingSidecars = [];
  for (const sidecar of sidecars) {
    const sidecarInfo = statOrNull(sidecar);
    if (sidecarInfo?.isSymbolicLink()) fail(`refusing to purge symlink sidecar: ${sidecar}`);
    if (sidecarInfo) existingSidecars.push(sidecar);
  }
  rmSync(path);
  for (const sidecar of existingSidecars) rmSync(sidecar, { recursive: true, force: true });
  return { path, removed: true };
}

export function uninstall({ mode, data, confirmation } = {}) {
  if (mode === 'keep-data') return { mode, data: dataPath(data), preserved: true, pointer: 'preserved' };
  if (mode !== 'purge-data') fail('uninstall requires --keep-data or --purge-data');
  if (confirmation !== PURGE_CONFIRMATION) fail(`--confirm must exactly equal ${PURGE_CONFIRMATION}`);
  return { mode, data: purgeData(data), pointer: 'preserved' };
}

function parseArgs(args) {
  const command = args[0] === 'update' || args[0] === 'uninstall' ? args[0] : null;
  const start = command ? 1 : 0;
  const options = { command, json: false, check: false, apply: false, source: null, target: null, mode: null, data: null, confirmation: null };
  for (let index = start; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--json') { if (options.json) fail('duplicate option --json'); options.json = true; continue; }
    if (arg === '--check') { if (options.check) fail('duplicate option --check'); options.check = true; continue; }
    if (arg === '--apply') { if (options.apply) fail('duplicate option --apply'); options.apply = true; continue; }
    if (arg === '--keep-data' || arg === '--purge-data') { if (options.mode) fail('choose exactly one uninstall mode'); options.mode = arg.slice(2); continue; }
    if (['--source', '--target', '--data', '--confirm', '--confirmation'].includes(arg)) {
      const key = arg === '--confirm' || arg === '--confirmation' ? 'confirmation' : arg.slice(2);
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

export async function runCli(args) {
  const options = parseArgs(args);
  if (options.help) {
    console.log('Usage: spectre update --check [--source PATH --target PATH]\n       spectre update --apply --source PATH --target PATH\n       spectre uninstall --keep-data [--data PATH]\n       spectre uninstall --purge-data --confirm "PURGE SPECTRE DATA" [--data PATH]');
    return 0;
  }
  let result;
  if (options.command === 'update' || options.check || options.apply) {
    if (options.command === 'uninstall' || options.mode || (options.check && options.apply)) fail('choose one update action');
    if (!options.check && !options.apply) fail('update requires --check or --apply');
    result = options.check ? updateCheck(options) : applyUpdate(options);
  } else if (options.command === 'uninstall' || options.mode) {
    if (options.source || options.target || options.check || options.apply) fail('--source, --target, --check and --apply are only valid for update');
    result = uninstall(options);
  } else {
    fail('expected update or uninstall command');
  }
  if (options.json) console.log(JSON.stringify(result));
  else if (result.ready != null) console.log(`SPECTRE update check: ${result.ready ? 'ready' : 'not ready'}; ${result.reason}`);
  else if (result.mode === 'keep-data') console.log(`SPECTRE uninstall: data preserved at ${result.data}; plugin pointer preserved`);
  else if (result.mode === 'purge-data') console.log(`SPECTRE uninstall: data ${result.data.removed ? 'purged' : 'already absent'}; plugin pointer preserved`);
  else console.log(`SPECTRE update applied: ${result.target}; backup=${result.backup}`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)) {
  try { process.exitCode = await runCli(process.argv.slice(2)); }
  catch (error) { console.error(`ERROR: ${error.message}`); process.exitCode = error.exitCode ?? 1; }
}
