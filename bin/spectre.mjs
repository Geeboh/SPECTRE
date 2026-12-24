#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const args = process.argv.slice(2);
const command = args.shift() || 'version';
const mapping = { version: 'version', doctor: 'doctor', setup: 'setup', plan: 'plan', test: 'run', explore: 'explore', debug: 'debug' };
const isStatus = command === 'status';
const isProductDiagnostics = command === 'selftest' || (command === 'doctor' && args.includes('--json'));
const isDashboard = command === 'dashboard' || command === 'lab';
const isDataCommand = command === 'backup' || command === 'restore';
const isLifecycleCommand = command === 'install' || command === 'update' || command === 'rollback' || command === 'uninstall';
const isServiceRegistryCommand = command === 'service-registry';
const isEvidenceCommand = command === 'evidence';
const isBenchmarkCommand = command === 'benchmark';
const action = mapping[command];
if (!isStatus && !isDashboard && !isDataCommand && !isLifecycleCommand && !isServiceRegistryCommand && !isEvidenceCommand && !isBenchmarkCommand && !isProductDiagnostics && !action) {
  console.error(`ERROR: unsupported spectre command ${command}`);
  process.exit(2);
}
if (command === 'version') {
  console.log('SPECTRE v3.0.0; qa_engine=v3.0.0');
  process.exit(0);
}

const bin = dirname(fileURLToPath(import.meta.url));
const runner = resolve(bin, isStatus ? 'spectre-status.mjs' : isDashboard ? 'spectre-dashboard.mjs' : isServiceRegistryCommand ? 'spectre-registry.mjs' : isDataCommand || isEvidenceCommand ? 'spectre-data.mjs' : isLifecycleCommand ? 'spectre-lifecycle.mjs' : isBenchmarkCommand ? '../scripts/benchmark-m3.mjs' : isProductDiagnostics ? '../src/spectre-selftest.mjs' : '../src/spectre-qa.mjs');
const forwardedArgs = isDashboard || isStatus ? args : isServiceRegistryCommand ? args : isDataCommand || isLifecycleCommand || isEvidenceCommand ? [command, ...args] : isBenchmarkCommand ? args : isProductDiagnostics ? [command, ...args] : [action, ...args];
if (isDashboard) {
  const child = spawn(process.execPath, [runner, ...forwardedArgs], { cwd: process.cwd(), stdio: 'inherit' });
  const stopChild = signal => child.kill(signal);
  process.once('SIGINT', () => stopChild('SIGINT'));
  process.once('SIGTERM', () => stopChild('SIGTERM'));
  child.once('error', error => {
    console.error(`ERROR: dashboard launcher failed: ${error.message}`);
    process.exitCode = 1;
  });
  child.once('exit', code => { process.exitCode = code ?? 1; });
} else if (action === 'explore' || (action === 'run' && args.includes('--mode') && args.includes('managed'))) {
  const child = spawn(process.execPath, [runner, ...forwardedArgs], { cwd: process.cwd(), stdio: 'inherit' });
  const stopChild = signal => child.kill(signal);
  const onSigint = () => stopChild('SIGINT');
  const onSigterm = () => stopChild('SIGTERM');
  process.once('SIGINT', onSigint);
  process.once('SIGTERM', onSigterm);
  let finished = false;
  const finish = code => {
    if (finished) return;
    finished = true;
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
    process.exitCode = code ?? 1;
  };
  child.once('error', error => {
    console.error(`ERROR: SPECTRE command failed: ${error.message}`);
    finish(1);
  });
  child.once('close', code => finish(code));
} else {
  const result = spawnSync(process.execPath, [runner, ...forwardedArgs], { cwd: process.cwd(), encoding: 'utf8' });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.error) console.error(`ERROR: compatibility adapter failed: ${result.error.message}`);
  process.exit(result.status ?? 1);
}
