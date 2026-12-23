#!/usr/bin/env node
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { managedBrowserCachePath } from './browser-cache.mjs';
import { createDashboardCredential } from './dashboard-auth.mjs';
import { startDashboard } from './dashboard.mjs';
import { startSelfTestFixture } from './selftest/fixture-server.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let managedBrowserCacheError = null;
let managedCachePath = null;
try { managedCachePath = managedBrowserCachePath(root); }
catch (error) { managedBrowserCacheError = String(error.message).slice(0, 256); }
if (managedCachePath) process.env.PLAYWRIGHT_BROWSERS_PATH = managedCachePath;
else {
  managedBrowserCacheError ??= 'SPECTRE-managed Chromium cache is not installed';
  process.env.PLAYWRIGHT_BROWSERS_PATH = join(root, 'browser-cache');
}
const { BrowserSessionManager } = await import('./browser-session.mjs');
const packagePath = join(root, 'package.json');
let packageManifest = { name: 'omp-spectre', version: 'unknown' };
try { packageManifest = JSON.parse(readFileSync(packagePath, 'utf8')); } catch {}
const statuses = new Set(['passed', 'failed', 'unsupported', 'not_run', 'blocked_by_host', 'inconclusive']);
const cliArgs = process.argv.slice(2);
const operation = cliArgs.shift();
const allowedOptions = operation === 'selftest' ? new Set(['--json', '--full']) : new Set(['--json']);
if (!['doctor', 'selftest'].includes(operation) || cliArgs.some(arg => !allowedOptions.has(arg))) {
  console.error('Usage: spectre doctor --json | spectre selftest [--json] [--full]');
  process.exit(2);
}
const full = operation === 'selftest' && cliArgs.includes('--full');

const now = () => new Date().toISOString();
const hash = value => createHash('sha256').update(value).digest('hex');
const report = {
  schema_version: '1.0',
  operation,
  product: 'SPECTRE',
  version: packageManifest.version,
  run_id: randomUUID(),
  started_at: now(),
  completed_at: null,
  levels: {},
  inference_requests: 0,
  artifacts: [],
  truncated: false,
};

function level(status, reason, source, checks = [], evidence = []) {
  if (!statuses.has(status)) throw new Error(`invalid report status: ${status}`);
  return { status, reason, source, timestamp: now(), checks, evidence };
}

function check(id, status, summary, details = {}) {
  return { id, status, summary, ...details };
}

function findExecutable(name) {
  for (const directory of (process.env.PATH ?? '').split(process.platform === 'win32' ? ';' : ':')) {
    if (!directory) continue;
    const candidate = join(directory, process.platform === 'win32' ? `${name}.exe` : name);
    try { accessSync(candidate, constants.X_OK); return candidate; } catch {}
  }
  return null;
}

function s2Status() {
  const executable = findExecutable('omp');
  if (!executable) return level('unsupported', 'omp_not_installed', 'PATH executable presence check', [check('omp_cli', 'missing', 'OMP executable is not installed.')]);

  const inspect = args => spawnSync(executable, args, { encoding: 'utf8', timeout: 15_000, maxBuffer: 2 * 1024 * 1024 });
  const version = inspect(['--version']);
  const checks = [check('omp_cli', 'present', 'OMP executable is present.'), check('omp_version', version.status === 0 ? 'passed' : 'blocked_by_host', 'OMP CLI version was inspected.', { version: version.stdout?.trim() ?? null })];
  if (version.error || version.status !== 0 || !version.stdout?.trim()) return level('blocked_by_host', 'omp_version_introspection_unavailable', 'OMP model-independent integration', checks);

  const inspected = inspect(['plugin', 'doctor', '--json']);
  if (inspected.error || inspected.status !== 0) return level('blocked_by_host', 'omp_plugin_introspection_unavailable', 'OMP model-independent integration', [...checks, check('omp_registration', 'blocked_by_host', 'OMP plugin doctor could not inspect the active profile.')]);
  let plugins;
  try { plugins = JSON.parse(inspected.stdout); } catch {}
  if (!Array.isArray(plugins)) return level('blocked_by_host', 'omp_plugin_introspection_unavailable', 'OMP model-independent integration', [...checks, check('omp_registration', 'blocked_by_host', 'OMP plugin doctor returned an unsupported response.')]);
  const plugin = plugins.find(item => item?.name === 'plugin:omp-spectre');
  if (!plugin) return level('blocked_by_host', 'omp_spectre_not_registered', 'OMP model-independent integration', [...checks, check('omp_registration', 'blocked_by_host', 'The active OMP profile has no registered SPECTRE plugin.')]);
  const installedVersion = typeof plugin.message === 'string' && plugin.message.startsWith('v') ? plugin.message.slice(1).split(' ')[0] : null;
  if (plugin.status !== 'ok' || installedVersion !== packageManifest.version) {
    return level('failed', 'omp_spectre_registration_invalid', 'OMP model-independent integration', [...checks, check('omp_registration', 'failed', 'The registered SPECTRE plugin is unhealthy or has a different version.', { installed_version: installedVersion })]);
  }
  checks.push(check('omp_registration', 'passed', 'The active OMP profile loaded the expected SPECTRE version.', { version: installedVersion }));
  checks.push(check('omp_tools', 'unsupported', 'OMP does not expose structured tool-registry introspection.'));
  return level('blocked_by_host', 'omp_tool_registry_introspection_unsupported', 'OMP plugin registration is reported, but structured tool discovery is unavailable', checks);
}

async function staticChecks() {
  const checks = [];
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(packagePath, 'utf8'));
    checks.push(check('release_manifest', manifest.name === 'omp-spectre' && manifest.version === packageManifest.version ? 'passed' : 'failed', 'Package manifest is readable and identifies this SPECTRE release.', { sha256: hash(JSON.stringify(manifest)) }));
  } catch (error) {
    checks.push(check('release_manifest', 'failed', `Package manifest cannot be read: ${error.message}`));
  }
  const lockPath = join(root, 'package-lock.json');
  try {
    const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
    const lockOk = lock.name === packageManifest.name && lock.version === packageManifest.version && lock.packages?.['']?.version === packageManifest.version;
    checks.push(check('lockfile', lockOk ? 'passed' : 'failed', lockOk ? 'NPM lockfile identity and release version match the manifest.' : 'NPM lockfile identity or release version differs from the manifest.', { sha256: hash(readFileSync(lockPath)) }));
  } catch (error) {
    checks.push(check('lockfile', 'failed', `NPM lockfile cannot be read: ${error.message}`));
  }
  const extensionPath = join(root, 'src/main.ts');
  const skillPath = join(root, 'skills/spectre/SKILL.md');
  try {
    const source = readFileSync(extensionPath, 'utf8');
    const skill = readFileSync(skillPath, 'utf8');
    const tools = [...source.matchAll(/pi\.registerTool\(\{\s*name:\s*'([^']+)'/g)].map(match => match[1]);
    const commands = [...source.matchAll(/pi\.registerCommand\('([^']+)'/g)].map(match => match[1]);
    const skillName = skill.match(/^name:\s*(.+)$/m)?.[1]?.trim();
    const declarationsOk = packageManifest.omp?.extensions?.includes('./src/main.ts') && tools.length > 0 && commands.includes('spectre') && skillName === 'spectre';
    checks.push(check('static_declarations', declarationsOk ? 'passed' : 'failed', declarationsOk ? 'Static extension, tool, command and skill declarations were found; this does not prove OMP runtime registration.' : 'One or more static extension, tool, command or skill declarations are missing.', { tools, commands, skill: skillName, sha256: hash(source), skill_sha256: hash(skill) }));
  } catch (error) {
    checks.push(check('static_declarations', 'failed', `Static extension declarations cannot be read: ${error.message}`));
  }
  const runtimeOk = Number(process.versions.node.split('.')[0]) >= 24;
  checks.push(check('node_runtime', runtimeOk ? 'passed' : 'failed', `Node.js ${process.versions.node}${runtimeOk ? '' : ' is below required >=24.'}`, { required: '>=24' }));
  for (const [id, path] of [
    ['cli_entrypoint', join(root, 'bin/spectre.mjs')],
    ['browser_manager', join(root, 'src/browser-session.mjs')],
    ['dashboard', join(root, 'src/dashboard.mjs')],
    ['fixture_html', join(root, 'src/selftest/fixture/index.html')],
    ['fixture_css', join(root, 'src/selftest/fixture/styles.css')],
  ]) checks.push(check(id, existsSync(path) ? 'passed' : 'failed', existsSync(path) ? 'Shipped product path exists.' : 'Required shipped product path is missing.', { path }));
  let browserPath = null;
  let browserError = null;
  try {
    const { chromium } = await import('playwright');
    browserPath = chromium.executablePath();
  } catch (error) { browserError = error.message; }
  const browserExists = managedBrowserCacheError === null && browserPath !== null && existsSync(browserPath);
  const browserUnavailable = managedBrowserCacheError ?? (browserError ? `Playwright Chromium is unavailable: ${browserError}` : browserPath ? `Playwright Chromium is missing at ${browserPath}` : 'SPECTRE-managed Chromium cache is unavailable.');
  checks.push(check('chromium_dependency', browserExists ? 'passed' : 'failed', browserExists ? 'Playwright Chromium executable is installed in the SPECTRE-managed cache.' : browserUnavailable, browserPath ? { path: browserPath } : {}));
  const failed = checks.some(item => item.status === 'failed');
  return { checks, status: failed ? 'failed' : 'passed' };
}

async function createArtifactDirectory() {
  const base = resolve(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'spectre', 'diagnostics');
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const directory = join(base, report.run_id);
  mkdirSync(directory, { mode: 0o700 });
  if (process.platform !== 'win32') chmodSync(directory, 0o700);
  return directory;
}

function appendLog(path, entry) {
  writeFileSync(path, `${JSON.stringify({ run_id: report.run_id, timestamp: now(), ...entry })}\n`, { flag: 'a', mode: 0o600 });
}

async function runSelfTest(staticResult, artifactDirectory) {
  const checks = [];
  const evidence = [];
  const logPath = join(artifactDirectory, 'selftest.log');
  let fixture;
  let dashboard;
  let manager;
  let sessionId;
  let screenshotPath;
  let cleanupFailure = false;
  const record = (id, passed, summary, details = {}) => {
    checks.push(check(id, passed ? 'passed' : 'failed', summary, details));
    appendLog(logPath, { check: id, status: passed ? 'passed' : 'failed', summary });
    if (!passed) throw new Error(`${id}: ${summary}`);
  };
  try {
    record('s0_static', staticResult.status === 'passed', 'Static release and local dependency checks passed.');
    fixture = await startSelfTestFixture();
    record('fixture_listener', fixture.server.listening && fixture.server.address()?.address === '127.0.0.1', 'Fixture listens on an ephemeral loopback port.', { origin: fixture.origin });
    const token = randomBytes(32).toString('base64url');
    const credentials = [createDashboardCredential({ id: `selftest-${report.run_id}`, role: 'operator', token })];
    dashboard = await startDashboard({ host: '127.0.0.1', port: 0, credentials });
    const dashboardUrl = new URL(dashboard.url);
    const health = await fetch(new URL('/v1/health', dashboardUrl), { headers: { authorization: `Bearer ${token}` } });
    record('dashboard_health', health.status === 200, 'Dashboard health endpoint responds with the ephemeral dashboard credential.', { http_status: health.status });
    const denied = await fetch(new URL('/v1/me', dashboardUrl));
    record('dashboard_auth_denial', denied.status === 401, 'Dashboard protected endpoint denies missing credentials.', { http_status: denied.status });
    const authorized = await fetch(new URL('/v1/me', dashboardUrl), { headers: { authorization: `Bearer ${token}` } });
    record('dashboard_auth_success', authorized.status === 200, 'Dashboard protected endpoint accepts its ephemeral credential.', { http_status: authorized.status });

    manager = new BrowserSessionManager();
    const opened = await manager.open({ engine: 'chromium', url: fixture.url, allowedOrigins: [fixture.origin], viewport: { width: 1280, height: 800 } });

    sessionId = opened.session_id;
    const dom = await manager.inspect(sessionId, 'dom');
    record('browser_dom', dom.body_text.includes('A sign worth reading') && dom.body_text.includes('LIMEN'), 'Real Chromium loaded expected fixture DOM.', { browser_version: opened.browser_version });
    const style = await manager.inspect(sessionId, 'css', { selector: '[data-testid="design-target"]' });
    record('browser_style_bounds', style.computed.background_color !== '' && style.box?.width > 0 && style.box?.height > 0, 'Fixture computed style and non-empty bounding box were inspected.', { bounds: style.box, background_color: style.computed.background_color });
    const pageNetwork = await manager.inspect(sessionId, 'network');
    const externalRequests = pageNetwork.events.filter(event => event.kind === 'request' && new URL(event.url).origin !== fixture.origin);
    record('local_only_navigation', externalRequests.length === 0, 'Browser navigated only to the local fixture origin.', { request_count: pageNetwork.events.filter(event => event.kind === 'request').length, external_request_count: externalRequests.length });
    const preview = await manager.capturePreview(sessionId);
    screenshotPath = join(artifactDirectory, 'fixture.png');
    writeFileSync(screenshotPath, preview.png, { mode: 0o600 });
    record('screenshot', preview.png.length > 8 && preview.png.subarray(0, 8).toString('hex') === '89504e470d0a1a0a', 'Private PNG screenshot captured.', { bytes: preview.png.length, sha256: hash(preview.png) });
    evidence.push({ type: 'screenshot', path: screenshotPath, sha256: hash(preview.png), bytes: preview.png.length });

    if (full) {
      await manager.applyCandidateStyles(sessionId, `selftest-${report.run_id}`, [{ selector: '[data-testid="design-target"]', declarations: [{ property: 'color', value: 'rgb(1, 2, 3)' }] }]);
      const patched = await manager.inspectComputedStyle(sessionId, '[data-testid="design-target"]');
      record('css_candidate_patch', patched.computed.color === 'rgb(1, 2, 3)', 'Live CSS candidate patch changed the real fixture style.', { color: patched.computed.color });
      await manager.applyCandidateStyles(sessionId, `selftest-${report.run_id}`, []);
      const reset = await manager.inspectComputedStyle(sessionId, '[data-testid="design-target"]');
      record('css_candidate_reset', reset.computed.color === style.computed.color, 'Live CSS candidate patch reset to fixture baseline.', { color: reset.computed.color });
      await manager.setViewport(sessionId, { width: 390, height: 844, reduced_motion: true });
      const mobile = await manager.inspectComputedStyle(sessionId, '[data-testid="design-target"]');
      const viewport = manager.viewport(sessionId);
      let reduced = await manager.inspect(sessionId, 'dom');
      const deadline = Date.now() + 1000;
      while (!reduced.body_text.includes('reduced') && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 10));
        reduced = await manager.inspect(sessionId, 'dom');
      }
      record('responsive_reduced_motion', mobile.box?.width > 0 && mobile.box.width < style.box.width && viewport.reduced_motion && reduced.body_text.includes('reduced'), 'Mobile viewport and browser reduced-motion media state applied.', { bounds: mobile.box, reduced_motion: viewport.reduced_motion });
    }
    report.levels.S1 = level('passed', null, 'Real local SPECTRE browser/session and dashboard primitives', checks, evidence);
  } catch (error) {
    report.levels.S1 = level('failed', String(error.message).slice(0, 512), 'S1 local fixture, browser and dashboard execution', checks, evidence);
    appendLog(logPath, { error: String(error.message).slice(0, 512) });
  } finally {
    if (sessionId && manager) {
      try {
        const closed = await manager.close(sessionId);
        const repeatClose = await manager.close(sessionId);
        recordCleanup(checks, 'browser_session_closed', closed.state === 'closed', 'Browser session and context closed.', logPath);
        recordCleanup(checks, 'browser_idempotent_close', repeatClose.state === 'closed', 'Browser session repeated close is idempotent.', logPath);
      } catch (error) {
        cleanupFailure = true;
        recordCleanup(checks, 'browser_close', false, `Browser session cleanup failed: ${String(error.message).slice(0, 256)}`, logPath);
      }
      const retained = manager.retainedResources();
      const resource = retained.find(item => item.session_id === sessionId);
      const verified = resource?.state === 'closed' && resource.browser_exit_status?.code === 0 && !resource.browser_exit_status?.signal && resource.guardian_exit_status?.code === 0 && !resource.guardian_exit_status?.signal;
      if (!verified) cleanupFailure = true;
      recordCleanup(checks, 'browser_resource_exit', verified, verified ? 'Browser and guardian exits were confirmed with status 0.' : 'Browser or guardian exit could not be confirmed.', logPath, { resources: resource ?? null });
    }
    if (dashboard) {
      try { await dashboard.stop(); }
      catch (error) { cleanupFailure = true; recordCleanup(checks, 'dashboard_cleanup', false, String(error.message).slice(0, 256), logPath); }
    }
    if (fixture) {
      try {
        await fixture.stop();
        let listenerClosed = !fixture.server.listening && fixture.server.address() === null;
        try { await fetch(fixture.url, { signal: AbortSignal.timeout(1000) }); listenerClosed = false; } catch {}
        if (!listenerClosed) cleanupFailure = true;
        recordCleanup(checks, 'fixture_listener_closed', listenerClosed, listenerClosed ? 'Fixture listener closed and no longer accepts connections.' : 'Fixture listener closure could not be confirmed.', logPath);
      } catch (error) { cleanupFailure = true; recordCleanup(checks, 'fixture_cleanup', false, String(error.message).slice(0, 256), logPath); }
    }
    if (manager) {
      try { await manager.closeAll(); }
      catch (error) { cleanupFailure = true; recordCleanup(checks, 'manager_close_all', false, String(error.message).slice(0, 256), logPath); }
    }
    if (cleanupFailure && report.levels.S1?.status === 'passed') report.levels.S1 = level('failed', 'cleanup_not_verified', 'S1 local fixture, browser and dashboard execution', checks, evidence);
  }
  return { cleanupFailure, logPath, screenshotPath };
}

function recordCleanup(checks, id, passed, summary, logPath, details = {}) {
  checks.push(check(id, passed ? 'passed' : 'failed', summary, details));
  appendLog(logPath, { check: id, status: passed ? 'passed' : 'failed', summary });
}

function nativeProjectReadiness() {
  const projectRoot = resolve(process.cwd());
  const packageJsonPresent = existsSync(join(projectRoot, 'package.json'));
  const playwrightInstalled = existsSync(join(projectRoot, 'node_modules', '.bin', 'playwright'));
  const configPresent = ['ts', 'js', 'mts', 'mjs', 'cts', 'cjs'].some(extension => existsSync(join(projectRoot, `playwright.config.${extension}`)));
  return { ready: packageJsonPresent && playwrightInstalled && configPresent, packageJsonPresent, playwrightInstalled, configPresent };
}

function recordReadiness(staticResult) {
  const node = staticResult.checks.find(item => item.id === 'node_runtime');
  const browser = staticResult.checks.find(item => item.id === 'chromium_dependency');
  report.managedExploratory = {
    status: node?.status === 'passed' && browser?.status === 'passed' ? 'ready' : 'degraded',
    owner: 'SPECTRE',
    nodeRuntime: node?.status ?? 'unavailable',
    chromium: browser?.status ?? 'unavailable',
  };
  report.projectNative = nativeProjectReadiness();
}

async function main() {
  const staticResult = await staticChecks();
  report.levels.S0 = level(staticResult.status, staticResult.status === 'passed' ? null : 'one_or_more_static_checks_failed', 'Local installed release manifest, runtime and dependency inspection', staticResult.checks);
  recordReadiness(staticResult);
  report.levels.S2 = s2Status();
  report.levels.S3 = level('not_run', 'separate_model_authorization_required', 'Authorization boundary');
  if (operation === 'doctor') {
    report.levels.S1 = level('not_run', 'doctor_is_read_only', 'Product doctor');
    report.completed_at = now();
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.exitCode = staticResult.status === 'passed' ? 0 : 1;
    return;
  }
  let artifactDirectory;
  try { artifactDirectory = await createArtifactDirectory(); }
  catch (error) {
    report.levels.S1 = level('failed', `private_artifact_storage_unavailable: ${String(error.message).slice(0, 384)}`, 'S1 evidence storage');
    report.completed_at = now();
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.exitCode = 1;
    return;
  }
  report.artifacts.push(artifactDirectory);
  const result = await runSelfTest(staticResult, artifactDirectory);
  if (result.logPath) report.artifacts.push(result.logPath);
  if (result.screenshotPath) report.artifacts.push(result.screenshotPath);
  report.completed_at = now();
  const reportPath = join(artifactDirectory, 'report.json');
  report.artifacts.push(reportPath);
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.exitCode = report.levels.S0.status === 'passed' && report.levels.S1.status === 'passed' && !result.cleanupFailure ? 0 : 1;
}

await main().catch(error => {
  report.completed_at = now();
  report.levels.S0 ??= level('failed', String(error.message).slice(0, 512), 'Product diagnostics startup');
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.exitCode = 1;
});
