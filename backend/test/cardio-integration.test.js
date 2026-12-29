// Cardio (Update 04) against the REAL test database:
//  - the migration, run on TEMP tables that shadow the real ones inside a
//    transaction that is rolled back: idempotent, widens the group / tracks
//    CHECKs once, moves the library's Elliptical to cardio and leaves logged
//    rows (session_exercises) and other exercises alone.
//  - validation: distance / incline bounds, units, plan intervals.
//  - library: cardio + unit, list, change; a unit / type change follows only
//    the CALLER's own live workout (never another user's).
//  - a workout: unit copied on add, time / distance / incline saved, time
//    required (time-only is fine), fields only for cardio, finish fills from
//    targets, swaps clear what the new exercise can't hold, a finished set's
//    distance can be cleared but its time can't.
//  - plans: intervals stored and shown, starting one makes a planned row per
//    interval; a cardio + cardio superset starts linked.
//  - the leaderboard never counts cardio as a lift.
// Throwaway users "zzcv_*" and library rows "Zzcv_*" are removed afterwards.
// Safety: only runs when DATABASE_URL points at a *_test database.
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { skip, makeUser } = require('./helpers/db');

const request = require('supertest');
const pool = require('../src/db/pool');
const app = require('../src/app');
const { parseSetFields } = require('../src/validation/setFields');
const { parsePlan } = require('../src/validation/plan');
const { fieldsOf, isTimed, isCardio, parseUnit, unitOf, parseTracks } = require('../src/validation/tracking');
const { parseMuscleGroup } = require('../src/validation/muscleGroup');

const migration = fs.readFileSync(path.resolve(__dirname, '../migrations/2026-12-11-cardio.sql'), 'utf8');
const tag = Math.random().toString(36).slice(2, 8);
const L = (s) => `Zzcv_${tag} ${s}`;
const U = {};
const ID = (s) => `_zzcv_${tag}_${s}`;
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
const put = (who, url, body) =>
  request(app)
    .put(url)
    .set(H(who))
    .send(body || {});
const del = (who, url) => request(app).delete(url).set(H(who));
const cleanupLib = () => pool.query("DELETE FROM exercises WHERE name ILIKE 'zzcv\\_%'");

test('tracking: cardio logs time + distance + incline; units', () => {
  assert.deepStrictEqual(fieldsOf('cardio'), ['duration', 'distance', 'incline']);
  assert.ok(isTimed('cardio') && isCardio('cardio') && !isCardio('time') && !isCardio(null));
  assert.deepStrictEqual(parseTracks('Cardio'), { tracks: 'cardio' });
  assert.deepStrictEqual(parseMuscleGroup('cardio'), { group: 'cardio' });
  assert.deepStrictEqual(parseUnit(' M '), { unit: 'm' });
  assert.deepStrictEqual(parseUnit(null), { unit: null });
  assert.deepStrictEqual(parseUnit(undefined), { unit: undefined });
  for (const bad of ['mph', 'miles', '', 5]) assert.ok(parseUnit(bad).error, JSON.stringify(bad));
  assert.strictEqual(unitOf(null), 'mi');
});

test('validation: distance 0..99999.99 (2 dp), incline 0..40 (1 dp)', () => {
  assert.deepStrictEqual(parseSetFields({ distance: '1.234', incline: '8.25' }), {
    fields: { distance: 1.23, incline: 8.3 },
  });
  assert.deepStrictEqual(parseSetFields({ distance: 4000, incline: 0 }), { fields: { distance: 4000, incline: 0 } });
  assert.deepStrictEqual(parseSetFields({ distance: null, incline: '' }), {
    fields: { distance: null, incline: null },
  });
  for (const bad of [-1, 100000, 'abc', '1e3'])
    assert.match(parseSetFields({ distance: bad }).error || '', /distance/, String(bad));
  for (const bad of [-1, 40.5, 'x']) assert.match(parseSetFields({ incline: bad }).error || '', /incline/, String(bad));
});

test('plan validation: cardio intervals (time required, distance / incline optional)', () => {
  const base = (e) => ({ kind: 'routine', name: 'Cardio', exercises: [{ name: 'Treadmill', ...e }] });
  const ok = parsePlan(
    base({
      sets: 9,
      intervals: [
        { duration: 300, distance: '0.25', incline: 0 },
        { duration: 1200, incline: 8 },
      ],
    }),
  );
  assert.deepStrictEqual(ok.plan.exercises[0], {
    name: 'Treadmill',
    sets: 2,
    reps: null,
    duration: 300,
    weight: null,
    intervals: [
      { duration: 300, distance: 0.25, incline: 0 },
      { duration: 1200, distance: null, incline: 8 },
    ],
  });
  assert.match(parsePlan(base({ intervals: [] })).error, /intervals/);
  assert.match(parsePlan(base({ intervals: [{ distance: 1 }] })).error, /time/);
  assert.match(parsePlan(base({ intervals: [{ duration: 60, distance: 0 }] })).error, /distance/);
  assert.match(parsePlan(base({ intervals: [{ duration: 60, incline: 41 }] })).error, /incline/);
  assert.match(parsePlan(base({ intervals: [{ duration: 60 }], reps: 8 })).error, /not both/);
  assert.match(parsePlan(base({ intervals: Array.from({ length: 21 }, () => ({ duration: 60 })) })).error, /intervals/);
});

describe('cardio (integration, real test DB)', { skip }, () => {
  before(async () => {
    await cleanupLib();
    await pool.query("DELETE FROM users WHERE username LIKE 'zzcv\\_%'");
    for (const k of ['ann', 'ben']) {
      const name = `zzcv_${k}_${tag}`;
      U[k] = await makeUser(name);
    }
    await pool.query(
      "INSERT INTO friendships (requester_id, addressee_id, status, accepted_at) VALUES ($1, $2, 'accepted', NOW())",
      [U.ann.id, U.ben.id],
    );
  });
  after(async () => {
    await pool.query('DELETE FROM users WHERE id = ANY($1)', [Object.values(U).map((u) => u.id)]);
    await cleanupLib();
    await pool.end();
  });

  test('migration: idempotent, widens the CHECKs once, moves Elliptical, leaves logged rows alone', async () => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      // Shadow the real tables for this connection (pg_temp is searched first),
      // shaped like prod before this migration.
      await c.query(`CREATE TEMP TABLE exercises (id SERIAL PRIMARY KEY, name TEXT NOT NULL UNIQUE,
        muscle_group TEXT CHECK (muscle_group IN ('chest', 'back', 'shoulders', 'arms', 'quads', 'hams/glutes', 'core', 'misc')),
        tracks TEXT CHECK (tracks IN ('reps_weight', 'time', 'time_weight'))) ON COMMIT DROP`);
      await c.query(`CREATE TEMP TABLE session_exercises (id TEXT PRIMARY KEY, name TEXT,
        tracks TEXT CHECK (tracks IN ('reps_weight', 'time', 'time_weight'))) ON COMMIT DROP`);
      await c.query('CREATE TEMP TABLE sets (id TEXT PRIMARY KEY, reps INTEGER, duration_sec INTEGER) ON COMMIT DROP');
      await c.query('CREATE TEMP TABLE plan_exercises (id SERIAL PRIMARY KEY, target_duration INTEGER) ON COMMIT DROP');
      await c.query(`INSERT INTO exercises (name, muscle_group, tracks) VALUES
        (' elliptical ', 'misc', 'time'), ('Treadmill', NULL, NULL), ('Bench Press', 'chest', NULL), ('Plank', 'core', 'time_weight')`);
      await c.query(
        `INSERT INTO session_exercises (id, name, tracks) VALUES ('a', 'Elliptical', 'time'), ('b', 'Bench Press', NULL)`,
      );
      await c.query(`INSERT INTO sets (id, reps, duration_sec) VALUES ('s1', NULL, 1800), ('s2', 8, NULL)`);
      const snapshot = async () =>
        JSON.stringify([
          (await c.query('SELECT * FROM exercises ORDER BY id')).rows,
          (await c.query('SELECT * FROM session_exercises ORDER BY id')).rows,
          (await c.query('SELECT * FROM sets ORDER BY id')).rows,
        ]);
      await c.query(migration);
      const lib = Object.fromEntries(
        (await c.query('SELECT name, muscle_group, tracks, distance_unit FROM exercises')).rows.map((r) => [r.name, r]),
      );
      assert.deepStrictEqual(lib[' elliptical '], {
        name: ' elliptical ',
        muscle_group: 'cardio',
        tracks: 'cardio',
        distance_unit: null,
      });
      assert.deepStrictEqual(
        lib.Treadmill,
        { name: 'Treadmill', muscle_group: null, tracks: null, distance_unit: null },
        'only Elliptical moves',
      );
      assert.strictEqual(lib['Bench Press'].muscle_group, 'chest');
      assert.strictEqual(lib.Plank.tracks, 'time_weight');
      const se = (await c.query('SELECT id, tracks, distance_unit FROM session_exercises ORDER BY id')).rows;
      assert.deepStrictEqual(
        se,
        [
          { id: 'a', tracks: 'time', distance_unit: null },
          { id: 'b', tracks: null, distance_unit: null },
        ],
        'a logged Elliptical keeps the type it was logged with',
      );
      const sets = (await c.query('SELECT id, reps, duration_sec, distance, incline FROM sets ORDER BY id')).rows;
      assert.deepStrictEqual(sets, [
        { id: 's1', reps: null, duration_sec: 1800, distance: null, incline: null },
        { id: 's2', reps: 8, duration_sec: null, distance: null, incline: null },
      ]);
      // Re-run: nothing changes, each CHECK exists once.
      const before = await snapshot();
      await c.query(migration);
      assert.strictEqual(await snapshot(), before);
      const cons = await c.query(`SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conname IN ('exercises_muscle_group_check', 'exercises_tracks_check', 'session_exercises_tracks_check')
          AND connamespace = pg_my_temp_schema()`);
      assert.strictEqual(cons.rows.length, 3);
      for (const r of cons.rows) assert.match(r.def, /'cardio'/, r.conname);
      // The widened CHECKs still refuse anything else; the new columns check their ranges.
      const refuses = async (sql, re) => {
        await c.query('SAVEPOINT sp');
        await assert.rejects(c.query(sql), re);
        await c.query('ROLLBACK TO SAVEPOINT sp');
      };
      await refuses("UPDATE exercises SET tracks = 'run' WHERE name = 'Treadmill'", /check constraint/);
      await refuses("UPDATE exercises SET muscle_group = 'legs' WHERE name = 'Treadmill'", /check constraint/);
      await refuses("UPDATE exercises SET distance_unit = 'yd' WHERE name = 'Treadmill'", /check constraint/);
      await refuses("INSERT INTO sets (id, incline) VALUES ('x', 41)", /check constraint/);
      await refuses("INSERT INTO sets (id, distance) VALUES ('x', -1)", /check constraint/);
      await refuses("INSERT INTO sets (id, target_distance) VALUES ('x', 0)", /check constraint/);
      await c.query(
        "INSERT INTO session_exercises (id, name, tracks, distance_unit) VALUES ('c', 'Rower', 'cardio', 'm')",
      );
      await c.query(
        `INSERT INTO plan_exercises (target_duration, target_intervals) VALUES (300, '[{"duration":300}]')`,
      );
    } finally {
      await c.query('ROLLBACK').catch(() => {});
      c.release();
    }
  });

  test('library: cardio with a unit, listed, changed; 400 on a bad unit; 409 says its unit', async () => {
    let res = await post('ann', '/api/exercises', { name: L('rower'), group: 'cardio', tracks: 'cardio', unit: 'm' });
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(res.body, { ok: true, name: L('Rower'), group: 'cardio', tracks: 'cardio', unit: 'm' });
    res = await post('ann', '/api/exercises', { name: L('treadmill'), group: 'cardio', tracks: 'cardio' });
    assert.strictEqual(res.body.unit, 'mi', 'no unit = miles');
    assert.strictEqual(
      (await post('ann', '/api/exercises', { name: L('x'), tracks: 'cardio', unit: 'mph' })).status,
      400,
    );
    res = await post('ben', '/api/exercises', { name: L('ROWER') });
    assert.strictEqual(res.status, 409);
    assert.strictEqual(res.body.unit, 'm');
    const list = (await get('ann', '/api/exercises?groups=1')).body;
    assert.deepStrictEqual(
      list.find((e) => e.name === L('Rower')),
      { name: L('Rower'), group: 'cardio', tracks: 'cardio', unit: 'm' },
    );
    assert.ok(!('unit' in list.find((e) => e.tracks !== 'cardio')), 'unit only on cardio');
    res = await patch('ben', '/api/exercises/' + encodeURIComponent(L('Treadmill')), { unit: 'km' });
    assert.deepStrictEqual(res.body, { ok: true, name: L('Treadmill'), group: 'cardio', tracks: 'cardio', unit: 'km' });
    assert.strictEqual(
      (await patch('ben', '/api/exercises/' + encodeURIComponent(L('Treadmill')), { unit: 'yd' })).status,
      400,
    );
    await patch('ben', '/api/exercises/' + encodeURIComponent(L('Treadmill')), { unit: null });
  });

  // Start a live workout for `who` with exercises [{ name, ...body }] (each
  // with `sets` empty planned rows); returns { sid, ex: { name: id } }.
  async function liveWorkout(who, items) {
    const sid = ID(`${who}_${Math.random().toString(36).slice(2, 7)}`);
    assert.strictEqual(
      (await post(who, '/api/sessions', { id: sid, startedAt: new Date().toISOString() })).status,
      200,
    );
    const ex = {};
    for (const it of items) {
      const id = sid + '_' + Object.keys(ex).length;
      const r = await post(who, `/api/sessions/${sid}/exercises?live=1`, { id, name: it.name, ...(it.body || {}) });
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      ex[it.name] = id;
      for (let k = 0; k < (it.sets || 0); k++) {
        assert.strictEqual(
          (
            await post(who, `/api/sessions/${sid}/exercises/${id}/sets?live=1`, {
              id: `${id}_s${k}`,
              ...(it.planned || {}),
            })
          ).status,
          200,
        );
      }
    }
    return { sid, ex };
  }
  const active = async (who) => (await get(who, '/api/sessions/active')).body;
  const exOf = (s, name) => s.exercises.find((e) => e.name === name);

  test('a workout: unit copied, interval saved, time required, cardio fields only on cardio', async () => {
    const { sid, ex } = await liveWorkout('ann', [
      { name: L('Rower'), sets: 2 },
      { name: L('Treadmill'), sets: 1, body: { unit: 'km' } },
      { name: L('Bench'), sets: 1 },
    ]);
    let s = await active('ann');
    assert.strictEqual(exOf(s, L('Rower')).tracks, 'cardio');
    assert.strictEqual(exOf(s, L('Rower')).unit, 'm', 'copied from the library');
    assert.strictEqual(exOf(s, L('Treadmill')).unit, 'km', 'the one sent');
    assert.ok(!('unit' in exOf(s, L('Bench'))));
    assert.deepStrictEqual(exOf(s, L('Rower')).sets[0], {
      id: `${ex[L('Rower')]}_s0`,
      reps: null,
      weight: null,
      savedAt: null,
      targetReps: null,
      targetWeight: null,
      duration: null,
      targetDuration: null,
      distance: null,
      incline: null,
      targetDistance: null,
      targetIncline: null,
    });
    assert.ok(!('distance' in exOf(s, L('Bench')).sets[0]), 'other exercises: JSON unchanged');
    const url = (name, k) => `/api/sessions/${sid}/exercises/${ex[name]}/sets/${ex[name]}_s${k}?live=1`;
    const now = new Date().toISOString();
    // distance alone can't be saved; time-only can (an elliptical with no distance)
    let r = await patch('ann', url(L('Rower'), 0), { distance: 4000, savedAt: now });
    assert.strictEqual(r.status, 400);
    assert.strictEqual(r.body.code, 'empty_set');
    r = await patch('ann', url(L('Rower'), 0), { duration: 1200, distance: '4000', incline: null, savedAt: now });
    assert.strictEqual(r.status, 200);
    r = await patch('ann', url(L('Rower'), 1), { duration: 120, savedAt: now });
    assert.strictEqual(r.status, 200, 'time only is fine');
    // cardio fields on a reps exercise / reps on cardio: wrong_field
    r = await patch('ann', url(L('Bench'), 0), { distance: 1 });
    assert.strictEqual(r.body.code, 'wrong_field');
    r = await patch('ann', url(L('Treadmill'), 0), { reps: 8 });
    assert.strictEqual(r.body.code, 'wrong_field');
    r = await patch('ann', url(L('Treadmill'), 0), { incline: 41 });
    assert.strictEqual(r.status, 400);
    s = await active('ann');
    const rows = exOf(s, L('Rower')).sets;
    assert.deepStrictEqual([rows[0].duration, rows[0].distance, rows[0].incline], [1200, 4000, null]);
    assert.deepStrictEqual([rows[1].duration, rows[1].distance], [120, null]);
    // planned rows: targetDistance / targetIncline only with targetDuration, only on cardio
    const p = (name, body) =>
      post('ann', `/api/sessions/${sid}/exercises/${ex[name]}/sets?live=1`, {
        id: ID('p' + Math.random().toString(36).slice(2, 7)),
        ...body,
      });
    assert.strictEqual(
      (await p(L('Treadmill'), { targetDuration: 300, targetDistance: 0.5, targetIncline: 8 })).status,
      200,
    );
    assert.strictEqual((await p(L('Treadmill'), { targetDistance: 0.5 })).status, 400);
    assert.strictEqual((await p(L('Bench'), { targetReps: 5, targetDistance: 1 })).status, 400);
    assert.strictEqual((await p(L('Treadmill'), { targetDuration: 300, targetIncline: 50 })).status, 400);
    await del('ann', `/api/sessions/${sid}?discard=1`);
  });

  test('finish: a planned cardio row with something typed takes its targets; untouched ones are pruned', async () => {
    const { sid, ex } = await liveWorkout('ann', [
      { name: L('Treadmill'), sets: 3, planned: { targetDuration: 600, targetDistance: 1, targetIncline: 5 } },
    ]);
    const base = `/api/sessions/${sid}/exercises/${ex[L('Treadmill')]}/sets/${ex[L('Treadmill')]}`;
    await patch('ann', `${base}_s0?live=1`, { distance: 1.2 }); // typed distance only → time from target
    await patch('ann', `${base}_s1?live=1`, { duration: 540 }); // typed time only → distance / incline from target
    // s2 untouched → pruned
    assert.strictEqual((await patch('ann', `/api/sessions/${sid}/finish`)).status, 200);
    const s = (await get('ann', '/api/sessions')).body.find((x) => x.id === sid);
    const sets = s.exercises[0].sets.map((st) => [st.duration, st.distance, st.incline]);
    assert.deepStrictEqual(
      sets,
      [
        [600, 1.2, 5],
        [540, 1, 5],
      ],
      'the typed distance is the one used',
    );
    // a finished interval: distance can be cleared (optional), time can't
    assert.strictEqual((await patch('ann', `${base}_s0`, { distance: null })).status, 200);
    assert.strictEqual((await patch('ann', `${base}_s0`, { duration: null })).status, 400);
    // never a lift on the leaderboard, but a training day
    const lb = (await get('ann', '/api/leaderboard?board=points&period=week')).body;
    const me = (lb.entries || lb.rows || []).find((e) => e.username === `zzcv_ann_${tag}`);
    if (me) assert.ok(!(me.lifts || []).some((l) => /zzcv/i.test(l.name || '')), 'cardio is never a lift');
  });

  test("a library unit / type change follows only the caller's own live workout with nothing logged", async () => {
    const name = L('Bike');
    await post('ann', '/api/exercises', { name: 'zzcv_' + tag + ' bike', group: 'cardio', tracks: 'cardio' });
    const a = await liveWorkout('ann', [
      { name, sets: 1, planned: { targetDuration: 600, targetDistance: 5, targetIncline: 1 } },
    ]);
    const b = await liveWorkout('ben', [{ name, sets: 1, planned: { targetDuration: 600, targetDistance: 5 } }]);
    // ann changes the unit: her live workout follows (and the target distance,
    // in the old unit, is dropped); ben's does not.
    let r = await patch('ann', '/api/exercises/' + encodeURIComponent(name), { unit: 'km' });
    assert.strictEqual(r.status, 200);
    let sa = await active('ann'),
      sb = await active('ben');
    assert.strictEqual(exOf(sa, name).unit, 'km');
    assert.deepStrictEqual(
      [
        exOf(sa, name).sets[0].targetDuration,
        exOf(sa, name).sets[0].targetDistance,
        exOf(sa, name).sets[0].targetIncline,
      ],
      [600, null, 1],
    );
    assert.strictEqual(exOf(sb, name).unit, 'mi', "another user's workout is never changed");
    assert.strictEqual(exOf(sb, name).sets[0].targetDistance, 5);
    // ann types a distance, then switches the type: logged, so it stays cardio
    await patch('ann', `/api/sessions/${a.sid}/exercises/${a.ex[name]}/sets/${a.ex[name]}_s0?live=1`, { distance: 3 });
    r = await patch('ann', '/api/exercises/' + encodeURIComponent(name), { tracks: 'time' });
    sa = await active('ann');
    assert.strictEqual(exOf(sa, name).tracks, 'cardio', 'something logged: the workout keeps its type');
    // ben (nothing logged) switching it to time drops his cardio targets
    r = await patch('ben', '/api/exercises/' + encodeURIComponent(name), { tracks: 'cardio' });
    r = await patch('ben', '/api/exercises/' + encodeURIComponent(name), { tracks: 'time' });
    sb = await active('ben');
    assert.strictEqual(exOf(sb, name).tracks, 'time');
    assert.ok(!('unit' in exOf(sb, name)));
    const raw = await pool.query('SELECT target_distance, target_incline, target_duration FROM sets WHERE id = $1', [
      `${b.ex[name]}_s0`,
    ]);
    assert.deepStrictEqual(raw.rows[0], { target_distance: null, target_incline: null, target_duration: 600 });
    await del('ann', `/api/sessions/${a.sid}?discard=1`);
    await del('ben', `/api/sessions/${b.sid}?discard=1`);
  });

  test('swap: a distance only moves to cardio in the same unit; incline only to cardio; time stays timed', async () => {
    await post('ann', '/api/exercises', { name: L('stairs'), group: 'cardio', tracks: 'cardio' });
    await post('ann', '/api/exercises', { name: L('plank'), group: 'core', tracks: 'time' });
    const { sid, ex } = await liveWorkout('ann', [{ name: L('Treadmill'), sets: 1 }]);
    const tid = ex[L('Treadmill')];
    await patch('ann', `/api/sessions/${sid}/exercises/${tid}/sets/${tid}_s0?live=1`, {
      duration: 300,
      distance: 0.5,
      incline: 4,
    });
    const raw = async () =>
      (await pool.query('SELECT duration_sec, distance, incline FROM sets WHERE id = $1', [`${tid}_s0`])).rows[0];
    // mi → mi (Stairs): all kept
    let r = await post('ann', `/api/sessions/${sid}/exercises/${tid}/swap`, { name: L('Stairs') });
    assert.strictEqual(r.body.mode, 'renamed');
    assert.deepStrictEqual(await raw(), { duration_sec: 300, distance: '0.50', incline: '4.0' });
    // mi → m (Rower): distance dropped, incline kept
    r = await post('ann', `/api/sessions/${sid}/exercises/${tid}/swap`, { name: L('Rower') });
    assert.strictEqual(exOf(r.body.session, L('Rower')).unit, 'm');
    assert.deepStrictEqual(await raw(), { duration_sec: 300, distance: null, incline: '4.0' });
    // cardio → time (Plank): time kept, incline dropped
    r = await post('ann', `/api/sessions/${sid}/exercises/${tid}/swap`, { name: L('Plank') });
    assert.strictEqual(exOf(r.body.session, L('Plank')).tracks, 'time');
    assert.deepStrictEqual(await raw(), { duration_sec: 300, distance: null, incline: null });
    await del('ann', `/api/sessions/${sid}?discard=1`);
  });

  test('plans keep their unit: shown as stored, converted at start if the library unit changed; older rows use the library unit', async () => {
    const name = L('Track Run');
    await post('ann', '/api/exercises', {
      name: 'zzcv_' + tag + ' track run',
      group: 'cardio',
      tracks: 'cardio',
      unit: 'km',
    });
    assert.strictEqual(
      (
        await post('ann', '/api/plans', {
          kind: 'routine',
          name: 'bad ' + tag,
          exercises: [{ name, unit: 'yd', intervals: [{ duration: 60 }] }],
        })
      ).status,
      400,
    );
    let r = await post('ann', '/api/plans', {
      kind: 'routine',
      name: 'Km ' + tag,
      exercises: [{ name, unit: 'km', intervals: [{ duration: 1800, distance: 5 }, { duration: 300 }] }],
    });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const id = r.body.plan ? r.body.plan.id : r.body.id;
    // the library switches to miles: the plan still says km (5 km stays 5 km)
    await patch('ann', '/api/exercises/' + encodeURIComponent(name), { unit: 'mi' });
    const p = (await get('ann', '/api/plans')).body.routines.find((x) => x.id === id);
    assert.strictEqual(p.exercises[0].unit, 'km');
    assert.strictEqual(p.exercises[0].intervals[0].distance, 5);
    // starting it converts to the workout's (library) unit
    r = await post('ann', `/api/plans/${id}/start`);
    assert.strictEqual(r.status, 200);
    let s = await active('ann');
    assert.strictEqual(exOf(s, name).unit, 'mi');
    assert.deepStrictEqual(
      exOf(s, name).sets.map((x) => x.targetDistance),
      [3.11, null],
    );
    await del('ann', `/api/sessions/${s.id}?discard=1`);
    // an older plan row with no stored unit: the library's unit, no conversion
    await pool.query('UPDATE plan_exercises SET distance_unit = NULL WHERE plan_id = $1', [id]);
    const p2 = (await get('ann', '/api/plans')).body.routines.find((x) => x.id === id);
    assert.strictEqual(p2.exercises[0].unit, 'mi');
    await post('ann', `/api/plans/${id}/start`);
    s = await active('ann');
    assert.strictEqual(exOf(s, name).sets[0].targetDistance, 5);
    await del('ann', `/api/sessions/${s.id}?discard=1`);
  });

  test('nits: a target distance that rounds to 0 is a 400; a unit is never stored on a non-cardio row', async () => {
    const { sid, ex } = await liveWorkout('ann', [{ name: L('Treadmill') }]);
    const r = await post('ann', `/api/sessions/${sid}/exercises/${ex[L('Treadmill')]}/sets?live=1`, {
      id: ID('tiny'),
      targetDuration: 60,
      targetDistance: 0.001,
    });
    assert.strictEqual(r.status, 400);
    await del('ann', `/api/sessions/${sid}?discard=1`);
    let res = await post('ann', '/api/exercises', { name: L('curl'), tracks: 'reps_weight', unit: 'km' });
    assert.ok(!('unit' in res.body));
    assert.strictEqual(
      (await pool.query('SELECT distance_unit FROM exercises WHERE name = $1', [L('Curl')])).rows[0].distance_unit,
      null,
    );
    res = await patch('ann', '/api/exercises/' + encodeURIComponent(L('Curl')), { unit: 'm' });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(
      (await pool.query('SELECT distance_unit FROM exercises WHERE name = $1', [L('Curl')])).rows[0].distance_unit,
      null,
      'ignored on a reps row',
    );
    res = await patch('ann', '/api/exercises/' + encodeURIComponent(L('Curl')), { tracks: 'cardio', unit: 'm' });
    assert.strictEqual(res.body.unit, 'm', 'switching to cardio with a unit keeps it');
  });

  test('plans: intervals stored and shown; start makes one planned row per interval; cardio + cardio superset', async () => {
    let r = await post('ann', '/api/plans', {
      kind: 'routine',
      name: 'Run + row ' + tag,
      exercises: [
        {
          name: L('Treadmill'),
          intervals: [
            { duration: 300, distance: 0.5 },
            { duration: 300, distance: 0.5, incline: 2 },
          ],
          superset: 'a',
        },
        {
          name: L('Rower'),
          intervals: [
            { duration: 240, distance: 1000 },
            { duration: 240, distance: 1000 },
          ],
          superset: 'a',
        },
        { name: L('Plank'), sets: 2, duration: 45 },
      ],
    });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const id = r.body.plan ? r.body.plan.id : r.body.id;
    const plans = (await get('ann', '/api/plans')).body;
    const p = plans.routines.find((x) => x.id === id);
    assert.deepStrictEqual(p.exercises[0], {
      name: L('Treadmill'),
      sets: 2,
      reps: null,
      weight: null,
      duration: 300,
      intervals: [
        { duration: 300, distance: 0.5, incline: null },
        { duration: 300, distance: 0.5, incline: 2 },
      ],
      unit: 'mi',
      superset: 1,
    });
    assert.strictEqual(p.exercises[1].unit, 'm');
    assert.ok(!('intervals' in p.exercises[2]));
    r = await post('ann', `/api/plans/${id}/start`);
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const s = await active('ann');
    const t = exOf(s, L('Treadmill')),
      w = exOf(s, L('Rower'));
    assert.strictEqual(t.tracks, 'cardio');
    assert.ok(t.supersetId && t.supersetId === w.supersetId, 'started linked');
    assert.deepStrictEqual(
      t.sets.map((x) => [x.targetDuration, x.targetDistance, x.targetIncline]),
      [
        [300, 0.5, null],
        [300, 0.5, 2],
      ],
    );
    assert.deepStrictEqual(
      w.sets.map((x) => [x.targetDuration, x.targetDistance, w.unit]),
      [
        [240, 1000, 'm'],
        [240, 1000, 'm'],
      ],
    );
    await del('ann', `/api/sessions/${s.id}?discard=1`);
  });
});
