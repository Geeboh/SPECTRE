import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { startSelfTestFixture } from '../src/selftest/fixture-server.mjs';

const packageRoot = resolve(import.meta.dirname, '..');

test('clean install and failed update retain generation-owned Chromium cache', { timeout: 360_000 }, async () => {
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

    const failedUpdate = spawnSync(process.execPath, [installedCli, 'install', '--source', updateSource], {
      cwd: consumer, env: { ...env, SPECTRE_TEST_FAIL_ACTIVATION: '1' }, encoding: 'utf8', timeout: 300_000, maxBuffer: 4 * 1024 * 1024,
    });
    assert.notEqual(failedUpdate.status, 0, failedUpdate.stdout);
    assert.match(`${failedUpdate.stdout}\\n${failedUpdate.stderr}`, /activation failed by test request/);
    assert.deepEqual(readFileSync(join(installRoot, 'browser-cache', '.spectre-browser-cache.json')), oldCacheReceipt);
    const remainingGenerations = readdirSync(generations).filter(name => !name.startsWith('.'));
    assert.deepEqual(remainingGenerations, [roots[0]]);
  } finally {
    await fixture?.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
