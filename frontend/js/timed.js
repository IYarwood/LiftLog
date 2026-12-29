// Timed sets: pure helpers (browser ES module, no dependencies; also imported
// by backend/test/timed-client.test.js).
//
// An exercise "tracks" a list of set fields (same table as the server's
// backend/src/validation/tracking.js):
//   reps_weight  reps + lb   (the default)
//   time         time
//   time_weight  time + lb   (the weight is optional)
//   cardio       time + distance + incline (time required, the others
//                optional). Pace is never typed: it is time / distance. The
//                distance unit is per exercise (UNITS: mi, km, or m with pace
//                per 500 m for the rower).
//
// Times travel as whole SECONDS (a number). In the app's state a set's
// `duration` is either a number of seconds (from the server / a save) or the
// text in its TIME box ("0:30") while it is being typed; parseDuration() reads
// both.

export const TRACKING = {
  reps_weight: { fields: ['reps', 'weight'], label: 'reps + lb', tag: '' },
  time: { fields: ['duration'], label: 'time', tag: 'time' },
  time_weight: { fields: ['duration', 'weight'], label: 'time + lb', tag: 'time + lb' },
  cardio: { fields: ['duration', 'distance', 'incline'], label: 'cardio', tag: 'cardio' },
};
export const TRACKS = Object.keys(TRACKING);
export const DEFAULT_TRACKS = 'reps_weight';
export const tracksOf = (t) => (TRACKING[t] ? t : DEFAULT_TRACKS);
export const fieldsOf = (t) => TRACKING[tracksOf(t)].fields;
export const isTimed = (t) => fieldsOf(t).includes('duration');
export const hasWeight = (t) => fieldsOf(t).includes('weight');
export const isCardio = (t) => tracksOf(t) === 'cardio';

// 0 .. 9:59:59, whole seconds (sets.duration_sec). Five digits in the box.
export const MAX_DURATION = 35999;
export const MAX_TIME_DIGITS = 5;

// ─── The TIME box (option A: digits fill from the right, like a microwave) ──
// iPhone number pads have no ":" key, so the box takes digits only and shows
// them as a time as you type: 3 → 0:03, 3 0 → 0:30, 1 3 0 → 1:30, 1 3 0 0 →
// 13:00, 5 digits → h:mm:ss. Seconds/minutes over 59 are allowed while typing
// ("90" shows 0:90) and are rolled over when you leave the box (→ 1:30).

// The digits of what was typed: leading zeros dropped, at most 5 (more typing
// is ignored, like a microwave that's full).
export function timeDigits(raw) {
  return String(raw ?? '')
    .replace(/\D/g, '')
    .replace(/^0+/, '')
    .slice(0, MAX_TIME_DIGITS);
}
// Digits as the box shows them: '' | "0:03" | "1:30" | "13:00" | "1:30:00".
export function fmtTimeDigits(digits) {
  if (!digits) return '';
  const d = digits.padStart(3, '0');
  const ss = d.slice(-2),
    rest = d.slice(0, -2);
  if (rest.length <= 2) return `${Number(rest)}:${ss}`;
  return `${Number(rest.slice(0, -2))}:${rest.slice(-2)}:${ss}`;
}
// What the box should show after a keystroke.
export const timeInputText = (raw) => fmtTimeDigits(timeDigits(raw));

// Seconds -> "0:30", "1:05", "12:00", "1:02:03". null/'' -> ''.
export function fmtSecs(sec) {
  if (sec === null || sec === undefined || sec === '' || !Number.isFinite(Number(sec))) return '';
  const t = Math.max(0, Math.round(Number(sec)));
  const h = Math.floor(t / 3600),
    m = Math.floor((t % 3600) / 60),
    s = t % 60;
  const p = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${p(m)}:${p(s)}` : `${m}:${p(s)}`;
}

// A duration value -> seconds: null if blank, NaN if it isn't a time.
//   number           seconds as they are (server / saved values)
//   "0:30", "1:90"   m:ss (or h:mm:ss); parts may be over 59 (typed digits)
//   "30", "130"      what the TIME box would show for those digits: the
//                    last two are seconds, the two before minutes (so "130"
//                    is 1:30 = 90 s, and "90" is 0:90 = 90 s)
export function parseDuration(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === 'number') return Number.isFinite(val) ? val : NaN;
  const t = String(val).trim();
  if (!t) return null;
  if (/^\d+(:\d+){1,2}$/.test(t)) {
    const parts = t.split(':').map(Number);
    return parts.reduce((a, n) => a * 60 + n, 0);
  }
  if (/^\d+$/.test(t)) {
    const d = t.replace(/^0+/, '') || '0';
    const s = Number(d.slice(-2)),
      m = Number(d.slice(-4, -2) || 0),
      h = Number(d.slice(0, -4) || 0);
    return h * 3600 + m * 60 + s;
  }
  return NaN;
}
// Leaving the box: "0:90" -> "1:30". Blank stays blank; anything that isn't a
// time is left as typed (it shows red).
export function normalizeTimeText(val) {
  const s = parseDuration(val);
  if (s === null) return '';
  return Number.isFinite(s) ? fmtSecs(s) : String(val);
}

export const TIME_FORMAT_MSG = 'Type a time like 0:30.';
export const TIME_MAX_MSG = `Time must be at most ${fmtSecs(MAX_DURATION)}.`;
// '' if OK (blank is OK: "not entered yet"), else a message.
export function durationError(val) {
  const s = parseDuration(val);
  if (s === null) return '';
  if (!Number.isInteger(s) || s < 0) return TIME_FORMAT_MSG;
  return s <= MAX_DURATION ? '' : TIME_MAX_MSG;
}

// ─── Plan targets: the time stepper ──────────────────────────────────────────
// ±5 s up to 1:00, then ±15 s; it snaps onto that grid (0:42 + → 0:45).
export const PLAN_DURATION = [1, MAX_DURATION];
export const DEFAULT_DURATION = 30;
export function stepDuration(val, dir) {
  const v = parseDuration(val);
  const base = Number.isFinite(v) && v !== null ? Math.round(v) : DEFAULT_DURATION;
  let n;
  if (dir > 0) n = base < 60 ? Math.floor(base / 5) * 5 + 5 : Math.floor(base / 15) * 15 + 15;
  else if (base <= 60) n = Math.ceil(base / 5) * 5 - 5;
  else n = Math.max(60, Math.ceil(base / 15) * 15 - 15);
  return Math.min(PLAN_DURATION[1], Math.max(5, n));
}
// '' if a plan's target time is OK, else a message.
export function targetDurationError(val) {
  const s = parseDuration(val);
  return Number.isInteger(s) && s >= PLAN_DURATION[0] && s <= PLAN_DURATION[1]
    ? ''
    : `Time: 0:01–${fmtSecs(PLAN_DURATION[1])}.`;
}

// ─── New exercises: a starting type from the name ────────────────────────────
// Names with plank / hold / hang / wall sit / carry (or a farmer's walk) start
// as "time" when created; you can change it on the exercises page. Whole
// words only: "Hanging Leg Raise" is not a hang, "Plank Jacks" is (change it).
// Machines and runs (treadmill, elliptical, bike, rower, stairs, run, ...)
// start as cardio, in the cardio group; a rower / erg / swim in metres.
const GUESS = /\b(planks?|holds?|hangs?|wall[ -]?sits?|carry|carries|farmer'?s? walks?)\b/i;
// A word starts at a word boundary and must not run on into more letters
// ("Treadmill2", "Rower-B" match; "Ergonomic", "Spinal", "Runway" don't).
const CARDIO_GUESS =
  /\b(treadmill|elliptical|cross ?trainer|bike|cycling|cycle|spin|rower|rowing|erg|ski ?erg|stair ?(?:master|climber|mill)s?|stairs|step ?mill|run|running|jog|jogging|sprints?|swim|swimming|hike|hiking|airdyne|cardio)(?![a-z])/i;
const METRE_GUESS = /\b(rower|rowing|erg|ski ?erg|swim|swimming)(?![a-z])/i;
export function guessTracks(name) {
  const n = String(name || '');
  if (GUESS.test(n)) return 'time';
  return CARDIO_GUESS.test(n) ? 'cardio' : DEFAULT_TRACKS;
}
// The word that made it a time ("hold") or cardio ("treadmill"), for the note under the button.
export function guessWord(name) {
  const n = String(name || '');
  const m = GUESS.exec(n) || CARDIO_GUESS.exec(n);
  return m ? m[1].toLowerCase() : '';
}
// A new cardio exercise's distance unit from its name: metres for a rower.
export function guessUnit(name) {
  return METRE_GUESS.test(String(name || '')) ? 'm' : DEFAULT_UNIT;
}

// ─── Cardio: units, distance, pace ───────────────────────────────────────────
// Distance is stored in the exercise's own unit. Pace (time / distance) is
// shown per mile, per km, or per 500 m; "best pace" only counts intervals of
// at least a mile (minPace, in the unit; 500 m for metres).
export const UNITS = {
  mi: { label: 'mi', long: 'miles', pace: '/mi', per: 1, minPace: 1, toMi: 1, dp: 2 },
  km: { label: 'km', long: 'km', pace: '/km', per: 1, minPace: 1.609344, toMi: 1 / 1.609344, dp: 2 },
  m: { label: 'm', long: 'metres', pace: '/500m', per: 500, minPace: 500, toMi: 1 / 1609.344, dp: 0 },
};
export const UNIT_KEYS = Object.keys(UNITS);
export const DEFAULT_UNIT = 'mi';
export const unitOf = (u) => (UNITS[u] ? u : DEFAULT_UNIT);
export const MAX_DISTANCE = 99999.99;
export const MAX_INCLINE = 40;

// Library list from GET /api/exercises?groups=1 -> Map(lower name -> unit), cardio only.
export function unitsFrom(list) {
  const m = new Map();
  for (const item of Array.isArray(list) ? list : []) {
    if (item && typeof item === 'object' && typeof item.name === 'string' && isCardio(item.tracks)) {
      m.set(item.name.trim().toLowerCase(), unitOf(item.unit));
    }
  }
  return m;
}

const numOrNull = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(String(v).trim().replace(',', '.'));
  return Number.isFinite(n) ? n : null;
};
// 1.42 -> "1.42", 1.5 -> "1.5", 4000 (m) -> "4,000".
export function fmtDistance(d, unit) {
  const n = numOrNull(d);
  if (n === null) return '';
  const u = UNITS[unitOf(unit)];
  const r = Math.round(n * 10 ** u.dp) / 10 ** u.dp;
  return u.dp === 0 ? r.toLocaleString('en-US') : String(r);
}
// "1.42 mi", "4,000 m"
export const fmtDistUnit = (d, unit) =>
  numOrNull(d) > 0 ? `${fmtDistance(d, unit)} ${UNITS[unitOf(unit)].label}` : '';
// Pace in seconds per unit (per 500 m for metres), or null without a distance.
export function paceSecs(duration, distance, unit) {
  const d = parseDuration(duration),
    x = numOrNull(distance);
  if (!(d > 0) || !(x > 0)) return null;
  return (d / x) * UNITS[unitOf(unit)].per;
}
// "17:39/mi", "2:30/500m"; '' without a distance. `bare`: no unit ("17:39").
export function fmtPace(secs, unit, bare = false) {
  if (!(secs > 0) || !Number.isFinite(secs)) return '';
  return fmtSecs(Math.round(secs)) + (bare ? '' : UNITS[unitOf(unit)].pace);
}
// "12%" / "8.5%"; '' when blank.
export function fmtIncline(v) {
  const n = numOrNull(v);
  return n === null ? '' : `${Math.round(n * 10) / 10}%`;
}
// A distance in miles (weekly totals across units).
export const toMiles = (d, unit) => (numOrNull(d) || 0) * UNITS[unitOf(unit)].toMi;

// One logged interval: "20:00 · 1.17 mi · 8%" (parts that were logged).
export function fmtCardioSet(set, unit) {
  const d = parseDuration(set && set.duration);
  if (!(d > 0)) return '—';
  return [fmtSecs(d), fmtDistUnit(set.distance, unit), fmtIncline(set.incline)].filter(Boolean).join(' · ');
}

// Intervals with a time (the only ones that count): [{ d, x, inc }].
const cardioRows = (sets) =>
  (sets || [])
    .map((s) => ({ d: parseDuration(s && s.duration), x: numOrNull(s && s.distance), inc: numOrNull(s && s.incline) }))
    .filter((s) => s.d > 0);
// Totals of one exercise's intervals: total time, total distance, average
// pace (time / distance over the intervals that have a distance; null if
// none), highest incline. null if nothing has a time.
export function cardioTotals(sets, unit) {
  const rows = cardioRows(sets);
  if (!rows.length) return null;
  const withX = rows.filter((r) => r.x > 0);
  const dist = withX.reduce((a, r) => a + r.x, 0);
  const tWithX = withX.reduce((a, r) => a + r.d, 0);
  const incs = rows.map((r) => r.inc).filter((v) => v !== null);
  return {
    time: rows.reduce((a, r) => a + r.d, 0),
    distance: dist > 0 ? Math.round(dist * 100) / 100 : null,
    pace: dist > 0 ? (tWithX / dist) * UNITS[unitOf(unit)].per : null,
    incline: incs.length ? Math.max(...incs) : null,
  };
}
// All-time stats (my history): longest time, farthest distance, best pace
// (fastest interval of at least a mile / 500 m; null if none qualifies).
// Sets of other kinds (no time) are ignored. null if nothing has a time.
export function cardioStats(sets, unit) {
  const rows = cardioRows(sets);
  if (!rows.length) return null;
  const u = UNITS[unitOf(unit)];
  const paces = rows.filter((r) => r.x >= u.minPace).map((r) => (r.d / r.x) * u.per);
  const xs = rows.map((r) => r.x).filter((x) => x > 0);
  return {
    longest: Math.max(...rows.map((r) => r.d)),
    farthest: xs.length ? Math.max(...xs) : null,
    bestPace: paces.length ? Math.min(...paces) : null,
  };
}
// PRs of this workout's intervals against EARLIER ones (same rule as lifts:
// a first time has nothing to beat). Returns { longest, farthest, pace }:
// the index of the interval that set each record, or -1. Pace only counts
// intervals of at least a mile / 500 m, on both sides.
export function cardioPrs(sets, prior, unit) {
  const none = { longest: -1, farthest: -1, pace: -1 };
  const earlier = cardioRows(prior);
  if (!earlier.length) return none;
  const u = UNITS[unitOf(unit)];
  const best = cardioStats(prior, unit);
  const rows = (sets || []).map((s) => ({ d: parseDuration(s && s.duration), x: numOrNull(s && s.distance) }));
  const out = { ...none };
  rows.forEach((r, i) => {
    if (!(r.d > 0)) return;
    if (r.d > best.longest && (out.longest < 0 || r.d > rows[out.longest].d)) out.longest = i;
    if (r.x > 0 && r.x > (best.farthest || 0) && (out.farthest < 0 || r.x > rows[out.farthest].x)) out.farthest = i;
    if (r.x >= u.minPace) {
      const p = (r.d / r.x) * u.per;
      const cur = out.pace >= 0 ? (rows[out.pace].d / rows[out.pace].x) * u.per : Infinity;
      if ((best.bestPace === null || p < best.bestPace) && p < cur) out.pace = i;
    }
  });
  // A best pace with no earlier qualifying interval is a first, not a record.
  if (best.bestPace === null) out.pace = -1;
  return out;
}

// Library list from GET /api/exercises?groups=1 -> Map(lower name -> tracks).
export function tracksFrom(list) {
  const m = new Map();
  for (const item of Array.isArray(list) ? list : []) {
    if (item && typeof item === 'object' && typeof item.name === 'string') {
      m.set(item.name.trim().toLowerCase(), tracksOf(item.tracks));
    }
  }
  return m;
}

// ─── Showing a logged timed set ──────────────────────────────────────────────
const num = (v) => {
  const n = Number(v);
  return v === null || v === undefined || v === '' || !Number.isFinite(n) ? 0 : n;
};
// "0:30 × 10" (time + lb with a weight), "0:30" (no weight / time only).
export function fmtTimedSet(set) {
  const d = parseDuration(set && set.duration);
  if (!(d > 0)) return '—';
  const w = num(set.weight);
  return w > 0 ? `${fmtSecs(d)} × ${Math.round(w * 100) / 100}` : fmtSecs(d);
}

// ─── Stats + PRs ─────────────────────────────────────────────────────────────
// `sets`: logged sets of one exercise ({ duration, weight }); only timed ones
// (a time > 0) count, so old reps-logged history of the same name is ignored.
//   longest: the longest time ever; avg: the mean time (rounded);
//   at: the longest time at `atWeight` lb or heavier (null when no weight).
export function timedStats(sets, atWeight = null) {
  const timed = (sets || []).map((s) => ({ d: parseDuration(s.duration), w: num(s.weight) })).filter((s) => s.d > 0);
  if (!timed.length) return null;
  const ds = timed.map((s) => s.d);
  const heavy = atWeight > 0 ? timed.filter((s) => s.w >= atWeight).map((s) => s.d) : [];
  return {
    longest: Math.max(...ds),
    avg: Math.round(ds.reduce((a, b) => a + b, 0) / ds.length),
    at: heavy.length ? Math.max(...heavy) : null,
    total: ds.reduce((a, b) => a + b, 0),
  };
}

// PR rule: a set is a personal record when it beats every EARLIER time at the
// same weight or heavier (the time version of "heaviest ever"). An exercise
// done (timed) for the first time has no PR: there is nothing to beat.
// Returns the index of this workout's PR set (the longest that qualifies,
// heavier on a tie, first on a full tie), or -1.
export function timedPrIndex(sets, prior) {
  const earlier = (prior || []).map((s) => ({ d: parseDuration(s.duration), w: num(s.weight) })).filter((s) => s.d > 0);
  if (!earlier.length) return -1;
  let idx = -1;
  (sets || []).forEach((s, i) => {
    const d = parseDuration(s.duration),
      w = num(s.weight);
    if (!(d > 0)) return;
    const best = Math.max(0, ...earlier.filter((p) => p.w >= w).map((p) => p.d));
    if (!(d > best)) return;
    if (idx === -1) {
      idx = i;
      return;
    }
    const b = sets[idx],
      bd = parseDuration(b.duration),
      bw = num(b.weight);
    if (d > bd || (d === bd && w > bw)) idx = i;
  });
  return idx;
}

// ─── The optional start/stop timer ───────────────────────────────────────────
// It stores WHEN it started, never a running count, so a locked phone, a
// background tab or a reload still shows the true time.
export function timerElapsed(startedAt, now = Date.now()) {
  const t = Number(startedAt);
  if (!Number.isFinite(t)) return 0;
  return Math.max(0, Math.floor((now - t) / 1000));
}
// What the running row shows: the count, how far along the target (0–100, or
// null without a target), and how far past it.
export function timerView(elapsed, target) {
  const tgt = Number(target) > 0 ? Number(target) : null;
  return {
    text: fmtSecs(elapsed),
    pct: tgt ? Math.min(100, Math.round((elapsed / tgt) * 1000) / 10) : null,
    over: !!tgt && elapsed > tgt,
    past: tgt && elapsed > tgt ? fmtSecs(elapsed - tgt) : '',
  };
}
// Saved per device so it survives a reload. { sessionId, setId, startedAt }.
const TIMER_KEY = 'liftlog.timer';
export function loadTimer(storage) {
  try {
    const t = JSON.parse((storage && storage.getItem(TIMER_KEY)) || 'null');
    if (t && typeof t.sessionId === 'string' && typeof t.setId === 'string' && Number.isFinite(t.startedAt)) return t;
  } catch {
    /* bad JSON / blocked storage */
  }
  return null;
}
export function saveTimer(storage, t) {
  try {
    if (storage) storage.setItem(TIMER_KEY, JSON.stringify(t));
  } catch {
    /* ignore */
  }
}
export function clearTimer(storage) {
  try {
    if (storage) storage.removeItem(TIMER_KEY);
  } catch {
    /* ignore */
  }
}
