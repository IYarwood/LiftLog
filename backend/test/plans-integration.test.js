// Integration tests for planned workouts + routines against the REAL test DB.
// Throwaway users have the prefix "zzpl_" and are deleted afterwards.
// Safety: only run when DATABASE_URL names a *_test database (never prod).
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert');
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
const { parsePlan } = require('../src/validation/plan');

const tag = Math.random().toString(36).slice(2, 8);
const names = { ann: `zzpl_ann_${tag}`, ben: `zzpl_ben_${tag}`, cat: `zzpl_cat_${tag}`, dan: `zzpl_dan_${tag}` };
const U = {};

const auth = (who) => ({ Authorization: `Bearer ${U[who].token}` });
const get = (who, url) => request(app).get(url).set(auth(who));
const post = (who, url, body) => request(app).post(url).set(auth(who)).send(body);
const put = (who, url, body) => request(app).put(url).set(auth(who)).send(body);
const patch = (who, url, body) => request(app).patch(url).set(auth(who)).send(body || {});
const del = (who, url) => request(app).delete(url).set(auth(who));

// Dates relative to "today" in the board timezone, as YYYY-MM-DD.
async function dayOffset(n) {
  const { TIMEZONE } = require('../src/leaderboard/points');
  const r = await pool.query(`SELECT to_char((NOW() AT TIME ZONE $1)::date + $2::int, 'YYYY-MM-DD') AS d`, [TIMEZONE, n]);
  return r.rows[0].d;
}

const squatBench = [
  { name: 'Squat', sets: 4, reps: 8, weight: 225 },
  { name: 'bench press', sets: 2, reps: 5 },
];

describe('plans + routines (integration, real test DB)', { skip }, () => {
  before(async () => {
    await pool.query("DELETE FROM users WHERE username LIKE 'zzpl\\_%'");
    for (const k of Object.keys(names)) {
      const r = await pool.query("INSERT INTO users (username, password_hash) VALUES ($1, 'x') RETURNING id", [names[k]]);
      U[k] = { id: r.rows[0].id, token: signToken({ userId: r.rows[0].id, username: names[k] }) };
    }
    // ann <-> ben accepted friends; ann -> cat pending only; dan is a stranger.
    await pool.query("INSERT INTO friendships (requester_id, addressee_id, status, accepted_at) VALUES ($1, $2, 'accepted', NOW())", [U.ann.id, U.ben.id]);
    await pool.query("INSERT INTO friendships (requester_id, addressee_id) VALUES ($1, $2)", [U.ann.id, U.cat.id]);
  });

  after(async () => {
    await pool.query('DELETE FROM users WHERE id = ANY($1)', [Object.values(U).map(u => u.id)]);
    await pool.end();
  });

  test('plan endpoints require a token', async () => {
    assert.strictEqual((await request(app).get('/api/plans')).status, 401);
    assert.strictEqual((await request(app).post('/api/plans').send({})).status, 401);
    assert.strictEqual((await request(app).get('/api/feed/planned')).status, 401);
  });

  test('validation: sets 1–20, reps 1–100, weight 0–9999.99, names, dates, kind', () => {
    const base = { kind: 'plan', plannedFor: '2026-12-01', exercises: [{ name: 'Squat', sets: 4, reps: 8 }] };
    const ex = (e) => ({ ...base, exercises: [{ name: 'Squat', sets: 4, reps: 8, ...e }] });
    assert.ok(parsePlan(base).plan);
    assert.deepStrictEqual(parsePlan(ex({ sets: '3', reps: '10', weight: '135.5' })).plan.exercises[0],
      { name: 'Squat', sets: 3, reps: 10, weight: 135.5 });
    for (const bad of [{ sets: 0 }, { sets: 21 }, { sets: 2.5 }, { reps: 0 }, { reps: 101 }, { reps: '8x' },
      { weight: -1 }, { weight: 10000 }, { weight: '1e3' }, { weight: 'abc' }, { name: '' }, { name: 'x'.repeat(61) }]) {
      assert.ok(parsePlan(ex(bad)).error, JSON.stringify(bad));
    }
    assert.strictEqual(parsePlan(ex({ weight: 20, sets: 20, reps: 100 })).plan.exercises[0].sets, 20);
    assert.strictEqual(parsePlan(ex({ weight: '' })).plan.exercises[0].weight, null);
    assert.ok(parsePlan({ ...base, plannedFor: '2026-02-30' }).error);
    assert.ok(parsePlan({ ...base, plannedFor: 'tomorrow' }).error);
    assert.ok(parsePlan({ ...base, kind: 'other' }).error);
    assert.ok(parsePlan({ ...base, exercises: [] }).error);
    assert.ok(parsePlan({ ...base, exercises: [{ name: 'Squat', sets: 1, reps: 1 }, { name: 'squat', sets: 1, reps: 1 }] }).error,
      'same exercise twice (ignoring case)');
    assert.ok(parsePlan({ kind: 'routine', exercises: base.exercises }).error, 'routine needs a name');
    assert.strictEqual(parsePlan({ kind: 'routine', name: ' Leg  day ', plannedFor: '2026-12-01', exercises: base.exercises }).plan.plannedFor, null);
  });

  let planId, routineId;

  test('create, list, read, update a one-off plan', async () => {
    const day = await dayOffset(1);
    const c = await post('ann', '/api/plans', { kind: 'plan', plannedFor: day, exercises: squatBench });
    assert.strictEqual(c.status, 200, JSON.stringify(c.body));
    planId = c.body.id;
    assert.strictEqual(c.body.kind, 'plan');
    assert.strictEqual(c.body.plannedFor, day);
    assert.deepStrictEqual(c.body.exercises, [
      { name: 'Squat', sets: 4, reps: 8, weight: 225 },
      { name: 'Bench Press', sets: 2, reps: 5, weight: null },   // Title Cased like everywhere else
    ]);
    const bad = await post('ann', '/api/plans', { kind: 'plan', plannedFor: day, exercises: [{ name: 'Squat', sets: 25, reps: 8 }] });
    assert.strictEqual(bad.status, 400);

    const u = await put('ann', `/api/plans/${planId}`, { name: 'Heavy', plannedFor: day, exercises: [{ name: 'Squat', sets: 3, reps: 5 }] });
    assert.strictEqual(u.status, 200);
    assert.strictEqual(u.body.name, 'Heavy');
    assert.deepStrictEqual(u.body.exercises, [{ name: 'Squat', sets: 3, reps: 5, weight: null }]);
    assert.strictEqual((await put('ann', `/api/plans/${planId}`, { plannedFor: day, exercises: [{ name: 'Squat', sets: 3, reps: 500 }] })).status, 400);

    const list = await get('ann', '/api/plans');
    assert.strictEqual(list.status, 200);
    assert.deepStrictEqual(list.body.plans.map(p => p.id), [planId]);
    assert.deepStrictEqual(list.body.routines, []);
    assert.strictEqual((await get('ann', `/api/plans/${planId}`)).body.name, 'Heavy');
  });

  test('routines: create (e.g. save a plan as a routine), edit, kind is fixed', async () => {
    const c = await post('ann', '/api/plans', { kind: 'routine', name: 'Leg day', exercises: squatBench });
    assert.strictEqual(c.status, 200);
    routineId = c.body.id;
    assert.strictEqual(c.body.plannedFor, null);
    const u = await put('ann', `/api/plans/${routineId}`, { kind: 'plan', name: 'Leg day A', plannedFor: '2026-12-01', exercises: squatBench });
    assert.strictEqual(u.status, 200);
    assert.strictEqual(u.body.kind, 'routine');
    assert.strictEqual(u.body.name, 'Leg day A');
    assert.strictEqual(u.body.plannedFor, null);
    assert.strictEqual((await put('ann', `/api/plans/${routineId}`, { name: '', exercises: squatBench })).status, 400);
    const list = await get('ann', '/api/plans');
    assert.deepStrictEqual(list.body.routines.map(r => r.name), ['Leg day A']);
  });

  test('ownership: another user gets 404 on read, edit, delete and start', async () => {
    for (const who of ['ben', 'dan']) {
      assert.strictEqual((await get(who, `/api/plans/${planId}`)).status, 404);
      assert.strictEqual((await put(who, `/api/plans/${planId}`, { plannedFor: '2026-12-01', exercises: squatBench })).status, 404);
      assert.strictEqual((await del(who, `/api/plans/${routineId}`)).status, 404);
      assert.strictEqual((await post(who, `/api/plans/${routineId}/start`)).status, 404);
      assert.deepStrictEqual((await get(who, '/api/plans')).body, { plans: [], routines: [] });
    }
    assert.strictEqual((await get('ann', '/api/plans/abc')).status, 404);
    assert.strictEqual((await get('ann', `/api/plans/${planId}`)).status, 200, 'untouched');
  });

  test('friend visibility: friends see upcoming one-off plans, never routines or past plans', async () => {
    const past = await post('ann', '/api/plans', { kind: 'plan', plannedFor: await dayOffset(-2), exercises: squatBench });
    const far = await post('ann', '/api/plans', { kind: 'plan', name: '<img src=x onerror=alert(1)>', plannedFor: await dayOffset(30), exercises: squatBench });
    assert.strictEqual(far.status, 200);

    const fp = await get('ben', `/api/friends/${names.ann}/plans`);
    assert.strictEqual(fp.status, 200);
    assert.deepStrictEqual(fp.body.items.map(p => p.name), ['Heavy', '<img src=x onerror=alert(1)>']);
    assert.ok(fp.body.items.every(p => p.username === names.ann && p.id === undefined && p.kind === undefined));

    const feed = await get('ben', '/api/feed/planned');
    assert.strictEqual(feed.status, 200);
    assert.deepStrictEqual(feed.body.items.map(p => p.name), ['Heavy'], 'feed: only the next 7 days');

    // Own plans never show in your own feed.
    assert.deepStrictEqual((await get('ann', '/api/feed/planned')).body.items, []);
    await del('ann', `/api/plans/${past.body.id}`);
    await del('ann', `/api/plans/${far.body.id}`);
  });

  test('non-friends (pending or stranger) get 404 for plans, and nothing in the feed', async () => {
    assert.strictEqual((await get('cat', `/api/friends/${names.ann}/plans`)).status, 404);
    assert.strictEqual((await get('ann', `/api/friends/${names.cat}/plans`)).status, 404);
    assert.strictEqual((await get('dan', `/api/friends/${names.ann}/plans`)).status, 404);
    assert.strictEqual((await get('dan', `/api/friends/nobody_${tag}/plans`)).status, 404);
    assert.deepStrictEqual((await get('cat', '/api/feed/planned')).body.items, []);
    assert.deepStrictEqual((await get('dan', '/api/feed/planned')).body.items, []);
  });

  test('plans never count: leaderboard and stats ignore them', async () => {
    const w = await get('ann', '/api/leaderboard/weekly');
    const me = w.body.entries.find(e => e.username === names.ann);
    assert.strictEqual(me.total, 0);
    assert.strictEqual(me.consistency.days, 0);
    assert.deepStrictEqual(me.exercises, []);
    assert.deepStrictEqual((await get('ann', '/api/sessions')).body, []);
  });

  let sessionId;

  test('starting a one-off plan creates the live session and uses the plan up', async () => {
    const s = await post('ann', `/api/plans/${planId}/start`);
    assert.strictEqual(s.status, 200, JSON.stringify(s.body));
    sessionId = s.body.id;
    assert.strictEqual(s.body.finishedAt, null);
    assert.strictEqual(s.body.exercises.length, 1);
    const ex = s.body.exercises[0];
    assert.strictEqual(ex.name, 'Squat');
    assert.strictEqual(ex.sets.length, 3);
    for (const st of ex.sets) {
      assert.deepStrictEqual({ reps: st.reps, weight: st.weight, savedAt: st.savedAt, targetReps: st.targetReps, targetWeight: st.targetWeight },
        { reps: null, weight: null, savedAt: null, targetReps: 5, targetWeight: null });
    }
    const active = await get('ann', '/api/sessions/active');
    assert.strictEqual(active.body.id, sessionId);
    assert.strictEqual((await get('ann', `/api/plans/${planId}`)).status, 404, 'one-off plan is gone');
    // Starting again while a workout is live: 409 with the live id.
    const again = await post('ann', `/api/plans/${routineId}/start`);
    assert.strictEqual(again.status, 409);
    assert.strictEqual(again.body.activeId, sessionId);
    // Friends never see the live session.
    assert.deepStrictEqual((await get('ben', `/api/friends/${names.ann}/sessions`)).body.items, []);
    // Abandon it so the routine can start.
    assert.strictEqual((await del('ann', `/api/sessions/${sessionId}`)).status, 200);
  });

  test('routine start: empty planned rows are dropped at finish and never reach stats, PRs or the feed', async () => {
    const s = await post('ann', `/api/plans/${routineId}/start`);
    assert.strictEqual(s.status, 200);
    sessionId = s.body.id;
    const [squat, bench] = s.body.exercises;
    assert.deepStrictEqual(s.body.exercises.map(e => [e.name, e.sets.length]), [['Squat', 4], ['Bench Press', 2]]);
    assert.strictEqual(squat.sets[0].targetWeight, 225);
    assert.strictEqual((await get('ann', `/api/plans/${routineId}`)).status, 200, 'routine stays');

    // Fill ONE squat row (well below the 225 target), type into another and clear it again,
    // leave bench untouched, and add one normal (non-planned) empty set.
    const setUrl = (ex, st) => `/api/sessions/${sessionId}/exercises/${ex.id}/sets/${st.id}`;
    assert.strictEqual((await patch('ann', setUrl(squat, squat.sets[0]), { reps: 5, weight: 100, savedAt: new Date().toISOString() })).status, 200);
    await patch('ann', setUrl(squat, squat.sets[1]), { reps: 3 });
    await patch('ann', setUrl(squat, squat.sets[1]), { reps: null });
    assert.strictEqual((await post('ann', `/api/sessions/${sessionId}/exercises/${squat.id}/sets`, { id: `_manual_${tag}` })).status, 200);

    assert.strictEqual((await patch('ann', `/api/sessions/${sessionId}/finish`)).status, 200);
    assert.strictEqual((await patch('ann', `/api/sessions/${sessionId}/finish`)).status, 200, 'retry is a no-op');

    const done = await get('ann', `/api/sessions/${sessionId}`);
    assert.deepStrictEqual(done.body.exercises.map(e => e.name), ['Squat'], 'untouched planned exercise removed');
    assert.deepStrictEqual(done.body.exercises[0].sets.map(st => [st.reps, st.weight, st.targetReps]),
      [[5, 100, 8], [null, null, null]], 'filled planned row kept; manual empty set left exactly as before');

    // Leaderboard: the 225 target never shows up; bench never shows up.
    const w = await get('ann', '/api/leaderboard/weekly');
    const me = w.body.entries.find(e => e.username === names.ann);
    assert.strictEqual(me.consistency.days, 1);
    assert.deepStrictEqual(me.exercises.map(e => e.name.toLowerCase()), ['squat']);
    const str = await get('ann', '/api/leaderboard/strength');
    assert.ok(!JSON.stringify(str.body).toLowerCase().includes('bench'));
    assert.ok(!JSON.stringify(str.body).includes('225'));
    const sq = await get('ann', '/api/leaderboard/strength/squat');
    assert.ok(!JSON.stringify(sq.body).includes('225'), 'target weight is not a lift');

    // Friend's view of the finished workout has the same pruned shape.
    const fs = await get('ben', `/api/friends/${names.ann}/sessions`);
    assert.deepStrictEqual(fs.body.items.map(i => i.id), [sessionId]);
    assert.deepStrictEqual(fs.body.items[0].exercises.map(e => [e.name, e.sets.length]), [['Squat', 2]]);
    const feed = await get('ben', '/api/feed');
    assert.ok(feed.body.items.some(i => i.id === sessionId));
  });

  test('a planned workout finished with nothing filled in leaves no sets and scores nothing', async () => {
    const s = await post('ann', `/api/plans/${routineId}/start`);
    assert.strictEqual(s.status, 200);
    assert.strictEqual((await patch('ann', `/api/sessions/${s.body.id}/finish`)).status, 200);
    const done = await get('ann', `/api/sessions/${s.body.id}`);
    assert.deepStrictEqual(done.body.exercises, []);
    const r = await pool.query(
      'SELECT count(*)::int AS n FROM sets st JOIN session_exercises se ON se.id = st.session_exercise_id WHERE se.session_id = $1',
      [s.body.id]);
    assert.strictEqual(r.rows[0].n, 0);
    const me = (await get('ann', '/api/leaderboard/weekly')).body.entries.find(e => e.username === names.ann);
    assert.strictEqual(me.consistency.days, 1, 'still only the earlier workout counts');
  });

  test('delete a routine; deleting twice is 404', async () => {
    assert.strictEqual((await del('ann', `/api/plans/${routineId}`)).status, 200);
    assert.strictEqual((await del('ann', `/api/plans/${routineId}`)).status, 404);
    assert.deepStrictEqual((await get('ann', '/api/plans')).body, { plans: [], routines: [] });
  });
});
