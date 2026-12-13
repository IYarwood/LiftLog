-- Drop sets (idempotent; safe to re-run; additive only).
-- A drop is a child row of one set, done straight after it with no rest
-- (Bench 8 x 160, then 4 x 135). It is a row in `sets` with:
--   sets.parent_set_id: the set it belongs to (NULL = a normal set). The FK is
--     (parent_set_id, session_exercise_id) -> sets (id, session_exercise_id),
--     so a drop is always under the SAME exercise as its set. ON DELETE
--     CASCADE: deleting a set deletes its drops. ON UPDATE CASCADE: a swap
--     that moves an unsaved set to another exercise takes its drops along.
--   sets.drop_index: 1, 2, 3 ... order under the set (NULL for a normal set).
--     The API caps a set at 3 drops (routes/sessions.js).
-- A drop is never a set: set numbering, "next set", superset rounds, set
-- counts, PRs, max / avg / best weight and the leaderboard all read normal
-- sets only (parent_set_id IS NULL); volume ("lb lifted") counts drops.
-- plan_exercises.target_drops: a plan row's planned drops as JSON,
--   [{ "reps": n|null, "duration": s|null, "weight": n|null }, ...] (1..3,
--   validated by src/validation/plan.js); NULL = none.
-- plan_exercises.drops_every: true = the drops go on every set; NULL/false =
--   on the last set only (the default).
--
-- Existing rows are untouched: both new set columns are NULL for every
-- existing row, which is "a normal set". Harmless to the old code (it never
-- reads the columns and never writes drops), so apply it BEFORE deploying.
-- Apply: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f migrations/2026-12-12-drop-sets.sql
SET lock_timeout = '5s';
ALTER TABLE sets ADD COLUMN IF NOT EXISTS parent_set_id TEXT;
ALTER TABLE sets ADD COLUMN IF NOT EXISTS drop_index SMALLINT;
-- The composite FK needs a unique key on (id, session_exercise_id); id alone
-- is already the primary key, so this can never fail on existing data.
CREATE UNIQUE INDEX IF NOT EXISTS idx_sets_id_exercise ON sets (id, session_exercise_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sets_parent_drop ON sets (parent_set_id, drop_index) WHERE parent_set_id IS NOT NULL;
ALTER TABLE plan_exercises ADD COLUMN IF NOT EXISTS target_drops JSONB;
ALTER TABLE plan_exercises ADD COLUMN IF NOT EXISTS drops_every BOOLEAN;
-- Constraints only while missing, so a re-run does nothing. Every existing
-- row has both columns NULL, so validating them can't fail.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'sets'::regclass AND conname = 'sets_parent_fk') THEN
    ALTER TABLE sets ADD CONSTRAINT sets_parent_fk FOREIGN KEY (parent_set_id, session_exercise_id)
      REFERENCES sets (id, session_exercise_id) ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'sets'::regclass AND conname = 'sets_drop_shape_check') THEN
    ALTER TABLE sets ADD CONSTRAINT sets_drop_shape_check
      CHECK ((parent_set_id IS NULL) = (drop_index IS NULL) AND (drop_index IS NULL OR drop_index >= 1) AND parent_set_id IS DISTINCT FROM id);
  END IF;
END $$;
