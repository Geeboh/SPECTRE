import { createHash } from 'node:crypto';
import { validateLabCommand } from './lab-contracts.mjs';

const MAX_HISTORY = 100;
const MAX_IDEMPOTENCY = 64;

function labError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function clone(value) {
  return structuredClone(value);
}

function fingerprint(command) {
  const { operation, session_id, candidate_id, expected, input } = command;
  return createHash('sha256').update(JSON.stringify({ operation, session_id, candidate_id, expected, input })).digest('hex');
}

function appendHistory(record, action, input) {
  const entry = { revision: record.revision + 1, action, at: new Date().toISOString() };
  if (action === 'patch') Object.assign(entry, clone(input));
  if (action === 'viewport') entry.viewport = { ...input };
  return [...record.history, entry].slice(-MAX_HISTORY);
}

function patchesFor(record, input) {
  const patches = clone(record.patches);
  const index = patches.findIndex(item => item.selector === input.selector && item.media === (input.media ?? null));
  const current = index < 0 ? { selector: input.selector, media: input.media ?? null, declarations: [] } : patches[index];
  const declarations = new Map(current.declarations.map(item => [item.property, item.value]));
  for (const declaration of input.declarations) declarations.set(declaration.property, declaration.value);
  const next = { ...current, declarations: [...declarations].map(([property, value]) => ({ property, value })) };
  if (index < 0) patches.push(next);
  else patches[index] = next;
  return patches;
}

export class LabCandidateManager {
  #locks = new Map();
  #records = new Map();
  #groups = new Map();
  constructor({ store, sessionManager, browserSessionManager, browserSessions, emitEvent = () => {} }) {
    this.store = store;
    this.sessionManager = sessionManager;
    this.browserSessionManager = browserSessionManager;
    this.browserSessions = browserSessions;
    this.emitEvent = emitEvent;
  }

  async #locked(key, action) {
    const previous = this.#locks.get(key) ?? Promise.resolve();
    let release;
    const current = new Promise(resolve => { release = resolve; });
    this.#locks.set(key, current);
    await previous;
    try {
      return await action();
    } finally {
      release();
      if (this.#locks.get(key) === current) this.#locks.delete(key);
    }
  }

  #recordKey(sessionId, candidateId) {
    return JSON.stringify([sessionId, candidateId]);
  }

  #load(sessionId, candidateId) {
    const key = this.#recordKey(sessionId, candidateId);
    return this.store?.get('lab_candidate', key) ?? this.#records.get(key) ?? null;
  }
  #loadGroup(sessionId) {
    return this.store?.get('lab_group', sessionId) ?? this.#groups.get(sessionId) ?? null;
  }

  #saveGroup(sessionId, group) {
    this.store?.put('lab_group', sessionId, group);
    this.#groups.set(sessionId, group);
  }

  async execute(command, actor, signal) {
    const validation = validateLabCommand(command);
    if (!validation.valid) throw labError('INVALID_INPUT', validation.errors.join('; '));
    if (!actor || typeof actor.credential_id !== 'string' || !['operator', 'administrator', 'viewer'].includes(actor.role)) {
      throw labError('PERMISSION_DENIED', 'authenticated dashboard identity is required');
    }
    if (command.operation === 'fork' && !['operator', 'administrator'].includes(actor.role)) {
      throw labError('PERMISSION_DENIED', 'operator role required to fork a candidate');
    }
    if (signal?.aborted) throw labError('REQUEST_CANCELLED', 'Live Lab operation canceled');
    const sessionId = command.session_id;
    return this.#locked(sessionId, () => {
      if (signal?.aborted) throw labError('REQUEST_CANCELLED', 'Live Lab operation canceled');
      return this.#executeLocked(command, actor, signal);
    });
  }
  async #fork(sessionId, candidateId, command, actor, started, signal) {
    return this.#locked(`group:${sessionId}`, async () => {
      const baseline = this.sessionManager.get(sessionId);
      if (!baseline.browser_backed || baseline.state !== 'ready') throw labError('BROWSER_SESSION_UNAVAILABLE', 'baseline is not a ready browser session');
      if (command.expected.session_revision !== baseline.revision) throw labError('STALE_SESSION_REVISION', 'baseline session revision changed');
      const baselineBrowserId = this.browserSessions.get(sessionId);
      if (!baselineBrowserId) throw labError('BROWSER_SESSION_UNAVAILABLE', 'baseline browser session is unavailable');
      const baselineGeneration = await this.browserSessionManager.documentGeneration(baselineBrowserId);
      if (command.expected.document_generation !== baselineGeneration) throw labError('STALE_DOCUMENT_GENERATION', 'baseline document changed before fork');
      if (command.expected.candidate_revision !== 0) throw labError('STALE_CANDIDATE_REVISION', 'candidate revision must be zero when forking');
      const baselineInfo = await this.browserSessionManager.inspect(baselineBrowserId);
      const existing = this.#loadGroup(sessionId);
      if (existing?.state === 'active') {
        const replay = existing.forks?.[command.idempotency_key];
        if (replay) {
          if (replay.fingerprint !== fingerprint(command)) throw labError('IDEMPOTENCY_KEY_CONFLICT', 'idempotency key was reused with different input');
          return { ...clone(replay.result), request_id: command.request_id, run_id: command.request_id, duration_ms: performance.now() - started };
        }
        if (existing.owner_id !== actor.credential_id && actor.role !== 'administrator') throw labError('PERMISSION_DENIED', 'candidate group belongs to another dashboard credential');
        if (existing.baseline_revision !== baseline.revision || existing.document_generation !== baselineGeneration || existing.url !== baselineInfo.url) throw labError('STALE_SESSION_REVISION', 'baseline changed after candidate fork');
        if (existing.candidates.length >= 3) throw labError('CANDIDATE_LIMIT', 'candidate group already has three candidates');
      }
      if (existing?.state === 'closed') throw labError('CANDIDATE_CONFLICT', 'baseline candidate group is closed');
      const prior = this.#load(sessionId, candidateId);
      if (prior) throw labError('CANDIDATE_CONFLICT', 'candidate identity already exists for this baseline');
      let candidate;
      let browserId;
      try {
        candidate = this.sessionManager.create({
          projectId: baseline.project_id,
          owner: actor.credential_id,
          allowedOrigins: baseline.allowed_origins,
          browserEngine: baseline.browser_engine,
          backend: baseline.backend,
          capabilities: baseline.capabilities,
          browserBacked: true,
        });
        this.store?.put('session', candidate.session_id, candidate);
        candidate = this.sessionManager.transition(candidate.session_id, candidate.revision, 'starting');
        this.store?.put('session', candidate.session_id, candidate);
        const opened = await this.browserSessionManager.open({
          engine: baseline.browser_engine,
          url: baselineInfo.url,
          allowedOrigins: baseline.allowed_origins,
          viewport: this.browserSessionManager.viewport(baselineBrowserId),
          signal,
        });
        browserId = opened.session_id;
        if (signal?.aborted) throw labError('REQUEST_CANCELLED', 'candidate fork canceled');
        this.browserSessions.set(candidate.session_id, browserId);
        candidate = this.sessionManager.transition(candidate.session_id, candidate.revision, 'ready');
        this.store?.put('session', candidate.session_id, candidate);
        const generation = await this.browserSessionManager.documentGeneration(browserId);
        const record = {
          schema_version: '1.0', session_id: sessionId, candidate_id: candidateId,
          candidate_session_id: candidate.session_id, owner_id: existing?.owner_id ?? actor.credential_id,
          created_at: new Date().toISOString(), revision: 0, document_generation: generation,
          patches: [], undo: [], redo: [], history: [{ revision: 0, action: 'forked', at: new Date().toISOString() }],
          idempotency: [], viewport: this.browserSessionManager.viewport(browserId),
        };
        const forkResult = { schema_version: '1.0', request_id: command.request_id, run_id: command.request_id, operation: 'fork', operation_status: 'completed', session_id: sessionId, candidate_id: candidateId, revision: 0, document_generation: generation, duration_ms: performance.now() - started, truncated: false, result: { candidate_session_id: candidate.session_id, candidate_revision: 0, document_generation: generation, viewport: record.viewport } };
        const forkKey = command.idempotency_key;
        const group = existing ? {
          ...existing,
          candidates: [...existing.candidates, candidateId],
          forks: { ...existing.forks, [forkKey]: { fingerprint: fingerprint(command), result: forkResult } },
        } : {
          schema_version: '1.0', session_id: sessionId, state: 'active', owner_id: actor.credential_id,
          baseline_revision: baseline.revision, document_generation: baselineGeneration, url: baselineInfo.url,
          engine: baseline.browser_engine, allowed_origins: [...baseline.allowed_origins],
          viewport: record.viewport, candidates: [candidateId], created_at: new Date().toISOString(),
          fork_key: command.idempotency_key, fork_fingerprint: fingerprint(command), fork_result: forkResult,
          forks: { [forkKey]: { fingerprint: fingerprint(command), result: forkResult } },
        };
        const key = this.#recordKey(sessionId, candidateId);
        this.store?.put('lab_candidate', key, record);
        this.#saveGroup(sessionId, group);
        this.#records.set(key, record);
        return forkResult;
      } catch (error) {
        if (browserId) {
          try {
            const closed = await this.browserSessionManager.close(browserId);
            if (closed.state === 'closed') this.browserSessions.delete(candidate.session_id);
          } catch {}
        }
        if (candidate) {
          try {
            const current = this.sessionManager.get(candidate.session_id);
            if (!['closed', 'failed'].includes(current.state)) {
              const failed = this.sessionManager.transition(candidate.session_id, current.revision, 'failed');
              this.store?.put('session', failed.session_id, failed);
            }
          } catch {}
        }
        throw error;
      }
    });
  }

  async #closeGroup(sessionId, command, actor, started) {
    return this.#locked('group:' + sessionId, async () => {
      const group = this.#loadGroup(sessionId);
      if (group?.owner_id !== actor.credential_id && actor.role !== 'administrator') throw labError('PERMISSION_DENIED', 'candidate group belongs to another dashboard credential');
      const requestFingerprint = fingerprint(command);
      if (group?.close_key === command.idempotency_key && group.close_fingerprint === requestFingerprint && group.close_result) {
        return { ...clone(group.close_result), request_id: command.request_id, run_id: command.request_id, duration_ms: performance.now() - started };
      }
      if (group?.state === 'closed') throw labError('CANDIDATE_NOT_FOUND', 'candidate group does not exist');
      const baseline = this.sessionManager.get(sessionId);
      if (command.expected.session_revision !== baseline.revision) throw labError('STALE_SESSION_REVISION', 'baseline session revision changed');
      if (!group || !['active', 'failed'].includes(group.state)) throw labError('CANDIDATE_NOT_FOUND', 'candidate group does not exist');
      group.state = 'closing';
      this.#saveGroup(sessionId, group);
      let failure;
      for (const candidateId of group.candidates) {
        const record = this.#load(sessionId, candidateId);
        if (!record?.candidate_session_id) continue;
        const browserId = this.browserSessions.get(record.candidate_session_id);
        try {
          if (browserId) await this.browserSessionManager.close(browserId);
          this.browserSessions.delete(record.candidate_session_id);
          const current = this.sessionManager.get(record.candidate_session_id);
          if (current.state === 'ready' || current.state === 'failed') {
            const closing = current.state === 'ready' ? this.sessionManager.transition(current.session_id, current.revision, 'closing') : current;
            const closed = this.sessionManager.transition(closing.session_id, closing.revision, 'closed');
            this.store?.put('session', closed.session_id, closed);
          }
        } catch (error) { failure ??= error; }
      }
      group.state = failure ? 'failed' : 'closed';
      if (failure) { this.#saveGroup(sessionId, group); throw failure; }
      const result = { schema_version: '1.0', request_id: command.request_id, run_id: command.request_id, operation: 'close', operation_status: 'completed', session_id: sessionId, revision: baseline.revision, document_generation: group.document_generation, duration_ms: performance.now() - started, truncated: false, result: { state: group.state, candidates: group.candidates } };
      group.close_key = command.idempotency_key;
      group.close_fingerprint = requestFingerprint;
      group.close_result = clone(result);
      this.#saveGroup(sessionId, group);
      return result;
    });
  }

  async #executeLocked(command, actor, signal) {
    const started = performance.now();
    if (signal?.aborted) throw labError('REQUEST_CANCELLED', 'Live Lab operation canceled');
    const { operation, session_id: sessionId, candidate_id: candidateId } = command;
    if (operation === 'fork') return this.#fork(sessionId, candidateId, command, actor, started, signal);
    if (operation === 'close') return this.#closeGroup(sessionId, command, actor, started);
    const session = this.sessionManager.get(sessionId);
    if (!session.browser_backed || session.state !== 'ready') throw labError('BROWSER_SESSION_UNAVAILABLE', 'session is not a ready browser session');
    const baselineBrowserId = this.browserSessions.get(sessionId);
    if (!baselineBrowserId) throw labError('BROWSER_SESSION_UNAVAILABLE', 'browser session is unavailable');
    const baselineGeneration = await this.browserSessionManager.documentGeneration(baselineBrowserId);
    let generation = baselineGeneration;
    let record = this.#load(sessionId, candidateId);
    const group = this.#loadGroup(sessionId);
    if (group?.state === 'failed' || group?.state === 'closed' || group?.state === 'closing') throw labError('BROWSER_SESSION_UNAVAILABLE', 'candidate group is unavailable');
    let browserId = baselineBrowserId;
    if (operation === 'compare') {
      if (command.expected.session_revision !== session.revision) throw labError('STALE_SESSION_REVISION', 'baseline session revision changed');
      if (!group || group.state !== 'active') throw labError('CANDIDATE_NOT_FOUND', 'candidate group does not exist');
      const baselineInfo = await this.browserSessionManager.inspect(baselineBrowserId);
      if (group.baseline_revision !== session.revision || group.document_generation !== baselineGeneration || group.url !== baselineInfo.url) throw labError('STALE_SESSION_REVISION', 'baseline changed after candidate fork');
      const candidates = command.input.candidate_ids.map(id => {
        const item = this.#load(sessionId, id);
        if (!item?.candidate_session_id || !group.candidates.includes(id)) throw labError('CANDIDATE_NOT_FOUND', `candidate ${id} does not exist`);
        if (item.owner_id !== actor.credential_id && actor.role !== 'administrator') throw labError('PERMISSION_DENIED', 'candidate belongs to another dashboard credential');
        return { candidate_id: id, revision: item.revision, session_id: item.candidate_session_id, frame_path: `/v1/sessions/${encodeURIComponent(sessionId)}/candidates/${encodeURIComponent(id)}/frame` };
      });
      return { schema_version: '1.0', request_id: command.request_id, run_id: command.request_id, operation, operation_status: 'completed', session_id: sessionId, revision: session.revision, document_generation: generation, duration_ms: performance.now() - started, truncated: false, result: { baseline: { session_id: sessionId, revision: session.revision, document_generation: generation, url: group.url, viewport: group.viewport }, candidates } };
    }
    if (record?.candidate_session_id) {
      const baselineInfo = await this.browserSessionManager.inspect(baselineBrowserId);
      if (group.baseline_revision !== session.revision || group.document_generation !== generation || group.url !== baselineInfo.url) {
        throw labError('STALE_SESSION_REVISION', 'baseline changed after candidate fork');
      }
      browserId = this.browserSessions.get(record.candidate_session_id);
      if (!browserId) throw labError('BROWSER_SESSION_UNAVAILABLE', 'candidate browser session is unavailable');
      generation = await this.browserSessionManager.documentGeneration(browserId);
      if (operation === 'viewport' && Object.entries(command.input).some(([key, value]) => group.viewport[key] !== value)) throw labError('PINNED_VIEWPORT', 'candidate viewport is pinned to the baseline');
    }
    if (!record && operation === 'patch' && command.expected.candidate_revision === 0) {
      record = {
        schema_version: '1.0', session_id: sessionId, candidate_id: candidateId,
        owner_id: actor.credential_id, created_at: new Date().toISOString(),
        revision: 0, document_generation: generation, patches: [], undo: [], redo: [],
        history: [{ revision: 0, action: 'created', at: new Date().toISOString() }], idempotency: [], viewport: null,
      };
    }
    if (!record) {
      const existing = this.store?.list('lab_candidate').find(item => item.session_id === sessionId) ??
        [...this.#records.values()].find(item => item.session_id === sessionId);
      if (existing) throw labError('CANDIDATE_CONFLICT', 'this browser session already owns a candidate');
    }
    if (!record) throw labError('CANDIDATE_NOT_FOUND', 'candidate does not exist');
    if (record.owner_id !== actor.credential_id && actor.role !== 'administrator') throw labError('PERMISSION_DENIED', 'candidate belongs to another dashboard credential');
    const mutation = ['patch', 'undo', 'redo', 'reset', 'viewport'].includes(operation);
    if (mutation && !['operator', 'administrator'].includes(actor.role)) throw labError('PERMISSION_DENIED', 'operator role required for candidate changes');
    const requestFingerprint = fingerprint(command);
    if (command.idempotency_key) {
      const previous = record.idempotency.find(item => item.key === command.idempotency_key);
      if (previous) {
        if (previous.fingerprint !== requestFingerprint) throw labError('IDEMPOTENCY_KEY_CONFLICT', 'idempotency key was reused with different input');
        return { schema_version: '1.0', request_id: command.request_id, run_id: command.request_id, operation, operation_status: 'completed', session_id: sessionId, candidate_id: candidateId, revision: previous.revision, document_generation: previous.document_generation, duration_ms: performance.now() - started, truncated: false, result: clone(previous.result) };
      }
    }
    if (command.expected.session_revision !== undefined && command.expected.session_revision !== session.revision) throw labError('STALE_SESSION_REVISION', 'browser session revision changed');
    if (command.expected.candidate_revision !== undefined && command.expected.candidate_revision !== record.revision) throw labError('STALE_CANDIDATE_REVISION', 'candidate revision changed');
    if (command.expected.document_generation !== undefined && command.expected.document_generation !== generation) throw labError('STALE_DOCUMENT_GENERATION', 'browser document changed');

    let result;
    let next = clone(record);
    if (operation === 'inspect') {
      result = await this.browserSessionManager.inspectComputedStyle(browserId, command.input.selector);
    } else if (operation === 'history') {
      const after = command.input.after_revision ?? -1;
      const limit = command.input.limit ?? 100;
      const history = record.history.filter(item => item.revision > after);
      result = { history: history.slice(0, limit), truncated: record.history[0]?.revision > after + 1 || history.length > limit };
    } else if (operation === 'patch') {
      const patches = patchesFor(record, command.input);
      next.undo = [...record.undo, clone(record.patches)].slice(-MAX_HISTORY);
      next.redo = [];
      next.patches = patches;
      result = await this.#commitManifest(browserId, record, next, 'patch', signal);
    } else if (operation === 'undo' || operation === 'redo' || operation === 'reset') {
      let patches;
      if (operation === 'reset') patches = [];
      else {
        const source = operation === 'undo' ? record.undo : record.redo;
        if (!source.length) throw labError('NO_HISTORY', `candidate has no ${operation} history`);
        patches = clone(source.at(-1));
        next[operation === 'undo' ? 'undo' : 'redo'] = source.slice(0, -1);
        next[operation === 'undo' ? 'redo' : 'undo'] = [...record[operation === 'undo' ? 'redo' : 'undo'], clone(record.patches)].slice(-MAX_HISTORY);
      }
      if (operation === 'reset') {
        next.undo = [...record.undo, clone(record.patches)].slice(-MAX_HISTORY);
        next.redo = [];
      }
      next.patches = patches;
      result = await this.#commitManifest(browserId, record, next, operation, signal);
    } else if (operation === 'viewport') {
      await this.browserSessionManager.setViewport(browserId, command.input);
      next.viewport = { ...command.input };
      result = { viewport: next.viewport };
    } else {
      throw labError('UNSUPPORTED_CAPABILITY', `operation ${operation} is not available in this milestone`);
    }

    if (mutation) {
      next.revision = record.revision + 1;
      next.document_generation = generation;
      next.history = appendHistory(record, operation, command.input);
      if (command.idempotency_key) {
        next.idempotency = [...record.idempotency, { key: command.idempotency_key, fingerprint: requestFingerprint, revision: next.revision, document_generation: generation, result: clone(result) }].slice(-MAX_IDEMPOTENCY);
      }
      const key = this.#recordKey(sessionId, candidateId);
      try {
        this.store?.put('lab_candidate', key, next);
        this.#records.set(key, next);
      } catch (error) {
        if (operation !== 'viewport') await this.browserSessionManager.applyCandidateStyles(browserId, candidateId, record.patches).catch(() => {});
        throw error;
      }
      this.emitEvent('lab.revision', `Candidate ${candidateId} ${operation} revision ${next.revision}`);
      return { schema_version: '1.0', request_id: command.request_id, run_id: command.request_id, operation, operation_status: 'completed', session_id: sessionId, candidate_id: candidateId, revision: next.revision, document_generation: generation, duration_ms: performance.now() - started, truncated: false, result };
    }
    return { schema_version: '1.0', request_id: command.request_id, run_id: command.request_id, operation, operation_status: 'completed', session_id: sessionId, candidate_id: candidateId, revision: record.revision, document_generation: generation, duration_ms: performance.now() - started, truncated: false, result };
  }

  async candidateSessionId(sessionId, candidateId, credentialId, role) {
    const group = this.#loadGroup(sessionId);
    const record = this.#load(sessionId, candidateId);
    if (!group || group.state !== 'active' || !record?.candidate_session_id) throw labError('CANDIDATE_NOT_FOUND', 'candidate does not exist');
    if (record.owner_id !== credentialId && role !== 'administrator') throw labError('PERMISSION_DENIED', 'candidate belongs to another dashboard credential');
    const baseline = this.sessionManager.get(sessionId);
    const baselineBrowserId = this.browserSessions.get(sessionId);
    if (baseline.revision !== group.baseline_revision || !baselineBrowserId ||
        await this.browserSessionManager.documentGeneration(baselineBrowserId) !== group.document_generation ||
        (await this.browserSessionManager.inspect(baselineBrowserId)).url !== group.url) {
      throw labError('STALE_SESSION_REVISION', 'baseline changed after candidate fork');
    }
    return record.candidate_session_id;
  }

  async readManifest(sessionId, candidateId, credentialId, role, expectedRevision) {
    await this.candidateSessionId(sessionId, candidateId, credentialId, role);
    const record = this.#load(sessionId, candidateId);
    if (!record) throw labError('CANDIDATE_NOT_FOUND', 'candidate does not exist');
    if (record.revision !== expectedRevision) throw labError('STALE_CANDIDATE_REVISION', 'candidate revision changed');
    const rules = record.patches.map(patch => {
      const selector = patch.selector.replace(/[{};\u0000-\u001f\u007f]/g, char => `\\${char.codePointAt(0).toString(16)} `);
      const declarations = patch.declarations.map(item => `  ${item.property}: ${item.value};`).join('\n');
      const rule = `${selector} {\n${declarations}\n}`;
      return patch.media ? `@media ${patch.media} {\n${rule.split('\n').map(line => `  ${line}`).join('\n')}\n}` : rule;
    });
    return {
      schema_version: '1.0',
      session_id: sessionId,
      candidate_id: candidateId,
      candidate_revision: record.revision,
      css: rules.join('\n'),
    };
  }

  async closeForBaseline(sessionId) {
    const group = this.#loadGroup(sessionId);
    if (!group || !['active', 'closing'].includes(group.state)) return;
    return this.#locked(sessionId, async () => this.#closeGroup(sessionId, { expected: { session_revision: this.sessionManager.get(sessionId).revision }, request_id: `close-${Date.now()}` }, { credential_id: group.owner_id, role: 'administrator' }, performance.now()));
  }

  async closeAllGroups() {
    const groups = this.store?.list('lab_group') ?? [...this.#groups.values()];
    await Promise.allSettled(groups.filter(group => group.state === 'active' || group.state === 'closing').map(group => this.closeForBaseline(group.session_id)));
  }

  async #commitManifest(browserId, previous, next, operation, signal) {
    await this.browserSessionManager.applyCandidateStyles(browserId, next.candidate_id, next.patches, { signal });
    return { candidate_revision: previous.revision + 1, action: operation, patch_count: next.patches.length };
  }
}
