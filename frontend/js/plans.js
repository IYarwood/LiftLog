// Planned workouts + routines: pure helpers (browser ES module; also imported
// by backend/test/plans-client.test.js).
// Limits match the server (backend/src/validation/plan.js).
import { setFieldNumber } from './setFields.js?v=dev';

export const PLAN_LIMITS = { sets: [1, 20], reps: [1, 100] };
export const DEFAULT_TARGET = { sets: 3, reps: 8 };

const isBlank = (v) => v === '' || v === null || v === undefined || (typeof v === 'string' && !v.trim());

// What tapping "save" on a set row stores, or null if there is nothing to
// save. A blank field of a planned row takes the plan's target (the row shows
// it as placeholder text, so saving it untouched means "did it as planned");
// any other blank field is 0, as before. A set with neither reps nor weight
// (0 × 0) is not a set: null, and the server refuses it too (code empty_set).
// Expects values that already passed setErrorText (valid or blank).
export function setSaveValues(s) {
  let reps = setFieldNumber(s.reps);
  let weight = setFieldNumber(s.weight);
  if (s.targetReps != null) {
    reps = reps ?? s.targetReps;
    weight = weight ?? s.targetWeight ?? null;
  }
  reps = reps ?? 0;
  weight = Math.round((weight ?? 0) * 100) / 100;   // what NUMERIC(6,2) stores
  return reps > 0 || weight > 0 ? { reps, weight } : null;
}

// Does a (live) workout hold anything worth finishing: a set with reps or
// weight, typed or saved, once unfilled planned rows are dropped? Same rule as
// the server's 409 empty_workout on PATCH /finish.
export function hasLoggedSet(session) {
  return (finishedCopy(session).exercises || []).some(ex =>
    (ex.sets || []).some(st => setFieldNumber(st.reps) > 0 || setFieldNumber(st.weight) > 0));
}

// "1 set", "2 sets", "0 exercises".
export function plural(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

// The finished-workout copy the client keeps locally, made the same way the
// server finishes (PATCH /api/sessions/:id/finish, one transaction):
//  1. an unsaved planned row with exactly one field typed gets the other from
//     its target (weight: target or 0), as "save" would;
//  2. every unsaved row that is still 0/empty x 0/empty is dropped (an
//     untouched planned row is a target, not a set), and so is an exercise
//     left with no sets by that. Exercises that had no sets stay as they were.
export function finishedCopy(session) {
  return {
    ...session,
    exercises: (session.exercises || []).flatMap(ex => {
      const before = ex.sets || [];
      const sets = before.map(st => {
        if (st.savedAt || st.targetReps == null) return st;
        const r = setFieldNumber(st.reps), w = setFieldNumber(st.weight);
        if ((r === null) === (w === null)) return st;
        return { ...st, reps: r ?? st.targetReps, weight: w ?? st.targetWeight ?? 0 };
      }).filter(st => st.savedAt || setFieldNumber(st.reps) > 0 || setFieldNumber(st.weight) > 0);
      return before.length && !sets.length ? [] : [{ ...ex, sets }];
    }),
  };
}

// '' if OK, else a message. `field` is 'sets' | 'reps'.
export function targetError(field, val) {
  const [lo, hi] = PLAN_LIMITS[field];
  const t = String(val ?? '').trim();
  const n = /^\d+$/.test(t) ? Number(t) : NaN;
  return n >= lo && n <= hi ? '' : `${field === 'sets' ? 'Sets' : 'Reps'}: ${lo}–${hi}.`;
}

// Step a target value by `delta`, clamped to its limits (bad text → default).
export function stepTarget(field, val, delta) {
  const [lo, hi] = PLAN_LIMITS[field];
  const n = parseInt(val, 10);
  const base = Number.isFinite(n) ? n : DEFAULT_TARGET[field];
  return Math.min(hi, Math.max(lo, base + delta));
}

// "4 × 8" plus " @ 225 lb" when a target weight is set.
export function fmtTarget(ex) {
  const w = ex.weight != null && ex.weight !== '' ? ` @ ${Number(ex.weight)} lb` : '';
  return `${ex.sets} × ${ex.reps}${w}`;
}

// Local calendar date as YYYY-MM-DD (plans are dated in the user's own day).
export function localISODate(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
export function addDays(iso, n) {
  const [y, m, d] = iso.split('-').map(Number);
  return localISODate(new Date(y, m - 1, d + n));
}
// 'YYYY-MM-DD' → Date at local midnight (never via Date.parse, which reads it as UTC).
export function planDate(iso) {
  const [y, m, d] = String(iso).split('-').map(Number);
  return new Date(y, m - 1, d);
}
// "today" / "tomorrow" / "in N days" (up to 6) / "yesterday" relative to
// `today` (YYYY-MM-DD), else ''.
export function relativeDay(iso, today = localISODate()) {
  if (iso === today) return 'today';
  if (iso === addDays(today, 1)) return 'tomorrow';
  if (iso === addDays(today, -1)) return 'yesterday';
  for (let n = 2; n <= 6; n++) if (iso === addDays(today, n)) return `in ${n} days`;
  return '';
}
