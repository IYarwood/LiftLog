// frontend/js/substitutes.js (pure): the plan card line, the swap sheet's
// target text (the same rule as the server's swap), history's line.
const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const load = () => import(pathToFileURL(path.resolve(__dirname, '../../frontend/js/substitutes.js')).href);
const loadPlans = () => import(pathToFileURL(path.resolve(__dirname, '../../frontend/js/plans.js')).href);

test('kinds: cardio for cardio only', async () => {
  const { subKind, canSubstitute } = await load();
  assert.deepStrictEqual(['reps_weight', 'time', 'time_weight', 'cardio'].map(subKind), [
    'reps',
    'time',
    'time',
    'cardio',
  ]);
  assert.ok(canSubstitute('reps_weight', 'time'));
  assert.ok(canSubstitute('cardio', 'cardio'));
  assert.ok(!canSubstitute('reps_weight', 'cardio'));
  assert.ok(!canSubstitute('cardio', 'time_weight'));
});

test('plan card: one quiet "or" line', async () => {
  const { subsLine } = await load();
  const { planLines } = await loadPlans();
  assert.strictEqual(
    subsLine([{ name: 'Dumbbell Press' }, { name: 'Smith Machine Bench' }]),
    'or Dumbbell Press, Smith Machine Bench',
  );
  assert.strictEqual(subsLine([]), '');
  assert.strictEqual(subsLine(undefined), '');
  const lines = planLines([
    { name: 'Bench Press', sets: 4, reps: 6, weight: 185, substitutes: [{ name: 'Dumbbell Press', weight: 70 }] },
    { name: 'Squat', sets: 3, reps: 5, weight: null },
  ]);
  assert.strictEqual(lines[0].subs, 'or Dumbbell Press');
  assert.ok(!('subs' in lines[1]));
});

test('swap sheet: the targets a substitute will get', async () => {
  const { subTargetText, subTargets } = await load();
  const row = { reps: 6, duration: null };
  // Same kind: the planned reps, its own weight.
  assert.strictEqual(
    subTargetText(3, 'reps_weight', 'reps_weight', row, { name: 'DB', weight: 70 }),
    '3 sets left, 6 reps @ 70 lb',
  );
  // No weight on the substitute: blank (the barbell's 185 means nothing here).
  assert.strictEqual(subTargetText(3, 'reps_weight', 'reps_weight', row, { name: 'Smith' }), '3 sets left, 6 reps');
  // The other kind: its own time.
  assert.strictEqual(
    subTargetText(2, 'reps_weight', 'time', row, { name: 'Plank', duration: 45 }),
    '2 sets left, 0:45',
  );
  // ...or none given.
  assert.strictEqual(subTargetText(1, 'reps_weight', 'time', row, { name: 'Plank' }), '1 set left');
  // A time-only exercise never gets a weight.
  assert.deepStrictEqual(subTargets('time', 'time', { duration: 30 }, { name: 'Wall Sit', weight: 20 }), {
    reps: null,
    duration: 30,
    weight: null,
  });
  // Own reps override on the same kind.
  assert.strictEqual(
    subTargetText(2, 'reps_weight', 'reps_weight', row, { name: 'Dips', reps: 12 }),
    '2 sets left, 12 reps',
  );
  assert.strictEqual(subTargetText(3, 'cardio', 'cardio', { duration: 600 }, { name: 'Bike' }), '3 intervals left');
  assert.strictEqual(subTargetText(0, 'reps_weight', 'reps_weight', row, { name: 'DB' }), 'no sets left to move');
});

test('history: "sub for X, from <plan>"', async () => {
  const { subForLine } = await load();
  assert.strictEqual(subForLine({ substitutedFor: 'Bench Press' }, 'Push Day'), 'sub for Bench Press, from Push Day');
  assert.strictEqual(subForLine({ substitutedFor: 'Bench Press' }, undefined), 'sub for Bench Press');
  assert.strictEqual(subForLine({ name: 'Dips' }, 'Push Day'), '');
});
