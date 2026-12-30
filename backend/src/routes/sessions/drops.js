// Drop sets: POST .../sets with parentSetId (see addSet in ./sets.js).
const pool = require('../../db/pool');
const { withTransaction } = require('../../db/transaction');
const { canDrop, MAX_DROPS } = require('../../db/drops');
const {
  NOT_FOUND,
  ALREADY_FINISHED,
  editGate,
  setMovedOr404,
  isLive,
  liveWriteToFinished,
  markEdited,
} = require('./shared');
const { targetKindError, readSetTargets } = require('./targets');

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

module.exports = { addDrop };
