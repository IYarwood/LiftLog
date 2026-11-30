// Tests for the frontend's plan helpers (frontend/js/plans.js): the local
// prune on FINISH must match the server's (routes/sessions.js PATCH /finish),
// and the target steppers must stay inside the server's limits.
const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { MIN_SETS, MAX_SETS, MIN_REPS, MAX_REPS } = require('../src/validation/plan');

const load = () => import(pathToFileURL(path.resolve(__dirname, '../../frontend/js/plans.js')).href);

test('limits match the server', async () => {
  const { PLAN_LIMITS } = await load();
  assert.deepStrictEqual(PLAN_LIMITS, { sets: [MIN_SETS, MAX_SETS], reps: [MIN_REPS, MAX_REPS] });
});

test('pruneUnfilledPlanned drops only untouched planned rows (and exercises left empty by that)', async () => {
  const { pruneUnfilledPlanned, isUnfilledPlannedSet } = await load();
  const t = { targetReps: 8, targetWeight: 225 };
  const sess = {
    id: 's', exercises: [
      { id: 'a', name: 'Squat', sets: [
        { id: 1, reps: '5', weight: '100', savedAt: 'x', ...t },
        { id: 2, reps: '', weight: '', savedAt: null, ...t },          // unfilled planned → gone
        { id: 3, reps: '6', weight: '', savedAt: null, ...t },         // typed, not saved → kept
        { id: 4, reps: '', weight: '', savedAt: null, targetReps: null }, // normal empty set → kept
      ] },
      { id: 'b', name: 'Bench', sets: [{ id: 5, reps: null, weight: null, savedAt: null, ...t }] },
      { id: 'c', name: 'Curl', sets: [] },                               // added by hand, no sets → kept
    ],
  };
  const out = pruneUnfilledPlanned(sess);
  assert.deepStrictEqual(out.exercises.map(e => [e.name, e.sets.map(s => s.id)]),
    [['Squat', [1, 3, 4]], ['Curl', []]]);
  assert.strictEqual(sess.exercises[0].sets.length, 4, 'input not mutated');
  assert.strictEqual(isUnfilledPlannedSet({ reps: ' ', weight: null, savedAt: null, targetReps: 3 }), true);
  assert.strictEqual(isUnfilledPlannedSet({ reps: 0, weight: null, savedAt: null, targetReps: 3 }), false);
});

test('targetError / stepTarget stay within 1–20 sets and 1–100 reps', async () => {
  const { targetError, stepTarget } = await load();
  assert.strictEqual(targetError('sets', '4'), '');
  for (const v of ['0', '21', '', 'x', '2.5', '-1']) assert.ok(targetError('sets', v), v);
  assert.strictEqual(targetError('reps', '100'), '');
  assert.ok(targetError('reps', '101'));
  assert.strictEqual(stepTarget('sets', '1', -1), 1);
  assert.strictEqual(stepTarget('sets', '20', 1), 20);
  assert.strictEqual(stepTarget('reps', '8', 1), 9);
  assert.strictEqual(stepTarget('reps', 'abc', 1), 9, 'bad text steps from the default (8)');
});

test('dates and target text', async () => {
  const { fmtTarget, addDays, relativeDay, planDate } = await load();
  assert.strictEqual(fmtTarget({ sets: 4, reps: 8, weight: null }), '4 × 8');
  assert.strictEqual(fmtTarget({ sets: 4, reps: 8, weight: 135.5 }), '4 × 8 @ 135.5 lb');
  assert.strictEqual(addDays('2026-12-31', 1), '2027-01-01');
  assert.strictEqual(addDays('2026-03-01', -1), '2026-02-28');
  assert.strictEqual(relativeDay('2026-12-01', '2026-12-01'), 'today');
  assert.strictEqual(relativeDay('2026-12-02', '2026-12-01'), 'tomorrow');
  assert.strictEqual(relativeDay('2026-12-09', '2026-12-01'), '');
  assert.strictEqual(planDate('2026-12-01').getDate(), 1, 'local date, not shifted by UTC');
});

test('save fills a planned row\'s blank fields from its target', async () => {
  const { setSaveValues } = await load();
  const planned = { targetReps: 8, targetWeight: 225 };
  assert.deepStrictEqual(setSaveValues({ reps: '', weight: '', ...planned }), { reps: 8, weight: 225 }, 'untouched → the target');
  assert.deepStrictEqual(setSaveValues({ reps: null, weight: null, ...planned }), { reps: 8, weight: 225 });
  assert.deepStrictEqual(setSaveValues({ reps: '6', weight: '', ...planned }), { reps: 6, weight: 225 }, 'typed reps kept, weight from target');
  assert.deepStrictEqual(setSaveValues({ reps: '', weight: '200,5', ...planned }), { reps: 8, weight: 200.5 });
  assert.deepStrictEqual(setSaveValues({ reps: '5', weight: '185', ...planned }), { reps: 5, weight: 185 });
  // No target weight: blank weight saves as 0, like a normal row (bodyweight).
  assert.deepStrictEqual(setSaveValues({ reps: '', weight: '', targetReps: 12, targetWeight: null }), { reps: 12, weight: 0 });
});

test('a normal row with both fields blank (or 0 × 0) is not saved', async () => {
  const { setSaveValues } = await load();
  assert.strictEqual(setSaveValues({ reps: '', weight: '', targetReps: null }), null);
  assert.strictEqual(setSaveValues({ reps: null, weight: null }), null);
  assert.strictEqual(setSaveValues({ reps: '0', weight: '0' }), null);
  assert.strictEqual(setSaveValues({ reps: '0', weight: '', targetReps: 8, targetWeight: null }), null, 'typed 0 is not blank');
  assert.deepStrictEqual(setSaveValues({ reps: '10', weight: '' }), { reps: 10, weight: 0 });
  assert.deepStrictEqual(setSaveValues({ reps: '', weight: '135' }), { reps: 0, weight: 135 });
});

test('hasLoggedSet: unfilled planned rows and blank rows are not "logged"', async () => {
  const { hasLoggedSet } = await load();
  const t = { targetReps: 8, targetWeight: null };
  assert.strictEqual(hasLoggedSet({ exercises: [] }), false);
  assert.strictEqual(hasLoggedSet({ exercises: [{ sets: [{ reps: '', weight: '', savedAt: null, ...t }, { reps: '', weight: '' }] }] }), false);
  assert.strictEqual(hasLoggedSet({ exercises: [{ sets: [{ reps: '0', weight: '0', savedAt: 'x' }] }] }), false);
  assert.strictEqual(hasLoggedSet({ exercises: [{ sets: [{ reps: '', weight: '', ...t }, { reps: '5', weight: '', savedAt: null }] }] }), true, 'typed, not yet saved');
  assert.strictEqual(hasLoggedSet({ exercises: [{ sets: [{ reps: 5, weight: 100, savedAt: 'x', ...t }] }] }), true);
});

test('plural and "in N days"', async () => {
  const { plural, relativeDay } = await load();
  assert.strictEqual(plural(1, 'set'), '1 set');
  assert.strictEqual(plural(0, 'exercise'), '0 exercises');
  assert.strictEqual(plural(2, 'exercise'), '2 exercises');
  assert.strictEqual(relativeDay('2026-12-05', '2026-12-01'), 'in 4 days');
  assert.strictEqual(relativeDay('2026-12-07', '2026-12-01'), 'in 6 days');
  assert.strictEqual(relativeDay('2026-12-08', '2026-12-01'), '');
});
