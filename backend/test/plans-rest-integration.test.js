// Integration tests for a plan exercise's optional rest (plan_exercises.rest_seconds,
// migrations/2026-12-29-plan-rest.sql) against the REAL test DB.
// Throwaway users have the prefix "zzpr_" and are deleted afterwards.
// Safety: only run when DATABASE_URL names a *_test database (never prod).
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const dbName = (() => {
  try {
    return new URL(process.env.DATABASE_URL).pathname.slice(1);
  } catch {
    return '';
  }
})();
const skip = /_test$/.test(dbName) ? false : `DATABASE_URL is not a *_test database (got "${dbName}")`;

const request = require('supertest');
const pool = require('../src/db/pool');
const app = require('../src/app');
const { signToken } = require('../src/auth/tokens');
const { parsePlan, MIN_REST, MAX_REST } = require('../src/validation/plan');

const tag = Math.random().toString(36).slice(2, 8);
const names = { ann: `zzpr_ann_${tag}`, ben: `zzpr_ben_${tag}` };
const U = {};
const auth = (who) => ({ Authorization: `Bearer ${U[who].token}` });
const get = (who, url) => request(app).get(url).set(auth(who));
const post = (who, url, body) => request(app).post(url).set(auth(who)).send(body);
const put = (who, url, body) => request(app).put(url).set(auth(who)).send(body);
const del = (who, url) => request(app).delete(url).set(auth(who));

async function tomorrow() {
  const { TIMEZONE } = require('../src/leaderboard/points');
  const r = await pool.query(`SELECT to_char((NOW() AT TIME ZONE $1)::date + 1, 'YYYY-MM-DD') AS d`, [TIMEZONE]);
  return r.rows[0].d;
}

describe('plan rest field (integration, real test DB)', { skip }, () => {
  before(async () => {
    await pool.query("DELETE FROM users WHERE username LIKE 'zzpr\\_%'");
    for (const k of Object.keys(names)) {
      const r = await pool.query("INSERT INTO users (username, password_hash) VALUES ($1, 'x') RETURNING id", [
        names[k],
      ]);
      U[k] = { id: r.rows[0].id, token: signToken({ userId: r.rows[0].id, username: names[k] }) };
    }
    await pool.query(
      "INSERT INTO friendships (requester_id, addressee_id, status, accepted_at) VALUES ($1, $2, 'accepted', NOW())",
      [U.ann.id, U.ben.id],
    );
  });

  after(async () => {
    await pool.query('DELETE FROM users WHERE id = ANY($1)', [Object.values(U).map((u) => u.id)]);
    await pool.end();
  });

  test('validation: optional whole seconds 5–600; absent when not set', () => {
    const ex = (e) => ({ kind: 'routine', name: 'R', exercises: [{ name: 'Squat', sets: 3, reps: 5, ...e }] });
    assert.deepStrictEqual([MIN_REST, MAX_REST], [5, 600]);
    assert.strictEqual(parsePlan(ex({ rest: 90 })).plan.exercises[0].rest, 90);
    assert.strictEqual(parsePlan(ex({ rest: '120' })).plan.exercises[0].rest, 120, 'a digit string');
    assert.strictEqual(parsePlan(ex({ rest: 5 })).plan.exercises[0].rest, 5);
    assert.strictEqual(parsePlan(ex({ rest: 600 })).plan.exercises[0].rest, 600);
    for (const v of [undefined, null, '', '  ']) {
      assert.ok(!('rest' in parsePlan(ex({ rest: v })).plan.exercises[0]), JSON.stringify(v));
    }
    for (const bad of [4, 0, -5, 601, 90.5, '1:30', 'abc', true, [90], { s: 90 }]) {
      const out = parsePlan(ex({ rest: bad }));
      assert.ok(out.error && /rest/.test(out.error), JSON.stringify(bad));
    }
    // timed and cardio rows keep it too
    assert.strictEqual(parsePlan(ex({ reps: undefined, duration: 30, rest: 60 })).plan.exercises[0].rest, 60);
    assert.strictEqual(
      parsePlan(ex({ reps: undefined, sets: undefined, intervals: [{ duration: 300 }], rest: 60 })).plan.exercises[0]
        .rest,
      60,
    );
  });

  test('create, read, update and clear a rest; the API refuses bad values', async () => {
    const day = await tomorrow();
    const c = await post('ann', '/api/plans', {
      kind: 'plan',
      plannedFor: day,
      exercises: [
        { name: 'Bench Press', sets: 3, reps: 8, rest: 120 },
        { name: 'Squat', sets: 3, reps: 5 },
      ],
    });
    assert.strictEqual(c.status, 200, JSON.stringify(c.body));
    assert.strictEqual(c.body.exercises[0].rest, 120);
    assert.ok(!('rest' in c.body.exercises[1]), 'not set: no key');
    const db = await pool.query('SELECT name, rest_seconds FROM plan_exercises WHERE plan_id = $1 ORDER BY position', [
      c.body.id,
    ]);
    assert.deepStrictEqual(
      db.rows.map((r) => r.rest_seconds),
      [120, null],
    );

    const read = await get('ann', `/api/plans/${c.body.id}`);
    assert.strictEqual(read.body.exercises[0].rest, 120);
    const list = await get('ann', '/api/plans');
    assert.strictEqual(list.body.plans.find((p) => p.id === c.body.id).exercises[0].rest, 120);

    const u = await put('ann', `/api/plans/${c.body.id}`, {
      plannedFor: day,
      exercises: [
        { name: 'Bench Press', sets: 3, reps: 8 },
        { name: 'Squat', sets: 3, reps: 5, rest: 180 },
      ],
    });
    assert.strictEqual(u.status, 200, JSON.stringify(u.body));
    assert.ok(!('rest' in u.body.exercises[0]), 'cleared');
    assert.strictEqual(u.body.exercises[1].rest, 180);

    for (const bad of [4, 601, '1:30']) {
      const r = await put('ann', `/api/plans/${c.body.id}`, {
        plannedFor: day,
        exercises: [{ name: 'Squat', sets: 3, reps: 5, rest: bad }],
      });
      assert.strictEqual(r.status, 400, JSON.stringify(bad));
      assert.match(r.body.error, /rest/);
    }
    // nothing changed by the refused writes
    assert.strictEqual((await get('ann', `/api/plans/${c.body.id}`)).body.exercises[1].rest, 180);
    await del('ann', `/api/plans/${c.body.id}`);
  });

  test('the DB refuses an out-of-range rest even without the API', async () => {
    const p = await pool.query(
      "INSERT INTO plans (user_id, kind, name) VALUES ($1, 'routine', 'db check') RETURNING id",
      [U.ann.id],
    );
    await assert.rejects(
      pool.query(
        "INSERT INTO plan_exercises (plan_id, position, name, target_sets, target_reps, rest_seconds) VALUES ($1, 0, 'Squat', 3, 5, 9999)",
        [p.rows[0].id],
      ),
      /rest_seconds/,
    );
    await pool.query('DELETE FROM plans WHERE id = $1', [p.rows[0].id]);
  });

  test('superset members, routines and friends see the rest; starting still works', async () => {
    const r = await post('ann', '/api/plans', {
      kind: 'routine',
      name: 'Push',
      exercises: [
        { name: 'Dips', sets: 3, reps: 10, superset: 1, rest: 90 },
        { name: 'Push-Up', sets: 3, reps: 15, superset: 1, rest: 90 },
      ],
    });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(
      r.body.exercises.map((e) => [e.superset, e.rest]),
      [
        [1, 90],
        [1, 90],
      ],
    );
    const s = await post('ann', `/api/plans/${r.body.id}/start`);
    assert.strictEqual(s.status, 200, JSON.stringify(s.body));
    assert.strictEqual(s.body.exercises.length, 2);
    await del('ann', `/api/sessions/${s.body.id}?discard=1`);

    const day = await tomorrow();
    const p = await post('ann', '/api/plans', {
      kind: 'plan',
      plannedFor: day,
      exercises: [{ name: 'Bench Press', sets: 3, reps: 8, rest: 150 }],
    });
    const feed = await get('ben', '/api/feed/planned');
    assert.strictEqual(feed.status, 200);
    const item = (feed.body.items || feed.body).find((x) => x.id === p.body.id);
    assert.ok(item, 'friend sees the plan');
    assert.strictEqual(item.exercises[0].rest, 150);
    await del('ann', `/api/plans/${p.body.id}`);
    await del('ann', `/api/plans/${r.body.id}`);
  });
});
