#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import { cpus, freemem, platform, release, totalmem } from 'node:os';
import { performance } from 'node:perf_hooks';
import { resolve } from 'node:path';
import { BrowserSessionManager } from '../src/browser-session.mjs';

const args = process.argv.slice(2);
let iterations = 20;
for (let index = 0; index < args.length; index++) {
  if (args[index] === '--iterations') {
    iterations = Number(args[++index]);
    continue;
  }
  if (args[index] === '--help') {
    console.log('benchmark-m3.mjs [--iterations N]');
    process.exit(0);
  }
  console.error(`ERROR: unknown option ${args[index]}`);
  process.exit(2);
}
if (!Number.isInteger(iterations) || iterations < 1 || iterations > 100) {
  console.error('ERROR: iterations must be 1..100');
  process.exit(2);
}

function summary(samples, failures) {
  const sorted = [...samples].sort((a, b) => a - b);
  const percentile = fraction => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * fraction))];
  return { iterations: samples.length, failures, unit: 'ms', min: sorted[0], median: percentile(0.5), p95: percentile(0.95), max: sorted.at(-1) };
}

async function fixtureServer() {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<title>SPECTRE M3</title><main>ready</main>');
  });
  await new Promise(resolveServer => server.listen(0, '127.0.0.1', resolveServer));
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}/`;
  return { server, url, origin: new URL(url).origin };
}

const runner = resolve(import.meta.dirname, '../bin/pw-smart.mjs');
const cliSamples = [];
let cliFailures = 0;
for (let index = 0; index < iterations; index++) {
  const started = performance.now();
  const result = spawnSync(process.execPath, [runner, 'version'], { cwd: resolve(import.meta.dirname, '..'), encoding: 'utf8' });
  cliSamples.push(performance.now() - started);
  if (result.status !== 0 || !result.stdout.includes('v2.0.3')) cliFailures++;
}

const browserSamples = [];
let browserFailures = 0;
const fixture = await fixtureServer();
try {
  for (let index = 0; index < iterations; index++) {
    const manager = new BrowserSessionManager();
    const started = performance.now();
    try {
      const session = await manager.open({ engine: 'chromium', url: fixture.url, allowedOrigins: [fixture.origin] });
      const inspection = await manager.inspect(session.session_id, 'summary');
      await manager.close(session.session_id);
      browserSamples.push(performance.now() - started);
      if (inspection.title !== 'SPECTRE M3') browserFailures++;
    } catch {
      browserSamples.push(performance.now() - started);
      browserFailures++;
    }
  }
} finally {
  await fixture.server.close();
}

console.log(JSON.stringify({
  schema_version: '1.0',
  benchmark: 'm3-baseline',
  claim: 'baseline only; no speedup comparison',
  environment: { node: process.version, platform: platform(), kernel: release(), cpu_count: cpus().length, memory_gib: +(totalmem() / 1024 ** 3).toFixed(1), free_memory_gib: +(freemem() / 1024 ** 3).toFixed(1), iterations },
  workloads: {
    cli_version_spawn: summary(cliSamples, cliFailures),
    browser_session_cold: summary(browserSamples, browserFailures),
  },
  limitations: ['No v3 daemon or warm browser pool was benchmarked', 'No token counter was available', 'This is not a before/after comparison'],
}));
