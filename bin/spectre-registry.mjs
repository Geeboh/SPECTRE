#!/usr/bin/env node
import { DEFAULT_DASHBOARD_PORT } from '../src/dashboard-auth.mjs';
import { recoverEmptyServiceRegistry } from '../src/service-instance-registry.mjs';

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  console.log('Usage: spectre service-registry recover-empty --json [--port PORT]');
  process.exit(0);
}
if (args[0] !== 'recover-empty') {
  console.error('ERROR: use spectre service-registry recover-empty --json [--port PORT]');
  process.exit(2);
}
let port = DEFAULT_DASHBOARD_PORT;
let json = false;
for (let index = 1; index < args.length; index++) {
  if (args[index] === '--json') json = true;
  else if (args[index] === '--port') {
    const value = Number(args[++index]);
    if (!Number.isInteger(value) || value < 1 || value > 65535) {
      console.error('ERROR: --port must be an integer from 1 to 65535');
      process.exit(2);
    }
    port = value;
  } else {
    console.error(`ERROR: unsupported service-registry option ${args[index]}`);
    process.exit(2);
  }
}
if (!json) {
  console.error('ERROR: service-registry recovery requires --json');
  process.exit(2);
}
try {
  console.log(JSON.stringify(await recoverEmptyServiceRegistry({ port })));
} catch (error) {
  console.error(`ERROR: ${error.message}`);
  process.exitCode = 1;
}
