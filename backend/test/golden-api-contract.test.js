// Golden API contract tests for routes/sessions/ and routes/plans.js (plus
// the read-only friend views of plans), against the REAL test DB.
//
// Every response is compared to a recorded snapshot in test/golden/
// golden-api-contract.json: status, full JSON body and key order (see
// helpers/golden.js for what is normalized). Then every 400/403/404/409 path in
// routes/sessions/ and plans.js that a request can reach is hit once, with its
// status asserted here and its exact body in the snapshot. Race-only paths
// (drop_conflict, a live write losing to a concurrent finish) are covered by
// the feature integration tests instead.
//
// Throwaway users are "zzgold_*", session/exercise/set ids "zzgold_*", and a
// library row "Zzgold Lib Plank"; all are removed before and after.
// Re-record after an intended API change: UPDATE_GOLDEN=1 npm test -- test/golden-api-contract.test.js
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert');

const { skip, makeUser } = require('./helpers/db');
const { golden } = require('./helpers/golden');

const request = require('supertest');
const pool = require('../src/db/pool');
const app = require('../src/app');

const g = golden(__filename);
const U = {};
const T0 = '2026-12-01T10:00:00.000Z';
const SAVED = '2026-12-01T10:05:00.000Z';
const FUTURE = '2099-06-01';
const LIVE = '?live=1';

const call = (who, method, url, body) => {
  let r = request(app)[method](url);
  if (who) r = r.set('Authorization', `Bearer ${U[who].token}`);
  return body === undefined ? r : r.send(body);
};
const S = (rest = '') => `/api/sessions${rest}`;

async function cleanup() {
  await pool.query("DELETE FROM users WHERE username LIKE 'zzgold\\_%'");
  await pool.query("DELETE FROM exercises WHERE name = 'Zzgold Lib Plank'");
}

describe('API contract: sessions + plans (golden, real test DB)', { skip }, () => {
  before(async () => {
    await cleanup();
    for (const k of ['ann', 'ben', 'dan']) {
      U[k] = await makeUser(`zzgold_${k}`);
      g.label(U[k].id, `user:${k}`);
    }
    // ann <-> ben accepted friends; dan is a stranger.
    await pool.query(
      "INSERT INTO friendships (requester_id, addressee_id, status, accepted_at) VALUES ($1, $2, 'accepted', NOW())",
      [U.ann.id, U.ben.id],
    );
  });

  after(async () => {
    try {
      g.save();
    } finally {
      await cleanup();
      await pool.end();
    }
  });

  // ── A. A live workout, start to finish ─────────────────────────────────────
  describe('session lifecycle', () => {
    test('auth/me and no active workout', async () => {
      g.check('auth.me', await call('ann', 'get', '/api/auth/me'), 200);
      g.check('sessions.active.none', await call('ann', 'get', S('/active')), 200);
    });

    test('start, add exercises of every kind, replay an add', async () => {
      g.check('sessions.create', await call('ann', 'post', S(), { id: 'zzgold_s1', startedAt: T0 }), 200);
      g.check(
        'exercises.add.reps',
        await call('ann', 'post', S('/zzgold_s1/exercises' + LIVE), { id: 'zzgold_e1', name: 'zzgold press' }),
        200,
      );
      g.check(
        'exercises.add.replay',
        await call('ann', 'post', S('/zzgold_s1/exercises' + LIVE), { id: 'zzgold_e1', name: 'Zzgold Press' }),
        200,
      );
      g.check(
        'exercises.add.time',
        await call('ann', 'post', S('/zzgold_s1/exercises' + LIVE), {
          id: 'zzgold_e2',
          name: 'Zzgold Plank',
          tracks: 'time',
        }),
        200,
      );
      g.check(
        'exercises.add.cardio',
        await call('ann', 'post', S('/zzgold_s1/exercises' + LIVE), {
          id: 'zzgold_e3',
          name: 'Zzgold Row',
          tracks: 'cardio',
          unit: 'km',
        }),
        200,
      );
      g.check(
        'exercises.add.superset',
        await call('ann', 'post', S('/zzgold_s1/exercises' + LIVE), {
          id: 'zzgold_e4',
          name: 'Zzgold Curl',
          supersetWith: 'zzgold_e1',
          supersetId: 'zzgoldgrp1',
        }),
        200,
      );
    });

    test('sets: add, save, drop, timed, cardio, planned row', async () => {
      const e = (ex, rest = '') => S(`/zzgold_s1/exercises/${ex}/sets${rest}`);
      g.check('sets.add', await call('ann', 'post', e('zzgold_e1', LIVE), { id: 'zzgold_t1' }), 200);
      g.check(
        'sets.save',
        await call('ann', 'patch', e('zzgold_e1', '/zzgold_t1' + LIVE), { reps: 8, weight: 135, savedAt: SAVED }),
        200,
      );
      g.check(
        'sets.drop.add',
        await call('ann', 'post', e('zzgold_e1', LIVE), {
          id: 'zzgold_d1',
          parentSetId: 'zzgold_t1',
          targetWeight: 115,
        }),
        200,
      );
      g.check(
        'sets.drop.replay',
        await call('ann', 'post', e('zzgold_e1', LIVE), {
          id: 'zzgold_d1',
          parentSetId: 'zzgold_t1',
          targetWeight: 115,
        }),
        200,
      );
      g.check(
        'sets.drop.save',
        await call('ann', 'patch', e('zzgold_e1', '/zzgold_d1' + LIVE), { reps: 6, weight: 115, savedAt: SAVED }),
        200,
      );
      await call('ann', 'post', e('zzgold_e2', LIVE), { id: 'zzgold_t2' }).expect(200);
      g.check(
        'sets.save.time',
        await call('ann', 'patch', e('zzgold_e2', '/zzgold_t2' + LIVE), { duration: 60, savedAt: SAVED }),
        200,
      );
      await call('ann', 'post', e('zzgold_e3', LIVE), { id: 'zzgold_t3' }).expect(200);
      g.check(
        'sets.save.cardio',
        await call('ann', 'patch', e('zzgold_e3', '/zzgold_t3' + LIVE), {
          duration: 600,
          distance: 2.5,
          incline: 1,
          savedAt: SAVED,
        }),
        200,
      );
      g.check(
        'sets.add.planned',
        await call('ann', 'post', e('zzgold_e4', LIVE), { id: 'zzgold_t4', targetReps: 10, targetWeight: 30 }),
        200,
      );
      g.check('sessions.active.full', await call('ann', 'get', S('/active')), 200);
    });

    test('reorder with supersets, swap (split), finish, history', async () => {
      g.check(
        'exercises.order',
        await call('ann', 'put', S('/zzgold_s1/exercises/order'), {
          ids: ['zzgold_e1', 'zzgold_e4', 'zzgold_e2', 'zzgold_e3'],
          supersets: { zzgold_e1: 'zzgoldgrp1', zzgold_e4: 'zzgoldgrp1' },
        }),
        200,
      );
      await call('ann', 'post', S('/zzgold_s1/exercises/zzgold_e2/sets' + LIVE), { id: 'zzgold_t2b' }).expect(200);
      g.check(
        'exercises.swap.split',
        await call('ann', 'post', S('/zzgold_s1/exercises/zzgold_e2/swap'), {
          name: 'Zzgold Side Plank',
          tracks: 'time',
        }),
        200,
      );
      g.check('sessions.finish', await call('ann', 'patch', S('/zzgold_s1/finish')), 200);
      g.check('sessions.finish.again', await call('ann', 'patch', S('/zzgold_s1/finish')), 200);
      g.check('sessions.get', await call('ann', 'get', S('/zzgold_s1')), 200);
      g.check('sessions.list', await call('ann', 'get', S()), 200);
    });

    test('edit a finished workout (no live flag) and delete one', async () => {
      g.check(
        'sets.edit.finished',
        await call('ann', 'patch', S('/zzgold_s1/exercises/zzgold_e1/sets/zzgold_t1'), { reps: 9 }),
        200,
      );
      g.check('sessions.get.edited', await call('ann', 'get', S('/zzgold_s1')), 200);
      await call('ann', 'post', S(), { id: 'zzgold_s0', startedAt: T0 }).expect(200);
      await call('ann', 'post', S('/zzgold_s0/exercises'), { id: 'zzgold_e0', name: 'Zzgold Press' }).expect(200);
      await call('ann', 'post', S('/zzgold_s0/exercises/zzgold_e0/sets'), { id: 'zzgold_t0' }).expect(200);
      g.check('sets.delete', await call('ann', 'delete', S('/zzgold_s0/exercises/zzgold_e0/sets/zzgold_t0')), 200);
      g.check('exercises.delete', await call('ann', 'delete', S('/zzgold_s0/exercises/zzgold_e0')), 200);
      g.check('sessions.delete', await call('ann', 'delete', S('/zzgold_s0')), 200);
    });
  });

  // ── B. Plans and routines ──────────────────────────────────────────────────
  describe('plans', () => {
    const planBody = {
      kind: 'plan',
      name: 'Leg day',
      plannedFor: FUTURE,
      exercises: [
        { name: 'Zzgold Press', sets: 2, reps: 5, weight: 100, drops: [{ reps: 3, weight: 80 }], dropsOn: 'last' },
        { name: 'Zzgold Plank', sets: 1, duration: 45 },
        { name: 'Zzgold Row', intervals: [{ duration: 300, distance: 1, incline: 2 }], unit: 'km' },
        { name: 'Zzgold Curl', sets: 2, reps: 10, superset: 1 },
        { name: 'Zzgold Dip', sets: 2, reps: 8, superset: 1 },
      ],
    };
    const P = {};

    test('create a plan and a routine, list, get, update', async () => {
      const p = await call('ann', 'post', '/api/plans', planBody);
      P.leg = p.body.id;
      g.label(P.leg, 'plan:leg');
      g.check('plans.create.plan', p, 200);
      const r = await call('ann', 'post', '/api/plans', {
        kind: 'routine',
        name: 'Push',
        exercises: [{ name: 'Zzgold Press', sets: 3, reps: 8 }],
      });
      P.push = r.body.id;
      g.label(P.push, 'plan:push');
      g.check('plans.create.routine', r, 200);
      g.check('plans.list', await call('ann', 'get', '/api/plans'), 200);
      g.check('plans.get', await call('ann', 'get', `/api/plans/${P.leg}`), 200);
      g.check('plans.update', await call('ann', 'put', `/api/plans/${P.leg}`, { ...planBody, name: 'Leg day 2' }), 200);
    });

    test('start a plan, log, finish (plan kept), delete it', async () => {
      const s = await call('ann', 'post', `/api/plans/${P.leg}/start`);
      g.check('plans.start', s, 200);
      const sid = s.body.id;
      const ex = s.body.exercises[0];
      g.check(
        'plans.start.save',
        await call('ann', 'patch', S(`/${sid}/exercises/${ex.id}/sets/${ex.sets[0].id}${LIVE}`), {
          reps: 5,
          weight: 100,
          savedAt: SAVED,
        }),
        200,
      );
      g.check('plans.list.while-live', await call('ann', 'get', '/api/plans'), 200);
      g.check('plans.finish.kept', await call('ann', 'patch', S(`/${sid}/finish`)), 200);
      g.check('plans.list.done', await call('ann', 'get', '/api/plans'), 200);
      g.check('plans.delete', await call('ann', 'delete', `/api/plans/${P.leg}`), 200);
    });

    test('discard: a routine workout, a one-off plan comes back', async () => {
      const r = await call('ann', 'post', `/api/plans/${P.push}/start`).expect(200);
      g.check('sessions.discard.routine', await call('ann', 'delete', S(`/${r.body.id}?discard=1`)), 200);
      const p2 = await call('ann', 'post', '/api/plans', {
        kind: 'plan',
        name: 'Arms',
        plannedFor: FUTURE,
        exercises: [{ name: 'Zzgold Curl', sets: 1, reps: 12 }],
      });
      P.arms = p2.body.id;
      g.label(P.arms, 'plan:arms');
      const s = await call('ann', 'post', `/api/plans/${P.arms}/start`).expect(200);
      g.check(
        'sessions.discard.empty.planRestored',
        await call('ann', 'delete', S(`/${s.body.id}?discard=empty`)),
        200,
      );
    });

    test("a friend sees and starts ann's plan (a copy)", async () => {
      g.check('feed.planned', await call('ben', 'get', '/api/feed/planned'), 200);
      g.check('friends.plans', await call('ben', 'get', '/api/friends/zzgold_ann/plans'), 200);
      const s = await call('ben', 'post', `/api/plans/${P.arms}/start`);
      g.check('plans.start.friend', s, 200);
      g.check('sessions.discard.friend-copy', await call('ben', 'delete', S(`/${s.body.id}?discard=1`)), 200);
      g.check('plans.get.after-friend', await call('ann', 'get', `/api/plans/${P.arms}`), 200);
    });
  });

  // ── C. Every reachable error path ──────────────────────────────────────────
  describe('error paths', () => {
    before(async () => {
      // ann: live zzgold_s2. x1 reps (a1 saved with 3 drops, a2 unsaved with an
      // unsaved drop ad4), x2 time-only (b1), x3 cardio (c1), x4 time + lb (h1).
      const add = (sid, body, live = true) =>
        call('ann', 'post', S(`/${sid}/exercises${live ? LIVE : ''}`), body).expect(200);
      const set = (sid, ex, body) => call('ann', 'post', S(`/${sid}/exercises/${ex}/sets${LIVE}`), body).expect(200);
      await call('ann', 'post', S(), { id: 'zzgold_s2', startedAt: T0 }).expect(200);
      await add('zzgold_s2', { id: 'zzgold_x1', name: 'Zzgold Press' });
      await add('zzgold_s2', { id: 'zzgold_x2', name: 'Zzgold Plank', tracks: 'time' });
      await add('zzgold_s2', { id: 'zzgold_x3', name: 'Zzgold Row', tracks: 'cardio' });
      await add('zzgold_s2', { id: 'zzgold_x4', name: 'Zzgold Hold', tracks: 'time_weight' });
      await set('zzgold_s2', 'zzgold_x1', { id: 'zzgold_a1' });
      await call('ann', 'patch', S(`/zzgold_s2/exercises/zzgold_x1/sets/zzgold_a1${LIVE}`), {
        reps: 5,
        weight: 100,
        savedAt: SAVED,
      }).expect(200);
      for (const d of ['zzgold_ad1', 'zzgold_ad2', 'zzgold_ad3'])
        await set('zzgold_s2', 'zzgold_x1', { id: d, parentSetId: 'zzgold_a1' });
      await set('zzgold_s2', 'zzgold_x1', { id: 'zzgold_a2' });
      await set('zzgold_s2', 'zzgold_x1', { id: 'zzgold_ad4', parentSetId: 'zzgold_a2' });
      await set('zzgold_s2', 'zzgold_x2', { id: 'zzgold_b1' });
      await set('zzgold_s2', 'zzgold_x3', { id: 'zzgold_c1' });
      await set('zzgold_s2', 'zzgold_x4', { id: 'zzgold_h1' });
      // ann: a workout finished 10 days ago (past the 7-day edit window).
      await pool.query(
        "INSERT INTO sessions (id, started_at, finished_at, user_id) VALUES ('zzgold_old', NOW() - interval '10 days', NOW() - interval '10 days', $1)",
        [U.ann.id],
      );
      await pool.query(
        "INSERT INTO session_exercises (id, session_id, name, position) VALUES ('zzgold_o1', 'zzgold_old', 'Zzgold Press', 0)",
      );
      await pool.query(
        "INSERT INTO sets (id, session_exercise_id, position, reps, weight, saved_at) VALUES ('zzgold_os1', 'zzgold_o1', 0, 5, 100, NOW() - interval '10 days')",
      );
      // ben: a live workout with only an empty row (nothing logged).
      await call('ben', 'post', S(), { id: 'zzgold_bs', startedAt: T0 }).expect(200);
      await call('ben', 'post', S(`/zzgold_bs/exercises${LIVE}`), { id: 'zzgold_bx1', name: 'Zzgold Press' }).expect(
        200,
      );
      await call('ben', 'post', S(`/zzgold_bs/exercises/zzgold_bx1/sets${LIVE}`), { id: 'zzgold_bs1' }).expect(200);
      // ben: a plan ann must not see; a library exercise that is time-only.
      const bp = await call('ben', 'post', '/api/plans', {
        kind: 'plan',
        plannedFor: FUTURE,
        exercises: [{ name: 'Zzgold Press', sets: 1, reps: 5 }],
      }).expect(200);
      g.label(bp.body.id, 'plan:ben');
      U.benPlan = bp.body.id;
      const ap = await call('ann', 'post', '/api/plans', {
        kind: 'plan',
        plannedFor: FUTURE,
        exercises: [{ name: 'Zzgold Press', sets: 1, reps: 5 }],
      }).expect(200);
      g.label(ap.body.id, 'plan:ann2');
      U.annPlan = ap.body.id;
      await pool.query("INSERT INTO exercises (name, tracks) VALUES ('Zzgold Lib Plank', 'time')");
    });

    // [name, who, method, url, body, status]
    const x1 = (rest = '') => `/zzgold_s2/exercises/zzgold_x1${rest}`;
    const cases = () => [
      // GET
      ['get.404.unknown', 'ann', 'get', S('/zzgold_nope'), undefined, 404],
      ['get.404.other-user', 'ann', 'get', S('/zzgold_bs'), undefined, 404],
      ['auth.401.no-token', null, 'get', S('/active'), undefined, 401],
      // POST /sessions
      ['create.400.missing', 'ann', 'post', S(), { id: 'zzgold_s9' }, 400],
      ['create.409.active', 'ann', 'post', S(), { id: 'zzgold_s9', startedAt: T0 }, 409],
      // finish
      ['finish.404', 'ann', 'patch', S('/zzgold_nope/finish'), undefined, 404],
      ['finish.404.other-user', 'ann', 'patch', S('/zzgold_bs/finish'), undefined, 404],
      ['finish.409.empty', 'ben', 'patch', S('/zzgold_bs/finish'), undefined, 409],
      // DELETE /sessions/:id (+ discard)
      ['delete.404', 'ann', 'delete', S('/zzgold_nope'), undefined, 404],
      ['delete.403.closed', 'ann', 'delete', S('/zzgold_old'), undefined, 403],
      ['discard.400.mode', 'ann', 'delete', S('/zzgold_s2?discard=yes'), undefined, 400],
      ['discard.404', 'ann', 'delete', S('/zzgold_nope?discard=1'), undefined, 404],
      ['discard.409.finished', 'ann', 'delete', S('/zzgold_s1?discard=1'), undefined, 409],
      ['discard.409.has-sets', 'ann', 'delete', S('/zzgold_s2?discard=empty'), undefined, 409],
      // POST exercises
      ['ex.add.400.id', 'ann', 'post', S('/zzgold_s2/exercises'), { name: 'Zzgold Lunge' }, 400],
      ['ex.add.400.name-empty', 'ann', 'post', S('/zzgold_s2/exercises'), { id: 'zzgold_n1', name: '  ' }, 400],
      [
        'ex.add.400.name-long',
        'ann',
        'post',
        S('/zzgold_s2/exercises'),
        { id: 'zzgold_n1', name: 'x'.repeat(61) },
        400,
      ],
      [
        'ex.add.400.supersetWith',
        'ann',
        'post',
        S('/zzgold_s2/exercises'),
        { id: 'zzgold_n1', name: 'Zzgold Lunge', supersetWith: 5 },
        400,
      ],
      [
        'ex.add.400.tracks',
        'ann',
        'post',
        S('/zzgold_s2/exercises'),
        { id: 'zzgold_n1', name: 'Zzgold Lunge', tracks: 'bogus' },
        400,
      ],
      [
        'ex.add.400.unit',
        'ann',
        'post',
        S('/zzgold_s2/exercises'),
        { id: 'zzgold_n1', name: 'Zzgold Lunge', tracks: 'cardio', unit: 'yd' },
        400,
      ],
      [
        'ex.add.400.group-id',
        'ann',
        'post',
        S('/zzgold_s2/exercises'),
        { id: 'zzgold_n1', name: 'Zzgold Lunge', supersetWith: 'zzgold_x1', supersetId: 'bad id!' },
        400,
      ],
      [
        'ex.add.404.session',
        'ann',
        'post',
        S('/zzgold_nope/exercises'),
        { id: 'zzgold_n1', name: 'Zzgold Lunge' },
        404,
      ],
      [
        'ex.add.404.other-user',
        'ann',
        'post',
        S('/zzgold_bs/exercises'),
        { id: 'zzgold_n1', name: 'Zzgold Lunge' },
        404,
      ],
      [
        'ex.add.409.live-finished',
        'ann',
        'post',
        S('/zzgold_s1/exercises' + LIVE),
        { id: 'zzgold_n1', name: 'Zzgold Lunge' },
        409,
      ],
      ['ex.add.403.closed', 'ann', 'post', S('/zzgold_old/exercises'), { id: 'zzgold_n1', name: 'Zzgold Lunge' }, 403],
      [
        'ex.add.409.id-in-use',
        'ann',
        'post',
        S('/zzgold_s2/exercises'),
        { id: 'zzgold_x2', name: 'Zzgold Lunge' },
        409,
      ],
      [
        'ex.add.409.duplicate-name',
        'ann',
        'post',
        S('/zzgold_s2/exercises'),
        { id: 'zzgold_n1', name: 'ZZGOLD PRESS' },
        409,
      ],
      [
        'ex.add.404.anchor',
        'ann',
        'post',
        S('/zzgold_s2/exercises'),
        { id: 'zzgold_n1', name: 'Zzgold Lunge', supersetWith: 'zzgold_nope' },
        404,
      ],
      // PUT order
      ['order.400.ids', 'ann', 'put', S('/zzgold_s2/exercises/order'), { ids: [] }, 400],
      [
        'order.400.supersets-shape',
        'ann',
        'put',
        S('/zzgold_s2/exercises/order'),
        { ids: ['zzgold_x1'], supersets: [] },
        400,
      ],
      [
        'order.400.superset-split',
        'ann',
        'put',
        S('/zzgold_s2/exercises/order'),
        { ids: ['zzgold_x1', 'zzgold_x2', 'zzgold_x3', 'zzgold_x4'], supersets: { zzgold_x1: 'g1', zzgold_x3: 'g1' } },
        400,
      ],
      ['order.404', 'ann', 'put', S('/zzgold_nope/exercises/order'), { ids: ['zzgold_x1'] }, 404],
      ['order.409.finished', 'ann', 'put', S('/zzgold_s1/exercises/order'), { ids: ['zzgold_e1'] }, 409],
      ['order.400.mismatch', 'ann', 'put', S('/zzgold_s2/exercises/order'), { ids: ['zzgold_x1', 'zzgold_x2'] }, 400],
      // swap
      ['swap.400.name', 'ann', 'post', S(x1('/swap')), { name: '' }, 400],
      ['swap.400.tracks', 'ann', 'post', S(x1('/swap')), { name: 'Zzgold Lunge', tracks: 'bogus' }, 400],
      ['swap.400.unit', 'ann', 'post', S(x1('/swap')), { name: 'Zzgold Lunge', tracks: 'cardio', unit: 'yd' }, 400],
      ['swap.404.session', 'ann', 'post', S('/zzgold_nope/exercises/zzgold_x1/swap'), { name: 'Zzgold Lunge' }, 404],
      ['swap.409.finished', 'ann', 'post', S('/zzgold_s1/exercises/zzgold_e1/swap'), { name: 'Zzgold Lunge' }, 409],
      ['swap.404.exercise', 'ann', 'post', S('/zzgold_s2/exercises/zzgold_nope/swap'), { name: 'Zzgold Lunge' }, 404],
      ['swap.400.same', 'ann', 'post', S(x1('/swap')), { name: 'zzgold press' }, 400],
      // DELETE exercise
      ['ex.delete.409.live-finished', 'ann', 'delete', S('/zzgold_s1/exercises/zzgold_e3' + LIVE), undefined, 409],
      ['ex.delete.404', 'ann', 'delete', S('/zzgold_s2/exercises/zzgold_nope'), undefined, 404],
      ['ex.delete.403.closed', 'ann', 'delete', S('/zzgold_old/exercises/zzgold_o1'), undefined, 403],
      // POST sets
      ['set.add.400.id', 'ann', 'post', S(x1('/sets' + LIVE)), {}, 400],
      ['set.add.400.parent-type', 'ann', 'post', S(x1('/sets' + LIVE)), { id: 'zzgold_n2', parentSetId: 5 }, 400],
      ['set.add.400.targets-not-live', 'ann', 'post', S(x1('/sets')), { id: 'zzgold_n2', targetReps: 5 }, 400],
      [
        'set.add.400.reps-and-duration',
        'ann',
        'post',
        S(x1('/sets' + LIVE)),
        { id: 'zzgold_n2', targetReps: 5, targetDuration: 30 },
        400,
      ],
      ['set.add.400.target-reps', 'ann', 'post', S(x1('/sets' + LIVE)), { id: 'zzgold_n2', targetReps: 0 }, 400],
      [
        'set.add.400.target-duration',
        'ann',
        'post',
        S('/zzgold_s2/exercises/zzgold_x2/sets' + LIVE),
        { id: 'zzgold_n2', targetDuration: 0 },
        400,
      ],
      [
        'set.add.400.target-weight-alone',
        'ann',
        'post',
        S(x1('/sets' + LIVE)),
        { id: 'zzgold_n2', targetWeight: 50 },
        400,
      ],
      [
        'set.add.400.target-distance',
        'ann',
        'post',
        S('/zzgold_s2/exercises/zzgold_x3/sets' + LIVE),
        { id: 'zzgold_n2', targetDistance: 1 },
        400,
      ],
      [
        'set.add.400.target-incline',
        'ann',
        'post',
        S('/zzgold_s2/exercises/zzgold_x3/sets' + LIVE),
        { id: 'zzgold_n2', targetDuration: 60, targetIncline: 41 },
        400,
      ],
      [
        'set.add.409.live-finished',
        'ann',
        'post',
        S('/zzgold_s1/exercises/zzgold_e1/sets' + LIVE),
        { id: 'zzgold_n2' },
        409,
      ],
      ['set.add.404.exercise', 'ann', 'post', S('/zzgold_s2/exercises/zzgold_nope/sets'), { id: 'zzgold_n2' }, 404],
      ['set.add.403.closed', 'ann', 'post', S('/zzgold_old/exercises/zzgold_o1/sets'), { id: 'zzgold_n2' }, 403],
      [
        'set.add.400.timed-reps',
        'ann',
        'post',
        S('/zzgold_s2/exercises/zzgold_x2/sets' + LIVE),
        { id: 'zzgold_n2', targetReps: 5 },
        400,
      ],
      ['set.add.400.reps-duration', 'ann', 'post', S(x1('/sets' + LIVE)), { id: 'zzgold_n2', targetDuration: 30 }, 400],
      [
        'set.add.400.weight-on-time-only',
        'ann',
        'post',
        S('/zzgold_s2/exercises/zzgold_x2/sets' + LIVE),
        { id: 'zzgold_n2', targetDuration: 30, targetWeight: 10 },
        400,
      ],
      [
        'set.add.400.distance-not-cardio',
        'ann',
        'post',
        S('/zzgold_s2/exercises/zzgold_x2/sets' + LIVE),
        { id: 'zzgold_n2', targetDuration: 30, targetDistance: 1 },
        400,
      ],
      // POST sets with parentSetId (drops)
      [
        'drop.400.distance',
        'ann',
        'post',
        S(x1('/sets' + LIVE)),
        { id: 'zzgold_n3', parentSetId: 'zzgold_a2', targetDistance: 1 },
        400,
      ],
      [
        'drop.400.targets-not-live',
        'ann',
        'post',
        S(x1('/sets')),
        { id: 'zzgold_n3', parentSetId: 'zzgold_a2', targetReps: 5 },
        400,
      ],
      [
        'drop.409.live-finished',
        'ann',
        'post',
        S('/zzgold_s1/exercises/zzgold_e1/sets' + LIVE),
        { id: 'zzgold_n3', parentSetId: 'zzgold_t1' },
        409,
      ],
      [
        'drop.404.exercise',
        'ann',
        'post',
        S('/zzgold_s2/exercises/zzgold_nope/sets'),
        { id: 'zzgold_n3', parentSetId: 'zzgold_a2' },
        404,
      ],
      [
        'drop.403.closed',
        'ann',
        'post',
        S('/zzgold_old/exercises/zzgold_o1/sets'),
        { id: 'zzgold_n3', parentSetId: 'zzgold_os1' },
        403,
      ],
      [
        'drop.400.no-weight',
        'ann',
        'post',
        S('/zzgold_s2/exercises/zzgold_x2/sets' + LIVE),
        { id: 'zzgold_n3', parentSetId: 'zzgold_b1' },
        400,
      ],
      [
        'drop.400.timed-reps',
        'ann',
        'post',
        S('/zzgold_s2/exercises/zzgold_x4/sets' + LIVE),
        { id: 'zzgold_n3', parentSetId: 'zzgold_h1', targetReps: 5 },
        400,
      ],
      [
        'drop.400.reps-duration',
        'ann',
        'post',
        S(x1('/sets' + LIVE)),
        { id: 'zzgold_n3', parentSetId: 'zzgold_a2', targetDuration: 30 },
        400,
      ],
      ['drop.404.parent', 'ann', 'post', S(x1('/sets' + LIVE)), { id: 'zzgold_n3', parentSetId: 'zzgold_nope' }, 404],
      [
        'drop.409.parent-moved',
        'ann',
        'post',
        S(x1('/sets' + LIVE)),
        { id: 'zzgold_n3', parentSetId: 'zzgold_b1' },
        409,
      ],
      [
        'drop.400.drop-of-drop',
        'ann',
        'post',
        S(x1('/sets' + LIVE)),
        { id: 'zzgold_n3', parentSetId: 'zzgold_ad1' },
        400,
      ],
      ['drop.400.too-many', 'ann', 'post', S(x1('/sets' + LIVE)), { id: 'zzgold_n3', parentSetId: 'zzgold_a1' }, 400],
      ['drop.409.id-in-use', 'ann', 'post', S(x1('/sets' + LIVE)), { id: 'zzgold_b1', parentSetId: 'zzgold_a2' }, 409],
      // PATCH set
      ['set.patch.400.value', 'ann', 'patch', S(x1('/sets/zzgold_a2' + LIVE)), { reps: -1 }, 400],
      [
        'set.patch.409.live-finished',
        'ann',
        'patch',
        S('/zzgold_s1/exercises/zzgold_e1/sets/zzgold_t1' + LIVE),
        { reps: 3 },
        409,
      ],
      [
        'set.patch.409.exercise-gone-set-moved',
        'ann',
        'patch',
        S('/zzgold_s2/exercises/zzgold_nope/sets/zzgold_a2'),
        { reps: 3 },
        409,
      ],
      ['set.patch.404', 'ann', 'patch', S('/zzgold_s2/exercises/zzgold_nope/sets/zzgold_nope'), { reps: 3 }, 404],
      ['set.patch.403.closed', 'ann', 'patch', S('/zzgold_old/exercises/zzgold_o1/sets/zzgold_os1'), { reps: 3 }, 403],
      [
        'set.patch.400.finished-clear',
        'ann',
        'patch',
        S('/zzgold_s1/exercises/zzgold_e1/sets/zzgold_t1'),
        { reps: null },
        400,
      ],
      [
        'set.patch.400.wrong-field',
        'ann',
        'patch',
        S('/zzgold_s2/exercises/zzgold_x2/sets/zzgold_b1' + LIVE),
        { reps: 5 },
        400,
      ],
      [
        'set.patch.404.save-missing',
        'ann',
        'patch',
        S(x1('/sets/zzgold_nope' + LIVE)),
        { reps: 5, savedAt: SAVED },
        404,
      ],
      [
        'set.patch.400.parent-unsaved',
        'ann',
        'patch',
        S(x1('/sets/zzgold_ad4' + LIVE)),
        { reps: 5, savedAt: SAVED },
        400,
      ],
      ['set.patch.400.empty-drop', 'ann', 'patch', S(x1('/sets/zzgold_ad1' + LIVE)), { reps: 0, savedAt: SAVED }, 400],
      [
        'set.patch.400.empty-timed',
        'ann',
        'patch',
        S('/zzgold_s2/exercises/zzgold_x2/sets/zzgold_b1' + LIVE),
        { savedAt: SAVED },
        400,
      ],
      ['set.patch.400.empty-reps', 'ann', 'patch', S(x1('/sets/zzgold_a2' + LIVE)), { savedAt: SAVED }, 400],
      ['set.patch.409.moved', 'ann', 'patch', S('/zzgold_s2/exercises/zzgold_x4/sets/zzgold_a2'), { weight: 10 }, 409],
      // DELETE set
      [
        'set.delete.409.live-finished',
        'ann',
        'delete',
        S('/zzgold_s1/exercises/zzgold_e1/sets/zzgold_t1' + LIVE),
        undefined,
        409,
      ],
      ['set.delete.404', 'ann', 'delete', S('/zzgold_s2/exercises/zzgold_nope/sets/zzgold_a2'), undefined, 404],
      ['set.delete.403.closed', 'ann', 'delete', S('/zzgold_old/exercises/zzgold_o1/sets/zzgold_os1'), undefined, 403],
      // plans
      ['plans.get.404.not-a-number', 'ann', 'get', '/api/plans/abc', undefined, 404],
      ['plans.get.404.unknown', 'ann', 'get', '/api/plans/999999999', undefined, 404],
      ['plans.get.404.other-user', 'ann', 'get', `/api/plans/${U.benPlan}`, undefined, 404],
      ['plans.create.400.kind', 'ann', 'post', '/api/plans', {}, 400],
      [
        'plans.create.400.sets',
        'ann',
        'post',
        '/api/plans',
        { kind: 'plan', plannedFor: FUTURE, exercises: [{ name: 'Zzgold Press', sets: 0, reps: 5 }] },
        400,
      ],
      [
        'plans.create.400.no-drops',
        'ann',
        'post',
        '/api/plans',
        {
          kind: 'plan',
          plannedFor: FUTURE,
          exercises: [{ name: 'Zzgold Lib Plank', sets: 1, duration: 30, drops: [{ duration: 10 }] }],
        },
        400,
      ],
      ['plans.update.404.not-a-number', 'ann', 'put', '/api/plans/abc', {}, 404],
      [
        'plans.update.404.other-user',
        'ann',
        'put',
        `/api/plans/${U.benPlan}`,
        { kind: 'plan', exercises: [{ name: 'Zzgold Press', sets: 1, reps: 5 }] },
        404,
      ],
      ['plans.update.400.body', 'ann', 'put', `/api/plans/${U.annPlan}`, { plannedFor: FUTURE, exercises: [] }, 400],
      [
        'plans.update.400.no-drops',
        'ann',
        'put',
        `/api/plans/${U.annPlan}`,
        {
          plannedFor: FUTURE,
          exercises: [{ name: 'Zzgold Lib Plank', sets: 1, duration: 30, drops: [{ duration: 10 }] }],
        },
        400,
      ],
      ['plans.delete.404.not-a-number', 'ann', 'delete', '/api/plans/abc', undefined, 404],
      ['plans.delete.404.other-user', 'ann', 'delete', `/api/plans/${U.benPlan}`, undefined, 404],
      ['plans.start.404.not-a-number', 'ann', 'post', '/api/plans/abc/start', undefined, 404],
      ['plans.start.404.stranger', 'dan', 'post', `/api/plans/${U.annPlan}/start`, undefined, 404],
      ['plans.start.409.active', 'ann', 'post', `/api/plans/${U.annPlan}/start`, undefined, 409],
    ];

    test('each error path: status asserted, body golden', async () => {
      for (const [name, who, method, url, body, status] of cases()) {
        g.check(`err.${name}`, await call(who, method, url, body), status);
      }
    });

    test('plans.create.400.cap: at most 200 plans and routines', async () => {
      await pool.query(
        "INSERT INTO plans (user_id, kind, name, planned_for) SELECT $1, 'plan', NULL, '2099-01-01' FROM generate_series(1, 200)",
        [U.dan.id],
      );
      g.check(
        'err.plans.create.400.cap',
        await call('dan', 'post', '/api/plans', {
          kind: 'plan',
          plannedFor: FUTURE,
          exercises: [{ name: 'Zzgold Press', sets: 1, reps: 5 }],
        }),
        400,
      );
    });

    test('nothing above changed the fixture', async () => {
      // A failed request must not write: s2 still has exactly its 4 exercises
      // and 9 rows, and ben's empty workout is still live.
      const r = await pool.query(
        `SELECT (SELECT count(*)::int FROM session_exercises WHERE session_id = 'zzgold_s2') AS ex,
                (SELECT count(*)::int FROM sets st JOIN session_exercises se ON se.id = st.session_exercise_id WHERE se.session_id = 'zzgold_s2') AS sets,
                (SELECT finished_at FROM sessions WHERE id = 'zzgold_bs') AS ben_finished`,
      );
      assert.deepStrictEqual(r.rows[0], { ex: 4, sets: 9, ben_finished: null });
    });
  });
});
