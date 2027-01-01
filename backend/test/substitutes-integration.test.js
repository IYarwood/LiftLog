// Integration tests for plan substitutes (migrations/2027-01-01-plan-substitutes.sql)
// against the REAL test DB: saving them on a plan, the snapshot at start, the
// live swap to one (its targets, "instead of", swap back), and history.
// Throwaway users "zzps_*" and library rows "Zzps *" are deleted afterwards.
// Safety: only runs when DATABASE_URL names a *_test database (never prod).
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert');
const { skip, makeUser } = require('./helpers/db');

const request = require('supertest');
const pool = require('../src/db/pool');
const app = require('../src/app');

const tag = Math.random().toString(36).slice(2, 8);
const names = { ann: `zzps_ann_${tag}`, ben: `zzps_ben_${tag}` };
const U = {};
const auth = (who) => ({ Authorization: `Bearer ${U[who].token}` });
const get = (who, url) => request(app).get(url).set(auth(who));
const post = (who, url, body) => request(app).post(url).set(auth(who)).send(body);
const put = (who, url, body) => request(app).put(url).set(auth(who)).send(body);
const patch = (who, url, body) => request(app).patch(url).set(auth(who)).send(body);
const del = (who, url) => request(app).delete(url).set(auth(who));
const now = () => new Date().toISOString();
const setUrl = (sid, ex, st) => `/api/sessions/${sid}/exercises/${ex.id}/sets/${st.id}`;
const swap = (who, sid, exId, name) => post(who, `/api/sessions/${sid}/exercises/${exId}/swap`, { name });
const targets = (ex) => ex.sets.map((s) => [s.targetReps, s.targetDuration, s.targetWeight, !!s.savedAt]);

// Library rows: a timed one, a cardio one (names are Title Cased by the API).
const PLANK = 'Zzps Plank Hold';
const BIKE = 'Zzps Bike Ride';
const DB = 'Zzps Dumbbell Press';
const SIDE = 'Zzps Side Plank'; // timed
const CRUNCH = 'Zzps Crunch'; // not in the library: reps + lb

async function tomorrow() {
  const { TIMEZONE } = require('../src/leaderboard/points');
  const r = await pool.query(`SELECT to_char((NOW() AT TIME ZONE $1)::date + 1, 'YYYY-MM-DD') AS d`, [TIMEZONE]);
  return r.rows[0].d;
}
const pushDay = () => ({
  kind: 'routine',
  name: 'Push Day',
  exercises: [
    {
      name: 'Bench Press',
      sets: 3,
      reps: 6,
      weight: 185,
      substitutes: [
        { name: DB, weight: 70 },
        { name: PLANK, duration: 45 },
      ],
    },
    { name: 'Overhead Press', sets: 2, reps: 8 },
  ],
});
async function discardActive(who) {
  const a = await get(who, '/api/sessions/active');
  if (a.body && a.body.id) await del(who, `/api/sessions/${a.body.id}`);
}

describe('plan substitutes (integration, real test DB)', { skip }, () => {
  let routineId;
  before(async () => {
    await pool.query("DELETE FROM users WHERE username LIKE 'zzps\\_%'");
    await pool.query("DELETE FROM exercises WHERE name LIKE 'Zzps %'");
    for (const k of Object.keys(names)) U[k] = await makeUser(names[k]);
    await pool.query(
      "INSERT INTO friendships (requester_id, addressee_id, status, accepted_at) VALUES ($1, $2, 'accepted', NOW())",
      [U.ann.id, U.ben.id],
    );
    await pool.query("INSERT INTO exercises (name, tracks) VALUES ($1, 'time'), ($2, 'cardio'), ($3, 'time')", [
      PLANK,
      BIKE,
      SIDE,
    ]);
  });
  after(async () => {
    await pool.query('DELETE FROM users WHERE id = ANY($1)', [Object.values(U).map((u) => u.id)]);
    await pool.query("DELETE FROM exercises WHERE name LIKE 'Zzps %'");
    await pool.end();
  });

  test('save, read, update and clear substitutes', async () => {
    const c = await post('ann', '/api/plans', pushDay());
    assert.strictEqual(c.status, 200, JSON.stringify(c.body));
    routineId = c.body.id;
    assert.deepStrictEqual(c.body.exercises[0].substitutes, [
      { name: DB, weight: 70 },
      { name: PLANK, duration: 45 },
    ]);
    assert.ok(!('substitutes' in c.body.exercises[1]), 'none: no key');
    const db = await pool.query('SELECT substitutes FROM plan_exercises WHERE plan_id = $1 ORDER BY position', [
      routineId,
    ]);
    assert.deepStrictEqual(db.rows[1].substitutes, null);
    assert.strictEqual((await get('ann', `/api/plans/${routineId}`)).body.exercises[0].substitutes.length, 2);

    const body = pushDay();
    body.exercises[0].substitutes = [];
    const u = await put('ann', `/api/plans/${routineId}`, body);
    assert.strictEqual(u.status, 200, JSON.stringify(u.body));
    assert.ok(!('substitutes' in u.body.exercises[0]), 'cleared');
    assert.strictEqual((await put('ann', `/api/plans/${routineId}`, pushDay())).status, 200);
  });

  test('the library decides kinds: cardio ↔ strength refused; own target must be what it counts', async () => {
    const bad = async (exercises, re) => {
      const r = await post('ann', '/api/plans', { kind: 'routine', name: 'Bad', exercises });
      assert.strictEqual(r.status, 400, JSON.stringify(r.body));
      assert.strictEqual(r.body.code, 'bad_substitute');
      assert.match(r.body.error, re);
    };
    await bad([{ name: 'Bench Press', sets: 3, reps: 6, substitutes: [{ name: BIKE }] }], /is cardio/);
    await bad([{ name: BIKE, intervals: [{ duration: 600 }], substitutes: [{ name: 'Rowing Zzps' }] }], /isn't cardio/);
    await bad([{ name: 'Bench Press', sets: 3, reps: 6, substitutes: [{ name: PLANK, reps: 10 }] }], /counts time/);
    await bad([{ name: PLANK, sets: 3, duration: 45, substitutes: [{ name: DB, duration: 30 }] }], /counts reps/);
    // The other kind can't take the planned target: it needs its own (as the editor asks).
    await bad([{ name: 'Bench Press', sets: 3, reps: 6, substitutes: [{ name: PLANK }] }], /needs its own time/);
    await bad([{ name: PLANK, sets: 3, duration: 45, substitutes: [{ name: DB, weight: 50 }] }], /needs its own reps/);
    // A time-only exercise logs no weight.
    await bad(
      [{ name: 'Bench Press', sets: 3, reps: 6, substitutes: [{ name: PLANK, duration: 30, weight: 20 }] }],
      /no weight/,
    );
    // Cardio for cardio (the row's intervals make it cardio) is fine.
    const ok = await post('ann', '/api/plans', {
      kind: 'routine',
      name: 'Cardio',
      exercises: [{ name: 'Zzps Treadmill Run', intervals: [{ duration: 600 }], substitutes: [{ name: BIKE }] }],
    });
    assert.strictEqual(ok.status, 200, JSON.stringify(ok.body));
    assert.deepStrictEqual(ok.body.exercises[0].substitutes, [{ name: BIKE }]);
    await del('ann', `/api/plans/${ok.body.id}`);
  });

  test('start: the workout carries the plan name and each exercise its substitutes (a snapshot)', async () => {
    await discardActive('ann');
    const s = await post('ann', `/api/plans/${routineId}/start`);
    assert.strictEqual(s.status, 200, JSON.stringify(s.body));
    assert.strictEqual(s.body.planName, 'Push Day');
    assert.deepStrictEqual(s.body.exercises[0].planSubstitutes, [
      { name: DB, weight: 70 },
      { name: PLANK, duration: 45 },
    ]);
    assert.ok(!('planSubstitutes' in s.body.exercises[1]));
    assert.ok(!('substitutedFor' in s.body.exercises[0]));
    // Editing the plan now doesn't reach the started workout.
    const body = pushDay();
    body.exercises[0].substitutes = [{ name: 'Dips' }];
    assert.strictEqual((await put('ann', `/api/plans/${routineId}`, body)).status, 200);
    const a = await get('ann', '/api/sessions/active');
    assert.strictEqual(a.body.exercises[0].planSubstitutes.length, 2);
    assert.strictEqual(a.body.planName, 'Push Day');
    assert.strictEqual((await put('ann', `/api/plans/${routineId}`, pushDay())).status, 200);
    await discardActive('ann');
  });

  test("a friend's plan: the copy carries its name and substitutes", async () => {
    const day = await tomorrow();
    const p = await post('ann', '/api/plans', { ...pushDay(), kind: 'plan', plannedFor: day, name: 'Ann Push' });
    assert.strictEqual(p.status, 200, JSON.stringify(p.body));
    await discardActive('ben');
    const s = await post('ben', `/api/plans/${p.body.id}/start`);
    assert.strictEqual(s.status, 200, JSON.stringify(s.body));
    assert.strictEqual(s.body.planName, 'Ann Push');
    assert.strictEqual(s.body.fromUsername, names.ann);
    assert.strictEqual(s.body.exercises[0].planSubstitutes.length, 2);
    await discardActive('ben');
    await del('ann', `/api/plans/${p.body.id}`);
  });

  test('swap to a listed substitute after a saved set: split, its targets, "instead of", then swap back', async () => {
    await discardActive('ann');
    const s = (await post('ann', `/api/plans/${routineId}/start`)).body;
    const sid = s.id;
    const bench = s.exercises[0];
    await patch('ann', setUrl(sid, bench, bench.sets[0]), { reps: 6, weight: 185, savedAt: now() });
    const r = await swap('ann', sid, bench.id, DB.toLowerCase());
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.mode, 'split');
    let [orig, sub] = r.body.session.exercises;
    assert.deepStrictEqual(targets(orig), [[6, null, 185, true]], 'the saved set stays on Bench Press');
    assert.strictEqual(sub.name, DB);
    assert.strictEqual(sub.substitutedFor, 'Bench Press');
    assert.deepStrictEqual(
      targets(sub),
      [
        [6, null, 70, false],
        [6, null, 70, false],
      ],
      "the rest moved with the substitute's weight; reps kept (same kind)",
    );
    assert.deepStrictEqual(sub.planSubstitutes, [
      { name: 'Bench Press', reps: 6, weight: 185 },
      { name: PLANK, duration: 45 },
    ]);
    assert.ok(!('substitutedFor' in orig), 'the original is not a substitute');

    // Swap back (the bench freed up): merged into the original, its targets back.
    const b = await swap('ann', sid, sub.id, 'Bench Press');
    assert.strictEqual(b.status, 200, JSON.stringify(b.body));
    assert.strictEqual(b.body.mode, 'merged');
    const ex = b.body.session.exercises;
    assert.deepStrictEqual(
      ex.map((e) => e.name),
      ['Bench Press', 'Overhead Press'],
      'the substitute had no saved sets: gone',
    );
    assert.deepStrictEqual(targets(ex[0]), [
      [6, null, 185, true],
      [6, null, 185, false],
      [6, null, 185, false],
    ]);
    assert.ok(!('substitutedFor' in ex[0]));
    await discardActive('ann');
  });

  test('swap reps → a timed substitute with no saved sets: renamed, its own time, then swap back', async () => {
    await discardActive('ann');
    const s = (await post('ann', `/api/plans/${routineId}/start`)).body;
    const bench = s.exercises[0];
    const r = await swap('ann', s.id, bench.id, PLANK);
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.mode, 'renamed');
    const p = r.body.session.exercises[0];
    assert.strictEqual(p.id, bench.id);
    assert.strictEqual(p.tracks, 'time');
    assert.strictEqual(p.substitutedFor, 'Bench Press');
    assert.deepStrictEqual(
      targets(p),
      [0, 1, 2].map(() => [null, 45, null, false]),
    );
    assert.deepStrictEqual(p.planSubstitutes[0], { name: 'Bench Press', reps: 6, weight: 185 });

    const b = await swap('ann', s.id, p.id, 'Bench Press');
    assert.strictEqual(b.body.mode, 'renamed');
    const back = b.body.session.exercises[0];
    assert.strictEqual(back.tracks, 'reps_weight');
    assert.ok(!('substitutedFor' in back));
    assert.deepStrictEqual(
      targets(back),
      [0, 1, 2].map(() => [6, null, 185, false]),
    );
    // The plan's order, as it was before the swaps (stable across swap back).
    assert.deepStrictEqual(
      back.planSubstitutes.map((x) => x.name),
      [DB, PLANK],
    );
    await discardActive('ann');
  });

  test('swap to something not on the list: still "instead of", reps-only rule; plan-less swap unchanged', async () => {
    await discardActive('ann');
    const s = (await post('ann', `/api/plans/${routineId}/start`)).body;
    const r = await swap('ann', s.id, s.exercises[0].id, 'Zzps Cable Fly');
    const e = r.body.session.exercises[0];
    assert.strictEqual(e.substitutedFor, 'Bench Press');
    assert.deepStrictEqual(
      targets(e),
      [0, 1, 2].map(() => [6, null, null, false]),
    );
    // Overhead Press had no substitutes: a plain swap, no "instead of".
    const o = await swap('ann', s.id, s.exercises[1].id, 'Zzps Arnold Press');
    const oe = o.body.session.exercises.find((x) => x.name === 'Zzps Arnold Press');
    assert.ok(!('substitutedFor' in oe) && !('planSubstitutes' in oe));
    await discardActive('ann');
  });

  test('history keeps "sub for X, from <plan>"', async () => {
    await discardActive('ann');
    const s = (await post('ann', `/api/plans/${routineId}/start`)).body;
    const r = await swap('ann', s.id, s.exercises[0].id, DB);
    const sub = r.body.session.exercises[0];
    await patch('ann', setUrl(s.id, sub, sub.sets[0]), { reps: 6, weight: 70, savedAt: now() });
    assert.strictEqual((await patch('ann', `/api/sessions/${s.id}/finish`)).status, 200);
    const h = await get('ann', `/api/sessions/${s.id}`);
    assert.strictEqual(h.body.planName, 'Push Day');
    assert.strictEqual(h.body.exercises[0].substitutedFor, 'Bench Press');
    const list = await get('ann', '/api/sessions');
    const inList = (list.body.sessions || list.body).find((x) => x.id === s.id);
    assert.strictEqual(inList.planName, 'Push Day');
  });

  // The tester's repros: a sub → a second sub of the other kind keeps its target.
  test('time plan → reps sub → a time sub with no own time: the planned time comes with it', async () => {
    await discardActive('ann');
    const c = await post('ann', '/api/plans', {
      kind: 'routine',
      name: 'Core',
      exercises: [{ name: PLANK, sets: 3, duration: 30, substitutes: [{ name: CRUNCH, reps: 15 }, { name: SIDE }] }],
    });
    assert.strictEqual(c.status, 200, JSON.stringify(c.body));
    const s = (await post('ann', `/api/plans/${c.body.id}/start`)).body;
    const a = await swap('ann', s.id, s.exercises[0].id, CRUNCH);
    const crunch = a.body.session.exercises[0];
    assert.deepStrictEqual(
      targets(crunch),
      [0, 1, 2].map(() => [15, null, null, false]),
    );
    assert.deepStrictEqual(
      crunch.planSubstitutes.map((x) => x.name),
      [PLANK, SIDE],
      'its own entry is left out',
    );
    const b = await swap('ann', s.id, crunch.id, SIDE);
    const side = b.body.session.exercises[0];
    assert.strictEqual(side.substitutedFor, PLANK);
    assert.deepStrictEqual(
      targets(side),
      [0, 1, 2].map(() => [null, 30, null, false]),
      'Side Plank gets the planned 0:30',
    );
    assert.deepStrictEqual(
      side.planSubstitutes.map((x) => x.name),
      [PLANK, CRUNCH],
      'order as planned',
    );
    await discardActive('ann');
    await del('ann', `/api/plans/${c.body.id}`);
  });

  test('reps plan → time sub → a reps sub with only a weight: the planned reps come with it; swap back', async () => {
    await discardActive('ann');
    const c = await post('ann', '/api/plans', {
      kind: 'routine',
      name: 'Chest',
      exercises: [
        {
          name: 'Bench Press',
          sets: 3,
          reps: 5,
          weight: 200,
          substitutes: [
            { name: DB, weight: 60 },
            { name: SIDE, duration: 40 },
          ],
        },
      ],
    });
    assert.strictEqual(c.status, 200, JSON.stringify(c.body));
    const s = (await post('ann', `/api/plans/${c.body.id}/start`)).body;
    const a = await swap('ann', s.id, s.exercises[0].id, SIDE);
    const side = a.body.session.exercises[0];
    assert.deepStrictEqual(
      targets(side),
      [0, 1, 2].map(() => [null, 40, null, false]),
    );
    const b = await swap('ann', s.id, side.id, DB);
    const dbx = b.body.session.exercises[0];
    assert.deepStrictEqual(
      targets(dbx),
      [0, 1, 2].map(() => [5, null, 60, false]),
      'Dumbbell Press: the planned 5 reps, its own 60 lb',
    );
    assert.deepStrictEqual(
      dbx.planSubstitutes.map((x) => x.name),
      ['Bench Press', SIDE],
    );
    const back = (await swap('ann', s.id, dbx.id, 'Bench Press')).body.session.exercises[0];
    assert.ok(!('substitutedFor' in back));
    assert.deepStrictEqual(
      targets(back),
      [0, 1, 2].map(() => [5, null, 200, false]),
    );
    assert.deepStrictEqual(
      back.planSubstitutes.map((x) => x.name),
      [DB, SIDE],
      'the plan order again',
    );
    await discardActive('ann');
    await del('ann', `/api/plans/${c.body.id}`);
  });

  test('friends see "sub for X" but not the plan name or its substitutes list', async () => {
    await discardActive('ann');
    const s = (await post('ann', `/api/plans/${routineId}/start`)).body;
    const sub = (await swap('ann', s.id, s.exercises[0].id, DB)).body.session.exercises[0];
    await patch('ann', setUrl(s.id, sub, sub.sets[0]), { reps: 6, weight: 70, savedAt: now() });
    assert.strictEqual((await patch('ann', `/api/sessions/${s.id}/finish`)).status, 200);
    const check = (sess, where) => {
      assert.ok(sess, where);
      assert.ok(!('planName' in sess), `${where}: no plan name`);
      for (const e of sess.exercises) assert.ok(!('planSubstitutes' in e), `${where}: no substitutes list`);
      assert.strictEqual(sess.exercises.find((e) => e.name === DB).substitutedFor, 'Bench Press', where);
    };
    check(
      (await get('ben', '/api/feed')).body.items.find((x) => x.id === s.id),
      'feed',
    );
    check(
      (await get('ben', `/api/friends/${names.ann}/sessions`)).body.items.find((x) => x.id === s.id),
      'history',
    );
    check((await get('ben', `/api/friends/${names.ann}/sessions/${s.id}`)).body, 'detail');
    // The owner still sees both.
    const own = (await get('ann', `/api/sessions/${s.id}`)).body;
    assert.strictEqual(own.planName, 'Push Day');
    assert.ok(own.exercises.some((e) => Array.isArray(e.planSubstitutes)));
  });
});
