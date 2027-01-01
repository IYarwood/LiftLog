// Integration tests for assigning plans to people (routes/plans.js
// /:id/assignees, /:id/assignment; db/assignments.js) against the REAL test
// DB. Throwaway users have the prefix "zzas_" and are deleted afterwards.
// Safety: only run when DATABASE_URL names a *_test database (never prod).
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert');

const { skip, makeUser } = require('./helpers/db');

const request = require('supertest');
const pool = require('../src/db/pool');
const app = require('../src/app');

const tag = Math.random().toString(36).slice(2, 8);
const names = {
  ann: `zzas_ann_${tag}`, // owner
  ben: `zzas_ben_${tag}`, // ann's friend, assigned
  eve: `zzas_eve_${tag}`, // ann's friend, not assigned
  cat: `zzas_cat_${tag}`, // pending request only
  dan: `zzas_dan_${tag}`, // stranger
  fay: `zzas_fay_${tag}`, // ann's friend (a third one, for re-saves)
};
const U = {};

const auth = (who) => ({ Authorization: `Bearer ${U[who].token}` });
const get = (who, url) => request(app).get(url).set(auth(who));
const post = (who, url, body) =>
  request(app)
    .post(url)
    .set(auth(who))
    .send(body || {});
const put = (who, url, body) => request(app).put(url).set(auth(who)).send(body);
const patch = (who, url, body) =>
  request(app)
    .patch(url)
    .set(auth(who))
    .send(body || {});
const del = (who, url) => request(app).delete(url).set(auth(who));
const assign = (who, id, list) => put(who, `/api/plans/${id}/assignees`, { usernames: list.map((k) => names[k] || k) });
const now = () => new Date().toISOString();

async function dayOffset(n) {
  const { TIMEZONE } = require('../src/leaderboard/points');
  const r = await pool.query(`SELECT to_char((NOW() AT TIME ZONE $1)::date + $2::int, 'YYYY-MM-DD') AS d`, [
    TIMEZONE,
    n,
  ]);
  return r.rows[0].d;
}
const upper = [{ name: 'Bench Press', sets: 1, reps: 5, weight: 185 }];
async function newPlan(who, extra = {}) {
  const r = await post(who, '/api/plans', { kind: 'plan', plannedFor: await dayOffset(1), exercises: upper, ...extra });
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  return r.body.id;
}
const assignedIds = async (who) => ((await get(who, '/api/plans')).body.assigned || []).map((p) => p.id);
const statusOf = async (id) => (await get('ann', `/api/plans/${id}/assignees`)).body.assignees;
// Start, save the one set, finish: as `who`, from plan `id`.
async function doPlan(who, id) {
  const s = await post(who, `/api/plans/${id}/start`);
  assert.strictEqual(s.status, 200, JSON.stringify(s.body));
  const ex = s.body.exercises[0];
  await patch(who, `/api/sessions/${s.body.id}/exercises/${ex.id}/sets/${ex.sets[0].id}`, {
    reps: 5,
    weight: 185,
    savedAt: now(),
  });
  assert.strictEqual((await patch(who, `/api/sessions/${s.body.id}/finish`)).status, 200);
  return s.body.id;
}

describe('assign plans to friends (integration, real test DB)', { skip }, () => {
  before(async () => {
    await pool.query("DELETE FROM users WHERE username LIKE 'zzas\\_%'");
    for (const k of Object.keys(names)) U[k] = await makeUser(names[k]);
    const friends =
      "INSERT INTO friendships (requester_id, addressee_id, status, accepted_at) VALUES ($1, $2, 'accepted', NOW())";
    await pool.query(friends, [U.ann.id, U.ben.id]);
    await pool.query(friends, [U.eve.id, U.ann.id]);
    await pool.query(friends, [U.ann.id, U.fay.id]);
    await pool.query('INSERT INTO friendships (requester_id, addressee_id) VALUES ($1, $2)', [U.ann.id, U.cat.id]);
  });
  after(async () => {
    await pool.query('DELETE FROM users WHERE id = ANY($1)', [Object.values(U).map((u) => u.id)]);
    await pool.end();
  });

  test('only accepted friends can be assigned (never strangers, pending, unknown or yourself)', async () => {
    const id = await newPlan('ann');
    for (const who of ['cat', 'dan', 'nobody_here_zz', 'ann']) {
      const r = await assign('ann', id, ['ben', who]);
      assert.strictEqual(r.status, 400, who);
      assert.strictEqual(r.body.code, 'not_friends');
      assert.deepStrictEqual(r.body.usernames, [names[who] || who]);
    }
    assert.deepStrictEqual(await statusOf(id), [], 'a refused PUT saves nothing (not even ben)');
    for (const body of [{}, { usernames: 'x' }, { usernames: [1] }, { usernames: Array(51).fill('a') }]) {
      assert.strictEqual((await put('ann', `/api/plans/${id}/assignees`, body)).status, 400);
    }
    const ok = await assign('ann', id, ['ben', ` ${names.ben.toUpperCase()} `]);
    assert.strictEqual(ok.status, 200);
    assert.deepStrictEqual(ok.body.assignees, [{ username: names.ben, status: 'not_started' }]);
    assert.deepStrictEqual(
      ok.body.friends.map((f) => [f.username, f.assigned]),
      [
        [names.ben, true],
        [names.eve, false],
        [names.fay, false],
      ],
      'the picker lists accepted friends only',
    );
  });

  test('only the owner manages assignees, edits or deletes; assignees and others get 404', async () => {
    const id = await newPlan('ann', { name: 'Upper A' });
    await assign('ann', id, ['ben']);
    const body = { kind: 'plan', plannedFor: await dayOffset(1), exercises: upper };
    for (const who of ['ben', 'eve', 'dan']) {
      assert.strictEqual((await get(who, `/api/plans/${id}/assignees`)).status, 404, who);
      assert.strictEqual((await assign(who, id, ['ben'])).status, 404, who);
      assert.strictEqual((await put(who, `/api/plans/${id}`, body)).status, 404, who);
      assert.strictEqual((await del(who, `/api/plans/${id}`)).status, 404, who);
    }
    const p = await get('ann', `/api/plans/${id}`);
    assert.strictEqual(p.body.name, 'Upper A', 'unchanged');
    assert.deepStrictEqual(p.body.assignees, [{ username: names.ben, status: 'not_started' }]);
  });

  test('visibility: assignees see it (from the owner); other friends and strangers do not', async () => {
    const open = await newPlan('ann', { name: 'for everyone' });
    const id = await newPlan('ann', { name: 'for ben' });
    await assign('ann', id, ['ben']);

    const b = await get('ben', `/api/plans/${id}`);
    assert.strictEqual(b.status, 200);
    assert.strictEqual(b.body.from, names.ann);
    assert.strictEqual(b.body.assignees, undefined, "an assignee doesn't see the other assignees");
    assert.ok((await assignedIds('ben')).includes(id));

    for (const who of ['eve', 'dan', 'cat']) {
      assert.strictEqual((await get(who, `/api/plans/${id}`)).status, 404, who);
      assert.ok(!(await assignedIds(who)).includes(id), who);
    }
    const feedIds = async (who) => (await get(who, '/api/feed/planned')).body.items.map((p) => p.id);
    const profileIds = async (who) => (await get(who, `/api/friends/${names.ann}/plans`)).body.items.map((p) => p.id);
    assert.ok(!(await feedIds('eve')).includes(id), 'out of the all-friends feed');
    assert.ok(!(await profileIds('eve')).includes(id), "and off ann's profile for eve");
    assert.ok((await feedIds('eve')).includes(open), 'a plan with no assignees is as before');
    assert.ok((await feedIds('ben')).includes(id), 'no assignments, or I am assigned');
    assert.ok((await profileIds('ben')).includes(id));
    // Only an assignee can start it; other friends can't even copy it.
    assert.strictEqual((await post('eve', `/api/plans/${id}/start`)).status, 404);
    assert.strictEqual((await post('dan', `/api/plans/${id}/start`)).status, 404);
  });

  test("the owner's edits reach the assignee (one shared plan)", async () => {
    const id = await newPlan('ann');
    await assign('ann', id, ['ben']);
    const edited = [{ name: 'Barbell Row', sets: 4, reps: 8, weight: 155 }];
    const r = await put('ann', `/api/plans/${id}`, { kind: 'plan', plannedFor: await dayOffset(2), exercises: edited });
    assert.strictEqual(r.status, 200);
    const b = await get('ben', `/api/plans/${id}`);
    assert.deepStrictEqual(
      b.body.exercises.map((e) => [e.name, e.sets, e.reps, e.weight]),
      [['Barbell Row', 4, 8, 155]],
    );
    assert.strictEqual(b.body.plannedFor, await dayOffset(2));
  });

  test('status per person: start (a copy) -> in progress -> done; the one-off plan leaves their list', async () => {
    const id = await newPlan('ann');
    await assign('ann', id, ['ben', 'eve']);
    const s = await post('ben', `/api/plans/${id}/start`);
    assert.strictEqual(s.status, 200);
    assert.strictEqual(s.body.fromUsername, names.ann);
    assert.deepStrictEqual(
      (await statusOf(id)).map((a) => [a.username, a.status]),
      [
        [names.ben, 'in_progress'],
        [names.eve, 'not_started'],
      ],
    );
    assert.ok(!(await assignedIds('ben')).includes(id), 'hidden from ben while his workout is live');
    const own = await get('ann', `/api/plans/${id}`);
    assert.strictEqual(own.status, 200, "ann's plan is not used up by ben's start");
    assert.strictEqual(own.body.done, undefined);

    const ex = s.body.exercises[0];
    await patch('ben', `/api/sessions/${s.body.id}/exercises/${ex.id}/sets/${ex.sets[0].id}`, {
      reps: 5,
      weight: 185,
      savedAt: now(),
    });
    assert.strictEqual((await patch('ben', `/api/sessions/${s.body.id}/finish`)).status, 200);
    const [ben, eve] = await statusOf(id);
    assert.strictEqual(ben.status, 'done');
    assert.ok(!Number.isNaN(Date.parse(ben.doneAt)));
    assert.strictEqual(eve.status, 'not_started');
    assert.ok(!(await assignedIds('ben')).includes(id), 'gone for ben once he finished it');
    assert.ok((await assignedIds('eve')).includes(id), 'still there for eve');
    assert.strictEqual(
      (await get('ann', '/api/plans')).body.plans.find((p) => p.id === id).assignees[0].status,
      'done',
      "ann's list carries it (Home: with @ben, done 7:40 PM)",
    );
    // Deleting that workout later: not done any more (the FK sets it back).
    await pool.query('DELETE FROM sessions WHERE id = $1', [s.body.id]);
    assert.strictEqual((await statusOf(id))[0].status, 'not_started');
  });

  test('discarding the workout puts it back to not started', async () => {
    const id = await newPlan('ann');
    await assign('ann', id, ['ben']);
    const s = await post('ben', `/api/plans/${id}/start`);
    assert.strictEqual((await del('ben', `/api/sessions/${s.body.id}?discard=1`)).status, 200);
    assert.strictEqual((await statusOf(id))[0].status, 'not_started');
    assert.ok((await assignedIds('ben')).includes(id));
  });

  test('a routine can be assigned; it stays in their list after each workout', async () => {
    const r = await post('ann', '/api/plans', { kind: 'routine', name: 'Arm day', exercises: upper });
    const id = r.body.id;
    await assign('ann', id, ['ben']);
    await doPlan('ben', id);
    const mine = (await get('ben', '/api/plans')).body.assigned.find((p) => p.id === id);
    assert.ok(mine, 'still listed');
    assert.strictEqual(mine.kind, 'routine');
    assert.strictEqual(mine.from, names.ann);
    await doPlan('ben', id); // and again
    assert.strictEqual((await statusOf(id))[0].status, 'done');
  });

  test('remove from my plans: hidden for them, "removed" for the owner', async () => {
    const id = await newPlan('ann');
    await assign('ann', id, ['ben', 'eve']);
    assert.strictEqual((await del('dan', `/api/plans/${id}/assignment`)).status, 404);
    assert.strictEqual((await del('ann', `/api/plans/${id}/assignment`)).status, 404, 'the owner is not an assignee');
    assert.strictEqual((await del('eve', `/api/plans/${id}/assignment`)).status, 200);
    assert.strictEqual((await del('eve', `/api/plans/${id}/assignment`)).status, 404, 'once');
    assert.ok(!(await assignedIds('eve')).includes(id));
    assert.strictEqual((await get('eve', `/api/plans/${id}`)).status, 404);
    assert.strictEqual((await post('eve', `/api/plans/${id}/start`)).status, 404);
    assert.deepStrictEqual(
      (await statusOf(id)).find((a) => a.username === names.eve),
      { username: names.eve, status: 'not_started', removed: true },
    );
    // Saving the list for another reason (adding a third friend) keeps her removed.
    const add = await assign('ann', id, ['ben', 'eve', 'fay']);
    assert.strictEqual(add.status, 200);
    assert.strictEqual(add.body.assignees.find((a) => a.username === names.eve).removed, true);
    assert.ok(!(await assignedIds('eve')).includes(id), 'still off her list');
    assert.ok((await assignedIds('fay')).includes(id), 'fay has it');
    // "add again": only an explicit readd gives it back, and only to her.
    const bad = await put('ann', `/api/plans/${id}/assignees`, { usernames: [names.ben], readd: [names.eve] });
    assert.strictEqual(bad.status, 400, 'readd must be on the list');
    for (const readd of ['x', [1]]) {
      assert.strictEqual(
        (await put('ann', `/api/plans/${id}/assignees`, { usernames: [names.ben, names.eve], readd })).status,
        400,
      );
    }
    assert.strictEqual(
      (await put('eve', `/api/plans/${id}/assignees`, { usernames: [names.eve], readd: [names.eve] })).status,
      404,
      'owner only',
    );
    const again = await put('ann', `/api/plans/${id}/assignees`, {
      usernames: [names.ben, names.eve, names.fay],
      readd: [names.eve],
    });
    assert.strictEqual(again.status, 200);
    assert.ok(!('removed' in again.body.assignees.find((a) => a.username === names.eve)));
    assert.ok((await assignedIds('eve')).includes(id), 'add again: back on her list');
    assert.strictEqual((await post('eve', `/api/plans/${id}/start`)).status, 200, 'and she can start it');
    await del('eve', `/api/sessions/${(await get('eve', '/api/sessions/active')).body.id}?discard=1`);
    // Remove + add back still works (a new row, not hidden).
    assert.strictEqual((await del('fay', `/api/plans/${id}/assignment`)).status, 200);
    await assign('ann', id, ['ben', 'eve']);
    await assign('ann', id, ['ben', 'eve', 'fay']);
    assert.ok((await assignedIds('fay')).includes(id), 'removed and added back: back on her list');
    // Taking ben off: gone for him.
    await assign('ann', id, ['eve']);
    assert.ok(!(await assignedIds('ben')).includes(id));
  });

  test("unfriending removes the plans either assigned to the other; the owner's delete cascades", async () => {
    const id = await newPlan('ann');
    await assign('ann', id, ['eve', 'ben']);
    assert.strictEqual((await del('eve', `/api/friends/${names.ann}`)).status, 200);
    assert.deepStrictEqual(
      (await statusOf(id)).map((a) => a.username),
      [names.ben],
    );
    assert.strictEqual((await get('eve', `/api/plans/${id}`)).status, 404);
    assert.strictEqual((await del('ann', `/api/plans/${id}`)).status, 200);
    const left = await pool.query('SELECT 1 FROM plan_assignments WHERE plan_id = $1', [id]);
    assert.strictEqual(left.rows.length, 0);
    assert.ok(!(await assignedIds('ben')).includes(id));
  });

  // The start waits for the plan lock; an unassign committed meanwhile must
  // win (re-checked after the lock), not the statement's older snapshot.
  test('an unassign that commits while a start waits for the plan lock: 404, no workout', async () => {
    const id = await newPlan('ann');
    await assign('ann', id, ['ben']);
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM plans WHERE id = $1 FOR UPDATE', [id]);
      const started = post('ben', `/api/plans/${id}/start`).then((r) => r);
      // Wait until the start is blocked on the plan lock (its query, waiting on a lock).
      let blocked = false;
      for (let i = 0; i < 150 && !blocked; i++) {
        const w = await pool.query(
          `SELECT 1 FROM pg_stat_activity
            WHERE wait_event_type = 'Lock' AND query LIKE '%AS assigned FROM plans p%'`,
        );
        blocked = w.rows.length > 0;
        if (!blocked) await new Promise((r) => setTimeout(r, 20));
      }
      assert.ok(blocked, 'the start is waiting for the plan lock');
      await holder.query('DELETE FROM plan_assignments WHERE plan_id = $1 AND user_id = $2', [id, U.ben.id]);
      await holder.query('COMMIT');
      const r = await started;
      assert.strictEqual(r.status, 404, JSON.stringify(r.body));
      const live = await get('ben', '/api/sessions/active');
      assert.ok(!live.body || !live.body.id, 'no workout was started');
    } finally {
      await holder.query('ROLLBACK').catch(() => {}); // no-op after COMMIT; ends it if an assert failed
      holder.release();
    }
  });
});
