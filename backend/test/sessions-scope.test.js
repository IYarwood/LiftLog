const { test, mock, afterEach } = require('node:test');
const assert = require('node:assert');

process.env.JWT_SECRET = 'test-secret';
const request = require('supertest');
const pool = require('../src/db/pool');
const app = require('../src/app');
const { signToken } = require('../src/auth/tokens');

const token = signToken({ userId: 7, username: 'ian' });
afterEach(() => mock.restoreAll());

test('GET /api/sessions without a token is 401', async () => {
  const res = await request(app).get('/api/sessions');
  assert.strictEqual(res.status, 401);
});

test('GET /api/sessions scopes the list query to the user', async () => {
  let captured;
  mock.method(pool, 'query', async (sql, params) => {
    captured = { sql, params };
    return { rows: [] };
  });
  const res = await request(app).get('/api/sessions').set('Authorization', `Bearer ${token}`);
  assert.strictEqual(res.status, 200);
  assert.match(captured.sql, /user_id = \$1/);
  assert.deepStrictEqual(captured.params, [7]);
});

test('GET /api/sessions hydrates rows without re-querying each session', async () => {
  let sessionSelects = 0;
  mock.method(pool, 'query', async (sql) => {
    if (/FROM sessions WHERE/.test(sql)) {
      sessionSelects++;
      return { rows: [{ id: 'sess1', started_at: 'T0', finished_at: '2026-11-20T10:00:00.000Z', edited_at: null }] };
    }
    return { rows: [] }; // session_exercises (and any sets) come back empty
  });
  const res = await request(app).get('/api/sessions').set('Authorization', `Bearer ${token}`);
  assert.strictEqual(res.status, 200);
  assert.deepStrictEqual(res.body, [
    {
      id: 'sess1',
      startedAt: 'T0',
      finishedAt: '2026-11-20T10:00:00.000Z',
      editedAt: null,
      editableUntil: '2026-11-27T10:00:00.000Z',
      fromUsername: null,
      exercises: [],
    }, // 7-day edit window
  ]);
  assert.strictEqual(sessionSelects, 1); // only the list query — no per-row re-fetch
});

test('GET /api/sessions/active scopes the query to the user', async () => {
  let captured;
  mock.method(pool, 'query', async (sql, params) => {
    captured = { sql, params };
    return { rows: [] }; // no active session
  });
  const res = await request(app).get('/api/sessions/active').set('Authorization', `Bearer ${token}`);
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.body, null);
  assert.match(captured.sql, /finished_at IS NULL/);
  assert.match(captured.sql, /user_id = \$1/);
  assert.deepStrictEqual(captured.params, [7]);
});

test('GET /api/sessions/active without a token is 401', async () => {
  const res = await request(app).get('/api/sessions/active');
  assert.strictEqual(res.status, 401);
});

test('GET /api/sessions/:id returns 404 when the session is not owned', async () => {
  mock.method(pool, 'query', async () => ({ rows: [] }));
  const res = await request(app).get('/api/sessions/abc').set('Authorization', `Bearer ${token}`);
  assert.strictEqual(res.status, 404);
});

// POST /api/sessions runs in a transaction on its own client (user lock +
// "already in progress?" check + insert), so mock pool.connect.
function mockClient(activeRows) {
  const calls = [];
  mock.method(pool, 'connect', async () => ({
    query: async (sql, params) => {
      calls.push({ sql, params });
      if (/finished_at IS NULL/.test(sql)) return { rows: activeRows, rowCount: activeRows.length };
      return { rows: [], rowCount: 1 };
    },
    release() {},
  }));
  return calls;
}

test('POST /api/sessions inserts with the user_id', async () => {
  const calls = mockClient([]);
  const res = await request(app)
    .post('/api/sessions')
    .set('Authorization', `Bearer ${token}`)
    .send({ id: 'x', startedAt: '2026-01-01T00:00:00.000Z' });
  assert.strictEqual(res.status, 200);
  const ins = calls.find((c) => /INSERT INTO sessions/.test(c.sql));
  assert.match(ins.sql, /user_id/);
  assert.deepStrictEqual(ins.params, ['x', '2026-01-01T00:00:00.000Z', 7]);
  assert.ok(
    calls.some((c) => /FROM users WHERE id = \$1 FOR NO KEY UPDATE/.test(c.sql)),
    'locks the user row',
  );
});

test('POST /api/sessions is a 409 with activeId while a workout is in progress', async () => {
  const calls = mockClient([{ id: 'live1' }]);
  const res = await request(app)
    .post('/api/sessions')
    .set('Authorization', `Bearer ${token}`)
    .send({ id: 'y', startedAt: '2026-01-01T00:00:00.000Z' });
  assert.strictEqual(res.status, 409);
  assert.strictEqual(res.body.activeId, 'live1');
  assert.ok(!calls.some((c) => /INSERT INTO sessions/.test(c.sql)), 'nothing inserted');
});

test('POST nested set returns 404 when the exercise is not in the owned session', async () => {
  // ownsSessionExercise returns no rows → exercise is not in the owned session
  mock.method(pool, 'query', async () => ({ rows: [] }));
  const res = await request(app)
    .post('/api/sessions/abc/exercises/ex1/sets')
    .set('Authorization', `Bearer ${token}`)
    .send({ id: 's1', position: 0 });
  assert.strictEqual(res.status, 404);
});

test('DELETE exercise returns 404 when exId is not in the owned session', async () => {
  // ownsSessionExercise check returns no rows → foreign child
  mock.method(pool, 'query', async () => ({ rows: [] }));
  const res = await request(app).delete('/api/sessions/abc/exercises/ex1').set('Authorization', `Bearer ${token}`);
  assert.strictEqual(res.status, 404);
});

test('PATCH set returns 404 when exId is not in the owned session', async () => {
  // ownsSessionExercise check returns no rows → foreign child
  mock.method(pool, 'query', async () => ({ rows: [] }));
  const res = await request(app)
    .patch('/api/sessions/abc/exercises/ex1/sets/s1')
    .set('Authorization', `Bearer ${token}`)
    .send({ reps: 10 });
  assert.strictEqual(res.status, 404);
});

test('DELETE set returns 404 when exId is not in the owned session', async () => {
  // ownsSessionExercise check returns no rows → foreign child
  mock.method(pool, 'query', async () => ({ rows: [] }));
  const res = await request(app)
    .delete('/api/sessions/abc/exercises/ex1/sets/s1')
    .set('Authorization', `Bearer ${token}`);
  assert.strictEqual(res.status, 404);
});

test('DELETE exercise scopes delete to session when exercise is owned', async () => {
  let callCount = 0;
  let capturedMutation;
  mock.method(pool, 'query', async (sql, params) => {
    callCount++;
    if (callCount === 1) {
      // ownsSessionExercise returns owned
      return { rows: [{}] };
    }
    if (!capturedMutation) capturedMutation = { sql, params };
    return { rows: [], rowCount: 1 };
  });
  const res = await request(app).delete('/api/sessions/abc/exercises/ex1').set('Authorization', `Bearer ${token}`);
  assert.strictEqual(res.status, 200);
  // (a second statement may follow: clearing a superset left with one exercise)
  assert.match(capturedMutation.sql, /DELETE FROM session_exercises[\s\S]*session_id/);
  // one statement: removing one of a superset pair unlinks the other in the same transaction
  assert.match(capturedMutation.sql, /UPDATE session_exercises se SET superset_id = NULL/);
  assert.ok(capturedMutation.params.includes('abc'));
});

test('PATCH set scopes update to session_exercise when exercise is owned', async () => {
  let callCount = 0;
  let capturedMutation;
  mock.method(pool, 'query', async (sql, params) => {
    callCount++;
    if (callCount === 1) {
      // ownsSessionExercise returns owned
      return { rows: [{}] };
    }
    capturedMutation = { sql, params };
    return { rows: [], rowCount: 1 };
  });
  const res = await request(app)
    .patch('/api/sessions/abc/exercises/ex1/sets/s1')
    .set('Authorization', `Bearer ${token}`)
    .send({ reps: 10 });
  assert.strictEqual(res.status, 200);
  assert.match(capturedMutation.sql, /session_exercise_id/);
  assert.ok(capturedMutation.params.includes('ex1'));
});

test('DELETE set scopes delete to session_exercise when exercise is owned', async () => {
  let callCount = 0;
  let capturedMutation;
  mock.method(pool, 'query', async (sql, params) => {
    callCount++;
    if (callCount === 1) {
      // ownsSessionExercise returns owned
      return { rows: [{}] };
    }
    capturedMutation = { sql, params };
    return { rows: [], rowCount: 1 };
  });
  const res = await request(app)
    .delete('/api/sessions/abc/exercises/ex1/sets/s1')
    .set('Authorization', `Bearer ${token}`);
  assert.strictEqual(res.status, 200);
  assert.match(capturedMutation.sql, /session_exercise_id/);
  assert.ok(capturedMutation.params.includes('ex1'));
});
