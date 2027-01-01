// Validation for planned workouts and routines (POST/PUT /api/plans).
// A plan holds exercises with target sets x reps and an optional target weight.
// Exercise names use the same rules as everywhere else (validation/exerciseName.js),
// and the weight the same limit as a logged set (validation/setFields.js).

const { parseExerciseName } = require('./exerciseName');
const { MAX_WEIGHT } = require('./setFields');
const { MAX_DURATION, MAX_DISTANCE, MAX_INCLINE, parseUnit } = require('./tracking');

const MIN_SETS = 1,
  MAX_SETS = 20;
const MIN_REPS = 1,
  MAX_REPS = 100;
// A timed exercise's target time, in seconds (0:01 .. 9:59:59).
const MIN_PLAN_DURATION = 1,
  MAX_PLAN_DURATION = MAX_DURATION;
const MAX_PLAN_EXERCISES = 30;
// Optional rest between sets, in seconds (0:05 .. 10:00). Same limits as
// frontend/js/rest.js (REST_LIMITS) and the plan_exercises.rest_seconds CHECK.
const MIN_REST = 5,
  MAX_REST = 600;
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

// Optional decimal in (min, max] or [min, max] (`gt`: strictly above min),
// rounded to `dp` places. null/''/omitted → { value: null }; else { value } or { bad }.
function readDecimal(v, min, max, dp, gt = false) {
  if (v === undefined || v === null) return { value: null };
  if (typeof v === 'string') {
    const t = v.trim();
    if (!t) return { value: null };
    if (!/^\d*\.?\d*$/.test(t) || !/\d/.test(t)) return { bad: true };
    v = Number(t);
  }
  if (typeof v !== 'number' || !Number.isFinite(v)) return { bad: true };
  const f = 10 ** dp,
    r = Math.round(v * f) / f;
  return (gt ? r > min : r >= min) && r <= max ? { value: r } : { bad: true };
}

// A cardio exercise's intervals: [{ duration (s), distance?, incline? }],
// 1..MAX_SETS of them. Returns { intervals } or { error }.
function readIntervals(list, exName) {
  if (!Array.isArray(list) || list.length < MIN_SETS || list.length > MAX_SETS) {
    return { error: `${exName}: ${MIN_SETS}–${MAX_SETS} intervals` };
  }
  const out = [];
  for (const raw of list) {
    const iv = raw && typeof raw === 'object' ? raw : {};
    const duration = readInt(iv.duration, MIN_PLAN_DURATION, MAX_PLAN_DURATION);
    if (duration === null) return { error: `${exName}: each interval needs a time, 0:01–9:59:59 (seconds)` };
    const distance = readDecimal(iv.distance, 0, MAX_DISTANCE, 2, true);
    if (distance.bad) return { error: `${exName}: distance must be more than 0 and at most ${MAX_DISTANCE}` };
    const incline = readDecimal(iv.incline, 0, MAX_INCLINE, 1);
    if (incline.bad) return { error: `${exName}: incline must be 0–${MAX_INCLINE} %` };
    out.push({ duration, distance: distance.value, incline: incline.value });
  }
  return { intervals: out };
}

// Planned drop sets (db/drops.js): an exercise's `drops`, 1..MAX_PLAN_DROPS of
// { reps?, duration?, weight? } — reps for a reps exercise, a time (seconds)
// for a timed one, any of them may be blank (a bare "drop": the weight only,
// reps left to the day). `dropsOn`: 'last' (default) = on the last set only,
// 'every' = on every set. Returns { drops, every } or { error }.
const MAX_PLAN_DROPS = 3;
function readDrops(list, dropsOn, exName, timed) {
  if (list === undefined || list === null || (Array.isArray(list) && !list.length))
    return { drops: null, every: false };
  if (!Array.isArray(list)) return { error: `${exName}: drops must be a list of { reps, weight }` };
  if (list.length > MAX_PLAN_DROPS) return { error: `${exName}: at most ${MAX_PLAN_DROPS} drops` };
  if (dropsOn !== undefined && dropsOn !== null && dropsOn !== 'last' && dropsOn !== 'every') {
    return { error: "dropsOn must be 'last' or 'every'" };
  }
  const out = [];
  for (const raw of list) {
    const d = raw && typeof raw === 'object' ? raw : {};
    const given = (v) => v !== undefined && v !== null && v !== '';
    let reps = null,
      duration = null;
    if (timed) {
      if (given(d.reps)) return { error: `${exName}: a timed exercise's drop has a time, not reps` };
      if (given(d.duration)) {
        duration = readInt(d.duration, MIN_PLAN_DURATION, MAX_PLAN_DURATION);
        if (duration === null) return { error: `${exName}: a drop's time must be 0:01–9:59:59 (seconds)` };
      }
    } else {
      if (given(d.duration)) return { error: `${exName}: a drop has reps, not a time` };
      if (given(d.reps)) {
        reps = readInt(d.reps, MIN_REPS, MAX_REPS);
        if (reps === null) return { error: `${exName}: a drop's reps must be ${MIN_REPS}–${MAX_REPS}` };
      }
    }
    const w = readWeight(d.weight);
    if (w.bad) return { error: `${exName}: a drop's weight must be a number from 0 to ${MAX_WEIGHT}` };
    out.push(timed ? { duration, weight: w.value } : { reps, weight: w.value });
  }
  return { drops: out, every: dropsOn === 'every' };
}

// Substitutes (in case the station is taken): an exercise's `substitutes`,
// 1..MAX_SUBSTITUTES of { name, reps?, duration?, weight? }. Named like any
// plan exercise; never the exercise itself, never twice. Cardio (`cardio`) takes
// cardio substitutes with no targets of their own (the intervals carry over).
// Otherwise a substitute may carry its own target (reps, or a time in seconds,
// not both: for one that counts the other way) and an optional weight (blank by
// default: 185 on a barbell means nothing on dumbbells). Whether each
// substitute is cardio, timed or reps is the library's; routes/plans.js checks
// that (substitutesError). Returns { subs } (null = none) or { error }.
const MAX_SUBSTITUTES = 3;
function readSubstitutes(list, exName, cardio) {
  if (list === undefined || list === null || (Array.isArray(list) && !list.length)) return { subs: null };
  if (!Array.isArray(list)) return { error: `${exName}: substitutes must be a list of { name }` };
  if (list.length > MAX_SUBSTITUTES) return { error: `${exName}: at most ${MAX_SUBSTITUTES} substitutes` };
  const seen = new Set([exName.toLowerCase()]);
  const given = (v) => v !== undefined && v !== null && v !== '';
  const out = [];
  for (const raw of list) {
    const d = raw && typeof raw === 'object' ? raw : {};
    const { name, error } = parseExerciseName(d.name);
    if (error) return { error: `${exName}: substitute ${error}` };
    const key = name.toLowerCase();
    if (key === exName.toLowerCase()) return { error: `${exName} can't be its own substitute` };
    if (seen.has(key)) return { error: `${exName}: ${name} is a substitute twice` };
    seen.add(key);
    if (cardio) {
      if (given(d.reps) || given(d.duration) || given(d.weight))
        return { error: `${exName}: a cardio substitute takes the intervals as they are (no reps, time or weight)` };
      out.push({ name });
      continue;
    }
    if (given(d.reps) && given(d.duration)) return { error: `${exName}: ${name} takes reps or a time, not both` };
    const sub = { name };
    if (given(d.reps)) {
      sub.reps = readInt(d.reps, MIN_REPS, MAX_REPS);
      if (sub.reps === null) return { error: `${exName}: ${name}'s reps must be ${MIN_REPS}–${MAX_REPS}` };
    }
    if (given(d.duration)) {
      sub.duration = readInt(d.duration, MIN_PLAN_DURATION, MAX_PLAN_DURATION);
      if (sub.duration === null) return { error: `${exName}: ${name}'s time must be 0:01–9:59:59 (seconds)` };
    }
    const w = readWeight(d.weight);
    if (w.bad) return { error: `${exName}: ${name}'s weight must be a number from 0 to ${MAX_WEIGHT}` };
    if (w.value !== null) sub.weight = w.value;
    out.push(sub);
  }
  return { subs: out };
}

// 'YYYY-MM-DD' that is a real calendar date (years 2000–2100).
function isPlanDate(s) {
  const m = typeof s === 'string' && /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const [y, mo, d] = [+m[1], +m[2], +m[3]];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return y >= 2000 && y <= 2100 && dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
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
  let n = 0,
    i = 0;
  while (i < keys.length) {
    if (keys[i] === null) {
      i++;
      continue;
    }
    let j = i;
    while (j + 1 < keys.length && keys[j + 1] === keys[i]) j++;
    if (j > i) {
      n++;
      for (let k = i; k <= j; k++) out[k] = n;
    }
    i = j + 1;
  }
  return out;
}

// Optional rest: null/''/omitted → { value: null } (not set); else whole
// seconds MIN_REST..MAX_REST (a number or a plain digit string) → { value }, or { bad }.
function readRest(v) {
  if (v === undefined || v === null || (typeof v === 'string' && !v.trim())) return { value: null };
  const n = readInt(v, MIN_REST, MAX_REST);
  return n === null ? { bad: true } : { value: n };
}

// body: { kind, name?, plannedFor?, exercises: [{ name, sets, reps | duration | intervals, weight?, superset?, drops?, dropsOn?, rest?, substitutes? }] }
// (substitutes: [{ name, reps?, duration?, weight? }], readSubstitutes above; present in the result only when set)
// (rest: seconds between sets, readRest above; present in the result only when set)
// (drops / dropsOn: planned drop sets, readDrops above; never on cardio)
// Each exercise has a target of reps OR (timed) a duration in seconds, never both,
// OR (cardio) `intervals`: [{ duration, distance?, incline? }] — one planned set
// per interval, so `sets` is their count (a sent `sets` is ignored) and
// `duration` the first one's time; optional `unit` ('mi' | 'km' | 'm') says
// what the distances are in (absent = the library's). Cardio takes no weight.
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
    const given = (v) => v !== undefined && v !== null && v !== '';
    const g0 = readGroupKey(e.superset);
    if (g0.bad) return { error: 'superset must be a number or short text' };
    const rs = readRest(e.rest);
    if (rs.bad)
      return {
        error: `${exName}: rest must be a whole number of seconds from ${MIN_REST} to ${MAX_REST} (0:05–10:00)`,
      };
    // Optional fields, present only when set: rest, substitutes.
    const extra = rs.value !== null ? { rest: rs.value } : {};
    const cardio = e.intervals !== undefined && e.intervals !== null;
    const sb = readSubstitutes(e.substitutes, exName, cardio);
    if (sb.error) return { error: sb.error };
    if (sb.subs) extra.substitutes = sb.subs;
    if (cardio) {
      if (given(e.reps) || given(e.duration)) return { error: `${exName}: give intervals, or reps / a time, not both` };
      if (Array.isArray(e.drops) && e.drops.length) return { error: `${exName}: cardio has no drop sets` };
      const iv = readIntervals(e.intervals, exName);
      if (iv.error) return { error: iv.error };
      const { unit, error: uErr } = parseUnit(e.unit);
      if (uErr) return { error: `${exName}: ${uErr}` };
      keys.push(g0.key);
      exercises.push({
        name: exName,
        sets: iv.intervals.length,
        reps: null,
        duration: iv.intervals[0].duration,
        weight: null,
        intervals: iv.intervals,
        ...(unit ? { unit } : {}),
        ...extra,
      });
      continue;
    }
    const sets = readInt(e.sets, MIN_SETS, MAX_SETS);
    if (sets === null) return { error: `sets must be a whole number from ${MIN_SETS} to ${MAX_SETS}` };
    if (given(e.reps) && given(e.duration)) return { error: `${exName}: give reps or a time, not both` };
    let reps = null,
      duration = null;
    if (given(e.duration)) {
      duration = readInt(e.duration, MIN_PLAN_DURATION, MAX_PLAN_DURATION);
      if (duration === null)
        return {
          error: `duration must be a whole number of seconds from ${MIN_PLAN_DURATION} to ${MAX_PLAN_DURATION}`,
        };
    } else {
      reps = readInt(e.reps, MIN_REPS, MAX_REPS);
      if (reps === null) return { error: `reps must be a whole number from ${MIN_REPS} to ${MAX_REPS}` };
    }
    const w = readWeight(e.weight);
    if (w.bad) return { error: `weight must be a number from 0 to ${MAX_WEIGHT}` };
    const dr = readDrops(e.drops, e.dropsOn, exName, duration !== null);
    if (dr.error) return { error: dr.error };
    const drops = dr.drops ? { drops: dr.drops, dropsOn: dr.every ? 'every' : 'last' } : {};
    keys.push(g0.key);
    exercises.push(
      duration !== null
        ? { name: exName, sets, reps: null, duration, weight: w.value, ...drops, ...extra }
        : { name: exName, sets, reps, weight: w.value, ...drops, ...extra },
    );
  }
  // Linked exercises carry `superset` (1, 2, ...); others have none.
  numberGroups(keys).forEach((g, i) => {
    if (g !== null) exercises[i].superset = g;
  });
  return { plan: { kind, name, plannedFor, exercises } };
}

module.exports = {
  parsePlan,
  isPlanDate,
  numberGroups,
  MIN_SETS,
  MAX_SETS,
  MIN_REPS,
  MAX_REPS,
  MAX_PLAN_DROPS,
  MAX_SUBSTITUTES,
  MIN_PLAN_DURATION,
  MAX_PLAN_DURATION,
  MAX_PLAN_EXERCISES,
  MAX_PLAN_NAME_LENGTH,
  MIN_REST,
  MAX_REST,
};
