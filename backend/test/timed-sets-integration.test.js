// Timed sets ("log weight, time, or both") against the REAL test database:
//  - the migration, run on TEMP tables that shadow the real ones inside a
//    transaction that is rolled back: idempotent, auto-sets obvious timed names
//    (case-insensitive, only where tracks is still NULL), relaxes
//    plan_exercises.target_reps and adds the "reps or time" CHECK.
//  - validation: duration bounds, fields a type doesn't log, empty timed sets.
//  - API shapes: library tracks, a workout's exercises/sets, plans with times.
//  - finish: timed planned rows are filled / pruned like reps rows.
//  - the leaderboard never counts a timed set as a lift.
// Throwaway users "zzts_*" and library rows "Zzts_*" are removed afterwards.
// Safety: only runs when DATABASE_URL points at a *_test database.
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const dbName = (() => {
  try { return new URL(process.env.DATABASE_URL).pathname.slice(1); } catch { return ''; }
})();
const skip = /_test$/.test(dbName) ? false : `DATABASE_URL is not a *_test database (got "${dbName}")`;

const request = require('supertest');
const pool = require('../src/db/pool');
const app = require('../src/app');
const { signToken } = require('../src/auth/tokens');
const { parseSetFields } = require('../src/validation/setFields');
const { parsePlan } = require('../src/validation/plan');
const { parseTracks, fieldsOf, isTimed, tracksOf, MAX_DURATION } = require('../src/validation/tracking');

const migration = fs.readFileSync(path.resolve(__dirname, '../migrations/2026-12-08-timed-sets.sql'), 'utf8');
const tag = Math.random().toString(36).slice(2, 8);
const L = (s) => `Zzts_${tag} ${s}`;     // library names (Title Cased by the API)
const U = {};
const ID = (s) => `_zzts_${tag}_${s}`;
const H = (who) => ({ Authorization: `Bearer ${U[who].token}` });
const get = (who, url) => request(app).get(url).set(H(who));
const post = (who, url, body) => request(app).post(url).set(H(who)).send(body || {});
const patch = (who, url, body) => request(app).patch(url).set(H(who)).send(body || {});
const cleanupLib = () => pool.query("DELETE FROM exercises WHERE name ILIKE 'zzts\\_%'");

test('tracking types: the field lists (extensible), parse, defaults', () => {
  assert.deepStrictEqual(fieldsOf('reps_weight'), ['reps', 'weight']);
  assert.deepStrictEqual(fieldsOf('time'), ['duration']);
  assert.deepStrictEqual(fieldsOf('time_weight'), ['duration', 'weight']);
  assert.deepStrictEqual(fieldsOf(null), ['reps', 'weight'], 'NULL = reps + lb');
  assert.strictEqual(tracksOf(undefined), 'reps_weight');
  assert.ok(isTimed('time') && isTimed('time_weight') && !isTimed('reps_weight') && !isTimed(null));
  assert.deepStrictEqual(parseTracks(' TIME '), { tracks: 'time' });
  assert.deepStrictEqual(parseTracks(undefined), { tracks: undefined });
  assert.deepStrictEqual(parseTracks(null), { tracks: null });
  for (const bad of ['cardio', '', 5, ['time']]) assert.ok(parseTracks(bad).error, JSON.stringify(bad));
});

test('validation: duration is whole seconds 0..9:59:59; strings like the other fields', () => {
  assert.deepStrictEqual(parseSetFields({ duration: 30 }), { fields: { duration: 30 } });
  assert.deepStrictEqual(parseSetFields({ duration: '45' }), { fields: { duration: 45 } });
  assert.deepStrictEqual(parseSetFields({ duration: null }), { fields: { duration: null } });
  assert.deepStrictEqual(parseSetFields({ duration: '' }), { fields: { duration: null } });
  assert.deepStrictEqual(parseSetFields({ duration: 0 }), { fields: { duration: 0 } });
  assert.deepStrictEqual(parseSetFields({ duration: MAX_DURATION }), { fields: { duration: 35999 } });
  for (const bad of [-1, 36000, 1.5, '1:30', '1e2', 'abc', true]) {
    assert.match(parseSetFields({ duration: bad }).error || '', /duration/, JSON.stringify(bad));
  }
});

test('plan validation: reps OR a time per exercise, time 1..35999 s', () => {
  const base = (e) => ({ kind: 'routine', name: 'Core', exercises: [{ name: 'Plank', sets: 3, ...e }] });
  assert.deepStrictEqual(parsePlan(base({ duration: 30, weight: 10 })).plan.exercises[0],
    { name: 'Plank', sets: 3, reps: null, duration: 30, weight: 10 });
  assert.deepStrictEqual(parsePlan(base({ duration: '45' })).plan.exercises[0],
    { name: 'Plank', sets: 3, reps: null, duration: 45, weight: null });
  assert.deepStrictEqual(parsePlan(base({ reps: 8 })).plan.exercises[0], { name: 'Plank', sets: 3, reps: 8, weight: null });
  assert.match(parsePlan(base({ reps: 8, duration: 30 })).error, /not both/);
  for (const d of [0, 36000, 2.5, '0:30']) assert.match(parsePlan(base({ duration: d })).error, /duration/, String(d));
  assert.match(parsePlan(base({})).error, /reps/);
});

describe('timed sets (integration, real test DB)', { skip }, () => {
  before(async () => {
    await cleanupLib();
    await pool.query("DELETE FROM users WHERE username LIKE 'zzts\\_%'");
    for (const k of ['ann', 'ben']) {
      const name = `zzts_${k}_${tag}`;
      const r = await pool.query("INSERT INTO users (username, password_hash) VALUES ($1, 'x') RETURNING id", [name]);
      U[k] = { id: r.rows[0].id, token: signToken({ userId: r.rows[0].id, username: name }) };
    }
    await pool.query("INSERT INTO friendships (requester_id, addressee_id, status, accepted_at) VALUES ($1, $2, 'accepted', NOW())", [U.ann.id, U.ben.id]);
  });
  after(async () => {
    await pool.query('DELETE FROM users WHERE id = ANY($1)', [Object.values(U).map(u => u.id)]);
    await cleanupLib();
    await pool.end();
  });

  test('migration: idempotent, auto-sets obvious timed names, keeps chosen types, relaxes plan reps', async () => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      // Shadow the real tables for this connection (pg_temp is searched first).
      await c.query('CREATE TEMP TABLE exercises (id SERIAL PRIMARY KEY, name TEXT NOT NULL UNIQUE) ON COMMIT DROP');
      await c.query('CREATE TEMP TABLE session_exercises (id TEXT PRIMARY KEY, name TEXT) ON COMMIT DROP');
      await c.query('CREATE TEMP TABLE sets (id TEXT PRIMARY KEY, reps INTEGER, weight NUMERIC(6,2)) ON COMMIT DROP');
      await c.query(`CREATE TEMP TABLE plan_exercises (id SERIAL PRIMARY KEY, target_sets INTEGER NOT NULL,
        target_reps INTEGER NOT NULL CHECK (target_reps BETWEEN 1 AND 100)) ON COMMIT DROP`);
      await c.query(`INSERT INTO exercises (name) VALUES
        ('Plank'), ('SIDE PLANK'), ('  wall sit '), ('Farmer''s Carry'), ('Farmers Walk'), ('Hollow Hold'),
        ('L-Sit'), ('Dead Hang'), ('Suitcase Carry'), ('Bird Dog Hold'), ('Weighted Plank'),
        ('Bench Press'), ('Hanging Leg Raise'), ('Plank Jacks')`);
      await c.query(migration);
      // A refused statement inside the transaction, without aborting it.
      const refuses = async (sql, re) => {
        await c.query('SAVEPOINT sp');
        await assert.rejects(c.query(sql), re);
        await c.query('ROLLBACK TO SAVEPOINT sp');
      };
      const types = async () => Object.fromEntries((await c.query('SELECT name, tracks FROM exercises')).rows.map(r => [r.name, r.tracks]));
      assert.deepStrictEqual(await types(), {
        Plank: 'time_weight', 'SIDE PLANK': 'time', '  wall sit ': 'time', "Farmer's Carry": 'time_weight',
        'Farmers Walk': 'time_weight', 'Hollow Hold': 'time', 'L-Sit': 'time', 'Dead Hang': 'time',
        'Suitcase Carry': 'time_weight', 'Bird Dog Hold': 'time', 'Weighted Plank': 'time_weight',
        'Bench Press': null, 'Hanging Leg Raise': null, 'Plank Jacks': null,
      });
      // Someone sets Plank back to reps + lb and Dead Hang to time + lb: a re-run keeps both.
      await c.query("UPDATE exercises SET tracks = 'reps_weight' WHERE name = 'Plank'");
      await c.query("UPDATE exercises SET tracks = 'time_weight' WHERE name = 'Dead Hang'");
      await c.query(migration);
      const again = await types();
      assert.strictEqual(again.Plank, 'reps_weight');
      assert.strictEqual(again['Dead Hang'], 'time_weight');
      assert.strictEqual(again['Bench Press'], null);
      // Columns + constraints came with it.
      await refuses("UPDATE exercises SET tracks = 'cardio' WHERE name = 'Plank'", /check constraint/);
      await c.query("INSERT INTO sets (id, duration_sec, target_duration) VALUES ('a', 0, 30), ('b', 35999, NULL)");
      await refuses("INSERT INTO sets (id, duration_sec) VALUES ('c', 36000)", /check constraint/);
      await refuses("INSERT INTO sets (id, target_duration) VALUES ('d', 0)", /check constraint/);
      await c.query('INSERT INTO plan_exercises (target_sets, target_reps) VALUES (3, 8)');
      await c.query('INSERT INTO plan_exercises (target_sets, target_reps, target_duration) VALUES (3, NULL, 30)');
      await refuses('INSERT INTO plan_exercises (target_sets) VALUES (3)', /plan_exercises_target_check/);
      const cons = await c.query("SELECT count(*)::int AS n FROM pg_constraint WHERE conname = 'plan_exercises_target_check' AND conrelid = 'plan_exercises'::regclass");
      assert.strictEqual(cons.rows[0].n, 1, 'added once, not again on the re-run');
    } finally {
      await c.query('ROLLBACK').catch(() => {});
      c.release();
    }
  });

  test('the real tables have the columns', async () => {
    const r = await pool.query(`SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND (table_name, column_name) IN
        (('exercises', 'tracks'), ('session_exercises', 'tracks'), ('sets', 'duration_sec'),
         ('sets', 'target_duration'), ('plan_exercises', 'target_duration'))`);
    assert.strictEqual(r.rows.length, 5);
  });

  test('library: create with tracks, list it, change it (anyone), 400 on a bad type, 409 says its type', async () => {
    let res = await post('ann', '/api/exercises', { name: L('plank'), group: 'core', tracks: 'time_weight' });
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(res.body, { ok: true, name: L('Plank'), group: 'core', tracks: 'time_weight' });
    res = await post('ann', '/api/exercises', { name: L('side plank'), tracks: 'time' });
    assert.strictEqual(res.body.tracks, 'time');
    res = await post('ann', '/api/exercises', { name: L('crunch') });
    assert.strictEqual(res.body.tracks, 'reps_weight', 'not sent = reps + lb');
    assert.strictEqual((await post('ann', '/api/exercises', { name: L('x'), tracks: 'cardio' })).status, 400);

    res = await get('ann', '/api/exercises?groups=1');
    const mine = Object.fromEntries(res.body.filter(e => e.name.startsWith(`Zzts_${tag}`)).map(e => [e.name, e.tracks]));
    assert.deepStrictEqual(mine, { [L('Crunch')]: 'reps_weight', [L('Plank')]: 'time_weight', [L('Side Plank')]: 'time' });

    res = await post('ann', '/api/exercises', { name: L('PLANK'), tracks: 'time' });
    assert.strictEqual(res.status, 409);
    assert.strictEqual(res.body.tracks, 'time_weight');

    // ben (anyone) changes only the type: name and group stay.
    res = await patch('ben', '/api/exercises/' + encodeURIComponent(L('Crunch')), { tracks: 'time' });
    assert.deepStrictEqual(res.body, { ok: true, name: L('Crunch'), group: null, tracks: 'time' });
    res = await patch('ben', '/api/exercises/' + encodeURIComponent(L('Crunch')), { name: L('Crunch'), tracks: null });
    assert.strictEqual(res.body.tracks, 'reps_weight', 'null = back to the default');
    assert.strictEqual((await patch('ben', '/api/exercises/' + encodeURIComponent(L('Crunch')), { tracks: 'nope' })).status, 400);
  });

  async function newSession(who = 'ann') {
    const id = ID('s' + Math.random().toString(36).slice(2, 7));
    assert.strictEqual((await post(who, '/api/sessions', { id, startedAt: new Date().toISOString() })).status, 200);
    return id;
  }
  const active = async (who = 'ann') => (await get(who, '/api/sessions/active')).body;

  test('a workout copies the library type; sets take only the fields it logs', async () => {
    const sid = await newSession();
    try {
      let res = await post('ann', `/api/sessions/${sid}/exercises?live=1`, { id: ID('pl'), name: L('plank') });
      assert.strictEqual(res.body.tracks, 'time_weight', 'from the library');
      res = await post('ann', `/api/sessions/${sid}/exercises?live=1`, { id: ID('sp'), name: L('side plank') });
      assert.strictEqual(res.body.tracks, 'time');
      res = await post('ann', `/api/sessions/${sid}/exercises?live=1`, { id: ID('bp'), name: 'Bench Press', tracks: 'reps_weight' });
      assert.strictEqual(res.body.tracks, 'reps_weight');
      assert.strictEqual((await post('ann', `/api/sessions/${sid}/exercises?live=1`, { id: ID('zz'), name: 'Zed', tracks: 'run' })).status, 400);

      const set = (ex, id, body) => post('ann', `/api/sessions/${sid}/exercises/${ID(ex)}/sets?live=1`, { id: ID(id), ...body });
      const put = (ex, id, body) => patch('ann', `/api/sessions/${sid}/exercises/${ID(ex)}/sets/${ID(id)}?live=1`, body);
      assert.strictEqual((await set('pl', 'p1')).status, 200);
      assert.strictEqual((await set('pl', 'p2', { targetDuration: 30, targetWeight: 10 })).status, 200);
      assert.strictEqual((await set('pl', 'p3', { targetReps: 8 })).status, 400, 'reps target on a timed exercise');
      assert.strictEqual((await set('bp', 'b0', { targetDuration: 30 })).status, 400, 'time target on bench press');
      assert.strictEqual((await set('pl', 'p4', { targetDuration: 0 })).status, 400);
      assert.strictEqual((await set('pl', 'p5', { targetDuration: 36000 })).status, 400);
      assert.strictEqual((await set('pl', 'p6', { targetDuration: 30, targetReps: 5 })).status, 400);
      assert.strictEqual((await set('sp', 's1')).status, 200);
      assert.strictEqual((await set('bp', 'b1')).status, 200);

      // type-specific fields
      res = await put('pl', 'p1', { reps: 8 });
      assert.strictEqual(res.status, 400);
      assert.strictEqual(res.body.code, 'wrong_field');
      assert.strictEqual((await put('bp', 'b1', { duration: 30 })).status, 400, 'a time on bench press');
      assert.strictEqual((await put('sp', 's1', { weight: 10 })).status, 400, 'weight on a time-only exercise');
      assert.strictEqual((await put('sp', 's1', { weight: null })).status, 200, 'clearing it is fine');
      assert.strictEqual((await put('pl', 'p1', { duration: 36000 })).status, 400);
      // saving a timed set needs a time > 0; weight alone isn't a set
      res = await put('pl', 'p1', { weight: 10, savedAt: new Date().toISOString() });
      assert.strictEqual(res.status, 400);
      assert.strictEqual(res.body.code, 'empty_set');
      assert.strictEqual((await put('pl', 'p1', { duration: 45, weight: 10, savedAt: new Date().toISOString() })).status, 200);
      assert.strictEqual((await put('sp', 's1', { duration: 50, savedAt: new Date().toISOString() })).status, 200);

      const s = await active();
      const pl = s.exercises.find(e => e.id === ID('pl'));
      assert.strictEqual(pl.tracks, 'time_weight');
      const p1 = pl.sets.find(x => x.id === ID('p1'));
      assert.strictEqual(p1.duration, 45);
      assert.strictEqual(p1.weight, 10);
      assert.strictEqual(p1.reps, null);
      const p2 = pl.sets.find(x => x.id === ID('p2'));
      assert.deepStrictEqual([p2.targetDuration, p2.targetWeight, p2.targetReps, p2.duration], [30, 10, null, null]);
      assert.strictEqual(s.exercises.find(e => e.id === ID('bp')).sets[0].duration, null);

      // Changing the library type never rewrites the workout's copy of an
      // exercise with something logged.
      await patch('ben', '/api/exercises/' + encodeURIComponent(L('Plank')), { tracks: 'reps_weight' });
      assert.strictEqual((await active()).exercises.find(e => e.id === ID('pl')).tracks, 'time_weight');
      await patch('ben', '/api/exercises/' + encodeURIComponent(L('Plank')), { tracks: 'time_weight' });
    } finally {
      await pool.query('DELETE FROM sessions WHERE id = $1', [sid]);
    }
  });

  test("my own library type change reaches my live exercise with nothing logged yet (another user's doesn't)", async () => {
    const sid = await newSession();
    try {
      await post('ann', `/api/sessions/${sid}/exercises?live=1`, { id: ID('cr'), name: L('crunch') });
      await post('ann', `/api/sessions/${sid}/exercises/${ID('cr')}/sets?live=1`, { id: ID('c1') });
      assert.strictEqual((await active()).exercises[0].tracks, 'reps_weight');
      await patch('ben', '/api/exercises/' + encodeURIComponent(L('Crunch')), { tracks: 'time' });
      assert.strictEqual((await active()).exercises[0].tracks, 'reps_weight', "ben's change: not ann's workout");
      await patch('ann', '/api/exercises/' + encodeURIComponent(L('Crunch')), { tracks: 'reps_weight' });
      await patch('ann', '/api/exercises/' + encodeURIComponent(L('Crunch')), { tracks: 'time' });
      assert.strictEqual((await active()).exercises[0].tracks, 'time');
      await patch('ann', '/api/exercises/' + encodeURIComponent(L('Crunch')), { tracks: null });
    } finally {
      await pool.query('DELETE FROM sessions WHERE id = $1', [sid]);
    }
  });

  test('finish: timed planned rows fill from the target; empty timed rows are pruned; a time counts as logged', async () => {
    const sid = await newSession();
    const now = () => new Date().toISOString();
    await post('ann', `/api/sessions/${sid}/exercises?live=1`, { id: ID('fp'), name: L('plank') });
    const set = (id, body) => post('ann', `/api/sessions/${sid}/exercises/${ID('fp')}/sets?live=1`, { id: ID(id), ...body });
    const put = (id, body) => patch('ann', `/api/sessions/${sid}/exercises/${ID('fp')}/sets/${ID(id)}?live=1`, body);
    await set('f1', { targetDuration: 30, targetWeight: 10 });   // time typed, weight blank → weight from target
    await set('f2', { targetDuration: 30, targetWeight: 10 });   // weight typed, time blank → time from target
    await set('f3', { targetDuration: 30, targetWeight: 10 });   // untouched → pruned
    await set('f4');                                             // weight only, no time → pruned
    await set('f5');                                             // saved
    await put('f1', { duration: 40 });
    await put('f2', { weight: 15 });
    await put('f4', { weight: 20 });
    await put('f5', { duration: 25, savedAt: now() });
    assert.strictEqual((await patch('ann', `/api/sessions/${sid}/finish`)).status, 200);
    const s = (await get('ann', `/api/sessions/${sid}`)).body;
    const byId = Object.fromEntries(s.exercises[0].sets.map(x => [x.id, x]));
    assert.deepStrictEqual(Object.keys(byId).sort(), [ID('f1'), ID('f2'), ID('f5')].sort());
    assert.deepStrictEqual([byId[ID('f1')].duration, byId[ID('f1')].weight], [40, 10]);
    assert.deepStrictEqual([byId[ID('f2')].duration, byId[ID('f2')].weight], [30, 15]);
    assert.strictEqual(byId[ID('f5')].duration, 25);

    // a workout whose only set is a time is not "empty"
    const sid2 = await newSession();
    await post('ann', `/api/sessions/${sid2}/exercises?live=1`, { id: ID('only'), name: L('side plank') });
    await post('ann', `/api/sessions/${sid2}/exercises/${ID('only')}/sets?live=1`, { id: ID('o1') });
    await patch('ann', `/api/sessions/${sid2}/exercises/${ID('only')}/sets/${ID('o1')}?live=1`, { duration: 20, savedAt: now() });
    assert.strictEqual((await request(app).delete(`/api/sessions/${sid2}?discard=empty`).set(H('ann'))).status, 409, 'has_sets');
    assert.strictEqual((await patch('ann', `/api/sessions/${sid2}/finish`)).status, 200);
  });

  test('swap: reps ↔ time clears the moved rows\' reps/times; saved sets never move', async () => {
    const sid = await newSession();
    try {
      await post('ann', `/api/sessions/${sid}/exercises?live=1`, { id: ID('sw'), name: 'Crunch Zz' });
      await post('ann', `/api/sessions/${sid}/exercises/${ID('sw')}/sets?live=1`, { id: ID('w1'), targetReps: 20 });
      await patch('ann', `/api/sessions/${sid}/exercises/${ID('sw')}/sets/${ID('w1')}?live=1`, { reps: 15 });
      const res = await post('ann', `/api/sessions/${sid}/exercises/${ID('sw')}/swap`, { name: L('plank') });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.mode, 'renamed');
      const ex = res.body.session.exercises[0];
      assert.strictEqual(ex.tracks, 'time_weight');
      assert.deepStrictEqual([ex.sets[0].reps, ex.sets[0].targetReps], [null, null]);
    } finally {
      await pool.query('DELETE FROM sessions WHERE id = $1', [sid]);
    }
  });

  test('plans: a time target round-trips, start makes timed planned rows, friends see it', async () => {
    const today = (await pool.query("SELECT to_char(NOW() AT TIME ZONE 'America/New_York', 'YYYY-MM-DD') AS d")).rows[0].d;
    let res = await post('ann', '/api/plans', { kind: 'plan', plannedFor: today, exercises: [
      { name: L('plank'), sets: 3, duration: 30, weight: 10 },
      { name: L('side plank'), sets: 2, duration: 45 },
      { name: 'Bench Press', sets: 3, reps: 8, weight: 135 },
    ] });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.deepStrictEqual(res.body.exercises[0], { name: L('Plank'), sets: 3, reps: null, weight: 10, duration: 30 });
    assert.deepStrictEqual(res.body.exercises[2], { name: 'Bench Press', sets: 3, reps: 8, weight: 135 });
    const planId = res.body.id;
    const fr = await get('ben', `/api/friends/${encodeURIComponent(`zzts_ann_${tag}`)}/plans`);
    assert.strictEqual(fr.status, 200);
    assert.strictEqual(fr.body.items.find(p => p.id === planId).exercises[0].duration, 30);

    res = await post('ann', `/api/plans/${planId}/start`);
    assert.strictEqual(res.status, 200);
    const [pl, sp, bp] = res.body.exercises;
    assert.deepStrictEqual([pl.tracks, sp.tracks, bp.tracks], ['time_weight', 'time', 'reps_weight']);
    assert.deepStrictEqual(pl.sets.map(s => [s.targetDuration, s.targetWeight, s.targetReps]), [[30, 10, null], [30, 10, null], [30, 10, null]]);
    assert.deepStrictEqual(bp.sets[0].targetReps, 8);
    await request(app).delete(`/api/sessions/${res.body.id}?discard=1`).set(H('ann'));
    await request(app).delete(`/api/plans/${planId}`).set(H('ann'));
  });

  test('leaderboard: a timed set is never a lift (strength board ignores it)', async () => {
    const sid = await newSession('ben');
    await post('ben', `/api/sessions/${sid}/exercises?live=1`, { id: ID('lb'), name: L('plank') });
    await post('ben', `/api/sessions/${sid}/exercises/${ID('lb')}/sets?live=1`, { id: ID('l1') });
    await patch('ben', `/api/sessions/${sid}/exercises/${ID('lb')}/sets/${ID('l1')}?live=1`,
      { duration: 60, weight: 500, savedAt: new Date().toISOString() });
    assert.strictEqual((await patch('ben', `/api/sessions/${sid}/finish`)).status, 200);
    const week = await get('ben', '/api/leaderboard/weekly');
    const me = week.body.entries.find(e => e.isYou);
    assert.ok(me && me.consistency.days >= 1, 'a planks-only workout still counts as a training day');
    // Old data shape safety: a row with reps AND a time (not writable through the API) still isn't a lift.
    await pool.query('UPDATE sets SET reps = 5 WHERE id = $1', [ID('l1')]);
    const res = await get('ben', '/api/leaderboard/strength');
    assert.strictEqual(res.status, 200);
    assert.ok(!res.body.exercises.some(e => e.name.toLowerCase() === L('plank').toLowerCase()), 'no plank on the strength board');
  });
});
