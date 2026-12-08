import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JobManager } from '../src/job-manager.mjs';

test('M1 job manager bounds queued work and admits running jobs', () => {
  const manager = new JobManager({ maxQueued: 1, maxRunning: 1 });
  const first = manager.submit({ projectId: 'project-a', type: 'test' });
  assert.equal(first.state, 'queued');
  assert.throws(() => manager.submit({ projectId: 'project-a', type: 'test' }), error => error.code === 'QUEUE_FULL');
  const running = manager.startNext();
  assert.equal(running.job_id, first.job_id);
  assert.equal(running.state, 'running');
  assert.equal(manager.startNext(), null);
  const second = manager.submit({ projectId: 'project-a', type: 'audit' });
  assert.equal(second.state, 'queued');
});

test('M1 job manager completes jobs with monotonic revisions', () => {
  const manager = new JobManager({ maxQueued: 2, maxRunning: 1 });
  const job = manager.submit({ projectId: 'project-b', type: 'test' });
  manager.startNext();
  const completed = manager.complete(job.job_id, 1, { status: 'passed' });
  assert.equal(completed.state, 'completed');
  assert.equal(completed.revision, 2);
  assert.deepEqual(completed.result, { status: 'passed' });
});

test('M1 job manager cancellation is idempotent and rejects stale writers', () => {
  const manager = new JobManager({ maxQueued: 2, maxRunning: 1 });
  const job = manager.submit({ projectId: 'project-c', type: 'test' });
  const canceled = manager.cancel(job.job_id, 0, 'user');
  assert.equal(canceled.state, 'canceled');
  assert.equal(canceled.cancel_reason, 'user');
  const repeated = manager.cancel(job.job_id, 1, 'user');
  assert.deepEqual(repeated, canceled);
  assert.throws(() => manager.complete(job.job_id, 0, {}), error => error.code === 'STALE_JOB_REVISION');
});

test('job manager finishes inconclusive jobs and skips ineligible queued work', () => {
  const manager = new JobManager({ maxQueued: 3, maxRunning: 1 });
  const metadata = manager.submit({ projectId: 'metadata', type: 'test' });
  const executable = manager.submit({ projectId: 'executable', type: 'test', payload: { project_path: '/tmp/project' } });
  const started = manager.startNext(job => typeof job.payload?.project_path === 'string');
  assert.equal(started.job_id, executable.job_id);
  assert.equal(manager.get(metadata.job_id).state, 'queued');
  const finished = manager.finish(executable.job_id, started.revision, 'inconclusive', { status: 'inconclusive' });
  assert.equal(finished.state, 'inconclusive');
  assert.equal(finished.revision, 2);
});
