// Pins routes/sessions.js behaviour that the golden contract and the feature
// tests don't assert exactly, so readability refactors of that file can't
// change it unnoticed:
//  - the exact `wrong_field` message for every field kind (PATCH a set);
//  - drop target validation messages (POST .../sets with parentSetId);
//  - how planned-row targets are rounded (drops and cardio round in JS,
//    a normal planned row's targetWeight is left to Postgres);
//  - the reorder body limits (500 ids, no empty id).
// Throwaway users "zzsec_*" and library rows "Zzsec_*" are removed afterwards.
// Safety: only runs when DATABASE_URL points at a *_test database.
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert');

const { skip, makeUser } = require('./helpers/db');

const request = require('supertest');
const pool = require('../src/db/pool');
const app = require('../src/app');

const tag = Math.random().toString(36).slice(2, 8);
const ID = (s) => `_zzsec_${tag}_${s}`;
const SID = ID('s');
const U = {};
const H = () => ({ Authorization: `Bearer ${U.ann.token}` });
const post = (url, body) =>
  request(app)
    .post(url)
    .set(H())
    .send(body || {});
const patch = (url, body) =>
  request(app)
    .patch(url)
    .set(H())
    .send(body || {});
const put = (url, body) =>
  request(app)
    .put(url)
    .set(H())
    .send(body || {});
const S = (rest = '') => `/api/sessions/${SID}${rest}`;
const exUrl = (ex, rest = '') => S(`/exercises/${ID(ex)}${rest}`);
const cleanup = async () => {
  await pool.query("DELETE FROM users WHERE username LIKE 'zzsec\\_%'");
  await pool.query("DELETE FROM exercises WHERE name ILIKE 'zzsec\\_%'");
};
const targetRow = async (setId) =>
  (
    await pool.query(
      'SELECT target_reps, target_weight, target_duration, target_distance, target_incline FROM sets WHERE id = $1',
      [setId],
    )
  ).rows[0];

describe('sessions.js edge cases (real test DB)', { skip }, () => {
  before(async () => {
    await cleanup();
    U.ann = await makeUser(`zzsec_${tag}`);
    const s = await post('/api/sessions', { id: SID, startedAt: new Date().toISOString() });
    assert.strictEqual(s.status, 200);
    const kinds = { bench: 'reps_weight', plank: 'time', wplank: 'time_weight', tread: 'cardio' };
    for (const [k, tracks] of Object.entries(kinds)) {
      const r = await post(S('/exercises?live=1'), { id: ID(k), name: `Zzsec_${tag} ${k}`, tracks });
      assert.strictEqual(r.status, 200, k);
      const st = await post(exUrl(k, '/sets?live=1'), { id: ID(`${k}_1`) });
      assert.strictEqual(st.status, 200, `${k} set`);
    }
  });

  after(async () => {
    try {
      await cleanup();
    } finally {
      await pool.end();
    }
  });

  test('PATCH a set: wrong_field names the field and the exercise kind', async () => {
    const cases = [
      ['bench', { duration: 30 }, "a time isn't logged for this exercise (it tracks reps + lb)"],
      ['bench', { distance: 1 }, "a distance isn't logged for this exercise (it tracks reps + lb)"],
      ['bench', { incline: 2 }, "an incline isn't logged for this exercise (it tracks reps + lb)"],
      ['plank', { weight: 10 }, "weight isn't logged for this exercise (it tracks time)"],
      ['plank', { reps: 8 }, "reps isn't logged for this exercise (it tracks time)"],
      ['wplank', { distance: 1 }, "a distance isn't logged for this exercise (it tracks time + lb)"],
      ['tread', { weight: 10 }, "weight isn't logged for this exercise (it tracks cardio)"],
    ];
    for (const [ex, body, error] of cases) {
      const r = await patch(exUrl(ex, `/sets/${ID(`${ex}_1`)}?live=1`), body);
      assert.strictEqual(r.status, 400, JSON.stringify(body));
      assert.deepStrictEqual(r.body, { error, code: 'wrong_field' });
    }
  });

  test('drop targets: validation messages', async () => {
    const parent = { parentSetId: ID('bench_1') };
    const cases = [
      [{ targetReps: 0 }, 'targetReps must be a whole number from 1 to 100'],
      [{ targetReps: 101 }, 'targetReps must be a whole number from 1 to 100'],
      [{ targetReps: 5, targetDuration: 30 }, 'a planned row has targetReps or targetDuration, not both'],
      [{ targetWeight: 10000 }, 'targetWeight must be 0–9999.99, with targetReps or targetDuration'],
      [{ targetWeight: '50' }, 'targetWeight must be 0–9999.99, with targetReps or targetDuration'],
      [{ targetWeight: -1 }, 'targetWeight must be 0–9999.99, with targetReps or targetDuration'],
    ];
    for (const [body, error] of cases) {
      const r = await post(exUrl('bench', '/sets?live=1'), { id: ID('d_bad'), ...parent, ...body });
      assert.strictEqual(r.status, 400, JSON.stringify(body));
      assert.deepStrictEqual(r.body, { error });
    }
    const r = await post(exUrl('wplank', '/sets?live=1'), {
      id: ID('d_bad'),
      parentSetId: ID('wplank_1'),
      targetDuration: 36000,
    });
    assert.strictEqual(r.status, 400);
    assert.deepStrictEqual(r.body, { error: 'targetDuration must be a whole number of seconds from 1 to 35999' });
  });

  test('drop targets are rounded in JS before they are stored', async () => {
    // 10.075 * 100 is 1007.4999… in floating point, so JS rounds down; Postgres
    // would round the NUMERIC up to 10.08.
    let r = await post(exUrl('bench', '/sets?live=1'), {
      id: ID('d1'),
      parentSetId: ID('bench_1'),
      targetWeight: 10.075,
    });
    assert.deepStrictEqual(r.body, { ok: true, id: ID('d1'), dropIndex: 1 });
    assert.strictEqual((await targetRow(ID('d1'))).target_weight, '10.07');
    r = await post(exUrl('wplank', '/sets?live=1'), {
      id: ID('d2'),
      parentSetId: ID('wplank_1'),
      targetDuration: 20,
      targetWeight: 5,
    });
    assert.deepStrictEqual(r.body, { ok: true, id: ID('d2'), dropIndex: 1 });
    assert.deepStrictEqual(await targetRow(ID('d2')), {
      target_reps: null,
      target_weight: '5.00',
      target_duration: 20,
      target_distance: null,
      target_incline: null,
    });
  });

  test('planned rows: cardio targets round in JS, a targetWeight is left to Postgres', async () => {
    // 1.005 * 100 falls just under .5 in floating point (Postgres would say 1.01).
    let r = await post(exUrl('tread', '/sets?live=1'), {
      id: ID('t2'),
      targetDuration: 600,
      targetDistance: 1.005,
      targetIncline: 2.25,
    });
    assert.deepStrictEqual(r.body, { ok: true, id: ID('t2') });
    assert.deepStrictEqual(await targetRow(ID('t2')), {
      target_reps: null,
      target_weight: null,
      target_duration: 600,
      target_distance: '1.00',
      target_incline: '2.3',
    });
    r = await post(exUrl('bench', '/sets?live=1'), { id: ID('b2'), targetReps: 8, targetWeight: 10.075 });
    assert.deepStrictEqual(r.body, { ok: true, id: ID('b2') });
    const row = await targetRow(ID('b2'));
    assert.strictEqual(row.target_reps, 8);
    assert.strictEqual(row.target_weight, '10.08');
  });

  test('PUT order: at most 500 ids, each a non-empty string', async () => {
    const err = { error: 'ids must be a list of exercise ids' };
    const ids501 = Array.from({ length: 501 }, (_, i) => `x${i}`);
    for (const ids of [ids501, ['a', ''], ['a', 5], 'a', undefined]) {
      const r = await put(S('/exercises/order'), { ids });
      assert.strictEqual(r.status, 400, JSON.stringify(ids));
      assert.deepStrictEqual(r.body, err);
    }
    // 500 is allowed through to the membership check.
    const r = await put(S('/exercises/order'), { ids: ids501.slice(0, 500) });
    assert.strictEqual(r.status, 400);
    assert.strictEqual(r.body.code, 'order_mismatch');
  });
});
