const KIND = 'lab_workflow';
const PROMOTION_KIND = 'lab_promotion';
const MAX_PROMOTION_IDEMPOTENCY = 64;
const MAX_REPAIR_ROUNDS = 2;
const MAX_REVIEW_DECISIONS = MAX_REPAIR_ROUNDS + 1;
const MAX_WORKFLOW_BYTES = 64 * 1024;
const CANDIDATE_LIMITS = { small: 1, complex: 3 };
const STATES = new Set(['planning', 'candidate_work', 'reviewer_review', 'integrator_acceptance', 'accepted', 'cancelled']);

function workflowError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function requiredText(value, field, maxLength = 256) {
  if (typeof value !== 'string' || !value.trim() || value.length > maxLength) {
    throw workflowError('INVALID_INPUT', `${field} must be a non-empty string of at most ${maxLength} characters`);
  }
  return value;
}
function validateReviewHistory(record) {
  if (!Object.hasOwn(record, 'review_history')) {
    record.review_history = [];
    return;
  }
  const history = record.review_history;
  if (!Array.isArray(history) || history.length > MAX_REVIEW_DECISIONS ||
      history.some((item, index) => !item || !Number.isSafeInteger(item.round) || item.round < 1 || item.round > MAX_REVIEW_DECISIONS ||
        (index > 0 && item.round !== history[index - 1].round + 1) ||
        typeof item.reviewer_id !== 'string' || !item.reviewer_id.trim() ||
        !['approve', 'request_changes'].includes(item.decision) ||
        typeof item.evidence !== 'string' || !item.evidence.trim() || item.evidence.length > 8192 ||
        !Array.isArray(item.reviewed_candidate_ids) || !item.reviewed_candidate_ids.length ||
        item.reviewed_candidate_ids.some(id => typeof id !== 'string' || !id.trim()) ||
        new Set(item.reviewed_candidate_ids).size !== item.reviewed_candidate_ids.length ||
        !(item.selected_candidate_id === null || typeof item.selected_candidate_id === 'string') ||
        (item.decision === 'approve') !== (item.selected_candidate_id !== null) ||
        !Number.isSafeInteger(item.workflow_revision) || item.workflow_revision < 1)) {
    throw workflowError('INVALID_WORKFLOW_RECORD', 'workflow review history is invalid');
  }
}

function active(record) {
  if (record.state === 'accepted' || record.state === 'cancelled') throw workflowError('WORKFLOW_TERMINAL', `workflow is ${record.state}`);
}

export class LabOrchestrator {
  constructor({ store, emitEvent } = {}) {
    this.store = store;
    this.emitEvent = emitEvent;
    this.records = new Map();
    this.promotions = new Map();
  }

  #load(workflowId) {
    const record = this.store?.get(KIND, workflowId) ?? this.records.get(workflowId);
    if (!record) throw workflowError('WORKFLOW_NOT_FOUND', 'workflow does not exist');
    if (!STATES.has(record.state)) throw workflowError('INVALID_WORKFLOW_RECORD', 'workflow state is invalid');
    validateReviewHistory(record);
    return record;
  }

  #save(record) {
    record.revision += 1;
    record.updated_at = new Date().toISOString();
    if (Buffer.byteLength(JSON.stringify(record), 'utf8') > MAX_WORKFLOW_BYTES) {
      throw workflowError('WORKFLOW_RECORD_TOO_LARGE', 'workflow record exceeds the storage limit');
    }
    this.store?.put(KIND, record.workflow_id, record);
    this.records.set(record.workflow_id, record);
    return structuredClone(record);
  }

  #transition(workflowId, expectedRevision, allowedStates, action) {
    const id = requiredText(workflowId, 'workflowId');
    const current = this.#load(id);
    if (expectedRevision !== undefined && expectedRevision !== current.revision) {
      throw workflowError('STALE_WORKFLOW_REVISION', 'workflow revision changed');
    }
    active(current);
    if (!allowedStates.includes(current.state)) throw workflowError('INVALID_WORKFLOW_TRANSITION', `cannot transition workflow from ${current.state}`);
    const record = structuredClone(current);
    action(record);
    const saved = this.#save(record);
    this.#emitEvent(saved);
    return saved;
  }

  createWorkflow({ workflowId, mode, integratorId, sessionId, baselineRevision }) {
    const id = requiredText(workflowId, 'workflowId');
    if (!Object.hasOwn(CANDIDATE_LIMITS, mode)) throw workflowError('INVALID_INPUT', 'mode must be small or complex');
    const integrator = requiredText(integratorId, 'integratorId');
    const session = requiredText(sessionId, 'sessionId');
    if (!Number.isSafeInteger(baselineRevision) || baselineRevision < 0) throw workflowError('INVALID_INPUT', 'baselineRevision must be a nonnegative safe integer');
    if (this.store?.get(KIND, id) ?? this.records.has(id)) throw workflowError('WORKFLOW_EXISTS', 'workflow already exists');
    const record = {
      workflow_id: id,
      mode,
      session_id: session,
      baseline_revision: baselineRevision,
      state: 'planning',
      revision: 0,
      candidates: [],
      repair_rounds: 0,
      review_history: [],
      reviewer: null,
      integrator_id: integrator,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    this.store?.put(KIND, id, record);
    this.records.set(id, record);
    const created = structuredClone(record);
    this.#emitEvent(created);
    return created;
  }

  #emitEvent(record) {
    this.emitEvent?.({
      type: 'lab.workflow',
      summary: `Workflow ${record.workflow_id} ${record.state} revision ${record.revision}`,
    });
  }

  getWorkflow(workflowId) {
    return structuredClone(this.#load(requiredText(workflowId, 'workflowId')));
  }

  getPromotion(workflowId) {
    const id = requiredText(workflowId, 'workflowId');
    return structuredClone(this.store?.get(PROMOTION_KIND, id) ?? this.promotions.get(id) ?? {
      workflow_id: id,
      state: 'none',
      revision: 0,
      records: [],
    });
  }

  proposePromotion(workflowId, { actorId, role, expectedWorkflowRevision, expectedPromotionRevision, candidateId, candidateRevision, manifestDigest, workspaceFingerprint, idempotencyKey }) {
    const id = requiredText(workflowId, 'workflowId');
    const workflow = this.#load(id);
    if (role !== 'operator' || requiredText(actorId, 'actorId') !== workflow.integrator_id) {
      throw workflowError('PERMISSION_DENIED', 'only the assigned operator can propose promotion');
    }
    if (workflow.state !== 'accepted' || workflow.selected_candidate_id !== candidateId || workflow.accepted_candidate_id !== candidateId) {
      throw workflowError('WORKFLOW_NOT_ACCEPTED', 'workflow must have this accepted candidate selected');
    }
    if (expectedWorkflowRevision !== workflow.revision) throw workflowError('STALE_WORKFLOW_REVISION', 'workflow revision changed');
    if (!Number.isSafeInteger(candidateRevision) || candidateRevision < 0 ||
        !/^[a-f0-9]{64}$/.test(manifestDigest) || !/^[a-f0-9]{64}$/.test(workspaceFingerprint)) {
      throw workflowError('INVALID_INPUT', 'promotion evidence is invalid');
    }
    const key = requiredText(idempotencyKey, 'idempotencyKey', 128);
    const current = this.getPromotion(id);
    const prior = current.records.find(item => item.idempotency_key === key);
    if (prior) {
      if (prior.manifest_digest !== manifestDigest || prior.workspace_fingerprint !== workspaceFingerprint ||
          prior.candidate_id !== candidateId || prior.candidate_revision !== candidateRevision ||
          prior.workflow_revision !== workflow.revision) {
        throw workflowError('IDEMPOTENCY_KEY_CONFLICT', 'promotion idempotency key was reused with different input');
      }
      return structuredClone(prior);
    }
    if (expectedPromotionRevision !== current.revision) throw workflowError('STALE_PROMOTION_REVISION', 'promotion revision changed');
    const proposal = {
      schema_version: '1.0',
      workflow_id: id,
      candidate_id: candidateId,
      candidate_revision: candidateRevision,
      workflow_revision: workflow.revision,
      manifest_digest: manifestDigest,
      workspace_fingerprint: workspaceFingerprint,
      idempotency_key: key,
      state: 'proposed',
      revision: current.revision + 1,
      created_at: new Date().toISOString(),
    };
    const next = { workflow_id: id, state: 'proposed', revision: proposal.revision, records: [...current.records, proposal].slice(-MAX_PROMOTION_IDEMPOTENCY) };
    this.store?.put(PROMOTION_KIND, id, next);
    this.promotions.set(id, next);
    this.emitEvent?.({ type: 'lab.promotion', summary: `Promotion proposed for workflow ${id} revision ${proposal.revision}` });
    return structuredClone(proposal);
  }

  addCandidate(workflowId, { candidateId, agentId }, { expectedRevision } = {}) {
    return this.#transition(workflowId, expectedRevision, ['planning'], record => {
      const candidate = requiredText(candidateId, 'candidateId');
      const agent = requiredText(agentId, 'agentId');
      if (record.candidates.length >= CANDIDATE_LIMITS[record.mode]) throw workflowError('CANDIDATE_LIMIT', `workflow already has ${CANDIDATE_LIMITS[record.mode]} candidate${CANDIDATE_LIMITS[record.mode] === 1 ? '' : 's'}`);
      if (record.candidates.some(item => item.candidate_id === candidate)) throw workflowError('CANDIDATE_EXISTS', 'candidate ID already exists');
      if (record.reviewer?.agent_id === agent) throw workflowError('REVIEWER_NOT_INDEPENDENT', 'reviewer cannot be a candidate agent');
      record.candidates.push({ candidate_id: candidate, agent_id: agent, status: 'pending', evidence: null });
    });
  }

  startCandidateWork(workflowId, { expectedRevision } = {}) {
    return this.#transition(workflowId, expectedRevision, ['planning'], record => {
      if (!record.candidates.length) throw workflowError('CANDIDATES_REQUIRED', 'at least one candidate is required');
      record.state = 'candidate_work';
    });
  }

  completeCandidate(workflowId, { candidateId, agentId, evidence }, { expectedRevision } = {}) {
    return this.#transition(workflowId, expectedRevision, ['candidate_work'], record => {
      const candidate = this.#candidate(record, candidateId);
      if (candidate.agent_id !== requiredText(agentId, 'agentId')) throw workflowError('PERMISSION_DENIED', 'only the candidate agent can complete its candidate');
      if (candidate.status !== 'pending' && candidate.status !== 'repair') throw workflowError('INVALID_WORKFLOW_TRANSITION', 'candidate is not awaiting work');
      candidate.status = 'complete';
      candidate.evidence = requiredText(evidence, 'evidence', 8192);
      if (record.candidates.every(item => item.status === 'complete')) record.state = 'reviewer_review';
    });
  }

  assignReviewer(workflowId, { reviewerId }, { expectedRevision } = {}) {
    return this.#transition(workflowId, expectedRevision, ['reviewer_review'], record => {
      const reviewer = requiredText(reviewerId, 'reviewerId');
      if (record.candidates.some(candidate => candidate.agent_id === reviewer)) throw workflowError('REVIEWER_NOT_INDEPENDENT', 'reviewer must be independent of every candidate agent');
      if (record.reviewer && record.reviewer.agent_id !== reviewer) throw workflowError('REVIEWER_ALREADY_ASSIGNED', 'workflow already has a reviewer');
      record.reviewer = { agent_id: reviewer, decision: null, evidence: null };
    });
  }

  reviewWorkflow(workflowId, { reviewerId, decision, evidence, selectedCandidateId, candidateIds }, { expectedRevision } = {}) {
    return this.#transition(workflowId, expectedRevision, ['reviewer_review'], record => {
      if (!record.reviewer || record.reviewer.agent_id !== requiredText(reviewerId, 'reviewerId')) throw workflowError('PERMISSION_DENIED', 'assigned reviewer identity is required');
      if (!['approve', 'request_changes'].includes(decision)) throw workflowError('INVALID_INPUT', 'decision must be approve or request_changes');
      const reviewEvidence = requiredText(evidence, 'evidence', 8192);
      let reviewedCandidateIds;
      let selectedCandidate = null;
      if (decision === 'approve') {
        selectedCandidate = this.#candidate(record, selectedCandidateId);
        if (selectedCandidate.status !== 'complete') throw workflowError('INVALID_CANDIDATE', 'only a completed candidate can be selected');
        reviewedCandidateIds = record.candidates.map(candidate => candidate.candidate_id);
      } else {
        if (!Array.isArray(candidateIds) || candidateIds.length < 1 || candidateIds.length > CANDIDATE_LIMITS.complex) throw workflowError('INVALID_INPUT', 'request_changes requires one to three candidate IDs');
        if (new Set(candidateIds).size !== candidateIds.length) throw workflowError('INVALID_INPUT', 'candidate IDs must be unique');
        const targeted = candidateIds.map(id => this.#candidate(record, id));
        if (record.repair_rounds >= MAX_REPAIR_ROUNDS) throw workflowError('REPAIR_LIMIT', 'workflow already used two repair rounds');
        reviewedCandidateIds = targeted.map(candidate => candidate.candidate_id);
      }
      if (record.review_history.length >= MAX_REVIEW_DECISIONS) throw workflowError('REVIEW_LIMIT', 'workflow already has three review decisions');
      const round = record.repair_rounds + 1;
      record.review_history.push({
        round,
        reviewer_id: record.reviewer.agent_id,
        decision,
        evidence: reviewEvidence,
        reviewed_candidate_ids: reviewedCandidateIds,
        selected_candidate_id: selectedCandidate?.candidate_id ?? null,
        workflow_revision: record.revision + 1,
      });
      record.reviewer.decision = decision;
      record.reviewer.evidence = reviewEvidence;
      if (decision === 'approve') {
        record.reviewer.selected_candidate_id = selectedCandidate.candidate_id;
        record.selected_candidate_id = selectedCandidate.candidate_id;
        record.state = 'integrator_acceptance';
      } else {
        record.repair_rounds += 1;
        record.reviewer = null;
        for (const candidate of record.candidates) {
          if (reviewedCandidateIds.includes(candidate.candidate_id)) candidate.status = 'repair';
        }
        record.state = 'candidate_work';
      }
    });
  }

  acceptWorkflow(workflowId, { actorId, role, selectedCandidateId }, { expectedRevision } = {}) {
    return this.#transition(workflowId, expectedRevision, ['integrator_acceptance'], record => {
      if (role !== 'integrator' || requiredText(actorId, 'actorId') !== record.integrator_id) throw workflowError('PERMISSION_DENIED', 'only the assigned integrator can accept this workflow');
      if (record.reviewer?.decision !== 'approve') throw workflowError('REVIEWER_GATE_REQUIRED', 'independent reviewer approval is required');
      if (requiredText(selectedCandidateId, 'selectedCandidateId') !== record.selected_candidate_id) throw workflowError('CANDIDATE_SELECTION_MISMATCH', 'integrator must accept the reviewed candidate');
      record.state = 'accepted';
      record.accepted_by = actorId;
      record.accepted_candidate_id = record.selected_candidate_id;
    });
  }

  cancelWorkflow(workflowId, { actorId, role }, { expectedRevision } = {}) {
    return this.#transition(workflowId, expectedRevision, ['planning', 'candidate_work', 'reviewer_review', 'integrator_acceptance'], record => {
      if (role !== 'integrator' || requiredText(actorId, 'actorId') !== record.integrator_id) throw workflowError('PERMISSION_DENIED', 'only the assigned integrator can cancel this workflow');
      record.state = 'cancelled';
      record.cancelled_by = actorId;
    });
  }

  #candidate(record, candidateId) {
    const id = requiredText(candidateId, 'candidateId');
    const candidate = record.candidates.find(item => item.candidate_id === id);
    if (!candidate) throw workflowError('CANDIDATE_NOT_FOUND', 'candidate does not exist');
    return candidate;
  }
}
