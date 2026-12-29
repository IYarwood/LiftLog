// Integration tests for planned workouts + routines against the REAL test DB.
// Throwaway users have the prefix "zzpl_" and are deleted afterwards.
// Safety: only run when DATABASE_URL names a *_test database (never prod).
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert');

const { skip, makeUser } = require('./helpers/db');

const request = require('supertest');
const pool = require('../src/db/pool');
const app = require('../src/app');
const { parsePlan } = require('../src/validation/plan');

const tag = Math.random().toString(36).slice(2, 8);
const names = { ann: `zzpl_ann_${tag}`, ben: `zzpl_ben_${tag}`, cat: `zzpl_cat_${tag}`, dan: `zzpl_dan_${tag}` };
const U = {};

const auth = (who) => ({ Authorization: `Bearer ${U[who].token}` });
const get = (who, url) => request(app).get(url).set(auth(who));
const post = (who, url, body) => request(app).post(url).set(auth(who)).send(body);
const put = (who, url, body) => request(app).put(url).set(auth(who)).send(body);
const patch = (who, url, body) =>
  request(app)
    .patch(url)
    .set(auth(who))
    .send(body || {});
const del = (who, url) => request(app).delete(url).set(auth(who));

// Dates relative to "today" in the board timezone, as YYYY-MM-DD.
async function dayOffset(n) {
  const { TIMEZONE } = require('../src/leaderboard/points');
  const r = await pool.query(`SELECT to_char((NOW() AT TIME ZONE $1)::date + $2::int, 'YYYY-MM-DD') AS d`, [
    TIMEZONE,
    n,
  ]);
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
      U[k] = await makeUser(names[k]);
    }
    // ann <-> ben accepted friends; ann -> cat pending only; dan is a stranger.
    await pool.query(
      "INSERT INTO friendships (requester_id, addressee_id, status, accepted_at) VALUES ($1, $2, 'accepted', NOW())",
      [U.ann.id, U.ben.id],
    );
    await pool.query('INSERT INTO friendships (requester_id, addressee_id) VALUES ($1, $2)', [U.ann.id, U.cat.id]);
  });

  after(async () => {
    await pool.query('DELETE FROM users WHERE id = ANY($1)', [Object.values(U).map((u) => u.id)]);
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
    assert.deepStrictEqual(parsePlan(ex({ sets: '3', reps: '10', weight: '135.5' })).plan.exercises[0], {
      name: 'Squat',
      sets: 3,
      reps: 10,
      weight: 135.5,
    });
    for (const bad of [
      { sets: 0 },
      { sets: 21 },
      { sets: 2.5 },
      { reps: 0 },
      { reps: 101 },
      { reps: '8x' },
      { weight: -1 },
      { weight: 10000 },
      { weight: '1e3' },
      { weight: 'abc' },
      { name: '' },
      { name: 'x'.repeat(61) },
    ]) {
      assert.ok(parsePlan(ex(bad)).error, JSON.stringify(bad));
    }
    assert.strictEqual(parsePlan(ex({ weight: 20, sets: 20, reps: 100 })).plan.exercises[0].sets, 20);
    assert.strictEqual(parsePlan(ex({ weight: '' })).plan.exercises[0].weight, null);
    assert.ok(parsePlan({ ...base, plannedFor: '2026-02-30' }).error);
    assert.ok(parsePlan({ ...base, plannedFor: 'tomorrow' }).error);
    assert.ok(parsePlan({ ...base, kind: 'other' }).error);
    assert.ok(parsePlan({ ...base, exercises: [] }).error);
    assert.ok(
      parsePlan({
        ...base,
        exercises: [
          { name: 'Squat', sets: 1, reps: 1 },
          { name: 'squat', sets: 1, reps: 1 },
        ],
      }).error,
      'same exercise twice (ignoring case)',
    );
    assert.ok(parsePlan({ kind: 'routine', exercises: base.exercises }).error, 'routine needs a name');
    assert.strictEqual(
      parsePlan({ kind: 'routine', name: ' Leg  day ', plannedFor: '2026-12-01', exercises: base.exercises }).plan
        .plannedFor,
      null,
    );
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
      { name: 'Bench Press', sets: 2, reps: 5, weight: null }, // Title Cased like everywhere else
    ]);
    const bad = await post('ann', '/api/plans', {
      kind: 'plan',
      plannedFor: day,
      exercises: [{ name: 'Squat', sets: 25, reps: 8 }],
    });
    assert.strictEqual(bad.status, 400);

    const u = await put('ann', `/api/plans/${planId}`, {
      name: 'Heavy',
      plannedFor: day,
      exercises: [{ name: 'Squat', sets: 3, reps: 5 }],
    });
    assert.strictEqual(u.status, 200);
    assert.strictEqual(u.body.name, 'Heavy');
    assert.deepStrictEqual(u.body.exercises, [{ name: 'Squat', sets: 3, reps: 5, weight: null }]);
    assert.strictEqual(
      (
        await put('ann', `/api/plans/${planId}`, {
          plannedFor: day,
          exercises: [{ name: 'Squat', sets: 3, reps: 500 }],
        })
      ).status,
      400,
    );

    const list = await get('ann', '/api/plans');
    assert.strictEqual(list.status, 200);
    assert.deepStrictEqual(
      list.body.plans.map((p) => p.id),
      [planId],
    );
    assert.deepStrictEqual(list.body.routines, []);
    assert.strictEqual((await get('ann', `/api/plans/${planId}`)).body.name, 'Heavy');
  });

  test('routines: create (e.g. save a plan as a routine), edit, kind is fixed', async () => {
    const c = await post('ann', '/api/plans', { kind: 'routine', name: 'Leg day', exercises: squatBench });
    assert.strictEqual(c.status, 200);
    routineId = c.body.id;
    assert.strictEqual(c.body.plannedFor, null);
    const u = await put('ann', `/api/plans/${routineId}`, {
      kind: 'plan',
      name: 'Leg day A',
      plannedFor: '2026-12-01',
      exercises: squatBench,
    });
    assert.strictEqual(u.status, 200);
    assert.strictEqual(u.body.kind, 'routine');
    assert.strictEqual(u.body.name, 'Leg day A');
    assert.strictEqual(u.body.plannedFor, null);
    assert.strictEqual((await put('ann', `/api/plans/${routineId}`, { name: '', exercises: squatBench })).status, 400);
    const list = await get('ann', '/api/plans');
    assert.deepStrictEqual(
      list.body.routines.map((r) => r.name),
      ['Leg day A'],
    );
  });

  test('ownership: another user gets 404 on read, edit, delete and start', async () => {
    for (const who of ['ben', 'dan']) {
      assert.strictEqual((await get(who, `/api/plans/${planId}`)).status, 404);
      assert.strictEqual(
        (await put(who, `/api/plans/${planId}`, { plannedFor: '2026-12-01', exercises: squatBench })).status,
        404,
      );
      assert.strictEqual((await del(who, `/api/plans/${routineId}`)).status, 404);
      assert.strictEqual((await post(who, `/api/plans/${routineId}/start`)).status, 404);
      assert.deepStrictEqual((await get(who, '/api/plans')).body, { plans: [], routines: [] });
    }
    assert.strictEqual((await get('ann', '/api/plans/abc')).status, 404);
    assert.strictEqual((await get('ann', `/api/plans/${planId}`)).status, 200, 'untouched');
  });

  test('friend visibility: friends see upcoming one-off plans, never routines or past plans', async () => {
    const past = await post('ann', '/api/plans', {
      kind: 'plan',
      plannedFor: await dayOffset(-2),
      exercises: squatBench,
    });
    const far = await post('ann', '/api/plans', {
      kind: 'plan',
      name: '<img src=x onerror=alert(1)>',
      plannedFor: await dayOffset(30),
      exercises: squatBench,
    });
    assert.strictEqual(far.status, 200);

    const fp = await get('ben', `/api/friends/${names.ann}/plans`);
    assert.strictEqual(fp.status, 200);
    assert.deepStrictEqual(
      fp.body.items.map((p) => p.name),
      ['Heavy', '<img src=x onerror=alert(1)>'],
    );
    assert.ok(fp.body.items.every((p) => p.username === names.ann && Number.isInteger(p.id) && p.kind === undefined));

    const feed = await get('ben', '/api/feed/planned');
    assert.strictEqual(feed.status, 200);
    assert.deepStrictEqual(
      feed.body.items.map((p) => p.name),
      ['Heavy'],
      'feed: only the next 7 days',
    );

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
    const me = w.body.entries.find((e) => e.username === names.ann);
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
      assert.deepStrictEqual(
        {
          reps: st.reps,
          weight: st.weight,
          savedAt: st.savedAt,
          targetReps: st.targetReps,
          targetWeight: st.targetWeight,
        },
        { reps: null, weight: null, savedAt: null, targetReps: 5, targetWeight: null },
      );
    }
    const active = await get('ann', '/api/sessions/active');
    assert.strictEqual(active.body.id, sessionId);
    assert.strictEqual((await get('ann', `/api/plans/${planId}`)).status, 404, 'one-off plan is used up (hidden)');
    assert.deepStrictEqual((await get('ann', '/api/plans')).body.plans, []);
    assert.deepStrictEqual(
      (await get('ben', `/api/friends/${names.ann}/plans`)).body.items,
      [],
      'friends no longer see it',
    );
    assert.strictEqual(
      (await put('ann', `/api/plans/${planId}`, { plannedFor: '2026-12-01', exercises: squatBench })).status,
      404,
    );
    // Starting again while a workout is live: 409 with the live id.
    const again = await post('ann', `/api/plans/${routineId}/start`);
    assert.strictEqual(again.status, 409);
    assert.strictEqual(again.body.activeId, sessionId);
    // Friends never see the live session.
    assert.deepStrictEqual((await get('ben', `/api/friends/${names.ann}/sessions`)).body.items, []);
    // Mistaken start → discard: the plan comes back exactly as it was.
    const d = await del('ann', `/api/sessions/${sessionId}?discard=empty`);
    assert.strictEqual(d.status, 200);
    assert.strictEqual(d.body.planRestored, true);
    const back = await get('ann', `/api/plans/${planId}`);
    assert.strictEqual(back.status, 200);
    assert.deepStrictEqual(back.body.exercises, [{ name: 'Squat', sets: 3, reps: 5, weight: null }]);
    assert.deepStrictEqual(
      (await get('ben', `/api/friends/${names.ann}/plans`)).body.items.map((p) => p.name),
      ['Heavy'],
    );
    assert.strictEqual((await del('ann', `/api/plans/${planId}`)).status, 200);
  });

  test('routine start: empty planned rows are dropped at finish and never reach stats, PRs or the feed', async () => {
    const s = await post('ann', `/api/plans/${routineId}/start`);
    assert.strictEqual(s.status, 200);
    sessionId = s.body.id;
    const [squat, bench] = s.body.exercises;
    assert.deepStrictEqual(
      s.body.exercises.map((e) => [e.name, e.sets.length]),
      [
        ['Squat', 4],
        ['Bench Press', 2],
      ],
    );
    assert.strictEqual(squat.sets[0].targetWeight, 225);
    assert.strictEqual((await get('ann', `/api/plans/${routineId}`)).status, 200, 'routine stays');

    // Fill ONE squat row (well below the 225 target), type into another and clear it again,
    // leave bench untouched, and add one normal (non-planned) empty set.
    const setUrl = (ex, st) => `/api/sessions/${sessionId}/exercises/${ex.id}/sets/${st.id}`;
    assert.strictEqual(
      (await patch('ann', setUrl(squat, squat.sets[0]), { reps: 5, weight: 100, savedAt: new Date().toISOString() }))
        .status,
      200,
    );
    await patch('ann', setUrl(squat, squat.sets[1]), { reps: 3 });
    await patch('ann', setUrl(squat, squat.sets[1]), { reps: null });
    assert.strictEqual(
      (await post('ann', `/api/sessions/${sessionId}/exercises/${squat.id}/sets`, { id: `_manual_${tag}` })).status,
      200,
    );

    assert.strictEqual((await patch('ann', `/api/sessions/${sessionId}/finish`)).status, 200);
    assert.strictEqual((await patch('ann', `/api/sessions/${sessionId}/finish`)).status, 200, 'retry is a no-op');

    const done = await get('ann', `/api/sessions/${sessionId}`);
    assert.deepStrictEqual(
      done.body.exercises.map((e) => e.name),
      ['Squat'],
      'untouched planned exercise removed',
    );
    assert.deepStrictEqual(
      done.body.exercises[0].sets.map((st) => [st.reps, st.weight, st.targetReps]),
      [[5, 100, 8]],
      'filled planned row kept; the blank manual set is pruned too (0/empty × 0/empty)',
    );

    // Leaderboard: the 225 target never shows up; bench never shows up.
    const w = await get('ann', '/api/leaderboard/weekly');
    const me = w.body.entries.find((e) => e.username === names.ann);
    assert.strictEqual(me.consistency.days, 1);
    assert.deepStrictEqual(
      me.exercises.map((e) => e.name.toLowerCase()),
      ['squat'],
    );
    const str = await get('ann', '/api/leaderboard/strength');
    assert.ok(!JSON.stringify(str.body).toLowerCase().includes('bench'));
    assert.ok(!JSON.stringify(str.body).includes('225'));
    const sq = await get('ann', '/api/leaderboard/strength/squat');
    assert.ok(!JSON.stringify(sq.body).includes('225'), 'target weight is not a lift');

    // Friend's view of the finished workout has the same pruned shape.
    const fs = await get('ben', `/api/friends/${names.ann}/sessions`);
    assert.deepStrictEqual(
      fs.body.items.map((i) => i.id),
      [sessionId],
    );
    assert.deepStrictEqual(
      fs.body.items[0].exercises.map((e) => [e.name, e.sets.length]),
      [['Squat', 1]],
    );
    const feed = await get('ben', '/api/feed');
    assert.ok(feed.body.items.some((i) => i.id === sessionId));
  });

  test('finish with nothing logged: 409 empty_workout, nothing changes, discard deletes it', async () => {
    const s = await post('ann', `/api/plans/${routineId}/start`);
    assert.strictEqual(s.status, 200);
    const sid = s.body.id;
    // A normal set added by hand and left blank doesn't count as logged either.
    const squat = s.body.exercises[0];
    await post('ann', `/api/sessions/${sid}/exercises/${squat.id}/sets`, { id: `_blank_${tag}` });
    const fin = await patch('ann', `/api/sessions/${sid}/finish`);
    assert.strictEqual(fin.status, 409);
    assert.strictEqual(fin.body.code, 'empty_workout');
    // Rolled back: still live, planned rows still there.
    const live = await get('ann', '/api/sessions/active');
    assert.strictEqual(live.body.id, sid);
    assert.deepStrictEqual(
      live.body.exercises.map((e) => e.sets.length),
      [5, 2],
    );
    // Nothing reached history, the feed or the board.
    assert.ok(!(await get('ann', '/api/sessions')).body.some((x) => x.id === sid));
    assert.ok(!(await get('ben', '/api/feed')).body.items.some((x) => x.id === sid));
    // Discard = the existing delete of an in-progress workout.
    assert.strictEqual((await del('ann', `/api/sessions/${sid}`)).status, 200);
    assert.strictEqual((await get('ann', '/api/sessions/active')).body, null);
    const me = (await get('ann', '/api/leaderboard/weekly')).body.entries.find((e) => e.username === names.ann);
    assert.strictEqual(me.consistency.days, 1, 'still only the earlier workout counts');
  });

  test('saving a set needs reps or weight (empty_set); typing and edits are unaffected', async () => {
    const s = await post('ann', `/api/plans/${routineId}/start`);
    const sid = s.body.id;
    const [squat] = s.body.exercises;
    const url = (st) => `/api/sessions/${sid}/exercises/${squat.id}/sets/${st}`;
    const now = new Date().toISOString();
    // Untouched planned row, saved as is → refused (the client fills the target first).
    let r = await patch('ann', url(squat.sets[0].id), { savedAt: now });
    assert.strictEqual(r.status, 400);
    assert.strictEqual(r.body.code, 'empty_set');
    // 0 × 0 → refused; a normal blank row → refused.
    assert.strictEqual(
      (await patch('ann', url(squat.sets[0].id), { reps: 0, weight: 0, savedAt: now })).body.code,
      'empty_set',
    );
    await post('ann', `/api/sessions/${sid}/exercises/${squat.id}/sets`, { id: `_n_${tag}` });
    assert.strictEqual((await patch('ann', url(`_n_${tag}`), { reps: '', weight: '', savedAt: now })).status, 400);
    // What the client sends for an untouched planned row: the target values.
    r = await patch('ann', url(squat.sets[0].id), { reps: 8, weight: 225, savedAt: now });
    assert.strictEqual(r.status, 200);
    // Bodyweight (weight 0, reps > 0) is fine; so is weight with reps typed earlier.
    assert.strictEqual((await patch('ann', url(squat.sets[1].id), { reps: 12, weight: 0, savedAt: now })).status, 200);
    await patch('ann', url(squat.sets[2].id), { weight: 100 });
    assert.strictEqual(
      (await patch('ann', url(squat.sets[2].id), { savedAt: now })).status,
      200,
      'stored weight counts',
    );
    // Typing without savedAt may still clear fields on a live workout.
    assert.strictEqual((await patch('ann', url(squat.sets[3].id), { reps: null, weight: null })).status, 200);
    const live = (await get('ann', '/api/sessions/active')).body;
    assert.deepStrictEqual(
      live.exercises[0].sets.slice(0, 3).map((x) => [x.reps, x.weight, !!x.savedAt]),
      [
        [8, 225, true],
        [12, 0, true],
        [null, 100, true],
      ],
    );
    assert.strictEqual((await patch('ann', `/api/sessions/${sid}/finish`)).status, 200);
  });

  test('normal start is one-at-a-time too: 409 with activeId while a workout is live', async () => {
    const a = await post('ann', '/api/sessions', { id: `_live_${tag}`, startedAt: new Date().toISOString() });
    assert.strictEqual(a.status, 200);
    const b = await post('ann', '/api/sessions', { id: `_second_${tag}`, startedAt: new Date().toISOString() });
    assert.strictEqual(b.status, 409);
    assert.strictEqual(b.body.activeId, `_live_${tag}`);
    // A retried start (same id) also gets the 409 pointing at itself.
    assert.strictEqual(
      (await post('ann', '/api/sessions', { id: `_live_${tag}`, startedAt: new Date().toISOString() })).body.activeId,
      `_live_${tag}`,
    );
    assert.strictEqual((await post('ann', `/api/plans/${routineId}/start`)).body.activeId, `_live_${tag}`);
    // Another user is not blocked by ann's workout.
    assert.strictEqual(
      (await post('ben', '/api/sessions', { id: `_ben_${tag}`, startedAt: new Date().toISOString() })).status,
      200,
    );
    await del('ann', `/api/sessions/_live_${tag}`);
    await del('ben', `/api/sessions/_ben_${tag}`);
  });

  test('finish: typed 0/0 never saved is pruned; a partly filled planned row gets its target', async () => {
    const s = await post('ann', `/api/plans/${routineId}/start`); // Squat 4x8 @225, Bench 2x5
    const sid = s.body.id;
    const [squat, bench] = s.body.exercises;
    const url = (ex, st) => `/api/sessions/${sid}/exercises/${ex.id}/sets/${st}`;
    await patch('ann', url(squat, squat.sets[0].id), { reps: 6 }); // weight blank → 225
    await patch('ann', url(squat, squat.sets[1].id), { weight: 200 }); // reps blank → 8
    await patch('ann', url(squat, squat.sets[2].id), { reps: 0, weight: 0 }); // typed 0/0 → pruned
    await patch('ann', url(bench, bench.sets[0].id), { reps: 5 }); // no target weight → 0
    await post('ann', `/api/sessions/${sid}/exercises/${bench.id}/sets`, { id: `_z_${tag}` });
    await patch('ann', url(bench, `_z_${tag}`), { reps: '0' }); // manual 0/empty → pruned
    assert.strictEqual((await patch('ann', `/api/sessions/${sid}/finish`)).status, 200);
    const done = (await get('ann', `/api/sessions/${sid}`)).body;
    assert.deepStrictEqual(
      done.exercises.map((e) => [e.name, e.sets.map((x) => [x.reps, x.weight])]),
      [
        [
          'Squat',
          [
            [6, 225],
            [8, 200],
          ],
        ],
        ['Bench Press', [[5, 0]]],
      ],
    );
  });

  test('guarded discard: never a finished workout; "empty" refuses one with logged sets', async () => {
    // Finished → 409 already_finished for both modes, and the workout stays.
    const fin = (await get('ann', '/api/sessions')).body[0];
    for (const m of ['1', 'empty']) {
      const r = await del('ann', `/api/sessions/${fin.id}?discard=${m}`);
      assert.strictEqual(r.status, 409);
      assert.strictEqual(r.body.code, 'already_finished');
    }
    assert.strictEqual((await get('ann', `/api/sessions/${fin.id}`)).status, 200);
    // Live with a logged set (e.g. saved on another device): "empty" refuses, "1" deletes.
    const s = await post('ann', '/api/sessions', { id: `_d_${tag}`, startedAt: new Date().toISOString() });
    assert.strictEqual(s.status, 200);
    await post('ann', `/api/sessions/_d_${tag}/exercises`, { id: `_dx_${tag}`, name: 'Squat' });
    await post('ann', `/api/sessions/_d_${tag}/exercises/_dx_${tag}/sets`, { id: `_ds_${tag}` });
    await patch('ann', `/api/sessions/_d_${tag}/exercises/_dx_${tag}/sets/_ds_${tag}`, { reps: 5, weight: 100 });
    const e = await del('ann', `/api/sessions/_d_${tag}?discard=empty`);
    assert.strictEqual(e.status, 409);
    assert.strictEqual(e.body.code, 'has_sets');
    assert.strictEqual((await get('ann', '/api/sessions/active')).body.id, `_d_${tag}`, 'still there');
    assert.strictEqual((await del('ben', `/api/sessions/_d_${tag}?discard=1`)).status, 404, 'not yours');
    assert.strictEqual((await del('ann', `/api/sessions/_d_${tag}?discard=bogus`)).status, 400);
    const ok = await del('ann', `/api/sessions/_d_${tag}?discard=1`);
    assert.strictEqual(ok.status, 200);
    assert.strictEqual(ok.body.planRestored, false);
    assert.strictEqual((await get('ann', '/api/sessions/active')).body, null);
  });

  test('finishing a workout started from a one-off plan keeps the plan (done), friends still see it; "Delete it" removes it', async () => {
    const p = await post('ann', '/api/plans', {
      kind: 'plan',
      name: 'Kept',
      plannedFor: await dayOffset(0),
      exercises: [{ name: 'Squat', sets: 1, reps: 5 }],
    });
    const s = await post('ann', `/api/plans/${p.body.id}/start`);
    const ex = s.body.exercises[0];
    await patch('ann', `/api/sessions/${s.body.id}/exercises/${ex.id}/sets/${ex.sets[0].id}`, { reps: 5, weight: 50 });
    const fin = await patch('ann', `/api/sessions/${s.body.id}/finish`);
    assert.strictEqual(fin.status, 200);
    assert.strictEqual(fin.body.keptPlanId, p.body.id, 'finish says which plan was kept');
    // A retried finish is a no-op and says nothing about the plan.
    assert.deepStrictEqual((await patch('ann', `/api/sessions/${s.body.id}/finish`)).body, { ok: true });

    // Owner: back in the list, marked done; readable, editable.
    const mine = (await get('ann', '/api/plans')).body.plans;
    assert.deepStrictEqual(
      mine.map((x) => [x.id, x.done]),
      [[p.body.id, true]],
    );
    assert.strictEqual((await get('ann', `/api/plans/${p.body.id}`)).body.done, true);
    // Friends: still in their friend's plans and the feed, marked done.
    const fp = (await get('ben', `/api/friends/${names.ann}/plans`)).body.items;
    assert.deepStrictEqual(
      fp.map((x) => [x.name, x.done]),
      [['Kept', true]],
    );
    assert.deepStrictEqual(
      (await get('ben', '/api/feed/planned')).body.items.map((x) => [x.name, x.done]),
      [['Kept', true]],
    );
    // A friend can still start their own copy of it; ann's plan is untouched.
    const copy = await post('ben', `/api/plans/${p.body.id}/start`);
    assert.strictEqual(copy.status, 200, JSON.stringify(copy.body));
    assert.strictEqual((await del('ben', `/api/sessions/${copy.body.id}?discard=1`)).status, 200);
    assert.strictEqual((await get('ann', `/api/plans/${p.body.id}`)).body.done, true);
    // Not done = never had a workout, or its workout is still live: no done key.
    const fresh = await post('ann', '/api/plans', {
      kind: 'plan',
      plannedFor: await dayOffset(1),
      exercises: squatBench,
    });
    assert.strictEqual(fresh.body.done, undefined);
    assert.strictEqual((await del('ann', `/api/plans/${fresh.body.id}`)).status, 200);

    // "Delete it": the plan goes; the workout stays.
    assert.strictEqual((await del('ann', `/api/plans/${p.body.id}`)).status, 200);
    assert.strictEqual((await pool.query('SELECT 1 FROM plans WHERE id = $1', [p.body.id])).rows.length, 0);
    assert.strictEqual((await get('ann', `/api/sessions/${s.body.id}`)).status, 200);
    assert.deepStrictEqual((await get('ben', `/api/friends/${names.ann}/plans`)).body.items, []);
  });

  test('a done plan: deleting its workout makes it not done; it can be started again', async () => {
    const p = await post('ann', '/api/plans', {
      kind: 'plan',
      plannedFor: await dayOffset(0),
      exercises: [{ name: 'Squat', sets: 1, reps: 5 }],
    });
    const run = async () => {
      const s = await post('ann', `/api/plans/${p.body.id}/start`);
      assert.strictEqual(s.status, 200, JSON.stringify(s.body));
      const ex = s.body.exercises[0];
      await patch('ann', `/api/sessions/${s.body.id}/exercises/${ex.id}/sets/${ex.sets[0].id}`, {
        reps: 5,
        weight: 50,
      });
      assert.strictEqual((await patch('ann', `/api/sessions/${s.body.id}/finish`)).body.keptPlanId, p.body.id);
      return s.body.id;
    };
    const first = await run();
    const second = await run(); // started again from done: hidden while live, done again after
    assert.notStrictEqual(first, second);
    assert.strictEqual((await get('ann', `/api/plans/${p.body.id}`)).body.done, true);
    assert.strictEqual((await del('ann', `/api/sessions/${second}`)).status, 200);
    const back = await get('ann', `/api/plans/${p.body.id}`);
    assert.strictEqual(back.status, 200);
    assert.strictEqual(back.body.done, undefined, 'its workout is gone: not done any more');
    await del('ann', `/api/sessions/${first}`);
    assert.strictEqual((await del('ann', `/api/plans/${p.body.id}`)).status, 200);
  });

  test('done plans do not count toward the plan cap', async () => {
    const r = await pool.query(
      'INSERT INTO sessions (id, started_at, finished_at, user_id) VALUES ($1, NOW(), NOW(), $2) RETURNING id',
      [`_cap_${tag}`, U.dan.id],
    );
    await pool.query(
      `INSERT INTO plans (user_id, kind, planned_for, started_session_id)
       SELECT $1, 'plan', CURRENT_DATE, $2 FROM generate_series(1, 200)`,
      [U.dan.id, r.rows[0].id],
    );
    const c = await post('dan', '/api/plans', { kind: 'plan', plannedFor: await dayOffset(1), exercises: squatBench });
    assert.strictEqual(c.status, 200, JSON.stringify(c.body));
    await pool.query('DELETE FROM plans WHERE user_id = $1', [U.dan.id]);
    await pool.query('DELETE FROM sessions WHERE user_id = $1', [U.dan.id]);
  });

  test('delete a routine; deleting twice is 404', async () => {
    assert.strictEqual((await del('ann', `/api/plans/${routineId}`)).status, 200);
    assert.strictEqual((await del('ann', `/api/plans/${routineId}`)).status, 404);
    assert.deepStrictEqual((await get('ann', '/api/plans')).body, { plans: [], routines: [] });
  });
});
