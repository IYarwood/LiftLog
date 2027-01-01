// Shared by the /api/sessions route modules (routes/sessions/*.js): error
// bodies, SQL fragments, the ownership / edit-window / live-write gates, and
// reading a whole session back. No routes here: see ./index.js.
const crypto = require('node:crypto');
const pool = require('../../db/pool');
const { cardioExFields, planExFields, setJson } = require('../../db/hydrate');
const { nestSets } = require('../../db/drops');
const { tracksOf, isTimed, isCardio, unitOf, TRACKING } = require('../../validation/tracking');
const { EDIT_WINDOW_DAYS, EDIT_CLOSED_MSG, editableUntil } = require('../../db/editWindow');
const { planOwnerName } = require('../../db/plans');

// ── Constants ────────────────────────────────────────────────────────────────

// Error bodies sent from more than one place.
const NOT_FOUND = Object.freeze({ error: 'Not found' });
const EDIT_WINDOW_CLOSED = Object.freeze({ error: EDIT_CLOSED_MSG, code: 'edit_window_closed' });
const ALREADY_FINISHED = Object.freeze({ error: 'this workout was already finished', code: 'already_finished' });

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
        // Plan substitutes / what it stands in for (only when set).
        ...planExFields(ex),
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
    // The plan it was started from (a snapshot of its name); only when known.
    ...(sess.plan_name ? { planName: sess.plan_name } : {}),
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

module.exports = {
  NOT_FOUND,
  EDIT_WINDOW_CLOSED,
  ALREADY_FINISHED,
  BY_POSITION,
  SE_TIMED_SQL,
  SE_CARDIO_SQL,
  LOGGED_SQL,
  round2,
  round1,
  seUnit,
  libraryKind,
  newId,
  EDIT_STATE_SQL,
  ownsSessionExercise,
  editGate,
  setMovedOr404,
  isLive,
  liveWriteToFinished,
  LIVE_SQL,
  liveZeroRows,
  markEdited,
  hydrateSession,
  fetchSession,
  setExercisePositions,
  hasLoggedSet,
};
