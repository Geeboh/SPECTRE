#!/usr/bin/env node
import { resolve } from 'node:path';
import { startDashboard, discoverLanHost } from '../src/dashboard.mjs';
import { createDashboardConfig, dashboardConfigPath, isAllowedDashboardHost, readDashboardConfig, writeDashboardConfig } from '../src/dashboard-auth.mjs';

const HELP = `Usage: spectre-dashboard.mjs [--lan] [--host IPv4] [--port PORT] [--config PATH]

Binds to 127.0.0.1 by default. Use --lan to bind a configured or detected private IPv4 address.
The first start generates an administrator token and prints it once after the server listens.`;

function parseArgs(args) {
  const options = { lan: false, host: null, port: null, config: dashboardConfigPath() };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--lan') {
      options.lan = true;
      continue;
    }
    if (arg === '--token' || arg.startsWith('--token=')) throw new Error('--token is forbidden; the token is generated on first start');
    if (!['--host', '--port', '--config'].includes(arg)) throw new Error(`unknown option ${arg}`);
    const value = args[++index];
    if (!value || value.startsWith('-')) throw new Error(`${arg} needs a value`);
    if (arg === '--host') options.host = value;
    else if (arg === '--config') options.config = resolve(value);
    else {
      if (!/^\d+$/.test(value)) throw new Error('--port must be an integer from 0 to 65535');
      options.port = Number(value);
      if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535) throw new Error('--port must be an integer from 0 to 65535');
    }
  }
  return options;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log(HELP);
    return;
  }

  const options = parseArgs(args);
  let config;
  let token;
  let bootstrapped = false;
  try {
    config = await readDashboardConfig(options.config);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const initialHost = options.host ?? (options.lan ? discoverLanHost() : '127.0.0.1');
    ({ config, token } = createDashboardConfig({ host: initialHost, port: options.port ?? 4173 }));
    bootstrapped = true;
  }

  const host = options.host ?? (options.lan && config.bind.host === '127.0.0.1' ? discoverLanHost() : config.bind.host);
  const port = options.port ?? config.bind.port;
  if (!isAllowedDashboardHost(host)) throw new Error('dashboard host must be loopback or a private IPv4 address');
  if (host !== '127.0.0.1' && !options.lan) throw new Error('binding outside 127.0.0.1 requires --lan');

  let dashboard;
  try {
    dashboard = await startDashboard({ host, port, credentials: config.credentials });
    if (bootstrapped) {
      config.bind = { host, port };
      await writeDashboardConfig(options.config, config);
    }
  } catch (error) {
    await dashboard?.stop().catch(() => {});
    throw error;
  }

  let stopping = false;
  async function stop() {
    if (stopping) return;
    stopping = true;
    try {
      await dashboard.stop();
      process.exit(0);
    } catch (error) {
      console.error(`ERROR: dashboard stop failed: ${error.message}`);
      process.exit(1);
    }
  }
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  console.log(JSON.stringify({
    schema_version: '1.0',
    status: 'listening',
    service: 'spectre-dashboard',
    host: dashboard.host,
    port: dashboard.port,
    url: dashboard.url,
    ...(bootstrapped ? { token } : {}),
  }));
}

main().catch(error => {
  console.error(`ERROR: ${error.message}`);
  process.exitCode = 1;
});
