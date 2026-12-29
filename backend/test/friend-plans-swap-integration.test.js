// Integration tests for starting a FRIEND's plan and for swapping an exercise
// in a live workout, against the REAL test DB. Throwaway users have the
// prefix "zzfs_" and are deleted afterwards.
// Safety: only run when DATABASE_URL names a *_test database (never prod).
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert');

const { skip, makeUser } = require('./helpers/db');

const request = require('supertest');
const pool = require('../src/db/pool');
const app = require('../src/app');

const tag = Math.random().toString(36).slice(2, 8);
const names = { ann: `zzfs_ann_${tag}`, ben: `zzfs_ben_${tag}`, cat: `zzfs_cat_${tag}`, dan: `zzfs_dan_${tag}` };
const U = {};

const auth = (who) => ({ Authorization: `Bearer ${U[who].token}` });
const get = (who, url) => request(app).get(url).set(auth(who));
const post = (who, url, body) =>
  request(app)
    .post(url)
    .set(auth(who))
    .send(body || {});
const patch = (who, url, body) =>
  request(app)
    .patch(url)
    .set(auth(who))
    .send(body || {});
const del = (who, url) => request(app).delete(url).set(auth(who));

async function dayOffset(n) {
  const { TIMEZONE } = require('../src/leaderboard/points');
  const r = await pool.query(`SELECT to_char((NOW() AT TIME ZONE $1)::date + $2::int, 'YYYY-MM-DD') AS d`, [
    TIMEZONE,
    n,
  ]);
  return r.rows[0].d;
}

const pushDay = [
  { name: 'Bench Press', sets: 3, reps: 5, weight: 185 },
  { name: 'Overhead Press', sets: 2, reps: 8 },
];
const now = () => new Date().toISOString();
const setUrl = (sid, ex, st) => `/api/sessions/${sid}/exercises/${ex.id}/sets/${st.id}`;
const swap = (who, sid, exId, name) => post(who, `/api/sessions/${sid}/exercises/${exId}/swap`, { name });
const shape = (sess) =>
  sess.exercises.map((e) => [e.name, e.sets.map((s) => [s.reps, s.weight, s.targetReps, s.targetWeight, !!s.savedAt])]);

describe('friend plans + exercise swap (integration, real test DB)', { skip }, () => {
  before(async () => {
    await pool.query("DELETE FROM users WHERE username LIKE 'zzfs\\_%'");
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

  let planId, routineId, pastId;

  test('friends see the plan id they need to start it (feed + profile)', async () => {
    const c = await post('ann', '/api/plans', {
      kind: 'plan',
      name: 'Push day',
      plannedFor: await dayOffset(1),
      exercises: pushDay,
    });
    assert.strictEqual(c.status, 200, JSON.stringify(c.body));
    planId = c.body.id;
    routineId = (await post('ann', '/api/plans', { kind: 'routine', name: 'Secret', exercises: pushDay })).body.id;
    pastId = (await post('ann', '/api/plans', { kind: 'plan', plannedFor: await dayOffset(-1), exercises: pushDay }))
      .body.id;
    const feed = await get('ben', '/api/feed/planned');
    assert.deepStrictEqual(
      feed.body.items.map((p) => [p.id, p.username, p.kind]),
      [[planId, names.ann, undefined]],
    );
    const prof = await get('ben', `/api/friends/${names.ann}/plans`);
    assert.deepStrictEqual(
      prof.body.items.map((p) => p.id),
      [planId],
    );
  });

  test('friend start: non-friends, pending, routines, past plans → 404', async () => {
    for (const who of ['cat', 'dan']) {
      assert.strictEqual((await post(who, `/api/plans/${planId}/start`)).status, 404, who);
    }
    assert.strictEqual((await post('ben', `/api/plans/${routineId}/start`)).status, 404, 'routines stay private');
    assert.strictEqual(
      (await post('ben', `/api/plans/${pastId}/start`)).status,
      404,
      'a past plan is not visible to friends',
    );
    for (const who of ['ben', 'cat', 'dan']) {
      assert.strictEqual((await get(who, '/api/sessions/active')).body, null, `${who}: nothing was created`);
    }
  });

  let benSession;

  test("friend start copies the plan into the friend's own live workout, plan untouched", async () => {
    const s = await post('ben', `/api/plans/${planId}/start`);
    assert.strictEqual(s.status, 200, JSON.stringify(s.body));
    benSession = s.body;
    assert.strictEqual(s.body.fromUsername, names.ann);
    assert.strictEqual(s.body.finishedAt, null);
    assert.deepStrictEqual(shape(s.body), [
      [
        'Bench Press',
        [
          [null, null, 5, 185, false],
          [null, null, 5, 185, false],
          [null, null, 5, 185, false],
        ],
      ],
      [
        'Overhead Press',
        [
          [null, null, 8, null, false],
          [null, null, 8, null, false],
        ],
      ],
    ]);
    const act = await get('ben', '/api/sessions/active');
    assert.strictEqual(act.body.id, s.body.id);
    assert.strictEqual(act.body.fromUsername, names.ann);
    // ann's plan: not consumed, not changed, still visible to her and to friends.
    const mine = await get('ann', `/api/plans/${planId}`);
    assert.strictEqual(mine.status, 200);
    assert.deepStrictEqual(
      mine.body.exercises,
      pushDay.map((e) => ({ weight: null, ...e })),
    );
    assert.deepStrictEqual(
      (await get('ben', '/api/feed/planned')).body.items.map((p) => p.id),
      [planId],
    );
    const row = await pool.query('SELECT started_session_id FROM plans WHERE id = $1', [planId]);
    assert.strictEqual(row.rows[0].started_session_id, null);
    // ann can still start her own plan, which uses it up as before.
    assert.strictEqual((await get('ann', '/api/sessions/active')).body, null);
  });

  test('friend start: 409 with activeId while the friend already has a live workout', async () => {
    const again = await post('ben', `/api/plans/${planId}/start`);
    assert.strictEqual(again.status, 409);
    assert.strictEqual(again.body.activeId, benSession.id);
  });

  test("discarding a workout started from a friend's plan leaves the friend's plan intact", async () => {
    const d = await del('ben', `/api/sessions/${benSession.id}?discard=empty`);
    assert.strictEqual(d.status, 200);
    assert.strictEqual(d.body.planRestored, false);
    const mine = await get('ann', `/api/plans/${planId}`);
    assert.strictEqual(mine.status, 200);
    assert.deepStrictEqual(
      (await get('ann', '/api/plans')).body.plans.map((p) => p.id).sort(),
      [planId, pastId].sort(),
    );
  });

  test("finishing a friend-started workout never deletes the friend's plan; own start still consumes", async () => {
    const s = await post('ben', `/api/plans/${planId}/start`);
    assert.strictEqual(s.status, 200);
    const [bench] = s.body.exercises;
    assert.strictEqual(
      (await patch('ben', setUrl(s.body.id, bench, bench.sets[0]), { reps: 5, weight: 185, savedAt: now() })).status,
      200,
    );
    assert.strictEqual((await patch('ben', `/api/sessions/${s.body.id}/finish`)).status, 200);
    const done = await get('ben', `/api/sessions/${s.body.id}`);
    assert.deepStrictEqual(shape(done.body), [['Bench Press', [[5, 185, 5, 185, true]]]], 'finish prune applies');
    assert.strictEqual((await get('ann', `/api/plans/${planId}`)).status, 200, "ann's plan survives ben's finish");

    // ann starts her own plan (soft-consumed), ben can no longer see/start it.
    const own = await post('ann', `/api/plans/${planId}/start`);
    assert.strictEqual(own.status, 200);
    assert.strictEqual(own.body.fromUsername, null);
    assert.strictEqual((await post('ben', `/api/plans/${planId}/start`)).status, 404);
    const d = await del('ann', `/api/sessions/${own.body.id}?discard=empty`);
    assert.strictEqual(d.body.planRestored, true);
  });

  // ── swap ──────────────────────────────────────────────────────────────────

  let sid;
  async function freshWorkout() {
    const act = (await get('ann', '/api/sessions/active')).body;
    if (act) await del('ann', `/api/sessions/${act.id}?discard=1`);
    const s = await post('ann', `/api/plans/${routineId}/start`);
    assert.strictEqual(s.status, 200);
    sid = s.body.id;
    return s.body;
  }

  test('swap with no saved sets: renamed in place, same id/position, reps kept, weights dropped', async () => {
    const s = await freshWorkout();
    const [bench, ohp] = s.exercises;
    await patch('ann', setUrl(sid, bench, bench.sets[1]), { reps: 6, weight: 135 }); // typed, unsaved
    const r = await swap('ann', sid, bench.id, 'dumbbell press');
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.mode, 'renamed');
    assert.strictEqual(r.body.exerciseId, bench.id);
    assert.deepStrictEqual(
      r.body.session.exercises.map((e) => e.id),
      [bench.id, ohp.id],
    );
    assert.deepStrictEqual(shape(r.body.session)[0], [
      'Dumbbell Press',
      [
        [null, null, 5, null, false],
        [6, null, 5, null, false],
        [null, null, 5, null, false],
      ],
    ]);
    assert.deepStrictEqual(
      r.body.session.exercises[0].sets.map((x) => x.id),
      bench.sets.map((x) => x.id),
      'same rows',
    );
    assert.deepStrictEqual(shape((await get('ann', '/api/sessions/active')).body), shape(r.body.session));
  });

  test('swap with some saved sets: saved stay, new exercise inserted right after with the rest', async () => {
    const s = await freshWorkout();
    const [bench, ohp] = s.exercises;
    // Add a third exercise so we can check it moves down one.
    assert.strictEqual(
      (await post('ann', `/api/sessions/${sid}/exercises`, { id: `_curl_${tag}`, name: 'Curl' })).status,
      200,
    );
    await patch('ann', setUrl(sid, bench, bench.sets[0]), { reps: 5, weight: 185, savedAt: now() });
    await patch('ann', setUrl(sid, bench, bench.sets[1]), { reps: 4, weight: 175, savedAt: now() });
    const r = await swap('ann', sid, bench.id, 'Dumbbell Press');
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.mode, 'split');
    const ex = r.body.session.exercises;
    assert.deepStrictEqual(
      ex.map((e) => e.name),
      ['Bench Press', 'Dumbbell Press', 'Overhead Press', 'Curl'],
    );
    assert.strictEqual(ex[0].id, bench.id);
    assert.strictEqual(ex[1].id, r.body.exerciseId);
    assert.strictEqual(ex[2].id, ohp.id);
    assert.deepStrictEqual(shape(r.body.session).slice(0, 2), [
      [
        'Bench Press',
        [
          [5, 185, 5, 185, true],
          [4, 175, 5, 185, true],
        ],
      ],
      ['Dumbbell Press', [[null, null, 5, null, false]]],
    ]);
    assert.strictEqual(ex[1].sets[0].id, bench.sets[2].id, 'the unsaved row itself moved');
    // A save / typed value that lands late, still aimed at the OLD exercise, must
    // not answer ok (it would update nothing): 409 moved, with where it went.
    for (const body of [{ reps: 5, weight: 185, savedAt: now() }, { reps: 4 }]) {
      const late = await patch('ann', setUrl(sid, bench, bench.sets[2]), body);
      assert.strictEqual(late.status, 409, JSON.stringify(body));
      assert.strictEqual(late.body.code, 'moved');
      assert.strictEqual(late.body.exId, r.body.exerciseId);
    }
    assert.strictEqual(
      (await patch('ann', setUrl(sid, bench, { id: `_ghost_${tag}` }), { reps: 4 })).status,
      404,
      'unknown set: 404',
    );
    assert.strictEqual(
      (await get('ann', '/api/sessions/active')).body.exercises[1].sets[0].reps,
      null,
      'nothing was written',
    );
    // Reload keeps the order.
    assert.deepStrictEqual(
      (await get('ann', '/api/sessions/active')).body.exercises.map((e) => e.name),
      ['Bench Press', 'Dumbbell Press', 'Overhead Press', 'Curl'],
    );
    // A retry is harmless (nothing unsaved left; the new name now collides → merge of nothing).
    const again = await swap('ann', sid, bench.id, 'Dumbbell Press');
    assert.strictEqual(again.status, 200);
    assert.deepStrictEqual(shape(again.body.session), shape(r.body.session));
  });

  test('swap to an exercise already in the workout merges the unsaved rows into it', async () => {
    const s = await freshWorkout();
    const [bench, ohp] = s.exercises;
    await patch('ann', setUrl(sid, bench, bench.sets[0]), { reps: 5, weight: 185, savedAt: now() });
    const r = await swap('ann', sid, bench.id, 'OVERHEAD press');
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.mode, 'merged');
    assert.strictEqual(r.body.exerciseId, ohp.id);
    assert.deepStrictEqual(shape(r.body.session), [
      ['Bench Press', [[5, 185, 5, 185, true]]],
      [
        'Overhead Press',
        [
          [null, null, 8, null, false],
          [null, null, 8, null, false],
          [null, null, 5, null, false],
          [null, null, 5, null, false],
        ],
      ],
    ]);
    // Nothing saved on the source → merge removes it.
    const s2 = await freshWorkout();
    const r2 = await swap('ann', sid, s2.exercises[0].id, 'Overhead Press');
    assert.strictEqual(r2.body.mode, 'merged');
    const late = await patch('ann', setUrl(sid, s2.exercises[0], s2.exercises[0].sets[0]), { reps: 5, savedAt: now() });
    assert.strictEqual(late.status, 409, 'late save to a merged-away exercise');
    assert.strictEqual(late.body.code, 'moved');
    assert.deepStrictEqual(
      r2.body.session.exercises.map((e) => [e.name, e.sets.length]),
      [['Overhead Press', 5]],
    );
  });

  test('swap: validation, same exercise, other user 404, finished 409', async () => {
    const s = await freshWorkout();
    const [bench] = s.exercises;
    assert.strictEqual((await swap('ann', sid, bench.id, '')).status, 400);
    assert.strictEqual((await swap('ann', sid, bench.id, 'x'.repeat(61))).status, 400);
    assert.strictEqual((await swap('ann', sid, bench.id, '...')).status, 400);
    assert.strictEqual((await swap('ann', sid, bench.id, 'bench press')).status, 400, 'same exercise');
    assert.strictEqual((await swap('ann', sid, 'nope', 'Squat')).status, 404);
    for (const who of ['ben', 'dan']) {
      assert.strictEqual((await swap(who, sid, bench.id, 'Squat')).status, 404, who);
    }
    await patch('ann', setUrl(sid, bench, bench.sets[0]), { reps: 5, weight: 185, savedAt: now() });
    assert.strictEqual((await patch('ann', `/api/sessions/${sid}/finish`)).status, 200);
    const f = await swap('ann', sid, bench.id, 'Squat');
    assert.strictEqual(f.status, 409);
    assert.strictEqual(f.body.code, 'already_finished');
    assert.deepStrictEqual(
      (await get('ann', `/api/sessions/${sid}`)).body.exercises.map((e) => e.name),
      ['Bench Press'],
    );
  });

  // ── reorder ───────────────────────────────────────────────────────────────

  const order = (who, id, ids) => request(app).put(`/api/sessions/${id}/exercises/order`).set(auth(who)).send({ ids });

  test('reorder persists, sets (saved, unsaved, typed) move with their exercise, and finish keeps it', async () => {
    const s = await freshWorkout();
    const [bench, ohp] = s.exercises;
    assert.strictEqual(
      (await post('ann', `/api/sessions/${sid}/exercises`, { id: `_row_${tag}`, name: 'Seated Row' })).status,
      200,
    );
    await patch('ann', setUrl(sid, bench, bench.sets[0]), { reps: 5, weight: 185, savedAt: now() });
    await patch('ann', setUrl(sid, bench, bench.sets[1]), { reps: 3 }); // typed, unsaved
    const r = await order('ann', sid, [`_row_${tag}`, bench.id, ohp.id]);
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const act = (await get('ann', '/api/sessions/active')).body;
    assert.deepStrictEqual(
      act.exercises.map((e) => e.name),
      ['Seated Row', 'Bench Press', 'Overhead Press'],
    );
    assert.deepStrictEqual(shape(act)[1], [
      'Bench Press',
      [
        [5, 185, 5, 185, true],
        [3, null, 5, 185, false],
        [null, null, 5, 185, false],
      ],
    ]);
    // A new exercise still goes to the end.
    await post('ann', `/api/sessions/${sid}/exercises`, { id: `_curl2_${tag}`, name: 'Curl' });
    assert.strictEqual((await patch('ann', `/api/sessions/${sid}/finish`)).status, 200);
    const done = (await get('ann', `/api/sessions/${sid}`)).body;
    assert.deepStrictEqual(
      done.exercises.map((e) => e.name),
      ['Seated Row', 'Bench Press', 'Curl'],
      'order kept; untouched planned OHP pruned (set-less exercises stay, as before)',
    );
    // History order: check with something logged in two exercises.
    const s2 = await freshWorkout();
    const [b2, o2] = s2.exercises;
    await patch('ann', setUrl(sid, b2, b2.sets[0]), { reps: 5, weight: 100, savedAt: now() });
    await patch('ann', setUrl(sid, o2, o2.sets[0]), { reps: 8, weight: 60, savedAt: now() });
    assert.strictEqual((await order('ann', sid, [o2.id, b2.id])).status, 200);
    assert.strictEqual((await patch('ann', `/api/sessions/${sid}/finish`)).status, 200);
    assert.deepStrictEqual(
      (await get('ann', `/api/sessions/${sid}`)).body.exercises.map((e) => e.name),
      ['Overhead Press', 'Bench Press'],
      'finished history keeps the order',
    );
  });

  test("reorder: other user 404, finished 409, ids not exactly the workout's → 400", async () => {
    const s = await freshWorkout();
    const ids = s.exercises.map((e) => e.id);
    for (const who of ['ben', 'dan']) assert.strictEqual((await order(who, sid, ids)).status, 404, who);
    assert.strictEqual((await order('ann', `nope_${tag}`, ids)).status, 404);
    for (const bad of [[], 'x', [1, 2], [ids[0]], [ids[0], ids[0]], [...ids, '_other'], [ids[0], '_other']]) {
      const r = await order('ann', sid, bad);
      assert.strictEqual(r.status, 400, JSON.stringify(bad));
    }
    // Another of ann's own sessions' exercise id is rejected too.
    const finishedEx = (await get('ann', '/api/sessions')).body[0].exercises[0].id;
    assert.strictEqual((await order('ann', sid, [ids[1], finishedEx])).status, 400);
    assert.deepStrictEqual(
      (await get('ann', '/api/sessions/active')).body.exercises.map((e) => e.id),
      ids,
      'unchanged',
    );
    // Finished → 409.
    const [b] = s.exercises;
    await patch('ann', setUrl(sid, b, b.sets[0]), { reps: 5, weight: 100, savedAt: now() });
    await patch('ann', `/api/sessions/${sid}/finish`);
    const f = await order('ann', sid, [...ids].reverse());
    assert.strictEqual(f.status, 409);
    assert.strictEqual(f.body.code, 'already_finished');
  });

  test('reorder works together with swap (split inserts right after, then reorder)', async () => {
    const s = await freshWorkout();
    const [bench, ohp] = s.exercises;
    await patch('ann', setUrl(sid, bench, bench.sets[0]), { reps: 5, weight: 185, savedAt: now() });
    assert.strictEqual((await order('ann', sid, [ohp.id, bench.id])).status, 200);
    const sw = await swap('ann', sid, bench.id, 'Dumbbell Press');
    assert.strictEqual(sw.body.mode, 'split');
    assert.deepStrictEqual(
      sw.body.session.exercises.map((e) => e.name),
      ['Overhead Press', 'Bench Press', 'Dumbbell Press'],
    );
    const dbId = sw.body.exerciseId;
    assert.strictEqual((await order('ann', sid, [dbId, ohp.id, bench.id])).status, 200);
    const act = (await get('ann', '/api/sessions/active')).body;
    assert.deepStrictEqual(shape(act), [
      [
        'Dumbbell Press',
        [
          [null, null, 5, null, false],
          [null, null, 5, null, false],
        ],
      ],
      [
        'Overhead Press',
        [
          [null, null, 8, null, false],
          [null, null, 8, null, false],
        ],
      ],
      ['Bench Press', [[5, 185, 5, 185, true]]],
    ]);
    // Swap after a reorder renames in place at its new spot.
    const r2 = await swap('ann', sid, ohp.id, 'Push Press');
    assert.strictEqual(r2.body.mode, 'renamed');
    assert.deepStrictEqual(
      r2.body.session.exercises.map((e) => e.name),
      ['Dumbbell Press', 'Push Press', 'Bench Press'],
    );
    await del('ann', `/api/sessions/${sid}?discard=1`);
  });

  // ── live-screen writes after the workout was finished elsewhere ──────────

  test('finished elsewhere: swap/reorder of a PRUNED exercise → 409 already_finished, not 404', async () => {
    const s = await freshWorkout();
    const [bench, ohp] = s.exercises;
    await patch('ann', setUrl(sid, bench, bench.sets[0]), { reps: 5, weight: 185, savedAt: now() });
    assert.strictEqual((await patch('ann', `/api/sessions/${sid}/finish`)).status, 200);
    // OHP was all planned rows → pruned at finish.
    assert.deepStrictEqual(
      (await get('ann', `/api/sessions/${sid}`)).body.exercises.map((e) => e.name),
      ['Bench Press'],
    );
    const sw = await swap('ann', sid, ohp.id, 'Push Press');
    assert.strictEqual(sw.status, 409);
    assert.strictEqual(sw.body.code, 'already_finished');
    const ord = await order('ann', sid, [ohp.id, bench.id]);
    assert.strictEqual(ord.status, 409);
    assert.strictEqual(ord.body.code, 'already_finished');
    assert.strictEqual((await swap('ben', sid, ohp.id, 'Push Press')).status, 404, 'still 404 for others');
  });

  test('live-flagged writes to a finished workout → 409, nothing changes; the edit flow (no flag) still works', async () => {
    const s = await freshWorkout();
    const [bench, ohp] = s.exercises;
    await patch('ann', setUrl(sid, bench, bench.sets[0]), { reps: 5, weight: 185, savedAt: now() });
    await patch('ann', setUrl(sid, bench, bench.sets[1]), { reps: 3, weight: 100, savedAt: now() });
    assert.strictEqual((await patch('ann', `/api/sessions/${sid}/finish`)).status, 200);
    const before = (await get('ann', `/api/sessions/${sid}`)).body;
    const b = before.exercises[0];
    const live = (url) => `${url}?live=1`;
    const tries = [
      () => del('ann', live(`/api/sessions/${sid}/exercises/${b.id}`)),
      () => post('ann', live(`/api/sessions/${sid}/exercises/${b.id}/sets`), { id: `_ls_${tag}` }),
      () => patch('ann', live(setUrl(sid, b, b.sets[0])), { reps: 9 }),
      () => patch('ann', live(setUrl(sid, b, b.sets[0])), { reps: 9, weight: 9, savedAt: now() }),
      () => del('ann', live(setUrl(sid, b, b.sets[1]))),
      () => post('ann', live(`/api/sessions/${sid}/exercises`), { id: `_lx_${tag}`, name: 'Curl' }),
      // a save to a planned row that finish pruned (OHP) — finished, not "moved"/404
      () => patch('ann', live(setUrl(sid, ohp, ohp.sets[0])), { reps: 8, savedAt: now() }),
      () =>
        request(app)
          .patch(setUrl(sid, b, b.sets[0]))
          .set(auth('ann'))
          .set('X-Live', '1')
          .send({ reps: 9 }),
    ];
    for (const t of tries) {
      const r = await t();
      assert.strictEqual(r.status, 409, `${r.req.method} ${r.req.path}`);
      assert.strictEqual(r.body.code, 'already_finished');
    }
    const after = (await get('ann', `/api/sessions/${sid}`)).body;
    assert.deepStrictEqual(after, before, 'history untouched (not even edited_at)');
    // Edit flow (no flag), inside the edit window: unchanged behaviour.
    assert.strictEqual((await patch('ann', setUrl(sid, b, b.sets[0]), { reps: 6 })).status, 200);
    assert.strictEqual(
      (await post('ann', `/api/sessions/${sid}/exercises/${b.id}/sets`, { id: `_es_${tag}` })).status,
      200,
    );
    assert.strictEqual((await del('ann', setUrl(sid, b, { id: `_es_${tag}` }))).status, 200);
    const edited = (await get('ann', `/api/sessions/${sid}`)).body;
    assert.strictEqual(edited.exercises[0].sets[0].reps, 6);
    assert.ok(edited.editedAt, 'edit flow marks it edited');
    // On a LIVE workout the flag changes nothing.
    const s2 = await freshWorkout();
    const e2 = s2.exercises[0];
    assert.strictEqual(
      (await patch('ann', live(setUrl(sid, e2, e2.sets[0])), { reps: 5, weight: 50, savedAt: now() })).status,
      200,
    );
    assert.strictEqual(
      (await post('ann', live(`/api/sessions/${sid}/exercises/${e2.id}/sets`), { id: `_ls2_${tag}` })).status,
      200,
    );
    assert.strictEqual((await del('ann', live(setUrl(sid, e2, { id: `_ls2_${tag}` })))).status, 200);
    assert.strictEqual((await del('ann', live(`/api/sessions/${sid}/exercises/${s2.exercises[1].id}`))).status, 200);
    await del('ann', `/api/sessions/${sid}?discard=1`);
  });

  test('a live write racing a finish on another device: atomic, 409 and nothing written', async () => {
    const s = await freshWorkout();
    const [bench] = s.exercises;
    await patch('ann', setUrl(sid, bench, bench.sets[0]), { reps: 5, weight: 185, savedAt: now() });
    // "Another device" is mid-finish: its UPDATE holds the session row, uncommitted.
    const other = await pool.connect();
    try {
      await other.query('BEGIN');
      await other.query('UPDATE sessions SET finished_at = NOW() WHERE id = $1', [sid]);
      // The live write passes the early check (finish not committed yet) and
      // must then wait on the row and see the finished workout.
      const pending = [
        patch('ann', `${setUrl(sid, bench, bench.sets[1])}?live=1`, { reps: 9, weight: 9 }).then((r) => r),
        post('ann', `/api/sessions/${sid}/exercises/${bench.id}/sets?live=1`, { id: `_race_${tag}` }).then((r) => r),
        del('ann', `${setUrl(sid, bench, bench.sets[2])}?live=1`).then((r) => r),
      ];
      await new Promise((r) => setTimeout(r, 300));
      await other.query('COMMIT');
      for (const r of await Promise.all(pending)) {
        assert.strictEqual(r.status, 409, `${r.req.method} ${r.req.path} ${JSON.stringify(r.body)}`);
        assert.strictEqual(r.body.code, 'already_finished');
      }
    } finally {
      other.release();
    }
    const after = (await get('ann', `/api/sessions/${sid}`)).body;
    assert.deepStrictEqual(
      after.exercises[0].sets.map((x) => [x.id, x.reps, x.weight]),
      bench.sets.map((x, i) => [x.id, i === 0 ? 5 : null, i === 0 ? 185 : null]),
      'nothing written, nothing removed',
    );
    assert.strictEqual(after.editedAt, null);
  });

  test('discarded on another device: live writes are 404 (the client reloads and drops the ghost)', async () => {
    const s = await freshWorkout();
    const [bench] = s.exercises;
    assert.strictEqual((await del('ann', `/api/sessions/${sid}?discard=1`)).status, 200);
    const live = (url) => `${url}?live=1`;
    for (const r of [
      await patch('ann', live(setUrl(sid, bench, bench.sets[0])), { reps: 5 }),
      await patch('ann', live(setUrl(sid, bench, bench.sets[0])), { reps: 5, weight: 5, savedAt: now() }),
      await post('ann', live(`/api/sessions/${sid}/exercises/${bench.id}/sets`), { id: `_dx_${tag}` }),
      await del('ann', live(setUrl(sid, bench, bench.sets[1]))),
      await del('ann', live(`/api/sessions/${sid}/exercises/${bench.id}`)),
      await post('ann', live(`/api/sessions/${sid}/exercises`), { id: `_dy_${tag}`, name: 'Curl' }),
      await swap('ann', sid, bench.id, 'Push Press'),
      await order('ann', sid, [bench.id]),
    ])
      assert.strictEqual(r.status, 404, `${r.req.method} ${r.req.path}`);
    assert.strictEqual((await get('ann', '/api/sessions/active')).body, null);
  });

  test('stats attribution after a swap: saved sets stay with the old exercise', async () => {
    // A clean user so the board only has this workout.
    const s = await post('ben', '/api/plans/' + planId + '/start');
    assert.strictEqual(s.status, 200, JSON.stringify(s.body));
    const id = s.body.id;
    const [bench] = s.body.exercises;
    await patch('ben', setUrl(id, bench, bench.sets[0]), { reps: 5, weight: 185, savedAt: now() });
    const r = await swap('ben', id, bench.id, 'Dumbbell Press');
    assert.strictEqual(r.body.mode, 'split');
    const db = r.body.session.exercises[1];
    assert.deepStrictEqual(
      db.sets.map((x) => [x.targetReps, x.targetWeight]),
      [
        [5, null],
        [5, null],
      ],
    );
    // Do one DB press set with no weight typed: blank weight → 0, NOT the 185 bench target.
    await patch('ben', setUrl(id, db, db.sets[0]), { reps: 10, weight: 60, savedAt: now() });
    await patch('ben', setUrl(id, db, db.sets[1]), { reps: 8 }); // typed, unsaved: finish fills weight 0
    assert.strictEqual((await patch('ben', `/api/sessions/${id}/finish`)).status, 200);

    const done = await get('ben', `/api/sessions/${id}`);
    assert.deepStrictEqual(
      done.body.exercises.map((e) => [e.name, e.sets.map((x) => [x.reps, x.weight])]),
      [
        ['Bench Press', [[5, 185]]],
        [
          'Dumbbell Press',
          [
            [10, 60],
            [8, 0],
          ],
        ],
      ],
    );
    // Leaderboard: both exercises, each with its own lifts only.
    const lifts = async (ex) => {
      const b = (await get('ben', `/api/leaderboard/strength/${encodeURIComponent(ex)}`)).body;
      return [...b.entries, ...b.unverified].filter((e) => e.username === names.ben).map((e) => e.weight);
    };
    const benchLifts = await lifts('Bench Press');
    const dbLifts = await lifts('Dumbbell Press');
    assert.ok(benchLifts.length && benchLifts.every((w) => w === 185), JSON.stringify(benchLifts));
    assert.deepStrictEqual(dbLifts, [60]);
    const w = await get('ben', '/api/leaderboard/weekly');
    const me = w.body.entries.find((e) => e.username === names.ben);
    assert.deepStrictEqual(me.exercises.map((e) => e.name.toLowerCase()).sort(), ['bench press', 'dumbbell press']);
    assert.strictEqual((await get('ann', `/api/plans/${planId}`)).status, 200, "ann's plan still there");
  });
});
