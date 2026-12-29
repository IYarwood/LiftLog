// Integration tests for SUPERSETS against the REAL test DB: the migration's
// columns, linking through PUT /order (+ the live/finished guards), "+ superset"
// (POST exercises with supersetWith), unlink on remove / swap / finish prune,
// and plans that carry supersets into a started workout and to friends.
// Throwaway users have the prefix "zzss_" and are deleted afterwards.
// Safety: only run when DATABASE_URL names a *_test database (never prod).
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');

const { skip, makeUser } = require('./helpers/db');

const request = require('supertest');
const pool = require('../src/db/pool');
const app = require('../src/app');

const tag = Math.random().toString(36).slice(2, 8);
const names = { ann: `zzss_ann_${tag}`, ben: `zzss_ben_${tag}` };
const U = {};
const auth = (who) => ({ Authorization: `Bearer ${U[who].token}` });
const get = (who, url) => request(app).get(url).set(auth(who));
const post = (who, url, body) =>
  request(app)
    .post(url)
    .set(auth(who))
    .send(body || {});
const put = (who, url, body) =>
  request(app)
    .put(url)
    .set(auth(who))
    .send(body || {});
const patch = (who, url, body) =>
  request(app)
    .patch(url)
    .set(auth(who))
    .send(body || {});
const del = (who, url) => request(app).delete(url).set(auth(who));
const ID = (s) => `_zzss${tag}${s}`;
const now = () => new Date().toISOString();

async function dayOffset(n) {
  const { TIMEZONE } = require('../src/leaderboard/points');
  const r = await pool.query(`SELECT to_char((NOW() AT TIME ZONE $1)::date + $2::int, 'YYYY-MM-DD') AS d`, [
    TIMEZONE,
    n,
  ]);
  return r.rows[0].d;
}
// [name, supersetId-or-null] in order
const layout = (sess) => sess.exercises.map((e) => [e.name, e.supersetId || null]);
const active = async (who) => (await get(who, '/api/sessions/active')).body;

describe('supersets (integration, real test DB)', { skip }, () => {
  before(async () => {
    await pool.query("DELETE FROM users WHERE username LIKE 'zzss\\_%'");
    for (const k of Object.keys(names)) {
      U[k] = await makeUser(names[k]);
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

  test('migration: columns exist and the file is idempotent (re-run is a no-op)', async () => {
    const cols = await pool.query(
      `SELECT table_name, column_name, is_nullable FROM information_schema.columns
        WHERE (table_name, column_name) IN (('session_exercises','superset_id'), ('plan_exercises','superset_group'))
        ORDER BY table_name`,
    );
    assert.deepStrictEqual(
      cols.rows.map((r) => [r.table_name, r.column_name, r.is_nullable]),
      [
        ['plan_exercises', 'superset_group', 'YES'],
        ['session_exercises', 'superset_id', 'YES'],
      ],
    );
    const sql = fs.readFileSync(path.resolve(__dirname, '../migrations/2026-12-03-supersets.sql'), 'utf8');
    await pool.query(sql); // second run: IF NOT EXISTS everywhere
  });

  let sid;
  const ex = {};
  test('a normal workout has no supersetId anywhere (old shape)', async () => {
    sid = ID('s1');
    assert.strictEqual((await post('ann', '/api/sessions', { id: sid, startedAt: now() })).status, 200);
    for (const n of ['Dips', 'Push-Up', 'Barbell Row', 'Squat']) {
      ex[n] = ID(n.replace(/\W/g, ''));
      const r = await post('ann', `/api/sessions/${sid}/exercises?live=1`, { id: ex[n], name: n });
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.body.supersetId, undefined);
    }
    const s = await active('ann');
    assert.ok(s.exercises.every((e) => !('supersetId' in e)));
  });

  test('PUT /order with supersets links neighbours; omitted supersets keeps them', async () => {
    const ids = [ex.Dips, ex['Push-Up'], ex['Barbell Row'], ex.Squat];
    let r = await put('ann', `/api/sessions/${sid}/exercises/order`, {
      ids,
      supersets: { [ex.Dips]: '_g1', [ex['Push-Up']]: '_g1' },
    });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(layout(await active('ann')), [
      ['Dips', '_g1'],
      ['Push-Up', '_g1'],
      ['Barbell Row', null],
      ['Squat', null],
    ]);
    // A plain reorder (old client) that moves the whole group keeps it.
    r = await put('ann', `/api/sessions/${sid}/exercises/order`, {
      ids: [ex['Barbell Row'], ex.Dips, ex['Push-Up'], ex.Squat],
    });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(layout(await active('ann')), [
      ['Barbell Row', null],
      ['Dips', '_g1'],
      ['Push-Up', '_g1'],
      ['Squat', null],
    ]);
    // ...one that splits it apart leaves two lone exercises: unlinked.
    r = await put('ann', `/api/sessions/${sid}/exercises/order`, {
      ids: [ex.Dips, ex['Barbell Row'], ex['Push-Up'], ex.Squat],
    });
    assert.deepStrictEqual(layout(await active('ann')), [
      ['Dips', null],
      ['Barbell Row', null],
      ['Push-Up', null],
      ['Squat', null],
    ]);
  });

  test('PUT /order supersets: 3 in a group, split, bad input', async () => {
    const ids = [ex.Dips, ex['Push-Up'], ex['Barbell Row'], ex.Squat];
    const url = `/api/sessions/${sid}/exercises/order`;
    let r = await put('ann', url, {
      ids,
      supersets: { [ex.Dips]: '_g2', [ex['Push-Up']]: '_g2', [ex['Barbell Row']]: '_g2' },
    });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(
      layout(await active('ann')).map((x) => x[1]),
      ['_g2', '_g2', '_g2', null],
    );
    // not contiguous → 400, nothing changes
    r = await put('ann', url, { ids, supersets: { [ex.Dips]: '_g3', [ex.Squat]: '_g3' } });
    assert.strictEqual(r.status, 400);
    assert.strictEqual(r.body.code, 'superset_split');
    assert.deepStrictEqual(
      layout(await active('ann')).map((x) => x[1]),
      ['_g2', '_g2', '_g2', null],
    );
    // unknown exercise / bad group id / not an object → 400
    assert.strictEqual((await put('ann', url, { ids, supersets: { nope: '_g' } })).status, 400);
    assert.strictEqual((await put('ann', url, { ids, supersets: { [ex.Dips]: 'bad id!' } })).status, 400);
    assert.strictEqual((await put('ann', url, { ids, supersets: [] })).status, 400);
    // a group of one is stored as not linked; {} unlinks everything
    r = await put('ann', url, { ids, supersets: { [ex.Dips]: '_g4' } });
    assert.deepStrictEqual(
      layout(await active('ann')).map((x) => x[1]),
      [null, null, null, null],
    );
    // another user can't touch it
    assert.strictEqual((await put('ben', url, { ids, supersets: {} })).status, 404);
  });

  test('"+ superset": POST exercises with supersetWith goes right after the group and links', async () => {
    const url = `/api/sessions/${sid}/exercises`;
    await put('ann', `${url}/order`, {
      ids: [ex.Dips, ex['Push-Up'], ex['Barbell Row'], ex.Squat],
      supersets: { [ex.Dips]: '_g5', [ex['Push-Up']]: '_g5' },
    });
    // anchor is the FIRST of the group: the new one still lands after the whole group
    let r = await post('ann', `${url}?live=1`, {
      id: ID('pull'),
      name: 'Pull-Up',
      supersetWith: ex.Dips,
      supersetId: '_ignored',
    });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.supersetId, '_g5');
    // anchor not in a group: the client's id is used
    r = await post('ann', `${url}?live=1`, {
      id: ID('lunge'),
      name: 'Lunge',
      supersetWith: ex['Barbell Row'],
      supersetId: '_g6',
    });
    assert.strictEqual(r.body.supersetId, '_g6');
    assert.deepStrictEqual(layout(await active('ann')), [
      ['Dips', '_g5'],
      ['Push-Up', '_g5'],
      ['Pull-Up', '_g5'],
      ['Barbell Row', '_g6'],
      ['Lunge', '_g6'],
      ['Squat', null],
    ]);
    // a replay is a 200 with the same group
    r = await post('ann', `${url}?live=1`, { id: ID('lunge'), name: 'Lunge', supersetWith: ex['Barbell Row'] });
    assert.deepStrictEqual([r.status, r.body.supersetId], [200, '_g6']);
    // unknown anchor → 404, nothing added; name already there → 409 as before
    r = await post('ann', `${url}?live=1`, { id: ID('x1'), name: 'Curl', supersetWith: 'nope' });
    assert.strictEqual(r.status, 404);
    r = await post('ann', `${url}?live=1`, { id: ID('x2'), name: 'squat', supersetWith: ex.Dips });
    assert.strictEqual(r.status, 409);
    assert.strictEqual((await active('ann')).exercises.length, 6);
    assert.strictEqual(
      (await post('ann', `${url}?live=1`, { id: ID('x3'), name: 'Curl', supersetWith: ex.Dips, supersetId: 'bad id!' }))
        .status,
      400,
    );
  });

  test('removing one exercise of a pair leaves the other a normal exercise', async () => {
    const r = await del('ann', `/api/sessions/${sid}/exercises/${ID('lunge')}?live=1`);
    assert.strictEqual(r.status, 200);
    const l = layout(await active('ann'));
    assert.deepStrictEqual(
      l.find((x) => x[0] === 'Barbell Row'),
      ['Barbell Row', null],
    );
    // removing one of three keeps the other two linked
    await del('ann', `/api/sessions/${sid}/exercises/${ID('pull')}?live=1`);
    assert.deepStrictEqual(layout(await active('ann')).slice(0, 2), [
      ['Dips', '_g5'],
      ['Push-Up', '_g5'],
    ]);
  });

  test('swap inside a superset: split → old leaves (above), replacement continues at the next round; renamed stays; merged-away unlinks', async () => {
    const s = await active('ann');
    const dips = s.exercises.find((e) => e.name === 'Dips');
    // one saved set on Dips, one unsaved → split
    for (const k of ['a', 'b'])
      await post('ann', `/api/sessions/${sid}/exercises/${dips.id}/sets?live=1`, { id: ID('ds' + k) });
    await patch('ann', `/api/sessions/${sid}/exercises/${dips.id}/sets/${ID('dsa')}?live=1`, {
      reps: 10,
      weight: 0,
      savedAt: now(),
    });
    let r = await post('ann', `/api/sessions/${sid}/exercises/${dips.id}/swap`, { name: 'Bench Dips' });
    assert.strictEqual(r.body.mode, 'split');
    // Dips (its 1 saved set) is a normal card right above; Bench Dips is in the
    // group from round 2 on, still a group of 2 (no dead third member).
    assert.deepStrictEqual(layout(r.body.session).slice(0, 3), [
      ['Dips', null],
      ['Bench Dips', '_g5'],
      ['Push-Up', '_g5'],
    ]);
    const bd = r.body.session.exercises[1];
    assert.strictEqual(bd.roundOffset, 1);
    assert.strictEqual(r.body.session.exercises[0].roundOffset, undefined);
    assert.deepStrictEqual(
      r.body.session.exercises[0].sets.map((x) => !!x.savedAt),
      [true],
    );
    assert.strictEqual(bd.sets.length, 1);
    // renamed (no saved sets): same id, same group
    r = await post('ann', `/api/sessions/${sid}/exercises/${ex['Push-Up']}/swap`, { name: 'Diamond Push-Up' });
    assert.strictEqual(r.body.mode, 'renamed');
    assert.deepStrictEqual(layout(r.body.session)[2], ['Diamond Push-Up', '_g5']);
    // Squat + Barbell Row as a pair; swapping Barbell Row INTO Squat merges it away → Squat alone
    const ids = r.body.session.exercises.map((e) => e.id);
    const sup = {};
    for (const e of r.body.session.exercises) if (e.supersetId) sup[e.id] = e.supersetId;
    const order = ids.filter((i) => i !== ex.Squat);
    order.splice(order.indexOf(ex['Barbell Row']) + 1, 0, ex.Squat);
    sup[ex['Barbell Row']] = '_g7';
    sup[ex.Squat] = '_g7';
    assert.strictEqual(
      (await put('ann', `/api/sessions/${sid}/exercises/order`, { ids: order, supersets: sup })).status,
      200,
    );
    r = await post('ann', `/api/sessions/${sid}/exercises/${ex['Barbell Row']}/swap`, { name: 'Squat' });
    assert.strictEqual(r.body.mode, 'merged');
    assert.deepStrictEqual(
      layout(r.body.session).find((x) => x[0] === 'Squat'),
      ['Squat', null],
    );
  });

  test("finish keeps the superset (and the replacement's round offset); history/feed carry them", async () => {
    const before = await active('ann');
    const bd = before.exercises.find((e) => e.name === 'Bench Dips');
    await patch('ann', `/api/sessions/${sid}/exercises/${bd.id}/sets/${bd.sets[0].id}?live=1`, {
      reps: 12,
      savedAt: now(),
    });
    const dp = before.exercises.find((e) => e.name === 'Diamond Push-Up');
    await post('ann', `/api/sessions/${sid}/exercises/${dp.id}/sets?live=1`, { id: ID('dp1') });
    await patch('ann', `/api/sessions/${sid}/exercises/${dp.id}/sets/${ID('dp1')}?live=1`, {
      reps: 12,
      savedAt: now(),
    });
    const r = await patch('ann', `/api/sessions/${sid}/finish`);
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const done = (await get('ann', `/api/sessions/${sid}`)).body;
    // Squat never had a set row: kept as it is (only exercises emptied BY the prune go).
    assert.deepStrictEqual(layout(done), [
      ['Dips', null],
      ['Bench Dips', '_g5'],
      ['Diamond Push-Up', '_g5'],
      ['Squat', null],
    ]);
    assert.strictEqual(done.exercises[1].roundOffset, 1);
    const feed = await get('ben', '/api/feed');
    const item = feed.body.items.find((s) => s.id === sid);
    assert.ok(item, 'in the friend feed');
    assert.deepStrictEqual(layout(item), layout(done));
    assert.strictEqual(item.exercises[1].roundOffset, 1);
    const fh = await get('ben', `/api/friends/${names.ann}/sessions/${sid}`);
    assert.deepStrictEqual(layout(fh.body), layout(done));
  });

  test('live guards: link on a finished workout is 409 already_finished', async () => {
    const ids = (await get('ann', `/api/sessions/${sid}`)).body.exercises.map((e) => e.id);
    const r = await put('ann', `/api/sessions/${sid}/exercises/order`, { ids, supersets: {} });
    assert.deepStrictEqual([r.status, r.body.code], [409, 'already_finished']);
    const a = await post('ann', `/api/sessions/${sid}/exercises?live=1`, {
      id: ID('late'),
      name: 'Curl',
      supersetWith: ids[0],
    });
    assert.deepStrictEqual([a.status, a.body.code], [409, 'already_finished']);
    assert.deepStrictEqual(
      layout((await get('ann', `/api/sessions/${sid}`)).body).map((x) => x[1]),
      [null, '_g5', '_g5', null],
    );
  });

  test('edit window: removing one of a finished pair unlinks the other', async () => {
    const s = (await get('ann', `/api/sessions/${sid}`)).body;
    const r = await del('ann', `/api/sessions/${sid}/exercises/${s.exercises[2].id}`);
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(layout((await get('ann', `/api/sessions/${sid}`)).body), [
      ['Dips', null],
      ['Bench Dips', null],
      ['Squat', null],
    ]);
    assert.strictEqual(
      (await get('ann', `/api/sessions/${sid}`)).body.exercises[1].roundOffset,
      undefined,
      'offset cleared with the group',
    );
  });

  test('"+ superset" on old data with tied positions: renumbered first, stored group id returned', async () => {
    const s2 = ID('s2');
    await pool.query('INSERT INTO sessions (id, started_at, user_id) VALUES ($1, NOW(), $2)', [s2, U.ben.id]);
    for (const [i, n] of [
      ['t1', 'Squat'],
      ['t2', 'Lunge'],
      ['t3', 'Row'],
    ]) {
      await pool.query('INSERT INTO session_exercises (id, session_id, name, position) VALUES ($1, $2, $3, 0)', [
        ID(i),
        s2,
        n,
      ]);
    }
    const order = (
      await pool.query('SELECT id FROM session_exercises WHERE session_id = $1 ORDER BY position, created_at, id', [s2])
    ).rows.map((r) => r.id);
    const r = await post('ben', `/api/sessions/${s2}/exercises?live=1`, {
      id: ID('t4'),
      name: 'Curl',
      supersetWith: order[0],
      supersetId: '_mine',
    });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const rows = (
      await pool.query(
        'SELECT id, position, superset_id FROM session_exercises WHERE session_id = $1 ORDER BY position',
        [s2],
      )
    ).rows;
    assert.deepStrictEqual(
      rows.map((x) => x.position),
      [0, 1, 2, 3],
      'distinct positions',
    );
    assert.deepStrictEqual(
      rows.map((x) => x.id),
      [order[0], ID('t4'), order[1], order[2]],
      'right after the anchor',
    );
    assert.strictEqual(r.body.supersetId, rows[1].superset_id);
    assert.strictEqual(rows[0].superset_id, rows[1].superset_id);
    await pool.query('DELETE FROM sessions WHERE id = $1', [s2]);
  });

  test('set rows can carry a target (a typed line added live); bad targets → 400', async () => {
    const s3 = ID('s3');
    assert.strictEqual((await post('ben', '/api/sessions', { id: s3, startedAt: now() })).status, 200);
    await post('ben', `/api/sessions/${s3}/exercises?live=1`, { id: ID('u1'), name: 'Dips' });
    assert.strictEqual(
      (
        await post('ben', `/api/sessions/${s3}/exercises/${ID('u1')}/sets?live=1`, {
          id: ID('u1a'),
          targetReps: 10,
          targetWeight: 25,
        })
      ).status,
      200,
    );
    assert.strictEqual(
      (await post('ben', `/api/sessions/${s3}/exercises/${ID('u1')}/sets?live=1`, { id: ID('u1b'), targetReps: 0 }))
        .status,
      400,
    );
    assert.strictEqual(
      (await post('ben', `/api/sessions/${s3}/exercises/${ID('u1')}/sets?live=1`, { id: ID('u1c'), targetWeight: 5 }))
        .status,
      400,
    );
    const st = (await active('ben')).exercises[0].sets;
    assert.deepStrictEqual(
      st.map((x) => [x.targetReps, x.targetWeight]),
      [[10, 25]],
    );
    await del('ben', `/api/sessions/${s3}?discard=1`);
  });

  test('round 2 #2: swap mid-superset with non-contiguous saved rounds starts at the first unsaved round', async () => {
    const s4 = ID('s4');
    assert.strictEqual((await post('ben', '/api/sessions', { id: s4, startedAt: now() })).status, 200);
    for (const [k, n] of [
      ['v1', 'Dips'],
      ['v2', 'Push-Up'],
    ]) {
      await post('ben', `/api/sessions/${s4}/exercises?live=1`, { id: ID(k), name: n });
      for (let i = 0; i < 4; i++)
        await post('ben', `/api/sessions/${s4}/exercises/${ID(k)}/sets?live=1`, { id: ID(k + 's' + i) });
    }
    await put('ben', `/api/sessions/${s4}/exercises/order`, {
      ids: [ID('v1'), ID('v2')],
      supersets: { [ID('v1')]: '_q', [ID('v2')]: '_q' },
    });
    // Dips: rounds 1 and 3 saved, 2 and 4 not
    for (const i of [0, 2])
      await patch('ben', `/api/sessions/${s4}/exercises/${ID('v1')}/sets/${ID('v1s' + i)}?live=1`, {
        reps: 10,
        savedAt: now(),
      });
    const r = await post('ben', `/api/sessions/${s4}/exercises/${ID('v1')}/swap`, { name: 'Bench Dips' });
    assert.strictEqual(r.body.mode, 'split');
    assert.deepStrictEqual(layout(r.body.session), [
      ['Dips', null],
      ['Bench Dips', '_q'],
      ['Push-Up', '_q'],
    ]);
    assert.strictEqual(r.body.session.exercises[1].roundOffset, 1, 'round 2 = first unsaved, not savedCount (2)');
    assert.strictEqual(r.body.session.exercises[1].sets.length, 2);
    await del('ben', `/api/sessions/${s4}?discard=1`);
  });

  test('round 2 #3: set targets only on a live write', async () => {
    const s5 = ID('s5');
    assert.strictEqual((await post('ben', '/api/sessions', { id: s5, startedAt: now() })).status, 200);
    await post('ben', `/api/sessions/${s5}/exercises?live=1`, { id: ID('w1'), name: 'Dips' });
    const no = await post('ben', `/api/sessions/${s5}/exercises/${ID('w1')}/sets`, { id: ID('w1a'), targetReps: 10 });
    assert.strictEqual(no.status, 400);
    assert.strictEqual(
      (await post('ben', `/api/sessions/${s5}/exercises/${ID('w1')}/sets`, { id: ID('w1b') })).status,
      200,
      'plain add still fine',
    );
    assert.strictEqual(
      (await post('ben', `/api/sessions/${s5}/exercises/${ID('w1')}/sets?live=1`, { id: ID('w1c'), targetReps: 10 }))
        .status,
      200,
    );
    const st = (await active('ben')).exercises[0].sets;
    assert.deepStrictEqual(
      st.map((x) => x.targetReps),
      [null, 10],
    );
    await del('ben', `/api/sessions/${s5}?discard=1`);
  });

  let planId;
  test('plans: superset groups are validated, numbered, stored and returned', async () => {
    const exercises = [
      { name: 'Dips', sets: 3, reps: 10, superset: 'a' },
      { name: 'Push-Up', sets: 3, reps: 10, superset: 'a' },
      { name: 'Barbell Row', sets: 4, reps: 8, weight: 135 },
      { name: 'Cable Fly', sets: 3, reps: 12, superset: 7 },
      { name: 'Tricep Pushdown', sets: 3, reps: 12, superset: 7 },
      { name: 'Lone', sets: 2, reps: 5, superset: 9 }, // alone: not a superset
    ];
    const c = await post('ann', '/api/plans', { kind: 'plan', plannedFor: await dayOffset(1), exercises });
    assert.strictEqual(c.status, 200, JSON.stringify(c.body));
    planId = c.body.id;
    assert.deepStrictEqual(
      c.body.exercises.map((e) => [e.name, e.superset ?? null]),
      [
        ['Dips', 1],
        ['Push-Up', 1],
        ['Barbell Row', null],
        ['Cable Fly', 2],
        ['Tricep Pushdown', 2],
        ['Lone', null],
      ],
    );
    assert.strictEqual(
      (
        await post('ann', '/api/plans', {
          kind: 'plan',
          plannedFor: await dayOffset(1),
          exercises: [{ name: 'Dips', sets: 3, reps: 10, superset: { x: 1 } }],
        })
      ).status,
      400,
    );
    // friends see the grouping
    const fp = await get('ben', `/api/friends/${names.ann}/plans`);
    const p = fp.body.items.find((x) => x.id === planId);
    assert.deepStrictEqual(
      p.exercises.map((e) => e.superset ?? null),
      [1, 1, null, 2, 2, null],
    );
  });

  test("starting a plan (own or a friend's) starts the workout already linked", async () => {
    const b = await post('ben', `/api/plans/${planId}/start`);
    assert.strictEqual(b.status, 200, JSON.stringify(b.body));
    const g = b.body.exercises.map((e) => e.supersetId || null);
    assert.ok(g[0] && g[0] === g[1], 'Dips + Push-Up linked');
    assert.ok(g[3] && g[3] === g[4] && g[3] !== g[0], 'Cable Fly + Tricep Pushdown linked, own group');
    assert.deepStrictEqual([g[2], g[5]], [null, null]);
    assert.deepStrictEqual(
      b.body.exercises.map((e) => e.sets.length),
      [3, 3, 4, 3, 3, 2],
    );
    assert.deepStrictEqual(
      layout(await active('ben')).map((x) => x[1]),
      g,
    );
    await del('ben', `/api/sessions/${b.body.id}?discard=1`);
    const a = await post('ann', `/api/plans/${planId}/start`);
    assert.strictEqual(a.status, 200);
    assert.ok(a.body.exercises[0].supersetId && a.body.exercises[0].supersetId === a.body.exercises[1].supersetId);
    await del('ann', `/api/sessions/${a.body.id}?discard=1`);
  });

  test('finish: a planned partner left untouched is pruned and the other is no longer linked', async () => {
    const b = (await post('ben', `/api/plans/${planId}/start`)).body;
    const dips = b.exercises[0];
    const r = await patch('ben', `/api/sessions/${b.id}/exercises/${dips.id}/sets/${dips.sets[0].id}?live=1`, {
      reps: 10,
      weight: 0,
      savedAt: now(),
    });
    assert.strictEqual(r.status, 200);
    assert.strictEqual((await patch('ben', `/api/sessions/${b.id}/finish`)).status, 200);
    assert.deepStrictEqual(layout((await get('ben', `/api/sessions/${b.id}`)).body), [['Dips', null]]);
  });
});
