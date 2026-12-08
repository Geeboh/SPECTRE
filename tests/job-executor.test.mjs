import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { JobExecutor } from '../src/job-executor.mjs';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'spectre-executor-'));
  const project = join(root, 'project');
  mkdirSync(project);
  const runner = join(root, 'runner.mjs');
  writeFileSync(runner, `import { mkdirSync, writeFileSync } from 'node:fs';
process.stdout.write('x'.repeat(1000));
mkdirSync('.playwright-fast', { recursive: true });
writeFileSync('.playwright-fast/last-run.json', JSON.stringify({
  contract: {
    schema_version: '1.0', run_id: 'executor-run', operation: 'test', operation_status: 'completed',
    validation: { status: 'passed', complete_report: true, executed: 1, passed: 1, failed: 0, skipped: 0, flaky: 0, selected_scope: 'quick', engine: 'chromium' },
    findings: [], evidence_refs: [], next_cursor: null, truncated: false, backend: 'fake', engine_version: 'fake'
  }, status: 'passed'
}));
`);
  return { root, project, runner };
}

test('job executor requires a fresh validated report and bounds output tails', async () => {
  const testFixture = fixture();
  try {
    const executor = new JobExecutor({ runnerPath: testFixture.runner, outputBytes: 64 });
    const outcome = await new Promise(resolve => executor.start({ job_id: 'j_executor', payload: { project_path: testFixture.project, profile: 'quick', engine: 'chromium' } }, resolve));
    assert.equal(outcome.state, 'completed');
    assert.equal(outcome.result.status, 'passed');
    assert.equal(outcome.result.report.validation.complete_report, true);
    assert.ok(Buffer.byteLength(outcome.result.stdout_tail) <= 64);
    await executor.stop();
  } finally {
    rmSync(testFixture.root, { recursive: true, force: true });
  }
});
