// Muscle groups: validation (src/validation/muscleGroup.js), the API's
// handling of `group` with a mocked DB, and the migration's name mapping as
// text (every key unique, every group valid, the agreed names covered).
// The migration itself is run against the test DB in
// muscle-groups-integration.test.js.
const { test, mock, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

process.env.JWT_SECRET = 'test-secret';
const request = require('supertest');
const pool = require('../src/db/pool');
const app = require('../src/app');
const { signToken } = require('../src/auth/tokens');
const { MUSCLE_GROUPS, parseMuscleGroup } = require('../src/validation/muscleGroup');

const token = signToken({ userId: 7, username: 'ian' });
const auth = (r) => r.set('Authorization', `Bearer ${token}`);
afterEach(() => mock.restoreAll());

const migration = fs.readFileSync(path.resolve(__dirname, '../migrations/2026-12-07-muscle-groups.sql'), 'utf8');
// [name, group] pairs from the migration's VALUES list.
const mapping = [...migration.replace(/--.*$/gm, '').matchAll(/\('([^']+)',\s*'([^']+)'\)/g)].map((m) => [m[1], m[2]]);

test('the fixed list, in display order', () => {
  assert.deepStrictEqual(MUSCLE_GROUPS, [
    'chest',
    'back',
    'shoulders',
    'arms',
    'quads',
    'hams/glutes',
    'core',
    'cardio',
    'misc',
  ]);
});

test('parseMuscleGroup: absent, null, valid (any case / padding), invalid', () => {
  assert.deepStrictEqual(parseMuscleGroup(undefined), { group: undefined });
  assert.deepStrictEqual(parseMuscleGroup(null), { group: null });
  for (const g of MUSCLE_GROUPS) assert.deepStrictEqual(parseMuscleGroup(g), { group: g });
  assert.deepStrictEqual(parseMuscleGroup('  Hams/Glutes '), { group: 'hams/glutes' });
  for (const bad of ['', 'legs', 'all', 'calves', 5, true, ['chest'], { g: 'chest' }]) {
    assert.match(parseMuscleGroup(bad).error, /group must be one of: chest, back/);
  }
});

test('migration CHECK constraint lists exactly the same groups (cardio added by the cardio migration)', () => {
  const m = /CHECK \(muscle_group IN \(([^)]*)\)\)/.exec(migration);
  assert.ok(m, 'CHECK constraint present');
  assert.deepStrictEqual(
    m[1].split(',').map((x) => x.trim().replace(/'/g, '')),
    MUSCLE_GROUPS.filter((g) => g !== 'cardio'),
  );
  const cardio = fs.readFileSync(path.resolve(__dirname, '../migrations/2026-12-11-cardio.sql'), 'utf8');
  const c = /'exercises_muscle_group_check',\s*\$l\$\(([^)]*)\)\$l\$/.exec(cardio);
  assert.ok(c, 'the cardio migration widens the CHECK');
  assert.deepStrictEqual(
    c[1].split(',').map((x) => x.trim().replace(/'/g, '')),
    MUSCLE_GROUPS,
  );
});

test('mapping: keys lower-case, trimmed and unique; every group valid and not misc', () => {
  assert.ok(mapping.length > 150, `expected a full mapping, got ${mapping.length}`);
  const seen = new Set();
  for (const [n, g] of mapping) {
    assert.strictEqual(n, n.toLowerCase().trim(), `key not lower-case/trimmed: ${n}`);
    assert.ok(!seen.has(n), `duplicate key: ${n}`);
    seen.add(n);
    assert.ok(MUSCLE_GROUPS.includes(g) && g !== 'misc', `bad group for ${n}: ${g}`);
  }
});

test('mapping covers the agreed starting names and common extras', () => {
  const map = new Map(mapping);
  const want = {
    chest: ['Bench Press', 'Cable Fly', 'Dips', 'Dumbbell Press', 'Incline Dumbbell Press', 'Push-Up', 'Push-Ups'],
    back: ['Barbell Row', 'Cable Row', 'Deadlift', 'Pull-Up', 'Lat Pulldown', 'Pulldown', 'Chin-Up'],
    shoulders: ['Face Pull', 'Lateral Raise', 'Overhead Press'],
    arms: ['Dumbbell Curl', 'Tricep Pushdown', 'Hammer Curl', 'Curls', 'Barbell Curl'],
    quads: ['Leg Press', 'Squat', 'Bulgarian Split Squat', 'Leg Extension', 'Front Squat', 'Lunge', 'Hack Squat'],
    'hams/glutes': ['Hip Thrust', 'Leg Curl', 'Romanian Deadlift'],
    core: ['Russian Twist', 'Decline Crunch', 'Crunch', 'Crunches', 'Plank', 'Hanging Leg Raise', 'Ab Wheel', 'Sit-Up'],
  };
  for (const [g, names] of Object.entries(want)) {
    for (const n of names) assert.strictEqual(map.get(n.toLowerCase()), g, `${n} → ${g}`);
  }
});

test('migration backfill only fills NULLs and matches case-insensitively', () => {
  assert.match(migration, /WHERE e\.muscle_group IS NULL AND lower\(btrim\(e\.name\)\) = m\.n/);
  assert.match(migration, /ADD COLUMN IF NOT EXISTS muscle_group TEXT/);
});

// ─── API (mocked DB) ──────────────────────────────────────────────────────────
test('GET /api/exercises keeps the plain name list', async () => {
  mock.method(pool, 'query', async () => ({
    rows: [
      { name: 'Bench', muscle_group: 'chest' },
      { name: 'Sled', muscle_group: null },
    ],
  }));
  const res = await auth(request(app).get('/api/exercises'));
  assert.deepStrictEqual(res.body, ['Bench', 'Sled']);
});

test('GET /api/exercises?groups=1 returns { name, group } (null = no group)', async () => {
  mock.method(pool, 'query', async () => ({
    rows: [
      { name: 'Bench', muscle_group: 'chest' },
      { name: 'Sled', muscle_group: null },
    ],
  }));
  const res = await auth(request(app).get('/api/exercises?groups=1'));
  assert.strictEqual(res.status, 200);
  assert.deepStrictEqual(res.body, [
    { name: 'Bench', group: 'chest', tracks: 'reps_weight' },
    { name: 'Sled', group: null, tracks: 'reps_weight' },
  ]);
});

for (const q of ['?groups=0', '?groups=false', '?groups=']) {
  test(`GET /api/exercises${q} keeps the plain name list`, async () => {
    mock.method(pool, 'query', async () => ({ rows: [{ name: 'Bench', muscle_group: 'chest' }] }));
    const res = await auth(request(app).get('/api/exercises' + q));
    assert.deepStrictEqual(res.body, ['Bench']);
  });
}

test('POST /api/exercises with a group stores it (normalised) and returns it', async () => {
  let captured;
  mock.method(pool, 'query', async (sql, params) => {
    captured = params;
    return { rows: [{ name: params[0], muscle_group: params[1] }] };
  });
  const res = await auth(request(app).post('/api/exercises')).send({ name: 'seal row', group: 'BACK' });
  assert.strictEqual(res.status, 200);
  assert.deepStrictEqual(captured, ['Seal Row', 'back', null, null]);
  assert.deepStrictEqual(res.body, { ok: true, name: 'Seal Row', group: 'back', tracks: 'reps_weight' });
});

for (const group of ['legs', '', 7, ['chest']]) {
  test(`POST /api/exercises rejects group ${JSON.stringify(group)} with 400 and no insert`, async () => {
    const q = mock.method(pool, 'query', async () => ({ rows: [] }));
    const res = await auth(request(app).post('/api/exercises')).send({ name: 'Seal Row', group });
    assert.strictEqual(res.status, 400);
    assert.match(res.body.error, /group must be one of/);
    assert.strictEqual(q.mock.callCount(), 0);
  });

  test(`PATCH /api/exercises/:name rejects group ${JSON.stringify(group)} with 400 and no DB access`, async () => {
    const q = mock.method(pool, 'query', async () => ({ rows: [] }));
    const res = await auth(request(app).patch('/api/exercises/Squat')).send({ name: 'Squat', group });
    assert.strictEqual(res.status, 400);
    assert.strictEqual(q.mock.callCount(), 0);
  });
}

test('PATCH /api/exercises/:name with a group sets name and group together', async () => {
  const calls = [];
  mock.method(pool, 'query', async (sql, params) => {
    calls.push({ sql, params });
    if (/SELECT id FROM exercises/.test(sql)) return { rows: [{ id: 3 }] };
    if (/UPDATE/.test(sql)) return { rows: [{ muscle_group: params[2] }], rowCount: 1 };
    return { rows: [] };
  });
  const res = await auth(request(app).patch('/api/exercises/Leg%20Press')).send({ name: 'Leg Press', group: 'quads' });
  assert.strictEqual(res.status, 200);
  assert.deepStrictEqual(res.body, { ok: true, name: 'Leg Press', group: 'quads', tracks: 'reps_weight' });
  const upd = calls.find((c) => /UPDATE/.test(c.sql));
  assert.match(upd.sql, /SET name = \$1, muscle_group = \$3/);
  assert.deepStrictEqual(upd.params, ['Leg Press', 3, 'quads']);
});

test('PATCH /api/exercises/:name with group null clears it', async () => {
  let upd;
  mock.method(pool, 'query', async (sql, params) => {
    if (/SELECT id FROM exercises/.test(sql)) return { rows: [{ id: 3 }] };
    if (/UPDATE/.test(sql)) {
      upd = params;
      return { rows: [{ muscle_group: null }], rowCount: 1 };
    }
    return { rows: [] };
  });
  const res = await auth(request(app).patch('/api/exercises/Sled')).send({ name: 'Sled', group: null });
  assert.strictEqual(res.status, 200);
  assert.deepStrictEqual(upd, ['Sled', 3, null]);
  assert.strictEqual(res.body.group, null);
});

test('PATCH /api/exercises/:name with only { group } keeps the stored name exactly (no Title Casing)', async () => {
  const calls = [];
  mock.method(pool, 'query', async (sql, params) => {
    calls.push({ sql, params });
    return { rows: [{ name: params[0], muscle_group: params[1] }], rowCount: 1 };
  });
  const res = await auth(request(app).patch('/api/exercises/' + encodeURIComponent('leg curl'))).send({
    group: 'hams/glutes',
  });
  assert.strictEqual(res.status, 200);
  assert.deepStrictEqual(res.body, { ok: true, name: 'leg curl', group: 'hams/glutes', tracks: 'reps_weight' });
  assert.strictEqual(calls.length, 1);
  assert.match(calls[0].sql, /UPDATE exercises SET muscle_group = \$2 WHERE name = \$1/);
  assert.doesNotMatch(calls[0].sql, /SET name/);
  assert.deepStrictEqual(calls[0].params, ['leg curl', 'hams/glutes']);
});

test('PATCH /api/exercises/:name with only { group: null } clears it; unknown name is 404', async () => {
  mock.method(pool, 'query', async (sql, params) =>
    params[0] === 'Gone' ? { rows: [], rowCount: 0 } : { rows: [{ name: params[0], muscle_group: null }], rowCount: 1 },
  );
  let res = await auth(request(app).patch('/api/exercises/Sled')).send({ group: null });
  assert.deepStrictEqual(res.body, { ok: true, name: 'Sled', group: null, tracks: 'reps_weight' });
  res = await auth(request(app).patch('/api/exercises/Gone')).send({ group: 'core' });
  assert.strictEqual(res.status, 404);
});

test('PATCH /api/exercises/:name with only an invalid group, or nothing, is 400 with no DB access', async () => {
  const q = mock.method(pool, 'query', async () => ({ rows: [] }));
  let res = await auth(request(app).patch('/api/exercises/Squat')).send({ group: 'legs' });
  assert.strictEqual(res.status, 400);
  assert.match(res.body.error, /group must be one of/);
  res = await auth(request(app).patch('/api/exercises/Squat')).send({});
  assert.strictEqual(res.status, 400);
  assert.strictEqual(q.mock.callCount(), 0);
});
