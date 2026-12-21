import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LabOrchestrator } from '../src/lab-orchestrator.mjs';
import { PersistentStore } from '../src/storage.mjs';

function openStore() {
  const root = mkdtempSync(join(tmpdir(), 'spectre-workflow-'));
  return { root, store: new PersistentStore(join(root, 'state.db')) };
}

function code(expected, operation) {
  assert.throws(operation, error => error.code === expected);
}

function create(flow, workflowId, mode = 'complex') {
  return flow.createWorkflow({ workflowId, mode, integratorId: 'integrator', sessionId: 'session-1', baselineRevision: 1 });
}

function addCandidates(flow, workflowId, count) {
  for (let i = 1; i <= count; i += 1) flow.addCandidate(workflowId, { candidateId: `c${i}`, agentId: `a${i}` });
}

test('workflow persists independent review and exact integrator acceptance', () => {
  const { root, store } = openStore();
  try {
    let flow = new LabOrchestrator({ store });
    const created = create(flow, 'wf1');
    assert.equal(created.state, 'planning');
    assert.equal(created.session_id, 'session-1');
    assert.equal(created.baseline_revision, 1);
    addCandidates(flow, 'wf1', 2);
    flow.startCandidateWork('wf1');
    flow.completeCandidate('wf1', { candidateId: 'c1', agentId: 'a1', evidence: 'candidate one' });
    flow.completeCandidate('wf1', { candidateId: 'c2', agentId: 'a2', evidence: 'candidate two' });
    code('REVIEWER_NOT_INDEPENDENT', () => flow.assignReviewer('wf1', { reviewerId: 'a1' }));
    flow.assignReviewer('wf1', { reviewerId: 'reviewer' });
    code('PERMISSION_DENIED', () => flow.reviewWorkflow('wf1', { reviewerId: 'other', decision: 'approve', selectedCandidateId: 'c1', evidence: 'review' }));
    code('INVALID_INPUT', () => flow.reviewWorkflow('wf1', { reviewerId: 'reviewer', decision: 'approve', evidence: 'review' }));
    assert.equal(flow.reviewWorkflow('wf1', { reviewerId: 'reviewer', decision: 'approve', selectedCandidateId: 'c2', evidence: 'independent review' }).state, 'integrator_acceptance');
    const approved = flow.getWorkflow('wf1');
    assert.deepEqual(approved.review_history, [{
      round: 1,
      reviewer_id: 'reviewer',
      decision: 'approve',
      evidence: 'independent review',
      reviewed_candidate_ids: ['c1', 'c2'],
      selected_candidate_id: 'c2',
      workflow_revision: approved.revision,
    }]);
    approved.review_history[0].evidence = 'mutated copy';
    assert.equal(flow.getWorkflow('wf1').review_history[0].evidence, 'independent review');
    code('PERMISSION_DENIED', () => flow.acceptWorkflow('wf1', { actorId: 'intruder', role: 'integrator', selectedCandidateId: 'c2' }));
    code('CANDIDATE_SELECTION_MISMATCH', () => flow.acceptWorkflow('wf1', { actorId: 'integrator', role: 'integrator', selectedCandidateId: 'c1' }));

    store.close();
    const reopened = new PersistentStore(join(root, 'state.db'));
    try {
      flow = new LabOrchestrator({ store: reopened });
      assert.equal(flow.getWorkflow('wf1').state, 'integrator_acceptance');
      assert.equal(flow.getWorkflow('wf1').session_id, 'session-1');
      assert.equal(flow.getWorkflow('wf1').review_history[0].evidence, 'independent review');
      const accepted = flow.acceptWorkflow('wf1', { actorId: 'integrator', role: 'integrator', selectedCandidateId: 'c2' });
      assert.equal(accepted.state, 'accepted');
      assert.equal(accepted.accepted_by, 'integrator');
      assert.equal(accepted.accepted_candidate_id, 'c2');
      code('WORKFLOW_TERMINAL', () => flow.cancelWorkflow('wf1', { actorId: 'integrator' }));
    } finally {
      reopened.close();
    }
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('small and complex candidate limits and targeted repair rounds', () => {
  const { root, store } = openStore();
  try {
    const flow = new LabOrchestrator({ store });
    let record = create(flow, 'small', 'small');
    flow.addCandidate('small', { candidateId: 's1', agentId: 'sa1' });
    code('CANDIDATE_LIMIT', () => flow.addCandidate('small', { candidateId: 's2', agentId: 'sa2' }));
    record = create(flow, 'complex');
    for (let i = 1; i <= 3; i += 1) record = flow.addCandidate('complex', { candidateId: `c${i}`, agentId: `a${i}` }, { expectedRevision: record.revision });
    code('CANDIDATE_LIMIT', () => flow.addCandidate('complex', { candidateId: 'c4', agentId: 'a4' }));
    code('STALE_WORKFLOW_REVISION', () => flow.startCandidateWork('complex', { expectedRevision: 0 }));
    flow.startCandidateWork('complex');
    for (let round = 1; round <= 2; round += 1) {
      for (let i = 1; i <= 3; i += 1) {
        if (round === 1 || i === 2) flow.completeCandidate('complex', { candidateId: `c${i}`, agentId: `a${i}`, evidence: `round ${round}` });
      }
      const reviewer = `reviewer${round}`;
      flow.assignReviewer('complex', { reviewerId: reviewer });
      if (round === 1) {
        code('INVALID_INPUT', () => flow.reviewWorkflow('complex', { reviewerId: reviewer, decision: 'request_changes', evidence: 'missing target' }));
        code('CANDIDATE_NOT_FOUND', () => flow.reviewWorkflow('complex', { reviewerId: reviewer, decision: 'request_changes', candidateIds: ['missing'], evidence: 'unknown target' }));
        code('STALE_WORKFLOW_REVISION', () => flow.reviewWorkflow('complex', { reviewerId: reviewer, decision: 'request_changes', candidateIds: ['c2'], evidence: 'stale' }, { expectedRevision: flow.getWorkflow('complex').revision - 1 }));
        assert.equal(flow.getWorkflow('complex').review_history.length, 0);
      }
      record = flow.reviewWorkflow('complex', { reviewerId: reviewer, decision: 'request_changes', candidateIds: ['c2'], evidence: 'repair c2 only' });
      assert.deepEqual(record.review_history.map(item => [item.round, item.decision, item.evidence]), Array.from({ length: round }, (_, index) => [index + 1, 'request_changes', 'repair c2 only']));
      if (round === 1) {
        record.review_history[0].evidence = 'mutated copy';
        assert.equal(flow.getWorkflow('complex').review_history[0].evidence, 'repair c2 only');
      }
      assert.equal(record.repair_rounds, round);
      assert.deepEqual(record.candidates.map(candidate => candidate.status), ['complete', 'repair', 'complete']);
    }
    flow.completeCandidate('complex', { candidateId: 'c2', agentId: 'a2', evidence: 'final attempt' });
    flow.assignReviewer('complex', { reviewerId: 'reviewer3' });
    code('REPAIR_LIMIT', () => flow.reviewWorkflow('complex', { reviewerId: 'reviewer3', decision: 'request_changes', candidateIds: ['c2'], evidence: 'still needs repair' }));
    assert.equal(flow.getWorkflow('complex').state, 'reviewer_review');
    assert.equal(flow.getWorkflow('complex').review_history.length, 2);
    const final = flow.reviewWorkflow('complex', { reviewerId: 'reviewer3', decision: 'approve', selectedCandidateId: 'c2', evidence: 'approved after repairs' });
    assert.deepEqual(final.review_history.map(item => [item.round, item.decision, item.evidence]), [
      [1, 'request_changes', 'repair c2 only'],
      [2, 'request_changes', 'repair c2 only'],
      [3, 'approve', 'approved after repairs'],
    ]);
    assert.equal(final.review_history.length, 3);
    code('INVALID_WORKFLOW_TRANSITION', () => flow.reviewWorkflow('complex', { reviewerId: 'reviewer3', decision: 'approve', selectedCandidateId: 'c2', evidence: 'extra decision' }));
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('legacy workflows gain empty review history and malformed history fails closed', () => {
  const { root, store } = openStore();
  try {
    const flow = new LabOrchestrator({ store });
    const legacy = create(flow, 'legacy', 'small');
    delete legacy.review_history;
    store.put('lab_workflow', 'legacy', legacy);
    assert.deepEqual(flow.getWorkflow('legacy').review_history, []);
    assert.deepEqual(flow.addCandidate('legacy', { candidateId: 'c1', agentId: 'a1' }).review_history, []);

    const malformed = create(flow, 'malformed', 'small');
    malformed.review_history = [{ decision: 'request_changes' }];
    store.put('lab_workflow', 'malformed', malformed);
    code('INVALID_WORKFLOW_RECORD', () => flow.getWorkflow('malformed'));
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('review history exceeding the UTF-8 record limit leaves stored workflow unchanged', () => {
  const { root, store } = openStore();
  try {
    const flow = new LabOrchestrator({ store });
    create(flow, 'bounded', 'small');
    flow.addCandidate('bounded', { candidateId: 'c1', agentId: 'a1' });
    flow.startCandidateWork('bounded');
    flow.completeCandidate('bounded', { candidateId: 'c1', agentId: 'a1', evidence: 'done' });
    flow.assignReviewer('bounded', { reviewerId: 'reviewer' });
    const padded = store.get('lab_workflow', 'bounded');
    const paddingBytes = 64000 - Buffer.byteLength(JSON.stringify(padded), 'utf8') - Buffer.byteLength('"padding":""');
    padded.padding = 'x'.repeat(paddingBytes);
    store.put('lab_workflow', 'bounded', padded);
    const before = store.get('lab_workflow', 'bounded');
    code('WORKFLOW_RECORD_TOO_LARGE', () => flow.reviewWorkflow('bounded', {
      reviewerId: 'reviewer',
      decision: 'approve',
      selectedCandidateId: 'c1',
      evidence: 'é'.repeat(8192),
    }));
    assert.deepEqual(store.get('lab_workflow', 'bounded'), before);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('workflow cancellation is durable and blocks later transitions', () => {
  const { root, store } = openStore();
  try {
    let flow = new LabOrchestrator({ store });
    create(flow, 'wf3', 'small');
    code('PERMISSION_DENIED', () => flow.cancelWorkflow('wf3', { actorId: 'integrator', role: 'reviewer' }));
    code('PERMISSION_DENIED', () => flow.cancelWorkflow('wf3', { actorId: 'operator', role: 'integrator' }));
    assert.equal(flow.cancelWorkflow('wf3', { actorId: 'integrator', role: 'integrator' }).state, 'cancelled');
    store.close();
    const reopened = new PersistentStore(join(root, 'state.db'));
    try {
      flow = new LabOrchestrator({ store: reopened });
      assert.equal(flow.getWorkflow('wf3').state, 'cancelled');
      code('WORKFLOW_TERMINAL', () => flow.startCandidateWork('wf3'));
    } finally {
      reopened.close();
    }
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('baseline revision must be a nonnegative safe integer', () => {
  const { root, store } = openStore();
  try {
    const flow = new LabOrchestrator({ store });
    for (const baselineRevision of ['rev-1', -1, Number.MAX_SAFE_INTEGER + 1]) {
      code('INVALID_INPUT', () => flow.createWorkflow({
        workflowId: 'invalid-baseline',
        mode: 'small',
        integratorId: 'integrator',
        sessionId: 'session-1',
        baselineRevision,
      }));
    }
    assert.equal(flow.createWorkflow({
      workflowId: 'valid-baseline',
      mode: 'small',
      integratorId: 'integrator',
      sessionId: 'session-1',
      baselineRevision: 0,
    }).baseline_revision, 0);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('workflow events follow persisted operations and omit evidence', () => {
  const { root, store } = openStore();
  try {
    const events = [];
    const flow = new LabOrchestrator({ store, emitEvent: event => events.push(event) });
    create(flow, 'wf-events', 'small');
    flow.addCandidate('wf-events', { candidateId: 'c1', agentId: 'a1' });
    flow.startCandidateWork('wf-events');
    flow.completeCandidate('wf-events', { candidateId: 'c1', agentId: 'a1', evidence: 'candidate-secret-evidence' });
    flow.assignReviewer('wf-events', { reviewerId: 'reviewer' });
    flow.reviewWorkflow('wf-events', {
      reviewerId: 'reviewer',
      decision: 'approve',
      selectedCandidateId: 'c1',
      evidence: 'review-secret-evidence',
    });
    code('INVALID_WORKFLOW_TRANSITION', () => flow.startCandidateWork('wf-events'));
    assert.equal(events.length, 6);
    assert.ok(events.every(event => event.type === 'lab.workflow'));
    assert.ok(events.every(event => typeof event.summary === 'string' && event.summary.startsWith('Workflow wf-events ')));
    const summaries = JSON.stringify(events);
    assert.ok(!summaries.includes('candidate-secret-evidence'));
    assert.ok(!summaries.includes('review-secret-evidence'));
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('accepted workflow promotion is separate, revisioned, durable, and idempotent', () => {
  const { root, store } = openStore();
  try {
    let flow = new LabOrchestrator({ store });
    create(flow, 'promotion-wf', 'small');
    flow.addCandidate('promotion-wf', { candidateId: 'candidate-1', agentId: 'candidate-agent' });
    flow.startCandidateWork('promotion-wf');
    flow.completeCandidate('promotion-wf', { candidateId: 'candidate-1', agentId: 'candidate-agent', evidence: 'done' });
    flow.assignReviewer('promotion-wf', { reviewerId: 'reviewer' });
    flow.reviewWorkflow('promotion-wf', { reviewerId: 'reviewer', decision: 'approve', selectedCandidateId: 'candidate-1', evidence: 'approved' });
    const accepted = flow.acceptWorkflow('promotion-wf', { actorId: 'integrator', role: 'integrator', selectedCandidateId: 'candidate-1' });
    const request = {
      actorId: 'integrator', role: 'operator', expectedWorkflowRevision: accepted.revision,
      expectedPromotionRevision: 0, candidateId: 'candidate-1', candidateRevision: 4,
      manifestDigest: 'a'.repeat(64), workspaceFingerprint: 'b'.repeat(64), idempotencyKey: 'proposal-1',
    };
    assert.deepEqual(flow.getPromotion('promotion-wf'), { workflow_id: 'promotion-wf', state: 'none', revision: 0, records: [] });
    assert.throws(() => flow.proposePromotion('promotion-wf', { ...request, actorId: 'intruder' }), error => error.code === 'PERMISSION_DENIED');
    assert.throws(() => flow.proposePromotion('promotion-wf', { ...request, expectedWorkflowRevision: accepted.revision - 1 }), error => error.code === 'STALE_WORKFLOW_REVISION');
    const proposal = flow.proposePromotion('promotion-wf', request);
    assert.equal(proposal.state, 'proposed');
    assert.equal(proposal.revision, 1);
    assert.equal(flow.getWorkflow('promotion-wf').state, 'accepted');
    assert.equal(flow.proposePromotion('promotion-wf', request).revision, proposal.revision);
    assert.throws(() => flow.proposePromotion('promotion-wf', { ...request, manifestDigest: 'c'.repeat(64) }), error => error.code === 'IDEMPOTENCY_KEY_CONFLICT');
    assert.throws(() => flow.proposePromotion('promotion-wf', { ...request, idempotencyKey: 'proposal-2' }), error => error.code === 'STALE_PROMOTION_REVISION');
    create(flow, 'unaccepted-wf', 'small');
    assert.throws(() => flow.proposePromotion('unaccepted-wf', { ...request, expectedWorkflowRevision: 0 }), error => error.code === 'WORKFLOW_NOT_ACCEPTED');
    store.close();
    const reopened = new PersistentStore(join(root, 'state.db'));
    try {
      flow = new LabOrchestrator({ store: reopened });
      assert.equal(flow.getPromotion('promotion-wf').records[0].idempotency_key, 'proposal-1');
      assert.equal(flow.getWorkflow('promotion-wf').state, 'accepted');
    } finally {
      reopened.close();
    }
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
