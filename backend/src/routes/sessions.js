const crypto = require('node:crypto');
const router = require('express').Router();
const pool = require('../db/pool');
const { withTransaction } = require('../db/transaction');
const { parseExerciseName } = require('../validation/exerciseName');
const { cardioExFields, setJson } = require('../db/hydrate');
const { canDrop, nestSets, MAX_DROPS } = require('../db/drops');
const { parseSetFields, MAX_DURATION, MAX_WEIGHT } = require('../validation/setFields');
const {
  tracksOf,
  fieldsOf,
  isTimed,
  isCardio,
  parseTracks,
  parseUnit,
  unitOf,
  ALL_FIELDS,
  TRACKING,
  MAX_DISTANCE,
  MAX_INCLINE,
} = require('../validation/tracking');
const { EDIT_WINDOW_DAYS, EDIT_CLOSED_MSG, editableUntil } = require('../db/editWindow');
const { planOwnerName } = require('../db/plans');
const { normalizeSupersets, renumberPositions, parseSupersetMap, newGroupId, GROUP_ID_RE } = require('../db/supersets');

// ── Constants ────────────────────────────────────────────────────────────────

// Error bodies sent from more than one place.
const NOT_FOUND = Object.freeze({ error: 'Not found' });
const EDIT_WINDOW_CLOSED = Object.freeze({ error: EDIT_CLOSED_MSG, code: 'edit_window_closed' });
const ALREADY_FINISHED = Object.freeze({ error: 'this workout was already finished', code: 'already_finished' });

// A planned row's targetReps (same range as a plan's reps, validation/plan.js).
const MAX_TARGET_REPS = 100;
// PUT .../exercises/order: the most ids one request may list.
const MAX_ORDER_IDS = 500;

// The order exercises and sets are read in. created_at, then id, break ties
// in position (two concurrent adds can share one).
const BY_POSITION = 'ORDER BY position ASC, created_at ASC, id ASC';

// ── SQL fragments ────────────────────────────────────────────────────────────

// SQL: is session exercise `se` timed? (validation/tracking.js; NULL = reps + lb)
const TIMED_TRACKS = Object.keys(TRACKING).filter(isTimed);
const SE_TIMED_SQL = `COALESCE(se.tracks, 'reps_weight') IN (${TIMED_TRACKS.map((t) => `'${t}'`).join(', ')})`;
// SQL: is session exercise `se` cardio?
const SE_CARDIO_SQL = `COALESCE(se.tracks, 'reps_weight') = 'cardio'`;
// SQL: does set `st` of exercise `se` hold something logged? Kind-specific: a
// timed set needs a time (its weight alone isn't a set, reps never count); a
// reps set needs reps or weight.
const LOGGED_SQL = `(CASE WHEN ${SE_TIMED_SQL} THEN COALESCE(st.duration_sec, 0) > 0
                     ELSE (COALESCE(st.reps, 0) > 0 OR COALESCE(st.weight, 0) > 0) END)`;

// ── Helpers ──────────────────────────────────────────────────────────────────

// Round to 2 / 1 decimal places in JS, the scale of the NUMERIC column it goes into.
const round2 = (n) => Math.round(n * 100) / 100;
const round1 = (n) => Math.round(n * 10) / 10;

// The distance unit a session exercise gets: cardio only (else NULL). The
// one sent, else the library's, else miles.
const seUnit = (tracks, want, lib) => (isCardio(tracks) ? unitOf(want || lib) : null);
// Library type + unit for a name (any casing): { tracks, unit } (null when absent).
async function libraryKind(client, name) {
  const lib = await client.query('SELECT tracks, distance_unit FROM exercises WHERE lower(name) = lower($1) LIMIT 1', [
    name,
  ]);
  return lib.rows.length
    ? { tracks: tracksOf(lib.rows[0].tracks), unit: lib.rows[0].distance_unit }
    : { tracks: tracksOf(null), unit: null };
}

// Server-made ids (same style as the client's uid(): '_' + random text).
const newId = () => '_' + crypto.randomBytes(12).toString('base64url');

// Edit gate columns for a session row aliased `s`: is it finished, and if so,
// has its edit window closed? Compared against the DB clock. $N = window days.
const EDIT_STATE_SQL = (n) =>
  `s.finished_at IS NOT NULL AS finished,
   (s.finished_at IS NOT NULL AND s.finished_at < NOW() - make_interval(days => $${n})) AS closed`;

// Exercise `exId` in session `sessionId` owned by `userId`, with the session's
// edit state and what it logs: { finished, closed, tracks }, or null if the
// chain doesn't match.
async function ownsSessionExercise(sessionId, exId, userId) {
  const r = await pool.query(
    `SELECT ${EDIT_STATE_SQL(4)}, se.tracks
       FROM session_exercises se
       JOIN sessions s ON s.id = se.session_id
      WHERE se.id = $1 AND se.session_id = $2 AND s.user_id = $3`,
    [exId, sessionId, userId, EDIT_WINDOW_DAYS],
  );
  return r.rows[0] || null;
}

// Every write to a session's exercises/sets goes through this: 404 unless the
// caller owns it, 403 once a FINISHED workout is past its edit window. In-progress
// workouts are never limited. Returns the edit state, or null if it already
// sent the error response.
async function editGate(res, sessionId, exId, userId) {
  const state = await ownsSessionExercise(sessionId, exId, userId);
  if (!state) {
    res.status(404).json(NOT_FOUND);
    return null;
  }
  if (state.closed) {
    res.status(403).json(EDIT_WINDOW_CLOSED);
    return null;
  }
  return state;
}

// A set write whose row isn't under :exId any more. If the set is still in
// this workout (a swap moved it to another exercise), say so: 409
// { code: 'moved', exId } so the client reloads instead of thinking it saved.
// Otherwise 404. Inside a transaction pass its client as `db` (see
// db/transaction.js: never a second pool connection while holding one).
async function setMovedOr404(res, sessionId, setId, userId, db = pool) {
  const r = await db.query(
    `SELECT se.id FROM sets st
       JOIN session_exercises se ON se.id = st.session_exercise_id
       JOIN sessions s ON s.id = se.session_id
      WHERE st.id = $1 AND se.session_id = $2 AND s.user_id = $3`,
    [setId, sessionId, userId],
  );
  if (r.rows.length) {
    return res.status(409).json({ error: 'this set moved to another exercise', code: 'moved', exId: r.rows[0].id });
  }
  return res.status(404).json(NOT_FOUND);
}

// Live-workout intent. The exercise/set writes below are shared by the LIVE
// workout screen and the edit-a-finished-workout flow. The live screen sends
// ?live=1 (or header X-Live: 1): then the write is only for an in-progress
// workout, and if the workout was finished meanwhile (another device) it is a
// 409 { code: 'already_finished' } and nothing changes — it must never edit
// history by accident. The edit flow sends no flag and is unchanged.
const isLive = (req) => req.query.live === '1' || req.get('X-Live') === '1';
// True (and the 409 sent) if this is a live write to a finished workout of
// the caller. Checked before anything else, so a pruned exercise/set still
// says "finished", not 404 / moved. `db`: as for setMovedOr404.
async function liveWriteToFinished(req, res, db = pool) {
  if (!isLive(req)) return false;
  const r = await db.query('SELECT 1 FROM sessions WHERE id = $1 AND user_id = $2 AND finished_at IS NOT NULL', [
    req.params.id,
    req.userId,
  ]);
  if (!r.rows.length) return false;
  res.status(409).json(ALREADY_FINISHED);
  return true;
}

// The same rule, atomic with the write itself: SQL to AND into a live write.
// $L = isLive(req), $S = session id. FOR SHARE waits for a finish that is
// in flight (it UPDATEs the session row) and then re-checks the committed
// row, so a live write can't land in a workout finished a moment earlier.
// A live write that changes 0 rows -> liveZeroRows().
const LIVE_SQL = (l, sid) =>
  `($${l}::boolean IS NOT TRUE OR EXISTS (
     SELECT 1 FROM sessions s WHERE s.id = $${sid} AND s.finished_at IS NULL FOR SHARE))`;
// After a live write changed nothing: 409 if the workout is finished now (sent,
// returns true), else false and the route answers as it normally would.
// `db`: as for setMovedOr404.
async function liveZeroRows(req, res, db = pool) {
  if (!isLive(req)) return false;
  return liveWriteToFinished(req, res, db);
}

// Stamp a FINISHED session as edited (no-op for an in-progress one).
async function markEdited(sessionId, state) {
  if (!state.finished) return;
  await pool.query('UPDATE sessions SET edited_at = NOW() WHERE id = $1 AND finished_at IS NOT NULL', [sessionId]);
}

// Build the full session object (with exercises and sets) from an
// already-fetched session row — no re-query of the session itself. Used by
// callers that already hold the row (the list route).
async function hydrateSession(sess) {
  const exRes = await pool.query(`SELECT * FROM session_exercises WHERE session_id = $1 ${BY_POSITION}`, [sess.id]);

  const exercises = await Promise.all(
    exRes.rows.map(async (ex) => {
      const setRes = await pool.query(`SELECT * FROM sets WHERE session_exercise_id = $1 ${BY_POSITION}`, [ex.id]);
      return {
        id: ex.id,
        name: ex.name,
        // What it logs (validation/tracking.js), as copied when it was added.
        tracks: tracksOf(ex.tracks),
        ...cardioExFields(ex), // cardio: its distance unit
        // Exercises sharing a supersetId are one superset (db/supersets.js);
        // only present when linked.
        ...(ex.superset_id ? { supersetId: ex.superset_id } : {}),
        // Set 1 of this exercise is round (roundOffset + 1) of its superset.
        ...(ex.superset_id && ex.round_offset > 0 ? { roundOffset: ex.round_offset } : {}),
        // Normal sets; each set's drops nested under it (db/drops.js).
        sets: nestSets(setRes.rows, (s) => setJson(ex.tracks, s)),
      };
    }),
  );

  return {
    id: sess.id,
    startedAt: sess.started_at,
    finishedAt: sess.finished_at,
    editedAt: sess.edited_at || null,
    editableUntil: editableUntil(sess.finished_at),
    // Started from a FRIEND's plan: their username (routes/plans.js start); else null.
    fromUsername: await planOwnerName(sess.plan_owner_id),
    exercises,
  };
}

// Fetch a full session by id — scoped to its owner. Returns null if the session
// does not exist or is not owned by userId. For callers that don't already hold
// the row (GET /:id and GET /active).
async function fetchSession(sessionId, userId) {
  const sessRes = await pool.query('SELECT * FROM sessions WHERE id = $1 AND user_id = $2', [sessionId, userId]);
  if (!sessRes.rows.length) return null;
  return hydrateSession(sessRes.rows[0]);
}

// Set the positions of a session's exercises to 0..n-1 in the order of `ids`.
async function setExercisePositions(client, sessionId, ids) {
  await client.query(
    `UPDATE session_exercises se SET position = o.pos - 1
       FROM unnest($2::text[]) WITH ORDINALITY AS o(id, pos)
      WHERE se.id = o.id AND se.session_id = $1`,
    [sessionId, ids],
  );
}

// Does the session hold at least one logged set (LOGGED_SQL)?
async function hasLoggedSet(client, sessionId) {
  const logged = await client.query(
    `SELECT 1 FROM sets st JOIN session_exercises se ON se.id = st.session_exercise_id
      WHERE se.session_id = $1 AND ${LOGGED_SQL} LIMIT 1`,
    [sessionId],
  );
  return logged.rows.length > 0;
}

// Swap 'split' inside a superset (see the swap route): `from` (now only its
// saved sets) leaves the group and goes right above it; the replacement
// `replacementId` (inserted right after `from`) joins the group at from's
// place, starting `skip` rounds later than from did (skip = index of from's
// first unsaved row; the moved rows are laid out one per round from there).
// Positions become 0..n-1.
async function swapOutOfSuperset(client, sessionId, from, replacementId, skip) {
  const r = await client.query(`SELECT id, superset_id FROM session_exercises WHERE session_id = $1 ${BY_POSITION}`, [
    sessionId,
  ]);
  const order = r.rows.map((x) => x.id).filter((id) => id !== from.id);
  const first = r.rows.findIndex((x) => x.superset_id === from.superset_id);
  const firstId = r.rows[first].id === from.id ? replacementId : r.rows[first].id;
  order.splice(order.indexOf(firstId), 0, from.id);
  await setExercisePositions(client, sessionId, order);
  await client.query('UPDATE session_exercises SET superset_id = NULL, round_offset = NULL WHERE id = $1', [from.id]);
  await client.query('UPDATE session_exercises SET superset_id = $1, round_offset = $2 WHERE id = $3', [
    from.superset_id,
    (from.round_offset || 0) + skip,
    replacementId,
  ]);
}

// Swap: the extra `SET` assignments (", col = NULL, …") for rows moving from
// exercise `from` to one that logs `toTracks` in `toUnit`. Reps ↔ time: the
// moved rows' reps / times mean nothing on the new one; a distance only means
// something on cardio in the same unit, an incline only on cardio.
function clearMovedFieldsSql(from, toTracks, toUnit) {
  let sql =
    isTimed(from.tracks) !== isTimed(toTracks)
      ? ', reps = NULL, target_reps = NULL, duration_sec = NULL, target_duration = NULL'
      : '';
  if (!isCardio(toTracks) || !isCardio(from.tracks) || unitOf(from.distance_unit) !== unitOf(toUnit))
    sql += ', distance = NULL, target_distance = NULL';
  if (!isCardio(toTracks)) sql += ', incline = NULL, target_incline = NULL';
  return sql;
}

// ── Routes ───────────────────────────────────────────────────────────────────

// GET /api/sessions — list this user's completed sessions
router.get('/', async (req, res) => {
  try {
    const sessRes = await pool.query(
      'SELECT * FROM sessions WHERE finished_at IS NOT NULL AND user_id = $1 ORDER BY started_at DESC',
      [req.userId],
    );
    const sessions = await Promise.all(sessRes.rows.map((s) => hydrateSession(s)));
    res.json(sessions);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch sessions' });
  }
});

// GET /api/sessions/active — this user's in-progress session (if any)
router.get('/active', async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT * FROM sessions WHERE finished_at IS NULL AND user_id = $1 ORDER BY started_at DESC LIMIT 1',
      [req.userId],
    );
    if (!result.rows.length) return res.json(null);
    const session = await fetchSession(result.rows[0].id, req.userId);
    res.json(session);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch active session' });
  }
});

// GET /api/sessions/:id — single session, owned by this user (404 otherwise)
router.get('/:id', async (req, res) => {
  try {
    const session = await fetchSession(req.params.id, req.userId);
    if (!session) return res.status(404).json(NOT_FOUND);
    res.json(session);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch session' });
  }
});

// POST /api/sessions — start a new session for this user
// body: { id: string, startedAt: string }
// One workout at a time, same rule as POST /api/plans/:id/start: 409
// { error, activeId } if one is already in progress (also what a retried
// start gets, with its own id). The user row is locked (FOR NO KEY UPDATE)
// so two concurrent starts can't both get in.
router.post('/', async (req, res) => {
  const { id, startedAt } = req.body;
  if (!id || !startedAt) return res.status(400).json({ error: 'id and startedAt required' });
  try {
    const created = await withTransaction(async (client, { rollback }) => {
      await client.query('SELECT 1 FROM users WHERE id = $1 FOR NO KEY UPDATE', [req.userId]);
      const act = await client.query(
        'SELECT id FROM sessions WHERE user_id = $1 AND finished_at IS NULL ORDER BY started_at DESC LIMIT 1',
        [req.userId],
      );
      if (act.rows.length) {
        await rollback();
        return res.status(409).json({ error: 'a workout is already in progress', activeId: act.rows[0].id });
      }
      await client.query('INSERT INTO sessions (id, started_at, user_id) VALUES ($1, $2, $3)', [
        id,
        startedAt,
        req.userId,
      ]);
      return true;
    });
    if (created) res.json({ ok: true, id });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to create session' });
  }
});

// PATCH /api/sessions/:id/finish — mark this user's session as finished.
// Finishing an already-finished session is a no-op 200 (a retried request): it
// must NOT move finished_at, or an old workout could be pulled into this week's
// leaderboard and get a fresh edit window.
// In the same transaction, before anything is checked:
//  1. a planned row (from POST /api/plans/:id/start) that is not saved and has
//     exactly one of reps/weight typed gets the other from its target (weight:
//     target or 0) — what tapping "save" would have stored. A timed planned row
//     the same with time/weight (its weight: the target, or left empty). A
//     cardio planned row with anything typed (time, distance or incline) gets
//     each blank one from its target;
//  2. every unsaved set that is still 0/empty x 0/empty is deleted — for a
//     timed exercise, every unsaved row with no time, whatever its weight (an
//     untouched planned row is a target, not a set; a typed 0/0 is not a set
//     either), and so is an exercise left with no sets by that. Such rows must
//     never count in history, set counts, PRs, volume, the share card or the
//     leaderboard;
//  3. the one-off plan this workout was started from is KEPT (it is "done"
//     now: db/plans.js) and its id is sent back as keptPlanId, so the client
//     can offer "Keep this plan" / "Delete it" (DELETE /api/plans/:id).
// A workout with nothing logged (after that prune, no set with reps > 0,
// weight > 0 or a time > 0) is not finished: 409 { code: 'empty_workout' } and the whole
// transaction is rolled back, so the planned rows are still there. The client
// offers to discard it (DELETE /api/sessions/:id) or go back and log a set.
router.patch('/:id/finish', async (req, res) => {
  try {
    const keptPlan = await withTransaction(async (client, { rollback }) => {
      const result = await client.query(
        'UPDATE sessions SET finished_at = NOW() WHERE id = $1 AND user_id = $2 AND finished_at IS NULL',
        [req.params.id, req.userId],
      );
      if (result.rowCount === 0) {
        await rollback();
        const exists = await client.query('SELECT 1 FROM sessions WHERE id = $1 AND user_id = $2', [
          req.params.id,
          req.userId,
        ]);
        if (!exists.rows.length) return res.status(404).json(NOT_FOUND);
        return res.json({ ok: true });
      }
      // 0. Fields of the wrong kind on an unsaved row are dropped (a timed
      //    exercise never stores reps, a reps one never a time) — whatever the
      //    row's history (old planned targets, a type change).
      await client.query(
        `UPDATE sets st SET
           reps = CASE WHEN ${SE_TIMED_SQL} THEN NULL ELSE st.reps END,
           target_reps = CASE WHEN ${SE_TIMED_SQL} THEN NULL ELSE st.target_reps END,
           duration_sec = CASE WHEN ${SE_TIMED_SQL} THEN st.duration_sec ELSE NULL END,
           target_duration = CASE WHEN ${SE_TIMED_SQL} THEN st.target_duration ELSE NULL END,
           distance = CASE WHEN ${SE_CARDIO_SQL} THEN st.distance ELSE NULL END,
           incline = CASE WHEN ${SE_CARDIO_SQL} THEN st.incline ELSE NULL END,
           target_distance = CASE WHEN ${SE_CARDIO_SQL} THEN st.target_distance ELSE NULL END,
           target_incline = CASE WHEN ${SE_CARDIO_SQL} THEN st.target_incline ELSE NULL END
           FROM session_exercises se
          WHERE st.session_exercise_id = se.id AND se.session_id = $1 AND st.saved_at IS NULL`,
        [req.params.id],
      );
      // 1a. reps exercises
      await client.query(
        `UPDATE sets st SET reps = COALESCE(st.reps, st.target_reps),
                            weight = COALESCE(st.weight, st.target_weight, 0)
           FROM session_exercises se
          WHERE st.session_exercise_id = se.id AND se.session_id = $1 AND NOT ${SE_TIMED_SQL}
            AND st.target_reps IS NOT NULL AND st.saved_at IS NULL
            AND ((st.reps IS NULL) <> (st.weight IS NULL))`,
        [req.params.id],
      );
      // 1b. timed exercises
      await client.query(
        `UPDATE sets st SET duration_sec = COALESCE(st.duration_sec, st.target_duration),
                            weight = COALESCE(st.weight, st.target_weight)
           FROM session_exercises se
          WHERE st.session_exercise_id = se.id AND se.session_id = $1 AND ${SE_TIMED_SQL} AND NOT ${SE_CARDIO_SQL}
            AND st.target_duration IS NOT NULL AND st.saved_at IS NULL
            AND ((st.duration_sec IS NULL) <> (st.weight IS NULL))`,
        [req.params.id],
      );
      // 1c. cardio: something typed → blanks from the targets (as "save" does)
      await client.query(
        `UPDATE sets st SET duration_sec = COALESCE(st.duration_sec, st.target_duration),
                            distance = COALESCE(st.distance, st.target_distance),
                            incline = COALESCE(st.incline, st.target_incline)
           FROM session_exercises se
          WHERE st.session_exercise_id = se.id AND se.session_id = $1 AND ${SE_CARDIO_SQL}
            AND st.target_duration IS NOT NULL AND st.saved_at IS NULL
            AND (st.duration_sec IS NOT NULL OR st.distance IS NOT NULL OR st.incline IS NOT NULL)`,
        [req.params.id],
      );
      // 1d. drops (db/drops.js) with reps (or a time) typed and no weight take
      //     their target weight (the live card's suggestion, or the plan's), as
      //     "save" would. A drop's weight is its point.
      await client.query(
        `UPDATE sets st SET weight = st.target_weight
           FROM session_exercises se
          WHERE st.session_exercise_id = se.id AND se.session_id = $1
            AND st.parent_set_id IS NOT NULL AND st.saved_at IS NULL
            AND st.weight IS NULL AND st.target_weight IS NOT NULL
            AND (CASE WHEN ${SE_TIMED_SQL} THEN COALESCE(st.duration_sec, 0) > 0 ELSE COALESCE(st.reps, 0) > 0 END)`,
        [req.params.id],
      );
      // 1e. an untouched planned set whose drop has reps (a time) typed is
      //     done as planned: it takes its targets, as tapping the drop's "save"
      //     would (it saves the set first). Otherwise step 2 would prune it and
      //     take the typed drop with it.
      await client.query(
        `UPDATE sets st SET
           reps = CASE WHEN ${SE_TIMED_SQL} THEN st.reps ELSE st.target_reps END,
           duration_sec = CASE WHEN ${SE_TIMED_SQL} THEN st.target_duration ELSE st.duration_sec END,
           weight = COALESCE(st.weight, st.target_weight, CASE WHEN ${SE_TIMED_SQL} THEN NULL ELSE 0 END)
           FROM session_exercises se
          WHERE st.session_exercise_id = se.id AND se.session_id = $1
            AND st.parent_set_id IS NULL AND st.saved_at IS NULL AND NOT ${LOGGED_SQL}
            AND (CASE WHEN ${SE_TIMED_SQL} THEN st.target_duration IS NOT NULL ELSE st.target_reps IS NOT NULL END)
            AND EXISTS (SELECT 1 FROM sets d WHERE d.parent_set_id = st.id
                         AND (CASE WHEN ${SE_TIMED_SQL} THEN COALESCE(d.duration_sec, 0) > 0 ELSE COALESCE(d.reps, 0) > 0 END))`,
        [req.params.id],
      );
      // 2. prune unsaved rows holding nothing logged (kind-specific, LOGGED_SQL).
      //    A pruned set takes its drops with it (FK ON DELETE CASCADE); a drop
      //    with nothing logged goes too. A typed weight alone is not a drop.
      const pruned = await client.query(
        `DELETE FROM sets st USING session_exercises se
          WHERE st.session_exercise_id = se.id AND se.session_id = $1
            AND st.saved_at IS NULL
            AND (NOT ${LOGGED_SQL} OR (st.parent_set_id IS NOT NULL AND NOT ${SE_TIMED_SQL} AND COALESCE(st.reps, 0) = 0))
          RETURNING st.session_exercise_id`,
        [req.params.id],
      );
      const touched = [...new Set(pruned.rows.map((r) => r.session_exercise_id))];
      if (touched.length) {
        await client.query(
          `DELETE FROM session_exercises se
            WHERE se.id = ANY($1) AND se.session_id = $2
              AND NOT EXISTS (SELECT 1 FROM sets st WHERE st.session_exercise_id = se.id)`,
          [touched, req.params.id],
        );
        // A superset that lost an exercise this way may be down to one.
        await normalizeSupersets(client, req.params.id);
      }
      if (!(await hasLoggedSet(client, req.params.id))) {
        await rollback();
        return res.status(409).json({ error: 'nothing logged in this workout', code: 'empty_workout' });
      }
      const kept = await client.query('SELECT id FROM plans WHERE started_session_id = $1 AND user_id = $2', [
        req.params.id,
        req.userId,
      ]);
      return kept.rows.length ? { keptPlanId: kept.rows[0].id } : {};
    });
    if (keptPlan) res.json({ ok: true, ...keptPlan });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to finish session' });
  }
});

// DELETE /api/sessions/:id — delete one of this user's workouts (with its
// exercises and sets). A finished workout only within its edit window.
// ?discard=1     — throw away a LIVE workout: 409 { code: 'already_finished' }
//                  if it was finished meanwhile (e.g. on another device).
// ?discard=empty — same, and only if nothing is logged in it (no set with
//                  reps > 0, weight > 0 or a time > 0): else 409 { code: 'has_sets' }.
// Either way a one-off plan it was started from comes back (plans FK ON
// DELETE SET NULL); the response says so with planRestored.
router.delete('/:id', async (req, res) => {
  if (req.query.discard !== undefined) return discardSession(req, res);
  try {
    const r = await pool.query(`SELECT ${EDIT_STATE_SQL(3)} FROM sessions s WHERE s.id = $1 AND s.user_id = $2`, [
      req.params.id,
      req.userId,
      EDIT_WINDOW_DAYS,
    ]);
    if (!r.rows.length) return res.status(404).json(NOT_FOUND);
    if (r.rows[0].closed) return res.status(403).json(EDIT_WINDOW_CLOSED);
    await pool.query('DELETE FROM sessions WHERE id = $1 AND user_id = $2', [req.params.id, req.userId]);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to delete workout' });
  }
});

async function discardSession(req, res) {
  const mode = req.query.discard;
  if (mode !== '1' && mode !== 'empty') return res.status(400).json({ error: "discard must be '1' or 'empty'" });
  try {
    const discarded = await withTransaction(async (client, { rollback }) => {
      const s = await client.query('SELECT finished_at FROM sessions WHERE id = $1 AND user_id = $2 FOR UPDATE', [
        req.params.id,
        req.userId,
      ]);
      const fail = async (status, body) => {
        await rollback();
        res.status(status).json(body);
      };
      if (!s.rows.length) return fail(404, NOT_FOUND);
      if (s.rows[0].finished_at) return fail(409, ALREADY_FINISHED);
      if (mode === 'empty' && (await hasLoggedSet(client, req.params.id))) {
        return fail(409, { error: 'this workout has logged sets', code: 'has_sets' });
      }
      // Only the caller's own plan can point at their workout (a friend's plan
      // started as a copy never does), but scope it anyway.
      const plan = await client.query('SELECT 1 FROM plans WHERE started_session_id = $1 AND user_id = $2', [
        req.params.id,
        req.userId,
      ]);
      await client.query('DELETE FROM sessions WHERE id = $1 AND user_id = $2', [req.params.id, req.userId]);
      return { planRestored: plan.rows.length > 0 };
    });
    if (discarded) res.json({ ok: true, ...discarded });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to discard workout' });
  }
}

// POST /api/sessions/:id/exercises — add an exercise to this user's session
// body: { id: string, name: string (trimmed, Title Cased; 1–60 chars),
//         tracks?: 'reps_weight' | 'time' | 'time_weight' | 'cardio', unit?: 'mi' | 'km' | 'm' }
// 200 { ok, id, name, tracks, unit? } — `name` is the name as stored, so the client can show it.
// A cardio exercise also gets a distance `unit`: the one sent, else the
// library's, else mi (copied, like tracks).
// `tracks` (what its sets log) is copied onto this workout's exercise: the one
// sent, else the library's for that name, else reps + lb. It stays as it is
// for this workout even if the library changes later.
// `position` is assigned here as (highest in the session) + 1, so removing an
// exercise never frees a slot that a later add would reuse. A client-sent
// `position` is ignored (older clients sent their local count, which repeated).
// An exercise appears at most once per session, compared ignoring case:
//   - 409 { error, id, name } if the session already has that name under a
//     different id (id/name = the existing entry, so the client can jump to it).
//   - 200 if this exact { id, name } is already there — a re-sent request
//     (e.g. a retry after a dropped response) is idempotent, not an error.
//   - 409 if `id` is already used by a different exercise.
// The session row is locked (FOR UPDATE) for the check + insert, so two
// concurrent adds of the same name to one session can't both get in.
//
// Superset ("+ superset" on a card): with `supersetWith` (an exercise id of
// this workout) the new exercise is linked to it: it goes right after that
// exercise's superset (or after the exercise itself) and both get the same
// superset_id — the anchor's existing one, else `supersetId` (a client-made
// group id, so the client already knows it), else a new one. 404 if the
// anchor isn't in this workout. Response adds { supersetId }.
router.post('/:id/exercises', async (req, res) => {
  const { id } = req.body;
  if (!id) return res.status(400).json({ error: 'id required' });
  const { name, error } = parseExerciseName(req.body.name);
  if (error) return res.status(400).json({ error });
  const anchorId = req.body.supersetWith;
  if (anchorId !== undefined && anchorId !== null && (typeof anchorId !== 'string' || !anchorId)) {
    return res.status(400).json({ error: 'supersetWith must be an exercise id' });
  }
  const { tracks: wantTracks, error: tErr } = parseTracks(req.body.tracks);
  if (tErr) return res.status(400).json({ error: tErr });
  const { unit: wantUnit, error: uErr } = parseUnit(req.body.unit);
  if (uErr) return res.status(400).json({ error: uErr });
  const wantGid = req.body.supersetId;
  if (wantGid !== undefined && wantGid !== null && (typeof wantGid !== 'string' || !GROUP_ID_RE.test(wantGid))) {
    return res.status(400).json({ error: 'bad superset group id' });
  }
  try {
    const added = await withTransaction(async (client, { rollback }) => {
      const sess = await client.query(
        `SELECT ${EDIT_STATE_SQL(3)} FROM sessions s WHERE s.id = $1 AND s.user_id = $2 FOR UPDATE`,
        [req.params.id, req.userId, EDIT_WINDOW_DAYS],
      );
      if (!sess.rows.length) {
        await rollback();
        return res.status(404).json(NOT_FOUND);
      }
      const state = sess.rows[0];
      if (isLive(req) && state.finished) {
        await rollback();
        return res.status(409).json(ALREADY_FINISHED);
      }
      if (state.closed) {
        await rollback();
        return res.status(403).json(EDIT_WINDOW_CLOSED);
      }
      const dup = await client.query(
        `SELECT id, session_id, name FROM session_exercises
          WHERE id = $1 OR (session_id = $2 AND lower(name) = lower($3))`,
        [id, req.params.id, name],
      );
      if (dup.rows.length) {
        await rollback();
        const same = dup.rows.find((r) => r.id === id);
        if (same && same.session_id === req.params.id && same.name.toLowerCase() === name.toLowerCase()) {
          // replay of an add that already succeeded
          const g = await client.query(
            'SELECT superset_id, tracks, distance_unit FROM session_exercises WHERE id = $1',
            [id],
          );
          const stored = g.rows[0] || {};
          return res.json({
            ok: true,
            id,
            name: same.name,
            tracks: tracksOf(stored.tracks),
            ...cardioExFields(stored),
            ...(stored.superset_id ? { supersetId: stored.superset_id } : {}),
          });
        }
        if (same) return res.status(409).json({ error: 'exercise id already in use' });
        return res.status(409).json({
          error: 'that exercise is already in this workout',
          id: dup.rows[0].id,
          name: dup.rows[0].name,
        });
      }
      const lib = await libraryKind(client, name);
      const tracks = wantTracks || lib.tracks;
      const unit = seUnit(tracks, wantUnit, lib.unit);
      let supersetId = null;
      if (anchorId) {
        // "Right after the anchor's group" needs distinct positions (old data
        // can hold ties).
        await renumberPositions(client, req.params.id);
        const anc = await client.query(
          'SELECT id, superset_id, position FROM session_exercises WHERE id = $1 AND session_id = $2',
          [anchorId, req.params.id],
        );
        if (!anc.rows.length) {
          await rollback();
          return res.status(404).json(NOT_FOUND);
        }
        const anchor = anc.rows[0];
        supersetId = anchor.superset_id || wantGid || newGroupId();
        // Right after the anchor's group (contiguous, so its last position).
        const groupEnd = anchor.superset_id
          ? (
              await client.query(
                'SELECT MAX(position) AS p FROM session_exercises WHERE session_id = $1 AND superset_id = $2',
                [req.params.id, anchor.superset_id],
              )
            ).rows[0].p
          : anchor.position;
        await client.query(
          'UPDATE session_exercises SET position = position + 1 WHERE session_id = $1 AND position > $2',
          [req.params.id, groupEnd],
        );
        await client.query('UPDATE session_exercises SET superset_id = $1 WHERE id = $2', [supersetId, anchorId]);
        await client.query(
          'INSERT INTO session_exercises (id, session_id, name, position, superset_id, tracks, distance_unit) VALUES ($1, $2, $3, $4, $5, $6, $7)',
          [id, req.params.id, name, groupEnd + 1, supersetId, tracks, unit],
        );
        await normalizeSupersets(client, req.params.id);
        // What is stored now (normalizing may have changed it), never a stale id.
        supersetId = (await client.query('SELECT superset_id FROM session_exercises WHERE id = $1', [id])).rows[0]
          .superset_id;
      } else {
        // Session row is locked, so MAX is stable for this insert.
        await client.query(
          `INSERT INTO session_exercises (id, session_id, name, position, tracks, distance_unit)
           SELECT $1, $2, $3, COALESCE(MAX(position) + 1, 0), $4, $5
             FROM session_exercises WHERE session_id = $2`,
          [id, req.params.id, name, tracks, unit],
        );
      }
      if (state.finished) {
        await client.query('UPDATE sessions SET edited_at = NOW() WHERE id = $1', [req.params.id]);
      }
      return { tracks, ...(unit ? { unit } : {}), ...(supersetId ? { supersetId } : {}) };
    });
    if (added) res.json({ ok: true, id, name, ...added });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to add exercise' });
  }
});

// PUT /api/sessions/:id/exercises/order — reorder the exercises of this
// user's LIVE workout. body: { ids: [every exercise id of the workout, in the
// new order] }. One transaction with the session row locked; positions become
// 0..n-1 in that order. Sets belong to their exercise, so saved sets, unsaved
// rows and typed values all move with it. The order is what the finished
// workout keeps (history reads ORDER BY position).
// 400 bad body, or { code: 'order_mismatch' } if the list isn't exactly the
// workout's exercises (an unknown/other session's id, a duplicate, or one
// missing — e.g. this screen is stale): nothing changes.
// 404 not the caller's workout, 409 { code: 'already_finished' }.
// Supersets (link / unlink / split) are saved through the same call, so they
// queue behind (and never race) a reorder: optional `supersets` =
// { <exId>: <groupId> } for every LINKED exercise (client-made group ids; an
// exercise left out is not linked; {} = no supersets). Each group must be
// contiguous in `ids` (else 400 { code: 'superset_split' }); a group of one
// is stored as not linked. Without `supersets` the stored groups are kept
// (re-checked against the new order: a group that is no longer contiguous is
// split into its runs).
router.put('/:id/exercises/order', async (req, res) => {
  const ids = req.body && req.body.ids;
  if (
    !Array.isArray(ids) ||
    !ids.length ||
    ids.length > MAX_ORDER_IDS ||
    !ids.every((x) => typeof x === 'string' && x)
  ) {
    return res.status(400).json({ error: 'ids must be a list of exercise ids' });
  }
  let groups = null;
  if (req.body.supersets !== undefined) {
    const parsed = parseSupersetMap(req.body.supersets, ids);
    if (parsed.error)
      return res.status(400).json({ error: parsed.error, ...(parsed.code ? { code: parsed.code } : {}) });
    groups = parsed.map;
  }
  try {
    const done = await withTransaction(async (client, { rollback }) => {
      const fail = async (status, body) => {
        await rollback();
        res.status(status).json(body);
      };
      const sess = await client.query('SELECT finished_at FROM sessions WHERE id = $1 AND user_id = $2 FOR UPDATE', [
        req.params.id,
        req.userId,
      ]);
      if (!sess.rows.length) return fail(404, NOT_FOUND);
      if (sess.rows[0].finished_at) return fail(409, ALREADY_FINISHED);
      const cur = await client.query('SELECT id FROM session_exercises WHERE session_id = $1', [req.params.id]);
      const have = new Set(cur.rows.map((r) => r.id));
      if (new Set(ids).size !== ids.length || ids.length !== have.size || !ids.every((x) => have.has(x))) {
        return fail(400, { error: "the list doesn't match this workout's exercises", code: 'order_mismatch' });
      }
      await setExercisePositions(client, req.params.id, ids);
      if (groups) {
        await client.query(
          `UPDATE session_exercises se SET superset_id = g.gid,
                  round_offset = CASE WHEN g.gid IS NULL OR g.gid IS DISTINCT FROM se.superset_id THEN NULL ELSE se.round_offset END
             FROM unnest($2::text[], $3::text[]) AS g(id, gid)
            WHERE se.id = g.id AND se.session_id = $1`,
          [req.params.id, [...groups.keys()], [...groups.values()]],
        );
      }
      await normalizeSupersets(client, req.params.id);
      return true;
    });
    if (done) res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to reorder exercises' });
  }
});

// POST /api/sessions/:id/exercises/:exId/swap — swap an exercise of this
// user's LIVE workout for another one (e.g. the bench is taken).
// body: { name } — validated like any exercise name (Title Cased, 1–60 chars).
// One transaction; the session, the exercise and its sets are locked, so a set
// can't be saved halfway through. Saved sets (saved_at set) NEVER move: they
// were done on the old exercise and stay there for history, PRs, stats and the
// leaderboard. Every unsaved row (planned target rows included) moves to the
// new exercise, keeping its typed / target reps; its weight (typed and target)
// is cleared, since a weight for a different movement means nothing.
//   - no saved sets, new name not in the workout → 'renamed': the exercise is
//     renamed in place (same id, same position, same rows).
//   - some saved sets, new name not in the workout → 'split': the old exercise
//     keeps only its saved sets and a new exercise is inserted right after it
//     with the unsaved rows (none → it starts empty, like a normal add).
//   - new name already in the workout (any casing) → 'merged': the unsaved rows
//     are appended to that exercise; the old one keeps its saved sets, or is
//     removed if it had none.
// What the new exercise logs: body `tracks` if sent, else the library's (as
// for an add). When the rows move between exercises that log different things
// (reps ↔ time), their typed/target reps and times are cleared too: 8 reps
// mean nothing as a plank. Likewise a typed/target distance and incline are
// cleared unless the new exercise is cardio in the same unit (2 mi is not
// 2 m). Saved sets are never touched.
// 200 { ok, mode, exerciseId (where the rows went), session (as GET /active) }.
// 400 bad name / same exercise, 404 not the caller's, 409 already_finished.
// A retry after success is harmless: nothing unsaved is left to move.
router.post('/:id/exercises/:exId/swap', async (req, res) => {
  const { name, error } = parseExerciseName(req.body && req.body.name);
  if (error) return res.status(400).json({ error });
  const { tracks: wantTracks, error: tErr } = parseTracks(req.body.tracks);
  if (tErr) return res.status(400).json({ error: tErr });
  const { unit: wantUnit, error: uErr } = parseUnit(req.body.unit);
  if (uErr) return res.status(400).json({ error: uErr });
  try {
    const swapped = await withTransaction(async (client, { rollback }) => {
      const fail = async (status, body) => {
        await rollback();
        res.status(status).json(body);
      };
      const sess = await client.query('SELECT finished_at FROM sessions WHERE id = $1 AND user_id = $2 FOR UPDATE', [
        req.params.id,
        req.userId,
      ]);
      if (!sess.rows.length) return fail(404, NOT_FOUND);
      // Finished first: finish may have pruned this very exercise, and the
      // client must hear "finished", not "gone".
      if (sess.rows[0].finished_at) return fail(409, ALREADY_FINISHED);
      const src = await client.query(
        'SELECT id, name, position, superset_id, round_offset, tracks, distance_unit FROM session_exercises WHERE id = $1 AND session_id = $2 FOR UPDATE',
        [req.params.exId, req.params.id],
      );
      if (!src.rows.length) return fail(404, NOT_FOUND);
      const from = src.rows[0];
      if (from.name.toLowerCase() === name.toLowerCase()) {
        return fail(400, { error: 'pick a different exercise to swap to' });
      }
      // Every row is locked; drops (db/drops.js) never count as sets here.
      const allRows = await client.query(
        `SELECT id, saved_at, parent_set_id FROM sets WHERE session_exercise_id = $1 ${BY_POSITION} FOR UPDATE`,
        [from.id],
      );
      const normalSets = allRows.rows.filter((r) => !r.parent_set_id);
      const savedCount = normalSets.filter((r) => r.saved_at).length;
      const dup = await client.query(
        'SELECT id, tracks, distance_unit FROM session_exercises WHERE session_id = $1 AND id <> $2 AND lower(name) = lower($3) FOR UPDATE',
        [req.params.id, from.id, name],
      );
      const lib = await libraryKind(client, name);
      const toTracks = wantTracks || lib.tracks;
      const toUnit = seUnit(toTracks, wantUnit, lib.unit);
      const clearFor = (t, u) => clearMovedFieldsSql(from, t, u);

      // Move every unsaved set of `from` to exercise `to`, after its rows. Its
      // drops go with it (FK ON UPDATE CASCADE) and are cleared the same way —
      // or deleted if `to` logs no weight (no drops there). Unsaved drops of a
      // SAVED set stay with that set.
      const moveUnsaved = async (to, toT, toU) => {
        const moved = await client.query(
          `UPDATE sets SET session_exercise_id = $2, weight = NULL, target_weight = NULL${clearFor(toT, toU)},
                  position = position + (SELECT COALESCE(MAX(position) + 1, 0) FROM sets WHERE session_exercise_id = $2)
            WHERE session_exercise_id = $1 AND saved_at IS NULL AND parent_set_id IS NULL
            RETURNING id`,
          [from.id, to],
        );
        await fixDrops(
          moved.rows.map((r) => r.id),
          toT,
          toU,
        );
      };
      // Drops of the sets `ids` (all unsaved, now under an exercise of type t).
      const fixDrops = async (ids, t, u) => {
        if (!ids.length) return;
        if (!canDrop(t)) await client.query('DELETE FROM sets WHERE parent_set_id = ANY($1)', [ids]);
        else
          await client.query(
            `UPDATE sets SET weight = NULL, target_weight = NULL${clearFor(t, u)} WHERE parent_set_id = ANY($1)`,
            [ids],
          );
      };

      let mode, exerciseId;
      if (dup.rows.length) {
        mode = 'merged';
        exerciseId = dup.rows[0].id;
        await moveUnsaved(exerciseId, dup.rows[0].tracks, dup.rows[0].distance_unit);
        if (!savedCount) await client.query('DELETE FROM session_exercises WHERE id = $1', [from.id]);
      } else if (!savedCount) {
        mode = 'renamed';
        exerciseId = from.id;
        await client.query('UPDATE session_exercises SET name = $1, tracks = $3, distance_unit = $4 WHERE id = $2', [
          name,
          from.id,
          toTracks,
          toUnit,
        ]);
        await client.query(
          `UPDATE sets SET weight = NULL, target_weight = NULL${clearFor(toTracks, toUnit)}
            WHERE session_exercise_id = $1 AND saved_at IS NULL`,
          [from.id],
        );
        if (!canDrop(toTracks))
          await client.query('DELETE FROM sets WHERE session_exercise_id = $1 AND parent_set_id IS NOT NULL', [
            from.id,
          ]);
      } else {
        mode = 'split';
        exerciseId = newId();
        await client.query(
          'UPDATE session_exercises SET position = position + 1 WHERE session_id = $1 AND position > $2',
          [req.params.id, from.position],
        );
        await client.query(
          'INSERT INTO session_exercises (id, session_id, name, position, tracks, distance_unit) VALUES ($1, $2, $3, $4, $5, $6)',
          [exerciseId, req.params.id, name, from.position + 1, toTracks, toUnit],
        );
        await moveUnsaved(exerciseId, toTracks, toUnit);
        // Mid-superset (some rounds done): the old exercise keeps its saved
        // sets and LEAVES the superset, as a normal card right above it; the
        // replacement takes its place in the group and continues at the next
        // unfinished round (round_offset), lined up with its partners.
        // Its first round = the round of the first UNSAVED row (rounds 1 and 3
        // saved, 2 not → it starts at round 2); its rows follow on from there.
        if (from.superset_id) {
          const firstUnsaved = normalSets.findIndex((r) => !r.saved_at);
          await swapOutOfSuperset(
            client,
            req.params.id,
            from,
            exerciseId,
            firstUnsaved === -1 ? normalSets.length : firstUnsaved,
          );
        }
      }
      // merged away: its superset may be down to one exercise.
      await normalizeSupersets(client, req.params.id);
      return { mode, exerciseId };
    });
    if (!swapped) return;
    const session = await fetchSession(req.params.id, req.userId);
    res.json({ ok: true, ...swapped, session });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to swap exercise' });
  }
});

// DELETE /api/sessions/:id/exercises/:exId — remove exercise from this user's session
router.delete('/:id/exercises/:exId', async (req, res) => {
  try {
    if (await liveWriteToFinished(req, res)) return;
    const state = await editGate(res, req.params.id, req.params.exId, req.userId);
    if (!state) return;
    // One statement (one transaction): the delete, and — removing one of a
    // superset of two — the other goes back to a normal exercise. The
    // sub-select sees the rows as they were before the delete, so it leaves
    // the deleted one out by id.
    const gone = await pool.query(
      `WITH gone AS (
         DELETE FROM session_exercises WHERE id = $1 AND session_id = $2 AND ${LIVE_SQL(3, 2)}
         RETURNING id, superset_id
       ), lone AS (
         UPDATE session_exercises se SET superset_id = NULL, round_offset = NULL
           FROM gone
          WHERE gone.superset_id IS NOT NULL AND se.session_id = $2
            AND se.superset_id = gone.superset_id AND se.id <> gone.id
            AND (SELECT count(*) FROM session_exercises o
                  WHERE o.session_id = $2 AND o.superset_id = gone.superset_id AND o.id <> gone.id) = 1
          RETURNING se.id
       )
       SELECT id FROM gone`,
      [req.params.exId, req.params.id, isLive(req)],
    );
    if (!gone.rowCount && (await liveZeroRows(req, res))) return;
    await markEdited(req.params.id, state);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to remove exercise' });
  }
});

// Planned-row targets (POST .../sets): valid values and the 400 messages.
const isTargetReps = (n) => Number.isInteger(n) && n >= 1 && n <= MAX_TARGET_REPS;
const isTargetDuration = (n) => Number.isInteger(n) && n >= 1 && n <= MAX_DURATION;
const isTargetWeight = (n) => typeof n === 'number' && n >= 0 && n <= MAX_WEIGHT;
const TARGET_ERRORS = Object.freeze({
  liveOnly: 'targetReps/targetDuration/targetWeight are for a live workout (?live=1)',
  repsAndDuration: 'a planned row has targetReps or targetDuration, not both',
  reps: `targetReps must be a whole number from 1 to ${MAX_TARGET_REPS}`,
  duration: `targetDuration must be a whole number of seconds from 1 to ${MAX_DURATION}`,
  weight: `targetWeight must be 0–${MAX_WEIGHT}, with targetReps or targetDuration`,
});

// A target of the wrong kind for an exercise that logs `tracks`: its 400
// message, or null.
function targetKindError(tracks, tReps, tDur) {
  if (tReps !== null && isTimed(tracks)) return 'this exercise logs time: use targetDuration';
  if (tDur !== null && !isTimed(tracks)) return "this exercise doesn't log time: use targetReps";
  return null;
}

// POST /api/sessions/:id/exercises/:exId/sets — add a set
// body: { id: string }
// `position` is (highest in the exercise) + 1, assigned here for the same reason
// as exercises; a client-sent `position` is ignored. Two truly concurrent adds
// could tie, which the created_at/id tiebreak in the read query orders stably.
// Optional targetReps (1–100) / targetWeight (0–9999.99): a planned row, as
// starting a plan makes (placeholders; "save" fills blanks from them). Used
// when a typed line ("Dips 3x10 + Push-Up 3x10") is added to a live workout.
// A timed exercise's planned row has targetDuration (seconds, 1–35999)
// instead of targetReps ("Plank 3x0:30 @ 10"). A cardio exercise's planned row
// may add targetDistance (> 0, in its unit) and targetIncline (0–40 %) to its
// targetDuration ("Treadmill 20:00, 1.5 mi, 8%").
//
// Drop sets (db/drops.js): with `parentSetId` (a normal set of this exercise)
// the new row is a DROP of that set: done straight after it, no rest. Only on
// an exercise that logs a weight (reps + lb, time + lb; else 400
// { code: 'no_drops' }), never a drop of a drop (400), at most MAX_DROPS (3)
// per set (400 { code: 'too_many_drops' }). Works live and in the edit flow.
// Its targets: targetReps / targetDuration as above, and targetWeight may be
// sent alone (the live card's suggested weight, ~15% lighter: blanks take it
// on save and at finish). Re-sending the same { id, parentSetId } is a 200
// no-op. 200 { ok, id, dropIndex }.
router.post('/:id/exercises/:exId/sets', async (req, res) => {
  const { id } = req.body;
  if (!id) return res.status(400).json({ error: 'id required' });
  const parentId = req.body.parentSetId ?? null;
  if (parentId !== null && (typeof parentId !== 'string' || !parentId)) {
    return res.status(400).json({ error: 'parentSetId must be a set id' });
  }
  if (parentId !== null) return addDrop(req, res, id, parentId);
  const tReps = req.body.targetReps ?? null,
    tWeight = req.body.targetWeight ?? null;
  const tDur = req.body.targetDuration ?? null;
  const tDist = req.body.targetDistance ?? null,
    tInc = req.body.targetIncline ?? null;
  // Planned rows only in a live workout: the edit-a-finished-workout flow never makes them.
  if ((tReps !== null || tWeight !== null || tDur !== null || tDist !== null || tInc !== null) && !isLive(req)) {
    return res.status(400).json({ error: TARGET_ERRORS.liveOnly });
  }
  if (tReps !== null && tDur !== null) return res.status(400).json({ error: TARGET_ERRORS.repsAndDuration });
  if (tReps !== null && !isTargetReps(tReps)) return res.status(400).json({ error: TARGET_ERRORS.reps });
  if (tDur !== null && !isTargetDuration(tDur)) return res.status(400).json({ error: TARGET_ERRORS.duration });
  if (tWeight !== null && ((tReps === null && tDur === null) || !isTargetWeight(tWeight))) {
    return res.status(400).json({ error: TARGET_ERRORS.weight });
  }
  // Rounded first (what NUMERIC(7,2) stores): 0.001 would become 0.
  if (tDist !== null && (tDur === null || typeof tDist !== 'number' || !(round2(tDist) > 0 && tDist <= MAX_DISTANCE))) {
    return res
      .status(400)
      .json({ error: `targetDistance must be more than 0 and at most ${MAX_DISTANCE}, with targetDuration` });
  }
  if (tInc !== null && (tDur === null || typeof tInc !== 'number' || !(tInc >= 0 && tInc <= MAX_INCLINE))) {
    return res.status(400).json({ error: `targetIncline must be 0–${MAX_INCLINE}, with targetDuration` });
  }
  try {
    if (await liveWriteToFinished(req, res)) return;
    const state = await editGate(res, req.params.id, req.params.exId, req.userId);
    if (!state) return;
    const kindError = targetKindError(state.tracks, tReps, tDur);
    if (kindError) return res.status(400).json({ error: kindError });
    if (tWeight !== null && !fieldsOf(state.tracks).includes('weight')) {
      return res.status(400).json({ error: "this exercise doesn't log weight: no targetWeight", code: 'wrong_field' });
    }
    if ((tDist !== null || tInc !== null) && !isCardio(state.tracks)) {
      return res
        .status(400)
        .json({ error: "this exercise isn't cardio: no targetDistance / targetIncline", code: 'wrong_field' });
    }
    const ins = await pool.query(
      `INSERT INTO sets (id, session_exercise_id, position, target_reps, target_weight, target_duration, target_distance, target_incline)
       SELECT $1, $2, COALESCE(MAX(position) + 1, 0), $5::integer, $6::numeric, $7::integer, $8::numeric, $9::numeric
         FROM sets WHERE session_exercise_id = $2
       HAVING ${LIVE_SQL(3, 4)}`,
      [
        id,
        req.params.exId,
        isLive(req),
        req.params.id,
        tReps,
        tReps === null && tDur === null ? null : tWeight,
        tDur,
        tDist === null ? null : round2(tDist),
        tInc === null ? null : round1(tInc),
      ],
    );
    if (!ins.rowCount) {
      if (await liveZeroRows(req, res)) return;
      return res.status(404).json(NOT_FOUND);
    }
    await markEdited(req.params.id, state);
    res.json({ ok: true, id });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to add set' });
  }
});

// Targets of a planned row (POST .../sets): { tReps, tWeight, tDur } or { error }.
// `drop`: a drop may carry a target weight alone (see the route above).
function readSetTargets(body, live, drop = false) {
  const tReps = body.targetReps ?? null,
    tWeight = body.targetWeight ?? null;
  const tDur = body.targetDuration ?? null;
  if ((tReps !== null || tWeight !== null || tDur !== null) && !live) return { error: TARGET_ERRORS.liveOnly };
  if (tReps !== null && tDur !== null) return { error: TARGET_ERRORS.repsAndDuration };
  if (tReps !== null && !isTargetReps(tReps)) return { error: TARGET_ERRORS.reps };
  if (tDur !== null && !isTargetDuration(tDur)) return { error: TARGET_ERRORS.duration };
  if (tWeight !== null && ((!drop && tReps === null && tDur === null) || !isTargetWeight(tWeight))) {
    return { error: TARGET_ERRORS.weight };
  }
  return { tReps, tWeight: tWeight === null ? null : round2(tWeight), tDur };
}

// POST .../sets with parentSetId: add a drop (see the route's comment).
async function addDrop(req, res, id, parentId) {
  if (req.body.targetDistance != null || req.body.targetIncline != null) {
    return res.status(400).json({ error: 'a drop has no distance or incline', code: 'no_drops' });
  }
  const t = readSetTargets(req.body, isLive(req), true);
  if (t.error) return res.status(400).json({ error: t.error });
  try {
    if (await liveWriteToFinished(req, res)) return;
    const state = await editGate(res, req.params.id, req.params.exId, req.userId);
    if (!state) return;
    if (!canDrop(state.tracks)) {
      return res
        .status(400)
        .json({ error: 'drop sets are for exercises that log a weight (reps + lb, time + lb)', code: 'no_drops' });
    }
    const kindError = targetKindError(state.tracks, t.tReps, t.tDur);
    if (kindError) return res.status(400).json({ error: kindError });
    const added = await withTransaction(async (client, { rollback }) => {
      const fail = async (status, body) => {
        await rollback();
        res.status(status).json(body);
      };
      // Lock order: the session row first (FOR SHARE), then the parent set —
      // the order PATCH /finish takes them (its UPDATE sessions, then its
      // sets). Parent first deadlocked (40P01) with a finish in flight.
      // Held to COMMIT: a finish waits for this drop (and then prunes it if
      // empty), or this waits for the finish and answers already_finished.
      // test/finish-lock-order-integration.test.js
      const sess = await client.query('SELECT finished_at FROM sessions WHERE id = $1 AND user_id = $2 FOR SHARE', [
        req.params.id,
        req.userId,
      ]);
      if (!sess.rows.length) return fail(404, NOT_FOUND);
      if (isLive(req) && sess.rows[0].finished_at) return fail(409, ALREADY_FINISHED);
      // The parent set, locked: two drops added at once can't both pass the cap.
      const par = await client.query(
        'SELECT id, parent_set_id, position FROM sets WHERE id = $1 AND session_exercise_id = $2 FOR UPDATE',
        [parentId, req.params.exId],
      );
      if (!par.rows.length) {
        await rollback();
        return setMovedOr404(res, req.params.id, parentId, req.userId, client);
      }
      const parent = par.rows[0];
      if (parent.parent_set_id) return fail(400, { error: "a drop can't have drops of its own", code: 'drop_of_drop' });
      const have = await client.query(
        'SELECT id, parent_set_id, drop_index FROM sets WHERE parent_set_id = $1 ORDER BY drop_index',
        [parentId],
      );
      const replay = have.rows.find((r) => r.id === id);
      if (replay) {
        await rollback();
        return res.json({ ok: true, id, dropIndex: replay.drop_index });
      }
      if (have.rows.length >= MAX_DROPS) {
        return fail(400, { error: `a set can have at most ${MAX_DROPS} drops`, code: 'too_many_drops' });
      }
      const taken = await client.query('SELECT 1 FROM sets WHERE id = $1', [id]);
      if (taken.rows.length) return fail(409, { error: 'set id already in use' });
      const dropIndex = have.rows.length ? have.rows[have.rows.length - 1].drop_index + 1 : 1;
      // No live re-check needed: the session lock above keeps it unfinished.
      await client.query(
        `INSERT INTO sets (id, session_exercise_id, position, parent_set_id, drop_index, target_reps, target_weight, target_duration)
         VALUES ($1, $2, $3, $4, $5, $6::integer, $7::numeric, $8::integer)`,
        [id, req.params.exId, parent.position, parentId, dropIndex, t.tReps, t.tWeight, t.tDur],
      );
      return { dropIndex };
    });
    if (!added) return;
    await markEdited(req.params.id, state);
    res.json({ ok: true, id, dropIndex: added.dropIndex });
  } catch (err) {
    // A unique clash (the same id sent twice at once, or two drops racing for
    // one drop_index): never a 500. A re-sent add that won is a 200; anything
    // else is a 409 the client reloads on.
    if (err && err.code === '23505' && !res.headersSent) {
      try {
        const won = await pool.query(
          'SELECT drop_index FROM sets WHERE id = $1 AND parent_set_id = $2 AND session_exercise_id = $3',
          [id, parentId, req.params.exId],
        );
        if (won.rows.length) return res.json({ ok: true, id, dropIndex: won.rows[0].drop_index });
      } catch (e2) {
        console.error(e2);
      }
      return res
        .status(409)
        .json({ error: 'that drop clashed with another change — reload and try again', code: 'drop_conflict' });
    }
    console.error(err);
    if (!res.headersSent) res.status(500).json({ error: 'Failed to add drop' });
  }
}

// PATCH a set: what a field is called in a wrong_field message, and the
// fields a FINISHED workout's set may still clear (a cardio set's distance and
// incline are optional).
const FIELD_NOUN = Object.freeze({ duration: 'a time', distance: 'a distance', incline: 'an incline' });
const CLEARABLE_WHEN_FINISHED = Object.freeze(['distance', 'incline']);

// PATCH /api/sessions/:id/exercises/:exId/sets/:setId — update set fields
// body: { reps?: number|null, weight?: number|null, duration?: number|null,
//         distance?: number|null, incline?: number|null, savedAt?: string }
// duration: seconds (0–35999), for an exercise that logs time. distance (in
// the exercise's unit) / incline (%): cardio only, both optional. A value for a
// field the exercise doesn't log (reps on a plank, a time on bench press,
// weight on a time-only exercise) is a 400; null for it is allowed (a no-op
// clear).
// Only fields present in the body change: an omitted field keeps its value,
// an explicit null (or '') clears it. reps: whole number 0–9999; weight:
// 0–9999.99 (NUMERIC(6,2)); numeric strings are accepted. savedAt can be set
// but not cleared. Out-of-range or malformed values are a 400
// (see validation/setFields.js).
router.patch('/:id/exercises/:exId/sets/:setId', async (req, res) => {
  const { fields, error } = parseSetFields(req.body);
  if (error) return res.status(400).json({ error });
  const has = (k) => Object.prototype.hasOwnProperty.call(fields, k);
  try {
    if (await liveWriteToFinished(req, res)) return;
    const state = await ownsSessionExercise(req.params.id, req.params.exId, req.userId);
    // Exercise gone (e.g. merged away by a swap): the set may live on elsewhere.
    if (!state) return setMovedOr404(res, req.params.id, req.params.setId, req.userId);
    if (state.closed) return res.status(403).json(EDIT_WINDOW_CLOSED);
    // A FINISHED workout's stored values are never cleared by an edit (only a
    // live workout clears a field with null while you type): fix the value or
    // delete the set instead. Keeps a stray null from wiping a logged lift.
    // A cardio set's distance and incline are optional, so they can be cleared.
    const clearsLoggedValue = (f) => has(f) && fields[f] === null && !CLEARABLE_WHEN_FINISHED.includes(f);
    if (state.finished && ALL_FIELDS.some(clearsLoggedValue)) {
      return res
        .status(400)
        .json({ error: "a finished workout's set can't be cleared — enter a value or delete the set" });
    }
    // Only the fields this exercise logs (validation/tracking.js).
    const allowed = fieldsOf(state.tracks);
    const stray = ALL_FIELDS.find((f) => has(f) && fields[f] !== null && !allowed.includes(f));
    if (stray) {
      return res.status(400).json({
        error: `${FIELD_NOUN[stray] || stray} isn't logged for this exercise (it tracks ${TRACKING[tracksOf(state.tracks)].label})`,
        code: 'wrong_field',
      });
    }
    // Saving (savedAt sent) a set that would end up with neither reps nor
    // weight (both empty or 0) is refused: a 0 × 0 set is not a set. A timed
    // set needs a time > 0 (10 lb held for no time is not a set). Only the
    // "save" tap sends savedAt; typing and the finished-workout edit flow
    // don't, so neither is affected.
    // A drop (db/drops.js) is saved after its set: saving one whose set
    // isn't saved yet is a 400 { code: 'parent_unsaved' } (the live card saves
    // the set first). A reps drop needs reps > 0: 0 x 135 is not a drop.
    if (has('savedAt')) {
      const cur = await pool.query(
        `SELECT st.reps, st.weight, st.duration_sec, st.parent_set_id, p.saved_at AS parent_saved
           FROM sets st LEFT JOIN sets p ON p.id = st.parent_set_id
          WHERE st.id = $1 AND st.session_exercise_id = $2`,
        [req.params.setId, req.params.exId],
      );
      if (!cur.rows.length) return setMovedOr404(res, req.params.id, req.params.setId, req.userId);
      const val = (f, col) => (has(f) ? fields[f] : cur.rows[0][col]);
      if (cur.rows[0].parent_set_id && !cur.rows[0].parent_saved) {
        return res.status(400).json({ error: 'save the set before its drop', code: 'parent_unsaved' });
      }
      if (cur.rows[0].parent_set_id && !isTimed(state.tracks) && !(Number(val('reps', 'reps')) > 0)) {
        return res.status(400).json({ error: 'enter reps before saving the drop', code: 'empty_set' });
      }
      if (isTimed(state.tracks)) {
        if (!(Number(val('duration', 'duration_sec')) > 0)) {
          return res.status(400).json({ error: 'enter a time before saving the set', code: 'empty_set' });
        }
      } else if (!(Number(val('reps', 'reps')) > 0) && !(Number(val('weight', 'weight')) > 0)) {
        return res.status(400).json({ error: 'enter reps or weight before saving the set', code: 'empty_set' });
      }
    }
    // $1/$3 say whether reps/weight were sent; if so, $2/$4 (possibly null)
    // replace the stored value.
    const upd = await pool.query(
      `UPDATE sets SET
         reps     = CASE WHEN $1::boolean THEN $2::integer ELSE reps END,
         weight   = CASE WHEN $3::boolean THEN $4::numeric ELSE weight END,
         saved_at = COALESCE($5::timestamptz, saved_at),
         duration_sec = CASE WHEN $10::boolean THEN $11::integer ELSE duration_sec END,
         distance = CASE WHEN $12::boolean THEN $13::numeric ELSE distance END,
         incline  = CASE WHEN $14::boolean THEN $15::numeric ELSE incline END
       WHERE id = $6 AND session_exercise_id = $7 AND ${LIVE_SQL(8, 9)}`,
      [
        has('reps'),
        has('reps') ? fields.reps : null,
        has('weight'),
        has('weight') ? fields.weight : null,
        has('savedAt') ? fields.savedAt : null,
        req.params.setId,
        req.params.exId,
        isLive(req),
        req.params.id,
        has('duration'),
        has('duration') ? fields.duration : null,
        has('distance'),
        has('distance') ? fields.distance : null,
        has('incline'),
        has('incline') ? fields.incline : null,
      ],
    );
    // Nothing updated: the workout was finished meanwhile (live), or the row
    // isn't under this exercise (moved by a swap, or deleted). Never answer ok
    // for a save that saved nothing.
    if (!upd.rowCount) {
      if (await liveZeroRows(req, res)) return;
      return setMovedOr404(res, req.params.id, req.params.setId, req.userId);
    }
    await markEdited(req.params.id, state);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to update set' });
  }
});

// DELETE /api/sessions/:id/exercises/:exId/sets/:setId — remove a set
router.delete('/:id/exercises/:exId/sets/:setId', async (req, res) => {
  try {
    if (await liveWriteToFinished(req, res)) return;
    const state = await editGate(res, req.params.id, req.params.exId, req.userId);
    if (!state) return;
    const gone = await pool.query(`DELETE FROM sets WHERE id = $1 AND session_exercise_id = $2 AND ${LIVE_SQL(3, 4)}`, [
      req.params.setId,
      req.params.exId,
      isLive(req),
      req.params.id,
    ]);
    if (!gone.rowCount && (await liveZeroRows(req, res))) return;
    await markEdited(req.params.id, state);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to delete set' });
  }
});

module.exports = router;
