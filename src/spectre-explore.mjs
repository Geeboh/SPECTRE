import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { BrowserSessionManager } from './browser-session.mjs';
import { redactText as redactSensitiveText } from './evidence.mjs';

const VIEWPORTS = { desktop: { width: 1280, height: 800 }, mobile: { width: 390, height: 844 } };

function canonicalPath(path) {
  let existing = resolve(path);
  const suffix = [];
  while (!existsSync(existing)) {
    suffix.unshift(basename(existing));
    const parent = dirname(existing);
    if (parent === existing) throw new Error('cannot resolve SPECTRE evidence directory');
    existing = parent;
  }
  return resolve(realpathSync(existing), ...suffix);
}

function isWithin(parent, child) {
  const rel = relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function createEvidenceDirectory(runId) {
  const stateHome = resolve(process.env.XDG_STATE_HOME || resolve(homedir(), '.local', 'state'));
  const targetRoot = realpathSync(process.cwd());
  const root = canonicalPath(resolve(stateHome, 'spectre', 'exploratory-qa'));
  if (isWithin(targetRoot, root)) throw new Error('SPECTRE evidence state must be outside the consumer workspace');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') chmodSync(root, 0o700);
  const metadata = lstatSync(root);
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new Error('SPECTRE evidence directory is not a private directory');
  const directory = resolve(root, runId);
  mkdirSync(directory, { mode: 0o700 });
  if (process.platform !== 'win32') chmodSync(directory, 0o700);
  return directory;
}

function safeTarget(url) {
  const target = new URL(url);
  if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) {
    throw new Error('explore URL must be HTTP(S) and contain no credentials');
  }
  return target;
}

function redactText(value) {
  return redactSensitiveText(value);
}

function summarizeConsole(result) {
  const counts = {};
  for (const message of result.messages) counts[message.type] = (counts[message.type] ?? 0) + 1;
  const errors = result.messages.filter(message => message.type === 'error');
  return {
    counts,
    error_count: errors.length,
    errors: errors.slice(0, 10).map(message => redactText(message.text)),
    truncated: result.truncated || errors.length > 10,
  };
}

function summarizeNetwork(result) {
  const responseStatusCounts = {};
  const httpErrors = [];
  const requestFailures = [];
  let requests = 0;
  for (const event of result.events) {
    if (event.kind === 'request') requests++;
    if (event.kind === 'response') {
      responseStatusCounts[event.status] = (responseStatusCounts[event.status] ?? 0) + 1;
      if (event.status >= 400) httpErrors.push({ status: event.status });
    }
    if (event.kind === 'request_failed') {
      requestFailures.push({
        method: event.method,
        resource_type: event.resource_type,
        reason: redactText(event.failure ?? 'request failed'),
      });
    }
  }
  return {
    request_count: requests,
    response_status_counts: responseStatusCounts,
    http_error_count: httpErrors.length,
    http_errors: httpErrors.slice(0, 10),
    request_failure_count: requestFailures.length,
    request_failures: requestFailures.slice(0, 10),
    truncated: result.truncated || httpErrors.length > 10 || requestFailures.length > 10,
  };
}

function summarizeAccessibility(result, controls) {
  const roleCounts = {};
  for (const line of result.snapshot.split(/\r?\n/)) {
    const role = /^\s*-\s+([a-z][\w-]*)\b/i.exec(line)?.[1];
    if (role) roleCounts[role] = (roleCounts[role] ?? 0) + 1;
  }
  const kindCounts = {};
  for (const control of controls.controls) kindCounts[control.kind] = (kindCounts[control.kind] ?? 0) + 1;
  return {
    role_counts: roleCounts,
    controls: {
      count: controls.controls.length,
      visible: controls.controls.filter(control => control.visible).length,
      enabled: controls.controls.filter(control => control.enabled).length,
      unnamed: controls.controls.filter(control => !control.accessible_name).length,
      kind_counts: kindCounts,
    },
    truncated: result.truncated || controls.truncated,
  };
}

function validateInteractionSteps(steps) {
  if (!Array.isArray(steps) || steps.length > 5) throw new Error('interactions must be an array of at most five typed steps');
  return steps.map(step => {
    if (!step || step.action !== 'click' || typeof step.accessible_name !== 'string' ||
        !step.accessible_name.trim() || step.accessible_name.length > 256) {
      throw new Error('interaction steps support click with an accessible name of 1 to 256 characters');
    }
    return { action: 'click', accessible_name: step.accessible_name.trim() };
  });
}

async function runInteractions(manager, sessionId, steps, signal) {
  const results = [];
  for (const [index, step] of steps.entries()) {
    abortIfRequested(signal);
    const controls = await manager.discoverControls(sessionId, { limit: 64 });
    const matches = controls.controls.filter(control =>
      control.visible && control.enabled && control.accessible_name === step.accessible_name);
    if (matches.length !== 1) {
      results.push({ step: index + 1, action: 'click', status: 'failed', reason: matches.length ? 'ambiguous_control' : 'control_not_found' });
      break;
    }
    try {
      const result = await manager.clickControl(sessionId, matches[0].control_ref);
      abortIfRequested(signal);
      const dom = await manager.inspect(sessionId, 'dom');
      results.push({ step: index + 1, action: 'click', status: 'passed', title: redactText(result.title), body_text: redactText(dom.body_text) });
    } catch (error) {
      results.push({ step: index + 1, action: 'click', status: 'failed', reason: error.code ?? 'interaction_failed', message: redactText(error.message) });
      break;
    }
  }
  return results;
}

function abortIfRequested(signal) {
  if (!signal?.aborted) return;
  const error = new Error('managed browser QA was canceled');
  error.code = 'REQUEST_ABORTED';
  throw error;
}

function summarizeOwnedResources(resources) {
  return resources.map(({ session_id, state, browser_exit_status, guardian_exit_status, guardian_diagnostics }) => {
    const started = guardian_diagnostics.find(diagnostic => diagnostic.event === 'browser_process_started');
    return {
      session_id,
      state,
      browser_pid: started?.browser_pid ?? null,
      guardian_pid: started?.guardian_pid ?? null,
      browser_exit_status,
      guardian_exit_status,
    };
  });
}

export async function runExploration(url, { mode = 'A', signal, interactions = [] } = {}) {
  if (!['A', 'B'].includes(mode)) throw new Error('exploration mode must be A or B');
  const steps = validateInteractionSteps(interactions);
  const target = safeTarget(url);
  const runId = randomUUID();
  const directory = createEvidenceDirectory(runId);
  const reportPath = resolve(directory, 'report.json');
  const manager = new BrowserSessionManager();
  const report = {
    schema_version: '1.0',
    mode,
    operation: mode === 'B' ? 'test' : 'explore',
    managed_profile: mode === 'B' ? 'responsive-page-baseline' : undefined,
    run_id: runId,
    target: `${target.origin}${target.pathname}`,
    status: 'running',
    started_at: new Date().toISOString(),
    evidence_directory: directory,
    viewports: {},
    cleanup: { status: 'not_started' },
  };
  let sessionId;
  try {
    const opened = await manager.open({
      engine: 'chromium',
      url: target.href,
      allowedOrigins: [target.origin],
      viewport: VIEWPORTS.desktop,
      signal,
    });
    sessionId = opened.session_id;
    report.browser = { engine: 'chromium', version: opened.browser_version };
    for (const [name, viewport] of Object.entries(VIEWPORTS)) {
      await manager.setViewport(sessionId, viewport);
      abortIfRequested(signal);
      const [summary, dom, css, preview] = await Promise.all([
        manager.inspect(sessionId, 'summary'),
        manager.inspect(sessionId, 'dom'),
        manager.inspect(sessionId, 'css', { selector: 'body' }),
        manager.capturePreview(sessionId, { signal }),
      ]);
      abortIfRequested(signal);
      const screenshot = `${name}.png`;
      const screenshotPath = resolve(directory, screenshot);
      writeFileSync(screenshotPath, preview.png, { flag: 'wx', mode: 0o600 });
      report.viewports[name] = {
        ...viewport,
        title: summary.title,
        body_text: dom.body_text,
        body_text_truncated: dom.body_text.length >= 4096,
        body: { computed: css.computed, box: css.box },
        screenshot,
        screenshot_sha256: createHash('sha256').update(preview.png).digest('hex'),
      };
    }
    if (steps.length) report.interactions = await runInteractions(manager, sessionId, steps, signal);
    const [accessibilityResult, controls] = await Promise.all([
      manager.inspect(sessionId, 'a11y'),
      manager.discoverControls(sessionId, { limit: 64 }),
    ]);
    report.accessibility = summarizeAccessibility(accessibilityResult, controls);
    report.console = summarizeConsole(await manager.inspect(sessionId, 'console'));
    report.network = summarizeNetwork(await manager.inspect(sessionId, 'network'));
    abortIfRequested(signal);
    if (mode === 'B') {
      report.checks = Object.entries(report.viewports).flatMap(([name, viewport]) => [
        { id: `${name}_content`, status: viewport.body_text.trim() ? 'passed' : 'failed' },
        { id: `${name}_geometry`, status: viewport.body.box?.width > 0 && viewport.body.box?.height > 0 ? 'passed' : 'failed' },
      ]);
      report.checks.push({ id: 'network_observed', status: report.network.request_count > 0 ? 'passed' : 'failed' });
      if (report.interactions) report.checks.push(...report.interactions.map((interaction, index) => ({
        id: `interaction_${index + 1}`,
        status: interaction.status,
      })));
      report.status = report.checks.every(check => check.status === 'passed') ? 'passed' : 'failed';
    } else {
      report.status = 'passed';
      if (report.interactions?.some(interaction => interaction.status !== 'passed')) report.status = 'failed';
    }
  } catch (error) {
    report.status = signal?.aborted || error.code === 'REQUEST_ABORTED' ? 'cancelled' : 'failed';
    report.error = { code: error.code ?? 'EXPLORATION_FAILED', message: String(error.message).slice(0, 512) };
  } finally {
    try {
      if (sessionId) await manager.close(sessionId);
      else await manager.closeAll();
      const resources = manager.retainedResources();
      const verified = resources.every(resource =>
        resource.state === 'closed' &&
        resource.browser_exit_status?.code === 0 && resource.browser_exit_status.signal === null &&
        resource.guardian_exit_status?.code === 0 && resource.guardian_exit_status.signal === null
      );
      report.cleanup = {
        status: verified ? 'verified' : 'failed',
        owned_sessions: summarizeOwnedResources(resources),
      };
      if (!verified) report.status = 'failed';
    } catch (error) {
      report.cleanup = {
        status: 'failed',
        message: String(error.message).slice(0, 256),
        owned_sessions: summarizeOwnedResources(manager.retainedResources()),
      };
      report.status = 'failed';
    }
  }
  report.completed_at = new Date().toISOString();
  report.duration_ms = Date.parse(report.completed_at) - Date.parse(report.started_at);
  report.artifacts = [reportPath, ...Object.keys(report.viewports).map(name => resolve(directory, report.viewports[name].screenshot))];
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  return report;
}
export function runManagedQA(url, options = {}) {
  return runExploration(url, { ...options, mode: 'B' });
}
