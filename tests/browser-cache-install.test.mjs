import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { PersistentStore } from '../src/storage.mjs';
import { startSelfTestFixture } from '../src/selftest/fixture-server.mjs';

const packageRoot = resolve(import.meta.dirname, '..');

test('clean install and changed-provisioning public update preserve owned Chromium and state', { timeout: 720_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'spectre-browser-cache-install-'));
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const config = join(root, 'config');
  const cache = join(root, 'cache');
  const data = join(root, 'data');
  const state = join(root, 'state');
  const consumer = join(root, 'consumer');
  mkdirSync(consumer);
  const env = {
    HOME: home,
    XDG_CONFIG_HOME: config,
    XDG_CACHE_HOME: cache,
    XDG_DATA_HOME: data,
    XDG_STATE_HOME: state,
    PATH: `${dirname(process.execPath)}:/usr/local/bin:/bin`,
    npm_config_cache: process.env.npm_config_cache || join(homedir(), '.npm'),
  };
  assert.equal(Object.hasOwn(env, 'PLAYWRIGHT_BROWSERS_PATH'), false);
  let fixture;
  try {
    const install = spawnSync(process.execPath, [join(packageRoot, 'bin/spectre.mjs'), 'install', '--source', packageRoot], {
      cwd: root, env, encoding: 'utf8', timeout: 300_000, maxBuffer: 4 * 1024 * 1024,
    });
    assert.equal(install.status, 0, install.stderr || install.stdout);

    const generations = join(data, 'spectre', 'generations');
    const roots = readdirSync(generations).filter(name => !name.startsWith('.'));
    assert.equal(roots.length, 1);
    const installRoot = join(generations, roots[0]);
    const stateDb = join(state, 'spectre', 'state.db');
    const store = new PersistentStore(stateDb);
    store.put('session', 'upgrade-fixture', { session_id: 'upgrade-fixture', state: 'preserved' });
    store.close();
    const configFile = join(config, 'spectre', 'dashboard-auth.json');
    mkdirSync(dirname(configFile), { recursive: true });
    writeFileSync(configFile, `${JSON.stringify({ credentials: [{ id: 'fixture', role: 'administrator', token_hash: `sha256:${'0'.repeat(64)}`, enabled: true, created_at: '2026-01-01T00:00:00.000Z' }] })}\n`);
    const originalConfig = readFileSync(configFile);
    const marker = JSON.parse(readFileSync(join(installRoot, '.spectre-generation.json'), 'utf8'));
    const cachePath = join(installRoot, 'browser-cache');
    const cacheReceipt = JSON.parse(readFileSync(join(cachePath, '.spectre-browser-cache.json'), 'utf8'));
    assert.equal(marker.browserCache.ownerGeneration, marker.generation);
    assert.equal(marker.browserCache.relativePath, 'browser-cache');
    assert.equal(marker.browserCache.playwrightVersion, JSON.parse(readFileSync(join(installRoot, 'node_modules/playwright/package.json'), 'utf8')).version);
    assert.equal(marker.browserCache.chromiumRevision, cacheReceipt.chromiumRevision);
    assert.equal(marker.browserCache.browserVersion, cacheReceipt.browserVersion);
    assert.deepEqual(cacheReceipt, marker.browserCache);
    assert.equal(statSync(cachePath).mode & 0o777, 0o700);
    assert.equal(statSync(join(cachePath, '.spectre-browser-cache.json')).mode & 0o777, 0o600);

    const installedCli = join(installRoot, 'bin/spectre.mjs');
    const publicLauncher = join(home, '.local', 'bin', 'spectre');
    const selftest = spawnSync(process.execPath, [installedCli, 'selftest', '--json'], {
      cwd: consumer, env, encoding: 'utf8', timeout: 120_000, maxBuffer: 4 * 1024 * 1024,
    });
    assert.equal(selftest.status, 0, selftest.stderr || selftest.stdout);
    const selftestReport = JSON.parse(selftest.stdout);
    assert.equal(selftestReport.levels.S0.status, 'passed');
    assert.equal(selftestReport.levels.S1.status, 'passed');
    const chromiumCheck = selftestReport.levels.S0.checks.find(check => check.id === 'chromium_dependency');
    assert.ok(chromiumCheck.path.startsWith(`${cachePath}/`));
    const browserCheck = selftestReport.levels.S1.checks.find(check => check.id === 'browser_dom');
    assert.equal(browserCheck.browser_version, cacheReceipt.browserVersion);
    assert.equal(selftestReport.inference_requests, 0);
    const doctor = spawnSync(process.execPath, [installedCli, 'doctor', '--json'], {
      cwd: consumer, env, encoding: 'utf8', timeout: 120_000, maxBuffer: 4 * 1024 * 1024,
    });
    assert.equal(doctor.status, 0, doctor.stderr || doctor.stdout);
    assert.equal(JSON.parse(doctor.stdout).operation, 'doctor');
    const plan = spawnSync(process.execPath, [installedCli, 'plan', '--profile', 'smoke', '--browser', 'chromium', '--dry-run'], {
      cwd: consumer, env, encoding: 'utf8', timeout: 30_000, maxBuffer: 1024 * 1024,
    });
    assert.equal(plan.status, 0, plan.stderr || plan.stdout);
    const planReport = JSON.parse(plan.stdout);
    assert.equal(planReport.available, true);
    assert.equal(planReport.managedExploratory.owner, 'SPECTRE');
    assert.equal(planReport.managedExploratory.browserCachePath, cachePath);
    assert.equal(planReport.managedExploratory.playwrightVersion, cacheReceipt.playwrightVersion);
    assert.equal(planReport.managedExploratory.chromiumRevision, cacheReceipt.chromiumRevision);
    assert.equal(planReport.managedExploratory.browserVersion, cacheReceipt.browserVersion);

    fixture = await startSelfTestFixture();
    const exploration = await new Promise((resolveRun, rejectRun) => {
      const child = spawn(process.execPath, [installedCli, 'explore', '--url', fixture.url], { cwd: consumer, env, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
      child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
      child.once('error', rejectRun);
      child.once('close', status => resolveRun({ status, stdout, stderr }));
    });
    assert.equal(exploration.status, 0, `${exploration.stdout}\n${exploration.stderr}`);
    const report = JSON.parse(exploration.stdout);
    assert.equal(report.mode, 'A');
    assert.equal(report.status, 'passed');
    assert.equal(report.cleanup.status, 'verified');
    assert.deepEqual(readdirSync(consumer), []);
    for (const viewport of Object.values(report.viewports)) assert.ok(existsSync(join(report.evidence_directory, viewport.screenshot)));
    const oldCacheReceipt = readFileSync(join(cachePath, '.spectre-browser-cache.json'));
    const updatePack = join(root, 'update-pack');
    const updateSource = join(root, 'update-source');
    mkdirSync(updatePack);
    mkdirSync(updateSource);
    const packed = spawnSync('/usr/bin/npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', updatePack, packageRoot], {
      cwd: packageRoot, env, encoding: 'utf8', timeout: 120_000, maxBuffer: 4 * 1024 * 1024,
    });
    assert.equal(packed.status, 0, packed.stderr || packed.stdout);
    const archive = join(updatePack, JSON.parse(packed.stdout)[0].filename);
    const extracted = spawnSync('/usr/bin/tar', ['-xzf', archive, '-C', updateSource, '--strip-components=1'], {
      encoding: 'utf8', timeout: 60_000, maxBuffer: 1024 * 1024,
    });
    assert.equal(extracted.status, 0, extracted.stderr);
    writeFileSync(join(updateSource, 'package-lock.json'), readFileSync(join(packageRoot, 'package-lock.json')), { flag: 'wx' });
    const readmePath = join(updateSource, 'README.md');
    writeFileSync(readmePath, `${readFileSync(readmePath, 'utf8')}\\nPrivate cache rollback fixture.\\n`);
    const lifecycleFile = join(updateSource, 'bin', 'spectre-lifecycle.mjs');
    const lifecycleSource = readFileSync(lifecycleFile, 'utf8');
    const dependencyInstall = "['ci', '--omit=dev', '--ignore-scripts']";
    assert.ok(lifecycleSource.includes(dependencyInstall));
    const lifecycleEntry = 'async function lifecycleInstall(sourceValue, updating, authorizeLegacyPath = null) {\n';
    assert.ok(lifecycleSource.includes(lifecycleEntry));
    const pathSetup = '  if (process.env.SPECTRE_TEST_NPM_BIN) process.env.PATH = `${process.env.SPECTRE_TEST_NPM_BIN}:${process.env.PATH}`;\n';
    const changedLifecycle = lifecycleSource.replace(dependencyInstall, "['ci', '--omit=dev', '--ignore-scripts', '--prefer-offline']").replace(lifecycleEntry, lifecycleEntry + pathSetup);
    writeFileSync(lifecycleFile, changedLifecycle);
    const npmPath = process.env.PATH.split(delimiter).map(directory => join(directory, 'npm')).find(existsSync);
    assert.ok(npmPath);
    const npmBin = join(root, 'npm-bin');
    mkdirSync(npmBin);
    const npmLog = join(root, 'npm-commands.log');
    const npmWrapper = join(npmBin, 'npm');
    writeFileSync(npmWrapper, `#!/bin/sh\nprintf '%s\\n' "$*" >> "$SPECTRE_TEST_NPM_LOG"\nexec ${JSON.stringify(npmPath)} "$@"\n`);
    chmodSync(npmWrapper, 0o700);
    const updateEnv = { ...env, PATH: `${npmBin}${delimiter}${env.PATH}`, SPECTRE_TEST_NPM_LOG: npmLog, SPECTRE_TEST_NPM_BIN: npmBin, SPECTRE_INTERNAL_UPDATE_HANDOFF: '1' };
    const incompatibleSource = join(root, 'incompatible-source');
    mkdirSync(join(incompatibleSource, 'bin'), { recursive: true });
    const incompatibleManifest = JSON.parse(readFileSync(join(updateSource, 'package.json'), 'utf8'));
    incompatibleManifest.spectre.updateContract.minimumLauncherVersion = '3.0.0-rc.5';
    writeFileSync(join(incompatibleSource, 'package.json'), JSON.stringify(incompatibleManifest));
    writeFileSync(join(incompatibleSource, 'package-lock.json'), readFileSync(join(updateSource, 'package-lock.json')));
    writeFileSync(join(incompatibleSource, 'bin', 'spectre.mjs'), readFileSync(join(updateSource, 'bin', 'spectre.mjs')));
    const incompatibleInstall = spawnSync(publicLauncher, ['install', '--source', incompatibleSource], {
      cwd: consumer, env, encoding: 'utf8', timeout: 30_000, maxBuffer: 1024 * 1024,
    });
    assert.notEqual(incompatibleInstall.status, 0);
    assert.match(incompatibleInstall.stderr, /requires SPECTRE launcher 3\.0\.0-rc\.5 or later/);
    assert.deepEqual(readdirSync(generations).filter(name => !name.startsWith('.')), [roots[0]]);
    const brokenSource = join(root, 'broken-source');
    cpSync(updateSource, brokenSource, { recursive: true });
    const brokenManifest = JSON.parse(readFileSync(join(updateSource, 'package.json'), 'utf8'));
    delete brokenManifest.dependencies.playwright;
    writeFileSync(join(brokenSource, 'package.json'), JSON.stringify(brokenManifest));
    const failedStaging = spawnSync(publicLauncher, ['update', '--source', brokenSource], {
      cwd: consumer, env: updateEnv, encoding: 'utf8', timeout: 120_000, maxBuffer: 4 * 1024 * 1024,
    });
    assert.notEqual(failedStaging.status, 0);
    assert.match(`${failedStaging.stdout}\n${failedStaging.stderr}`, /missing its required Playwright dependency/);
    assert.deepEqual(readdirSync(generations).filter(name => !name.startsWith('.')), [roots[0]]);

    const failedUpdate = spawnSync(publicLauncher, ['update', '--source', updateSource], {
      cwd: consumer, env: { ...updateEnv, SPECTRE_TEST_FAIL_ACTIVATION: '1' }, encoding: 'utf8', timeout: 300_000, maxBuffer: 4 * 1024 * 1024,
    });
    assert.notEqual(failedUpdate.status, 0, failedUpdate.stdout);
    assert.match(`${failedUpdate.stdout}\n${failedUpdate.stderr}`, /activation failed by test request/);
    assert.deepEqual(readFileSync(join(installRoot, 'browser-cache', '.spectre-browser-cache.json')), oldCacheReceipt);
    assert.deepEqual(readdirSync(generations).filter(name => !name.startsWith('.')), [roots[0]]);

    const interruptedUpdate = spawnSync(publicLauncher, ['update', '--source', updateSource], {
      cwd: consumer, env: { ...updateEnv, SPECTRE_TEST_CRASH_AFTER_JOURNAL: '1' }, encoding: 'utf8', timeout: 300_000, maxBuffer: 4 * 1024 * 1024,
    });
    assert.equal(interruptedUpdate.status, 86, interruptedUpdate.stderr || interruptedUpdate.stdout);
    assert.equal(existsSync(join(state, 'spectre', 'lifecycle-journal.json')), true);
    const retriedUpdate = spawnSync(publicLauncher, ['update', '--source', updateSource], {
      cwd: consumer, env: updateEnv, encoding: 'utf8', timeout: 300_000, maxBuffer: 4 * 1024 * 1024,
    });
    assert.equal(retriedUpdate.status, 0, retriedUpdate.stderr || retriedUpdate.stdout);
    assert.match(readFileSync(npmLog, 'utf8'), /ci --omit=dev --ignore-scripts --prefer-offline/);
    assert.match(readFileSync(join(state, 'spectre', 'lifecycle-history.jsonl'), 'utf8'), /incoming_lifecycle_handoff_verified/);
    assert.equal(existsSync(join(state, 'spectre', 'lifecycle-journal.json')), false);
    const installedAfterUpdate = JSON.parse(readFileSync(join(state, 'spectre', 'lifecycle.json'), 'utf8'));
    assert.equal(installedAfterUpdate.version, JSON.parse(readFileSync(join(updateSource, 'package.json'), 'utf8')).version);
    assert.notEqual(installedAfterUpdate.installRoot, installRoot);
    assert.deepEqual(readFileSync(configFile), originalConfig);
    const reopened = new PersistentStore(stateDb);
    assert.deepEqual(reopened.get('session', 'upgrade-fixture'), { session_id: 'upgrade-fixture', state: 'preserved' });
    reopened.close();
    assert.deepEqual(readFileSync(join(installRoot, 'browser-cache', '.spectre-browser-cache.json')), oldCacheReceipt);
    const generationCount = readdirSync(generations).filter(name => !name.startsWith('.')).length;

    const repeatedUpdate = spawnSync(publicLauncher, ['update', '--source', updateSource], {
      cwd: consumer, env: updateEnv, encoding: 'utf8', timeout: 120_000, maxBuffer: 4 * 1024 * 1024,
    });
    assert.equal(repeatedUpdate.status, 0, repeatedUpdate.stderr || repeatedUpdate.stdout);
    assert.equal(readdirSync(generations).filter(name => !name.startsWith('.')).length, generationCount);
    const removed = spawnSync(publicLauncher, ['uninstall', '--keep-data'], {
      cwd: consumer, env, encoding: 'utf8', timeout: 120_000, maxBuffer: 4 * 1024 * 1024,
    });
    assert.equal(removed.status, 0, removed.stderr || removed.stdout);
    assert.equal(existsSync(publicLauncher), false);
    assert.deepEqual(readFileSync(configFile), originalConfig);
    const retainedStore = new PersistentStore(stateDb);
    assert.deepEqual(retainedStore.get('session', 'upgrade-fixture'), { session_id: 'upgrade-fixture', state: 'preserved' });
    retainedStore.close();
  } finally {
    await fixture?.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
