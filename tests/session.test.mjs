import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SessionManager } from '../src/session-manager.mjs';

test('M1 session manager tracks immutable lifecycle revisions', () => {
  const manager = new SessionManager();
  const created = manager.create({
    projectId: 'project-a',
    owner: 'local',
    allowedOrigins: ['http://127.0.0.1:3000'],
    browserEngine: 'chromium',
    backend: 'playwright',
  });
  assert.equal(created.state, 'created');
  assert.equal(created.revision, 0);
  assert.match(created.session_id, /^s_/);

  const starting = manager.transition(created.session_id, 0, 'starting');
  const ready = manager.transition(created.session_id, 1, 'ready');
  const busy = manager.transition(created.session_id, 2, 'busy');
  assert.equal(starting.revision, 1);
  assert.equal(ready.revision, 2);
  assert.equal(busy.revision, 3);
  assert.equal(manager.get(created.session_id).state, 'busy');
  assert.notEqual(manager.get(created.session_id), busy);

  const closing = manager.transition(created.session_id, 3, 'closing');
  const closed = manager.transition(created.session_id, 4, 'closed');
  assert.equal(closing.state, 'closing');
  assert.equal(closed.state, 'closed');
});

test('M1 session manager rejects stale revisions and invalid transitions', () => {
  const manager = new SessionManager();
  const created = manager.create({ projectId: 'project-b' });
  manager.transition(created.session_id, 0, 'starting');
  assert.throws(() => manager.transition(created.session_id, 0, 'ready'), error => error.code === 'STALE_SESSION_REVISION');
  assert.throws(() => manager.transition(created.session_id, 1, 'busy'), error => error.code === 'INVALID_SESSION_TRANSITION');
});

test('M1 session manager returns isolated list snapshots', () => {
  const manager = new SessionManager();
  const created = manager.create({ projectId: 'project-c', allowedOrigins: ['http://localhost:3000'] });
  const snapshot = manager.list();
  snapshot[0].allowed_origins.push('http://evil.invalid');
  snapshot[0].state = 'closed';
  const current = manager.get(created.session_id);
  assert.deepEqual(current.allowed_origins, ['http://localhost:3000']);
  assert.equal(current.state, 'created');
});
test('session retention removes old terminal sessions but keeps live sessions', () => {
  const manager = new SessionManager();
  const old = { session_id: 's_old', project_id: 'project', state: 'closed', revision: 1, created_at: '2020-01-01T00:00:00.000Z', allowed_origins: [], capabilities: [] };
  const active = { ...old, session_id: 's_active', state: 'ready' };
  manager.restore(old);
  manager.restore(active);

  assert.equal(manager.pruneBefore('2021-01-01T00:00:00.000Z'), 1);
  assert.equal(manager.get('s_active').state, 'ready');
  assert.throws(() => manager.get('s_old'), error => error.code === 'SESSION_NOT_FOUND');
});
