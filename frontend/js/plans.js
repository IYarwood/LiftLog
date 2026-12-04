// Planned workouts + routines: pure helpers (browser ES module; also imported
// by backend/test/plans-client.test.js).
// Limits match the server (backend/src/validation/plan.js).
import { setFieldNumber } from './setFields.js?v=dev';
import { normalizeGroups, supersetUnits } from './supersets.js?v=dev';

export const PLAN_LIMITS = { sets: [1, 20], reps: [1, 100] };
export const DEFAULT_TARGET = { sets: 3, reps: 8 };

const isBlank = (v) => v === '' || v === null || v === undefined || (typeof v === 'string' && !v.trim());

// What tapping "save" on a set row stores, or null if there is nothing to
// save. A blank field of a planned row takes the plan's target (the row shows
// it as placeholder text, so saving it untouched means "did it as planned");
// any other blank field is 0, as before. A set with neither reps nor weight
// (0 × 0) is not a set: null, and the server refuses it too (code empty_set).
// Expects values that already passed setErrorText (valid or blank).
// `carry` (superset rows): the weight of this exercise's previous round, shown
// as the weight placeholder. A blank weight takes it — before the target —
// but only for a row that has reps (a fully blank row stays "nothing to save").
export function setSaveValues(s, carry = null) {
  let reps = setFieldNumber(s.reps);
  let weight = setFieldNumber(s.weight);
  if (s.targetReps != null) reps = reps ?? s.targetReps;
  if (weight === null && carry > 0 && reps > 0) weight = carry;
  if (s.targetReps != null) weight = weight ?? s.targetWeight ?? null;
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
//  3. a superset left with one exercise by that is no longer a superset.
export function finishedCopy(session) {
  const exercises = (session.exercises || []).flatMap(ex => {
      const before = ex.sets || [];
      const sets = before.map(st => {
        if (st.savedAt || st.targetReps == null) return st;
        const r = setFieldNumber(st.reps), w = setFieldNumber(st.weight);
        if ((r === null) === (w === null)) return st;
        return { ...st, reps: r ?? st.targetReps, weight: w ?? st.targetWeight ?? 0 };
      }).filter(st => st.savedAt || setFieldNumber(st.reps) > 0 || setFieldNumber(st.weight) > 0);
      return before.length && !sets.length ? [] : [{ ...ex, sets }];
    });
  normalizeGroups(exercises, () => null);
  for (const ex of exercises) if (ex.supersetId == null) delete ex.supersetId;
  return { ...session, exercises };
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

// ─── Supersets in plans ──────────────────────────────────────────────────────
// Each exercise's part of a superset target: "8 @ 135", or "10" without a
// weight. The live card ("target 4 rounds · 8 @ 135 + 8") and the plan line
// ("4 × 8 @ 135 + 8") both use it.
export function supersetParts(items) {
  return items.map(e => !e ? '—'
    : `${e.reps}${e.weight != null && e.weight !== '' ? ` @ ${Number(e.weight)}` : ''}`).join(' + ');
}
// A plan's superset as one line: "4 × 8 @ 135 + 8" (rounds × each part).
// Rounds differ (old data only; the editor keeps one rounds count): each
// exercise's own target, joined.
export function fmtSupersetTarget(exs) {
  const sets = exs.map(e => String(e.sets));
  if (!sets.every(x => x === sets[0])) return exs.map(fmtTarget).join(' + ');
  return `${sets[0]} × ${supersetParts(exs)}`;
}

// Plan lines for a card: [{ name, target, superset: bool }] — one per
// superset (names joined with " + ") or exercise. Plan exercises carry
// `superset` (the server's group number).
export function planLines(exercises) {
  return supersetUnits(exercises || [], 'superset').map(u => u.group
    ? { name: u.exercises.map(e => e.name).join(' + '), target: fmtSupersetTarget(u.exercises), superset: true }
    : { name: u.exercises[0].name, target: fmtTarget(u.exercises[0]), superset: false });
}

// Library lookup that forgives case, punctuation and a plural "s":
// "pushups" / "Push ups" -> "Push-Up".
const looseKey = (n) => String(n).toLowerCase().replace(/[^a-z0-9]/g, '').replace(/s$/, '');
export function matchExerciseName(name, library = []) {
  const k = looseKey(name);
  return library.find(x => looseKey(x) === k) || String(name).trim().replace(/\s+/g, ' ');
}

// A typed plan line -> { exercises: [{ name, sets, reps, weight }], superset }
// or null if it isn't one. Understands:
//   "Squat 5x5", "Bench Press 4 × 8 @ 135", "Row 3x10 135lb"
//   "Dips + Push-Up 3 × 10 + 10"  (one rounds count, reps for each; "@ 25 + 0")
//   "Dips 3x10 + Pushups 3x10"    (each with its own sets x reps)
// Names are matched to `library` loosely (matchExerciseName). 2+ exercises =
// a superset. Limits are the plan limits (sets 1–20, reps 1–100).
const X = '\\s*[x×*]\\s*';
const W_RE = '(?:\\s*@\\s*([\\d.]+(?:\\s*\\+\\s*(?:[\\d.]+|bw))*)|\\s+([\\d.]+))?\\s*(?:lbs?)?';
export function parsePlanLine(text, library = []) {
  const t = String(text || '').trim().replace(/\s+/g, ' ');
  if (!t) return null;
  const okSets = (n) => n >= PLAN_LIMITS.sets[0] && n <= PLAN_LIMITS.sets[1];
  const okReps = (n) => n >= PLAN_LIMITS.reps[0] && n <= PLAN_LIMITS.reps[1];
  const wNum = (v) => {
    if (v == null || /^bw$/i.test(v)) return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 && n <= 9999.99 ? n : undefined;
  };
  const build = (items) => {
    if (!items.length || items.length > 10) return null;
    for (const e of items) {
      if (!e.name || e.name.length > 60 || !okSets(e.sets) || !okReps(e.reps) || e.weight === undefined) return null;
    }
    // A superset has ONE rounds count: different set counts ("Dips 3x10 +
    // Pushups 4x12") take the larger, so the editor, the stored sets and the
    // plan line all agree.
    const rounds = Math.max(...items.map(e => e.sets));
    const exercises = items.map(e => ({ ...e, sets: rounds, name: matchExerciseName(e.name, library) }));
    const keys = exercises.map(e => e.name.toLowerCase());
    if (new Set(keys).size !== keys.length) return null;
    return { exercises, superset: exercises.length > 1 };
  };
  // A: names joined by "+", one sets count, reps (and weights) joined by "+".
  const a = new RegExp(`^(.+?)\\s+(\\d+)${X}(\\d+(?:\\s*\\+\\s*\\d+)*)${W_RE}$`, 'i').exec(t);
  if (a) {
    const names = a[1].split('+').map(x => x.trim());
    const reps = a[3].split('+').map(Number);
    const ws = a[4] ? a[4].split('+').map(x => x.trim()) : a[5] ? [a[5]] : [];
    // A name holding its own "3x10" means format B ("Dips 3x10 + Pushups 3x10").
    const ownTarget = names.some(n => new RegExp(`\\d${X}\\d`, 'i').test(n));
    if (!ownTarget && names.every(Boolean) && (reps.length === names.length || reps.length === 1) &&
        (ws.length <= 1 || ws.length === names.length)) {
      const r = build(names.map((name, i) => ({
        name, sets: Number(a[2]), reps: reps.length === 1 ? reps[0] : reps[i],
        weight: wNum(ws.length === 1 ? ws[0] : ws[i]),
      })));
      if (r) return r;
    }
  }
  // B: "Name SxR [@ W] + Name SxR [@ W] + ..."
  const parts = t.split(/\s*\+\s*(?=[^\d\s])/);
  const one = new RegExp(`^(.+?)\\s+(\\d+)${X}(\\d+)(?:\\s*@\\s*([\\d.]+|bw)|\\s+([\\d.]+))?\\s*(?:lbs?)?$`, 'i');
  const items = [];
  for (const p of parts) {
    const m = one.exec(p.trim());
    if (!m) return null;
    items.push({ name: m[1].trim(), sets: Number(m[2]), reps: Number(m[3]), weight: wNum(m[4] ?? m[5]) });
  }
  return build(items);
}
