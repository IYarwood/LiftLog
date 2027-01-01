// Client/server limit parity. The client validates before it sends (so the
// user sees a friendly message instead of a 400), which only works while its
// copies of the limits match the server's. Each pair below is the same rule on
// both sides; change one and this test names the other.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const FRONT = path.resolve(__dirname, '../../frontend');
const client = (f) => import(pathToFileURL(path.join(FRONT, 'js', f)).href);

const setFieldsS = require('../src/validation/setFields');
const trackingS = require('../src/validation/tracking');
const planS = require('../src/validation/plan');
const dropsS = require('../src/db/drops');
const { MAX_EXERCISE_NAME_LENGTH } = require('../src/validation/exerciseName');
const { MUSCLE_GROUPS } = require('../src/validation/muscleGroup');

test('set values: reps, weight, duration, distance, incline', async () => {
  const setFieldsC = await client('setFields.js');
  const timedC = await client('timed.js');
  assert.strictEqual(setFieldsC.MAX_REPS, setFieldsS.MAX_REPS, 'MAX_REPS');
  assert.strictEqual(setFieldsC.MAX_WEIGHT, setFieldsS.MAX_WEIGHT, 'MAX_WEIGHT');
  assert.strictEqual(timedC.MAX_DURATION, trackingS.MAX_DURATION, 'MAX_DURATION');
  assert.strictEqual(timedC.MAX_DISTANCE, trackingS.MAX_DISTANCE, 'MAX_DISTANCE');
  assert.strictEqual(timedC.MAX_INCLINE, trackingS.MAX_INCLINE, 'MAX_INCLINE');
  // The time box keeps MAX_TIME_DIGITS digits, h:mm:ss, so its largest time
  // (9:59:59, digits 95959) is exactly the server's MAX_DURATION.
  assert.strictEqual(timedC.fmtTimeDigits('95959'), '9:59:59');
  assert.strictEqual('95959'.length, timedC.MAX_TIME_DIGITS);
  assert.strictEqual(timedC.parseDuration('9:59:59'), trackingS.MAX_DURATION);
});

test('what each kind of exercise logs, and the distance units', async () => {
  const timedC = await client('timed.js');
  assert.deepStrictEqual(timedC.TRACKS, trackingS.TRACKS);
  assert.strictEqual(timedC.DEFAULT_TRACKS, trackingS.DEFAULT_TRACKS);
  for (const t of trackingS.TRACKS) {
    assert.deepStrictEqual(timedC.TRACKING[t].fields, trackingS.TRACKING[t].fields, `${t} fields`);
    assert.strictEqual(timedC.TRACKING[t].label, trackingS.TRACKING[t].label, `${t} label`);
  }
  assert.deepStrictEqual(Object.keys(timedC.UNITS), trackingS.UNITS);
  // Same conversion factors as the server's convertDistance (1 unit in miles).
  for (const u of trackingS.UNITS) {
    assert.ok(Math.abs(timedC.UNITS[u].toMi - trackingS.convertDistance(1000, u, 'mi') / 1000) < 1e-4, `${u} -> mi`);
  }
});

test('plans: rest between sets (rest timer)', async () => {
  const restC = await client('rest.js');
  assert.deepStrictEqual(restC.REST_LIMITS, [planS.MIN_REST, planS.MAX_REST], 'REST_LIMITS vs MIN_REST / MAX_REST');
  // The DB CHECK on plan_exercises.rest_seconds says the same.
  const schema = fs.readFileSync(path.resolve(__dirname, '../schema.sql'), 'utf8');
  assert.match(schema, new RegExp(`rest_seconds BETWEEN ${planS.MIN_REST} AND ${planS.MAX_REST}`));
  // Every preset chip is a rest the server accepts.
  for (const p of restC.PRESETS) assert.ok(p >= planS.MIN_REST && p <= planS.MAX_REST, `preset ${p}`);
});

test('plans: sets, reps, drops; drop sets', async () => {
  const plansC = await client('plans.js');
  const dropsC = await client('drops.js');
  assert.deepStrictEqual(plansC.PLAN_LIMITS.sets, [planS.MIN_SETS, planS.MAX_SETS]);
  assert.deepStrictEqual(plansC.PLAN_LIMITS.reps, [planS.MIN_REPS, planS.MAX_REPS]);
  assert.strictEqual(dropsC.MAX_DROPS, dropsS.MAX_DROPS);
  assert.strictEqual(planS.MAX_PLAN_DROPS, dropsS.MAX_DROPS, 'a plan allows as many drops as a live set');
  for (const t of trackingS.TRACKS) assert.strictEqual(dropsC.canDrop(t), dropsS.canDrop(t), `canDrop(${t})`);
  // The typed-plan parser's "max 3 drops per set" message.
  const src = fs.readFileSync(path.join(FRONT, 'js/plans.js'), 'utf8');
  for (const m of src.matchAll(/max (\d+) drops per set/g)) assert.strictEqual(Number(m[1]), dropsS.MAX_DROPS);
  for (const m of src.matchAll(/drops\.length > (\d+)/g)) assert.strictEqual(Number(m[1]), dropsS.MAX_DROPS);
});

test('plan substitutes: how many; the migration CHECKs', async () => {
  const subsC = await client('substitutes.js');
  const subsS = require('../src/db/substitutes');
  assert.strictEqual(subsC.MAX_SUBSTITUTES, planS.MAX_SUBSTITUTES);
  assert.strictEqual(subsS.MAX_SESSION_SUBS, planS.MAX_SUBSTITUTES + 1, 'the plan list + the original');
  const schema = fs.readFileSync(path.resolve(__dirname, '../schema.sql'), 'utf8');
  assert.match(schema, new RegExp(`jsonb_array_length\\(substitutes\\) BETWEEN 1 AND ${planS.MAX_SUBSTITUTES}`));
  assert.match(schema, new RegExp(`jsonb_array_length\\(plan_substitutes\\) BETWEEN 1 AND ${subsS.MAX_SESSION_SUBS}`));
  assert.match(schema, new RegExp(`char_length\\(substituted_for\\) BETWEEN 1 AND ${MAX_EXERCISE_NAME_LENGTH}`));
  assert.match(schema, new RegExp(`char_length\\(plan_name\\) BETWEEN 1 AND ${planS.MAX_PLAN_NAME_LENGTH}`));
});

test('muscle groups', async () => {
  const mgC = await client('muscleGroups.js');
  assert.deepStrictEqual(mgC.MUSCLE_GROUPS, MUSCLE_GROUPS);
});

test('index.html: name inputs and the cardio time stepper', () => {
  const html = fs.readFileSync(path.join(FRONT, 'index.html'), 'utf8');
  // Every maxlength in the app is a name box: exercise names and plan names.
  const lens = [...html.matchAll(/maxlength="(\d+)"/g)].map((m) => Number(m[1]));
  assert.ok(lens.length >= 5, `found ${lens.length} maxlength attributes`);
  assert.strictEqual(planS.MAX_PLAN_NAME_LENGTH, MAX_EXERCISE_NAME_LENGTH, 'both name limits are one number');
  for (const n of lens) assert.strictEqual(n, MAX_EXERCISE_NAME_LENGTH, `maxlength="${n}"`);
  // stepCardioTime clamps to the server's MAX_DURATION.
  const step = html.match(/function stepCardioTime[\s\S]*?Math\.min\((\d+),/);
  assert.ok(step, 'stepCardioTime clamp not found');
  assert.strictEqual(Number(step[1]), trackingS.MAX_DURATION);
});
