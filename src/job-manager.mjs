import { randomUUID } from 'node:crypto';

function jobError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function copy(job) {
  return { ...job, payload: job.payload && typeof job.payload === 'object' ? structuredClone(job.payload) : job.payload, result: job.result && typeof job.result === 'object' ? structuredClone(job.result) : job.result };
}

function requiredText(value, field) {
  if (typeof value !== 'string' || value.trim() === '') throw jobError('INVALID_JOB', `${field} is required`);
  return value;
}

export class JobManager {
  #jobs = new Map();
  #maxQueued;
  #maxRunning;
  #queued = 0;
  #running = 0;

  constructor({ maxQueued = 64, maxRunning = 1 } = {}) {
    if (!Number.isInteger(maxQueued) || maxQueued < 1) throw jobError('INVALID_JOB_LIMIT', 'maxQueued must be positive');
    if (!Number.isInteger(maxRunning) || maxRunning < 1) throw jobError('INVALID_JOB_LIMIT', 'maxRunning must be positive');
    this.#maxQueued = maxQueued;
    this.#maxRunning = maxRunning;
  }

  setMaxRunning(maxRunning) {
    if (!Number.isInteger(maxRunning) || maxRunning < 1 || maxRunning > 32) throw jobError('INVALID_JOB_LIMIT', 'maxRunning must be from 1 to 32');
    this.#maxRunning = maxRunning;
  }

  submit({ projectId, type, payload = null } = {}) {
    requiredText(projectId, 'projectId');
    requiredText(type, 'type');
    if (this.#queued >= this.#maxQueued) throw jobError('QUEUE_FULL', 'job queue is full');
    const job = {
      job_id: `j_${randomUUID()}`,
      project_id: projectId,
      type,
      payload,
      state: 'queued',
      revision: 0,
      created_at: new Date().toISOString(),
      cancel_reason: null,
      result: null,
    };
    this.#jobs.set(job.job_id, job);
    this.#queued++;
    return copy(job);
  }
  restore(job) {
    if (!job || typeof job !== 'object' || typeof job.job_id !== 'string' || typeof job.project_id !== 'string' || !['queued', 'running', 'completed', 'failed', 'inconclusive', 'canceled', 'incomplete'].includes(job.state) || !Number.isInteger(job.revision) || job.revision < 0) throw jobError('INVALID_JOB', 'stored job is invalid');
    if (this.#jobs.has(job.job_id)) return this.get(job.job_id);
    const restored = job.state === 'running' ? { ...job, state: 'incomplete', revision: job.revision + 1 } : job;
    this.#jobs.set(restored.job_id, copy(restored));
    if (restored.state === 'queued') this.#queued++;
    return copy(restored);
  }

  get(jobId) {
    const job = this.#jobs.get(jobId);
    if (!job) throw jobError('JOB_NOT_FOUND', `job ${jobId} was not found`);
    return copy(job);
  }

  list() {
    return [...this.#jobs.values()].map(copy);
  }

  startNext(eligible = () => true) {
    if (this.#running >= this.#maxRunning) return null;
    let next;
    for (const job of this.#jobs.values()) {
      if (job.state === 'queued' && eligible(copy(job))) {
        next = job;
        break;
      }
    }
    if (!next) return null;
    const started = { ...next, state: 'running', revision: next.revision + 1 };
    this.#jobs.set(next.job_id, started);
    this.#queued--;
    this.#running++;
    return copy(started);
  }

  complete(jobId, expectedRevision, result) {
    return this.finish(jobId, expectedRevision, 'completed', result);
  }

  finish(jobId, expectedRevision, state, result) {
    if (!['completed', 'failed', 'inconclusive'].includes(state)) throw jobError('INVALID_JOB_TRANSITION', `${state} is not terminal`);
    const job = this.#current(jobId, expectedRevision);
    if (job.state !== 'running') throw jobError('INVALID_JOB_TRANSITION', `${job.state} cannot complete`);
    const completed = { ...job, state, revision: job.revision + 1, result };
    this.#jobs.set(jobId, completed);
    this.#running--;
    return copy(completed);
  }

  cancel(jobId, expectedRevision, reason = 'user') {
    const job = this.#current(jobId, expectedRevision);
    if (job.state === 'canceled') return copy(job);
    if (!['queued', 'running'].includes(job.state)) throw jobError('INVALID_JOB_TRANSITION', `${job.state} cannot cancel`);
    const canceled = { ...job, state: 'canceled', revision: job.revision + 1, cancel_reason: reason };
    this.#jobs.set(jobId, canceled);
    if (job.state === 'queued') this.#queued--;
    else this.#running--;
    return copy(canceled);
  }
  pruneBefore(before) {
    let removed = 0;
    for (const [jobId, job] of this.#jobs) {
      if (job.created_at >= before || ['queued', 'running'].includes(job.state)) continue;
      this.#jobs.delete(jobId);
      removed++;
    }
    return removed;
  }


  #current(jobId, expectedRevision) {
    const job = this.#jobs.get(jobId);
    if (!job) throw jobError('JOB_NOT_FOUND', `job ${jobId} was not found`);
    if (!Number.isInteger(expectedRevision) || expectedRevision !== job.revision) throw jobError('STALE_JOB_REVISION', `job ${jobId} revision is ${job.revision}`);
    return job;
  }
}
