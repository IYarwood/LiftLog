-- Cardio (idempotent; safe to re-run; additive only).
-- A fourth "tracks" type next to reps + lb, time and time + lb: each cardio
-- set ("interval") logs a time (required), a distance and an incline (both
-- optional). Pace is never stored: it is time / distance, worked out when shown.
--
-- exercises.muscle_group: the fixed list gains 'cardio' (before misc).
-- exercises.tracks / session_exercises.tracks: the CHECK gains 'cardio'.
-- exercises.distance_unit: what a cardio exercise's distance is in: 'mi'
--   (NULL = mi, the default), 'km' or 'm' (the rower: pace per 500 m).
-- session_exercises.distance_unit: the same, copied when the exercise is
--   added to a workout, so a logged workout always reads in the unit it was
--   logged in even if the library's unit changes later.
-- sets.distance (NUMERIC(7,2), in the exercise's unit) and sets.incline
--   (NUMERIC(4,1), %), plus their planned targets sets.target_distance /
--   sets.target_incline.
-- plan_exercises.target_intervals: a cardio plan row's intervals as JSON,
--   [{ "duration": s, "distance": n|null, "incline": n|null }, ...] (validated
--   by src/validation/plan.js). target_duration holds the first interval's
--   time (so the "reps or time" CHECK holds) and target_sets their count.
-- plan_exercises.distance_unit: the unit those planned distances are in (NULL
--   = an older row: the library's unit). Starting the plan converts them if
--   the library's unit has changed since.
--
-- Data: the existing library exercise "Elliptical" (any casing) moves to the
--   cardio group and the cardio type. Nothing else changes: logged workouts
--   (session_exercises / sets) are never touched, so an Elliptical logged
--   before keeps the type it was logged with.
--
-- Harmless to the old code (nullable columns it never reads; the widened
-- CHECKs still accept everything it writes), so apply it BEFORE deploying.
-- One caveat: the old code shows a 'cardio' exercise as reps + lb (it does not
-- know the type), so don't leave the old code running long after this.
-- Apply: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f migrations/2026-12-11-cardio.sql
-- Don't queue behind a long-running query holding a lock (and block every
-- request behind us): give up after 5s and re-run later.
SET lock_timeout = '5s';
ALTER TABLE exercises ADD COLUMN IF NOT EXISTS distance_unit TEXT
  CHECK (distance_unit IN ('mi', 'km', 'm'));
ALTER TABLE session_exercises ADD COLUMN IF NOT EXISTS distance_unit TEXT
  CHECK (distance_unit IN ('mi', 'km', 'm'));
ALTER TABLE sets ADD COLUMN IF NOT EXISTS distance NUMERIC(7,2)
  CHECK (distance >= 0);
ALTER TABLE sets ADD COLUMN IF NOT EXISTS incline NUMERIC(4,1)
  CHECK (incline BETWEEN 0 AND 40);
ALTER TABLE sets ADD COLUMN IF NOT EXISTS target_distance NUMERIC(7,2)
  CHECK (target_distance > 0);
ALTER TABLE sets ADD COLUMN IF NOT EXISTS target_incline NUMERIC(4,1)
  CHECK (target_incline BETWEEN 0 AND 40);
ALTER TABLE plan_exercises ADD COLUMN IF NOT EXISTS target_intervals JSONB;
ALTER TABLE plan_exercises ADD COLUMN IF NOT EXISTS distance_unit TEXT
  CHECK (distance_unit IN ('mi', 'km', 'm'));
-- Widen the three list CHECKs. Each is swapped only while it still lacks
-- 'cardio', so a re-run does nothing. The DO block is one transaction, so
-- the table stays under the ALTER's exclusive lock while the new CHECK is
-- validated (a full scan); these tables are small, and every existing value
-- is in the old, narrower list, so validation can't fail.
DO $$
DECLARE
  c RECORD;
BEGIN
  FOR c IN
    SELECT * FROM (VALUES
      ('exercises', 'muscle_group', 'exercises_muscle_group_check',
       $l$('chest', 'back', 'shoulders', 'arms', 'quads', 'hams/glutes', 'core', 'cardio', 'misc')$l$),
      ('exercises', 'tracks', 'exercises_tracks_check',
       $l$('reps_weight', 'time', 'time_weight', 'cardio')$l$),
      ('session_exercises', 'tracks', 'session_exercises_tracks_check',
       $l$('reps_weight', 'time', 'time_weight', 'cardio')$l$)
    ) AS v(tbl, col, con, list)
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                    WHERE conrelid = c.tbl::regclass AND conname = c.con
                      AND pg_get_constraintdef(oid) LIKE '%''cardio''%') THEN
      EXECUTE format('ALTER TABLE %I DROP CONSTRAINT IF EXISTS %I', c.tbl, c.con);
      EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I CHECK (%I IN %s)', c.tbl, c.con, c.col, c.list);
    END IF;
  END LOOP;
END $$;
-- Elliptical becomes cardio (group and type). Only while it isn't already, so
-- a re-run changes nothing. Its unit is left NULL (= miles).
DO $$
BEGIN
  UPDATE exercises SET muscle_group = 'cardio', tracks = 'cardio'
   WHERE lower(btrim(name)) = 'elliptical'
     AND (muscle_group IS DISTINCT FROM 'cardio' OR tracks IS DISTINCT FROM 'cardio');
END $$;
