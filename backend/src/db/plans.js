const pool = require('./pool');
const { toWeight } = require('./hydrate');
const { TIMEZONE } = require('../leaderboard/points');
const { isTimed, isCardio, unitOf } = require('../validation/tracking');

// A started one-off plan (started_session_id set) is "in progress" while
// that workout is live: every plan query hides it (NOT_LIVE_SQL). See
// routes/plans.js start. Once the workout is finished the plan is kept and
// is "done" (it still points at the finished workout; no extra column): it
// shows again, for its owner and for friends, marked done. Deleting that
// workout later sets the pointer back to NULL (FK), so it is not done then.
const NOT_LIVE_SQL = (a = 'p') =>
  `NOT EXISTS (SELECT 1 FROM sessions ls WHERE ls.id = ${a}.started_session_id AND ls.finished_at IS NULL)`;
// Columns to SELECT from `plans p`. planned_for is sent as the 'YYYY-MM-DD'
// text it was stored as: node-postgres would turn a DATE into a JS Date at
// the server's local midnight, which can shift the day.
const PLAN_COLS = `p.id, p.user_id, p.kind, p.name, to_char(p.planned_for, 'YYYY-MM-DD') AS planned_for,
  p.created_at, p.updated_at,
  EXISTS (SELECT 1 FROM sessions ds WHERE ds.id = p.started_session_id AND ds.finished_at IS NOT NULL) AS done`;

// "Today" for plans, in the same timezone the leaderboard uses. A plan for an
// earlier day is no longer "upcoming" to friends. $N is the timezone param.
const TODAY_SQL = (n) => `(NOW() AT TIME ZONE $${n})::date`;

// Attach exercises to already-fetched plan rows (one query). Adds
// `username` when the row has one (friend/feed views).
async function hydratePlans(rows) {
  if (!rows.length) return [];
  const ex = await pool.query(
    `SELECT pe.plan_id, pe.name, pe.target_sets, pe.target_reps, pe.target_weight, pe.target_duration, pe.superset_group,
            pe.target_intervals, pe.distance_unit, pe.target_drops, pe.drops_every, pe.rest_seconds, pe.substitutes, x.tracks AS lib_tracks, x.distance_unit AS lib_unit
       FROM plan_exercises pe
       LEFT JOIN LATERAL (SELECT tracks, distance_unit FROM exercises x WHERE lower(x.name) = lower(pe.name) LIMIT 1) x ON true
      WHERE pe.plan_id = ANY($1) ORDER BY pe.position ASC, pe.id ASC`,
    [rows.map((r) => r.id)],
  );
  const byPlan = new Map();
  for (const e of ex.rows) {
    if (!byPlan.has(e.plan_id)) byPlan.set(e.plan_id, []);
    byPlan.get(e.plan_id).push({
      // A reps target on an exercise that tracks time now (a plan from
      // before the library changed, e.g. "Plank 3x1") has no usable target:
      // reps null and no duration ("3 sets"). Starting it gives timed rows
      // without a target time (routes/plans.js start).
      name: e.name,
      sets: e.target_sets,
      reps: e.target_duration == null && isTimed(e.lib_tracks) ? null : e.target_reps,
      weight: toWeight(e.target_weight),
      // A timed exercise: its target time in seconds (reps is null then).
      ...(e.target_duration != null ? { duration: e.target_duration } : {}),
      // Cardio: its intervals [{ duration, distance, incline }] (one planned
      // set each) and the unit their distances are in: the one stored with
      // the plan, else (an older row) the library's.
      ...(Array.isArray(e.target_intervals) ? { intervals: e.target_intervals } : {}),
      ...(Array.isArray(e.target_intervals) || isCardio(e.lib_tracks)
        ? { unit: unitOf(e.distance_unit || e.lib_unit) }
        : {}),
      // Contiguous exercises with the same number are one superset; only
      // present when linked.
      ...(e.superset_group != null ? { superset: e.superset_group } : {}),
      // Planned drop sets [{ reps|duration, weight }] and where they go
      // ('last' set, or 'every' set); only present when there are drops.
      ...(Array.isArray(e.target_drops) && e.target_drops.length
        ? { drops: e.target_drops, dropsOn: e.drops_every ? 'every' : 'last' }
        : {}),
      // Rest between sets in seconds (the live workout's rest timer); only
      // present when set.
      ...(e.rest_seconds != null ? { rest: e.rest_seconds } : {}),
      // Substitutes [{ name, reps?, duration?, weight? }] in case the station
      // is taken (validation/plan.js); only present when there are some.
      ...(Array.isArray(e.substitutes) && e.substitutes.length ? { substitutes: e.substitutes } : {}),
    });
  }
  return rows.map((r) => {
    const out = {
      id: r.id,
      kind: r.kind,
      name: r.name,
      plannedFor: r.planned_for,
      exercises: byPlan.get(r.id) || [],
    };
    // A kept one-off plan whose workout was finished (only present when so).
    if (r.done) out.done = true;
    if (r.username !== undefined) out.username = r.username;
    return out;
  });
}

// Upcoming one-off plans (today or later) of the given users, soonest first.
// A done plan (its workout finished, the plan kept) is still included, with
// done: true, until its date has passed.
// Routines are templates, not "upcoming workouts", so they're never included.
// A plan with assignees (db/assignments.js) is only for its owner and them:
// included only when `viewerId` is one of its assignees (and hasn't removed it).
// `days` (optional) limits it to the next N days. Returns hydrated plans with
// `username` and `id` (so an accepted friend can start their own copy:
// POST /api/plans/:id/start); never the owner's user id or the kind.
async function upcomingPlansOf(userIds, { viewerId, days = null, limit = 20 } = {}) {
  if (!userIds.length) return [];
  const params = [userIds, TIMEZONE, limit, viewerId];
  let range = '';
  if (days !== null) {
    params.push(days);
    range = `AND p.planned_for < ${TODAY_SQL(2)} + $5::int`;
  }
  const r = await pool.query(
    `SELECT ${PLAN_COLS}, u.username
       FROM plans p JOIN users u ON u.id = p.user_id
      WHERE p.user_id = ANY($1) AND p.kind = 'plan' AND ${NOT_LIVE_SQL()}
        AND (NOT EXISTS (SELECT 1 FROM plan_assignments pa WHERE pa.plan_id = p.id)
          OR EXISTS (SELECT 1 FROM plan_assignments pa WHERE pa.plan_id = p.id AND pa.user_id = $4 AND NOT pa.hidden))
        AND p.planned_for >= ${TODAY_SQL(2)} ${range}
      ORDER BY p.planned_for ASC, p.id ASC
      LIMIT $3`,
    params,
  );
  return (await hydratePlans(r.rows)).map(({ kind, ...rest }) => rest);
}

// Username of the friend whose plan a workout was started from, or null.
async function planOwnerName(ownerId) {
  if (ownerId == null) return null;
  const r = await pool.query('SELECT username FROM users WHERE id = $1', [ownerId]);
  return r.rows.length ? r.rows[0].username : null;
}

module.exports = { PLAN_COLS, NOT_LIVE_SQL, TODAY_SQL, hydratePlans, upcomingPlansOf, planOwnerName };
