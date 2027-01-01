// Planned workouts + routines: pure helpers (browser ES module; also imported
// by backend/test/plans-client.test.js).
// Limits match the server (backend/src/validation/plan.js).
import { setFieldNumber } from './setFields.js?v=dev';
import { normalizeGroups, supersetUnits } from './supersets.js?v=dev';
import {
  isTimed,
  isCardio,
  hasWeight,
  parseDuration,
  fmtSecs,
  guessTracks,
  guessUnit,
  unitOf,
  UNITS,
  fmtDistUnit,
  fmtIncline,
  MAX_DISTANCE,
  MAX_INCLINE,
  PLAN_DURATION,
} from './timed.js?v=dev';
import { subsLine } from './substitutes.js?v=dev';
import { splitDropWords, planDropsFor, fmtPlanDrops, dropsOnText, dropsOf, canDrop } from './drops.js?v=dev';

export const PLAN_LIMITS = { sets: [1, 20], reps: [1, 100] };
export const DEFAULT_TARGET = { sets: 3, reps: 8 };
// A timed exercise's target time: js/timed.js (PLAN_DURATION, stepDuration).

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
// `tracks` (js/timed.js): a timed exercise saves { duration } (seconds) and,
// for time + lb, { weight } too — blank weight stays empty (it's optional).
// A timed set needs a time > 0: 10 lb held for no time is not a set.
// `cardio`: { duration, distance, incline }; each blank one takes the planned
// row's target (a typed distance is always the one used), a time is required.
export function setSaveValues(s, carry = null, tracks = 'reps_weight') {
  if (isCardio(tracks)) return cardioSaveValues(s);
  if (isTimed(tracks)) return timedSaveValues(s, carry, tracks);
  let reps = setFieldNumber(s.reps);
  let weight = setFieldNumber(s.weight);
  if (s.targetReps != null) reps = reps ?? s.targetReps;
  if (weight === null && carry > 0 && reps > 0) weight = carry;
  if (s.targetReps != null) weight = weight ?? s.targetWeight ?? null;
  reps = reps ?? 0;
  weight = Math.round((weight ?? 0) * 100) / 100; // what NUMERIC(6,2) stores
  return reps > 0 || weight > 0 ? { reps, weight } : null;
}
function cardioSaveValues(s) {
  let d = parseDuration(s.duration);
  if (s.targetDuration != null) d = d ?? s.targetDuration;
  if (!(d > 0)) return null;
  const x = setFieldNumber(s.distance) ?? s.targetDistance ?? null;
  const inc = setFieldNumber(s.incline) ?? s.targetIncline ?? null;
  return {
    duration: d,
    distance: x === null ? null : Math.round(x * 100) / 100,
    incline: inc === null ? null : Math.round(inc * 10) / 10,
  };
}
// A timed planned row may have a target weight but no target time (an older
// reps plan for an exercise that now tracks time): the weight still counts.
function timedSaveValues(s, carry, tracks) {
  const planned = s.targetDuration != null || s.targetWeight != null;
  let d = parseDuration(s.duration);
  if (s.targetDuration != null) d = d ?? s.targetDuration;
  if (!(d > 0)) return null;
  if (!hasWeight(tracks)) return { duration: d };
  let w = setFieldNumber(s.weight);
  if (w === null && carry > 0) w = carry;
  if (planned) w = w ?? s.targetWeight ?? null;
  return { duration: d, weight: w === null ? null : Math.round(w * 100) / 100 };
}

// Does a (live) workout hold anything worth finishing: a set with reps or
// weight, typed or saved, once unfilled planned rows are dropped? Same rule as
// the server's 409 empty_workout on PATCH /finish.
export function hasLoggedSet(session) {
  return (finishedCopy(session).exercises || []).some((ex) =>
    (ex.sets || []).some(
      (st) => setFieldNumber(st.reps) > 0 || setFieldNumber(st.weight) > 0 || parseDuration(st.duration) > 0,
    ),
  );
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
//     Timed exercises: the same with time/weight; an unsaved row with no
//     time is dropped whatever its weight. Cardio: an unsaved planned row
//     with anything typed takes each blank field from its target; a row with
//     no time is dropped.
//  3. a superset left with one exercise by that is no longer a superset.
export function finishedCopy(session) {
  const exercises = (session.exercises || []).flatMap((ex) => {
    const before = ex.sets || [];
    const timed = isTimed(ex.tracks);
    const sets = before
      .map((st) => {
        if (st.savedAt) return st;
        // An untouched planned set whose drop has reps (a time) typed is done
        // as planned (the server's finish step 1e): it takes its targets.
        if (
          !isCardio(ex.tracks) &&
          dropsOf(st).some((d) => (timed ? parseDuration(d.duration) > 0 : setFieldNumber(d.reps) > 0))
        ) {
          if (timed && st.targetDuration != null && !(parseDuration(st.duration) > 0)) {
            return { ...st, duration: st.targetDuration, weight: setFieldNumber(st.weight) ?? st.targetWeight ?? null };
          }
          if (!timed && st.targetReps != null && !(setFieldNumber(st.reps) > 0) && !(setFieldNumber(st.weight) > 0)) {
            return { ...st, reps: st.targetReps, weight: setFieldNumber(st.weight) ?? st.targetWeight ?? 0 };
          }
        }
        const w = setFieldNumber(st.weight);
        if (isCardio(ex.tracks)) {
          const d = parseDuration(st.duration),
            x = setFieldNumber(st.distance),
            inc = setFieldNumber(st.incline);
          if (st.targetDuration == null || (d === null && x === null && inc === null)) return st;
          return {
            ...st,
            duration: d ?? st.targetDuration,
            distance: x ?? st.targetDistance ?? null,
            incline: inc ?? st.targetIncline ?? null,
          };
        }
        if (st.targetDuration != null) {
          const d = parseDuration(st.duration);
          if ((d === null) === (w === null)) return st;
          return { ...st, duration: d ?? st.targetDuration, weight: w ?? st.targetWeight ?? null };
        }
        if (st.targetReps == null) return st;
        const r = setFieldNumber(st.reps);
        if ((r === null) === (w === null)) return st;
        return { ...st, reps: r ?? st.targetReps, weight: w ?? st.targetWeight ?? 0 };
      })
      .filter(
        (st) =>
          st.savedAt ||
          setFieldNumber(st.reps) > 0 ||
          parseDuration(st.duration) > 0 ||
          (!timed && setFieldNumber(st.weight) > 0),
      )
      .map((st) => (dropsOf(st).length ? { ...st, drops: finishedDrops(st.drops, timed) } : st));
    return before.length && !sets.length ? [] : [{ ...ex, sets }];
  });
  normalizeGroups(exercises, () => null);
  for (const ex of exercises) if (ex.supersetId == null) delete ex.supersetId;
  return { ...session, exercises };
}

// A kept set's drops, as the server finishes them: an unsaved drop with reps
// (a time) typed and no weight takes its target weight; one with no reps
// (time) is dropped, saved ones stay. (Planned drop reps fill like a set's.)
function finishedDrops(drops, timed) {
  const out = drops.map((d) => {
    if (d.savedAt) return d;
    const w = setFieldNumber(d.weight);
    if (timed) {
      const t = parseDuration(d.duration);
      if (t === null && w !== null && d.targetDuration != null) return { ...d, duration: d.targetDuration };
      return t > 0 && w === null && d.targetWeight != null ? { ...d, weight: d.targetWeight } : d;
    }
    const r = setFieldNumber(d.reps);
    if (r === null && w !== null && d.targetReps != null) return { ...d, reps: d.targetReps };
    return r > 0 && w === null && d.targetWeight != null ? { ...d, weight: d.targetWeight } : d;
  });
  const kept = out.filter((d) => d.savedAt || (timed ? parseDuration(d.duration) > 0 : setFieldNumber(d.reps) > 0));
  return kept.length ? kept : undefined;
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

// One exercise's target (reps, or a timed one's "0:30"); '—' when it has
// neither (an older reps plan for an exercise that now tracks time).
const noTarget = (ex) => (ex.duration == null || ex.duration === '') && (ex.reps == null || ex.reps === '');
const targetPart = (ex) =>
  ex.duration != null && ex.duration !== '' ? fmtSecs(parseDuration(ex.duration)) : noTarget(ex) ? '—' : ex.reps;
// A cardio interval target: "20:00 · 1.5 mi · 8%".
// A 0% incline is left out (it's the default: nothing to say).
export function fmtInterval(iv, unit) {
  return [
    fmtSecs(parseDuration(iv.duration)),
    fmtDistUnit(iv.distance, unit),
    Number(iv.incline) > 0 ? fmtIncline(iv.incline) : '',
  ]
    .filter(Boolean)
    .join(' · ');
}
// A cardio plan exercise's intervals: "30:00 · 2 mi · 12%", or joined with
// " → " ("5:00 → 20:00 · 8%"); the same interval N times: "3 × 5:00 · 0.5 mi".
export function fmtIntervals(intervals, unit) {
  const parts = (intervals || []).map((iv) => fmtInterval(iv, unit));
  if (!parts.length) return '—';
  if (parts.length > 1 && parts.every((p) => p === parts[0])) return `${parts.length} × ${parts[0]}`;
  return parts.join(' → ');
}
// "4 × 8" plus " @ 225 lb" when a target weight is set; timed "3 × 0:30 @ 10 lb";
// no target: "3 sets"; cardio: its intervals (fmtIntervals).
export function fmtTarget(ex) {
  if (Array.isArray(ex.intervals)) return fmtIntervals(ex.intervals, ex.unit);
  const w = ex.weight != null && ex.weight !== '' ? ` @ ${Number(ex.weight)} lb` : '';
  return noTarget(ex) ? `${plural(Number(ex.sets), 'set')}${w}` : `${ex.sets} × ${targetPart(ex)}${w}`;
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
  return items
    .map((e) =>
      !e
        ? '—'
        : Array.isArray(e.intervals)
          ? e.intervals.length
            ? fmtInterval(e.intervals[0], e.unit)
            : '—'
          : e.distance != null || e.incline != null
            ? fmtInterval(e, e.unit)
            : `${targetPart(e)}${e.weight != null && e.weight !== '' ? ` @ ${Number(e.weight)}` : ''}${dropsOf(e).length ? ' ' + fmtPlanDrops(e.drops, e.duration != null && e.duration !== '') : ''}`,
    )
    .join(' + ');
}
// A plan's superset as one line: "4 × 8 @ 135 + 8" (rounds × each part).
// Rounds differ (old data only; the editor keeps one rounds count): each
// exercise's own target, joined.
export function fmtSupersetTarget(exs) {
  const sets = exs.map((e) => String(e.sets));
  if (!sets.every((x) => x === sets[0])) return exs.map(fmtTarget).join(' + ');
  return `${sets[0]} × ${supersetParts(exs)}`;
}

// Plan lines for a card: [{ name, target, superset: bool, subs? }] — one per
// superset (names joined with " + ") or exercise. Plan exercises carry
// `superset` (the server's group number). `subs`: the quiet "or Dumbbell
// Press, Smith Machine Bench" line (a superset's: every member's), when any.
export function planLines(exercises) {
  return supersetUnits(exercises || [], 'superset').map((u) => {
    const subs = subsLine(u.exercises.flatMap((e) => e.substitutes || []));
    return u.group
      ? {
          name: u.exercises.map((e) => e.name).join(' + '),
          target: fmtSupersetTarget(u.exercises),
          superset: true,
          ...(subs ? { subs } : {}),
        }
      : {
          name: u.exercises[0].name,
          target: fmtTarget(u.exercises[0]),
          superset: false,
          ...planDropsLine(u.exercises[0]),
          ...(subs ? { subs } : {}),
        };
  });
}
// A plan exercise's drops for its line: { drops: "↓ 4 @ 135 ↓ 4 @ 115",
// dropsWhere: "on every set" (only when not the default last set) }, or {}.
export function planDropsLine(e) {
  if (!dropsOf(e).length) return {};
  return {
    drops: fmtPlanDrops(e.drops, e.duration != null && e.duration !== ''),
    ...(e.dropsOn === 'every' ? { dropsWhere: 'on every set' } : {}),
  };
}
// The add button's echo of a parsed line's drops: " ↓ 4 @ 135 on the last set".
export function parsedDropsText(exercises) {
  return exercises
    .filter((e) => dropsOf(e).length)
    .map(
      (e) =>
        ` ${fmtPlanDrops(e.drops, e.duration != null)} ${e.dropsOn === 'every' ? 'on every set' : 'on the last set'}${exercises.length > 1 ? ` (${e.name})` : ''}`,
    )
    .join(';');
}

// Library lookup that forgives case, punctuation and a plural "s":
// "pushups" / "Push ups" -> "Push-Up".
const looseKey = (n) =>
  String(n)
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .replace(/s$/, '');
export function matchExerciseName(name, library = []) {
  const k = looseKey(name);
  return library.find((x) => looseKey(x) === k) || String(name).trim().replace(/\s+/g, ' ');
}

// A typed plan line -> { exercises: [{ name, sets, reps, weight }], superset }
// or null if it isn't one. Understands:
//   "Squat 5x5", "Bench Press 4 × 8 @ 135", "Row 3x10 135lb"
//   "Dips + Push-Up 3 × 10 + 10"  (one rounds count, reps for each; "@ 25 + 0")
//   "Dips 3x10 + Pushups 3x10"    (each with its own sets x reps)
//   times: "Plank 3x30s @ 10", "Plank 3x0:30", "Plank 3x1:00 @ 10 + Crunch 3x20"
//     and "Plank 3x30" when Plank tracks time (a bare number is seconds then).
// A timed exercise comes back as { name, sets, reps: null, duration (s),
// weight, tracks }. `tracksFor(name)` is the library's type for a name
// (undefined if it isn't in the library: then the type a new exercise would
// start with, js/timed.js guessTracks).
// Names are matched to `library` loosely (matchExerciseName). 2+ exercises =
// a superset. Limits are the plan limits (sets 1–20, reps 1–100, time 0:01–9:59:59).
const X = '\\s*[x×*]\\s*';
// One target: reps, seconds ("30s", "30 sec") or a clock time ("0:30", "1:00:00").
const T = '\\d+(?::\\d{1,2}){0,2}(?:\\s*(?:s|secs?)\\b)?';
const W_RE = '(?:\\s*@\\s*([\\d.]+(?:\\s*\\+\\s*(?:[\\d.]+|bw))*)|\\s+([\\d.]+))?\\s*(?:lbs?)?';
// Drop sets: "Bench 3x8 @ 160 drop 4 @ 135" (repeat "drop" for more; a bare
// "drop" = one drop ~15% lighter with the reps left blank; "every set" /
// "each" at the end = on every set, else the last set; "+ drop" works too
// unless the library has an exercise called Drop). In a superset line a
// drop belongs to the exercise before it. Drops come back on the exercise as
// drops: [{ reps|duration, weight }] and dropsOn: 'last'|'every'. Only for an
// exercise that logs a weight (reps + lb, time + lb): a drop on a time-only
// or cardio exercise makes the line not understood (null).
export function parsePlanLine(text, library = [], tracksFor = () => undefined, unitFor = () => undefined) {
  return parseWithDrops(text, library, tracksFor, unitFor).result;
}
// Why a line with "drop" in it wasn't understood, in a few words ('' when
// it was, or when the drops aren't the problem): "max 3 drops per set", or
// "drops need a weight" (time-only and cardio have none).
export function dropLineProblem(text, library = [], tracksFor = () => undefined, unitFor = () => undefined) {
  return parseWithDrops(text, library, tracksFor, unitFor).problem || '';
}
function parseWithDrops(text, library, tracksFor, unitFor) {
  const hasWord = /drop/i.test(String(text || ''));
  const dw = hasWord ? splitDropWords(text, library) : null;
  if (hasWord && !dw) return { result: null };
  if (dw && dw.tooMany) return { result: null, problem: 'max 3 drops per set' };
  if (!dw || !dw.any) return { result: parseLine(text, library, tracksFor, unitFor) };
  const r = parseLine(dw.text, library, tracksFor, unitFor);
  if (!r) return { result: null };
  const per =
    dw.drops.length === r.exercises.length
      ? dw.drops
      : r.exercises.map((_, i) => (i === r.exercises.length - 1 ? dw.drops.flat() : []));
  for (let i = 0; i < r.exercises.length; i++) {
    const e = r.exercises[i];
    if (!per[i] || !per[i].length) continue;
    if (e.intervals || !canDrop(e.duration != null ? e.tracks || 'time_weight' : 'reps_weight')) {
      return { result: null, problem: 'drops need a weight (reps + lb or time + lb)' };
    }
    const drops = planDropsFor(e, per[i]);
    if (!drops) return { result: null };
    if (drops.length > 3) return { result: null, problem: 'max 3 drops per set' };
    e.drops = drops;
    e.dropsOn = dw.every ? 'every' : 'last';
  }
  return { result: r };
}
function parseLine(text, library = [], tracksFor = () => undefined, unitFor = () => undefined) {
  const t = String(text || '')
    .trim()
    .replace(/\s+/g, ' ');
  if (!t) return null;
  const cardio = parseCardioLine(t, library, tracksFor, unitFor);
  if (cardio !== undefined) return cardio;
  const okSets = (n) => n >= PLAN_LIMITS.sets[0] && n <= PLAN_LIMITS.sets[1];
  const okReps = (n) => n >= PLAN_LIMITS.reps[0] && n <= PLAN_LIMITS.reps[1];
  const okTime = (n) => Number.isInteger(n) && n >= PLAN_DURATION[0] && n <= PLAN_DURATION[1];
  const wNum = (v) => {
    if (v == null || /^bw$/i.test(v)) return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 && n <= 9999.99 ? n : undefined;
  };
  const build = (items) => {
    if (!items.length || items.length > 10) return null;
    for (const e of items) {
      if (!e.name || e.name.length > 60 || !okSets(e.sets) || e.weight === undefined) return null;
    }
    // A superset has ONE rounds count: different set counts ("Dips 3x10 +
    // Pushups 4x12") take the larger, so the editor, the stored sets and the
    // plan line all agree.
    const rounds = Math.max(...items.map((e) => e.sets));
    const exercises = [];
    for (const e of items) {
      const name = matchExerciseName(e.name, library);
      const lib = tracksFor(name);
      const known = lib !== undefined ? lib : guessTracks(name);
      // "30s" / "0:30" is a time whatever the exercise; a bare number is
      // seconds only for one that tracks time.
      const timed = e.explicitTime || isTimed(known);
      const n = e.explicitTime ? parseDuration(e.target) : Number(e.target);
      if (timed) {
        if (!okTime(n)) return null;
        const tracks =
          isTimed(known) && !(known === 'time' && e.weight != null) ? known : e.weight != null ? 'time_weight' : 'time';
        exercises.push({ name, sets: rounds, reps: null, duration: n, weight: e.weight, tracks });
      } else {
        if (!okReps(n)) return null;
        exercises.push({ name, sets: rounds, reps: n, weight: e.weight });
      }
    }
    const keys = exercises.map((e) => e.name.toLowerCase());
    if (new Set(keys).size !== keys.length) return null;
    return { exercises, superset: exercises.length > 1 };
  };
  // "30s" -> { target: '30', explicitTime: true }; "0:30" likewise; "8" plain.
  const tgt = (raw) => {
    const v = raw.trim();
    const sec = /^(\d+)\s*(?:s|secs?)$/i.exec(v);
    if (sec) return { target: `0:${sec[1]}`, explicitTime: true };
    return v.includes(':') ? { target: v, explicitTime: true } : { target: v, explicitTime: false };
  };
  // A: names joined by "+", one sets count, targets (and weights) joined by "+".
  const a = new RegExp(`^(.+?)\\s+(\\d+)${X}(${T}(?:\\s*\\+\\s*${T})*)${W_RE}$`, 'i').exec(t);
  if (a) {
    const names = a[1].split('+').map((x) => x.trim());
    const targets = a[3].split('+').map(tgt);
    const ws = a[4] ? a[4].split('+').map((x) => x.trim()) : a[5] ? [a[5]] : [];
    // A name holding its own "3x10" means format B ("Dips 3x10 + Pushups 3x10").
    const ownTarget = names.some((n) => new RegExp(`\\d${X}\\d`, 'i').test(n));
    if (
      !ownTarget &&
      names.every(Boolean) &&
      (targets.length === names.length || targets.length === 1) &&
      (ws.length <= 1 || ws.length === names.length)
    ) {
      const r = build(
        names.map((name, i) => ({
          name,
          sets: Number(a[2]),
          ...(targets.length === 1 ? targets[0] : targets[i]),
          weight: wNum(ws.length === 1 ? ws[0] : ws[i]),
        })),
      );
      if (r) return r;
    }
  }
  // B: "Name SxT [@ W] + Name SxT [@ W] + ..."
  const parts = t.split(/\s*\+\s*(?=[^\d\s])/);
  const one = new RegExp(`^(.+?)\\s+(\\d+)${X}(${T})(?:\\s*@\\s*([\\d.]+|bw)|\\s+([\\d.]+))?\\s*(?:lbs?)?$`, 'i');
  const items = [];
  for (const p of parts) {
    const m = one.exec(p.trim());
    if (!m) return null;
    items.push({ name: m[1].trim(), sets: Number(m[2]), ...tgt(m[3]), weight: wNum(m[4] ?? m[5]) });
  }
  return build(items);
}

// ─── Cardio plan lines ───────────────────────────────────────────────────────
// "Treadmill 30:00 @ 12%, 2 mi", "Rower 20:00, 4000m", "Bike 45 min 10 mi",
// "Treadmill 5:00 then 20:00 @ 8%" ("then" starts the next interval; the
// incline carries over unless changed), and supersets with "+": "Treadmill
// 5:00, 0.5 mi + Rower 5:00, 1000m" (one round each), "Treadmill 3x5:00 +
// Rower 3x5:00", or a cardio part next to a lift ("Treadmill 10:00 + Plank
// 3x0:30"). There is no pace or speed: a number with mph (or anything else
// unknown) means it isn't a cardio line. A distance in another unit than the
// exercise's is converted ("5 km" on a treadmill in miles = 3.11 mi).
// Returns undefined when the text isn't a cardio line (the other parsers try
// it), else the parsed line ({ exercises, superset }) or null (cardio-shaped
// but out of limits).
const TIME_TOK = /^(\d+:\d{1,2}(?::\d{1,2})?|\d+\s*(?:min|mins|minutes?)|\d+\s*(?:s|secs?))$/i;
function tokTime(v) {
  const t = v.trim();
  let m = /^(\d+)\s*(?:min|mins|minutes?)$/i.exec(t);
  if (m) return Number(m[1]) * 60;
  m = /^(\d+)\s*(?:s|secs?)$/i.exec(t);
  if (m) return Number(m[1]);
  return parseDuration(t);
}
const UNIT_WORDS = {
  mi: 'mi',
  mile: 'mi',
  miles: 'mi',
  km: 'km',
  k: 'km',
  m: 'm',
  meter: 'm',
  meters: 'm',
  metre: 'm',
  metres: 'm',
};
// One interval's text after its time: distance / incline in any order,
// separated by spaces, commas, "@" or "·". { distance: [n, unit]|null, incline|null } or null.
function intervalParts(rest) {
  let r = ' ' + rest.replace(/[,@·]/g, ' ') + ' ';
  const out = { distance: null, incline: null };
  const take = (re, fn) => {
    const m = re.exec(r);
    if (!m) return true;
    if (fn(m) === false) return false;
    r = r.slice(0, m.index) + ' ' + r.slice(m.index + m[0].length);
    return true;
  };
  // incline: "12%", "12% incline", "incline 12", "12 incline"
  for (const re of [
    /\s(\d*\.?\d+)\s*%(?:\s*incline)?(?=\s)/i,
    /\sincline\s*(\d*\.?\d+)(?=\s)/i,
    /\s(\d*\.?\d+)\s*incline(?=\s)/i,
  ]) {
    if (out.incline !== null) break;
    take(re, (m) => {
      out.incline = Number(m[1]);
    });
  }
  if (
    !take(/\s(\d*\.?\d+|\d{1,3}(?:,\d{3})+)\s*(miles?|mi|km|k|meters?|metres?|m)(?=\s)/i, (m) => {
      out.distance = [Number(m[1].replace(/,/g, '')), UNIT_WORDS[m[2].toLowerCase()]];
    })
  )
    return null;
  return r.trim() ? null : out;
}
function parseCardioPart(p, library, tracksFor, unitFor) {
  // "Name [Nx]time rest [then time rest]..."
  const m =
    /^(.+?)\s+(?:(\d+)\s*[x×*]\s*)?(\d+:\d{1,2}(?::\d{1,2})?|\d+\s*(?:min|mins|minutes?)\b|\d+\s*(?:s|secs?)\b)(.*)$/i.exec(
      p.trim(),
    );
  if (!m) return undefined;
  const name = matchExerciseName(m[1].trim(), library);
  const lib = tracksFor(name);
  const known = lib !== undefined ? lib : guessTracks(name);
  const chunks = (m[4] || '').split(/\s+then\s+/i);
  const first = intervalParts(chunks[0]);
  // Not cardio by name and nothing cardio-only typed: leave it to the other parsers.
  if (!isCardio(known) && !(first && (first.distance || first.incline !== null || chunks.length > 1))) return undefined;
  if (!first) return null;
  const libUnit = unitFor(name);
  const unit = unitOf(libUnit !== undefined ? libUnit : guessUnit(name));
  const conv = (d) => {
    if (!d) return null;
    const v = d[1] === unit ? d[0] : (d[0] * UNITS[d[1]].toMi) / UNITS[unit].toMi;
    return Math.round(v * 100) / 100;
  };
  const intervals = [];
  let incline = null;
  const push = (secs, parts) => {
    if (parts.incline !== null) incline = parts.incline;
    intervals.push({ duration: secs, distance: conv(parts.distance), incline });
  };
  push(tokTime(m[3]), first);
  for (const c of chunks.slice(1)) {
    const mm = /^(\S+(?:\s*(?:min|mins|minutes?|s|secs?)\b)?)(.*)$/i.exec(c.trim());
    if (!mm || !TIME_TOK.test(mm[1].trim())) return null;
    const parts = intervalParts(mm[2] || '');
    if (!parts) return null;
    push(tokTime(mm[1]), parts);
  }
  const times = Number(m[2] || 1);
  if (m[2] && intervals.length > 1) return null; // "3x5:00 then ..." is ambiguous
  const all = m[2] ? Array.from({ length: times }, () => ({ ...intervals[0] })) : intervals;
  if (all.length < PLAN_LIMITS.sets[0] || all.length > PLAN_LIMITS.sets[1]) return null;
  for (const iv of all) {
    if (!(Number.isInteger(iv.duration) && iv.duration >= PLAN_DURATION[0] && iv.duration <= PLAN_DURATION[1]))
      return null;
    if (iv.distance !== null && !(iv.distance > 0 && iv.distance <= MAX_DISTANCE)) return null;
    if (iv.incline !== null && !(iv.incline >= 0 && iv.incline <= MAX_INCLINE)) return null;
  }
  if (!name || name.length > 60) return null;
  return {
    name,
    sets: all.length,
    reps: null,
    duration: all[0].duration,
    weight: null,
    tracks: 'cardio',
    unit,
    intervals: all,
  };
}
function parseCardioLine(t, library, tracksFor, unitFor) {
  // Split on "+" before a name (not inside a number).
  const parts = t.split(/\s*\+\s*(?=[^\d\s])/);
  const items = [];
  let anyCardio = false;
  for (const p of parts) {
    const c = parseCardioPart(p, library, tracksFor, unitFor);
    if (c === null) return null;
    if (c) {
      anyCardio = true;
      items.push(c);
      continue;
    }
    // A lift / timed part next to cardio: the usual "Name SxT [@ W]".
    if (parts.length === 1) return undefined;
    const r = parsePlanLine(p, library, tracksFor, () => undefined);
    if (!r || r.exercises.length !== 1)
      return anyCardio || parts.some((x) => parseCardioPart(x, library, tracksFor, unitFor)) ? null : undefined;
    items.push(r.exercises[0]);
  }
  if (!anyCardio) return undefined;
  const keys = items.map((e) => e.name.toLowerCase());
  if (new Set(keys).size !== keys.length || items.length > 10) return null;
  if (items.length > 1) {
    // One rounds count for a superset: the most intervals / sets; a cardio
    // part with fewer intervals repeats its last one.
    const rounds = Math.max(...items.map((e) => e.sets));
    for (const e of items) {
      if (e.intervals) {
        while (e.intervals.length < rounds) e.intervals.push({ ...e.intervals[e.intervals.length - 1] });
      }
      e.sets = rounds;
    }
  }
  return { exercises: items, superset: items.length > 1 };
}
