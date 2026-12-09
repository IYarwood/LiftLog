const router = require('express').Router();
const pool = require('../db/pool');
const { parseExerciseName } = require('../validation/exerciseName');
const { parseMuscleGroup } = require('../validation/muscleGroup');
const { parseTracks, tracksOf, isTimed, fieldsOf } = require('../validation/tracking');

// The CALLER's own in-progress workout follows a library type change for an
// exercise that has nothing logged in it yet (no saved set, no reps or time
// typed), so you can fix "Plank logs reps" mid-workout. Never anyone else's
// workout (the library is shared; their screen would silently change), and
// never a finished one. Planned rows switch kind with it: reps → time drops
// target_reps (no target time is invented), time → reps drops
// target_duration, and time-only drops weights (it logs none). No row keeps a
// target of the wrong kind.
async function followTracks(client, name, tracks, userId) {
  const t = tracksOf(tracks);
  await client.query(
    `WITH f AS (
       UPDATE session_exercises se SET tracks = $2
         FROM sessions s
        WHERE s.id = se.session_id AND s.finished_at IS NULL AND s.user_id = $3
          AND lower(se.name) = lower($1)
          AND COALESCE(se.tracks, 'reps_weight') <> $2
          AND NOT EXISTS (SELECT 1 FROM sets st WHERE st.session_exercise_id = se.id
                           AND (st.saved_at IS NOT NULL OR st.reps IS NOT NULL OR st.duration_sec IS NOT NULL))
       RETURNING se.id
     )
     UPDATE sets st SET
       target_reps     = CASE WHEN $4::boolean THEN NULL ELSE st.target_reps END,
       target_duration = CASE WHEN $4::boolean THEN st.target_duration ELSE NULL END,
       target_weight   = CASE WHEN $5::boolean THEN st.target_weight ELSE NULL END,
       weight          = CASE WHEN $5::boolean THEN st.weight ELSE NULL END
      FROM f WHERE st.session_exercise_id = f.id`,
    [name, t, userId, isTimed(t), hasWeightT(t)]
  );
}
const hasWeightT = (t) => fieldsOf(t).includes('weight');

// GET /api/exercises — list all exercises
// 200 ["Bench Press", ...] (names, A to Z) — the original shape, unchanged.
// GET /api/exercises?groups=1 — 200 [{ name, group, tracks }, ...] in the same order;
// `group` is the muscle group (validation/muscleGroup.js) or null = no group
// yet, which the app shows as misc. `tracks` is what it logs
// (validation/tracking.js): 'reps_weight' (also when never set), 'time', 'time_weight'.
router.get('/', async (req, res) => {
  try {
    const result = await pool.query('SELECT name, muscle_group, tracks FROM exercises ORDER BY name ASC');
    const g = String(req.query.groups ?? '').toLowerCase();
    if (g && g !== '0' && g !== 'false') {
      return res.json(result.rows.map(r => ({ name: r.name, group: r.muscle_group ?? null, tracks: tracksOf(r.tracks) })));
    }
    res.json(result.rows.map(r => r.name));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch exercises' });
  }
});

// POST /api/exercises — add a new exercise
// body: { name: string, group?: string|null, tracks?: string|null }
//   name: trimmed, Title Cased; 1–60 chars, see validation/exerciseName.js
//   group: a muscle group (validation/muscleGroup.js); absent/null = none (misc)
//   tracks: what it logs (validation/tracking.js); absent/null = reps + lb
// 200 { ok, name, group, tracks } when created; `name` is the stored (Title Cased) spelling.
// 409 { error, name, group, tracks } when the library already has that name ignoring
// case (exact or case variant); `name`/`group` are the existing row's (its
// group is NOT changed), or name null if that row vanished meanwhile. Uniqueness is guaranteed by the unique index on
// lower(name) (migrations/2026-11-22-exercise-name-ci-unique.sql); the NOT
// EXISTS is just a same-statement pre-check, and ON CONFLICT with no target
// turns a lost race on either unique index into "no row inserted".
router.post('/', async (req, res) => {
  const { name, error } = parseExerciseName(req.body && req.body.name);
  if (error) return res.status(400).json({ error });
  const { group, error: gErr } = parseMuscleGroup(req.body.group);
  if (gErr) return res.status(400).json({ error: gErr });
  const { tracks, error: tErr } = parseTracks(req.body.tracks);
  if (tErr) return res.status(400).json({ error: tErr });
  try {
    const ins = await pool.query(
      `INSERT INTO exercises (name, muscle_group, tracks)
       SELECT $1::text, $2::text, $3::text WHERE NOT EXISTS (SELECT 1 FROM exercises WHERE lower(name) = lower($1::text))
       ON CONFLICT DO NOTHING
       RETURNING name, muscle_group, tracks`,
      [name, group ?? null, tracks ?? null]
    );
    if (ins.rows.length) {
      const r = ins.rows[0];
      return res.json({ ok: true, name: r.name, group: r.muscle_group ?? null, tracks: tracksOf(r.tracks) });
    }
    const existing = await pool.query(
      'SELECT name, muscle_group, tracks FROM exercises WHERE lower(name) = lower($1) LIMIT 1', [name]
    );
    const ex = existing.rows[0];
    res.status(409).json({
      error: 'an exercise with that name already exists',
      name: ex ? ex.name : null,
      group: ex ? ex.muscle_group ?? null : null,
      tracks: ex ? tracksOf(ex.tracks) : null,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to add exercise' });
  }
});

// PATCH /api/exercises/:name — rename a library exercise and/or set its group
// and/or what it tracks
// body: { name?: string, group?: string|null, tracks?: string|null }  (same validation as POST)
//   name absent = keep the stored name exactly as it is (no re-casing): send
//   only { group } / { tracks } to change just those. group/tracks absent =
//   left as they are; null = cleared (misc / reps + lb). At least one field is
//   required (400 otherwise). Anyone may do this, as with renaming.
//   A tracks change never touches logged workouts (each keeps the type it
//   was logged with); the caller's own in-progress one follows it only for an
//   exercise with nothing logged yet (followTracks).
// 200 { ok, name, group, tracks } with the stored spelling, group and type.
// Changes the shared library row only. Logged workouts (session_exercises)
// keep the name they were recorded with — history is never rewritten.
// 404 if :name doesn't exist; 409 if another exercise already has the new name
// ignoring case. Changing only the case of the same exercise is allowed.
// The SELECT below is only for a friendly early answer; the real guarantee is
// the unique index on lower(name), whose violation (23505) also maps to 409.
router.patch('/:name', async (req, res) => {
  const body = req.body || {};
  const { group, error: gErr } = parseMuscleGroup(body.group);
  const { tracks, error: tErr } = parseTracks(body.tracks);
  if (gErr) return res.status(400).json({ error: gErr });
  if (tErr) return res.status(400).json({ error: tErr });
  // Only the columns whose field was sent: [cols, params], placeholders from $start.
  const setCols = (start) => {
    const cols = [], params = [];
    if (group !== undefined) { params.push(group); cols.push(`muscle_group = $${start + params.length - 1}`); }
    if (tracks !== undefined) { params.push(tracks); cols.push(`tracks = $${start + params.length - 1}`); }
    return [cols, params];
  };
  const out = (r, name) => ({ ok: true, name, group: r.muscle_group ?? null, tracks: tracksOf(r.tracks) });
  if (body.name === undefined && (group !== undefined || tracks !== undefined)) {
    // Group / tracks only: the name is left exactly as stored.
    try {
      const [cols, params] = setCols(2);
      const upd = await pool.query(
        `UPDATE exercises SET ${cols.join(', ')} WHERE name = $1 RETURNING name, muscle_group, tracks`, [req.params.name, ...params]);
      if (!upd.rowCount) return res.status(404).json({ error: 'exercise not found' });
      if (tracks !== undefined) await followTracks(pool, upd.rows[0].name, tracks, req.userId);
      return res.json(out(upd.rows[0], upd.rows[0].name));
    } catch (err) {
      console.error(err);
      return res.status(500).json({ error: 'Failed to update exercise' });
    }
  }
  const { name, error } = parseExerciseName(body.name);
  if (error) return res.status(400).json({ error });
  const oldName = req.params.name;
  try {
    const cur = await pool.query('SELECT id FROM exercises WHERE name = $1', [oldName]);
    if (!cur.rows.length) return res.status(404).json({ error: 'exercise not found' });
    const id = cur.rows[0].id;
    const clash = await pool.query(
      'SELECT 1 FROM exercises WHERE lower(name) = lower($1) AND id <> $2 LIMIT 1',
      [name, id]
    );
    if (clash.rows.length) return res.status(409).json({ error: 'an exercise with that name already exists' });
    const [cols, params] = setCols(3);
    const upd = await pool.query(
      `UPDATE exercises SET ${['name = $1', ...cols].join(', ')} WHERE id = $2 RETURNING muscle_group, tracks`, [name, id, ...params]);
    if (!upd.rowCount) return res.status(404).json({ error: 'exercise not found' });  // deleted meanwhile
    if (tracks !== undefined) await followTracks(pool, oldName, tracks, req.userId);   // live workouts hold the name they were added with
    res.json(out(upd.rows[0], name));
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'an exercise with that name already exists' });
    console.error(err);
    res.status(500).json({ error: 'Failed to update exercise' });
  }
});

// DELETE /api/exercises/:name — remove an exercise from library
router.delete('/:name', async (req, res) => {
  try {
    await pool.query('DELETE FROM exercises WHERE name = $1', [req.params.name]);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to delete exercise' });
  }
});

module.exports = router;
