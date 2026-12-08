// Muscle groups against the REAL test database:
//  - the migration file, run on a TEMP "exercises" table (it shadows the real
//    one inside one transaction that is rolled back, so the shared library is
//    never touched): adds the column, backfills known names ignoring case,
//    leaves unknown names NULL, never overwrites a set group, is re-runnable.
//  - the API: create / edit / list with a group, the CHECK constraint.
// API rows are prefixed "Zzmg_" and removed afterwards.
// Safety: only runs when DATABASE_URL points at a *_test database.
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const dbName = (() => {
  try { return new URL(process.env.DATABASE_URL).pathname.slice(1); } catch { return ''; }
})();
const skip = /_test$/.test(dbName) ? false : `DATABASE_URL is not a *_test database (got "${dbName}")`;

const request = require('supertest');
const pool = require('../src/db/pool');
const app = require('../src/app');
const { signToken } = require('../src/auth/tokens');

const migration = fs.readFileSync(path.resolve(__dirname, '../migrations/2026-12-07-muscle-groups.sql'), 'utf8');
const tag = Math.random().toString(36).slice(2, 8);
const N = (s) => `Zzmg_${tag}_${s}`;
const token = signToken({ userId: 1, username: 'zzmg' });
const auth = (r) => r.set('Authorization', `Bearer ${token}`);
const cleanup = () => pool.query("DELETE FROM exercises WHERE name ILIKE 'zzmg\\_%'");

describe('muscle groups (integration, real test DB)', { skip }, () => {
  before(cleanup);
  after(async () => { await cleanup(); await pool.end(); });

  test('migration: adds the column, backfills known names, keeps chosen groups, re-runs cleanly', async () => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      // Shadows public.exercises for this connection (pg_temp is searched first).
      await c.query('CREATE TEMP TABLE exercises (id SERIAL PRIMARY KEY, name TEXT NOT NULL UNIQUE) ON COMMIT DROP');
      await c.query(`INSERT INTO exercises (name) VALUES
        ('Bench Press'), ('squat'), ('PULL-UP'), ('  Leg Curl  '), ('Hammer Curl'), ('Lat Pulldown'),
        ('Push-Ups'), ('Sit-Up'), ('Farmer Carry'), ('Calf Raise')`);
      await c.query(migration);
      const cols = await c.query(
        "SELECT 1 FROM information_schema.columns WHERE table_schema LIKE 'pg_temp%' AND table_name = 'exercises' AND column_name = 'muscle_group'");
      assert.strictEqual(cols.rows.length, 1);
      const groups = async () => Object.fromEntries((await c.query('SELECT name, muscle_group FROM exercises')).rows.map(r => [r.name, r.muscle_group]));
      assert.deepStrictEqual(await groups(), {
        'Bench Press': 'chest', squat: 'quads', 'PULL-UP': 'back', '  Leg Curl  ': 'hams/glutes',
        'Hammer Curl': 'arms', 'Lat Pulldown': 'back', 'Push-Ups': 'chest', 'Sit-Up': 'core',
        'Farmer Carry': null, 'Calf Raise': null,
      });
      // Someone moves Squat to misc and Bench to shoulders; a re-run keeps both.
      await c.query("UPDATE exercises SET muscle_group = 'misc' WHERE name = 'squat'");
      await c.query("UPDATE exercises SET muscle_group = 'shoulders' WHERE name = 'Bench Press'");
      await c.query(migration);
      const again = await groups();
      assert.strictEqual(again.squat, 'misc');
      assert.strictEqual(again['Bench Press'], 'shoulders');
      assert.strictEqual(again['Farmer Carry'], null);
      // The CHECK constraint came with the column.
      await assert.rejects(c.query("UPDATE exercises SET muscle_group = 'legs' WHERE name = 'Farmer Carry'"), /check constraint/);
    } finally {
      await c.query('ROLLBACK').catch(() => {});
      c.release();
    }
  });

  test('the real table has the column and its CHECK constraint', async () => {
    await pool.query('INSERT INTO exercises (name) VALUES ($1)', [N('check')]);
    await assert.rejects(pool.query("UPDATE exercises SET muscle_group = 'legs' WHERE name = $1", [N('check')]), /check constraint/);
  });

  test('POST with a group, list with ?groups=1, 409 keeps the existing group', async () => {
    let res = await auth(request(app).post('/api/exercises')).send({ name: N('Seal Row'), group: 'back' });
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(res.body, { ok: true, name: N('Seal Row'), group: 'back', tracks: 'reps_weight' });
    const stored = res.body.name;

    res = await auth(request(app).post('/api/exercises')).send({ name: N('plain') });
    assert.strictEqual(res.body.group, null);

    res = await auth(request(app).get('/api/exercises?groups=1'));
    const mine = res.body.filter(e => e.name.startsWith(`Zzmg_${tag}_`));
    assert.deepStrictEqual(mine.find(e => e.name === stored), { name: stored, group: 'back', tracks: 'reps_weight' });
    assert.deepStrictEqual(mine.find(e => e.name === N('plain')), { name: N('plain'), group: null, tracks: 'reps_weight' });

    res = await auth(request(app).get('/api/exercises'));
    assert.ok(res.body.includes(stored) && typeof res.body[0] === 'string');

    res = await auth(request(app).post('/api/exercises')).send({ name: stored.toLowerCase(), group: 'chest' });
    assert.strictEqual(res.status, 409);
    assert.strictEqual(res.body.name, stored);
    assert.strictEqual(res.body.group, 'back');
  });

  test('PATCH sets name and group together; absent group leaves it; null clears it', async () => {
    await pool.query("INSERT INTO exercises (name, muscle_group) VALUES ($1, 'arms')", [N('Edit')]);
    const patch = (from, body) => auth(request(app).patch('/api/exercises/' + encodeURIComponent(from))).send(body);
    const groupOf = async (n) => (await pool.query('SELECT muscle_group FROM exercises WHERE name = $1', [n])).rows[0].muscle_group;

    let res = await patch(N('Edit'), { name: N('Edit'), group: 'shoulders' });   // group only
    assert.deepStrictEqual(res.body, { ok: true, name: N('Edit'), group: 'shoulders', tracks: 'reps_weight' });
    assert.strictEqual(await groupOf(N('Edit')), 'shoulders');

    res = await patch(N('Edit'), { name: N('Edit2') });                          // rename only
    assert.deepStrictEqual(res.body, { ok: true, name: N('Edit2'), group: 'shoulders', tracks: 'reps_weight' });

    res = await patch(N('Edit2'), { name: N('Edit3'), group: 'core' });          // both
    assert.deepStrictEqual(res.body, { ok: true, name: N('Edit3'), group: 'core', tracks: 'reps_weight' });

    res = await patch(N('Edit3'), { name: N('Edit3'), group: 'nope' });
    assert.strictEqual(res.status, 400);
    assert.strictEqual(await groupOf(N('Edit3')), 'core');

    // group only: a lower-case name stays exactly as stored (no Title Casing)
    await pool.query("INSERT INTO exercises (name) VALUES ($1)", [N('lower case')]);
    res = await patch(N('lower case'), { group: 'quads' });
    assert.deepStrictEqual(res.body, { ok: true, name: N('lower case'), group: 'quads', tracks: 'reps_weight' });
    assert.strictEqual(await groupOf(N('lower case')), 'quads');
    res = await patch(N('missing'), { group: 'quads' });
    assert.strictEqual(res.status, 404);

    res = await patch(N('Edit3'), { name: N('Edit3'), group: null });
    assert.strictEqual(res.body.group, null);
    assert.strictEqual(await groupOf(N('Edit3')), null);
  });
});
