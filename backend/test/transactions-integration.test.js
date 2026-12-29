// Pins how every transactional route behaves when something fails part-way:
//  - the whole transaction is rolled back (writes made before the failure,
//    e.g. finish's prune or an anchored add's position shift, are undone);
//  - the 500 status and body are exactly what they were;
//  - the client checked out from the pool is released exactly once, in every
//    path: success, early 4xx / replay returns, errors after partial writes,
//    and a ROLLBACK that itself fails (then release(err) destroys the
//    connection instead of returning it to the pool);
//  - nothing leaks: afterwards no client is checked out of the pool.
// Faults are injected by wrapping pool.connect(): the returned client's
// query() rejects on the first statement matching `fault.match`.
// Routes: sessions.js (create, finish, discard, add exercise, reorder, swap,
// add drop) and plans.js (create, update, start).
// Throwaway users "zztx_*" are removed afterwards (their rows cascade).
// Safety: only runs when DATABASE_URL points at a *_test database.
const { test, before, after, beforeEach, describe } = require('node:test');
const assert = require('node:assert');

const { skip, makeUser } = require('./helpers/db');

const request = require('supertest');
const pool = require('../src/db/pool');
const app = require('../src/app');

const tag = Math.random().toString(36).slice(2, 8);
const ID = (s) => `_zztx_${tag}_${s}`;
const U = {};

// ── Fault injection + checkout tracking ─────────────────────────────────────

let fault = null; // { match: RegExp, err?: Error, rollbackFails?: true, connect?: true }
let checkouts = []; // one record per pool.connect() (promise form) call
// The routes console.error() every injected failure: keep the output readable.
const logged = [];
const realConsoleError = console.error;
const realConnect = pool.connect;
pool.connect = function (...args) {
  // pool.query() uses the callback form internally: leave it alone.
  if (args.length) return realConnect.apply(pool, args);
  return (async () => {
    if (fault && fault.connect) throw new Error('connect failed (injected)');
    const client = await realConnect.call(pool);
    const rec = { released: 0, releaseArgs: [], sql: [] };
    checkouts.push(rec);
    const poolRelease = client.release;
    client.query = function (text, ...rest) {
      const sql = typeof text === 'string' ? text : text.text;
      rec.sql.push(sql);
      if (fault && !fault.fired && fault.match && fault.match.test(sql)) {
        fault.fired = true;
        return Promise.reject(fault.err || new Error('query failed (injected)'));
      }
      if (fault && fault.fired && fault.rollbackFails && sql === 'ROLLBACK') {
        return Promise.reject(new Error('rollback failed (injected)'));
      }
      return Object.getPrototypeOf(client).query.call(client, text, ...rest);
    };
    client.release = function (arg) {
      rec.released++;
      rec.releaseArgs.push(arg);
      delete client.query;
      return poolRelease.call(client, arg);
    };
    return client;
  })();
};

// Release runs in a finally after the response is sent: wait for it.
async function settled() {
  for (let i = 0; i < 200; i++) {
    if (checkouts.every((c) => c.released > 0) && pool.totalCount === pool.idleCount) break;
    await new Promise((r) => setTimeout(r, 5));
  }
  await new Promise((r) => setTimeout(r, 20)); // a second release would show up here
}

// Every checkout released exactly once (destroyed iff `destroyed`), none left out.
async function assertReleased({ destroyed = false, count } = {}) {
  await settled();
  if (count !== undefined) assert.strictEqual(checkouts.length, count, 'checkouts');
  else assert.ok(checkouts.length >= 1, 'expected a pool checkout');
  for (const c of checkouts) {
    assert.strictEqual(c.released, 1, `released once (sql: ${c.sql.join(' | ')})`);
    if (destroyed) assert.ok(c.releaseArgs[0] instanceof Error, 'release(err) destroys the connection');
    else assert.strictEqual(c.releaseArgs[0], undefined, 'returned to the pool');
  }
  assert.strictEqual(pool.waitingCount, 0, 'nobody waiting');
  assert.strictEqual(pool.totalCount, pool.idleCount, 'no client left checked out');
}

// The checkout's statements, as BEGIN/COMMIT/ROLLBACK markers only.
const txFlow = (i = 0) => checkouts[i].sql.filter((s) => /^(BEGIN|COMMIT|ROLLBACK)$/.test(s));

// ── Requests and fixtures ───────────────────────────────────────────────────

const call = (method, url, body, who = 'ann') => {
  const r = request(app)[method](url).set('Authorization', `Bearer ${U[who].token}`);
  return body === undefined ? r : r.send(body);
};
const q = async (sql, params) => (await pool.query(sql, params)).rows;

// A session for `who`, straight into the DB. exercises: [{ key, name, tracks,
// superset, sets: [{ key, reps, weight, saved, targetReps, parent }] }]
async function mkSession(key, { who = 'ann', finished = false, exercises = [] } = {}) {
  const sid = ID(key);
  await pool.query(
    `INSERT INTO sessions (id, started_at, user_id, finished_at)
     VALUES ($1, NOW() - interval '1 hour', $2, ${finished ? 'NOW()' : 'NULL'})`,
    [sid, U[who].id],
  );
  for (let i = 0; i < exercises.length; i++) {
    const e = exercises[i];
    await pool.query(
      'INSERT INTO session_exercises (id, session_id, name, position, superset_id, tracks) VALUES ($1, $2, $3, $4, $5, $6)',
      [ID(e.key), sid, e.name || `Zztx ${e.key}`, i, e.superset || null, e.tracks || null],
    );
    for (let k = 0; k < (e.sets || []).length; k++) {
      const st = e.sets[k];
      await pool.query(
        `INSERT INTO sets (id, session_exercise_id, position, reps, weight, saved_at, target_reps, parent_set_id, drop_index)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          ID(st.key),
          ID(e.key),
          k,
          st.reps ?? null,
          st.weight ?? null,
          st.saved ? new Date().toISOString() : null,
          st.targetReps ?? null,
          st.parent ? ID(st.parent) : null,
          st.parent ? 1 : null,
        ],
      );
    }
  }
  return sid;
}
const S = (sid, rest = '') => `/api/sessions/${sid}${rest}`;

async function cleanup() {
  await pool.query("DELETE FROM users WHERE username LIKE 'zztx\\_%'");
}

describe('transactional routes: rollback + client release (real test DB)', { skip }, () => {
  before(async () => {
    console.error = (...a) => logged.push(a);
    await cleanup();
    U.ann = await makeUser(`zztx_${tag}_ann`);
  });

  beforeEach(async () => {
    fault = null;
    await pool.query('DELETE FROM sessions WHERE user_id = $1', [U.ann.id]);
    await pool.query('DELETE FROM plans WHERE user_id = $1', [U.ann.id]);
    checkouts = [];
  });

  after(async () => {
    fault = null;
    pool.connect = realConnect;
    console.error = realConsoleError;
    try {
      await cleanup();
    } finally {
      await pool.end();
    }
  });

  // ── POST /api/sessions ──
  describe('POST /api/sessions', () => {
    test('success: BEGIN … COMMIT, released', async () => {
      const r = await call('post', '/api/sessions', { id: ID('new'), startedAt: new Date().toISOString() });
      assert.strictEqual(r.status, 200);
      assert.deepStrictEqual(txFlow(), ['BEGIN', 'COMMIT']);
      await assertReleased({ count: 1 });
    });

    test('COMMIT fails → ROLLBACK, 500, nothing inserted, released', async () => {
      fault = { match: /^COMMIT$/ };
      const r = await call('post', '/api/sessions', { id: ID('new'), startedAt: new Date().toISOString() });
      assert.strictEqual(r.status, 500);
      assert.deepStrictEqual(r.body, { error: 'Failed to create session' });
      assert.deepStrictEqual(txFlow(), ['BEGIN', 'COMMIT', 'ROLLBACK']); // the COMMIT attempt rejected
      assert.strictEqual((await q('SELECT 1 FROM sessions WHERE id = $1', [ID('new')])).length, 0);
      await assertReleased({ count: 1 });
    });

    test('INSERT fails and ROLLBACK fails too → 500, connection destroyed, no leak', async () => {
      fault = { match: /^INSERT INTO sessions/, rollbackFails: true };
      const r = await call('post', '/api/sessions', { id: ID('new'), startedAt: new Date().toISOString() });
      assert.strictEqual(r.status, 500);
      assert.deepStrictEqual(r.body, { error: 'Failed to create session' });
      await assertReleased({ count: 1, destroyed: true });
      assert.strictEqual((await q('SELECT 1 FROM sessions WHERE id = $1', [ID('new')])).length, 0);
      // The pool still works afterwards.
      const ok = await call('post', '/api/sessions', { id: ID('new2'), startedAt: new Date().toISOString() });
      assert.strictEqual(ok.status, 200);
    });

    test('pool.connect fails → 500, nothing checked out', async () => {
      fault = { connect: true };
      const r = await call('post', '/api/sessions', { id: ID('new'), startedAt: new Date().toISOString() });
      assert.strictEqual(r.status, 500);
      assert.deepStrictEqual(r.body, { error: 'Failed to create session' });
      await assertReleased({ count: 0 });
    });

    test('409 a workout in progress: ROLLBACK (no COMMIT), released', async () => {
      const live = await mkSession('live');
      const r = await call('post', '/api/sessions', { id: ID('new'), startedAt: new Date().toISOString() });
      assert.strictEqual(r.status, 409);
      assert.deepStrictEqual(r.body, { error: 'a workout is already in progress', activeId: live });
      assert.deepStrictEqual(txFlow(), ['BEGIN', 'ROLLBACK']);
      await assertReleased({ count: 1 });
    });
  });

  // ── PATCH /api/sessions/:id/finish ──
  describe('PATCH /api/sessions/:id/finish', () => {
    const withPlanned = () =>
      mkSession('fin', {
        exercises: [
          {
            key: 'b',
            sets: [
              { key: 'b1', reps: 5, weight: 100, saved: true },
              { key: 'b2', targetReps: 5 },
            ],
          },
          { key: 'e', sets: [{ key: 'e1', targetReps: 8 }] },
        ],
      });

    test('fails after the prune (COMMIT) → whole finish rolled back, 500, released', async () => {
      const sid = await withPlanned();
      fault = { match: /^COMMIT$/ };
      const r = await call('patch', S(sid, '/finish'));
      assert.strictEqual(r.status, 500);
      assert.deepStrictEqual(r.body, { error: 'Failed to finish session' });
      assert.deepStrictEqual(txFlow(), ['BEGIN', 'COMMIT', 'ROLLBACK']);
      const [s] = await q('SELECT finished_at FROM sessions WHERE id = $1', [sid]);
      assert.strictEqual(s.finished_at, null);
      // The pruned planned rows and the emptied exercise are back.
      assert.strictEqual((await q('SELECT 1 FROM sets WHERE id = ANY($1)', [[ID('b2'), ID('e1')]])).length, 2);
      assert.strictEqual((await q('SELECT 1 FROM session_exercises WHERE id = $1', [ID('e')])).length, 1);
      await assertReleased({ count: 1 });
    });

    test('a query fails mid-way and ROLLBACK fails → 500, destroyed, nothing kept', async () => {
      const sid = await withPlanned();
      fault = { match: /^SELECT 1 FROM sets st JOIN/, rollbackFails: true };
      const r = await call('patch', S(sid, '/finish'));
      assert.strictEqual(r.status, 500);
      assert.deepStrictEqual(r.body, { error: 'Failed to finish session' });
      await assertReleased({ count: 1, destroyed: true });
      const [s] = await q('SELECT finished_at FROM sessions WHERE id = $1', [sid]);
      assert.strictEqual(s.finished_at, null);
      assert.strictEqual((await q('SELECT 1 FROM sets WHERE id = ANY($1)', [[ID('b2'), ID('e1')]])).length, 2);
    });

    test('success: COMMIT, released', async () => {
      const sid = await withPlanned();
      const r = await call('patch', S(sid, '/finish'));
      assert.strictEqual(r.status, 200);
      assert.deepStrictEqual(r.body, { ok: true });
      assert.deepStrictEqual(txFlow(), ['BEGIN', 'COMMIT']);
      await assertReleased({ count: 1 });
    });

    test('409 empty_workout: the prune is rolled back, released', async () => {
      const sid = await mkSession('empty', { exercises: [{ key: 'x', sets: [{ key: 'x1', targetReps: 5 }] }] });
      const r = await call('patch', S(sid, '/finish'));
      assert.strictEqual(r.status, 409);
      assert.deepStrictEqual(r.body, { error: 'nothing logged in this workout', code: 'empty_workout' });
      assert.deepStrictEqual(txFlow(), ['BEGIN', 'ROLLBACK']);
      assert.strictEqual((await q('SELECT 1 FROM sets WHERE id = $1', [ID('x1')])).length, 1);
      await assertReleased({ count: 1 });
    });

    test('already finished → 200 no-op; unknown → 404; both released', async () => {
      const sid = await mkSession('done', { finished: true });
      const r = await call('patch', S(sid, '/finish'));
      assert.strictEqual(r.status, 200);
      assert.deepStrictEqual(r.body, { ok: true });
      const r2 = await call('patch', S(ID('nope'), '/finish'));
      assert.strictEqual(r2.status, 404);
      assert.deepStrictEqual(r2.body, { error: 'Not found' });
      assert.deepStrictEqual(txFlow(0), ['BEGIN', 'ROLLBACK']);
      assert.deepStrictEqual(txFlow(1), ['BEGIN', 'ROLLBACK']);
      await assertReleased({ count: 2 });
    });
  });

  // ── DELETE /api/sessions/:id?discard= ──
  describe('DELETE /api/sessions/:id?discard', () => {
    test('DELETE fails → 500, session kept, released', async () => {
      const sid = await mkSession('dis');
      fault = { match: /^DELETE FROM sessions/ };
      const r = await call('delete', S(sid, '?discard=1'));
      assert.strictEqual(r.status, 500);
      assert.deepStrictEqual(r.body, { error: 'Failed to discard workout' });
      assert.strictEqual((await q('SELECT 1 FROM sessions WHERE id = $1', [sid])).length, 1);
      await assertReleased({ count: 1 });
    });

    test('COMMIT fails → the delete is rolled back', async () => {
      const sid = await mkSession('dis');
      fault = { match: /^COMMIT$/ };
      const r = await call('delete', S(sid, '?discard=1'));
      assert.strictEqual(r.status, 500);
      assert.strictEqual((await q('SELECT 1 FROM sessions WHERE id = $1', [sid])).length, 1);
      await assertReleased({ count: 1 });
    });

    test('404 / 409 already_finished / 409 has_sets / success: each released once', async () => {
      const r1 = await call('delete', S(ID('nope'), '?discard=1'));
      assert.deepStrictEqual([r1.status, r1.body], [404, { error: 'Not found' }]);
      const fin = await mkSession('fin', { finished: true });
      const r2 = await call('delete', S(fin, '?discard=1'));
      assert.deepStrictEqual(
        [r2.status, r2.body],
        [409, { error: 'this workout was already finished', code: 'already_finished' }],
      );
      const live = await mkSession('live', {
        exercises: [{ key: 'b', sets: [{ key: 'b1', reps: 5, weight: 100, saved: true }] }],
      });
      const r3 = await call('delete', S(live, '?discard=empty'));
      assert.deepStrictEqual([r3.status, r3.body], [409, { error: 'this workout has logged sets', code: 'has_sets' }]);
      const r4 = await call('delete', S(live, '?discard=1'));
      assert.deepStrictEqual([r4.status, r4.body], [200, { ok: true, planRestored: false }]);
      assert.deepStrictEqual(
        checkouts.map((_, i) => txFlow(i)),
        [
          ['BEGIN', 'ROLLBACK'],
          ['BEGIN', 'ROLLBACK'],
          ['BEGIN', 'ROLLBACK'],
          ['BEGIN', 'COMMIT'],
        ],
      );
      await assertReleased({ count: 4 });
    });
  });

  // ── POST /api/sessions/:id/exercises ──
  describe('POST /api/sessions/:id/exercises', () => {
    const twoEx = () => mkSession('add', { exercises: [{ key: 'a' }, { key: 'b' }] });

    test('anchored add fails at COMMIT → shifts and links undone, 500, released', async () => {
      const sid = await twoEx();
      fault = { match: /^COMMIT$/ };
      const r = await call('post', S(sid, '/exercises?live=1'), { id: ID('c'), name: 'Zztx C', supersetWith: ID('a') });
      assert.strictEqual(r.status, 500);
      assert.deepStrictEqual(r.body, { error: 'Failed to add exercise' });
      const rows = await q(
        'SELECT id, position, superset_id FROM session_exercises WHERE session_id = $1 ORDER BY id',
        [sid],
      );
      assert.deepStrictEqual(rows, [
        { id: ID('a'), position: 0, superset_id: null },
        { id: ID('b'), position: 1, superset_id: null },
      ]);
      await assertReleased({ count: 1 });
    });

    test('INSERT fails and ROLLBACK fails → 500, destroyed', async () => {
      const sid = await twoEx();
      fault = { match: /^\s*INSERT INTO session_exercises/, rollbackFails: true };
      const r = await call('post', S(sid, '/exercises?live=1'), { id: ID('c'), name: 'Zztx C' });
      assert.strictEqual(r.status, 500);
      assert.deepStrictEqual(r.body, { error: 'Failed to add exercise' });
      await assertReleased({ count: 1, destroyed: true });
      assert.strictEqual((await q('SELECT 1 FROM session_exercises WHERE id = $1', [ID('c')])).length, 0);
    });

    test('404 / 409 already_finished / 403 closed / replay 200 / dup 409 / anchor 404: each released once', async () => {
      const r1 = await call('post', S(ID('nope'), '/exercises?live=1'), { id: ID('c'), name: 'Zztx C' });
      assert.deepStrictEqual([r1.status, r1.body], [404, { error: 'Not found' }]);
      const fin = await mkSession('fin', { finished: true });
      const r2 = await call('post', S(fin, '/exercises?live=1'), { id: ID('c'), name: 'Zztx C' });
      assert.strictEqual(r2.status, 409);
      assert.strictEqual(r2.body.code, 'already_finished');
      await pool.query("UPDATE sessions SET finished_at = NOW() - interval '30 days' WHERE id = $1", [fin]);
      const r3 = await call('post', S(fin, '/exercises'), { id: ID('c'), name: 'Zztx C' });
      assert.strictEqual(r3.status, 403);
      assert.strictEqual(r3.body.code, 'edit_window_closed');
      const sid = await twoEx();
      const r4 = await call('post', S(sid, '/exercises?live=1'), { id: ID('a'), name: 'Zztx a' });
      assert.deepStrictEqual(
        [r4.status, r4.body],
        [200, { ok: true, id: ID('a'), name: 'Zztx a', tracks: 'reps_weight' }],
      );
      const r5 = await call('post', S(sid, '/exercises?live=1'), { id: ID('z'), name: 'Zztx b' });
      assert.strictEqual(r5.status, 409);
      const r6 = await call('post', S(sid, '/exercises?live=1'), {
        id: ID('c'),
        name: 'Zztx C',
        supersetWith: ID('q'),
      });
      assert.deepStrictEqual([r6.status, r6.body], [404, { error: 'Not found' }]);
      assert.deepStrictEqual(
        checkouts.map((_, i) => txFlow(i)),
        Array.from({ length: 6 }, () => ['BEGIN', 'ROLLBACK']),
      );
      await assertReleased({ count: 6 });
    });
  });

  // ── PUT /api/sessions/:id/exercises/order ──
  describe('PUT /api/sessions/:id/exercises/order', () => {
    test('fails after the position update → positions unchanged, 500, released', async () => {
      const sid = await mkSession('ord', { exercises: [{ key: 'a' }, { key: 'b' }] });
      fault = { match: /^COMMIT$/ };
      const r = await call('put', S(sid, '/exercises/order'), { ids: [ID('b'), ID('a')], supersets: {} });
      assert.strictEqual(r.status, 500);
      assert.deepStrictEqual(r.body, { error: 'Failed to reorder exercises' });
      const rows = await q('SELECT id FROM session_exercises WHERE session_id = $1 ORDER BY position', [sid]);
      assert.deepStrictEqual(
        rows.map((x) => x.id),
        [ID('a'), ID('b')],
      );
      await assertReleased({ count: 1 });
    });

    test('400 order_mismatch / 404 / 409 / success: each released once', async () => {
      const sid = await mkSession('ord', { exercises: [{ key: 'a' }, { key: 'b' }] });
      const r1 = await call('put', S(sid, '/exercises/order'), { ids: [ID('a')] });
      assert.deepStrictEqual(r1.status, 400);
      assert.strictEqual(r1.body.code, 'order_mismatch');
      const r2 = await call('put', S(ID('nope'), '/exercises/order'), { ids: [ID('a')] });
      assert.strictEqual(r2.status, 404);
      const fin = await mkSession('fin', { finished: true });
      const r3 = await call('put', S(fin, '/exercises/order'), { ids: [ID('a')] });
      assert.strictEqual(r3.status, 409);
      const r4 = await call('put', S(sid, '/exercises/order'), { ids: [ID('b'), ID('a')] });
      assert.deepStrictEqual([r4.status, r4.body], [200, { ok: true }]);
      assert.deepStrictEqual(
        checkouts.map((_, i) => txFlow(i)),
        [
          ['BEGIN', 'ROLLBACK'],
          ['BEGIN', 'ROLLBACK'],
          ['BEGIN', 'ROLLBACK'],
          ['BEGIN', 'COMMIT'],
        ],
      );
      await assertReleased({ count: 4 });
    });
  });

  // ── POST /api/sessions/:id/exercises/:exId/swap ──
  describe('POST .../exercises/:exId/swap', () => {
    test('fails after the rename → name unchanged, 500, released', async () => {
      const sid = await mkSession('sw', { exercises: [{ key: 'a', sets: [{ key: 'a1', targetReps: 5 }] }] });
      fault = { match: /^COMMIT$/ };
      const r = await call('post', S(sid, `/exercises/${ID('a')}/swap`), { name: 'Zztx Other' });
      assert.strictEqual(r.status, 500);
      assert.deepStrictEqual(r.body, { error: 'Failed to swap exercise' });
      const [row] = await q('SELECT name FROM session_exercises WHERE id = $1', [ID('a')]);
      assert.strictEqual(row.name, 'Zztx a');
      await assertReleased({ count: 1 });
    });

    test('400 same exercise / 404 / 409 / success: each released once', async () => {
      const sid = await mkSession('sw', { exercises: [{ key: 'a' }] });
      const r1 = await call('post', S(sid, `/exercises/${ID('a')}/swap`), { name: 'Zztx a' });
      assert.deepStrictEqual([r1.status, r1.body], [400, { error: 'pick a different exercise to swap to' }]);
      const r2 = await call('post', S(sid, `/exercises/${ID('q')}/swap`), { name: 'Zztx Other' });
      assert.deepStrictEqual([r2.status, r2.body], [404, { error: 'Not found' }]);
      const fin = await mkSession('fin', { finished: true });
      const r3 = await call('post', S(fin, `/exercises/${ID('a')}/swap`), { name: 'Zztx Other' });
      assert.strictEqual(r3.status, 409);
      const r4 = await call('post', S(sid, `/exercises/${ID('a')}/swap`), { name: 'Zztx Other' });
      assert.strictEqual(r4.status, 200);
      assert.strictEqual(r4.body.mode, 'renamed');
      assert.deepStrictEqual(
        checkouts.map((_, i) => txFlow(i)),
        [
          ['BEGIN', 'ROLLBACK'],
          ['BEGIN', 'ROLLBACK'],
          ['BEGIN', 'ROLLBACK'],
          ['BEGIN', 'COMMIT'],
        ],
      );
      await assertReleased({ count: 4 });
    });
  });

  // ── POST .../sets with parentSetId (add a drop) ──
  describe('POST .../sets (drop)', () => {
    const withSet = () =>
      mkSession('dr', { exercises: [{ key: 'a', sets: [{ key: 'a1', reps: 5, weight: 100, saved: true }] }] });
    const addDrop = (sid, id, parent = 'a1') =>
      call('post', S(sid, `/exercises/${ID('a')}/sets?live=1`), { id: ID(id), parentSetId: ID(parent) });

    test('COMMIT fails → no drop, 500, released', async () => {
      const sid = await withSet();
      fault = { match: /^COMMIT$/ };
      const r = await addDrop(sid, 'd1');
      assert.strictEqual(r.status, 500);
      assert.deepStrictEqual(r.body, { error: 'Failed to add drop' });
      assert.strictEqual((await q('SELECT 1 FROM sets WHERE id = $1', [ID('d1')])).length, 0);
      await assertReleased({ count: 1 });
    });

    test('a unique clash (23505) → 409 drop_conflict after ROLLBACK, released', async () => {
      const sid = await withSet();
      fault = { match: /^\s*INSERT INTO sets/, err: Object.assign(new Error('dup (injected)'), { code: '23505' }) };
      const r = await addDrop(sid, 'd1');
      assert.deepStrictEqual(
        [r.status, r.body],
        [409, { error: 'that drop clashed with another change — reload and try again', code: 'drop_conflict' }],
      );
      assert.deepStrictEqual(txFlow(), ['BEGIN', 'ROLLBACK']);
      await assertReleased({ count: 1 });
    });

    test('INSERT fails and ROLLBACK fails → 500, destroyed', async () => {
      const sid = await withSet();
      fault = { match: /^\s*INSERT INTO sets/, rollbackFails: true };
      const r = await addDrop(sid, 'd1');
      assert.strictEqual(r.status, 500);
      assert.deepStrictEqual(r.body, { error: 'Failed to add drop' });
      await assertReleased({ count: 1, destroyed: true });
    });

    test('success / replay / unknown parent / drop of a drop: each released once', async () => {
      const sid = await withSet();
      const r1 = await addDrop(sid, 'd1');
      assert.deepStrictEqual([r1.status, r1.body], [200, { ok: true, id: ID('d1'), dropIndex: 1 }]);
      const r2 = await addDrop(sid, 'd1');
      assert.deepStrictEqual([r2.status, r2.body], [200, { ok: true, id: ID('d1'), dropIndex: 1 }]);
      const r3 = await addDrop(sid, 'd2', 'zz');
      assert.strictEqual(r3.status, 404);
      const r4 = await addDrop(sid, 'd3', 'd1');
      assert.deepStrictEqual(
        [r4.status, r4.body],
        [400, { error: "a drop can't have drops of its own", code: 'drop_of_drop' }],
      );
      assert.deepStrictEqual(
        checkouts.map((_, i) => txFlow(i)),
        [
          ['BEGIN', 'COMMIT'],
          ['BEGIN', 'ROLLBACK'],
          ['BEGIN', 'ROLLBACK'],
          ['BEGIN', 'ROLLBACK'],
        ],
      );
      await assertReleased({ count: 4 });
    });
  });

  // ── plans.js ──
  describe('plans.js', () => {
    const PLAN = {
      kind: 'plan',
      name: 'Zztx plan',
      plannedFor: '2099-06-01',
      exercises: [{ name: 'Zztx P', sets: 2, reps: 5 }],
    };

    test('POST /api/plans: COMMIT fails → no plan, 500, released', async () => {
      fault = { match: /^COMMIT$/ };
      const r = await call('post', '/api/plans', PLAN);
      assert.deepStrictEqual([r.status, r.body], [500, { error: 'Failed to save plan' }]);
      assert.strictEqual((await q('SELECT 1 FROM plans WHERE user_id = $1', [U.ann.id])).length, 0);
      assert.deepStrictEqual(txFlow(), ['BEGIN', 'COMMIT', 'ROLLBACK']);
      await assertReleased({ count: 1 });
    });

    test('PUT /api/plans/:id: fails after the delete → plan unchanged; ROLLBACK failing destroys', async () => {
      const made = await call('post', '/api/plans', PLAN);
      assert.strictEqual(made.status, 200);
      checkouts = [];
      fault = { match: /^COMMIT$/, rollbackFails: true };
      const r = await call('put', `/api/plans/${made.body.id}`, {
        ...PLAN,
        name: 'Zztx renamed',
        exercises: [
          { name: 'Zztx Q', sets: 1, reps: 1 },
          { name: 'Zztx R', sets: 1, reps: 1 },
        ],
      });
      assert.deepStrictEqual([r.status, r.body], [500, { error: 'Failed to save plan' }]);
      await assertReleased({ count: 1, destroyed: true });
      const [p] = await q('SELECT name FROM plans WHERE id = $1', [made.body.id]);
      assert.strictEqual(p.name, 'Zztx plan');
      assert.strictEqual((await q('SELECT 1 FROM plan_exercises WHERE plan_id = $1', [made.body.id])).length, 1);
    });

    test('POST /api/plans/:id/start: COMMIT fails → no session, plan not used, 500; 409 commits', async () => {
      const made = await call('post', '/api/plans', PLAN);
      checkouts = [];
      fault = { match: /^COMMIT$/ };
      const r = await call('post', `/api/plans/${made.body.id}/start`);
      assert.deepStrictEqual([r.status, r.body], [500, { error: 'Failed to start plan' }]);
      assert.strictEqual((await q('SELECT 1 FROM sessions WHERE user_id = $1', [U.ann.id])).length, 0);
      const [p] = await q('SELECT started_session_id FROM plans WHERE id = $1', [made.body.id]);
      assert.strictEqual(p.started_session_id, null);
      await assertReleased({ count: 1 });
      // 409 (workout in progress) returns a value from the callback: COMMIT, not ROLLBACK.
      fault = null;
      checkouts = [];
      await mkSession('live');
      const r2 = await call('post', `/api/plans/${made.body.id}/start`);
      assert.strictEqual(r2.status, 409);
      assert.deepStrictEqual(txFlow(), ['BEGIN', 'COMMIT']);
      await assertReleased({ count: 1 });
    });
  });
});
