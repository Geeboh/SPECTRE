import { randomUUID } from 'node:crypto';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { managedBrowserCachePath } from './browser-cache.mjs';

const IPC_VERSION = 1;
const MAX_MESSAGE_BYTES = 4096;
const START_TIMEOUT_MS = 30_000;
const CLOSE_TIMEOUT_MS = 5000;
const GUARDIAN_PATH = fileURLToPath(new URL('./browser-guardian.mjs', import.meta.url));
const PACKAGE_ROOT = dirname(dirname(GUARDIAN_PATH));
const BROWSERS = new Set(['chromium', 'firefox', 'webkit']);

function validMessage(message, generation) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return false;
  try {
    if (Buffer.byteLength(JSON.stringify(message)) > MAX_MESSAGE_BYTES) return false;
  } catch {
    return false;
  }
  const keys = Object.keys(message).sort().join(',');
  if (message.version !== IPC_VERSION || message.generation !== generation ||
      !['ready', 'closed', 'failed', 'close_failed', 'diagnostic'].includes(message.type)) return false;
  if (message.type === 'diagnostic') {
    const diagnostic = message.diagnostic;
    return keys === 'diagnostic,generation,type,version' && diagnostic && typeof diagnostic === 'object' &&
      !Array.isArray(diagnostic) && diagnostic.generation === generation &&
      ['browser_process_started', 'browser_cleanup_started', 'browser_cleanup_forced', 'browser_kill_reported_error', 'browser_cleanup_verified', 'browser_cleanup_unverified', 'browser_ready_sent', 'browser_startup_failed'].includes(diagnostic.event);
  }
  if (message.type === 'ready') {
    if (keys !== 'endpoint,generation,type,version' || typeof message.endpoint !== 'string' || message.endpoint.length > 2048) return false;
    try {
      const endpoint = new URL(message.endpoint);
      return endpoint.protocol === 'ws:' && endpoint.hostname === '127.0.0.1' &&
        Boolean(endpoint.port) && !endpoint.username && !endpoint.password;
    } catch {
      return false;
    }
  }
  if (message.type === 'closed') {
    return keys === 'browser_exit,generation,type,version' && message.browser_exit &&
      Object.keys(message.browser_exit).sort().join(',') === 'code,signal' &&
      (message.browser_exit.code === null || Number.isInteger(message.browser_exit.code)) &&
      (message.browser_exit.signal === null || typeof message.browser_exit.signal === 'string');
  }
  if (message.type === 'failed') {
    return keys === 'generation,stage,type,version' &&
      ['validate', 'launch', 'process', 'endpoint', 'uncaught', 'unhandled'].includes(message.stage);
  }
  if (message.type === 'close_failed') {
    return keys === 'generation,reason,type,version' &&
      ['timeout', 'close_error', 'termination_unverified', 'descendant_ownership_unverified'].includes(message.reason);
  }
  return false;
}

function timeout(promise, milliseconds) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('guardian operation timed out')), milliseconds);
      timer.unref();
    }),
  ]).finally(() => clearTimeout(timer));
}

export class BrowserSupervisor {
  #records = new Map();
  #generations = new Map();
  #diagnosticFd;

  constructor({ diagnosticFd = null } = {}) {
    if (diagnosticFd !== null && (!Number.isInteger(diagnosticFd) || diagnosticFd < 0)) throw new TypeError('diagnosticFd must be a valid descriptor');
    this.#diagnosticFd = diagnosticFd;
  }

  async start(sessionId, engine, headless = true) {
    if (typeof sessionId !== 'string' || !sessionId || !BROWSERS.has(engine) || typeof headless !== 'boolean') {
      throw new TypeError('invalid browser supervisor start request');
    }
    const generation = (this.#generations.get(sessionId) ?? 0) + 1;
    this.#generations.set(sessionId, generation);
    const key = `${sessionId}:${generation}`;
    const runId = randomUUID();
    const stdio = ['ignore', 'ignore', 'inherit', 'ipc'];
    if (this.#diagnosticFd !== null) stdio.push(this.#diagnosticFd);
    const browserCachePath = managedBrowserCachePath(PACKAGE_ROOT);
    const guardianEnv = browserCachePath ? { ...process.env, PLAYWRIGHT_BROWSERS_PATH: browserCachePath } : process.env;
    const guardian = fork(GUARDIAN_PATH, [], { env: guardianEnv, execArgv: [], stdio, serialization: 'json' });
    const record = { session_id: sessionId, generation, state: 'starting', guardian, guardian_diagnostics: [], cleanup_diagnostic: null, endpoint: null, browser_exit_status: null, guardian_exit_status: null, closePromise: null, readyPromise: null, exitPromise: null };
    this.#records.set(key, record);
    record.exitPromise = new Promise(resolve => guardian.once('exit', (code, signal) => resolve({ code, signal })));
    record.readyPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('browser guardian startup timed out')), START_TIMEOUT_MS);
      timer.unref();
      record.rejectReady = reject;
      record.startupTimer = timer;
      guardian.on('message', message => {
        if (!validMessage(message, generation)) return;
        if (message.type === 'diagnostic') {
          record.guardian_diagnostics.push(structuredClone(message.diagnostic));
          if (record.guardian_diagnostics.length > 8) record.guardian_diagnostics.shift();
        } else if (message.type === 'ready' && record.state === 'starting') {
          record.endpoint = message.endpoint;
          record.state = 'ready';
          clearTimeout(timer);
          resolve(message.endpoint);
        } else if (message.type === 'failed') {
          record.state = 'failed';
          record.failure_stage = message.stage;
          clearTimeout(timer);
          reject(new Error(`browser guardian startup failed during ${message.stage}`));
        } else if (message.type === 'closed') {
          record.closeConfirmed = true;
          record.browser_exit_status = { ...message.browser_exit };
        } else if (message.type === 'close_failed') {
          record.state = 'cleanup_unverified';
          record.cleanup_diagnostic = { code: 'guardian_cleanup_unverified', reason: message.reason };
        }
      });
      guardian.once('error', () => {
        clearTimeout(timer);
        record.state = 'failed';
        reject(new Error('browser guardian process failed'));
      });
      guardian.once('exit', (code, signal) => {
        clearTimeout(timer);
        record.guardian_exit_status = { code, signal };
        if (record.state === 'closing' && record.closeConfirmed && code === 0 && !signal) {
          record.state = 'closed';
          resolve(null);
        } else if (record.state !== 'closed') {
          record.state = record.state === 'starting' ? 'failed' : 'cleanup_unverified';
          record.cleanup_diagnostic ??= { code: 'guardian_exit_without_browser_confirmation', guardian_exit_status: { code, signal } };
          reject(new Error(`browser guardian exited (${code}, ${signal ?? 'no signal'}) without confirmed browser shutdown`));
        }
      });
    });
    try {
      guardian.send({
        version: IPC_VERSION, type: 'start', generation, engine, headless,
        ...(this.#diagnosticFd === null ? {} : { session_id: sessionId, run_id: runId }),
      });
      return { endpoint: await timeout(record.readyPromise, START_TIMEOUT_MS), generation };
    } catch (error) {
      await this.close(sessionId, generation).catch(() => {});
      throw error;
    }
  }

  async close(sessionId, generation = this.#generations.get(sessionId)) {
    const record = this.#records.get(`${sessionId}:${generation}`);
    if (!record) return false;
    if (record.state === 'closed') return true;
    if (record.closePromise) return record.closePromise;
    record.closePromise = (async () => {
      if (record.state === 'starting') record.rejectReady?.(new Error('browser guardian closed during startup'));
      record.state = 'closing';
      clearTimeout(record.startupTimer);
      if (record.guardian.connected) {
        try {
          record.guardian.send({ version: IPC_VERSION, type: 'close', generation });
        } catch {}
      }
      try {
        const result = await timeout(record.exitPromise, CLOSE_TIMEOUT_MS);
        if (record.closeConfirmed && result.code === 0 && !result.signal) {
          record.state = 'closed';
          record.endpoint = null;
          return true;
        }
      } catch {}
      record.closePromise = null;
      record.state = 'cleanup_unverified';
      record.endpoint = null;
      return false;
    })();
    return record.closePromise;
  }

  retainedResources() {
    return [...this.#records.values()].map(({ session_id, generation, state, browser_exit_status, guardian_exit_status, cleanup_diagnostic, guardian_diagnostics }) => ({
      session_id,
      generation,
      state,
      browser_exit_status: browser_exit_status && { ...browser_exit_status },
      guardian_exit_status: guardian_exit_status && { ...guardian_exit_status },
      cleanup_diagnostic: cleanup_diagnostic && structuredClone(cleanup_diagnostic),
      guardian_diagnostics: guardian_diagnostics.map(diagnostic => structuredClone(diagnostic)),
    }));
  }
}

