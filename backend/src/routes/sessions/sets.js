// A session exercise's sets: add (a drop is handed to ./drops.js), update, delete.
const pool = require('../../db/pool');
const { parseSetFields } = require('../../validation/setFields');
const {
  tracksOf,
  fieldsOf,
  isTimed,
  isCardio,
  ALL_FIELDS,
  TRACKING,
  MAX_DISTANCE,
  MAX_INCLINE,
} = require('../../validation/tracking');
const {
  NOT_FOUND,
  EDIT_WINDOW_CLOSED,
  round2,
  round1,
  ownsSessionExercise,
  editGate,
  setMovedOr404,
  isLive,
  liveWriteToFinished,
  LIVE_SQL,
  liveZeroRows,
  markEdited,
} = require('./shared');
const { isTargetReps, isTargetDuration, isTargetWeight, TARGET_ERRORS, targetKindError } = require('./targets');
const { addDrop } = require('./drops');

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
async function addSet(req, res) {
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
async function updateSet(req, res) {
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
}

// DELETE /api/sessions/:id/exercises/:exId/sets/:setId — remove a set
async function deleteSet(req, res) {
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
}

module.exports = { addSet, updateSet, deleteSet };
