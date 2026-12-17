#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { cpus, freemem, homedir, platform, release, totalmem } from 'node:os';
import { dirname, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { BrowserSessionManager } from '../src/browser-session.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const FIXTURE_BODY = '<title>SPECTRE M3</title><main>ready</main>';
const FIXTURE_BYTES = Buffer.byteLength(FIXTURE_BODY);
const FIXTURE_SHA256 = createHash('sha256').update(FIXTURE_BODY).digest('hex');
const args = process.argv.slice(2);
let iterations = 20;
let outPath = null;

function fail(message) {
  console.error(`ERROR: ${message}`);
  process.exit(2);
}

for (let index = 0; index < args.length; index++) {
  if (args[index] === '--iterations' || args[index] === '--out') {
    if (index + 1 >= args.length || args[index + 1].startsWith('--')) fail(`${args[index]} needs value`);
    if (args[index] === '--iterations') iterations = Number(args[++index]);
    else outPath = resolve(process.cwd(), args[++index]);
    continue;
  }
  if (args[index] === '--help') {
    console.log('benchmark-m3.mjs [--iterations N] [--out PATH]');
    process.exit(0);
  }
  fail(`unknown option ${args[index]}`);
}
if (!Number.isInteger(iterations) || iterations < 20 || iterations > 100) {
  fail('iterations must be 20..100');
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function gitValue(args) {
  const result = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : null;
}

function packageManifest() {
  const packagePath = resolve(ROOT, 'package.json');
  const packageJson = JSON.parse(readFileSync(packagePath, 'utf8'));
  const lockPath = resolve(ROOT, 'package-lock.json');
  return {
    name: packageJson.name,
    version: packageJson.version,
    lockfile: existsSync(lockPath) ? {
      path: 'package-lock.json',
      sha256: sha256(readFileSync(lockPath)),
    } : null,
    playwright: packageJson.dependencies?.playwright ?? packageJson.devDependencies?.playwright ?? null,
  };
}

function cacheManifest() {
  const configured = process.env.PLAYWRIGHT_BROWSERS_PATH ?? null;
  const path = configured === '0'
    ? resolve(ROOT, 'node_modules/playwright-core/.local-browsers')
    : resolve(configured || `${homedir()}/.cache/ms-playwright`);
  return {
    variable: 'PLAYWRIGHT_BROWSERS_PATH',
    configured,
    path,
    present: existsSync(path),
  };
}

function environmentManifest() {
  const packageData = packageManifest();
  const commit = gitValue(['rev-parse', 'HEAD']);
  const dirty = gitValue(['status', '--porcelain', '--untracked-files=no']);
  return {
    node: process.version,
    platform: platform(),
    kernel: release(),
    cpu_count: cpus().length,
    memory_gib: +(totalmem() / 1024 ** 3).toFixed(1),
    free_memory_gib: +(freemem() / 1024 ** 3).toFixed(1),
    package: packageData,
    commit: { sha: commit, dirty: dirty === null ? null : dirty !== '' },
    browser: { requested_engine: 'chromium', package: packageData.playwright, version: null },
    cache: cacheManifest(),
    fixture: {
      host: '127.0.0.1',
      protocol: 'http',
      route: '/',
      bytes: FIXTURE_BYTES,
      sha256: FIXTURE_SHA256,
    },
  };
}

function metric(started, cpuStart) {
  const cpu = process.cpuUsage(cpuStart);
  const memory = process.memoryUsage();
  return {
    wall_ms: +(performance.now() - started).toFixed(3),
    cpu_user_ms: +(cpu.user / 1000).toFixed(3),
    cpu_system_ms: +(cpu.system / 1000).toFixed(3),
    rss_bytes: memory.rss,
  };
}

async function trial(operation) {
  const started = performance.now();
  const cpuStart = process.cpuUsage();
  let error = null;
  try {
    await operation();
  } catch (cause) {
    error = { name: cause?.name ?? 'Error', message: String(cause?.message ?? cause) };
  }
  return {
    ok: error === null,
    retries: 0,
    ...metric(started, cpuStart),
    ...(error ? { error } : {}),
  };
}

function summary(trials) {
  const samples = trials.map(sample => sample.wall_ms).sort((a, b) => a - b);
  const percentile = fraction => samples[Math.min(samples.length - 1, Math.floor((samples.length - 1) * fraction))];
  return {
    iterations: trials.length,
    failures: trials.filter(sample => !sample.ok).length,
    retries: trials.reduce((total, sample) => total + sample.retries, 0),
    unit: 'ms',
    min: samples[0] ?? null,
    median: samples.length ? percentile(0.5) : null,
    p95: samples.length ? percentile(0.95) : null,
    max: samples.at(-1) ?? null,
    cpu_user_ms: +trials.reduce((total, sample) => total + sample.cpu_user_ms, 0).toFixed(3),
    cpu_system_ms: +trials.reduce((total, sample) => total + sample.cpu_system_ms, 0).toFixed(3),
    rss_bytes: trials.length ? Math.max(...trials.map(sample => sample.rss_bytes)) : null,
    trials,
  };
}

async function fixtureServer() {
  let requests = 0;
  const server = http.createServer((_request, response) => {
    requests++;
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': FIXTURE_BYTES });
    response.end(FIXTURE_BODY);
  });
  await new Promise((resolveServer, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolveServer);
  });
  const address = server.address();
  const url = `http://127.0.0.1:${address.port}/`;
  return {
    server,
    url,
    origin: new URL(url).origin,
    facts: () => ({ requests }),
  };
}

const environment = environmentManifest();
const runner = resolve(import.meta.dirname, '../src/spectre-qa.mjs');
const cliTrials = [];
for (let index = 0; index < iterations; index++) {
  cliTrials.push(await trial(() => {
    const result = spawnSync(process.execPath, [runner, 'version'], {
      cwd: ROOT,
      encoding: 'utf8',
      maxBuffer: 1024 * 1024,
    });
    if (result.status !== 0 || !result.stdout.includes('SPECTRE QA engine v3.0.0-rc.2')) {
      throw new Error(result.error?.message || `runner exited with ${result.status ?? result.signal ?? 'unknown status'}`);
    }
  }));
}

const fixture = await fixtureServer();
const coldTrials = [];
let browserVersion = null;
try {
  for (let index = 0; index < iterations; index++) {
    coldTrials.push(await trial(async () => {
      const manager = new BrowserSessionManager();
      let session = null;
      try {
        session = await manager.open({ engine: 'chromium', url: fixture.url, allowedOrigins: [fixture.origin] });
        browserVersion ??= session.browser_version;
        const inspection = await manager.inspect(session.session_id, 'summary');
        if (inspection.title !== 'SPECTRE M3') throw new Error('fixture title mismatch');
      } finally {
        if (session) await manager.close(session.session_id);
      }
    }));
  }
} finally {
  await new Promise((resolveClose, reject) => fixture.server.close(error => error ? reject(error) : resolveClose()));
}

const warmFixture = await fixtureServer();
const warmTrials = [];
let warmSetup = null;
const warmManager = new BrowserSessionManager();
let warmSession = null;
try {
  warmSetup = await trial(async () => {
    warmSession = await warmManager.open({ engine: 'chromium', url: warmFixture.url, allowedOrigins: [warmFixture.origin] });
    browserVersion ??= warmSession.browser_version;
  });
  if (warmSetup.ok) {
    for (let index = 0; index < iterations; index++) {
      warmTrials.push(await trial(async () => {
        const inspection = await warmManager.inspect(warmSession.session_id, 'summary');
        if (inspection.title !== 'SPECTRE M3') throw new Error('fixture title mismatch');
      }));
    }
  }
} finally {
  if (warmSession) await warmManager.close(warmSession.session_id);
  await new Promise((resolveClose, reject) => warmFixture.server.close(error => error ? reject(error) : resolveClose()));
}

environment.browser.version = browserVersion;
environment.fixture.cold_requests = fixture.facts().requests;
environment.fixture.warm_requests = warmFixture.facts().requests;
const report = {
  schema_version: '2.0',
  benchmark: 'm3-baseline',
  claim: 'baseline only; no speedup comparison',
  environment,
  iterations,
  workloads: {
    cli_version_spawn_cold: summary(cliTrials),
    browser_session_cold: summary(coldTrials),
    browser_session_warm: {
      setup: warmSetup,
      ...summary(warmTrials),
    },
  },
  failures: cliTrials.filter(sample => !sample.ok).length + coldTrials.filter(sample => !sample.ok).length + warmTrials.filter(sample => !sample.ok).length + (warmSetup?.ok === false ? 1 : 0),
  retries: 0,
  tokens: { status: 'unavailable', reason: 'no token counter is configured' },
  limitations: [
    'CPU and RSS metrics cover this Node harness process, not browser child processes',
    'No v3 daemon or warm browser pool was benchmarked',
    'This is not a before/after comparison',
  ],
};

let outputArtifact = null;
if (outPath) {
  mkdirSync(dirname(outPath), { recursive: true });
  const bytes = Buffer.from(`${JSON.stringify(report, null, 2)}\n`);
  const temporary = `${outPath}.${process.pid}.tmp`;
  writeFileSync(temporary, bytes, { mode: 0o600 });
  renameSync(temporary, outPath);
  outputArtifact = { path: outPath, bytes: bytes.byteLength, sha256: sha256(bytes) };
}
console.log(JSON.stringify({ ...report, output_artifact: outputArtifact }, null, 2));
process.exitCode = report.failures > 0 ? 1 : 0;
