// Regression: a route must never borrow a SECOND pool connection while it
// still holds its transaction client (db/transaction.js). If it does, a burst
// of such requests checks out every connection, each one waits for another,
// and the pool deadlocks: every DB request hangs until a restart. Found with
// ~10 concurrent PATCH /finish on a missing session (pool max 10).
//
// Each test fires a burst far bigger than a deliberately small pool at one of
// the paths that used to do a follow-up pool.query() after rollback():
//  - PATCH /finish on a missing (and an already-finished) session;
//  - POST /exercises replaying an add that already succeeded;
//  - POST .../sets with a parentSetId that doesn't exist (setMovedOr404);
//  - a live drop whose workout was finished meanwhile (found finished inside
//    its transaction, after the burst has checked out the pool).
// Every response must be the route's normal answer (never a 500), and the API
// must still answer a GET afterwards. A test-only connectionTimeoutMillis turns
// a deadlock into connect timeouts (500s) so a regression fails instead of
// hanging the run.
// Throwaway users "zzpd_*" are removed afterwards (their rows cascade).
// Safety: only runs when DATABASE_URL points at a *_test database.
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert');
const { Client } = require('pg');

const { skip, makeUser } = require('./helpers/db');

const request = require('supertest');
const pool = require('../src/db/pool');
const app = require('../src/app');

const tag = Math.random().toString(36).slice(2, 8);
const ID = (s) => `_zzpd_${tag}_${s}`;
const BURST = 30;
const POOL_MAX = 3;
const CONNECT_TIMEOUT_MS = 3000;
let user;

const call = (method, url, body) => {
  const r = request(app)[method](url).set('Authorization', `Bearer ${user.token}`);
  return body === undefined ? r : r.send(body);
};

// A live session with one weighted exercise and one saved set.
async function mkSession(key, { finished = false } = {}) {
  const sid = ID(key);
  await pool.query(
    `INSERT INTO sessions (id, started_at, user_id, finished_at)
     VALUES ($1, NOW() - interval '1 hour', $2, ${finished ? 'NOW()' : 'NULL'})`,
    [sid, user.id],
  );
  await pool.query('INSERT INTO session_exercises (id, session_id, name, position) VALUES ($1, $2, $3, 0)', [
    ID(`${key}_ex`),
    sid,
    `Zzpd ${key}`,
  ]);
  await pool.query(
    'INSERT INTO sets (id, session_exercise_id, position, reps, weight, saved_at) VALUES ($1, $2, 0, 5, 100, NOW())',
    [ID(`${key}_set`), ID(`${key}_ex`)],
  );
  return sid;
}

// Fire `n` requests at once; resolve to their statuses (and bodies).
async function burst(n, make) {
  const rs = await Promise.all(Array.from({ length: n }, (_, i) => make(i)));
  return rs.map((r) => ({ status: r.status, body: r.body }));
}

// The pool is healthy: nothing checked out or waiting, and a GET answers fast.
async function assertPoolHealthy() {
  for (let i = 0; i < 200 && (pool.waitingCount || pool.totalCount !== pool.idleCount); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.strictEqual(pool.waitingCount, 0, 'nobody waiting for a connection');
  assert.strictEqual(pool.totalCount, pool.idleCount, 'no connection left checked out');
  const t0 = Date.now();
  const r = await call('get', '/api/sessions/active');
  assert.strictEqual(r.status, 200);
  assert.ok(Date.now() - t0 < 1000, `GET took ${Date.now() - t0}ms`);
}

const statuses = (rs) => [...new Set(rs.map((r) => r.status))];

// Before a drop's transaction locks its session, finish the workout on a
// separate connection (a finish from another device), so the drop finds it
// finished inside the transaction and rolls back (409).
let finishBeforeDropInsert = false;
let other;
const realConnect = pool.connect;

async function cleanup() {
  await pool.query("DELETE FROM users WHERE username LIKE 'zzpd\\_%'");
}

describe('no second pool connection while holding a transaction client (real test DB)', { skip }, () => {
  const realMax = pool.options.max;
  const realTimeout = pool.options.connectionTimeoutMillis;
  const realConsoleError = console.error;
  const logged = [];

  before(async () => {
    await cleanup();
    user = await makeUser(`zzpd_${tag}`);
    other = new Client({ connectionString: process.env.DATABASE_URL });
    await other.connect();
    pool.connect = function (...args) {
      if (args.length) return realConnect.apply(pool, args); // pool.query's own checkout
      return (async () => {
        const client = await realConnect.call(pool);
        client.query = async function (text, ...rest) {
          const sql = typeof text === 'string' ? text : text.text;
          if (finishBeforeDropInsert && /^SELECT finished_at FROM sessions .*FOR SHARE/s.test(sql)) {
            await other.query('UPDATE sessions SET finished_at = NOW() WHERE id = $1', [rest[0][0]]);
          }
          return Object.getPrototypeOf(client).query.call(client, text, ...rest);
        };
        const release = client.release;
        client.release = function (arg) {
          delete client.query;
          delete client.release;
          return release.call(client, arg);
        };
        return client;
      })();
    };
    pool.options.max = POOL_MAX;
    pool.options.connectionTimeoutMillis = CONNECT_TIMEOUT_MS;
    console.error = (...a) => logged.push(a);
  });

  after(async () => {
    console.error = realConsoleError;
    pool.connect = realConnect;
    pool.options.max = realMax;
    pool.options.connectionTimeoutMillis = realTimeout;
    try {
      await cleanup();
    } finally {
      await other.end();
      await pool.end();
    }
  });

  test(`${BURST} concurrent PATCH /finish on a missing session: all 404, API still answers`, async () => {
    const rs = await burst(BURST, () => call('patch', `/api/sessions/${ID('nope')}/finish`));
    assert.deepStrictEqual(statuses(rs), [404], JSON.stringify(rs.find((r) => r.status !== 404)));
    assert.deepStrictEqual(rs[0].body, { error: 'Not found' });
    await assertPoolHealthy();
  });

  test(`${BURST} concurrent PATCH /finish on an already-finished session: all 200 no-op`, async () => {
    const sid = await mkSession('done', { finished: true });
    const rs = await burst(BURST, () => call('patch', `/api/sessions/${sid}/finish`));
    assert.deepStrictEqual(statuses(rs), [200], JSON.stringify(rs.find((r) => r.status !== 200)));
    assert.deepStrictEqual(rs[0].body, { ok: true });
    await assertPoolHealthy();
  });

  test(`${BURST} concurrent replays of an add-exercise that succeeded: all 200`, async () => {
    const sid = await mkSession('replay');
    const body = { id: ID('replay_new'), name: 'Zzpd Second' };
    const first = await call('post', `/api/sessions/${sid}/exercises`, body);
    assert.strictEqual(first.status, 200);
    const rs = await burst(BURST, () => call('post', `/api/sessions/${sid}/exercises`, body));
    assert.deepStrictEqual(statuses(rs), [200], JSON.stringify(rs.find((r) => r.status !== 200)));
    for (const r of rs) assert.deepStrictEqual(r.body, first.body);
    await assertPoolHealthy();
  });

  test(`${BURST} concurrent drops on a parent set that doesn't exist: all 404`, async () => {
    const sid = await mkSession('noparent');
    const rs = await burst(BURST, (i) =>
      call('post', `/api/sessions/${sid}/exercises/${ID('noparent_ex')}/sets`, {
        id: ID(`noparent_d${i}`),
        parentSetId: ID('missing_set'),
      }),
    );
    assert.deepStrictEqual(statuses(rs), [404], JSON.stringify(rs.find((r) => r.status !== 404)));
    assert.deepStrictEqual(rs[0].body, { error: 'Not found' });
    await assertPoolHealthy();
  });

  test(`${BURST} concurrent live drops into workouts finished meanwhile: all 409 already_finished`, async () => {
    const sids = [];
    for (let i = 0; i < BURST; i++) sids.push(await mkSession(`race${i}`));
    finishBeforeDropInsert = true;
    let rs;
    try {
      rs = await burst(BURST, (i) =>
        call('post', `/api/sessions/${sids[i]}/exercises/${ID(`race${i}_ex`)}/sets?live=1`, {
          id: ID(`race${i}_d`),
          parentSetId: ID(`race${i}_set`),
        }),
      );
    } finally {
      finishBeforeDropInsert = false;
    }
    assert.deepStrictEqual(statuses(rs), [409], JSON.stringify(rs.find((r) => r.status !== 409)));
    assert.strictEqual(rs[0].body.code, 'already_finished');
    const made = await pool.query('SELECT 1 FROM sets WHERE id = ANY($1)', [sids.map((_, i) => ID(`race${i}_d`))]);
    assert.strictEqual(made.rows.length, 0, 'no drop written');
    await assertPoolHealthy();
  });

  // db/pool.js connectionTimeoutMillis: an exhausted pool fails a request with
  // the route's normal 500 instead of hanging it; the pool recovers after.
  test('pool exhausted: checkouts time out → the normal 500s, then it recovers', async () => {
    assert.ok(realTimeout > 0, 'db/pool.js sets connectionTimeoutMillis');
    pool.options.connectionTimeoutMillis = 200;
    const held = [];
    try {
      for (let i = 0; i < POOL_MAX; i++) held.push(await realConnect.call(pool));
      const get = await call('get', '/api/sessions/active'); // pool.query()
      assert.strictEqual(get.status, 500);
      assert.deepStrictEqual(get.body, { error: 'Failed to fetch active session' });
      const fin = await call('patch', `/api/sessions/${ID('nope')}/finish`); // withTransaction
      assert.strictEqual(fin.status, 500);
      assert.deepStrictEqual(fin.body, { error: 'Failed to finish session' });
      assert.ok(
        logged.some((a) => /timeout exceeded when trying to connect/.test(String(a[0] && a[0].message))),
        'the connect timeout is what failed them',
      );
    } finally {
      held.forEach((c) => c.release());
      pool.options.connectionTimeoutMillis = CONNECT_TIMEOUT_MS;
    }
    await assertPoolHealthy();
  });
});
