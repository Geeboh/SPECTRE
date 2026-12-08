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

test('restored queued jobs consume queue capacity and release it when started', () => {
  const manager = new JobManager({ maxQueued: 1, maxRunning: 1 });
  const restored = {
    job_id: 'j_restored',
    project_id: 'project',
    type: 'test',
    state: 'queued',
    revision: 0,
    created_at: new Date().toISOString(),
  };

  manager.restore(restored);
  assert.throws(() => manager.submit({ projectId: 'project', type: 'test' }), error => error.code === 'QUEUE_FULL');

  assert.equal(manager.startNext().job_id, restored.job_id);
  assert.equal(manager.submit({ projectId: 'project', type: 'test' }).state, 'queued');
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
  const manager = new JobManager({ maxQueued: 1, maxRunning: 1 });
  const job = manager.submit({ projectId: 'project-c', type: 'test' });
  const canceled = manager.cancel(job.job_id, 0, 'user');
  assert.equal(canceled.state, 'canceled');
  assert.equal(canceled.cancel_reason, 'user');
  const repeated = manager.cancel(job.job_id, 1, 'user');
  assert.deepEqual(repeated, canceled);
  assert.equal(manager.submit({ projectId: 'project-c', type: 'next' }).state, 'queued');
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
test('job manager applies runtime limits and keeps counters accurate', () => {
  const manager = new JobManager({ maxQueued: 2, maxRunning: 1 });
  const first = manager.submit({ projectId: 'project', type: 'test' });
  const second = manager.submit({ projectId: 'project', type: 'test' });
  const runningFirst = manager.startNext();
  assert.equal(runningFirst.job_id, first.job_id);

  manager.setMaxRunning(2);
  const runningSecond = manager.startNext();
  assert.equal(runningSecond.job_id, second.job_id);
  manager.complete(runningFirst.job_id, runningFirst.revision, { status: 'passed' });
  assert.equal(manager.startNext(), null);
  manager.cancel(runningSecond.job_id, runningSecond.revision);

  const third = manager.submit({ projectId: 'project', type: 'test' });
  assert.equal(manager.startNext().job_id, third.job_id);
});
test('job manager frees running capacity after finish and cancellation', () => {
  const manager = new JobManager({ maxQueued: 3, maxRunning: 1 });
  manager.submit({ projectId: 'project', type: 'test' });
  const second = manager.submit({ projectId: 'project', type: 'test' });
  const firstRunning = manager.startNext();

  const finished = manager.finish(firstRunning.job_id, firstRunning.revision, 'completed', {});
  assert.equal(finished.state, 'completed');
  const secondRunning = manager.startNext();
  assert.equal(secondRunning.job_id, second.job_id);

  const third = manager.submit({ projectId: 'project', type: 'test' });
  assert.equal(manager.cancel(secondRunning.job_id, secondRunning.revision).state, 'canceled');
  assert.equal(manager.startNext().job_id, third.job_id);
});

test('job manager retention removes old terminal jobs but keeps active jobs', () => {
  const manager = new JobManager();
  manager.restore({ job_id: 'j_old_done', project_id: 'project', type: 'test', state: 'completed', revision: 1, created_at: '2020-01-01T00:00:00.000Z' });
  manager.restore({ job_id: 'j_old_active', project_id: 'project', type: 'test', state: 'queued', revision: 0, created_at: '2020-01-01T00:00:00.000Z' });

  assert.equal(manager.pruneBefore('2021-01-01T00:00:00.000Z'), 1);
  assert.equal(manager.get('j_old_active').state, 'queued');
  assert.throws(() => manager.get('j_old_done'), error => error.code === 'JOB_NOT_FOUND');
});
