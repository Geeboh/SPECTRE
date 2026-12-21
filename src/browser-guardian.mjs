import { writeBrowserGuardianDiagnostic } from './lifecycle-diagnostics.mjs';
import { writeSync } from 'node:fs';
import { chromium, firefox, webkit } from 'playwright';

const BROWSERS = Object.freeze({ chromium, firefox, webkit });
const IPC_VERSION = 1;
const MAX_MESSAGE_BYTES = 1024;
const CLOSE_TIMEOUT_MS = 5000;
let server;
let browserProcess;
let processExit;
let generation;
let closing;
let runId;
let sessionId;
let diagnosticSequence = 0;

function validMessage(message) {
  return message && typeof message === 'object' && !Array.isArray(message) &&
    Buffer.byteLength(JSON.stringify(message)) <= MAX_MESSAGE_BYTES &&
    message.version === IPC_VERSION && Number.isSafeInteger(message.generation);
}

function diagnose(event, details = {}) {
  const diagnostic = { event, generation, ...details, guardian_pid: process.pid };
  writeSync(2, `${JSON.stringify(diagnostic)}\n`);
  if (runId && sessionId && Number.isSafeInteger(generation)) {
    writeBrowserGuardianDiagnostic(4, {
      run_id: runId, session_id: sessionId, generation,
      sequence: ++diagnosticSequence, event, details,
    });
  }
  send('diagnostic', { diagnostic });
}
function send(type, extra = {}, callback) {
  try {
    if (process.connected) process.send({ version: IPC_VERSION, type, generation, ...extra }, callback);
    else callback?.();
  } catch {
    callback?.();
  }
}

function exitAfterCleanup(code) {
  try {
    if (process.connected) process.disconnect();
  } catch {}
  process.exit(code);
}

function errorKind(error) {
  return error?.name === 'TimeoutError' || error?.message === 'browser shutdown timed out'
    ? 'timeout'
    : 'close_error';
}

function bounded(promise, milliseconds) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('browser shutdown timed out')), milliseconds);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function closeServer() {
  if (!server) return null;
  if (!closing) {
    const activeServer = server;
    closing = (async () => {
      await activeServer.close();
      const status = await processExit;
      server = null;
      browserProcess = null;
      return status;
    })();
  }
  return closing;
}

function observeExit(child) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
}

let closeRequested = false;
let startup;
let closeStarted;

async function finishClose(report) {
  if (closeStarted) return closeStarted;
  closeRequested = true;
  closeStarted = (async () => {
    const startedAt = Date.now();
    let failureReason;
    diagnose('browser_cleanup_started', { owner_connected: report, browser_pid: browserProcess?.pid ?? null });
    try {
      await startup?.catch(() => {});
      let browserExit;
      try {
        browserExit = await bounded(closeServer(), CLOSE_TIMEOUT_MS);
      } catch (error) {
        const closeReason = errorKind(error);
        if (!server || !browserProcess) throw error;
        diagnose('browser_cleanup_forced', { browser_pid: browserProcess.pid, reason: closeReason });
        failureReason = 'termination_unverified';
        void server.kill().catch(error => diagnose('browser_kill_reported_error', { error: error?.name ?? 'kill_error' }));
        browserExit = await bounded(processExit, CLOSE_TIMEOUT_MS);
        server = null;
        browserProcess = null;
      }
      if (!browserExit) throw new Error('browser process exit was not observed');
      if (!report || failureReason) {
        diagnose('browser_cleanup_unverified', {
          browser_exit: browserExit,
          browser_pid: browserProcess?.pid ?? null,
          elapsed_ms: Date.now() - startedAt,
          reason: failureReason ?? 'descendant_ownership_unverified',
        });
        if (report) send('close_failed', { reason: failureReason }, () => exitAfterCleanup(1));
        else exitAfterCleanup(1);
        return;
      }
      diagnose('browser_cleanup_verified', {
        browser_exit: browserExit,
        elapsed_ms: Date.now() - startedAt,
      });
      send('closed', { browser_exit: browserExit });
      process.disconnect?.();
      process.exitCode ??= 0;
    } catch (error) {
      const reason = failureReason ?? errorKind(error);
      diagnose('browser_cleanup_unverified', {
        browser_pid: browserProcess?.pid ?? null,
        elapsed_ms: Date.now() - startedAt,
        reason,
      });
      if (report) send('close_failed', { reason });
      process.disconnect?.();
      process.exitCode = 1;
    }
  })();
  return closeStarted;
}


process.on('message', message => {
  if (!validMessage(message)) return;
  if (message.type === 'start' && generation === undefined) {
    startup = start(message);
    startup.catch(() => {
      void finishClose(false);
    });
    return;
  }
  if (message.generation !== generation) return;
  if (message.type === 'close' && Object.keys(message).sort().join(',') === 'generation,type,version') {
    void finishClose(true);
  }
});

process.on('disconnect', () => {
  process.stderr.write('guardian owner IPC disconnected\n');
  void finishClose(false);
});

async function start(message) {
  let stage = 'validate';
  try {
    const keys = Object.keys(message).sort().join(',');
    const hasDiagnosticDescriptor = keys === 'engine,generation,headless,run_id,session_id,type,version';
    if (message.type !== 'start' ||
        (!hasDiagnosticDescriptor && keys !== 'engine,generation,headless,type,version') ||
        !Object.hasOwn(BROWSERS, message.engine) || typeof message.headless !== 'boolean' ||
        (hasDiagnosticDescriptor && (typeof message.run_id !== 'string' || message.run_id.length > 128 ||
          typeof message.session_id !== 'string' || message.session_id.length > 128))) {
      throw new Error('invalid guardian start request');
    }
    generation = message.generation;
    if (hasDiagnosticDescriptor) {
      runId = message.run_id;
      sessionId = message.session_id;
    }
    stage = 'launch';
    server = await BROWSERS[message.engine].launchServer({
      headless: message.headless,
      host: '127.0.0.1',
      port: 0,
      timeout: 30_000,
    });
    stage = 'process';
    browserProcess = server.process();
    processExit = observeExit(browserProcess);
    diagnose('browser_process_started', { browser_pid: browserProcess.pid });
    stage = 'endpoint';
    const endpoint = server.wsEndpoint();
    const parsed = new URL(endpoint);
    if (parsed.protocol !== 'ws:' || parsed.hostname !== '127.0.0.1' ||
        !parsed.port || parsed.username || parsed.password || endpoint.length > 2048) {
      await closeServer();
      throw new Error('guardian endpoint was not loopback');
    }
    if (closeRequested) return;
    diagnose('browser_ready_sent');
    send('ready', { endpoint });
  } catch (error) {
    diagnose('browser_startup_failed', { stage, error: error?.name ?? 'Error' });
    send('failed', { stage });
    throw new Error('guardian startup failed');
  }
}

process.on('uncaughtException', error => {
  const message = String(error?.message ?? '').replace(/wss?:\/\/[^\s]+/g, '[redacted endpoint]');
  process.stderr.write(`guardian uncaught ${error?.name ?? 'Error'}: ${message}\n`);
  send('failed', { stage: 'uncaught' });
  process.exitCode = 1;
  void finishClose(false);
});

process.on('unhandledRejection', reason => {
  process.stderr.write(`guardian unhandled ${reason?.name ?? typeof reason}\n`);
  send('failed', { stage: 'unhandled' });
  process.exitCode = 1;
  void finishClose(false);
});

