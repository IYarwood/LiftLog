const crypto = require('node:crypto');
const router = require('express').Router();
const pool = require('../db/pool');
const { withTransaction } = require('../db/transaction');
const { hydrateSessions } = require('../db/hydrate');
const { PLAN_COLS, NOT_LIVE_SQL, TODAY_SQL, hydratePlans, planOwnerName } = require('../db/plans');
const { TIMEZONE } = require('../leaderboard/points');
const { parsePlan } = require('../validation/plan');
const { isTimed, isCardio, unitOf, convertDistance, tracksOf } = require('../validation/tracking');
const { canDrop, MAX_DROPS } = require('../db/drops');
const { assignableUsers, assignableIds, assigneesOf, UNASSIGNED_SQL, ASSIGNED_TO_SQL } = require('../db/assignments');

// Planned workouts ("plans", one-off, for a date) and routines (reusable
// templates). Mounted behind requireAuth: every query is scoped to req.userId,
// and anything that isn't the caller's own plan is a 404.
// Plans never touch sessions/sets until started, so they can't count toward
// stats, PRs, streaks or the leaderboard.

const MAX_PLANS_PER_USER = 200; // plans + routines together

// Same id style as the client's uid(): '_' + random text.
const newId = () => '_' + crypto.randomBytes(12).toString('base64url');

// The caller's plan `id` (a positive integer string) or null.
function planId(raw) {
  return /^\d{1,9}$/.test(String(raw)) ? Number(raw) : null;
}

async function fetchOwnPlan(id, userId, client = pool) {
  const r = await client.query(
    `SELECT ${PLAN_COLS} FROM plans p WHERE p.id = $1 AND p.user_id = $2 AND ${NOT_LIVE_SQL()}`,
    [id, userId],
  );
  if (!r.rows.length) return null;
  return (await withAssignees(await hydratePlans(r.rows)))[0];
}
// The owner's view: each plan with its `assignees` [{ username, status,
// doneAt?, removed? }] (db/assignments.js), only when it has any.
async function withAssignees(plans) {
  const by = await assigneesOf(plans.map((p) => p.id));
  for (const p of plans) if (by.has(p.id)) p.assignees = by.get(p.id);
  return plans;
}

// Plans and routines assigned TO `userId` (not removed by them), hydrated,
// each with `from` (the owner's username); read-only for them. Their own
// status decides, not the owner's: hidden while their workout from it is
// live (as their own started plan is); a one-off plan they finished is gone
// from their list (a routine stays). `id` limits it to that one plan.
async function assignedPlans(userId, id = null) {
  const r = await pool.query(
    `SELECT p.id, p.user_id, p.kind, p.name, to_char(p.planned_for, 'YYYY-MM-DD') AS planned_for,
            p.created_at, p.updated_at, false AS done, u.username
       FROM plan_assignments pa
       JOIN plans p ON p.id = pa.plan_id
       JOIN users u ON u.id = p.user_id
       LEFT JOIN sessions ps ON ps.id = pa.started_session_id
      WHERE pa.user_id = $1 AND NOT pa.hidden AND ($2::int IS NULL OR p.id = $2)
        AND NOT (ps.id IS NOT NULL AND ps.finished_at IS NULL)
        AND NOT (p.kind = 'plan' AND ps.finished_at IS NOT NULL AND pa.done_at IS NOT NULL)
      ORDER BY p.planned_for ASC NULLS LAST, lower(p.name) ASC, p.id ASC`,
    [userId, id],
  );
  return (await hydratePlans(r.rows)).map(({ username, ...rest }) => ({ ...rest, from: username }));
}

async function insertExercises(client, id, exercises) {
  for (let i = 0; i < exercises.length; i++) {
    const e = exercises[i];
    await client.query(
      `INSERT INTO plan_exercises (plan_id, position, name, target_sets, target_reps, target_weight, superset_group, target_duration, target_intervals, distance_unit,
                                   target_drops, drops_every, rest_seconds, substitutes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11::jsonb, $12, $13, $14::jsonb)`,
      [
        id,
        i,
        e.name,
        e.sets,
        e.reps,
        e.weight,
        e.superset ?? null,
        e.duration ?? null,
        e.intervals ? JSON.stringify(e.intervals) : null,
        e.intervals ? (e.unit ?? null) : null,
        e.drops ? JSON.stringify(e.drops) : null,
        e.drops && e.dropsOn === 'every' ? true : null,
        e.rest ?? null,
        e.substitutes ? JSON.stringify(e.substitutes) : null,
      ],
    );
  }
}

// What a plan exercise logs once started (see POST /:id/start): cardio for
// intervals, reps + lb for a reps target (unless the library times it), else
// the library's timed type — never one that would hide a planned weight.
function startTracks({ intervals, duration, weight }, libTracks) {
  const timed = duration != null || isTimed(libTracks) || !!intervals;
  return intervals
    ? 'cardio'
    : !timed
      ? 'reps_weight'
      : isTimed(libTracks) && !(libTracks === 'time' && weight != null) && !(isCardio(libTracks) && weight != null)
        ? libTracks
        : 'time_weight';
}
// Drop sets only where the started exercise logs a weight (db/drops.js): a
// plan's drops on what the library makes time-only or cardio are refused.
// Returns an error message or ''.
async function dropsError(exercises) {
  const withDrops = exercises.filter((e) => e.drops && e.drops.length);
  if (!withDrops.length) return '';
  const r = await pool.query('SELECT lower(name) AS k, tracks FROM exercises WHERE lower(name) = ANY($1)', [
    withDrops.map((e) => e.name.toLowerCase()),
  ]);
  const lib = new Map(r.rows.map((x) => [x.k, x.tracks]));
  const bad = withDrops.find((e) => !canDrop(startTracks(e, lib.get(e.name.toLowerCase()))));
  return bad ? `${bad.name}: drop sets are for exercises that log a weight (reps + lb, time + lb)` : '';
}

// Substitutes (validation/plan.js readSubstitutes) against the library: cardio
// stands in for cardio only, strength for strength; a substitute's own target
// must be what it counts (reps, or a time). A name not in the library is a
// reps + lb exercise (as an add makes it). Returns an error message or ''.
async function substitutesError(exercises) {
  const withSubs = exercises.filter((e) => e.substitutes && e.substitutes.length);
  if (!withSubs.length) return '';
  const names = withSubs.flatMap((e) => [e.name, ...e.substitutes.map((x) => x.name)].map((n) => n.toLowerCase()));
  const r = await pool.query('SELECT lower(name) AS k, tracks FROM exercises WHERE lower(name) = ANY($1)', [names]);
  const lib = new Map(r.rows.map((x) => [x.k, tracksOf(x.tracks)]));
  for (const e of withSubs) {
    const cardio = !!e.intervals;
    // What the planned exercise logs once started (startTracks): a sub of the
    // other kind (time vs reps) can't take its target, so needs its own.
    const mainTimed = !cardio && isTimed(startTracks(e, lib.get(e.name.toLowerCase())));
    for (const sub of e.substitutes) {
      const t = lib.get(sub.name.toLowerCase()) || tracksOf(null);
      if (isCardio(t) !== cardio)
        return `${e.name}: ${sub.name} ${cardio ? "isn't cardio" : 'is cardio'}; cardio and strength can't stand in for each other`;
      if (cardio) continue;
      if (sub.reps != null && isTimed(t)) return `${e.name}: ${sub.name} counts time, not reps`;
      if (sub.duration != null && !isTimed(t)) return `${e.name}: ${sub.name} counts reps, not time`;
      if (isTimed(t) !== mainTimed && sub.reps == null && sub.duration == null)
        return `${e.name}: ${sub.name} counts ${isTimed(t) ? 'time' : 'reps'}, so it needs its own ${isTimed(t) ? 'time' : 'reps'}`;
      if (sub.weight != null && !canDrop(t)) return `${e.name}: ${sub.name} logs no weight`;
    }
  }
  return '';
}
// Both library checks (drops, substitutes): the 400 to send, or null.
async function libraryError(exercises) {
  const dErr = await dropsError(exercises);
  if (dErr) return { error: dErr, code: 'no_drops' };
  const sErr = await substitutesError(exercises);
  if (sErr) return { error: sErr, code: 'bad_substitute' };
  return null;
}

// GET /api/plans — { plans: [...one-off, soonest first], routines: [...by name],
// assigned?: [...other people's plans/routines assigned to me, each with `from`; only when any] }
// My own plans carry `assignees` when they have any.
router.get('/', async (req, res) => {
  try {
    const r = await pool.query(
      `SELECT ${PLAN_COLS} FROM plans p WHERE p.user_id = $1 AND ${NOT_LIVE_SQL()}
        ORDER BY p.planned_for ASC NULLS LAST, lower(p.name) ASC, p.id ASC`,
      [req.userId],
    );
    const all = await withAssignees(await hydratePlans(r.rows));
    // assigned: other people's plans and routines assigned to me, each with
    // `from` (read-only here: start, copy, or remove from my plans).
    // Only present when there are any (the response shape is otherwise unchanged).
    const assigned = await assignedPlans(req.userId);
    res.json({
      plans: all.filter((p) => p.kind === 'plan'),
      routines: all.filter((p) => p.kind === 'routine'),
      ...(assigned.length ? { assigned } : {}),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch plans' });
  }
});

// GET /api/plans/:id
router.get('/:id', async (req, res) => {
  const id = planId(req.params.id);
  if (!id) return res.status(404).json({ error: 'Not found' });
  try {
    // Mine, else one assigned to me (read-only: it carries `from`).
    const plan = (await fetchOwnPlan(id, req.userId)) || (await assignedPlans(req.userId, id))[0];
    if (!plan) return res.status(404).json({ error: 'Not found' });
    res.json(plan);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch plan' });
  }
});

// POST /api/plans — body { kind: 'plan'|'routine', name?, plannedFor?, exercises: [{ name, sets, reps | duration, weight?, superset? }] }
// (duration: a timed exercise's target time in seconds, instead of reps)
// (superset: see validation/plan.js — neighbours with the same value are linked)
// "Save as routine" is just a POST with kind 'routine' and the plan's exercises.
router.post('/', async (req, res) => {
  const { plan, error } = parsePlan(req.body);
  if (error) return res.status(400).json({ error });
  try {
    const libErr = await libraryError(plan.exercises);
    if (libErr) return res.status(400).json(libErr);
    const id = await withTransaction(async (client) => {
      // Serialise this user's creates so the cap can't be raced past.
      await client.query('SELECT 1 FROM users WHERE id = $1 FOR NO KEY UPDATE', [req.userId]);
      // Done plans (kept after their workout) don't count: they pile up
      // with history, as workouts do, and would otherwise block new plans.
      const n = await client.query(
        `SELECT count(*)::int AS n FROM plans p WHERE p.user_id = $1
            AND NOT EXISTS (SELECT 1 FROM sessions ds WHERE ds.id = p.started_session_id AND ds.finished_at IS NOT NULL)`,
        [req.userId],
      );
      if (n.rows[0].n >= MAX_PLANS_PER_USER) return null;
      const ins = await client.query(
        'INSERT INTO plans (user_id, kind, name, planned_for) VALUES ($1, $2, $3, $4) RETURNING id',
        [req.userId, plan.kind, plan.name, plan.plannedFor],
      );
      await insertExercises(client, ins.rows[0].id, plan.exercises);
      return ins.rows[0].id;
    });
    if (id === null)
      return res.status(400).json({ error: `you can keep at most ${MAX_PLANS_PER_USER} plans and routines` });
    res.json(await fetchOwnPlan(id, req.userId));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to save plan' });
  }
});

// PUT /api/plans/:id — replace name / date / exercises (kind can't change)
router.put('/:id', async (req, res) => {
  const id = planId(req.params.id);
  if (!id) return res.status(404).json({ error: 'Not found' });
  try {
    const cur = await pool.query(`SELECT kind FROM plans p WHERE p.id = $1 AND p.user_id = $2 AND ${NOT_LIVE_SQL()}`, [
      id,
      req.userId,
    ]);
    if (!cur.rows.length) return res.status(404).json({ error: 'Not found' });
    const { plan, error } = parsePlan(req.body, cur.rows[0].kind);
    if (error) return res.status(400).json({ error });
    const libErr = await libraryError(plan.exercises);
    if (libErr) return res.status(400).json(libErr);
    const ok = await withTransaction(async (client) => {
      const u = await client.query(
        `UPDATE plans p SET name = $1, planned_for = $2, updated_at = NOW()
          WHERE p.id = $3 AND p.user_id = $4 AND ${NOT_LIVE_SQL()}`,
        [plan.name, plan.plannedFor, id, req.userId],
      );
      if (!u.rowCount) return false; // deleted (or started) meanwhile
      await client.query('DELETE FROM plan_exercises WHERE plan_id = $1', [id]);
      await insertExercises(client, id, plan.exercises);
      return true;
    });
    if (!ok) return res.status(404).json({ error: 'Not found' });
    res.json(await fetchOwnPlan(id, req.userId));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to save plan' });
  }
});

// DELETE /api/plans/:id
router.delete('/:id', async (req, res) => {
  const id = planId(req.params.id);
  if (!id) return res.status(404).json({ error: 'Not found' });
  try {
    const r = await pool.query(`DELETE FROM plans p WHERE p.id = $1 AND p.user_id = $2 AND ${NOT_LIVE_SQL()}`, [
      id,
      req.userId,
    ]);
    if (!r.rowCount) return res.status(404).json({ error: 'Not found' });
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to delete plan' });
  }
});

// POST /api/plans/:id/start — turn a plan into today's live workout.
// Creates a normal in-progress session with the plan's exercises, and for each
// exercise N empty set rows (N = target sets) that carry the target reps/weight
// (sets.target_reps / target_weight) for the UI to show as placeholders. Their
// reps/weight stay NULL until the user types them; rows still empty when the
// workout is finished are deleted then (routes/sessions/finish.js, PATCH /:id/finish).
// A one-off plan is hidden while its workout is live, and kept (marked done)
// once the workout is finished — the owner may delete it then; back as it
// was if the workout is discarded. A routine stays. A done plan can be
// started again (it is hidden again while that workout is live).
// A FRIEND's plan can be started too, if it is one they can see (an accepted
// friend's upcoming one-off plan, as in GET /api/feed/planned and
// /api/friends/:username/plans; never a routine): the caller gets their own
// copy as a live workout and the friend's plan is left exactly as it was (no
// started_session_id, so finish/discard of the copy never touches it). The
// session remembers whose plan it was (sessions.plan_owner_id) → fromUsername.
// A plan or routine ASSIGNED to the caller (db/assignments.js) starts the
// same way (a copy, fromUsername), on any date; their assignment row then
// points at the workout (status in progress; the finish marks it done).
// A friend's plan WITH assignees is only for them: others get 404.
// Anything else (stranger, pending request, routine, past or started plan) 404.
// 409 { error, activeId } if a workout is already in progress.
// 200 → the new session, same shape as GET /api/sessions/active.
router.post('/:id/start', async (req, res) => {
  const id = planId(req.params.id);
  if (!id) return res.status(404).json({ error: 'Not found' });
  try {
    const out = await withTransaction(async (client) => {
      // Lock the user so two starts (double tap, two devices) can't both
      // create a workout, and the plan so it can't be edited/deleted meanwhile.
      await client.query('SELECT 1 FROM users WHERE id = $1 FOR NO KEY UPDATE', [req.userId]);
      // Mine (not live); or assigned to me (any date, whatever the owner's
      // own state); or an accepted friend's upcoming plan with NO assignees
      // (a plan with assignees is only for them).
      const p = await client.query(
        `SELECT p.id, p.kind, p.user_id, p.name, ${ASSIGNED_TO_SQL(2)} AS assigned FROM plans p
          WHERE p.id = $1
            AND ((p.user_id = $2 AND ${NOT_LIVE_SQL()})
              OR (p.user_id <> $2 AND ${ASSIGNED_TO_SQL(2)})
              OR (p.kind = 'plan' AND p.planned_for >= ${TODAY_SQL(3)} AND ${NOT_LIVE_SQL()} AND ${UNASSIGNED_SQL()}
                  AND EXISTS (SELECT 1 FROM friendships f
                               WHERE f.status = 'accepted'
                                 AND ((f.requester_id = $2 AND f.addressee_id = p.user_id)
                                   OR (f.addressee_id = $2 AND f.requester_id = p.user_id)))))
          FOR UPDATE OF p`,
        [id, req.userId, TIMEZONE],
      );
      if (!p.rows.length) return { status: 404 };
      const own = p.rows[0].user_id === req.userId;
      const assigned = !own && p.rows[0].assigned;
      // The EXISTS above was read from the statement's snapshot, taken before
      // the plan lock was granted: an unassign / unfriend that committed while
      // this waited isn't in it. Check again now, in a new statement (READ
      // COMMITTED: a fresh snapshot), and hold the row so it can't go before
      // the start is done. Lock order: users, plan, then the assignment.
      if (assigned) {
        const still = await client.query(
          'SELECT 1 FROM plan_assignments WHERE plan_id = $1 AND user_id = $2 AND NOT hidden FOR SHARE',
          [id, req.userId],
        );
        if (!still.rows.length) return { status: 404 };
      }
      const act = await client.query(
        'SELECT id FROM sessions WHERE user_id = $1 AND finished_at IS NULL ORDER BY started_at DESC LIMIT 1',
        [req.userId],
      );
      if (act.rows.length) return { status: 409, activeId: act.rows[0].id };

      const ex = await client.query(
        `SELECT pe.name, pe.target_sets, pe.target_reps, pe.target_weight, pe.target_duration, pe.superset_group,
                pe.target_intervals, pe.distance_unit, pe.target_drops, pe.drops_every, pe.substitutes,
                x.tracks AS lib_tracks, x.distance_unit AS lib_unit
           FROM plan_exercises pe
           LEFT JOIN LATERAL (SELECT tracks, distance_unit FROM exercises x WHERE lower(x.name) = lower(pe.name) LIMIT 1) x ON true
          WHERE pe.plan_id = $1 ORDER BY pe.position ASC, pe.id ASC`,
        [id],
      );
      const sessionId = newId();
      // plan_name: a snapshot for history's "sub for Bench Press, from Push Day".
      await client.query(
        'INSERT INTO sessions (id, started_at, user_id, plan_owner_id, plan_name) VALUES ($1, NOW(), $2, $3, $4)',
        [sessionId, req.userId, own ? null : p.rows[0].user_id, p.rows[0].name],
      );
      // The plan's supersets start linked: one new group id per plan group.
      const groupIds = new Map();
      for (let i = 0; i < ex.rows.length; i++) {
        const e = ex.rows[i];
        const exId = newId();
        let gid = null;
        if (e.superset_group != null) {
          if (!groupIds.has(e.superset_group)) groupIds.set(e.superset_group, newId());
          gid = groupIds.get(e.superset_group);
        }
        // What the exercise logs follows the plan's target: a time → timed
        // (the library's timed type, but never one that would hide a planned
        // weight), reps → reps + lb. A reps target on an exercise the library
        // now times (an older plan: "Plank 3x1") starts timed too, with no
        // target time (reps mean nothing there); its target weight is kept.
        // Cardio intervals start cardio whatever the library says now (the
        // plan's targets are times + distances); one planned row per interval,
        // in the library's unit.
        const intervals = Array.isArray(e.target_intervals) ? e.target_intervals : null;
        const timed = e.target_duration != null || isTimed(e.lib_tracks) || !!intervals;
        const tracks = startTracks({ intervals, duration: e.target_duration, weight: e.target_weight }, e.lib_tracks);
        // The workout's unit is the library's (else the plan's); planned
        // distances in another unit are converted (mi / km / m all convert).
        const planUnit = unitOf(e.distance_unit || e.lib_unit);
        const unit = !isCardio(tracks) ? null : isCardio(e.lib_tracks) ? unitOf(e.lib_unit) : planUnit;
        // Its substitutes are copied (a snapshot) for the live swap sheet.
        const subs = Array.isArray(e.substitutes) && e.substitutes.length ? e.substitutes : null;
        await client.query(
          'INSERT INTO session_exercises (id, session_id, name, position, superset_id, tracks, distance_unit, plan_substitutes) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)',
          [exId, sessionId, e.name, i, gid, tracks, unit, subs ? JSON.stringify(subs) : null],
        );
        const rows = intervals || Array.from({ length: e.target_sets }, () => ({ duration: e.target_duration }));
        const weighted = tracks === 'reps_weight' || tracks === 'time_weight';
        // Planned drops (db/drops.js): drop rows under the last set (or every
        // set), carrying the drop targets. Only where the workout's exercise
        // logs a weight; a drop's reps / time follow the exercise's kind.
        const drops = Array.isArray(e.target_drops) && canDrop(tracks) ? e.target_drops.slice(0, MAX_DROPS) : [];
        for (let k = 0; k < rows.length; k++) {
          const r = rows[k];
          const setId = newId();
          await client.query(
            `INSERT INTO sets (id, session_exercise_id, position, target_reps, target_weight, target_duration, target_distance, target_incline)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [
              setId,
              exId,
              k,
              timed ? null : e.target_reps,
              weighted ? e.target_weight : null,
              timed ? (r.duration ?? null) : null,
              intervals ? convertDistance(r.distance, planUnit, unit) : null,
              intervals ? (r.incline ?? null) : null,
            ],
          );
          if (!drops.length || !(e.drops_every || k === rows.length - 1)) continue;
          for (let j = 0; j < drops.length; j++) {
            const d = drops[j] || {};
            await client.query(
              `INSERT INTO sets (id, session_exercise_id, position, parent_set_id, drop_index, target_reps, target_weight, target_duration)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
              [
                newId(),
                exId,
                k,
                setId,
                j + 1,
                timed ? null : (d.reps ?? null),
                d.weight ?? null,
                timed ? (d.duration ?? null) : null,
              ],
            );
          }
        }
      }
      // A one-off plan points at the workout and is hidden while it is live.
      // Finishing the workout keeps it (done); discarding the workout brings
      // it back (FK ON DELETE SET NULL).
      // Only ever your OWN plan: a friend's plan is copied, never used up.
      if (own && p.rows[0].kind === 'plan') {
        await client.query('UPDATE plans SET started_session_id = $1 WHERE id = $2', [sessionId, id]);
      }
      // Assigned to me: my row points at my workout (in progress). A new
      // start clears an older done. After the plan row (locked above).
      if (assigned) {
        await client.query(
          'UPDATE plan_assignments SET started_session_id = $1, done_at = NULL WHERE plan_id = $2 AND user_id = $3',
          [sessionId, id, req.userId],
        );
      }
      return { status: 200, sessionId };
    });
    if (out.status === 404) return res.status(404).json({ error: 'Not found' });
    if (out.status === 409) {
      return res.status(409).json({ error: 'finish the workout in progress first', activeId: out.activeId });
    }
    const s = await pool.query('SELECT * FROM sessions WHERE id = $1 AND user_id = $2', [out.sessionId, req.userId]);
    const [session] = await hydrateSessions(s.rows);
    session.editableUntil = null;
    session.fromUsername = await planOwnerName(s.rows[0].plan_owner_id);
    res.json(session);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to start plan' });
  }
});

// ── Assignees (db/assignments.js) ────────────────────────────────────────────
const MAX_ASSIGNEES = 50;

// `id` if it is `userId`'s plan (any state, live included), else null;
// `lock` locks the plan row (call inside the transaction).
async function ownPlanId(client, id, userId, lock = false) {
  const r = await client.query(`SELECT id FROM plans WHERE id = $1 AND user_id = $2 ${lock ? 'FOR UPDATE' : ''}`, [
    id,
    userId,
  ]);
  return r.rows.length ? r.rows[0].id : null;
}
// GET/PUT response: { assignees: [{ username, status, doneAt?, removed? }],
// friends: [{ username, assigned }] } (friends = who may be assigned).
async function assigneesBody(id, ownerId) {
  const [by, friends] = await Promise.all([assigneesOf([id]), assignableUsers(ownerId)]);
  const assignees = by.get(id) || [];
  const on = new Set(assignees.map((a) => a.username));
  return { assignees, friends: friends.map((f) => ({ username: f.username, assigned: on.has(f.username) })) };
}

// GET /api/plans/:id/assignees — the owner only (else 404).
router.get('/:id/assignees', async (req, res) => {
  const id = planId(req.params.id);
  if (!id) return res.status(404).json({ error: 'Not found' });
  try {
    if (!(await ownPlanId(pool, id, req.userId))) return res.status(404).json({ error: 'Not found' });
    res.json(await assigneesBody(id, req.userId));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch assignees' });
  }
});

// PUT /api/plans/:id/assignees — body { usernames: [...] }: the FULL list of
// assignees (the owner only; else 404). Each must be someone the owner may
// assign (accepted friends; 400 code not_friends with `usernames`), never the
// owner. People still on the list keep their row (and status, "removed"
// included: saving the list for another reason never gives a plan back to
// someone who removed it); the rest are removed; new ones are added.
// `readd` (optional): usernames on the list to give it back to ("add again"
// on a "removed it" row): their row is un-hidden. Each must be in `usernames`
// (400 otherwise). Removing someone and adding them back also works (a new row).
// Response as GET.
// Lock order: the plan row, then the friendship rows (FOR SHARE: an unfriend
// waits, then removes what this added), then plan_assignments.
router.put('/:id/assignees', async (req, res) => {
  const id = planId(req.params.id);
  if (!id) return res.status(404).json({ error: 'Not found' });
  const list = req.body && req.body.usernames;
  if (!Array.isArray(list) || list.length > MAX_ASSIGNEES || !list.every((u) => typeof u === 'string'))
    return res.status(400).json({ error: `usernames must be a list of at most ${MAX_ASSIGNEES} usernames` });
  const usernames = [...new Set(list.map((u) => u.trim().toLowerCase()).filter(Boolean))];
  const readdRaw = req.body.readd === undefined ? [] : req.body.readd;
  if (!Array.isArray(readdRaw) || readdRaw.length > MAX_ASSIGNEES || !readdRaw.every((u) => typeof u === 'string'))
    return res.status(400).json({ error: `readd must be a list of at most ${MAX_ASSIGNEES} usernames` });
  const readd = [...new Set(readdRaw.map((u) => u.trim().toLowerCase()).filter(Boolean))];
  if (readd.some((u) => !usernames.includes(u)))
    return res.status(400).json({ error: 'readd: only people on the list can be given it back' });
  try {
    // withTransaction resolves to undefined after rollback(): a refusal is
    // answered in here, right after it.
    const saved = await withTransaction(async (client, { rollback }) => {
      const fail = async (status, body) => {
        await rollback();
        res.status(status).json(body);
      };
      if (!(await ownPlanId(client, id, req.userId, true))) return fail(404, { error: 'Not found' });
      const u = usernames.length
        ? await client.query('SELECT id, username FROM users WHERE username = ANY($1)', [usernames])
        : { rows: [] };
      const ok = await assignableIds(
        client,
        req.userId,
        u.rows.filter((x) => x.id !== req.userId).map((x) => x.id),
      );
      const bad = usernames.filter((n) => !u.rows.some((x) => x.username === n && ok.has(x.id)));
      if (bad.length) {
        return fail(400, {
          error: `you can only assign a plan to your friends (${bad.join(', ')})`,
          code: 'not_friends',
          usernames: bad,
        });
      }
      const ids = [...ok];
      await client.query('DELETE FROM plan_assignments WHERE plan_id = $1 AND NOT (user_id = ANY($2::int[]))', [
        id,
        ids,
      ]);
      if (ids.length) {
        await client.query(
          `INSERT INTO plan_assignments (plan_id, user_id, assigned_by)
           SELECT $1, x, $2 FROM unnest($3::int[]) AS x
           ON CONFLICT (plan_id, user_id) DO NOTHING`,
          [id, req.userId, ids],
        );
      }
      // "add again": only the people named in readd get it back.
      const back = u.rows.filter((x) => readd.includes(x.username) && ok.has(x.id)).map((x) => x.id);
      if (back.length) {
        await client.query(
          'UPDATE plan_assignments SET hidden = false WHERE plan_id = $1 AND user_id = ANY($2::int[]) AND hidden',
          [id, back],
        );
      }
      return true;
    });
    if (saved) res.json(await assigneesBody(id, req.userId));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to save assignees' });
  }
});

// DELETE /api/plans/:id/assignment — an assignee removes the plan from their
// own plans ("remove from my plans": hidden; the owner sees it as removed).
// 404 unless it is assigned to them and not removed already.
router.delete('/:id/assignment', async (req, res) => {
  const id = planId(req.params.id);
  if (!id) return res.status(404).json({ error: 'Not found' });
  try {
    const r = await pool.query(
      'UPDATE plan_assignments SET hidden = true WHERE plan_id = $1 AND user_id = $2 AND NOT hidden',
      [id, req.userId],
    );
    if (!r.rowCount) return res.status(404).json({ error: 'Not found' });
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to remove plan' });
  }
});

module.exports = router;
