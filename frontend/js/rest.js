// Rest timer between sets: pure helpers (browser ES module; also imported by
// backend/test/rest-client.test.js). The UI lives in index.html.
//
// A rest is stored as timestamps, never as a running count, so a locked
// phone, a background tab or a reload still shows the true time:
//   { sessionId, exId, name, setId, startedAt, endsAt, beeped }
// Remaining = endsAt - now. Past endsAt it is overtime, counted UP ("+0:12"),
// with no limit. ±15 moves endsAt; a preset sets endsAt = startedAt + preset.
//
// Where a rest's length comes from (restFor):
//   1. the plan's rest for that exercise, when the workout came from a plan;
//   2. else the exercise's remembered rest (the last preset picked for it);
//   3. else DEFAULT_REST (1:30).
//
// localStorage keys (frozen once shipped: renaming one loses users' data):
//   liftlog.rest       the running rest (above), or absent
//   liftlog.restPrefs  { sound: bool, auto: bool, byExercise: { "<lower name>": secs } }
//   liftlog.restPlan   { sessionId, rests: { "<lower name>": secs } } of the
//                      workout last started from a plan on this phone

export const DEFAULT_REST = 90;
export const PRESETS = [60, 90, 120, 180];
export const STEP = 15;
// A plan's rest, in seconds: same as the server (backend/src/validation/plan.js
// MIN_REST / MAX_REST, and the plan_exercises.rest_seconds CHECK).
export const REST_LIMITS = [5, 600];
// The screen is kept awake while resting, and for this long into overtime
// (a phone left on the bench should not stay lit for an hour).
export const AWAKE_OVER_SECS = 600;

const REST_KEY = 'liftlog.rest';
const PREFS_KEY = 'liftlog.restPrefs';
const PLAN_KEY = 'liftlog.restPlan';

// How an exercise name is looked up in the stored rests (trimmed, lower case).
export const restKey = (name) =>
  String(name || '')
    .trim()
    .toLowerCase();
const key = restKey;
const okSecs = (n) => Number.isInteger(n) && n >= REST_LIMITS[0] && n <= REST_LIMITS[1];

// 90 → "1:30", 5 → "0:05", 600 → "10:00".
export function fmtRest(secs) {
  const s = Math.max(0, Math.round(Number(secs) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

// What a plan's rest box holds, as seconds: "" → null (not set); "1:30" or
// "90" (plain seconds) → 90; "0:90" too (the box fills digits from the right
// like a TIME box and rolls 0:90 over to 1:30 on blur); anything else (or out
// of limits) → NaN.
export function parseRest(text) {
  const t = String(text ?? '').trim();
  if (!t) return null;
  let n = NaN;
  if (/^\d{1,3}$/.test(t)) n = Number(t);
  else {
    const m = /^(\d{1,2}):(\d\d)$/.exec(t);
    if (m) n = Number(m[1]) * 60 + Number(m[2]);
  }
  return okSecs(n) ? n : NaN;
}
export const REST_MSG = `Rest: ${fmtRest(REST_LIMITS[0])}–${fmtRest(REST_LIMITS[1])} (like 1:30, or seconds).`;
// '' or what's wrong with a plan's rest box (blank is fine: not set).
export function restError(text) {
  return Number.isNaN(parseRest(text)) ? REST_MSG : '';
}

// The rest (seconds) to count down from after a set of exercise `name`.
export function restFor(name, { planRests = null, byExercise = null } = {}) {
  const k = key(name);
  const p = planRests && planRests[k];
  if (okSecs(p)) return p;
  const r = byExercise && byExercise[k];
  if (okSecs(r)) return r;
  return DEFAULT_REST;
}

export function newRest({ sessionId, exId, name, setId }, secs, now = Date.now()) {
  return { sessionId, exId, name, setId, startedAt: now, endsAt: now + secs * 1000, beeped: false };
}

// What to draw: { over, secs (left, or over), text ("1:24" / "+0:12"),
// total (the rest's length, seconds), totalText, frac (share left, 0..1) }.
export function restView(rest, now = Date.now()) {
  const total = Math.max(0, Math.round((rest.endsAt - rest.startedAt) / 1000));
  const ms = rest.endsAt - now;
  const over = ms <= 0;
  // Counting down, show the second we are in (1.2 s left reads 0:02, then
  // 0:01, then +0:00 exactly at the end); over, show whole seconds passed.
  const secs = over ? Math.floor(-ms / 1000) : Math.ceil(ms / 1000);
  return {
    over,
    secs,
    total,
    text: over ? `+${fmtRest(secs)}` : fmtRest(secs),
    totalText: fmtRest(total),
    frac: over || total <= 0 ? 0 : Math.min(1, ms / (total * 1000)),
  };
}

// −15 / +15: only this rest. −15 never goes below "now" (it can end the rest);
// +15 in overtime gives 15 s from now (a fresh short countdown).
export function adjustRest(rest, delta, now = Date.now()) {
  let endsAt = rest.endsAt;
  if (delta > 0 && endsAt <= now) endsAt = now + delta * 1000;
  else endsAt = Math.max(now, endsAt + delta * 1000);
  return { ...rest, endsAt, beeped: endsAt > now ? false : rest.beeped };
}

// A preset chip: this rest lasts `secs` from when it started (may already be over).
export function presetRest(rest, secs, now = Date.now()) {
  const endsAt = rest.startedAt + secs * 1000;
  return { ...rest, endsAt, beeped: endsAt > now ? false : rest.beeped };
}

// Has the zero been reached without a beep yet? Only beep when it is fresh
// (the app was in front at that moment): coming back to the app 3 minutes
// over must not beep — the screen shows the overtime instead.
export function beepDue(rest, now = Date.now()) {
  return !rest.beeped && now >= rest.endsAt && now - rest.endsAt < 3000;
}

// Screen readers: what to say between two ticks, or null. Never every
// second: at 1:00 and 0:10 left (when the rest is long enough for them to
// mean something), at zero, and then once a minute over.
// prevSecs / nowSecs: SIGNED seconds left (negative = over), from signedLeft.
export function signedLeft(rest, now = Date.now()) {
  const ms = rest.endsAt - now;
  return ms > 0 ? Math.ceil(ms / 1000) : -Math.floor(-ms / 1000);
}
export function restAnnouncement(prevSecs, nowSecs, total, next = '') {
  if (prevSecs == null || nowSecs >= prevSecs) return null; // first tick, or time added
  if (prevSecs > 0 && nowSecs <= 0) return `Rest over.${next ? ' ' + next : ''}`;
  for (const at of [60, 10]) {
    if (total > at + 5 && prevSecs > at && nowSecs <= at) return `${spokenSecs(at)} left.`;
  }
  if (nowSecs < 0 && Math.floor(-prevSecs / 60) < Math.floor(-nowSecs / 60)) {
    return `${spokenSecs(Math.floor(-nowSecs / 60) * 60)} over.`;
  }
  return null;
}
// 84 → "1 minute 24 seconds", 60 → "1 minute", 10 → "10 seconds".
export function spokenSecs(secs) {
  const m = Math.floor(secs / 60),
    s = secs % 60;
  const part = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  return [m ? part(m, 'minute') : '', s || !m ? part(s, 'second') : ''].filter(Boolean).join(' ');
}
// The timer's accessible name, rounded to 15 s so it doesn't change every
// second (a screen reader re-reads a focused control when its name changes).
export function restLabel(view) {
  if (view.over)
    return `Rest over by ${view.secs < 60 ? 'less than a minute' : spokenSecs(Math.floor(view.secs / 60) * 60)}`;
  const r = Math.max(STEP, Math.ceil(view.secs / STEP) * STEP);
  return `Rest, about ${spokenSecs(Math.min(r, view.total || r))} left`;
}

// ── Storage (each read/write survives blocked storage and bad JSON) ──
function readJson(storage, k) {
  try {
    return JSON.parse((storage && storage.getItem(k)) || 'null');
  } catch {
    return null;
  }
}
function writeJson(storage, k, v) {
  try {
    if (storage) storage.setItem(k, JSON.stringify(v));
  } catch {
    /* full / blocked */
  }
}
function remove(storage, k) {
  try {
    if (storage) storage.removeItem(k);
  } catch {
    /* ignore */
  }
}

export function loadRest(storage) {
  const r = readJson(storage, REST_KEY);
  return r &&
    typeof r.sessionId === 'string' &&
    typeof r.setId === 'string' &&
    typeof r.exId === 'string' &&
    Number.isFinite(r.startedAt) &&
    Number.isFinite(r.endsAt)
    ? { ...r, name: String(r.name || ''), beeped: !!r.beeped }
    : null;
}
export const saveRest = (storage, r) => writeJson(storage, REST_KEY, r);
export const clearRest = (storage) => remove(storage, REST_KEY);

// Sound at zero and auto-start after each saved set are ON unless turned off.
export function loadPrefs(storage) {
  const p = readJson(storage, PREFS_KEY) || {};
  const byExercise = {};
  if (p.byExercise && typeof p.byExercise === 'object') {
    for (const [k, v] of Object.entries(p.byExercise)) if (okSecs(v)) byExercise[k] = v;
  }
  return { sound: p.sound !== false, auto: p.auto !== false, byExercise };
}
export const savePrefs = (storage, p) => writeJson(storage, PREFS_KEY, p);
// A preset picked for `name` becomes its rest from now on.
export function rememberRest(prefs, name, secs) {
  return okSecs(secs) ? { ...prefs, byExercise: { ...prefs.byExercise, [key(name)]: secs } } : prefs;
}

// The plan rests of a just-started workout: { "<lower name>": secs } from the
// plan's exercises (only the ones that have a rest).
export function planRestsOf(plan) {
  const out = {};
  for (const e of (plan && plan.exercises) || []) if (okSecs(e.rest)) out[key(e.name)] = e.rest;
  return out;
}
export function loadPlanRests(storage, sessionId) {
  const p = readJson(storage, PLAN_KEY);
  return p && p.sessionId === sessionId && p.rests && typeof p.rests === 'object' ? p.rests : null;
}
export function savePlanRests(storage, sessionId, rests) {
  if (rests && Object.keys(rests).length) writeJson(storage, PLAN_KEY, { sessionId, rests });
  else remove(storage, PLAN_KEY);
}

// ── Screen wake lock (shared by the timed-set timer and the rest timer) ──
// keep() asks for the lock once: a second call while the first request is
// still out returns that same request instead of asking again (two requests
// in one tick would leave the first lock held with nothing pointing at it,
// so the screen would never be let go). When the request lands and `want()`
// is false by then (released or stopped meanwhile), the lock goes straight
// back. Not supported / refused / hidden page: nothing happens.
export function createWakeLock({ nav, isVisible, want }) {
  let lock = null;
  let pending = null;
  function keep() {
    if (lock || pending) return pending || Promise.resolve();
    if (!nav || !nav.wakeLock || !isVisible()) return Promise.resolve();
    pending = (async () => {
      try {
        const l = await nav.wakeLock.request('screen');
        if (!want()) {
          l.release().catch(() => {});
          return;
        }
        lock = l;
        if (l.addEventListener)
          l.addEventListener('release', () => {
            if (lock === l) lock = null;
          });
      } catch {
        lock = null;
      } finally {
        // low battery, not allowed: the timers still work
        pending = null;
      }
    })();
    return pending;
  }
  function release() {
    const l = lock;
    lock = null;
    if (l) l.release().catch(() => {});
  }
  return { keep, release, held: () => !!lock };
}
