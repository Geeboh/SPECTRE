import { spawn as defaultSpawn } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateCommandResult } from './contracts.mjs';

export const MAX_EXECUTOR_OUTPUT_BYTES = 16 * 1024;
const MAX_REPORT_BYTES = 64 * 1024;
const DEFAULT_KILL_WAIT_MS = 750;
const RUNNER_PATH = resolve(fileURLToPath(new URL('../bin/pw-smart.mjs', import.meta.url)));

function executorError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function fileToken(file) {
  try {
    const stat = statSync(file);
    return `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  } catch {
    return null;
  }
}

function boundedText(value, limit = 512) {
  return String(value ?? '').slice(0, limit);
}

function appendTail(tail, chunk, limit) {
  const text = `${tail.value}${String(chunk)}`;
  const bytes = Buffer.from(text);
  tail.value = bytes.length <= limit ? text : bytes.subarray(-limit).toString('utf8');
}

function readReport(projectPath, beforeToken) {
  const path = join(projectPath, '.playwright-fast', 'last-run.json');
  if (!existsSync(path)) return { kind: 'missing', path };
  const afterToken = fileToken(path);
  if (beforeToken !== null && afterToken === beforeToken) return { kind: 'stale', path };
  try {
    const stat = statSync(path);
    if (stat.size > MAX_REPORT_BYTES) return { kind: 'invalid', path, message: 'last-run.json exceeds the report limit' };
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    const contract = parsed && typeof parsed === 'object' && parsed.contract && typeof parsed.contract === 'object' ? parsed.contract : parsed;
    const check = validateCommandResult(contract);
    if (!check.valid || contract.operation !== 'test' || !contract.validation || typeof contract.validation !== 'object') return { kind: 'invalid', path, message: check.valid ? 'result validation is missing' : check.errors.slice(0, 2).join('; ') };
    return { kind: 'valid', path, source: parsed, contract };
  } catch (error) {
    return { kind: 'invalid', path, message: boundedText(error.message) };
  }
}

function reportSummary(report) {
  if (report.kind !== 'valid') return null;
  const validation = report.contract.validation;
  const stats = report.source && typeof report.source === 'object' && report.source.stats && typeof report.source.stats === 'object'
    ? Object.fromEntries(['expected', 'unexpected', 'flaky', 'skipped'].filter(name => Number.isFinite(report.source.stats[name])).map(name => [name, report.source.stats[name]]))
    : null;
  return {
    run_id: report.contract.run_id,
    operation_status: report.contract.operation_status,
    status: typeof report.source?.status === 'string' ? report.source.status : validation.status,
    validation: {
      status: validation.status,
      complete_report: validation.complete_report,
      executed: validation.executed,
      passed: validation.passed,
      failed: validation.failed,
      skipped: validation.skipped,
      flaky: validation.flaky,
      selected_scope: validation.selected_scope,
      engine: validation.engine,
    },
    stats,
  };
}

function resultForExit({ code, signal, report, stdout, stderr }) {
  const summary = reportSummary(report);
  const base = {
    exit_code: Number.isInteger(code) ? code : null,
    signal: signal ?? null,
    report: summary,
    stdout_tail: stdout.value,
    stderr_tail: stderr.value,
  };
  if (code === 0 && report.kind === 'valid' && report.contract.operation === 'test' && report.contract.operation_status === 'completed' && report.contract.validation.status === 'passed') {
    return { state: 'completed', result: { status: 'passed', ...base } };
  }
  if (code !== 0 && code !== null) {
    return {
      state: 'failed',
      result: { status: 'failed', ...base, error: { code: 'RUNNER_EXIT_NONZERO', message: `runner exited with code ${code}` } },
    };
  }
  if (code === null && signal) {
    return {
      state: 'failed',
      result: { status: 'failed', ...base, error: { code: 'RUNNER_TERMINATED', message: `runner terminated by ${signal}` } },
    };
  }
  if (code === 0 && report.kind === 'valid') {
    const failed = report.contract.operation_status === 'failed' || report.contract.validation.status === 'failed';
    return {
      state: failed ? 'failed' : 'inconclusive',
      result: {
        status: failed ? 'failed' : 'inconclusive',
        ...base,
        error: {
          code: failed ? 'TESTS_FAILED' : 'RESULT_INCONCLUSIVE',
          message: failed ? 'runner reported failed tests' : 'runner did not produce a passing validation',
        },
      },
    };
  }
  const errorCode = report.kind === 'missing' ? 'RUN_RESULT_MISSING' : report.kind === 'stale' ? 'RUN_RESULT_STALE' : 'RUN_RESULT_INVALID';
  return {
    state: 'inconclusive',
    result: { status: 'inconclusive', ...base, error: { code: errorCode, message: report.message ?? `runner result is ${report.kind}` } },
  };
}

function sendSignal(record, signal) {
  const child = record.child;
  if (!child) return;
  if (process.platform !== 'win32' && record.detached && Number.isInteger(child.pid)) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch (error) {
      if (error?.code !== 'ESRCH') return;
    }
  }
  try {
    child.kill(signal);
  } catch {}
}

function waitFor(promise, timeoutMs) {
  return Promise.race([
    promise.then(() => true),
    new Promise(resolve => setTimeout(() => resolve(false), timeoutMs)),
  ]);
}

export class JobExecutor {
  #active = new Map();
  #stopping = false;
  #nodeRuntime;
  #runnerPath;
  #spawn;
  #env;
  #outputBytes;
  #killWaitMs;

  constructor({ nodeRuntime = process.execPath, runnerPath = RUNNER_PATH, spawnProcess = defaultSpawn, env = process.env, outputBytes = MAX_EXECUTOR_OUTPUT_BYTES, killWaitMs = DEFAULT_KILL_WAIT_MS } = {}) {
    if (typeof nodeRuntime !== 'string' || nodeRuntime.length === 0) throw executorError('INVALID_EXECUTOR', 'nodeRuntime is required');
    if (typeof runnerPath !== 'string' || !isAbsolute(runnerPath)) throw executorError('INVALID_EXECUTOR', 'runnerPath must be absolute');
    if (typeof spawnProcess !== 'function') throw executorError('INVALID_EXECUTOR', 'spawnProcess must be a function');
    if (!Number.isInteger(outputBytes) || outputBytes < 1) throw executorError('INVALID_EXECUTOR', 'outputBytes must be positive');
    if (!Number.isInteger(killWaitMs) || killWaitMs < 1) throw executorError('INVALID_EXECUTOR', 'killWaitMs must be positive');
    this.#nodeRuntime = nodeRuntime;
    this.#runnerPath = runnerPath;
    this.#spawn = spawnProcess;
    this.#env = env;
    this.#outputBytes = outputBytes;
    this.#killWaitMs = killWaitMs;
  }

  start(job, onTerminal) {
    if (this.#stopping) throw executorError('EXECUTOR_STOPPING', 'job executor is stopping');
    if (this.#active.has(job.job_id)) throw executorError('EXECUTOR_ACTIVE', `job ${job.job_id} is already running`);
    const projectPath = job.payload?.project_path;
    if (typeof projectPath !== 'string' || !isAbsolute(projectPath)) throw executorError('INVALID_EXECUTION', 'project_path must be absolute');
    const record = {
      job,
      onTerminal,
      child: null,
      detached: process.platform !== 'win32',
      cancelRequested: false,
      settled: false,
      stdout: { value: '' },
      stderr: { value: '' },
      reportPath: join(projectPath, '.playwright-fast', 'last-run.json'),
      reportBefore: fileToken(join(projectPath, '.playwright-fast', 'last-run.json')),
      closeResolve: null,
    };
    record.closed = new Promise(resolveClosed => { record.closeResolve = resolveClosed; });
    this.#active.set(job.job_id, record);
    try {
      record.child = this.#spawn(this.#nodeRuntime, [this.#runnerPath, 'run', '--profile', job.payload.profile, '--browser', job.payload.engine], {
        cwd: projectPath,
        shell: false,
        detached: record.detached,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...this.#env },
      });
      record.child.stdout?.on('data', chunk => appendTail(record.stdout, chunk, this.#outputBytes));
      record.child.stderr?.on('data', chunk => appendTail(record.stderr, chunk, this.#outputBytes));
      record.child.once('error', error => this.#finish(record, { code: null, signal: null, error, spawnFailed: true }));
      record.child.once('close', (code, signal) => this.#finish(record, { code, signal }));
    } catch (error) {
      this.#finish(record, { code: null, signal: null, error, spawnFailed: true });
    }
    return record;
  }

  async cancel(jobId) {
    const record = this.#active.get(jobId);
    if (!record) return false;
    record.cancelRequested = true;
    sendSignal(record, 'SIGTERM');
    if (!await waitFor(record.closed, this.#killWaitMs)) {
      sendSignal(record, 'SIGKILL');
      await waitFor(record.closed, this.#killWaitMs);
    }
    return true;
  }

  async stop() {
    this.#stopping = true;
    const jobIds = [...this.#active.keys()];
    await Promise.all(jobIds.map(jobId => this.cancel(jobId)));
    return jobIds;
  }

  #finish(record, exit) {
    if (record.settled) return;
    record.settled = true;
    if (this.#active.get(record.job.job_id) === record) this.#active.delete(record.job.job_id);
    if (record.cancelRequested) {
      record.closeResolve();
      return;
    }
    let outcome;
    if (exit.spawnFailed) {
      outcome = {
        state: 'failed',
        result: {
          status: 'failed',
          exit_code: null,
          signal: null,
          report: null,
          stdout_tail: record.stdout.value,
          stderr_tail: record.stderr.value,
          error: { code: 'RUNNER_SPAWN_FAILED', message: boundedText(exit.error?.message ?? 'runner failed to start') },
        },
      };
    } else {
      outcome = resultForExit({
        code: exit.code,
        signal: exit.signal,
        report: readReport(record.job.payload.project_path, record.reportBefore),
        stdout: record.stdout,
        stderr: record.stderr,
      });
    }
    record.closeResolve();
    try {
      void Promise.resolve(record.onTerminal?.({ job: record.job, ...outcome })).catch(() => {});
    } catch {}
  }
}
