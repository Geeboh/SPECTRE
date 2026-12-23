#!/usr/bin/env node
import { homedir } from 'node:os';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { startDashboard, discoverLanHost, quarantineStalePromotionSocket } from '../src/dashboard.mjs';
import { DEFAULT_DASHBOARD_PORT, addDashboardOperatorCredential, createDashboardConfig, dashboardConfigPath, isAllowedDashboardHost, promotionRuntimePaths, readDashboardConfig, rotateDashboardConfig, writeDashboardConfig } from '../src/dashboard-auth.mjs';
import { startService } from '../src/service.mjs';
import { PersistentStore } from '../src/storage.mjs';
import { registerServiceInstance } from '../src/service-instance-registry.mjs';
import { inspectLifecycleDashboard } from './spectre-lifecycle.mjs';
import { closeLifecycleDiagnosticDescriptor, openLifecycleDiagnosticDescriptor } from '../src/lifecycle-diagnostics.mjs';

const stateHome = process.env.XDG_STATE_HOME;
const DEFAULT_DATA_PATH = join(stateHome && isAbsolute(stateHome) ? stateHome : join(homedir(), '.local', 'state'), 'spectre', 'state.db');
const HELP = `Usage: spectre-dashboard.mjs [--lan] [--tls-cert PATH] [--tls-key PATH] [--rotate-token] [--provision-operator] [--recover-stale-promotion-socket] [--host IPv4] [--port PORT] [--config PATH] [--data PATH]

Binds to 127.0.0.1 by default. Use --lan to bind a configured or detected private IPv4 address.
Every non-loopback bind requires --tls-cert and --tls-key; plaintext LAN access is not supported.
Readiness output reports whether HTTPS is active.
The dashboard and loopback service share persistent state. --data overrides the default XDG state path.
The first start generates an administrator token and prints it once after the server listens.
Use --rotate-token to replace the administrator token in an existing config; the new token prints after the server listens.
Use --provision-operator to atomically add an operator credential to an existing config without printing a token; it refuses to replace an existing operator.
Use --recover-stale-promotion-socket to quarantine an owner-only socket only when no listener is present; active or ambiguous sockets are refused.`;

function parseArgs(args) {
  const options = { lan: false, rotateToken: false, provisionOperator: false, recoverStalePromotionSocket: false, host: null, port: null, config: dashboardConfigPath(), data: DEFAULT_DATA_PATH, tlsCert: null, tlsKey: null };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--lan') {
      options.lan = true;
      continue;
    }
    if (arg === '--rotate-token') {
      options.rotateToken = true;
      continue;
    }
    if (arg === '--provision-operator') {
      options.provisionOperator = true;
      continue;
    }
    if (arg === '--recover-stale-promotion-socket') {
      options.recoverStalePromotionSocket = true;
      continue;
    }
    if (arg === '--token' || arg.startsWith('--token=')) throw new Error('--token is forbidden; the token is generated on first start');
    if (!['--host', '--port', '--config', '--data', '--tls-cert', '--tls-key'].includes(arg)) throw new Error(`unknown option ${arg}`);
    const value = args[++index];
    if (!value || value.trim() === '' || value.startsWith('-')) throw new Error(`${arg} needs a value`);
    if (arg === '--host') options.host = value;
    else if (arg === '--config') options.config = resolve(value);
    else if (arg === '--data') options.data = resolve(value);
    else if (arg === '--tls-cert') options.tlsCert = resolve(value);
    else if (arg === '--tls-key') options.tlsKey = resolve(value);
    else {
      if (!/^\d+$/.test(value)) throw new Error('--port must be an integer from 0 to 65535');
      options.port = Number(value);
      if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535) throw new Error('--port must be an integer from 0 to 65535');
    }
  }
  if ((options.tlsCert === null) !== (options.tlsKey === null)) throw new Error('--tls-cert and --tls-key must be provided together');
  return options;
}

async function readTlsFile(path, label) {
  let pathInfo;
  try {
    pathInfo = await lstat(path);
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error(`TLS ${label} path does not exist`);
    throw error;
  }
  if (pathInfo.isSymbolicLink()) throw new Error(`TLS ${label} path must not be a symlink`);
  if (!pathInfo.isFile()) throw new Error(`TLS ${label} path must be a regular file`);
  let file;
  try {
    file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if (error.code === 'ELOOP') throw new Error(`TLS ${label} path must not be a symlink`);
    throw error;
  }
  try {
    const openedInfo = await file.stat();
    if (!openedInfo.isFile() || openedInfo.dev !== pathInfo.dev || openedInfo.ino !== pathInfo.ino) {
      throw new Error(`TLS ${label} path must be a regular file`);
    }
    return await file.readFile();
  } finally {
    await file.close();
  }
}

async function readTlsFiles(options) {
  if (options.tlsCert === null) return undefined;
  return {
    cert: await readTlsFile(options.tlsCert, 'certificate'),
    key: await readTlsFile(options.tlsKey, 'private key'),
  };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log(HELP);
    return;
  }

  const options = parseArgs(args);
  if (options.recoverStalePromotionSocket) {
    if (options.provisionOperator || options.rotateToken || options.lan || options.host !== null || options.port !== null ||
        options.data !== DEFAULT_DATA_PATH || options.tlsCert !== null || options.tlsKey !== null) {
      throw new Error('--recover-stale-promotion-socket cannot be combined with dashboard start or credential options');
    }
    const result = await quarantineStalePromotionSocket(promotionRuntimePaths(options.config));
    console.log(JSON.stringify({ schema_version: '1.0', ...result }));
    return;
  }
  if (options.provisionOperator) {
    if (options.rotateToken || options.lan || options.host !== null || options.port !== null ||
        options.data !== DEFAULT_DATA_PATH || options.tlsCert !== null || options.tlsKey !== null) {
      throw new Error('--provision-operator cannot be combined with dashboard start or token rotation options');
    }
    const existing = await readDashboardConfig(options.config);
    const updated = addDashboardOperatorCredential(existing);
    await writeDashboardConfig(options.config, updated, { replace: true });
    console.log(JSON.stringify({
      schema_version: '1.0',
      status: 'operator_added',
      config_path: options.config,
      credential_roles: [...new Set(updated.credentials.filter(credential => credential.enabled).map(credential => credential.role))].sort(),
    }));
    return;
  }
  const tls = await readTlsFiles(options);
  let config;
  let token;
  let bootstrapped = false;
  let rotated = false;
  try {
    config = await readDashboardConfig(options.config);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const initialHost = options.host ?? (options.lan ? discoverLanHost() : '127.0.0.1');
  ({ config, token } = createDashboardConfig({ host: initialHost, port: options.port ?? DEFAULT_DASHBOARD_PORT }));
    bootstrapped = true;
    if (options.rotateToken) throw new Error('--rotate-token requires an existing dashboard auth config');
  }
  const host = options.host ?? (options.lan && config.bind.host === '127.0.0.1' ? discoverLanHost() : config.bind.host);
  const port = options.port ?? config.bind.port;
  if (!isAllowedDashboardHost(host)) throw new Error('dashboard host must be loopback or a private IPv4 address');
  if (host !== '127.0.0.1' && !options.lan) throw new Error('binding outside 127.0.0.1 requires --lan');
  if (!host.startsWith('127.') && !tls) throw new Error('non-loopback binds require --tls-cert and --tls-key for HTTPS');

  let store;
  let service;
  let dashboard;
  let unregister;
  let diagnosticFd;
  if (options.rotateToken) {
    ({ config, token } = rotateDashboardConfig(config));
    config.bind = { host, port };
    rotated = true;
  }
  try {
    process.umask(0o077);
    const stateHome = process.env.XDG_STATE_HOME && isAbsolute(process.env.XDG_STATE_HOME)
      ? process.env.XDG_STATE_HOME : join(homedir(), '.local', 'state');
    diagnosticFd = openLifecycleDiagnosticDescriptor(join(stateHome, 'spectre'));
    store = new PersistentStore(options.data);
    unregister = await registerServiceInstance({ dataPath: options.data, serviceName: 'spectre-dashboard.mjs' });
    service = await startService({ host: '127.0.0.1', port: 0, store, diagnosticFd, onEvent: event => dashboard?.publishEvent(event) });
    dashboard = await startDashboard({ host, port, credentials: config.credentials, store, tls, livePreview: service.livePreview, liveLab: service.liveLab, lifecycle: inspectLifecycleDashboard, promotionRuntimePaths: promotionRuntimePaths(options.config), onSettingsChange: settings => service.applySettings(settings) });
    if (bootstrapped || rotated) await writeDashboardConfig(options.config, config, { replace: rotated });
  } catch (error) {
    if (dashboard) await dashboard.stop().catch(() => {});
    if (service) await service.stop().catch(() => {});
    else store?.close();
    if (diagnosticFd !== undefined) closeLifecycleDiagnosticDescriptor(diagnosticFd);
    await unregister?.().catch(() => {});
    throw error;
  }

  let stopping = false;
  async function stop() {
    if (stopping) return;
    stopping = true;
    let stopError;
    try {
      await dashboard.stop();
    } catch (error) {
      stopError = error;
    }
    try {
      await service.stop();
    } catch (error) {
      stopError ??= error;
    }
    if (diagnosticFd !== undefined) {
      try { closeLifecycleDiagnosticDescriptor(diagnosticFd); } catch (error) { stopError ??= error; }
    }
    try { await unregister?.(); } catch (error) { stopError ??= error; }
    if (stopError) {
      console.error(`ERROR: dashboard stop failed: ${stopError.message}`);
      process.exit(1);
    }
    process.exit(0);
  }
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  console.log(JSON.stringify({
    schema_version: '1.0',
    status: 'listening',
    service: 'spectre-dashboard',
    host: dashboard.host,
    port: dashboard.port,
    service_port: Number(new URL(service.url).port),
    url: dashboard.url,
    https: dashboard.url.startsWith('https://'),
    https: dashboard.url.startsWith('https://'),
    ...(bootstrapped || rotated ? { token } : {}),
    ...(rotated ? { rotated: true } : {}),
  }));

  }

main().catch(error => {
  console.error(`ERROR: ${error.message}`);
  process.exitCode = 1;
});
