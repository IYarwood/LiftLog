const router = require('express').Router();
const pool = require('../db/pool');
const { parseExerciseName } = require('../validation/exerciseName');
const { parseMuscleGroup } = require('../validation/muscleGroup');

// GET /api/exercises — list all exercises
// 200 ["Bench Press", ...] (names, A to Z) — the original shape, unchanged.
// GET /api/exercises?groups=1 — 200 [{ name, group }, ...] in the same order;
// `group` is the muscle group (validation/muscleGroup.js) or null = no group
// yet, which the app shows as misc.
router.get('/', async (req, res) => {
  try {
    const result = await pool.query('SELECT name, muscle_group FROM exercises ORDER BY name ASC');
    const g = String(req.query.groups ?? '').toLowerCase();
    if (g && g !== '0' && g !== 'false') return res.json(result.rows.map(r => ({ name: r.name, group: r.muscle_group ?? null })));
    res.json(result.rows.map(r => r.name));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch exercises' });
  }
});

// POST /api/exercises — add a new exercise
// body: { name: string, group?: string|null }
//   name: trimmed, Title Cased; 1–60 chars, see validation/exerciseName.js
//   group: a muscle group (validation/muscleGroup.js); absent/null = none (misc)
// 200 { ok, name, group } when created; `name` is the stored (Title Cased) spelling.
// 409 { error, name, group } when the library already has that name ignoring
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
  try {
    const ins = await pool.query(
      `INSERT INTO exercises (name, muscle_group)
       SELECT $1::text, $2::text WHERE NOT EXISTS (SELECT 1 FROM exercises WHERE lower(name) = lower($1::text))
       ON CONFLICT DO NOTHING
       RETURNING name, muscle_group`,
      [name, group ?? null]
    );
    if (ins.rows.length) return res.json({ ok: true, name: ins.rows[0].name, group: ins.rows[0].muscle_group ?? null });
    const existing = await pool.query(
      'SELECT name, muscle_group FROM exercises WHERE lower(name) = lower($1) LIMIT 1', [name]
    );
    res.status(409).json({
      error: 'an exercise with that name already exists',
      name: existing.rows.length ? existing.rows[0].name : null,
      group: existing.rows.length ? existing.rows[0].muscle_group ?? null : null,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to add exercise' });
  }
});

// PATCH /api/exercises/:name — rename a library exercise and/or set its group
// body: { name?: string, group?: string|null }  (same validation as POST)
//   name absent = keep the stored name exactly as it is (no re-casing): send
//   only { group } to change just the group. group absent = left as it is;
//   null = cleared (misc). At least one of them is required (400 otherwise).
//   Anyone may do this, as with renaming.
// 200 { ok, name, group } with the stored spelling and group.
// Changes the shared library row only. Logged workouts (session_exercises)
// keep the name they were recorded with — history is never rewritten.
// 404 if :name doesn't exist; 409 if another exercise already has the new name
// ignoring case. Changing only the case of the same exercise is allowed.
// The SELECT below is only for a friendly early answer; the real guarantee is
// the unique index on lower(name), whose violation (23505) also maps to 409.
router.patch('/:name', async (req, res) => {
  const body = req.body || {};
  const { group, error: gErr } = parseMuscleGroup(body.group);
  if (body.name === undefined && group !== undefined && !gErr) {
    // Group only: the name is left exactly as stored.
    try {
      const upd = await pool.query(
        'UPDATE exercises SET muscle_group = $2 WHERE name = $1 RETURNING name, muscle_group', [req.params.name, group]);
      if (!upd.rowCount) return res.status(404).json({ error: 'exercise not found' });
      return res.json({ ok: true, name: upd.rows[0].name, group: upd.rows[0].muscle_group ?? null });
    } catch (err) {
      console.error(err);
      return res.status(500).json({ error: 'Failed to update exercise' });
    }
  }
  if (gErr) return res.status(400).json({ error: gErr });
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
    const upd = group === undefined
      ? await pool.query('UPDATE exercises SET name = $1 WHERE id = $2 RETURNING muscle_group', [name, id])
      : await pool.query('UPDATE exercises SET name = $1, muscle_group = $3 WHERE id = $2 RETURNING muscle_group', [name, id, group]);
    if (!upd.rowCount) return res.status(404).json({ error: 'exercise not found' });  // deleted meanwhile
    res.json({ ok: true, name, group: upd.rows[0].muscle_group ?? null });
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
