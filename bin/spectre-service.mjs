#!/usr/bin/env node
import { SERVICE_VERSION, startService } from '../src/service.mjs';
import { PersistentStore } from '../src/storage.mjs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { registerServiceInstance } from '../src/service-instance-registry.mjs';
import { closeLifecycleDiagnosticDescriptor, openLifecycleDiagnosticDescriptor } from '../src/lifecycle-diagnostics.mjs';

const args = process.argv.slice(2);
let host = '127.0.0.1';
let port = null;
let data = null;

function fail(message, code = 2) {
  console.error(`ERROR: ${message}`);
  process.exit(code);
}

for (let index = 0; index < args.length; index++) {
  const arg = args[index];
  if (arg === '--help' || arg === '-h') {
    console.log('spectre-service.mjs --host 127.0.0.1 --port PORT [--data PATH]; set SPECTRE_OPERATOR_TOKEN for writes');
    process.exit(0);
  }
  if (arg === '--host' || arg === '--port' || arg === '--data') {
    const value = args[++index];
    if (!value || value.startsWith('-')) fail(`${arg} needs a value`);
    if (arg === '--host') host = value;
    else if (arg === '--port') port = Number(value);
    else data = value;
    continue;
  }
  fail(`unknown option ${arg}`);
}

if (!Number.isInteger(port) || port < 0 || port > 65535) fail('--port must be an integer from 0 to 65535');
if (!process.env.SPECTRE_OPERATOR_TOKEN) fail('SPECTRE_OPERATOR_TOKEN is required');

let service;
let store;
let unregister;
let diagnosticFd;
const stateHome = process.env.XDG_STATE_HOME;
const stateDirectory = join(stateHome && isAbsolute(stateHome) ? stateHome : join(homedir(), '.local', 'state'), 'spectre');
const dataPath = data ?? join(stateDirectory, 'state.db');
try {
  unregister = await registerServiceInstance({ dataPath, serviceName: 'spectre-service.mjs' });
  diagnosticFd = openLifecycleDiagnosticDescriptor(stateDirectory);
  store = data ? new PersistentStore(data) : null;
  service = await startService({ host, port, store, diagnosticFd, operatorToken: process.env.SPECTRE_OPERATOR_TOKEN });
} catch (error) {
  await unregister?.().catch(() => {});
  if (diagnosticFd !== undefined) closeLifecycleDiagnosticDescriptor(diagnosticFd);
  console.error(`ERROR: ${error.message}`);
  store?.close();
  process.exit(1);
}

const address = new URL(service.url);

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  try {
    await service.stop();
    closeLifecycleDiagnosticDescriptor(diagnosticFd);
    diagnosticFd = undefined;
    await unregister?.();
    process.exit(0);
  } catch (error) {
    if (diagnosticFd !== undefined) closeLifecycleDiagnosticDescriptor(diagnosticFd);
    await unregister?.().catch(() => {});
    console.error(`ERROR: service stop failed: ${error.message}`);
    process.exit(1);
  }
}
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
console.log(JSON.stringify({ schema_version: '1.0', status: 'listening', service: 'spectre', version: SERVICE_VERSION, host, port: Number(address.port), url: service.url }));
