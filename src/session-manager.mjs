import { randomUUID } from 'node:crypto';

const TRANSITIONS = Object.freeze({
  created: ['starting', 'failed'],
  starting: ['ready', 'failed'],
  ready: ['busy', 'closing', 'failed'],
  busy: ['ready', 'closing', 'failed'],
  closing: ['closed', 'failed'],
  failed: ['closed'],
  closed: [],
});

function sessionError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function copy(session) {
  return {
    ...session,
    allowed_origins: [...session.allowed_origins],
    capabilities: [...session.capabilities],
  };
}

function requiredText(value, field) {
  if (typeof value !== 'string' || value.trim() === '') throw sessionError('INVALID_SESSION', `${field} is required`);
  return value;
}

export class SessionManager {
  #sessions = new Map();

  create({ projectId, owner = 'local', allowedOrigins = [], browserEngine = 'chromium', backend = 'playwright', capabilities = [], browserBacked = false } = {}) {
    requiredText(projectId, 'projectId');
    requiredText(owner, 'owner');
    requiredText(browserEngine, 'browserEngine');
    requiredText(backend, 'backend');
    if (!Array.isArray(allowedOrigins) || allowedOrigins.some(origin => typeof origin !== 'string' || origin.trim() === '')) throw sessionError('INVALID_SESSION', 'allowedOrigins must contain non-empty strings');
    if (!Array.isArray(capabilities) || capabilities.some(capability => typeof capability !== 'string' || capability.trim() === '')) throw sessionError('INVALID_SESSION', 'capabilities must contain non-empty strings');
    const session = {
      session_id: `s_${randomUUID()}`,
      project_id: projectId,
      owner,
      allowed_origins: [...allowedOrigins],
      browser_engine: browserEngine,
      backend,
      context_id: null,
      state: 'created',
      created_at: new Date().toISOString(),
      revision: 0,
      capabilities: [...capabilities],
      ...(browserBacked ? { browser_backed: true } : {}),
    };
    this.#sessions.set(session.session_id, session);
    return copy(session);
  }

  restore(session) {
    if (!session || typeof session !== 'object' || typeof session.session_id !== 'string' || typeof session.project_id !== 'string' || !TRANSITIONS[session.state] || !Number.isInteger(session.revision) || session.revision < 0) throw sessionError('INVALID_SESSION', 'stored session is invalid');
    if (this.#sessions.has(session.session_id)) return this.get(session.session_id);
    const restored = { ...session, allowed_origins: [...(session.allowed_origins ?? [])], capabilities: [...(session.capabilities ?? [])] };
    this.#sessions.set(restored.session_id, restored);
    return copy(restored);
  }

  get(sessionId) {
    const session = this.#sessions.get(sessionId);
    if (!session) throw sessionError('SESSION_NOT_FOUND', `session ${sessionId} was not found`);
    return copy(session);
  }

  list() {
    return [...this.#sessions.values()].map(copy);
  }

  transition(sessionId, expectedRevision, nextState) {
    const current = this.#sessions.get(sessionId);
    if (!current) throw sessionError('SESSION_NOT_FOUND', `session ${sessionId} was not found`);
    if (!Number.isInteger(expectedRevision) || expectedRevision !== current.revision) throw sessionError('STALE_SESSION_REVISION', `session ${sessionId} revision is ${current.revision}`);
    if (!Object.hasOwn(TRANSITIONS, nextState) || !TRANSITIONS[current.state].includes(nextState)) throw sessionError('INVALID_SESSION_TRANSITION', `${current.state} cannot transition to ${nextState}`);
    const next = { ...current, state: nextState, revision: current.revision + 1 };
    this.#sessions.set(sessionId, next);
    return copy(next);
  }
  pruneBefore(before) {
    let removed = 0;
    for (const [sessionId, session] of this.#sessions) {
      if (session.created_at >= before || ['starting', 'ready', 'busy', 'closing'].includes(session.state)) continue;
      this.#sessions.delete(sessionId);
      removed++;
    }
    return removed;
  }

}
