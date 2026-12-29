// Leaderboard scoring: constants + pure math (no DB). The SQL in
// routes/leaderboard.js finds each user's best e1RM per exercise and their
// workout days; everything about how that turns into points lives here.

// Weekly/monthly periods reset at 00:00 in this timezone (Monday for weekly,
// the 1st for monthly). Any IANA zone name Postgres knows. LEADERBOARD_TZ in
// backend/.env overrides it without a code change.
// index.js checks it at startup (checkTimezone) and refuses to start on a bad
// value, instead of every leaderboard request failing later with a 500.
const TIMEZONE = process.env.LEADERBOARD_TZ || 'America/New_York';

// Throws a clear Error if `tz` isn't an IANA zone name this Node knows.
// (Node's ICU and Postgres share the IANA database, so a zone accepted here is
// one Postgres's AT TIME ZONE accepts.)
function checkTimezone(tz) {
  const fix =
    'Set LEADERBOARD_TZ in backend/.env to an IANA zone such as America/New_York, or remove it to use the default.';
  if (typeof tz !== 'string' || !tz.trim() || tz !== tz.trim()) {
    throw new Error(`Invalid LEADERBOARD_TZ ${JSON.stringify(tz)}. ${fix}`);
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
  } catch {
    throw new Error(`Invalid LEADERBOARD_TZ "${tz}": not a known IANA time zone. ${fix}`);
  }
  return tz;
}

// Only sets in this rep range feed the e1RM (higher-rep estimates are noise).
const E1RM_MIN_REPS = 1;
const E1RM_MAX_REPS = 12;

// Baseline = the user's own best e1RM in this many weeks before the period starts.
const BASELINE_WEEKS = 8;

// Progress points = round(% improvement × POINTS_PER_PERCENT), capped per exercise.
const POINTS_PER_PERCENT = 10;
const PROGRESS_CAP = { week: 50, month: 100 };
// ...and all of a user's progress points together are capped per period.
// Consistency points are separate (they have their own DAYS_CAP).
const PROGRESS_TOTAL_CAP = { week: 150, month: 400 };

// An improvement over this many percent in one period is ignored: most likely
// a typo (2250 for 225) or cheating. Only the implausible LIFTS are skipped —
// the best lift of the period within this margin still scores (countedBest),
// so one typo doesn't hide real progress made the same week.
const MAX_PLAUSIBLE_GAIN_PCT = 25;

// Consistency: points per distinct local day with a finished workout, capped.
const POINTS_PER_DAY = 10;
const DAYS_CAP = { week: 4, month: 16 };

const PERIODS = ['week', 'month'];

// Strength crown guard, judged per WORKOUT (people type the same weight for
// every set, so a typo repeated over 3 sets must not vouch for itself): a
// workout's best lift only counts if a DIFFERENT workout's best for that
// exercise is within this many percent of it (either way). A typo like 2250
// for 225 never holds the crown; a real PR counts once another workout backs it.
const CROWN_MAX_JUMP_PCT = 50;

// Epley estimated 1RM.
function e1rm(weight, reps) {
  return weight * (1 + reps / 30);
}

// % change from baseline to best, rounded to 1e-6 % first so float noise
// (2.4999999) can't move later rounding.
function gainPct(baseline, best) {
  return Math.round(((best - baseline) / baseline) * 100 * 1e6) / 1e6;
}

// Which of a period's e1RMs counts for progress, given the baseline.
//   e1rms: every e1RM the user logged for the exercise in the period (>= 1)
// Rule: e1RMs more than MAX_PLAUSIBLE_GAIN_PCT above the baseline are taken as
// typos and skipped; the best of the rest counts. So a 2250-for-225 typo next
// to real 205s this week scores the 205s instead of zeroing the exercise.
// If every lift is over the margin (or there's no baseline), the top one is
// returned and progressPoints judges it as before ('ignored' / 'new').
// Returns { best, ignored }: ignored = the highest skipped e1RM, or null.
function countedBest(baseline, e1rms) {
  const top = Math.max(...e1rms);
  if (!(baseline > 0)) return { best: top, ignored: null };
  const plausible = e1rms.filter((x) => gainPct(baseline, x) <= MAX_PLAUSIBLE_GAIN_PCT);
  if (!plausible.length) return { best: top, ignored: null };
  const best = Math.max(...plausible);
  return { best, ignored: top > best ? top : null };
}

// Points for one exercise in one period.
//   baseline: best e1RM in the BASELINE_WEEKS before the period (null = none)
//   best:     best e1RM in the period
//   doneBefore: the user logged it (a set that would count) before the
//               baseline window — only matters when there is no baseline
// status: 'new' (never done before — this sets the baseline), 'returning'
// (done before, but not in the BASELINE_WEEKS before the period — this sets
// the baseline again), 'no-gain', 'ignored' (> MAX gain), 'capped', 'scored'.
function progressPoints(baseline, best, period, doneBefore = false) {
  const cap = PROGRESS_CAP[period];
  if (!(baseline > 0)) return { pct: null, points: 0, status: doneBefore ? 'returning' : 'new' };
  const pct = gainPct(baseline, best);
  if (pct <= 0) return { pct, points: 0, status: 'no-gain' };
  if (pct > MAX_PLAUSIBLE_GAIN_PCT) return { pct, points: 0, status: 'ignored' };
  const raw = Math.round(pct * POINTS_PER_PERCENT);
  if (raw > cap) return { pct, points: cap, status: 'capped' };
  return { pct, points: raw, status: 'scored' };
}

function consistencyPoints(days, period) {
  const counted = Math.min(days, DAYS_CAP[period]);
  return { days, countedDays: counted, points: counted * POINTS_PER_DAY };
}

// Competition ranking ("1, 1, 3"): rows must already be sorted best-first;
// rows for which sameAs(prev, row) is true share prev's rank.
function assignRanks(rows, sameAs) {
  rows.forEach((row, i) => {
    row.rank = i > 0 && sameAs(rows[i - 1], row) ? rows[i - 1].rank : i + 1;
  });
  return rows;
}

// Are two weights within CROWN_MAX_JUMP_PCT of each other (the heavier at most
// that much above the lighter)? Exactly +50% still counts.
function withinCrownJump(a, b) {
  const hi = Math.max(a, b),
    lo = Math.min(a, b);
  return hi <= lo * (1 + CROWN_MAX_JUMP_PCT / 100) + 1e-9;
}

// Is one workout's best lift verified? `weight` is that workout's best weight;
// `otherWeights` are the user's per-workout bests from their OTHER workouts of
// the exercise. Verified iff one of them is within the jump margin. A heavier
// outlier doesn't vouch for a lift (9999 can't back up 2250).
function isVerifiedLift(weight, otherWeights) {
  return otherWeights.some((w) => withinCrownJump(weight, w));
}

// Strength order: heavier → more reps at that weight → done first → name.
function compareLifts(a, b) {
  return (
    b.weight - a.weight ||
    b.reps - a.reps ||
    new Date(a.date) - new Date(b.date) ||
    a.username.localeCompare(b.username)
  );
}

// rows: each user's best lift PER WORKOUT for ONE exercise, as
//   { userId, username, sessionId, weight, reps, date, ... }.
// For each user, their ranked lift is the heaviest per-workout best that another
// of their workouts backs up (see isVerifiedLift). Returns { ranked, unverified }:
//   ranked     = one lift per user with a verified lift, in crown order, with ranks
//   unverified = per-workout bests held back: every one above the user's ranked
//                lift, or just their top one if nothing of theirs is verified yet.
function strengthStandings(rows) {
  const byUser = new Map();
  for (const r of rows) {
    if (!byUser.has(r.userId)) byUser.set(r.userId, []);
    byUser.get(r.userId).push(r);
  }
  const ranked = [],
    unverified = [];
  for (const lifts of byUser.values()) {
    lifts.sort(compareLifts);
    const idx = lifts.findIndex((l, i) =>
      isVerifiedLift(
        l.weight,
        lifts.filter((_, j) => j !== i).map((o) => o.weight),
      ),
    );
    if (idx >= 0) {
      ranked.push(lifts[idx]);
      unverified.push(...lifts.slice(0, idx));
    } else {
      unverified.push(lifts[0]);
    }
  }
  ranked.sort(compareLifts);
  unverified.sort(compareLifts);
  const same = (a, b) => a.weight === b.weight && a.reps === b.reps && +new Date(a.date) === +new Date(b.date);
  return { ranked: assignRanks(ranked, same), unverified };
}

const round1 = (n) => (n === null || n === undefined ? null : Math.round(n * 10) / 10);

// Build the board for one period.
//   users:  [{ id, username }]  — viewer + accepted friends
//   lifts:  [{ userId, name, baseline, best, e1rms, doneBefore }]
//           best: the period's top e1RM; e1rms (optional): all of the
//           period's e1RMs, so a typo among them can be skipped (countedBest)
//   days:   Map userId -> distinct workout days in the period
function buildBoard({ users, lifts, days, period, viewerId }) {
  const byUser = new Map(
    users.map((u) => [
      u.id,
      {
        id: u.id,
        username: u.username,
        isYou: u.id === viewerId,
        total: 0,
        progress: 0,
        consistency: null,
        exercises: [],
      },
    ]),
  );
  for (const l of lifts) {
    const e = byUser.get(l.userId);
    if (!e) continue;
    const c = countedBest(l.baseline, l.e1rms && l.e1rms.length ? l.e1rms : [l.best]);
    const p = progressPoints(l.baseline, c.best, period, !!l.doneBefore);
    e.progress += p.points;
    e.exercises.push({
      name: l.name,
      baseline: round1(l.baseline),
      best: round1(c.best),
      ignored: round1(c.ignored), // a higher e1RM skipped as a likely typo
      pct: p.pct === null ? null : Math.round(p.pct * 10) / 10,
      points: p.points,
      status: p.status,
    });
  }
  const entries = [...byUser.values()];
  for (const e of entries) {
    // progressRaw = sum over exercises; progress = after the per-period total cap
    e.progressRaw = e.progress;
    e.progress = Math.min(e.progressRaw, PROGRESS_TOTAL_CAP[period]);
    e.progressCapped = e.progressRaw > e.progress;
    e.consistency = consistencyPoints(days.get(e.id) || 0, period);
    e.total = e.progress + e.consistency.points;
    e.exercises.sort((a, b) => b.points - a.points || a.name.localeCompare(b.name));
  }
  entries.sort((a, b) => b.total - a.total || a.username.localeCompare(b.username));
  for (const e of entries) delete e.id; // user ids are never sent to the client
  return assignRanks(entries, (a, b) => a.total === b.total);
}

module.exports = {
  TIMEZONE,
  checkTimezone,
  E1RM_MIN_REPS,
  E1RM_MAX_REPS,
  BASELINE_WEEKS,
  POINTS_PER_PERCENT,
  PROGRESS_CAP,
  PROGRESS_TOTAL_CAP,
  MAX_PLAUSIBLE_GAIN_PCT,
  POINTS_PER_DAY,
  DAYS_CAP,
  PERIODS,
  CROWN_MAX_JUMP_PCT,
  e1rm,
  gainPct,
  countedBest,
  progressPoints,
  consistencyPoints,
  assignRanks,
  buildBoard,
  round1,
  withinCrownJump,
  isVerifiedLift,
  strengthStandings,
};
