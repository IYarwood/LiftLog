// Regression: finishing a workout must never deadlock (Postgres 40P01) with a
// write racing it. PATCH /finish locks the session row (UPDATE sessions), then
// its sets and session_exercises (the prune). Every other write to a live
// workout has to lock in that same order: session row first. A drop add used
// to lock its parent set FOR UPDATE and only then the session (FOR SHARE, in
// the INSERT's live check); a library tracks change (followTracks) locked
// session_exercises, then sets, and never the session. A finish in between →
// each waits for the other → 40P01 → a 500 and the workout stayed active.
//
// Each test plays the finish on its own connection (`fin`), statement by
// statement with the finish's lock order, and drives the real route through
// the app, waiting (pg_blocking_pids) until the route is blocked at the
// interesting point. No test sleeps or relies on timing.
// Throwaway users "zzlo_*" (rows cascade) and library exercises "Zzlo *" are
// removed afterwards. Safety: only runs when DATABASE_URL is a *_test DB.
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert');
const { Client } = require('pg');

const { skip, makeUser } = require('./helpers/db');

const request = require('supertest');
const pool = require('../src/db/pool');
const app = require('../src/app');

const tag = Math.random().toString(36).slice(2, 8);
const ID = (s) => `_zzlo_${tag}_${s}`;
const LIB = `Zzlo Plank ${tag}`;
let user;
let fin; // the "finish" connection
let finPid;
let watcher; // a third connection that only reads pg_stat_activity

const call = (method, url, body) => {
  const r = request(app)[method](url).set('Authorization', `Bearer ${user.token}`);
  return (body === undefined ? r : r.send(body)).then((res) => res);
};

// Wait until a backend other than `exclude` is blocked by one of `by`; its pid.
async function blockedBy(by, exclude = []) {
  for (let i = 0; i < 500; i++) {
    const r = await watcher.query(
      `SELECT pid FROM pg_stat_activity
        WHERE pid <> ALL($2::int[]) AND pg_blocking_pids(pid) && $1::int[] LIMIT 1`,
      [by, exclude],
    );
    if (r.rows.length) return r.rows[0].pid;
    await new Promise((res) => setTimeout(res, 10));
  }
  throw new Error(`nothing got blocked by ${by}`);
}

// A live workout: one reps exercise, one set typed but not saved (finish
// keeps it, and its first UPDATE locks it).
async function mkSession(key) {
  const sid = ID(key);
  await pool.query("INSERT INTO sessions (id, started_at, user_id) VALUES ($1, NOW() - interval '1 hour', $2)", [
    sid,
    user.id,
  ]);
  await pool.query('INSERT INTO session_exercises (id, session_id, name, position) VALUES ($1, $2, $3, 0)', [
    ID(`${key}_ex`),
    sid,
    `Zzlo ${key}`,
  ]);
  await pool.query('INSERT INTO sets (id, session_exercise_id, position, reps, weight) VALUES ($1, $2, 0, 5, 100)', [
    ID(`${key}_set`),
    ID(`${key}_ex`),
  ]);
  return sid;
}

// Run a finish-ordered statement on `fin`; the error (e.g. 40P01) or null.
async function finQuery(sql, params) {
  try {
    await fin.query(sql, params);
    return null;
  } catch (err) {
    return err;
  }
}

async function cleanup() {
  await pool.query("DELETE FROM users WHERE username LIKE 'zzlo\\_%'");
  await pool.query("DELETE FROM exercises WHERE name LIKE 'Zzlo %'");
}

describe('finish vs a racing write: one lock order, never 40P01 (real test DB)', { skip }, () => {
  const realConsoleError = console.error;
  const logged = [];

  before(async () => {
    await cleanup();
    user = await makeUser(`zzlo_${tag}`);
    fin = new Client({ connectionString: process.env.DATABASE_URL });
    watcher = new Client({ connectionString: process.env.DATABASE_URL });
    await fin.connect();
    await watcher.connect();
    finPid = (await fin.query('SELECT pg_backend_pid() AS p')).rows[0].p;
    console.error = (...a) => logged.push(a);
  });

  after(async () => {
    console.error = realConsoleError;
    try {
      await cleanup();
    } finally {
      await fin.end();
      await watcher.end();
      await pool.end();
    }
  });

  test('a live drop added while a finish is in flight: 409 already_finished, no deadlock', async () => {
    const sid = await mkSession('drop');
    const parent = ID('drop_set');
    // Finish, step 1: the session row.
    await fin.query('BEGIN');
    await fin.query('UPDATE sessions SET finished_at = NOW() WHERE id = $1 AND finished_at IS NULL', [sid]);
    // The drop arrives and waits for the finish.
    const drop = call('post', `/api/sessions/${sid}/exercises/${ID('drop_ex')}/sets?live=1`, {
      id: ID('drop_d'),
      parentSetId: parent,
    });
    await blockedBy([finPid]);
    // Finish, step 2: its sets — the drop's parent among them. Had the drop
    // locked the parent before waiting, this closes the cycle.
    const finErr = await finQuery('UPDATE sets SET reps = reps WHERE id = $1', [parent]);
    await fin.query(finErr ? 'ROLLBACK' : 'COMMIT');
    const r = await drop;
    assert.strictEqual(finErr && finErr.code, null, `finish failed: ${finErr && finErr.message}`);
    assert.strictEqual(r.status, 409, JSON.stringify(r.body));
    assert.strictEqual(r.body.code, 'already_finished');
    const made = await pool.query('SELECT 1 FROM sets WHERE id = $1', [ID('drop_d')]);
    assert.strictEqual(made.rows.length, 0, 'no drop written');
  });

  test('a drop that gets in first: the real finish waits for it, then prunes it (both 200)', async () => {
    const sid = await mkSession('first');
    const parent = ID('first_set');
    // Hold the parent set so the drop stops inside its transaction.
    await fin.query('BEGIN');
    await fin.query('SELECT 1 FROM sets WHERE id = $1 FOR UPDATE', [parent]);
    const drop = call('post', `/api/sessions/${sid}/exercises/${ID('first_ex')}/sets?live=1`, {
      id: ID('first_d'),
      parentSetId: parent,
    });
    const dropPid = await blockedBy([finPid]);
    const finish = call('patch', `/api/sessions/${sid}/finish`);
    await blockedBy([finPid, dropPid], [dropPid]);
    await fin.query('COMMIT');
    const [d, f] = await Promise.all([drop, finish]);
    assert.strictEqual(d.status, 200, JSON.stringify(d.body));
    assert.strictEqual(f.status, 200, JSON.stringify(f.body));
    // The drop had nothing logged, so the finish pruned it; the set stays.
    const rows = await pool.query('SELECT id FROM sets WHERE id = ANY($1) ORDER BY id', [[parent, ID('first_d')]]);
    assert.deepStrictEqual(
      rows.rows.map((x) => x.id),
      [parent],
    );
    const s = await pool.query('SELECT finished_at FROM sessions WHERE id = $1', [sid]);
    assert.ok(s.rows[0].finished_at, 'workout finished');
  });

  test('a library tracks change while a finish is in flight: no deadlock, finished workout untouched', async () => {
    await pool.query("INSERT INTO exercises (name, tracks) VALUES ($1, 'reps_weight')", [LIB]);
    const sid = ID('lib');
    const ex = ID('lib_ex');
    await pool.query("INSERT INTO sessions (id, started_at, user_id) VALUES ($1, NOW() - interval '1 hour', $2)", [
      sid,
      user.id,
    ]);
    await pool.query('INSERT INTO session_exercises (id, session_id, name, position) VALUES ($1, $2, $3, 0)', [
      ex,
      sid,
      LIB,
    ]);
    // A planned row, nothing typed: followTracks would convert it.
    await pool.query('INSERT INTO sets (id, session_exercise_id, position, target_reps) VALUES ($1, $2, 0, 10)', [
      ID('lib_set'),
      ex,
    ]);
    // Finish: the session row, then its sets (step 0 locks them all).
    await fin.query('BEGIN');
    await fin.query('UPDATE sessions SET finished_at = NOW() WHERE id = $1 AND finished_at IS NULL', [sid]);
    await fin.query('UPDATE sets SET reps = reps WHERE session_exercise_id = $1', [ex]);
    const patch = call('patch', `/api/exercises/${encodeURIComponent(LIB)}`, { tracks: 'time' });
    await blockedBy([finPid]);
    // Finish, the prune: the set, then its now-empty exercise.
    let finErr = await finQuery('DELETE FROM sets WHERE session_exercise_id = $1', [ex]);
    if (!finErr) finErr = await finQuery('DELETE FROM session_exercises WHERE id = $1', [ex]);
    await fin.query(finErr ? 'ROLLBACK' : 'COMMIT');
    const r = await patch;
    assert.strictEqual(finErr && finErr.code, null, `finish failed: ${finErr && finErr.message}`);
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.tracks, 'time');
  });

  test('nothing above logged a deadlock', () => {
    const deadlocks = logged.filter((a) => a.some((x) => x && x.code === '40P01'));
    assert.strictEqual(deadlocks.length, 0, JSON.stringify(deadlocks.map((a) => String(a[0]))));
  });
});
