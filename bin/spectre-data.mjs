#!/usr/bin/env node
import { backupDatabase, restoreDatabase } from '../src/storage.mjs';

const usage = `Usage:
  spectre backup --data PATH --out PATH
  spectre restore --data PATH --from PATH [--backup PATH]`;
const args = process.argv.slice(2);
const command = args.shift();

function fail(message) {
  console.error(`ERROR: ${message}`);
  process.exit(2);
}

if (args.includes('--help') || args.includes('-h')) {
  console.log(usage);
  process.exit(0);
}
if (command !== 'backup' && command !== 'restore') fail(command ? `unsupported data command ${command}` : usage);

const allowed = command === 'backup' ? ['--data', '--out'] : ['--data', '--from', '--backup'];
const options = {};
for (let index = 0; index < args.length; index++) {
  const option = args[index];
  if (!allowed.includes(option)) fail(`unknown option ${option}`);
  if (Object.hasOwn(options, option)) fail(`duplicate option ${option}`);
  const value = args[++index];
  if (!value || value.startsWith('-')) fail(`${option} needs a value`);
  options[option] = value;
}

for (const option of command === 'backup' ? ['--data', '--out'] : ['--data', '--from']) {
  if (!options[option]) fail(`${option} is required`);
}

try {
  if (command === 'backup') {
    const result = await backupDatabase(options['--data'], options['--out']);
    console.log(`Backup created: ${result.destination}`);
  } else {
    const result = await restoreDatabase(options['--from'], options['--data'], { backup: options['--backup'] });
    console.log(result.backup ? `Restored ${result.destination}; previous database backed up to ${result.backup}` : `Restored ${result.destination}`);
  }
} catch (error) {
  console.error(`ERROR: ${error.message}`);
  process.exitCode = 1;
}
