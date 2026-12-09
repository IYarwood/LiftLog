// Validation for planned workouts and routines (POST/PUT /api/plans).
// A plan holds exercises with target sets x reps and an optional target weight.
// Exercise names use the same rules as everywhere else (validation/exerciseName.js),
// and the weight the same limit as a logged set (validation/setFields.js).

const { parseExerciseName } = require('./exerciseName');
const { MAX_WEIGHT } = require('./setFields');
const { MAX_DURATION } = require('./tracking');

const MIN_SETS = 1, MAX_SETS = 20;
const MIN_REPS = 1, MAX_REPS = 100;
// A timed exercise's target time, in seconds (0:01 .. 9:59:59).
const MIN_PLAN_DURATION = 1, MAX_PLAN_DURATION = MAX_DURATION;
const MAX_PLAN_EXERCISES = 30;
const MAX_PLAN_NAME_LENGTH = 60;
const KINDS = ['plan', 'routine'];

// Whole number in [min, max], given as a number or a plain digit string.
function readInt(v, min, max) {
  if (typeof v === 'string' && /^\d+$/.test(v.trim())) v = Number(v.trim());
  return Number.isInteger(v) && v >= min && v <= max ? v : null;
}

// Optional weight: null/''/omitted → null; else 0–MAX_WEIGHT, rounded to 2 dp
// (what NUMERIC(6,2) stores). Returns { value } or { bad: true }.
function readWeight(v) {
  if (v === undefined || v === null) return { value: null };
  if (typeof v === 'string') {
    const t = v.trim();
    if (!t) return { value: null };
    if (!/^\d*\.?\d*$/.test(t) || !/\d/.test(t)) return { bad: true };
    v = Number(t);
  }
  if (typeof v !== 'number' || !Number.isFinite(v)) return { bad: true };
  const r = Math.round(v * 100) / 100;
  return r >= 0 && r <= MAX_WEIGHT ? { value: r } : { bad: true };
}

// 'YYYY-MM-DD' that is a real calendar date (years 2000–2100).
function isPlanDate(s) {
  const m = typeof s === 'string' && /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const [y, mo, d] = [+m[1], +m[2], +m[3]];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return y >= 2000 && y <= 2100 &&
    dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

// Supersets: each exercise may carry `superset` (any number or short text;
// null/omitted = not linked). Exercises NEXT TO EACH OTHER with the same value
// are one superset. Stored as 1, 2, ... in plan order; a value on a single
// exercise (nothing next to it shares it) is dropped. The same value used for
// two separate runs makes two supersets.
function readGroupKey(v) {
  if (v === undefined || v === null || v === '') return { key: null };
  if (typeof v === 'number' && Number.isFinite(v)) return { key: 'n' + v };
  if (typeof v === 'string' && v.length <= 64) return { key: 's' + v };
  return { bad: true };
}
function numberGroups(keys) {
  const out = keys.map(() => null);
  let n = 0, i = 0;
  while (i < keys.length) {
    if (keys[i] === null) { i++; continue; }
    let j = i;
    while (j + 1 < keys.length && keys[j + 1] === keys[i]) j++;
    if (j > i) { n++; for (let k = i; k <= j; k++) out[k] = n; }
    i = j + 1;
  }
  return out;
}

// body: { kind, name?, plannedFor?, exercises: [{ name, sets, reps | duration, weight?, superset? }] }
// Each exercise has a target of reps OR (timed) a duration in seconds, never both.
// `kind` is taken from `fixedKind` when given (PUT can't change it).
// Returns { plan: { kind, name, plannedFor, exercises } } or { error }.
function parsePlan(body, fixedKind) {
  body = body && typeof body === 'object' ? body : {};
  const kind = fixedKind || body.kind;
  if (!KINDS.includes(kind)) return { error: "kind must be 'plan' or 'routine'" };

  let name = typeof body.name === 'string' ? body.name.trim().replace(/\s+/g, ' ') : '';
  if (body.name !== undefined && body.name !== null && typeof body.name !== 'string') {
    return { error: 'name must be text' };
  }
  if (name.length > MAX_PLAN_NAME_LENGTH) return { error: `name must be at most ${MAX_PLAN_NAME_LENGTH} characters` };
  if (kind === 'routine' && !name) return { error: 'a routine needs a name' };
  if (!name) name = null;

  let plannedFor = null;
  if (kind === 'plan') {
    if (!isPlanDate(body.plannedFor)) return { error: 'plannedFor must be a date like 2026-12-01' };
    plannedFor = body.plannedFor;
  }

  if (!Array.isArray(body.exercises) || !body.exercises.length) {
    return { error: 'add at least one exercise' };
  }
  if (body.exercises.length > MAX_PLAN_EXERCISES) {
    return { error: `at most ${MAX_PLAN_EXERCISES} exercises` };
  }
  const exercises = [];
  const keys = [];
  const seen = new Set();
  for (const raw of body.exercises) {
    const e = raw && typeof raw === 'object' ? raw : {};
    const { name: exName, error } = parseExerciseName(e.name);
    if (error) return { error: `exercise ${error}` };
    const key = exName.toLowerCase();
    if (seen.has(key)) return { error: `${exName} is in this plan twice` };
    seen.add(key);
    const sets = readInt(e.sets, MIN_SETS, MAX_SETS);
    if (sets === null) return { error: `sets must be a whole number from ${MIN_SETS} to ${MAX_SETS}` };
    const given = (v) => v !== undefined && v !== null && v !== '';
    if (given(e.reps) && given(e.duration)) return { error: `${exName}: give reps or a time, not both` };
    let reps = null, duration = null;
    if (given(e.duration)) {
      duration = readInt(e.duration, MIN_PLAN_DURATION, MAX_PLAN_DURATION);
      if (duration === null) return { error: `duration must be a whole number of seconds from ${MIN_PLAN_DURATION} to ${MAX_PLAN_DURATION}` };
    } else {
      reps = readInt(e.reps, MIN_REPS, MAX_REPS);
      if (reps === null) return { error: `reps must be a whole number from ${MIN_REPS} to ${MAX_REPS}` };
    }
    const w = readWeight(e.weight);
    if (w.bad) return { error: `weight must be a number from 0 to ${MAX_WEIGHT}` };
    const g = readGroupKey(e.superset);
    if (g.bad) return { error: 'superset must be a number or short text' };
    keys.push(g.key);
    exercises.push(duration !== null
      ? { name: exName, sets, reps: null, duration, weight: w.value }
      : { name: exName, sets, reps, weight: w.value });
  }
  // Linked exercises carry `superset` (1, 2, ...); others have none.
  numberGroups(keys).forEach((g, i) => { if (g !== null) exercises[i].superset = g; });
  return { plan: { kind, name, plannedFor, exercises } };
}

module.exports = {
  parsePlan, isPlanDate, numberGroups,
  MIN_SETS, MAX_SETS, MIN_REPS, MAX_REPS, MIN_PLAN_DURATION, MAX_PLAN_DURATION, MAX_PLAN_EXERCISES, MAX_PLAN_NAME_LENGTH,
};
