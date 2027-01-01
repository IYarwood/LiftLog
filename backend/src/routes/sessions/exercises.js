// A session's exercises: add (and superset with), reorder, swap, remove.
const pool = require('../../db/pool');
const { withTransaction } = require('../../db/transaction');
const { parseExerciseName } = require('../../validation/exerciseName');
const { cardioExFields } = require('../../db/hydrate');
const { canDrop } = require('../../db/drops');
const { planSwap } = require('../../db/substitutes');
const { tracksOf, isTimed, isCardio, parseTracks, parseUnit, unitOf } = require('../../validation/tracking');
const { EDIT_WINDOW_DAYS } = require('../../db/editWindow');
const {
  normalizeSupersets,
  renumberPositions,
  parseSupersetMap,
  newGroupId,
  GROUP_ID_RE,
} = require('../../db/supersets');
const {
  NOT_FOUND,
  EDIT_WINDOW_CLOSED,
  ALREADY_FINISHED,
  BY_POSITION,
  seUnit,
  libraryKind,
  newId,
  EDIT_STATE_SQL,
  editGate,
  isLive,
  liveWriteToFinished,
  LIVE_SQL,
  liveZeroRows,
  markEdited,
  fetchSession,
  setExercisePositions,
} = require('./shared');

// PUT .../exercises/order: the most ids one request may list.
const MAX_ORDER_IDS = 500;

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
async function addExercise(req, res) {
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
}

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
async function reorderExercises(req, res) {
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
}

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
// Plan substitutes (session_exercises.plan_substitutes, copied at plan start):
// swapping an exercise that has that list works the same, plus
//   - to a name on the list: the moved rows take that substitute's targets
//     (its own reps / time where it counts the other way, its weight if set)
//     instead of reps only;
//   - the exercise the rows went to (renamed / split) stands in for the
//     planned one (substituted_for: "instead of Bench Press"), and its list is
//     the original, with the targets its rows had, then the other substitutes.
//     So "swap back" is a swap to the original off that list: its targets come
//     back, and it is no longer a substitute. Merged: the exercise merged into
//     keeps its own list and substituted_for.
// 200 { ok, mode, exerciseId (where the rows went), session (as GET /active) }.
// 400 bad name / same exercise, 404 not the caller's, 409 already_finished.
// A retry after success is harmless: nothing unsaved is left to move.
async function swapExercise(req, res) {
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
        `SELECT id, name, position, superset_id, round_offset, tracks, distance_unit, plan_substitutes, substituted_for
           FROM session_exercises WHERE id = $1 AND session_id = $2 FOR UPDATE`,
        [req.params.exId, req.params.id],
      );
      if (!src.rows.length) return fail(404, NOT_FOUND);
      const from = src.rows[0];
      if (from.name.toLowerCase() === name.toLowerCase()) {
        return fail(400, { error: 'pick a different exercise to swap to' });
      }
      // Every row is locked; drops (db/drops.js) never count as sets here.
      const allRows = await client.query(
        `SELECT id, saved_at, parent_set_id, target_reps, target_duration, target_weight
           FROM sets WHERE session_exercise_id = $1 ${BY_POSITION} FOR UPDATE`,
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
      const plan = planSwap(from, name, normalSets);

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
        const ids = moved.rows.map((r) => r.id);
        await fixDrops(ids, toT, toU);
        await subTargets(ids, toT);
      };
      // A plan substitute's own targets onto the moved rows `ids` (type t).
      const subTargets = async (ids, t) => {
        const sub = plan && plan.sub;
        if (!sub || !ids.length) return;
        const cols = [],
          vals = [ids];
        const put = (col, v) => {
          vals.push(v);
          cols.push(`${col} = $${vals.length}`);
        };
        if (sub.reps != null && !isTimed(t)) put('target_reps', sub.reps);
        if (sub.duration != null && isTimed(t)) put('target_duration', sub.duration);
        if (sub.weight != null && canDrop(t)) put('target_weight', sub.weight);
        if (cols.length) await client.query(`UPDATE sets SET ${cols.join(', ')} WHERE id = ANY($1)`, vals);
      };
      // The list + substituted_for the rows' new exercise gets (unchanged
      // without a plan list).
      const subList = plan
        ? JSON.stringify(plan.list)
        : from.plan_substitutes
          ? JSON.stringify(from.plan_substitutes)
          : null;
      const subFor = plan ? plan.substitutedFor : from.substituted_for;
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
        await client.query(
          `UPDATE session_exercises SET name = $1, tracks = $3, distance_unit = $4, plan_substitutes = $5::jsonb, substituted_for = $6
            WHERE id = $2`,
          [name, from.id, toTracks, toUnit, subList, subFor],
        );
        await client.query(
          `UPDATE sets SET weight = NULL, target_weight = NULL${clearFor(toTracks, toUnit)}
            WHERE session_exercise_id = $1 AND saved_at IS NULL`,
          [from.id],
        );
        await subTargets(
          normalSets.filter((r) => !r.saved_at).map((r) => r.id),
          toTracks,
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
          `INSERT INTO session_exercises (id, session_id, name, position, tracks, distance_unit, plan_substitutes, substituted_for)
           VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)`,
          [
            exerciseId,
            req.params.id,
            name,
            from.position + 1,
            toTracks,
            toUnit,
            plan ? subList : null,
            plan ? subFor : null,
          ],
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
}

// DELETE /api/sessions/:id/exercises/:exId — remove exercise from this user's session
async function removeExercise(req, res) {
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
}

module.exports = { addExercise, reorderExercises, swapExercise, removeExercise };
