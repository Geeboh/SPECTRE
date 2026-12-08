import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, copyFileSync, rmSync, chmodSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import * as nodeModule from 'node:module';

const pluginRoot = resolve(import.meta.dirname, '..');
const runner = resolve(pluginRoot, 'bin/pw-smart.mjs');
const diagnostic = resolve(pluginRoot, 'scripts/diagnose-install.mjs');
const legacyRunner = resolve(pluginRoot, 'skills/playwright-fast/scripts/pw-fast.sh');

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'omp-pwfast-test-'));
  mkdirSync(join(dir, 'node_modules/.bin'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), '{"name":"test-app","private":true}');
  writeFileSync(join(dir, 'playwright.config.js'), '// test fixture\n');
  writeFileSync(join(dir, 'node_modules/.bin/playwright'), `#!/usr/bin/env node
if (process.argv.includes('install')) {
  if (process.env.FAKE_SETUP_SIGNAL === '1') process.kill(process.pid, 'SIGTERM');
  process.exit(0);
}
if (process.argv.includes('test')) {
  if (process.env.FAKE_DELAY_MS) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.FAKE_DELAY_MS));
  if (process.env.FAKE_OUTPUT === 'plain') { console.log('OK'); process.exit(0); }
  if (process.env.FAKE_OUTPUT === 'empty') process.exit(0);
  if (process.env.FAKE_OUTPUT === 'incomplete') { console.log(JSON.stringify({ stats: { expected: 1 } })); process.exit(0); }
  const id = process.env.FAKE_RUN_ID || 'fixture';
  const skipped = process.env.FAKE_OUTPUT === 'skipped';
  const passed = process.env.FAKE_ZERO_TESTS !== '1' && !skipped;
  console.log(JSON.stringify({
    stats: { expected: passed ? 1 : 0, unexpected: 0, flaky: 0, skipped: skipped ? 1 : 0 },
    suites: passed || skipped ? [{ specs: [{ file: process.env.FAKE_RUN_ID ? \`tests/\${id}.spec.ts\` : 'tests/smoke.spec.ts', title: id, tests: [{ projectName: 'chromium', results: [{ status: skipped ? 'skipped' : 'passed', duration: 9 }] }] }] }] : [],
  }));
  console.error((process.env.FAKE_RUN_ID ? 'fixture debug stderr ' + id : 'fixture debug stderr') + (process.env.FAKE_SECRET ? ' ' + process.env.FAKE_SECRET : ''));
  process.exit(0);
}
console.error('unexpected mock command');
process.exit(2);
`);
  chmodSync(join(dir, 'node_modules/.bin/playwright'), 0o755);
  return dir;
}
function call(root, args, env={}) {
  return spawnSync(process.execPath, [runner, ...args], { cwd: root, env: { ...process.env, ...env }, encoding: 'utf8' });
}

function git(root, args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}
function commitFixture(root, message) {
  git(root, ['add', '.']);
  git(root, ['commit', '-m', message]);
}
function concurrentCall(root, id) {
  return new Promise((resolveCall, reject) => {
    const child = spawn(process.execPath, [runner, 'run', '--profile', 'affected', '--browser', 'chromium'], {
      cwd: root, env: { ...process.env, FAKE_RUN_ID: id }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', status => resolveCall({ status, stdout, stderr }));
  });
}

function gitFixture(root) {
  git(root, ['init']);
  git(root, ['config', 'user.email', 'test@example.invalid']);
  git(root, ['config', 'user.name', 'Test']);
}

test('M0 legacy help documents browser as setup-only', () => {
  const result = spawnSync('bash', [legacyRunner, 'help'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /--browser .*setup only/i);
});

test('M0 manager detection follows documented lockfile precedence', () => {
  const root = fixture();
  try {
    writeFileSync(join(root, 'pnpm-lock.yaml'), '');
    writeFileSync(join(root, 'bun.lock'), '');
    const result = call(root, ['doctor']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).packageManager, 'pnpm');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('M0 legacy runner rejects unreasonable worker counts', () => {
  const root = fixture();
  try {
    const result = spawnSync('bash', [legacyRunner, 'run', '--workers', '100000', '--dry-run'], { cwd: root, encoding: 'utf8' });
    assert.notEqual(result.status, 0, result.stdout + result.stderr);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('M0 plan: shared indirect dependency selects both tests or falls back', () => {
  const root = fixture();
  try {
    mkdirSync(join(root, 'tests'));
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src/shared.ts'), 'export const value = 1;\n');
    writeFileSync(join(root, 'src/consumer.ts'), "import './shared.ts';\n");
    writeFileSync(join(root, 'tests/direct.spec.ts'), "import '../src/shared.ts';\n");
    writeFileSync(join(root, 'tests/indirect.spec.ts'), "import '../src/consumer.ts';\n");
    gitFixture(root);
    commitFixture(root, 'initial');
    writeFileSync(join(root, 'src/shared.ts'), 'export const value = 2;\n');
    const result = call(root, ['plan', '--profile', 'affected', '--browser', 'chromium']);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.ok(report.impact.mode === 'fallback-all' ||
      ['tests/direct.spec.ts', 'tests/indirect.spec.ts'].every(file => report.selection.includes(file)),
    `unsafe selection: ${JSON.stringify(report.selection)}`);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('M0 plan: deleted source cannot be hidden by an unrelated spec edit', () => {
  const root = fixture();
  try {
    mkdirSync(join(root, 'tests'));
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src/deleted.ts'), 'export const value = 1;\n');
    writeFileSync(join(root, 'tests/edited.spec.ts'), 'test("edited", () => {});\n');
    writeFileSync(join(root, 'tests/other.spec.ts'), 'test("other", () => {});\n');
    gitFixture(root);
    commitFixture(root, 'base');
    const base = git(root, ['rev-parse', 'HEAD']);
    rmSync(join(root, 'src/deleted.ts'));
    writeFileSync(join(root, 'tests/edited.spec.ts'), 'test("edited again", () => {});\n');
    commitFixture(root, 'delete source and edit test');
    const result = call(root, ['plan', '--profile', 'affected', '--browser', 'chromium', '--base', base]);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.ok(report.impact.mode === 'fallback-all' ||
      report.selection.some(file => file !== 'tests/edited.spec.ts'),
    `unsafe selection: ${JSON.stringify(report.selection)}`);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('M0 setup: non-executable existing Playwright binary fails', () => {
  const root = fixture();
  try {
    chmodSync(join(root, 'node_modules/.bin/playwright'), 0o644);
    const result = call(root, ['setup', '--browser', 'chromium']);
    assert.notEqual(result.status, 0, result.stdout + result.stderr);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('M0 setup: signaled installer fails', () => {
  const root = fixture();
  try {
    const result = call(root, ['setup', '--browser', 'chromium'], { FAKE_SETUP_SIGNAL: '1' });
    assert.notEqual(result.status, 0, result.stdout + result.stderr);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('M0 run: malformed and incomplete successful output is rejected', () => {
  const root = fixture();
  try {
    for (const output of ['plain', 'empty', 'incomplete']) {
      const result = call(root, ['run', '--profile', 'affected'], { FAKE_OUTPUT: output });
      assert.notEqual(result.status, 0, `${output} output unexpectedly passed`);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('M0 run: skipped-only JSON report is rejected', () => {
  const root = fixture();
  try {
    const result = call(root, ['run', '--profile', 'affected'], { FAKE_OUTPUT: 'skipped' });
    assert.notEqual(result.status, 0, result.stdout + result.stderr);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('M0 run: five concurrent runs keep distinct history evidence', async () => {
  const root = fixture();
  try {
    const ids = ['first', 'second', 'third', 'fourth', 'fifth'];
    const results = await Promise.all(ids.map(id => concurrentCall(root, id)));
    for (const result of results) assert.equal(result.status, 0, result.stdout + result.stderr);
    const history = JSON.parse(readFileSync(join(root, '.playwright-fast/history.json'), 'utf8'));
    assert.equal(history.length, ids.length);
    assert.equal(new Set(history.map(entry => entry.console)).size, ids.length, 'console evidence paths must be immutable per run');
    for (const entry of history) {
      const id = ids.find(candidate => entry.samples.some(sample => sample.id.includes(candidate)));
      assert.ok(id, 'missing sample identity');
      assert.match(readFileSync(join(root, entry.console), 'utf8'), new RegExp(`fixture debug stderr ${id}`));
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test('run: recovers lock left by a dead process', () => {
  const root = fixture();
  try {
    const lock = join(root, '.playwright-fast/run.lock');
    mkdirSync(lock, { recursive: true });
    writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: 2147483647, startedAt: new Date().toISOString() }));
    const result = spawnSync(process.execPath, [runner, 'run', '--profile', 'affected'], { cwd: root, encoding: 'utf8', timeout: 1000 });
    assert.equal(result.status, 0, result.error?.message || result.stderr);
    assert.equal(JSON.parse(readFileSync(join(root, '.playwright-fast/last-run.json'), 'utf8')).exitCode, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test('run: removes a recovery claim abandoned by a dead process', () => {
  const root = fixture();
  try {
    const lock = join(root, '.playwright-fast/run.lock');
    const recovery = join(root, '.playwright-fast/run.lock.recovery');
    mkdirSync(lock, { recursive: true });
    mkdirSync(recovery);
    writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: 2147483647, startedAt: new Date().toISOString() }));
    writeFileSync(join(recovery, 'owner.json'), JSON.stringify({ pid: 2147483647 }));
    const result = spawnSync(process.execPath, [runner, 'run', '--profile', 'affected'], { cwd: root, encoding: 'utf8', timeout: 1000 });
    assert.equal(result.status, 0, result.error?.message || result.stderr);
    assert.equal(existsSync(recovery), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('run: removes artifacts for entries dropped from bounded history', () => {
  const root = fixture();
  try {
    const runs = join(root, '.playwright-fast/runs');
    mkdirSync(runs, { recursive: true });
    const oldHistory = Array.from({ length: 100 }, (_, index) => {
      const runId = `old-${index}`;
      mkdirSync(join(runs, runId));
      return { runId, console: `.playwright-fast/runs/${runId}/console.log`, samples: [] };
    });
    writeFileSync(join(root, '.playwright-fast/history.json'), JSON.stringify(oldHistory));
    const result = call(root, ['run', '--profile', 'affected']);
    assert.equal(result.status, 0, result.stderr);
    const retained = JSON.parse(readFileSync(join(root, '.playwright-fast/history.json'), 'utf8'));
    assert.equal(retained.length, 100);
    assert.deepEqual(readdirSync(runs).sort(), retained.map(entry => entry.runId).sort());
    assert.equal(JSON.parse(readFileSync(join(root, '.playwright-fast/last-run.json'), 'utf8')).exitCode, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('doctor: returns structured status without invoking a model or LLM', () => {
  const root = fixture();
  try {
    const result = call(root, ['doctor', '--browser', 'chromium']);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.playwrightInstalled, true);
    assert.equal(report.configPresent, true);
    assert.equal(report.capabilities.schema_version, '1.0');
    assert.equal(report.capabilities.features.run.support, 'supported');
  } finally { rmSync(root, {recursive:true, force:true}); }
});

test('plan: retains Chromium argument and conservatively broadens uncertain selection', () => {
  const root = fixture();
  try {
    const result = call(root, ['plan', '--profile', 'affected', '--browser', 'chromium']);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.impact.mode, 'fallback-all');
    assert.ok(report.commandLine.includes('--project=chromium'));
    assert.ok(!report.commandLine.includes('--last-failed'));
  } finally { rmSync(root, {recursive:true, force:true}); }
});

test('run: writes concise history on successful JSON output', () => {
  const root = fixture();
  try {
    const result = call(root, ['run', '--profile', 'affected', '--browser', 'chromium']);
    assert.equal(result.status, 0, result.stderr);
    const info = JSON.parse(readFileSync(join(root, '.playwright-fast/last-run.json'), 'utf8'));
    assert.equal(info.exitCode, 0);
    assert.equal(info.stats.expected, 1);
    assert.equal(info.samples[0].status, 'passed');
    assert.equal(info.contract.schema_version, '1.0');
    assert.equal(info.contract.validation.status, 'passed');
  } finally { rmSync(root, {recursive:true, force:true}); }
});

test('run: captures and inspects debug console output', () => {
  const root = fixture();
  try {
    const result = call(root, ['run', '--profile', 'affected', '--browser', 'chromium']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /last-run\.console\.log/);
    const debug = call(root, ['debug', '--lines', '1']);
    assert.equal(debug.status, 0, debug.stderr);
    assert.equal(debug.stdout.trim(), 'fixture debug stderr');
  } finally { rmSync(root, {recursive:true, force:true}); }
});
test('run: redacts secret values only in persisted console artifacts', () => {
  const root = fixture();
  const secret = 'Bearer canary-token-value';
  try {
    const result = call(root, ['run', '--profile', 'affected', '--browser', 'chromium'], {FAKE_SECRET: secret});
    assert.equal(result.status, 0, result.stderr);
    for (const path of ['.playwright-fast/last-run.console.log', JSON.parse(readFileSync(join(root, '.playwright-fast/last-run.json'), 'utf8')).console]) {
      const consoleText = readFileSync(join(root, path), 'utf8');
      assert.doesNotMatch(consoleText, /canary-token-value/);
      assert.match(consoleText, /fixture debug stderr/);
      assert.match(consoleText, /Bearer \[REDACTED\]/);
    }
    const runDir = join(root, '.playwright-fast', 'runs');
    const runId = JSON.parse(readFileSync(join(root, '.playwright-fast/last-run.json'), 'utf8')).runId;
    const runConsole = readFileSync(join(runDir, runId, 'console.log'), 'utf8');
    assert.doesNotMatch(runConsole, /canary-token-value/);
    assert.match(runConsole, /fixture debug stderr/);
  } finally { rmSync(root, {recursive:true, force:true}); }
});

test('run: zero tests is a failure, not a green check', () => {
  const root = fixture();
  try {
    const result = call(root, ['run', '--profile', 'affected'], {FAKE_ZERO_TESTS: '1'});
    assert.equal(result.status, 3, result.stdout + result.stderr);
  } finally { rmSync(root, {recursive:true, force:true}); }
});


test('setup: browser=all installs three browser engines via the Playwright binary, not omp', () => {
  const root = fixture();
  try {
    const result = call(root, ['setup', '--browser', 'all']);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.match(result.stdout, /chromium,firefox,webkit/);
    assert.match(result.stdout, /node_modules\/\.bin\/playwright/);
    assert.doesNotMatch(result.stderr, /unknown flag: --browser/);
  } finally { rmSync(root, { recursive:true, force:true }); }
});

test('version: no project or model required', () => {
  const root = mkdtempSync(join(tmpdir(), 'omp-pwfast-empty-'));
  try {
    const version = call(root, ['version']);
    assert.equal(version.status, 0, version.stderr);
    assert.match(version.stdout, /v2 runner v2\.0\.3/);
    const doctor = call(root, ['doctor']);
    assert.equal(doctor.status, 0, doctor.stderr);
    assert.equal(JSON.parse(doctor.stdout).packageJsonPresent, false);
  } finally { rmSync(root, { recursive:true, force:true }); }
});

test('plugin install provisions missing dependencies before linking', () => {
  const root = mkdtempSync(join(tmpdir(), 'omp-pwfast-link-'));
  const plugin = join(root, 'plugin');
  const commands = join(root, 'bin');
  const log = join(root, 'commands.log');
  try {
    mkdirSync(join(plugin, 'skills/playwright-fast'), { recursive: true });
    mkdirSync(join(plugin, 'scripts'), { recursive: true });
    mkdirSync(commands, { recursive: true });
    copyFileSync(resolve(pluginRoot, 'install.sh'), join(plugin, 'install.sh'));
    writeFileSync(join(plugin, 'scripts/diagnose-install.mjs'), '');
    writeFileSync(join(commands, 'npm'), `#!/bin/sh\nprintf 'npm:%s\\n' "$*" >> "$COMMAND_LOG"\n`);
    writeFileSync(join(commands, 'omp'), `#!/bin/sh\nprintf 'omp:%s\\n' "$*" >> "$COMMAND_LOG"\n`);
    chmodSync(join(commands, 'npm'), 0o755);
    chmodSync(join(commands, 'omp'), 0o755);
    const result = spawnSync('bash', [join(plugin, 'install.sh'), '--plugin'], {
      cwd: root, encoding: 'utf8', env: { ...process.env, PATH: `${commands}:${process.env.PATH}`, COMMAND_LOG: log },
    });
    assert.equal(result.status, 0, result.stderr);
    const calls = readFileSync(log, 'utf8').trim().split('\n');
    assert.equal(calls[0], `npm:--prefix ${plugin} ci --ignore-scripts`);
    assert.equal(calls[1], `omp:plugin link ${plugin}`);
    assert.match(result.stdout, /plugin v3\.0\.0-preview\.1; runner v2\.0\.3/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('install diagnostic identifies current and stale project plugin copies', () => {
  const root = mkdtempSync(join(tmpdir(), 'omp-pwfast-install-'));
  const install = join(root, '.omp/plugins/node_modules');
  try {
    mkdirSync(install, {recursive:true});
    symlinkSync(pluginRoot, join(install, 'omp-playwright-fast'));
    const good = spawnSync(process.execPath, [diagnostic, '--project', root, '--json'], {
      cwd:root, encoding:'utf8', env:{...process.env,HOME:root,XDG_DATA_HOME:join(root,'xdg')},
    });
    assert.equal(good.status, 0, good.stderr);
    const report=JSON.parse(good.stdout);
    assert.equal(report.pluginCopies.length,1);
    assert.equal(report.pluginCopies[0].version,'3.0.0-preview.1');
    assert.equal(report.issues.length,0,JSON.stringify(report.issues));
    rmSync(join(install, 'omp-playwright-fast'));
    const stale=join(root,'old-plugin');
    mkdirSync(join(stale,'src'),{recursive:true});
    writeFileSync(join(stale,'package.json'),JSON.stringify({name:'omp-playwright-fast',version:'2.0.0'}));
    writeFileSync(join(stale,'src/main.ts'),'spawn(process.execPath, [script, ...args])');
    symlinkSync(stale, join(install, 'omp-playwright-fast'));
    const bad = spawnSync(process.execPath, [diagnostic, '--project', root, '--json'], {
      cwd:root, encoding:'utf8', env:{...process.env,HOME:root,XDG_DATA_HOME:join(root,'xdg')},
    });
    const broken=JSON.parse(bad.stdout);
    assert.equal(broken.pluginCopies[0].current,false);
    assert.ok(broken.pluginCopies[0].staleProcessExecPath);
    assert.ok(broken.issues.length>0);
  } finally { rmSync(root,{recursive:true,force:true}); }
});

test('M0 diagnostic rejects missing project values', () => {
  const root = mkdtempSync(join(tmpdir(), 'omp-pwfast-diagnostic-'));
  try {
    for (const args of [['--project'], ['--project', '--json']]) {
      const result = spawnSync(process.execPath, [diagnostic, ...args], { cwd: root, encoding: 'utf8' });
      assert.notEqual(result.status, 0, `${args.join(' ')} unexpectedly succeeded`);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('extension: uses Node runner and surfaces failed subprocesses as tool errors', async (t) => {
  // Test the real TypeScript extension without adding dependencies to the plugin.
  // Node 24+ can strip erasable TS syntax; Node 20 and 22 are not advertised extension runtimes.
  if (typeof nodeModule.stripTypeScriptTypes !== 'function') {
    t.skip('Node 24+ is required for dependency-free TS extension integration tests');
    return;
  }
  const root = fixture();
  const dynamicPlugin = mkdtempSync(join(tmpdir(), 'omp-pwfast-extension-'));
  try {
    mkdirSync(join(dynamicPlugin, 'src'), {recursive:true});
    mkdirSync(join(dynamicPlugin, 'bin'), {recursive:true});
    copyFileSync(runner, join(dynamicPlugin, 'bin/pw-smart.mjs'));
    copyFileSync(resolve(pluginRoot, 'src/contracts.mjs'), join(dynamicPlugin, 'src/contracts.mjs'));
    const typescript = readFileSync(resolve(pluginRoot, 'src/main.ts'), 'utf8');
    // Deliberately do not invoke process.execPath from the extension itself.
    assert.ok(!typescript.includes('spawn(process.execPath'));
    const transpiled = nodeModule.stripTypeScriptTypes(typescript, {mode:'strip'});
    const extensionPath = join(dynamicPlugin, 'src/main.mjs');
    writeFileSync(extensionPath, transpiled);
    const { default: extension } = await import(pathToFileURL(extensionPath));
    const chain = { optional() { return this; }, describe() { return this; }, min() { return this; }, max() { return this; }, int() {return this;} };
    const tools = new Map();
    let tool = null;
    let command = null;
    let messages = 0;
    extension({
      zod: { object: () => chain, enum: () => chain, number: () => chain, string: () => chain, boolean: () => chain },
      registerTool: (x) => { tools.set(x.name, x); if (x.name === 'playwright_fast') tool = x; },
      registerCommand: (name, x) => { assert.equal(name, 'pw-fast'); command = x; },
      sendMessage: () => { messages++; },
    });
    assert.ok(tool?.execute, 'extension tool must register');
    const spectreManage = tools.get('spectre_manage');
    assert.ok(spectreManage?.execute, 'spectre_manage adapter must register');
    const ctx = { cwd: root, ui: { notify: (message) => { assert.match(message, /v3\.0\.0-preview\.1/); assert.match(message, /runner v2\.0\.3/); } } };
    const managedVersion = await spectreManage.execute('manage-version', { action: 'version' }, undefined, undefined, ctx);
    assert.match(managedVersion.content[0].text, /Playwright Fast v2 runner v2\.0\.3/);
    const version = await tool.execute('call-0', { action: 'version' }, undefined, undefined, ctx);
    assert.match(version.content[0].text, /plugin v3\.0\.0-preview\.1; runnerVersion=v2\.0\.3/);
    assert.match(version.content[0].text, /src\/main\.mjs/);
    await command.handler('version', ctx);
    assert.equal(messages, 0, 'version command must not consume an LLM turn');
    const setup = await tool.execute('call-setup', { action: 'setup', browser: 'all' }, undefined, undefined, ctx);
    assert.match(setup.content[0].text, /chromium,firefox,webkit/);
    const doctor = await tool.execute('call-1', { action: 'doctor', browser: 'chromium' }, undefined, undefined, ctx);
    assert.match(doctor.content[0].text, /"playwrightInstalled": true/);
    const plan = await tool.execute('call-2', { action: 'plan', profile: 'affected', browser: 'chromium' }, undefined, undefined, ctx);
    assert.match(plan.content[0].text, /--project=chromium/);
    await assert.rejects(
      () => tool.execute('call-3', { action: 'run', profile: 'affected' }, undefined, undefined, {
        cwd: join(root, 'missing-project'),
      }),
      /Playwright Fast QA 'run' exited/,
    );
    process.env.FAKE_DELAY_MS = '200';
    const controller = new AbortController();
    const pending = tool.execute('call-cancel', { action: 'run', profile: 'affected' }, controller.signal, undefined, ctx);
    setTimeout(() => controller.abort(), 20);
    await assert.rejects(pending, /canceled/i);
    delete process.env.FAKE_DELAY_MS;
  } finally {
    rmSync(root, {recursive:true, force:true});
    rmSync(dynamicPlugin, {recursive:true, force:true});
  }
});
