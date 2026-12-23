#!/usr/bin/env node
import { DatabaseSync } from 'node:sqlite';
import { lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { inspectLifecycle, summarizeLifecycle } from './spectre-lifecycle.mjs';
import { dashboardConfigPath, readDashboardConfig } from '../src/dashboard-auth.mjs';

const VERSION = '3.0.0-rc.4';
const HELP = `Usage: spectre status [--config PATH] [--data PATH] [--json]

Read local SPECTRE configuration and database status without starting services.`;
const stateHome = process.env.XDG_STATE_HOME;
const DEFAULT_DATA_PATH = join(stateHome && isAbsolute(stateHome) ? stateHome : join(homedir(), '.local', 'state'), 'spectre', 'state.db');

function fail(message) {
  console.error(`ERROR: ${message}`);
  process.exit(2);
}

function parseArgs(args) {
  const options = { config: dashboardConfigPath(), data: DEFAULT_DATA_PATH, json: false };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--json') {
      options.json = true;
      continue;
    }
    if (arg !== '--config' && arg !== '--data') fail(`unknown option ${arg}`);
    const value = args[++index];
    if (!value || value.trim() === '' || value.startsWith('-')) fail(`${arg} needs a value`);
    options[arg === '--config' ? 'config' : 'data'] = resolve(value);
  }
  return options;
}

function pathExists(path) {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}
async function inspectConfig(path) {
  try {
    if (!pathExists(path)) return { present: false, bind: null, credential_roles: [] };
    const config = await readDashboardConfig(path);
    return {
      present: true,
      bind: { host: config.bind.host, port: config.bind.port },
      credential_roles: [...new Set(config.credentials.map(credential => credential.role))].sort(),
    };
  } catch {
    return { present: true, bind: null, credential_roles: [], error: { code: 'CONFIG_INVALID', message: 'Dashboard configuration is invalid or unreadable.' } };
  }
}

function inspectData(path) {
  let database;
  try {
    if (!pathExists(path)) return { present: false, integrity: null, record_counts: { session: 0, job: 0 } };
    if (!lstatSync(path).isFile()) throw new Error('not a regular file');
    database = new DatabaseSync(path, { readOnly: true });
    const integrity = database.prepare('PRAGMA integrity_check(1)').get()?.integrity_check === 'ok';
    if (!integrity) throw new Error('integrity check failed');
    const counts = database.prepare("SELECT kind, COUNT(*) AS count FROM records WHERE kind IN ('session', 'job') GROUP BY kind").all();
    const recordCounts = { session: 0, job: 0 };
    for (const row of counts) recordCounts[row.kind] = row.count;
    return { present: true, integrity, record_counts: recordCounts };
  } catch {
    return { present: true, integrity: false, record_counts: { session: 0, job: 0 }, error: { code: 'DATA_INVALID', message: 'Database is corrupt or unreadable.' } };
  } finally {
    database?.close();
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log(HELP);
    return;
  }
  const options = parseArgs(args);
  const [config, data] = await Promise.all([inspectConfig(options.config), inspectData(options.data)]);
  const lifecycle = inspectLifecycle();
  const lifecycleStatus = summarizeLifecycle(lifecycle);
  const status = config.present && data.present && !config.error && !data.error ? 'ok' : config.error || data.error ? 'degraded' : 'not_configured';
  const result = { schema_version: '1.0', status, version: VERSION, config, data, lifecycle: { ...lifecycle, ...lifecycleStatus }, service: { mode: 'not_started' } };
  if (options.json) console.log(JSON.stringify(result));
  else console.log(`SPECTRE ${status}; config=${config.present ? 'present' : 'missing'}; data=${data.present ? 'present' : 'missing'}; lifecycle=${lifecycle.state}; service=not_started${lifecycleStatus.next_step ? `; next=${lifecycleStatus.next_step}` : ''}`);
}

await main();
