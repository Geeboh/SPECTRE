#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const args = process.argv.slice(2);
const command = args.shift() || 'version';
const mapping = { version: 'version', doctor: 'doctor', plan: 'plan', test: 'run', run: 'run' };
const action = mapping[command];
if (!action) {
  console.error(`ERROR: unsupported spectre command ${command}`);
  process.exit(2);
}

const runner = resolve(dirname(fileURLToPath(import.meta.url)), 'pw-smart.mjs');
const result = spawnSync(process.execPath, [runner, action, ...args], { cwd: process.cwd(), encoding: 'utf8' });
if (result.stdout) process.stdout.write(result.stdout);
if (result.stderr) process.stderr.write(result.stderr);
if (result.error) {
  console.error(`ERROR: compatibility adapter failed: ${result.error.message}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
