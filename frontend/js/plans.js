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
  weight = weight ?? 0;
  return reps > 0 || weight > 0 ? { reps, weight } : null;
}

// Does a (live) workout hold anything worth finishing: a set with reps or
// weight, typed or saved, once unfilled planned rows are dropped? Same rule as
// the server's 409 empty_workout on PATCH /finish.
export function hasLoggedSet(session) {
  return (pruneUnfilledPlanned(session).exercises || []).some(ex =>
    (ex.sets || []).some(st => setFieldNumber(st.reps) > 0 || setFieldNumber(st.weight) > 0));
}

// "1 set", "2 sets", "0 exercises".
export function plural(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

// A set row created from a plan that the user never filled in: it has a target
// but no reps, no weight and wasn't saved. Such rows are a target, not a set.
export function isUnfilledPlannedSet(s) {
  return !!s && s.targetReps != null && isBlank(s.reps) && isBlank(s.weight) && !s.savedAt;
}

// The finished-workout copy the client keeps locally, pruned the same way the
// server prunes on PATCH /finish: unfilled planned rows go, and so does an
// exercise that had only those.
export function pruneUnfilledPlanned(session) {
  return {
    ...session,
    exercises: (session.exercises || []).flatMap(ex => {
      const sets = (ex.sets || []).filter(s => !isUnfilledPlannedSet(s));
      const hadPlanned = sets.length !== (ex.sets || []).length;
      return hadPlanned && !sets.length ? [] : [{ ...ex, sets }];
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
