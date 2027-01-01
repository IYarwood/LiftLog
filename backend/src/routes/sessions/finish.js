// PATCH /api/sessions/:id/finish.
const { withTransaction } = require('../../db/transaction');
const { normalizeSupersets } = require('../../db/supersets');
const { NOT_FOUND, SE_TIMED_SQL, SE_CARDIO_SQL, LOGGED_SQL, hasLoggedSet } = require('./shared');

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
async function finishSession(req, res) {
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
      // Started from a plan assigned to me: that assignment is done now (the
      // owner sees "done 7:40 PM"). After the session row (locked above).
      await client.query('UPDATE plan_assignments SET done_at = NOW() WHERE started_session_id = $1 AND user_id = $2', [
        req.params.id,
        req.userId,
      ]);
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
}

module.exports = { finishSession };
