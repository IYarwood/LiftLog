// Plan substitutes, no DB: validation (validation/plan.js readSubstitutes via
// parsePlan) and the live swap's bookkeeping (db/substitutes.js planSwap).
const { test } = require('node:test');
const assert = require('node:assert');
const { parsePlan, MAX_SUBSTITUTES } = require('../src/validation/plan');
const { planSwap, MAX_SESSION_SUBS } = require('../src/db/substitutes');

const plan = (e) => ({ kind: 'routine', name: 'Push', exercises: [{ name: 'Bench Press', sets: 4, reps: 6, ...e }] });
const subsOf = (e) => parsePlan(plan(e)).plan.exercises[0].substitutes;
const errOf = (e) => parsePlan(plan(e)).error;

test('substitutes: optional, up to 3, names Title Cased, own target + optional weight', () => {
  assert.strictEqual(MAX_SUBSTITUTES, 3);
  for (const none of [undefined, null, []])
    assert.ok(!('substitutes' in parsePlan(plan({ substitutes: none })).plan.exercises[0]));
  assert.deepStrictEqual(
    subsOf({ substitutes: [{ name: 'dumbbell press' }, { name: 'Smith Machine Bench', weight: '95' }] }),
    [{ name: 'Dumbbell Press' }, { name: 'Smith Machine Bench', weight: 95 }],
  );
  // Own target when it counts the other way (or to override); weight blank by default.
  assert.deepStrictEqual(
    subsOf({
      substitutes: [
        { name: 'Push-Up Hold', duration: 45 },
        { name: 'Dips', reps: '12', weight: '' },
      ],
    }),
    [
      { name: 'Push-Up Hold', duration: 45 },
      { name: 'Dips', reps: 12 },
    ],
  );
});

test('substitutes: refused when malformed', () => {
  const bad = [
    [{ substitutes: 'Dips' }, /list/],
    [{ substitutes: [{ name: 'A' }, { name: 'B' }, { name: 'C' }, { name: 'D' }] }, /at most 3/],
    [{ substitutes: [{ name: '' }] }, /substitute/],
    [{ substitutes: [{}] }, /substitute/],
    [{ substitutes: [{ name: 'bench press' }] }, /own substitute/],
    [{ substitutes: [{ name: 'Dips' }, { name: 'DIPS' }] }, /twice/],
    [{ substitutes: [{ name: 'Dips', reps: 8, duration: 30 }] }, /not both/],
    [{ substitutes: [{ name: 'Dips', reps: 0 }] }, /reps/],
    [{ substitutes: [{ name: 'Dips', reps: 101 }] }, /reps/],
    [{ substitutes: [{ name: 'Dips', duration: 36000 }] }, /time/],
    [{ substitutes: [{ name: 'Dips', weight: -1 }] }, /weight/],
    [{ substitutes: [{ name: 'Dips', weight: 'heavy' }] }, /weight/],
  ];
  for (const [e, re] of bad) assert.match(errOf(e) || '', re, JSON.stringify(e));
});

test('substitutes: cardio takes names only (the intervals carry over)', () => {
  const cardio = (subs) => ({
    kind: 'routine',
    name: 'Run',
    exercises: [{ name: 'Treadmill', intervals: [{ duration: 600 }], substitutes: subs }],
  });
  assert.deepStrictEqual(parsePlan(cardio([{ name: 'Bike' }])).plan.exercises[0].substitutes, [{ name: 'Bike' }]);
  for (const x of [{ reps: 10 }, { duration: 60 }, { weight: 10 }])
    assert.match(parsePlan(cardio([{ name: 'Bike', ...x }])).error || '', /cardio substitute/, JSON.stringify(x));
});

test('planSwap: no plan list → null (the swap is as before)', () => {
  assert.strictEqual(planSwap({ name: 'Bench Press', plan_substitutes: null }, 'Dips', []), null);
});

test('planSwap: to a listed substitute — its entry, the original first on the new list, "instead of"', () => {
  const from = {
    name: 'Bench Press',
    tracks: 'reps_weight',
    plan_substitutes: [
      { name: 'Dumbbell Press', weight: 70 },
      { name: 'Push-Up Hold', duration: 45 },
    ],
    substituted_for: null,
  };
  const rows = [
    { saved_at: '2027-01-01', target_reps: 6, target_weight: '185.00' },
    { saved_at: null, target_reps: 6, target_duration: null, target_weight: '185.00' },
  ];
  const out = planSwap(from, 'dumbbell press', rows);
  assert.deepStrictEqual(out.sub, { name: 'Dumbbell Press', weight: 70 });
  assert.deepStrictEqual(out.list, [
    { name: 'Bench Press', reps: 6, weight: 185 },
    { name: 'Push-Up Hold', duration: 45 },
  ]);
  assert.strictEqual(out.substitutedFor, 'Bench Press');
});

test('planSwap: swap back — the original comes off the list and is no longer a substitute', () => {
  const sub = {
    name: 'Dumbbell Press',
    tracks: 'reps_weight',
    plan_substitutes: [
      { name: 'Bench Press', reps: 6, weight: 185 },
      { name: 'Push-Up Hold', duration: 45 },
    ],
    substituted_for: 'Bench Press',
  };
  const out = planSwap(sub, 'Bench Press', [{ saved_at: null, target_reps: 6, target_weight: '70.00' }]);
  assert.deepStrictEqual(out.sub, { name: 'Bench Press', reps: 6, weight: 185 });
  assert.strictEqual(out.substitutedFor, null);
  assert.deepStrictEqual(out.list, [
    { name: 'Dumbbell Press', reps: 6, weight: 70 },
    { name: 'Push-Up Hold', duration: 45 },
  ]);
});

test('planSwap: sub → another sub keeps "instead of" the planned one; anything else has no entry', () => {
  const sub = {
    name: 'Dumbbell Press',
    tracks: 'reps_weight',
    plan_substitutes: [{ name: 'Bench Press', reps: 6 }, { name: 'Dips' }, { name: 'Push-Up' }],
    substituted_for: 'Bench Press',
  };
  const a = planSwap(sub, 'Dips', []);
  assert.strictEqual(a.substitutedFor, 'Bench Press');
  assert.deepStrictEqual(
    a.list.map((x) => x.name),
    ['Dumbbell Press', 'Bench Press', 'Push-Up'],
  );
  const b = planSwap(sub, 'Cable Fly', []);
  assert.strictEqual(b.sub, null);
  assert.strictEqual(b.list.length, MAX_SESSION_SUBS);
  // Cardio: no targets on the way back (the intervals carry over).
  const c = planSwap({ name: 'Treadmill', tracks: 'cardio', plan_substitutes: [{ name: 'Bike' }] }, 'Bike', [
    { saved_at: null, target_duration: 600 },
  ]);
  assert.deepStrictEqual(c.list, [{ name: 'Treadmill' }]);
});
