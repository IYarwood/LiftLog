-- Timed sets (idempotent; safe to re-run; additive only).
-- "Log weight, time, or both": planks with 10 lb on your back for 0:30.
--
-- exercises.tracks: what a library exercise logs (src/validation/tracking.js):
--   'reps_weight' (reps + lb), 'time', 'time_weight' (time + lb). NULL = never
--   chosen = reps_weight, so every existing exercise keeps working as before.
-- session_exercises.tracks: the same, copied when the exercise is added to a
--   workout, so a logged workout always reads the way it was logged even if
--   the library's setting changes later. NULL = reps_weight (all old rows).
-- sets.duration_sec: how long the set lasted, whole seconds (0..9:59:59).
--   Reps are not used for a timed set; weight stays optional.
-- sets.target_duration / plan_exercises.target_duration: a planned time, like
--   target_reps. A timed plan row has no target_reps, so that column's NOT
--   NULL is relaxed and replaced by "one of the two targets is set".
--   (The CHECK on tracks lists the types; a new type later = swap the CHECK.)
--
-- Backfill: obvious timed names (compared lower-cased and trimmed) get a
-- type, only where tracks is still NULL, so a type someone chose is never
-- overwritten and a re-run changes nothing. Logged data is never touched.
--
-- Harmless to the old code (nullable columns it never reads; it always writes
-- target_reps, which satisfies the new CHECK), so apply it BEFORE deploying.
-- Apply: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f migrations/2026-12-08-timed-sets.sql
-- Don't queue behind a long-running query holding a lock (and block every
-- request behind us): give up after 5s and re-run later.
SET lock_timeout = '5s';
ALTER TABLE exercises ADD COLUMN IF NOT EXISTS tracks TEXT
  CHECK (tracks IN ('reps_weight', 'time', 'time_weight'));
ALTER TABLE session_exercises ADD COLUMN IF NOT EXISTS tracks TEXT
  CHECK (tracks IN ('reps_weight', 'time', 'time_weight'));
ALTER TABLE sets ADD COLUMN IF NOT EXISTS duration_sec INTEGER
  CHECK (duration_sec BETWEEN 0 AND 35999);
ALTER TABLE sets ADD COLUMN IF NOT EXISTS target_duration INTEGER
  CHECK (target_duration BETWEEN 1 AND 35999);
ALTER TABLE plan_exercises ADD COLUMN IF NOT EXISTS target_duration INTEGER
  CHECK (target_duration BETWEEN 1 AND 35999);
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_attribute
              WHERE attrelid = 'plan_exercises'::regclass AND attname = 'target_reps' AND attnotnull) THEN
    ALTER TABLE plan_exercises ALTER COLUMN target_reps DROP NOT NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'plan_exercises'::regclass AND conname = 'plan_exercises_target_check') THEN
    ALTER TABLE plan_exercises ADD CONSTRAINT plan_exercises_target_check
      CHECK (target_reps IS NOT NULL OR target_duration IS NOT NULL);
  END IF;
END $$;
UPDATE exercises e SET tracks = m.t
  FROM (VALUES
    -- time + lb: a weight is usual (a plate on the back, the carry's load)
    ('plank', 'time_weight'), ('planks', 'time_weight'),
    ('weighted plank', 'time_weight'), ('weighted planks', 'time_weight'),
    ('farmer''s carry', 'time_weight'), ('farmers carry', 'time_weight'), ('farmer carry', 'time_weight'),
    ('farmer''s carries', 'time_weight'), ('farmers carries', 'time_weight'),
    ('farmer''s walk', 'time_weight'), ('farmers walk', 'time_weight'), ('farmer walk', 'time_weight'),
    ('suitcase carry', 'time_weight'), ('suitcase carries', 'time_weight'),
    ('overhead carry', 'time_weight'), ('front rack carry', 'time_weight'),
    ('weighted wall sit', 'time_weight'), ('weighted dead hang', 'time_weight'),
    -- time only
    ('side plank', 'time'), ('side planks', 'time'), ('forearm plank', 'time'), ('high plank', 'time'),
    ('reverse plank', 'time'), ('copenhagen plank', 'time'), ('plank hold', 'time'),
    ('wall sit', 'time'), ('wall sits', 'time'),
    ('dead hang', 'time'), ('dead hangs', 'time'), ('bar hang', 'time'), ('active hang', 'time'),
    ('hollow hold', 'time'), ('hollow body hold', 'time'),
    ('l-sit', 'time'), ('l sit', 'time'), ('l-sits', 'time'),
    ('bird dog hold', 'time'), ('superman hold', 'time'), ('glute bridge hold', 'time'), ('boat hold', 'time')
  ) AS m(n, t)
  WHERE e.tracks IS NULL AND lower(btrim(e.name)) = m.n;
