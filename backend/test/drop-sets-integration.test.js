// Drop sets (Update 05) against the REAL test database:
//  - the migration is idempotent and leaves existing rows as normal sets;
//  - POST .../sets with parentSetId: nesting, the 3-drop cap, no drop of a
//    drop, only weighted exercises, live targets, ownership;
//  - saving: a drop after its set, reps required; delete cascades;
//  - finish: typed drops take their target weight, empty drops are pruned;
//  - edit mode (finished workout): add / edit / remove a drop;
//  - swap: an unsaved set's drops move with it (or go, onto time-only);
//  - plans: drops stored, read back, started under the last / every set;
//  - the strength board never counts a drop.
// Throwaway users "zzdr_*" and library rows "Zzdr_*" are removed afterwards.
// Safety: only runs when DATABASE_URL points at a *_test database.
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { skip, makeUser } = require('./helpers/db');

const request = require('supertest');
const pool = require('../src/db/pool');
const app = require('../src/app');
const { parsePlan } = require('../src/validation/plan');
const { nestSets, canDrop } = require('../src/db/drops');

const migration = fs.readFileSync(path.resolve(__dirname, '../migrations/2026-12-12-drop-sets.sql'), 'utf8');
const tag = Math.random().toString(36).slice(2, 8);
const L = (s) => `Zzdr_${tag} ${s}`;
const U = {};
const ID = (s) => `_zzdr_${tag}_${s}`;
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
const now = () => new Date().toISOString();
const cleanupLib = () => pool.query("DELETE FROM exercises WHERE name ILIKE 'zzdr\\_%'");

test('nestSets: drops go under their set by drop_index; sets keep their order', () => {
  const rows = [
    { id: 'a', parent_set_id: null },
    { id: 'd2', parent_set_id: 'a', drop_index: 2 },
    { id: 'b', parent_set_id: null },
    { id: 'd1', parent_set_id: 'a', drop_index: 1 },
  ];
  const out = nestSets(rows, (r) => ({ id: r.id }));
  assert.deepStrictEqual(out, [
    {
      id: 'a',
      drops: [
        { id: 'd1', dropIndex: 1 },
        { id: 'd2', dropIndex: 2 },
      ],
    },
    { id: 'b' },
  ]);
  assert.ok(canDrop(null) && canDrop('reps_weight') && canDrop('time_weight'));
  assert.ok(!canDrop('time') && !canDrop('cardio'));
});

test('plan validation: drops per exercise, last/every, max 3, kind-specific, never cardio', () => {
  const base = (e) => ({
    kind: 'routine',
    name: 'Push',
    exercises: [{ name: 'Bench', sets: 3, reps: 8, weight: 160, ...e }],
  });
  assert.deepStrictEqual(
    parsePlan(
      base({
        drops: [
          { reps: 4, weight: 135 },
          { reps: 4, weight: 115 },
        ],
      }),
    ).plan.exercises[0],
    {
      name: 'Bench',
      sets: 3,
      reps: 8,
      weight: 160,
      drops: [
        { reps: 4, weight: 135 },
        { reps: 4, weight: 115 },
      ],
      dropsOn: 'last',
    },
  );
  assert.strictEqual(
    parsePlan(base({ drops: [{ weight: 135 }], dropsOn: 'every' })).plan.exercises[0].dropsOn,
    'every',
  );
  assert.deepStrictEqual(parsePlan(base({ drops: [{ weight: '135' }] })).plan.exercises[0].drops, [
    { reps: null, weight: 135 },
  ]);
  assert.ok(!('drops' in parsePlan(base({ drops: [] })).plan.exercises[0]), 'no drops = no key');
  assert.match(parsePlan(base({ drops: [{}, {}, {}, {}] })).error, /at most 3 drops/);
  assert.match(parsePlan(base({ drops: [{ reps: 0 }] })).error, /reps/);
  assert.match(parsePlan(base({ drops: [{ duration: 30 }] })).error, /reps, not a time/);
  assert.match(parsePlan(base({ drops: [{ weight: -5 }] })).error, /weight/);
  assert.match(parsePlan(base({ drops: [{ reps: 4 }], dropsOn: 'first' })).error, /dropsOn/);
  assert.match(parsePlan(base({ drops: { reps: 4 } })).error, /drops must be a list/);
  const timed = parsePlan({
    kind: 'routine',
    name: 'C',
    exercises: [{ name: 'Farmer Carry', sets: 2, duration: 40, weight: 70, drops: [{ duration: 30, weight: 50 }] }],
  });
  assert.deepStrictEqual(timed.plan.exercises[0].drops, [{ duration: 30, weight: 50 }]);
  const cardio = parsePlan({
    kind: 'routine',
    name: 'C',
    exercises: [{ name: 'Treadmill', intervals: [{ duration: 600 }], drops: [{ weight: 1 }] }],
  });
  assert.match(cardio.error, /cardio has no drop sets/);
});

describe('drop sets (integration, real test DB)', { skip }, () => {
  before(async () => {
    await cleanupLib();
    await pool.query("DELETE FROM users WHERE username LIKE 'zzdr\\_%'");
    for (const k of ['ann', 'ben']) {
      const name = `zzdr_${k}_${tag}`;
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

  let n = 0;
  async function newSession(who) {
    const id = ID('s' + n++);
    const r = await post(who, '/api/sessions', { id, startedAt: now() });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    return id;
  }
  // A live exercise with one saved set 8 x 160 → { sid, ex, set }.
  async function benchWithSet(who, tracks) {
    const sid = await newSession(who);
    const ex = ID('ex' + n++);
    assert.strictEqual(
      (
        await post(who, `/api/sessions/${sid}/exercises?live=1`, {
          id: ex,
          name: L('bench ' + n),
          ...(tracks ? { tracks } : {}),
        })
      ).status,
      200,
    );
    const set = ID('set' + n++);
    assert.strictEqual((await post(who, `/api/sessions/${sid}/exercises/${ex}/sets?live=1`, { id: set })).status, 200);
    const vals =
      tracks === 'time_weight'
        ? { duration: 40, weight: 70 }
        : tracks === 'time'
          ? { duration: 40 }
          : tracks === 'cardio'
            ? { duration: 600 }
            : { reps: 8, weight: 160 };
    assert.strictEqual(
      (await patch(who, `/api/sessions/${sid}/exercises/${ex}/sets/${set}?live=1`, { ...vals, savedAt: now() })).status,
      200,
    );
    return { sid, ex, set };
  }
  const setsOf = async (who, sid, ex) =>
    (await get(who, `/api/sessions/${sid}`)).body.exercises.find((e) => e.id === ex).sets;

  test('migration: idempotent (twice in a rolled-back transaction); existing rows stay normal sets', async () => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(migration);
      await c.query(migration);
      const bad = await c.query(
        'SELECT count(*)::int AS n FROM sets WHERE (parent_set_id IS NULL) <> (drop_index IS NULL)',
      );
      assert.strictEqual(bad.rows[0].n, 0);
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  });

  test('add drops: nested under the set, set count unchanged, max 3, no drop of a drop', async () => {
    const { sid, ex, set } = await benchWithSet('ann');
    const d1 = ID('d1'),
      d2 = ID('d2'),
      d3 = ID('d3');
    let r = await post('ann', `/api/sessions/${sid}/exercises/${ex}/sets?live=1`, {
      id: d1,
      parentSetId: set,
      targetWeight: 135,
    });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.dropIndex, 1);
    r = await post('ann', `/api/sessions/${sid}/exercises/${ex}/sets?live=1`, {
      id: d1,
      parentSetId: set,
      targetWeight: 135,
    });
    assert.deepStrictEqual([r.status, r.body.dropIndex], [200, 1], 'a re-sent add is a no-op');
    assert.strictEqual(
      (await post('ann', `/api/sessions/${sid}/exercises/${ex}/sets?live=1`, { id: d2, parentSetId: set })).body
        .dropIndex,
      2,
    );
    assert.strictEqual(
      (await post('ann', `/api/sessions/${sid}/exercises/${ex}/sets?live=1`, { id: d3, parentSetId: set })).body
        .dropIndex,
      3,
    );
    r = await post('ann', `/api/sessions/${sid}/exercises/${ex}/sets?live=1`, { id: ID('d4'), parentSetId: set });
    assert.deepStrictEqual([r.status, r.body.code], [400, 'too_many_drops']);
    r = await post('ann', `/api/sessions/${sid}/exercises/${ex}/sets?live=1`, { id: ID('dd'), parentSetId: d1 });
    assert.deepStrictEqual([r.status, r.body.code], [400, 'drop_of_drop']);
    const sets = await setsOf('ann', sid, ex);
    assert.strictEqual(sets.length, 1, 'drops are not sets');
    assert.deepStrictEqual(
      sets[0].drops.map((d) => [d.id, d.dropIndex, d.targetWeight]),
      [
        [d1, 1, 135],
        [d2, 2, null],
        [d3, 3, null],
      ],
    );
    // A new set after the drops is set 2, not set 5.
    await post('ann', `/api/sessions/${sid}/exercises/${ex}/sets?live=1`, { id: ID('s2') });
    const after = await setsOf('ann', sid, ex);
    assert.deepStrictEqual(
      after.map((s) => s.id),
      [set, ID('s2')],
    );
    // Deleting a drop keeps the rest; deleting the set deletes its drops.
    assert.strictEqual((await del('ann', `/api/sessions/${sid}/exercises/${ex}/sets/${d2}?live=1`)).status, 200);
    assert.deepStrictEqual(
      (await setsOf('ann', sid, ex))[0].drops.map((d) => d.id),
      [d1, d3],
    );
    r = await post('ann', `/api/sessions/${sid}/exercises/${ex}/sets?live=1`, { id: ID('d5'), parentSetId: set });
    assert.strictEqual(r.body.dropIndex, 4, 'a free slot after a delete: order kept, still at most 3');
    assert.strictEqual((await del('ann', `/api/sessions/${sid}/exercises/${ex}/sets/${set}?live=1`)).status, 200);
    const left = await pool.query('SELECT id FROM sets WHERE id = ANY($1)', [[set, d1, d3, ID('d5')]]);
    assert.strictEqual(left.rows.length, 0, 'set and its drops are gone');
    await del('ann', `/api/sessions/${sid}?discard=1`);
  });

  test("drops only on weighted exercises; never another user's set; not under another exercise", async () => {
    for (const t of ['time', 'cardio']) {
      const { sid, ex, set } = await benchWithSet('ann', t);
      const r = await post('ann', `/api/sessions/${sid}/exercises/${ex}/sets?live=1`, {
        id: ID('x' + t),
        parentSetId: set,
      });
      assert.deepStrictEqual([r.status, r.body.code], [400, 'no_drops'], t);
      await del('ann', `/api/sessions/${sid}?discard=1`);
    }
    const tw = await benchWithSet('ann', 'time_weight');
    let r = await post('ann', `/api/sessions/${tw.sid}/exercises/${tw.ex}/sets?live=1`, {
      id: ID('tw1'),
      parentSetId: tw.set,
      targetWeight: 60,
    });
    assert.strictEqual(r.status, 200, 'time + lb has drops');
    r = await post('ann', `/api/sessions/${tw.sid}/exercises/${tw.ex}/sets?live=1`, {
      id: ID('tw2'),
      parentSetId: tw.set,
      targetReps: 5,
    });
    assert.strictEqual(r.status, 400, 'a timed drop has a time target, not reps');
    // Ben can't touch Ann's workout.
    r = await post('ben', `/api/sessions/${tw.sid}/exercises/${tw.ex}/sets?live=1`, {
      id: ID('bx'),
      parentSetId: tw.set,
    });
    assert.strictEqual(r.status, 404);
    // A parent id from another exercise of the same workout: not found here.
    const ex2 = ID('ex2b');
    await post('ann', `/api/sessions/${tw.sid}/exercises?live=1`, { id: ex2, name: L('row') });
    r = await post('ann', `/api/sessions/${tw.sid}/exercises/${ex2}/sets?live=1`, {
      id: ID('wx'),
      parentSetId: tw.set,
    });
    assert.deepStrictEqual([r.status, r.body.code], [409, 'moved']);
    assert.strictEqual((await pool.query('SELECT 1 FROM sets WHERE id = $1', [ID('wx')])).rows.length, 0);
    // The DB itself refuses a drop under another exercise's set.
    await assert.rejects(
      pool.query('INSERT INTO sets (id, session_exercise_id, parent_set_id, drop_index) VALUES ($1, $2, $3, 1)', [
        ID('raw'),
        ex2,
        tw.set,
      ]),
    );
    // Targets are for a live workout only.
    r = await post('ann', `/api/sessions/${tw.sid}/exercises/${tw.ex}/sets`, {
      id: ID('tw3'),
      parentSetId: tw.set,
      targetWeight: 50,
    });
    assert.strictEqual(r.status, 400);
    await del('ann', `/api/sessions/${tw.sid}?discard=1`);
  });

  test('saving a drop: after its set, with reps; finish fills the target weight and prunes empty drops', async () => {
    const sid = await newSession('ann');
    const ex = ID('fx');
    await post('ann', `/api/sessions/${sid}/exercises?live=1`, { id: ex, name: L('press') });
    const s1 = ID('f1');
    await post('ann', `/api/sessions/${sid}/exercises/${ex}/sets?live=1`, { id: s1 });
    const d1 = ID('fd1'),
      d2 = ID('fd2'),
      d3 = ID('fd3');
    for (const [d, w] of [
      [d1, 135],
      [d2, 115],
      [d3, 95],
    ]) {
      await post('ann', `/api/sessions/${sid}/exercises/${ex}/sets?live=1`, {
        id: d,
        parentSetId: s1,
        targetWeight: w,
      });
    }
    let r = await patch('ann', `/api/sessions/${sid}/exercises/${ex}/sets/${d1}?live=1`, {
      reps: 4,
      weight: 135,
      savedAt: now(),
    });
    assert.deepStrictEqual([r.status, r.body.code], [400, 'parent_unsaved']);
    await patch('ann', `/api/sessions/${sid}/exercises/${ex}/sets/${s1}?live=1`, {
      reps: 8,
      weight: 160,
      savedAt: now(),
    });
    r = await patch('ann', `/api/sessions/${sid}/exercises/${ex}/sets/${d1}?live=1`, { weight: 135, savedAt: now() });
    assert.deepStrictEqual([r.status, r.body.code], [400, 'empty_set'], 'a drop needs reps');
    r = await patch('ann', `/api/sessions/${sid}/exercises/${ex}/sets/${d1}?live=1`, {
      reps: 4,
      weight: 135,
      savedAt: now(),
    });
    assert.strictEqual(r.status, 200);
    // d2: reps typed, no weight, not saved → takes its target weight at finish.
    await patch('ann', `/api/sessions/${sid}/exercises/${ex}/sets/${d2}?live=1`, { reps: 4 });
    // d3: only a weight typed → not a drop, pruned.
    await patch('ann', `/api/sessions/${sid}/exercises/${ex}/sets/${d3}?live=1`, { weight: 95 });
    assert.strictEqual((await patch('ann', `/api/sessions/${sid}/finish`)).status, 200);
    const sets = await setsOf('ann', sid, ex);
    assert.deepStrictEqual(
      sets[0].drops.map((d) => [d.id, d.reps, d.weight]),
      [
        [d1, 4, 135],
        [d2, 4, 115],
      ],
    );
  });

  test('a pruned planned set takes its drops; drops alone never make a workout "logged"', async () => {
    const sid = await newSession('ann');
    const ex = ID('px');
    await post('ann', `/api/sessions/${sid}/exercises?live=1`, { id: ex, name: L('dip') });
    const s1 = ID('p1'),
      s2 = ID('p2');
    await post('ann', `/api/sessions/${sid}/exercises/${ex}/sets?live=1`, { id: s1 });
    await patch('ann', `/api/sessions/${sid}/exercises/${ex}/sets/${s1}?live=1`, {
      reps: 10,
      weight: 25,
      savedAt: now(),
    });
    await post('ann', `/api/sessions/${sid}/exercises/${ex}/sets?live=1`, { id: s2, targetReps: 10, targetWeight: 25 });
    await post('ann', `/api/sessions/${sid}/exercises/${ex}/sets?live=1`, {
      id: ID('pd'),
      parentSetId: s2,
      targetReps: 6,
      targetWeight: 10,
    });
    assert.strictEqual((await patch('ann', `/api/sessions/${sid}/finish`)).status, 200);
    const sets = await setsOf('ann', sid, ex);
    assert.deepStrictEqual(
      sets.map((s) => s.id),
      [s1],
    );
    assert.strictEqual((await pool.query('SELECT 1 FROM sets WHERE id = $1', [ID('pd')])).rows.length, 0);
  });

  test('finish: an untouched planned set whose drop has reps typed is done as planned (not pruned)', async () => {
    const sid = await newSession('ann');
    const ex = ID('kx');
    await post('ann', `/api/sessions/${sid}/exercises?live=1`, { id: ex, name: L('keep') });
    const s1 = ID('k1'),
      d = ID('kd');
    await post('ann', `/api/sessions/${sid}/exercises/${ex}/sets?live=1`, { id: s1, targetReps: 8, targetWeight: 160 });
    await post('ann', `/api/sessions/${sid}/exercises/${ex}/sets?live=1`, {
      id: d,
      parentSetId: s1,
      targetReps: 4,
      targetWeight: 135,
    });
    await patch('ann', `/api/sessions/${sid}/exercises/${ex}/sets/${d}?live=1`, { reps: 5 });
    assert.strictEqual((await patch('ann', `/api/sessions/${sid}/finish`)).status, 200);
    const sets = await setsOf('ann', sid, ex);
    assert.deepStrictEqual(
      sets.map((s) => [s.reps, s.weight, s.drops.map((x) => [x.reps, x.weight])]),
      [[8, 160, [[5, 135]]]],
    );
  });

  test('concurrent drop adds never 500: the cap holds, a doubled request is one drop', async () => {
    const { sid, ex, set } = await benchWithSet('ann');
    const many = await Promise.all(
      [1, 2, 3, 4, 5].map((k) =>
        post('ann', `/api/sessions/${sid}/exercises/${ex}/sets?live=1`, { id: ID('cc' + k), parentSetId: set }),
      ),
    );
    assert.deepStrictEqual(many.map((r) => r.status).sort(), [200, 200, 200, 400, 400]);
    assert.ok(many.filter((r) => r.status === 400).every((r) => r.body.code === 'too_many_drops'));
    const firstDrop = (await setsOf('ann', sid, ex))[0].drops[0].id;
    await request(app).delete(`/api/sessions/${sid}?discard=1`).set(H('ann'));
    const two = await benchWithSet('ann');
    const same = await Promise.all(
      [1, 2, 3].map(() =>
        post('ann', `/api/sessions/${two.sid}/exercises/${two.ex}/sets?live=1`, {
          id: ID('same'),
          parentSetId: two.set,
        }),
      ),
    );
    assert.ok(
      same.every((r) => r.status === 200),
      JSON.stringify(same.map((r) => r.status)),
    );
    assert.strictEqual((await setsOf('ann', two.sid, two.ex))[0].drops.length, 1);
    // The id already used elsewhere: 409, never a 500.
    const used = ID('used');
    await post('ann', `/api/sessions/${two.sid}/exercises/${two.ex}/sets?live=1`, { id: used });
    const other = await post('ann', `/api/sessions/${two.sid}/exercises/${two.ex}/sets?live=1`, {
      id: used,
      parentSetId: two.set,
    });
    assert.strictEqual(other.status, 409, `${firstDrop}: an id already used is a 409`);
    await request(app).delete(`/api/sessions/${two.sid}?discard=1`).set(H('ann'));
  });

  test('plans: drops refused where the started exercise logs no weight (library time-only / cardio)', async () => {
    const plank = (await post('ann', '/api/exercises', { name: L('plank'), tracks: 'time' })).body.name;
    const tread = (await post('ann', '/api/exercises', { name: L('tread'), tracks: 'cardio' })).body.name;
    let r = await post('ann', '/api/plans', {
      kind: 'routine',
      name: 'x' + tag,
      exercises: [{ name: plank, sets: 3, duration: 30, drops: [{ duration: 20 }] }],
    });
    assert.deepStrictEqual([r.status, r.body.code], [400, 'no_drops']);
    r = await post('ann', '/api/plans', {
      kind: 'routine',
      name: 'x' + tag,
      exercises: [{ name: tread, sets: 2, reps: 8, drops: [{ reps: 4 }] }],
    });
    assert.deepStrictEqual(
      [r.status, r.body.code],
      [400, 'no_drops'],
      'a reps target on a cardio exercise starts timed: no drops',
    );
    // With a weight the plank starts time + lb: drops are fine.
    r = await post('ann', '/api/plans', {
      kind: 'routine',
      name: 'y' + tag,
      exercises: [{ name: plank, sets: 2, duration: 30, weight: 10, drops: [{ duration: 20, weight: 5 }] }],
    });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const put = await request(app)
      .put(`/api/plans/${r.body.id}`)
      .set(H('ann'))
      .send({ name: 'y' + tag, exercises: [{ name: plank, sets: 2, duration: 30, drops: [{ duration: 20 }] }] });
    assert.deepStrictEqual([put.status, put.body.code], [400, 'no_drops'], 'PUT too');
    await request(app).delete(`/api/plans/${r.body.id}`).set(H('ann'));
  });

  test('edit mode: add, edit and remove a drop of a finished workout (marks it edited)', async () => {
    const { sid, ex, set } = await benchWithSet('ann');
    assert.strictEqual((await patch('ann', `/api/sessions/${sid}/finish`)).status, 200);
    const d = ID('ed1');
    let r = await post('ann', `/api/sessions/${sid}/exercises/${ex}/sets`, { id: d, parentSetId: set });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    r = await patch('ann', `/api/sessions/${sid}/exercises/${ex}/sets/${d}`, { reps: 5, weight: 120 });
    assert.strictEqual(r.status, 200);
    r = await patch('ann', `/api/sessions/${sid}/exercises/${ex}/sets/${d}`, { reps: null });
    assert.strictEqual(r.status, 400, "a finished workout's drop can't be cleared");
    let s = (await get('ann', `/api/sessions/${sid}`)).body;
    assert.ok(s.editedAt);
    assert.deepStrictEqual(
      s.exercises[0].sets[0].drops.map((x) => [x.reps, x.weight]),
      [[5, 120]],
    );
    // Live writes to a finished workout are refused.
    r = await post('ann', `/api/sessions/${sid}/exercises/${ex}/sets?live=1`, { id: ID('ed2'), parentSetId: set });
    assert.deepStrictEqual([r.status, r.body.code], [409, 'already_finished']);
    // Ben: not his.
    assert.strictEqual((await del('ben', `/api/sessions/${sid}/exercises/${ex}/sets/${d}`)).status, 404);
    assert.strictEqual((await del('ann', `/api/sessions/${sid}/exercises/${ex}/sets/${d}`)).status, 200);
    s = (await get('ann', `/api/sessions/${sid}`)).body;
    assert.ok(!('drops' in s.exercises[0].sets[0]));
    // The edit window still applies.
    await pool.query("UPDATE sessions SET finished_at = NOW() - interval '8 days' WHERE id = $1", [sid]);
    r = await post('ann', `/api/sessions/${sid}/exercises/${ex}/sets`, { id: ID('ed3'), parentSetId: set });
    assert.deepStrictEqual([r.status, r.body.code], [403, 'edit_window_closed']);
  });

  test("swap: an unsaved set's drops move with it (cleared like it); onto time-only they go", async () => {
    const sid = await newSession('ann');
    const ex = ID('sx');
    await post('ann', `/api/sessions/${sid}/exercises?live=1`, { id: ex, name: L('incline') });
    const s1 = ID('sw1'),
      s2 = ID('sw2');
    await post('ann', `/api/sessions/${sid}/exercises/${ex}/sets?live=1`, { id: s1 });
    await patch('ann', `/api/sessions/${sid}/exercises/${ex}/sets/${s1}?live=1`, {
      reps: 10,
      weight: 60,
      savedAt: now(),
    });
    await post('ann', `/api/sessions/${sid}/exercises/${ex}/sets?live=1`, {
      id: ID('sd1'),
      parentSetId: s1,
      targetWeight: 50,
    });
    await post('ann', `/api/sessions/${sid}/exercises/${ex}/sets?live=1`, { id: s2, targetReps: 10, targetWeight: 60 });
    await post('ann', `/api/sessions/${sid}/exercises/${ex}/sets?live=1`, {
      id: ID('sd2'),
      parentSetId: s2,
      targetReps: 6,
      targetWeight: 45,
    });
    let r = await post('ann', `/api/sessions/${sid}/exercises/${ex}/swap`, { name: L('machine press') });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.mode, 'split');
    const old = r.body.session.exercises.find((e) => e.id === ex);
    const neu = r.body.session.exercises.find((e) => e.id === r.body.exerciseId);
    assert.deepStrictEqual(
      old.sets.map((s) => [s.id, (s.drops || []).map((d) => d.id)]),
      [[s1, [ID('sd1')]]],
      'a saved set keeps its drops',
    );
    assert.deepStrictEqual(
      neu.sets.map((s) => [s.id, (s.drops || []).map((d) => [d.id, d.targetReps, d.targetWeight])]),
      [[s2, [[ID('sd2'), 6, null]]]],
      "the moved set's drop moved too; its weight cleared like the set's",
    );
    // Swap the new one (no saved sets: renamed) to a time-only exercise: drops go.
    r = await post('ann', `/api/sessions/${sid}/exercises/${neu.id}/swap`, { name: L('plank hold'), tracks: 'time' });
    assert.strictEqual(r.body.mode, 'renamed');
    assert.strictEqual((await pool.query('SELECT 1 FROM sets WHERE id = $1', [ID('sd2')])).rows.length, 0);
    await del('ann', `/api/sessions/${sid}?discard=1`);
  });

  test('plans: drops round-trip; start puts drop rows under the last set (or every set), superset member too', async () => {
    const body = {
      kind: 'routine',
      name: 'Push ' + tag,
      exercises: [
        {
          name: L('bench'),
          sets: 3,
          reps: 8,
          weight: 160,
          drops: [
            { reps: 4, weight: 135 },
            { reps: 4, weight: 115 },
          ],
        },
        {
          name: L('incline'),
          sets: 2,
          reps: 10,
          weight: 60,
          superset: 1,
          drops: [{ reps: 6, weight: 45 }],
          dropsOn: 'every',
        },
        { name: L('fly'), sets: 2, reps: 12, weight: 40, superset: 1 },
      ],
    };
    let r = await post('ann', '/api/plans', body);
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const planId = r.body.id;
    assert.deepStrictEqual(r.body.exercises[0].drops, [
      { reps: 4, weight: 135 },
      { reps: 4, weight: 115 },
    ]);
    assert.strictEqual(r.body.exercises[0].dropsOn, 'last');
    assert.strictEqual(r.body.exercises[1].dropsOn, 'every');
    assert.ok(!('drops' in r.body.exercises[2]));
    r = await post('ann', `/api/plans/${planId}/start`);
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const [bench, incline, fly] = r.body.exercises;
    assert.deepStrictEqual(
      bench.sets.map((s) => (s.drops || []).map((d) => [d.targetReps, d.targetWeight, d.reps, d.savedAt])),
      [
        [],
        [],
        [
          [4, 135, null, null],
          [4, 115, null, null],
        ],
      ],
    );
    assert.deepStrictEqual(
      incline.sets.map((s) => (s.drops || []).length),
      [1, 1],
    );
    assert.deepStrictEqual(
      fly.sets.map((s) => (s.drops || []).length),
      [0, 0],
    );
    // Plan drops never land on a time-only exercise.
    await del('ann', `/api/sessions/${r.body.id}?discard=1`);
    await del('ann', `/api/plans/${planId}`);
  });

  test('library type change to time-only removes planned drop rows of the live workout', async () => {
    const made = await post('ann', '/api/exercises', { name: L('carry'), tracks: 'time_weight' });
    assert.strictEqual(made.status, 200, JSON.stringify(made.body));
    const name = made.body.name;
    const sid = await newSession('ann');
    const ex = ID('lx');
    await post('ann', `/api/sessions/${sid}/exercises?live=1`, { id: ex, name });
    const s1 = ID('l1');
    await post('ann', `/api/sessions/${sid}/exercises/${ex}/sets?live=1`, {
      id: s1,
      targetDuration: 40,
      targetWeight: 70,
    });
    await post('ann', `/api/sessions/${sid}/exercises/${ex}/sets?live=1`, {
      id: ID('ld'),
      parentSetId: s1,
      targetDuration: 30,
      targetWeight: 50,
    });
    const lib = await request(app)
      .patch(`/api/exercises/${encodeURIComponent(name)}`)
      .set(H('ann'))
      .send({ tracks: 'time' });
    assert.strictEqual(lib.status, 200, JSON.stringify(lib.body));
    const sets = await setsOf('ann', sid, ex);
    assert.ok(!('drops' in sets[0]));
    await del('ann', `/api/sessions/${sid}?discard=1`);
  });

  test('points board: a drop is never a lift, for this period or for "done before"', async () => {
    // An old workout (before the baseline window) where only a DROP had a weight.
    const old = await newSession('ben');
    const ex = ID('pbx'),
      name = L('rowing');
    await post('ben', `/api/sessions/${old}/exercises?live=1`, { id: ex, name });
    await post('ben', `/api/sessions/${old}/exercises/${ex}/sets?live=1`, { id: ID('pb1') });
    await patch('ben', `/api/sessions/${old}/exercises/${ex}/sets/${ID('pb1')}?live=1`, {
      reps: 10,
      weight: 0,
      savedAt: now(),
    });
    await post('ben', `/api/sessions/${old}/exercises/${ex}/sets?live=1`, { id: ID('pbd'), parentSetId: ID('pb1') });
    await patch('ben', `/api/sessions/${old}/exercises/${ex}/sets/${ID('pbd')}?live=1`, {
      reps: 8,
      weight: 100,
      savedAt: now(),
    });
    assert.strictEqual((await patch('ben', `/api/sessions/${old}/finish`)).status, 200);
    await pool.query(
      "UPDATE sessions SET started_at = NOW() - interval '40 weeks', finished_at = NOW() - interval '40 weeks' WHERE id = $1",
      [old],
    );
    // This week: the same exercise, bodyweight set + a heavy drop only.
    const now1 = await newSession('ben');
    const ex2 = ID('pbx2');
    await post('ben', `/api/sessions/${now1}/exercises?live=1`, { id: ex2, name });
    await post('ben', `/api/sessions/${now1}/exercises/${ex2}/sets?live=1`, { id: ID('pc1') });
    await patch('ben', `/api/sessions/${now1}/exercises/${ex2}/sets/${ID('pc1')}?live=1`, {
      reps: 10,
      weight: 0,
      savedAt: now(),
    });
    await post('ben', `/api/sessions/${now1}/exercises/${ex2}/sets?live=1`, { id: ID('pcd'), parentSetId: ID('pc1') });
    await patch('ben', `/api/sessions/${now1}/exercises/${ex2}/sets/${ID('pcd')}?live=1`, {
      reps: 8,
      weight: 300,
      savedAt: now(),
    });
    assert.strictEqual((await patch('ben', `/api/sessions/${now1}/finish`)).status, 200);
    const exOf = async () =>
      ((await get('ben', '/api/leaderboard/weekly')).body.entries.find((e) => e.isYou).exercises || []).find(
        (e) => e.name.toLowerCase() === name.toLowerCase(),
      );
    assert.strictEqual(await exOf(), undefined, 'a drop-only exercise is not a lift this week');
    // A real lift this week: it is "new" — the old drop never counted as "done before".
    const now2 = await newSession('ben');
    const ex3 = ID('pbx3');
    await post('ben', `/api/sessions/${now2}/exercises?live=1`, { id: ex3, name });
    await post('ben', `/api/sessions/${now2}/exercises/${ex3}/sets?live=1`, { id: ID('pe1') });
    await patch('ben', `/api/sessions/${now2}/exercises/${ex3}/sets/${ID('pe1')}?live=1`, {
      reps: 8,
      weight: 100,
      savedAt: now(),
    });
    assert.strictEqual((await patch('ben', `/api/sessions/${now2}/finish`)).status, 200);
    const e = await exOf();
    assert.ok(e, 'the real lift counts');
    assert.strictEqual(e.status, 'new', `not "returning": ${JSON.stringify(e)}`);
    assert.strictEqual(e.best, Math.round(100 * (1 + 8 / 30) * 10) / 10, 'best from the set, not the 300 lb drop');
  });

  test('strength board: a drop is never a lift', async () => {
    const sid = await newSession('ben');
    const ex = ID('sbx');
    const name = L('pullup');
    await post('ben', `/api/sessions/${sid}/exercises?live=1`, { id: ex, name });
    const s1 = ID('sb1'),
      d = ID('sbd');
    await post('ben', `/api/sessions/${sid}/exercises/${ex}/sets?live=1`, { id: s1 });
    await patch('ben', `/api/sessions/${sid}/exercises/${ex}/sets/${s1}?live=1`, {
      reps: 10,
      weight: 0,
      savedAt: now(),
    });
    await post('ben', `/api/sessions/${sid}/exercises/${ex}/sets?live=1`, { id: d, parentSetId: s1 });
    await patch('ben', `/api/sessions/${sid}/exercises/${ex}/sets/${d}?live=1`, {
      reps: 5,
      weight: 500,
      savedAt: now(),
    });
    assert.strictEqual((await patch('ben', `/api/sessions/${sid}/finish`)).status, 200);
    const res = await get('ben', '/api/leaderboard/strength');
    assert.strictEqual(res.status, 200);
    assert.ok(
      !res.body.exercises.some((e) => e.name.toLowerCase() === name.toLowerCase()),
      'the 500 lb drop is not on the board',
    );
    // Friends see the drop nested (feed / friend history use the same shape).
    const feed = await get('ann', '/api/feed');
    const item = (feed.body.items || feed.body).find((x) => x.id === sid);
    assert.ok(item, "in ann's feed");
    assert.deepStrictEqual(
      item.exercises[0].sets[0].drops.map((x) => [x.reps, x.weight]),
      [[5, 500]],
    );
  });
});
