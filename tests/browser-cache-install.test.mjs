import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PersistentStore } from '../src/storage.mjs';
import { startSelfTestFixture } from '../src/selftest/fixture-server.mjs';

const packageRoot = resolve(import.meta.dirname, '..');
function fileDigest(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

async function treeDigest(root) {
  const hash = createHash('sha256');
  async function visit(directory, relative = '') {
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name);
      const itemPath = relative ? `${relative}/${name}` : name;
      const info = lstatSync(path);
      const type = info.isDirectory() ? 'd' : info.isFile() ? 'f' : info.isSymbolicLink() ? 'l' : '?';
      hash.update(`${type}\\0${itemPath}\\0${info.mode}\\0${info.size}\\0`);
      if (info.isDirectory()) await visit(path, itemPath);
      else if (info.isSymbolicLink()) hash.update(readlinkSync(path));
      else if (info.isFile()) for await (const chunk of createReadStream(path)) hash.update(chunk);
      else throw new Error(`unsupported generation entry ${itemPath}`);
    }
  }
  await visit(root);
  return hash.digest('hex');
}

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
  const installTools = join(root, 'install-tools');
  mkdirSync(installTools);
  const ompStub = join(installTools, 'omp');
  writeFileSync(ompStub, `#!/bin/sh
if [ "$1" = plugin ] && [ "$2" = list ]; then
  echo '{"npm":[],"marketplace":[]}'
else
  exit 2
fi
`);
  chmodSync(ompStub, 0o700);
  const installEnv = { ...env, PATH: `${installTools}${delimiter}${env.PATH}` };
  assert.equal(Object.hasOwn(env, 'PLAYWRIGHT_BROWSERS_PATH'), false);
  let fixture;
  try {
    const install = spawnSync('/bin/bash', [join(packageRoot, 'install.sh'), '--standalone', '--channel', 'prerelease'], {
      cwd: root, env: installEnv, encoding: 'utf8', timeout: 300_000, maxBuffer: 4 * 1024 * 1024,
    });
    assert.equal(install.status, 0, install.stderr || install.stdout);

    const generations = join(data, 'spectre', 'generations');
    const roots = readdirSync(generations).filter(name => !name.startsWith('.'));
    assert.equal(roots.length, 1);
    const installRoot = join(generations, roots[0]);
    const lifecycleState = JSON.parse(readFileSync(join(state, 'spectre', 'lifecycle.json'), 'utf8'));
    assert.equal(lifecycleState.integrationMode, 'standalone');
    assert.equal(lifecycleState.updateChannel, 'prerelease');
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
    const releaseMock = join(root, 'release-check-mock.mjs');
    writeFileSync(releaseMock, `import { readFileSync } from 'node:fs';\nconst nativeFetch = globalThis.fetch.bind(globalThis);\nglobalThis.fetch = async (input, init) => {\n  const url = new URL(String(input));\n  if (url.origin === 'https://api.github.com' && url.pathname === '/repos/Geeboh/SPECTRE/releases') return new Response(process.env.SPECTRE_TEST_RELEASE_JSON, { status: 200, headers: { 'content-type': 'application/json' } });\n  if (url.hostname === 'github.com' && url.pathname.endsWith('/release-manifest.json')) return new Response(process.env.SPECTRE_TEST_RELEASE_MANIFEST, { status: 200 });\n  if (url.hostname === 'github.com' && url.pathname.endsWith('.sha256')) return new Response(process.env.SPECTRE_TEST_RELEASE_SIDECAR, { status: 200 });\n  if (url.hostname === 'github.com' && url.pathname.endsWith('.tar.gz')) return new Response(readFileSync(process.env.SPECTRE_TEST_RELEASE_ARCHIVE_PATH), { status: 200 });\n  if (['127.0.0.1', 'localhost', '::1'].includes(url.hostname)) return nativeFetch(input, init);\n  throw new Error(\`unexpected mocked release asset request: \${url.origin}\${url.pathname}\`);\n};\n`);
    const releaseMockOptions = `--import=${pathToFileURL(releaseMock).href}`;
    const remoteVersion = '3.0.1';
    const releaseAsset = name => ({ name, size: 32, digest: `sha256:${'a'.repeat(64)}`, browser_download_url: `https://github.com/Geeboh/SPECTRE/releases/download/v${remoteVersion}/${encodeURIComponent(name)}` });
    const oldPrerelease = { id: 501, url: 'https://api.github.com/repos/Geeboh/SPECTRE/releases/501', html_url: 'https://github.com/Geeboh/SPECTRE/releases/tag/v3.0.0-rc.3', tag_name: 'v3.0.0-rc.3', draft: false, prerelease: true, assets: [] };
    const persistChannel = spawnSync(publicLauncher, ['update', '--channel', 'prerelease', '--json'], {
      cwd: consumer, env: { ...env, NODE_OPTIONS: releaseMockOptions, SPECTRE_TEST_RELEASE_JSON: JSON.stringify([oldPrerelease]) }, encoding: 'utf8', timeout: 30_000,
    });
    assert.equal(persistChannel.status, 0, persistChannel.stderr || persistChannel.stdout);
    assert.equal(JSON.parse(readFileSync(join(state, 'spectre', 'lifecycle.json'), 'utf8')).updateChannel, 'prerelease');

    const stableRelease = {
      id: 502, url: 'https://api.github.com/repos/Geeboh/SPECTRE/releases/502', html_url: `https://github.com/Geeboh/SPECTRE/releases/tag/v${remoteVersion}`,
      tag_name: `v${remoteVersion}`, draft: false, prerelease: false,
      assets: [releaseAsset('release-manifest.json'), releaseAsset(`spectre-${remoteVersion}-linux-x64.tar.gz`), releaseAsset(`spectre-${remoteVersion}-linux-x64.tar.gz.sha256`)],
    };
    const lifecycleManifest = join(state, 'spectre', 'lifecycle.json');
    const lifecycleHistory = join(state, 'spectre', 'lifecycle-history.jsonl');
    const generationsRoot = join(data, 'spectre', 'generations');
    const beforeCheck = {
      manifest: fileDigest(lifecycleManifest), history: fileDigest(lifecycleHistory), config: fileDigest(configFile),
      sqlite: fileDigest(stateDb), generations: await treeDigest(generationsRoot),
    };
    const check = spawnSync(publicLauncher, ['update', '--check', '--version', remoteVersion, '--channel', 'stable', '--json'], {
      cwd: consumer, env: { ...env, NODE_OPTIONS: releaseMockOptions, SPECTRE_TEST_RELEASE_JSON: JSON.stringify([stableRelease]) }, encoding: 'utf8', timeout: 30_000,
    });
    assert.equal(check.status, 0, check.stderr || check.stdout);
    const checkReport = JSON.parse(check.stdout);
    assert.equal(checkReport.ready, true);
    assert.equal(checkReport.candidateVersion, remoteVersion);
    assert.equal(checkReport.channel, 'stable');
    assert.deepEqual({
      manifest: fileDigest(lifecycleManifest), history: fileDigest(lifecycleHistory), config: fileDigest(configFile),
      sqlite: fileDigest(stateDb), generations: await treeDigest(generationsRoot),
    }, beforeCheck);
    const failedCheck = spawnSync(publicLauncher, ['update', '--check', '--channel', 'stable'], {
      cwd: consumer, env: { ...env, NODE_OPTIONS: releaseMockOptions, SPECTRE_TEST_RELEASE_JSON: 'not-json' }, encoding: 'utf8', timeout: 30_000,
    });
    assert.notEqual(failedCheck.status, 0);
    assert.deepEqual({
      manifest: fileDigest(lifecycleManifest), history: fileDigest(lifecycleHistory), config: fileDigest(configFile),
      sqlite: fileDigest(stateDb), generations: await treeDigest(generationsRoot),
    }, beforeCheck);
    const remoteArchiveName = `spectre-${remoteVersion}-linux-x64.tar.gz`;
    let remoteHash = 'f'.repeat(64);
    let remoteManifest = JSON.stringify({
      product: 'SPECTRE',
      version: remoteVersion,
      release_tag: `v${remoteVersion}`,
      release_url: `https://github.com/Geeboh/SPECTRE/releases/tag/v${remoteVersion}`,
      status: 'qualified-stable', release_type: 'stable', platform: 'Linux x86-64',
      source_commit: 'a'.repeat(40), artifact_code_commit: 'b'.repeat(40), artifact_code_tree: 'c'.repeat(40),
      artifact: { size_bytes: 4096, sha256: remoteHash, package_manifest_version: remoteVersion, package_lock_version: remoteVersion, cli_version: remoteVersion },
    });
    const badRemoteSidecar = `${'0'.repeat(64)}  ${remoteArchiveName}\n`;
    const remoteAsset = (name, bytes, sha = createHash('sha256').update(bytes).digest('hex')) => ({
      name, size: Buffer.byteLength(bytes), digest: `sha256:${sha}`,
      browser_download_url: `https://github.com/Geeboh/SPECTRE/releases/download/v${remoteVersion}/${encodeURIComponent(name)}`,
    });
    const badRelease = {
      id: 503, url: 'https://api.github.com/repos/Geeboh/SPECTRE/releases/503', html_url: `https://github.com/Geeboh/SPECTRE/releases/tag/v${remoteVersion}`,
      tag_name: `v${remoteVersion}`, draft: false, prerelease: false,
      assets: [remoteAsset('release-manifest.json', remoteManifest), remoteAsset(remoteArchiveName, 'x'.repeat(4096), remoteHash), remoteAsset(`${remoteArchiveName}.sha256`, badRemoteSidecar)],
    };
    const beforeFailedAcquire = {
      manifest: fileDigest(lifecycleManifest), history: fileDigest(lifecycleHistory), config: fileDigest(configFile), sqlite: fileDigest(stateDb), generations: await treeDigest(generationsRoot),
    };
    const failedAcquire = spawnSync(publicLauncher, ['update', '--channel', 'stable', '--json'], {
      cwd: consumer,
      env: { ...env, NODE_OPTIONS: releaseMockOptions, SPECTRE_TEST_RELEASE_JSON: JSON.stringify([badRelease]), SPECTRE_TEST_RELEASE_MANIFEST: remoteManifest, SPECTRE_TEST_RELEASE_SIDECAR: badRemoteSidecar },
      encoding: 'utf8', timeout: 30_000,
    });
    assert.notEqual(failedAcquire.status, 0);
    assert.match(`${failedAcquire.stdout}\n${failedAcquire.stderr}`, /checksum sidecar disagrees with its manifest/);
    assert.deepEqual({
      manifest: fileDigest(lifecycleManifest), history: fileDigest(lifecycleHistory), config: fileDigest(configFile), sqlite: fileDigest(stateDb), generations: await treeDigest(generationsRoot),
    }, beforeFailedAcquire);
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
    const lifecycleEntry = 'async function lifecycleInstall(sourceValue, updating, authorizeLegacyPath = null, requestedUpdateChannel = null, rollback = null) {\n';
    assert.ok(lifecycleSource.includes(lifecycleEntry));
    const pathSetup = '  if (process.env.SPECTRE_TEST_NPM_BIN) process.env.PATH = `${process.env.SPECTRE_TEST_NPM_BIN}:${process.env.PATH}`;\n';
    const changedLifecycle = lifecycleSource.replace(dependencyInstall, "['ci', '--omit=dev', '--ignore-scripts', '--prefer-offline']").replace(lifecycleEntry, lifecycleEntry + pathSetup);
    writeFileSync(lifecycleFile, changedLifecycle);
    const candidateManifest = JSON.parse(readFileSync(join(updateSource, 'package.json'), 'utf8'));
    const candidateLock = JSON.parse(readFileSync(join(updateSource, 'package-lock.json'), 'utf8'));
    candidateManifest.version = remoteVersion;
    candidateManifest.spectre.updateContract.minimumLauncherVersion = '3.0.0';
    candidateLock.version = remoteVersion;
    candidateLock.packages[''].version = remoteVersion;
    const candidateLockBytes = `${JSON.stringify(candidateLock, null, 2)}\n`;
    candidateManifest.spectre.updateContract.packageLockSha512 = createHash('sha512').update(candidateLockBytes).digest('hex');
    writeFileSync(join(updateSource, 'package.json'), `${JSON.stringify(candidateManifest, null, 2)}\n`);
    writeFileSync(join(updateSource, 'package-lock.json'), candidateLockBytes);
    for (const relative of ['bin/spectre.mjs', 'bin/spectre-status.mjs', 'src/main.ts', 'src/spectre-qa.mjs', 'src/service.mjs', 'scripts/diagnose-install.mjs', 'scripts/benchmark-m3.mjs', 'install.sh']) {
      const path = join(updateSource, relative);
      writeFileSync(path, readFileSync(path, 'utf8').replaceAll('3.0.0', remoteVersion));
    }
    const remotePackageRoot = join(root, `spectre-${remoteVersion}`);
    cpSync(updateSource, remotePackageRoot, { recursive: true });
    const remoteArchive = join(root, remoteArchiveName);
    const packedRemote = spawnSync('/usr/bin/tar', ['-czf', remoteArchive, '-C', root, `spectre-${remoteVersion}`], { encoding: 'utf8' });
    assert.equal(packedRemote.status, 0, packedRemote.stderr);
    const remoteBytes = readFileSync(remoteArchive);
    remoteHash = createHash('sha256').update(remoteBytes).digest('hex');
    remoteManifest = `${JSON.stringify({
      product: 'SPECTRE',
      version: remoteVersion,
      release_tag: `v${remoteVersion}`,
      release_url: `https://github.com/Geeboh/SPECTRE/releases/tag/v${remoteVersion}`,
      status: 'qualified-stable', release_type: 'stable', platform: 'Linux x86-64',
      source_commit: 'a'.repeat(40), artifact_code_commit: 'b'.repeat(40), artifact_code_tree: 'c'.repeat(40),
      artifact: { size_bytes: remoteBytes.length, sha256: remoteHash, package_manifest_version: remoteVersion, package_lock_version: remoteVersion, cli_version: remoteVersion },
    }, null, 2)}\n`;
    const remoteSidecar = `${remoteHash}  ${remoteArchiveName}\n`;
    const assetFromBytes = (name, bytes) => ({
      name, size: bytes.length, digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
      browser_download_url: `https://github.com/Geeboh/SPECTRE/releases/download/v${remoteVersion}/${encodeURIComponent(name)}`,
    });
    const validRelease = {
      id: 504, url: 'https://api.github.com/repos/Geeboh/SPECTRE/releases/504',
      html_url: `https://github.com/Geeboh/SPECTRE/releases/tag/v${remoteVersion}`,
      tag_name: `v${remoteVersion}`, draft: false, prerelease: false,
      assets: [
        assetFromBytes('release-manifest.json', Buffer.from(remoteManifest)),
        assetFromBytes(remoteArchiveName, remoteBytes),
        assetFromBytes(`${remoteArchiveName}.sha256`, Buffer.from(remoteSidecar)),
      ],
    };
    const npmPath = process.env.PATH.split(delimiter).map(directory => join(directory, 'npm')).find(existsSync);
    const npmBin = join(root, 'npm-bin');
    mkdirSync(npmBin);
    const npmLog = join(root, 'npm-commands.log');
    const npmWrapper = join(npmBin, 'npm');
    writeFileSync(npmWrapper, `#!/bin/sh\nprintf '%s\\n' "$*" >> "$SPECTRE_TEST_NPM_LOG"\nexec ${JSON.stringify(npmPath)} "$@"\n`);
    chmodSync(npmWrapper, 0o700);
    const updateEnv = { ...env, PATH: `${npmBin}${delimiter}${env.PATH}`, SPECTRE_TEST_NPM_LOG: npmLog, SPECTRE_TEST_NPM_BIN: npmBin, SPECTRE_INTERNAL_UPDATE_HANDOFF: '1' };
    const remoteUpdateEnv = {
      ...updateEnv,
      NODE_OPTIONS: releaseMockOptions,
      SPECTRE_TEST_RELEASE_JSON: JSON.stringify([validRelease]),
      SPECTRE_TEST_RELEASE_MANIFEST: remoteManifest,
      SPECTRE_TEST_RELEASE_SIDECAR: remoteSidecar,
      SPECTRE_TEST_RELEASE_ARCHIVE_PATH: remoteArchive,
    };
    const incompatibleSource = join(root, 'incompatible-source');
    mkdirSync(join(incompatibleSource, 'bin'), { recursive: true });
    const incompatibleManifest = JSON.parse(readFileSync(join(updateSource, 'package.json'), 'utf8'));
    incompatibleManifest.version = '3.0.2';
    incompatibleManifest.spectre.updateContract.minimumLauncherVersion = '3.0.2';
    const incompatibleLock = JSON.parse(readFileSync(join(updateSource, 'package-lock.json'), 'utf8'));
    incompatibleLock.version = incompatibleManifest.version;
    incompatibleLock.packages[''].version = incompatibleManifest.version;
    const incompatibleLockBytes = `${JSON.stringify(incompatibleLock, null, 2)}\n`;
    incompatibleManifest.spectre.updateContract.packageLockSha512 = createHash('sha512').update(incompatibleLockBytes).digest('hex');
    writeFileSync(join(incompatibleSource, 'package.json'), JSON.stringify(incompatibleManifest));
    writeFileSync(join(incompatibleSource, 'package-lock.json'), incompatibleLockBytes);
    writeFileSync(join(incompatibleSource, 'bin', 'spectre.mjs'), readFileSync(join(updateSource, 'bin', 'spectre.mjs')));
    const incompatibleInstall = spawnSync(publicLauncher, ['install', '--source', incompatibleSource], {
      cwd: consumer, env, encoding: 'utf8', timeout: 30_000, maxBuffer: 1024 * 1024,
    });
    assert.notEqual(incompatibleInstall.status, 0);
    assert.match(incompatibleInstall.stderr, /requires SPECTRE launcher 3\.0\.2 or later/);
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
    const retriedUpdate = spawnSync(publicLauncher, ['update', '--version', remoteVersion, '--channel', 'stable', '--json'], {
      cwd: consumer, env: remoteUpdateEnv, encoding: 'utf8', timeout: 300_000, maxBuffer: 4 * 1024 * 1024,
    });
    assert.equal(retriedUpdate.status, 0, retriedUpdate.stderr || retriedUpdate.stdout);
    assert.match(readFileSync(npmLog, 'utf8'), /ci --omit=dev --ignore-scripts --prefer-offline/);
    assert.match(readFileSync(join(state, 'spectre', 'lifecycle-history.jsonl'), 'utf8'), /incoming_lifecycle_handoff_verified/);
    assert.equal(existsSync(join(state, 'spectre', 'lifecycle-journal.json')), false, `journal remains after retry; manifest=${JSON.stringify(JSON.parse(readFileSync(lifecycleManifest, 'utf8')))}; output=${retriedUpdate.stdout}\n${retriedUpdate.stderr}`);
    const installedAfterUpdate = JSON.parse(readFileSync(join(state, 'spectre', 'lifecycle.json'), 'utf8'));
    assert.equal(installedAfterUpdate.version, JSON.parse(readFileSync(join(updateSource, 'package.json'), 'utf8')).version);
    assert.notEqual(installedAfterUpdate.installRoot, installRoot);
    assert.equal(installedAfterUpdate.integrationMode, 'standalone');
    assert.equal(installedAfterUpdate.updateChannel, 'stable');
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
    assert.equal(JSON.parse(readFileSync(join(state, 'spectre', 'lifecycle.json'), 'utf8')).updateChannel, 'stable');
    const stableTransition = spawnSync(publicLauncher, ['update', '--source', updateSource, '--channel', 'stable'], {
      cwd: consumer, env: updateEnv, encoding: 'utf8', timeout: 120_000, maxBuffer: 4 * 1024 * 1024,
    });
    assert.equal(stableTransition.status, 0, stableTransition.stderr || stableTransition.stdout);
    assert.equal(JSON.parse(readFileSync(join(state, 'spectre', 'lifecycle.json'), 'utf8')).updateChannel, 'stable');
    assert.equal(readdirSync(generations).filter(name => !name.startsWith('.')).length, generationCount);
    assert.equal(readdirSync(generations).filter(name => !name.startsWith('.')).length, generationCount);
    const beforeRollback = JSON.parse(readFileSync(lifecycleManifest, 'utf8'));
    assert.equal(beforeRollback.version, remoteVersion);
    const rollback = spawnSync(publicLauncher, ['rollback', '--json'], {
      cwd: consumer, env: updateEnv, encoding: 'utf8', timeout: 300_000, maxBuffer: 4 * 1024 * 1024,
    });
    assert.equal(rollback.status, 0, rollback.stderr || rollback.stdout);
    const rollbackReport = JSON.parse(rollback.stdout);
    const rolledBack = JSON.parse(readFileSync(lifecycleManifest, 'utf8'));
    assert.equal(rollbackReport.rolledBack, true);
    assert.equal(rollbackReport.fromVersion, remoteVersion);
    assert.equal(rolledBack.version, '3.0.0');
    assert.equal(rolledBack.rollbackTarget, null);
    assert.notEqual(rolledBack.installRoot, beforeRollback.installRoot);
    assert.equal(rolledBack.integrationMode, 'standalone');
    assert.deepEqual(readFileSync(configFile), originalConfig);
    const restoredStore = new PersistentStore(stateDb);
    assert.deepEqual(restoredStore.get('session', 'upgrade-fixture'), { session_id: 'upgrade-fixture', state: 'preserved' });
    restoredStore.close();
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
