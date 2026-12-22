import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { test } from 'node:test';
import { startSelfTestFixture } from '../src/selftest/fixture-server.mjs';

const cli = resolve(import.meta.dirname, '../bin/spectre.mjs');
const cleanRoot = () => mkdtempSync(join(tmpdir(), 'spectre-selftest-'));
const cleanEnv = root => ({
  PATH: process.env.PATH ?? '',
  HOME: join(root, 'home'),
  PLAYWRIGHT_BROWSERS_PATH: dirname(dirname(dirname(chromium.executablePath()))),
  XDG_CONFIG_HOME: join(root, 'config'),
  XDG_CACHE_HOME: join(root, 'cache'),
  XDG_DATA_HOME: join(root, 'data'),
  XDG_STATE_HOME: join(root, 'state'),
});
const run = (args, root, env = cleanEnv(root)) => spawnSync(process.execPath, [cli, ...args], { cwd: root, env, encoding: 'utf8', timeout: 90_000 });

test('selftest reports a failing browser executable without leaking the isolated run', () => {
  const root = cleanRoot();
  try {
    const browsers = join(root, 'wrong-browser');
    const projectRoot = resolve(import.meta.dirname, '..');
    const executable = spawnSync(process.execPath, ['--input-type=module', '-e', 'import { chromium } from "playwright"; process.stdout.write(chromium.executablePath())'], {
      cwd: projectRoot,
      env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: browsers },
      encoding: 'utf8',
    });
    assert.equal(executable.status, 0, executable.stderr);
    mkdirSync(dirname(executable.stdout), { recursive: true });
    writeFileSync(executable.stdout, '#!/bin/sh\nexit 23\n');
    chmodSync(executable.stdout, 0o700);

    const result = run(['selftest', '--json', '--full'], root, { ...cleanEnv(root), PLAYWRIGHT_BROWSERS_PATH: browsers });
    assert.equal(result.status, 1, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.levels.S0.status, 'passed');
    assert.equal(report.levels.S1.status, 'failed');
    assert.match(report.levels.S1.reason, /browser|launch|exit/i);
    assert.equal(report.inference_requests, 0);
    assert.equal(existsSync(join(root, 'state')), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('doctor reports static checks without starting browser services', () => {
  const root = cleanRoot();
  try {
    const result = run(['doctor', '--json'], root);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const report = JSON.parse(result.stdout);
    assert.equal(report.operation, 'doctor');
    assert.equal(report.product, 'SPECTRE');
    assert.equal(report.inference_requests, 0);
    assert.equal(report.levels.S0.status, 'passed');
    assert.equal(report.levels.S0.checks.find(item => item.id === 'lockfile')?.status, 'passed');
    assert.equal(report.levels.S0.checks.find(item => item.id === 'static_declarations')?.status, 'passed');
    assert.equal(report.levels.S1.status, 'not_run');
    assert.ok(['unsupported', 'blocked_by_host'].includes(report.levels.S2.status));
    assert.equal(report.levels.S3.status, 'not_run');
    assert.deepEqual(report.artifacts, []);
    assert.equal(report.managedExploratory.status, 'ready');
    assert.equal(report.projectNative.ready, false);
    assert.equal(report.projectNative.packageJsonPresent, false);
    assert.equal(existsSync(join(root, 'state')), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('doctor reports plugin registration but not unsupported tool introspection', () => {
  const root = cleanRoot();
  try {
    const tools = join(root, 'bin');
    const invoked = join(root, 'omp-invoked');
    const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
    mkdirSync(tools, { recursive: true });
    writeFileSync(join(tools, 'omp'), `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(invoked)}
case "$1" in
  --version) printf 'omp v19.8.6\\n';;
  plugin) printf '[{"name":"plugin:omp-spectre","status":"ok","message":"v${version} - SPECTRE"}]\\n';;
  render-system) printf '%s\\n' 'not a structured registry' 'spectre_manage spectre_lab';;
  *) exit 2;;
esac
`);
    chmodSync(join(tools, 'omp'), 0o700);
    const result = run(['doctor', '--json'], root, { ...cleanEnv(root), PATH: tools });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const report = JSON.parse(result.stdout);
    assert.equal(report.levels.S2.status, 'blocked_by_host');
    assert.equal(report.levels.S2.checks.find(item => item.id === 'omp_registration').status, 'passed');
    assert.equal(report.levels.S2.checks.find(item => item.id === 'omp_tools').status, 'unsupported');
    assert.match(report.levels.S2.checks.find(item => item.id === 'omp_tools').summary, /structured tool-registry introspection/);
    assert.equal(report.levels.S2.reason, 'omp_tool_registry_introspection_unsupported');
    assert.equal(report.levels.S3.status, 'not_run');
    assert.equal(report.inference_requests, 0);
    assert.equal(readFileSync(invoked, 'utf8'), '--version\nplugin doctor --json\n');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test('doctor does not infer tools from prose naming only spectre_manage', () => {
  const root = cleanRoot();
  try {
    const tools = join(root, 'bin');
    const invoked = join(root, 'omp-invoked');
    const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
    mkdirSync(tools, { recursive: true });
    writeFileSync(join(tools, 'omp'), `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(invoked)}
case "$1" in
  --version) printf 'omp v19.8.6\\n';;
  plugin) printf '[{"name":"plugin:omp-spectre","status":"ok","message":"v${version} - SPECTRE"}]\\n';;
  render-system) printf '%s\\n' 'the spectre_manage tool is available';;
  *) exit 2;;
esac
`);
    chmodSync(join(tools, 'omp'), 0o700);
    const result = run(['doctor', '--json'], root, { ...cleanEnv(root), PATH: tools });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const report = JSON.parse(result.stdout);
    assert.equal(report.levels.S2.checks.find(item => item.id === 'omp_registration').status, 'passed');
    assert.equal(report.levels.S2.checks.find(item => item.id === 'omp_tools').status, 'unsupported');
    assert.equal(report.levels.S2.status, 'blocked_by_host');
    assert.equal(readFileSync(invoked, 'utf8'), '--version\nplugin doctor --json\n');
  } finally { rmSync(root, { recursive: true, force: true }); }
});


test('doctor blocks model-free OMP checks when SPECTRE is not registered', () => {
  const root = cleanRoot();
  try {
    const tools = join(root, 'bin');
    const invoked = join(root, 'omp-invoked');
    mkdirSync(tools, { recursive: true });
    writeFileSync(join(tools, 'omp'), `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(invoked)}
case "$1" in
  --version) printf 'omp v19.8.6\\n';;
  plugin) printf '[]\\n';;
  *) exit 2;;
esac
`);
    chmodSync(join(tools, 'omp'), 0o700);
    const result = run(['doctor', '--json'], root, { ...cleanEnv(root), PATH: tools });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const report = JSON.parse(result.stdout);
    assert.equal(report.levels.S2.status, 'blocked_by_host');
    assert.equal(report.levels.S2.reason, 'omp_spectre_not_registered');
    assert.equal(report.inference_requests, 0);
    assert.equal(readFileSync(invoked, 'utf8'), '--version\nplugin doctor --json\n');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('fixture startup failure preserves the existing listener', async () => {
  const existing = createServer();
  await new Promise(resolveListen => existing.listen(0, '127.0.0.1', resolveListen));
  const port = existing.address().port;
  try {
    await assert.rejects(startSelfTestFixture({ port }), error => error.code === 'EADDRINUSE');
    assert.equal(existing.listening, true);
    assert.equal(existing.address().port, port);
  } finally {
    await new Promise((resolveClose, reject) => existing.close(error => error ? reject(error) : resolveClose()));
  }
});
test('doctor reports missing Chromium as degraded with actionable JSON and exit code', () => {
  const root = cleanRoot();
  try {
    const result = run(['doctor', '--json'], root, { ...cleanEnv(root), PLAYWRIGHT_BROWSERS_PATH: join(root, 'missing-browser') });
    assert.equal(result.status, 1);
    const report = JSON.parse(result.stdout);
    assert.equal(report.levels.S0.status, 'failed');
    assert.match(report.levels.S0.checks.find(item => item.id === 'chromium_dependency')?.summary, /unavailable/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('selftest runs real local browser and dashboard checks with private evidence', () => {
  const root = cleanRoot();
  try {
    const result = run(['selftest', '--json', '--full'], root, { ...cleanEnv(root), PATH: '' });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    const report = JSON.parse(result.stdout);
    assert.equal(report.operation, 'selftest');
    assert.equal(report.inference_requests, 0);
    assert.equal(report.managedExploratory.status, 'ready');
    assert.equal(report.projectNative.ready, false);
    assert.equal(report.projectNative.packageJsonPresent, false);
    assert.equal(report.levels.S0.status, 'passed');
    assert.equal(report.levels.S1.status, 'passed');
    assert.equal(report.levels.S2.status, 'unsupported');
    assert.equal(report.levels.S3.status, 'not_run');
    const s1 = report.levels.S1.checks;
    for (const id of ['fixture_listener', 'dashboard_health', 'dashboard_auth_denial', 'dashboard_auth_success', 'browser_dom', 'browser_style_bounds', 'local_only_navigation', 'screenshot', 'css_candidate_patch', 'css_candidate_reset', 'responsive_reduced_motion', 'browser_session_closed', 'browser_idempotent_close', 'browser_resource_exit', 'fixture_listener_closed']) {
      assert.equal(s1.find(item => item.id === id)?.status, 'passed', id);
    }
    const artifactDir = report.artifacts.find(path => path.endsWith(report.run_id));
    const screenshot = report.artifacts.find(path => path.endsWith('fixture.png'));
    const log = report.artifacts.find(path => path.endsWith('selftest.log'));
    assert.equal(report.managedExploratory.status, 'ready');
    assert.equal(report.projectNative.ready, false);
    assert.equal(report.projectNative.packageJsonPresent, false);
    const persistedReport = report.artifacts.find(path => path.endsWith('report.json'));
    assert.ok(artifactDir && screenshot && log && persistedReport);
    assert.ok(existsSync(screenshot));
    assert.ok(existsSync(log));
    assert.ok(existsSync(persistedReport));
    assert.equal(statSync(artifactDir).mode & 0o777, 0o700);
    assert.equal(statSync(screenshot).mode & 0o777, 0o600);
    assert.equal(JSON.parse(readFileSync(persistedReport, 'utf8')).levels.S1.status, 'passed');
    assert.deepEqual(JSON.parse(readFileSync(persistedReport, 'utf8')).artifacts, report.artifacts);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('selftest rejects unsupported options with usage exit code', () => {
  const root = cleanRoot();
  try {
    const result = run(['selftest', '--provider'], root);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /Usage: spectre doctor/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
