// Timed sets, review round 1 regressions (real test DB):
//  - a library type change follows only the CALLER's own live workout, and
//    converts planned targets so no row keeps a target of the wrong kind;
//  - finish fills / prunes by kind: a timed exercise never stores reps, a reps
//    one never a time (the reviewer's repro included);
//  - an older reps plan row for an exercise that now tracks time shows no
//    target ("3 sets") and starts timed with no target time, weight kept;
//  - a time-only exercise takes no target weight.
// Throwaway users "zztr_*" and library rows "Zztr_*" are removed afterwards.
// Safety: only runs when DATABASE_URL points at a *_test database.
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert');

const { skip, makeUser } = require('./helpers/db');

const request = require('supertest');
const pool = require('../src/db/pool');
const app = require('../src/app');

const tag = Math.random().toString(36).slice(2, 8);
const L = (s) => `Zztr_${tag} ${s}`;
const U = {};
const H = (who) => ({ Authorization: `Bearer ${U[who].token}` });
const get = (who, url) => request(app).get(url).set(H(who));
const post = (who, url, body) =>
  request(app)
    .post(url)
    .set(H(who))
    .send(body || {});
const patch = (who, url, body) =>
  request(app)
    .patch(url)
    .set(H(who))
    .send(body || {});
const del = (who, url) => request(app).delete(url).set(H(who));
const lib = (name) => '/api/exercises/' + encodeURIComponent(name);

describe('timed sets: review round 1 (integration, real test DB)', { skip }, () => {
  before(async () => {
    await pool.query("DELETE FROM exercises WHERE name ILIKE 'zztr\\_%'");
    await pool.query("DELETE FROM users WHERE username LIKE 'zztr\\_%'");
    for (const k of ['ann', 'ben']) {
      const name = `zztr_${k}_${tag}`;
      U[k] = await makeUser(name);
    }
    await pool.query(
      "INSERT INTO friendships (requester_id, addressee_id, status, accepted_at) VALUES ($1, $2, 'accepted', NOW())",
      [U.ann.id, U.ben.id],
    );
  });
  after(async () => {
    await pool.query('DELETE FROM users WHERE id = ANY($1)', [Object.values(U).map((u) => u.id)]);
    await pool.query("DELETE FROM exercises WHERE name ILIKE 'zztr\\_%'");
    await pool.end();
  });

  const active = async (who) => (await get(who, '/api/sessions/active')).body;
  const exOf = async (who, name) => (await active(who)).exercises.find((e) => e.name === name);
  const discard = async (who) => {
    const a = await active(who);
    if (a) await del(who, `/api/sessions/${a.id}?discard=1`);
  };
  const today = async () =>
    (await pool.query("SELECT to_char(NOW() AT TIME ZONE 'America/New_York', 'YYYY-MM-DD') AS d")).rows[0].d;
  async function startPlan(who, exercises) {
    const p = await post(who, '/api/plans', {
      kind: 'routine',
      name: 'r' + Math.random().toString(36).slice(2, 6),
      exercises,
    });
    assert.strictEqual(p.status, 200, JSON.stringify(p.body));
    const s = await post(who, `/api/plans/${p.body.id}/start`);
    assert.strictEqual(s.status, 200, JSON.stringify(s.body));
    return { planId: p.body.id, session: s.body };
  }

  test("another user's type change never touches my live workout; my own change follows it", async () => {
    const NAME = (await post('ann', '/api/exercises', { name: L('follow') })).body.name;
    const { planId } = await startPlan('ann', [{ name: NAME, sets: 2, reps: 8, weight: 20 }]);
    try {
      // ben flips the shared library: ann's live workout is left exactly as it is
      assert.strictEqual((await patch('ben', lib(NAME), { tracks: 'time_weight' })).status, 200);
      let ex = await exOf('ann', NAME);
      assert.strictEqual(ex.tracks, 'reps_weight');
      assert.deepStrictEqual(
        ex.sets.map((s) => [s.targetReps, s.targetDuration, s.targetWeight]),
        [
          [8, null, 20],
          [8, null, 20],
        ],
      );

      // ann's own change follows: reps → time drops target_reps (no time is invented), keeps the weight
      await patch('ann', lib(NAME), { tracks: 'reps_weight' });
      await patch('ann', lib(NAME), { tracks: 'time_weight' });
      ex = await exOf('ann', NAME);
      assert.strictEqual(ex.tracks, 'time_weight');
      assert.deepStrictEqual(
        ex.sets.map((s) => [s.targetReps, s.targetDuration, s.targetWeight]),
        [
          [null, null, 20],
          [null, null, 20],
        ],
      );

      // time → time only: weights go (it logs none)
      await patch('ann', `/api/sessions/${(await active('ann')).id}/exercises/${ex.id}/sets/${ex.sets[0].id}?live=1`, {
        weight: 30,
      });
      await patch('ann', lib(NAME), { tracks: 'time' });
      ex = await exOf('ann', NAME);
      assert.strictEqual(ex.tracks, 'time');
      assert.deepStrictEqual(
        ex.sets.map((s) => [s.weight, s.targetWeight]),
        [
          [null, null],
          [null, null],
        ],
      );
    } finally {
      await discard('ann');
      await del('ann', `/api/plans/${planId}`);
    }
  });

  test('time → reps on my live workout drops target_duration', async () => {
    const NAME = (await post('ann', '/api/exercises', { name: L('hold it'), tracks: 'time_weight' })).body.name;
    const { planId } = await startPlan('ann', [{ name: NAME, sets: 1, duration: 30, weight: 10 }]);
    try {
      let ex = await exOf('ann', NAME);
      assert.deepStrictEqual([ex.tracks, ex.sets[0].targetDuration], ['time_weight', 30]);
      await patch('ann', lib(NAME), { tracks: 'reps_weight' });
      ex = await exOf('ann', NAME);
      assert.strictEqual(ex.tracks, 'reps_weight');
      assert.deepStrictEqual(
        [ex.sets[0].targetDuration, ex.sets[0].targetReps, ex.sets[0].targetWeight],
        [null, null, 10],
      );
    } finally {
      await discard('ann');
      await del('ann', `/api/plans/${planId}`);
    }
  });

  test("reviewer's repro: reps plan row started, another user flips the type, weight only + finish", async () => {
    const NAME = (await post('ann', '/api/exercises', { name: L('plankish') })).body.name;
    const { planId } = await startPlan('ann', [
      { name: NAME, sets: 2, reps: 1 },
      { name: 'Bench Press', sets: 1, reps: 5 },
    ]);
    try {
      await patch('ben', lib(NAME), { tracks: 'time_weight' });
      const act = await active('ann');
      const ex = act.exercises.find((e) => e.name === NAME);
      assert.strictEqual(ex.tracks, 'reps_weight', "ben's change didn't reach ann's workout");
      // ann's client (still reps) sends weight only on set 1
      assert.strictEqual(
        (await patch('ann', `/api/sessions/${act.id}/exercises/${ex.id}/sets/${ex.sets[0].id}?live=1`, { weight: 25 }))
          .status,
        200,
      );
      const bp = act.exercises.find((e) => e.name === 'Bench Press');
      await patch('ann', `/api/sessions/${act.id}/exercises/${bp.id}/sets/${bp.sets[0].id}?live=1`, {
        reps: 5,
        weight: 100,
      });
      assert.strictEqual((await patch('ann', `/api/sessions/${act.id}/finish`)).status, 200);
      const rows = (
        await pool.query(
          `SELECT se.tracks, st.reps, st.weight::float, st.duration_sec, st.target_reps, st.target_duration
           FROM sets st JOIN session_exercises se ON se.id = st.session_exercise_id WHERE se.id = $1`,
          [ex.id],
        )
      ).rows;
      assert.deepStrictEqual(
        rows,
        [{ tracks: 'reps_weight', reps: 1, weight: 25, duration_sec: null, target_reps: 1, target_duration: null }],
        'a reps exercise: reps filled from its target, the untouched row pruned',
      );
      const bad = await pool.query(
        `SELECT count(*)::int AS n FROM sets st JOIN session_exercises se ON se.id = st.session_exercise_id
          WHERE se.session_id = $1 AND ((se.tracks IN ('time', 'time_weight') AND st.reps IS NOT NULL)
             OR (COALESCE(se.tracks, 'reps_weight') = 'reps_weight' AND st.duration_sec IS NOT NULL))`,
        [act.id],
      );
      assert.strictEqual(bad.rows[0].n, 0);
    } finally {
      await del('ann', `/api/plans/${planId}`);
    }
  });

  test('finish by kind: a timed exercise never stores reps, a reps one never a time', async () => {
    const T = (await post('ann', '/api/exercises', { name: L('timed'), tracks: 'time_weight' })).body.name;
    const R = (await post('ann', '/api/exercises', { name: L('reps') })).body.name;
    const sid = `_zztr_${tag}_fin`;
    await post('ann', '/api/sessions', { id: sid, startedAt: new Date().toISOString() });
    const add = (id, name) => post('ann', `/api/sessions/${sid}/exercises?live=1`, { id, name });
    await add(sid + 't', T);
    await add(sid + 'r', R);
    // Rows the API can't write (wrong-kind values from old data / a type change), put in directly:
    await pool.query(
      `INSERT INTO sets (id, session_exercise_id, position, reps, target_reps, weight) VALUES
      ($1, $2, 0, 8, 8, 20),        -- timed exercise, reps + weight, no time  → pruned (reps don't count)
      ($3, $2, 1, NULL, 5, 15),     -- timed, only a reps target + weight      → pruned, never filled with reps
      ($4, $2, 2, 3, NULL, NULL)`, // timed, reps + a time below              → kept, reps dropped
      [sid + 't1', sid + 't', sid + 't2', sid + 't3'],
    );
    await pool.query('UPDATE sets SET duration_sec = 40 WHERE id = $1', [sid + 't3']);
    await pool.query(
      `INSERT INTO sets (id, session_exercise_id, position, reps, weight, duration_sec, target_duration) VALUES
      ($1, $2, 0, 6, 100, 30, 30),  -- reps exercise with a stray time → kept, time dropped
      ($3, $2, 1, NULL, NULL, 45, 45)`, // reps exercise, only a time → pruned, never filled
      [sid + 'r1', sid + 'r', sid + 'r2'],
    );
    assert.strictEqual((await patch('ann', `/api/sessions/${sid}/finish`)).status, 200);
    const rows = (
      await pool.query(
        `SELECT st.id, st.reps, st.weight::float, st.duration_sec, st.target_reps, st.target_duration
         FROM sets st JOIN session_exercises se ON se.id = st.session_exercise_id WHERE se.session_id = $1 ORDER BY st.id`,
        [sid],
      )
    ).rows;
    assert.deepStrictEqual(rows, [
      { id: sid + 'r1', reps: 6, weight: 100, duration_sec: null, target_reps: null, target_duration: null },
      { id: sid + 't3', reps: null, weight: null, duration_sec: 40, target_reps: null, target_duration: null },
    ]);
  });

  test('a timed-only workout with stray reps is still "empty" if it has no time', async () => {
    const T = (await post('ann', '/api/exercises', { name: L('only time'), tracks: 'time' })).body.name;
    const sid = `_zztr_${tag}_empty`;
    await post('ann', '/api/sessions', { id: sid, startedAt: new Date().toISOString() });
    await post('ann', `/api/sessions/${sid}/exercises?live=1`, { id: sid + 'x', name: T });
    await pool.query('INSERT INTO sets (id, session_exercise_id, reps) VALUES ($1, $2, 10)', [sid + 'x1', sid + 'x']);
    const r = await patch('ann', `/api/sessions/${sid}/finish`);
    assert.strictEqual(r.status, 409);
    assert.strictEqual(r.body.code, 'empty_workout');
    assert.strictEqual(
      (await del('ann', `/api/sessions/${sid}?discard=empty`)).status,
      200,
      'nothing logged: discardable',
    );
  });

  test('an older reps plan row on an exercise that now tracks time: "3 sets", starts timed with no target time', async () => {
    const NAME = (await post('ann', '/api/exercises', { name: L('old plank') })).body.name;
    const p = await post('ann', '/api/plans', {
      kind: 'plan',
      plannedFor: await today(),
      name: 'Back and Bi',
      exercises: [
        { name: NAME, sets: 3, reps: 1, weight: 10 },
        { name: 'Bench Press', sets: 3, reps: 8 },
      ],
    });
    assert.strictEqual(p.status, 200);
    assert.deepStrictEqual(
      p.body.exercises[0],
      { name: NAME, sets: 3, reps: 1, weight: 10 },
      'reps exercise: as saved',
    );
    await patch('ben', lib(NAME), { tracks: 'time_weight' }); // the migration, in effect
    try {
      const mine = (await get('ann', `/api/plans/${p.body.id}`)).body;
      assert.deepStrictEqual(mine.exercises[0], { name: NAME, sets: 3, reps: null, weight: 10 }, 'no usable target');
      assert.deepStrictEqual(mine.exercises[1], { name: 'Bench Press', sets: 3, reps: 8, weight: null });
      const friend = (await get('ben', `/api/friends/${encodeURIComponent(`zztr_ann_${tag}`)}/plans`)).body.items.find(
        (x) => x.id === p.body.id,
      );
      assert.deepStrictEqual(friend.exercises[0], { name: NAME, sets: 3, reps: null, weight: 10 });
      const s = await post('ann', `/api/plans/${p.body.id}/start`);
      assert.strictEqual(s.status, 200);
      const ex = s.body.exercises[0];
      assert.strictEqual(ex.tracks, 'time_weight');
      assert.deepStrictEqual(
        ex.sets.map((x) => [x.targetReps, x.targetDuration, x.targetWeight]),
        [
          [null, null, 10],
          [null, null, 10],
          [null, null, 10],
        ],
      );
      // weight only + finish: no time, so not a set
      await patch('ann', `/api/sessions/${s.body.id}/exercises/${ex.id}/sets/${ex.sets[0].id}?live=1`, {
        duration: 30,
      });
      await patch('ann', `/api/sessions/${s.body.id}/exercises/${ex.id}/sets/${ex.sets[1].id}?live=1`, { weight: 10 });
      assert.strictEqual((await patch('ann', `/api/sessions/${s.body.id}/finish`)).status, 200);
      const done = (await get('ann', `/api/sessions/${s.body.id}`)).body.exercises.find((e) => e.name === NAME);
      assert.deepStrictEqual(
        done.sets.map((x) => [x.duration, x.reps]),
        [[30, null]],
      );
    } finally {
      await patch('ann', lib(NAME), { tracks: null });
    }
  });

  test('a time-only exercise takes no target weight', async () => {
    const NAME = (await post('ann', '/api/exercises', { name: L('side'), tracks: 'time' })).body.name;
    const sid = `_zztr_${tag}_tw`;
    await post('ann', '/api/sessions', { id: sid, startedAt: new Date().toISOString() });
    await post('ann', `/api/sessions/${sid}/exercises?live=1`, { id: sid + 'x', name: NAME });
    const set = (body) => post('ann', `/api/sessions/${sid}/exercises/${sid}x/sets?live=1`, body);
    const r = await set({ id: sid + '1', targetDuration: 30, targetWeight: 10 });
    assert.strictEqual(r.status, 400);
    assert.strictEqual(r.body.code, 'wrong_field');
    assert.strictEqual((await set({ id: sid + '2', targetDuration: 30 })).status, 200);
    await del('ann', `/api/sessions/${sid}?discard=1`);
  });
});
