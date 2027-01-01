-- Plan substitutes (idempotent; safe to re-run; additive only).
-- plan_exercises.substitutes: a plan row's stand-ins for when its station is
--   taken, as JSON [{ "name": text, "reps": n?, "duration": s?, "weight": n? }]
--   (1..3, validated by src/validation/plan.js); NULL = none. A substitute is
--   named like a plan row (case-insensitive library name). reps / duration is
--   its own target when it counts the other way (reps <-> time); weight is
--   optional (blank by default). Cardio rows' substitutes are cardio, with no
--   own targets.
-- session_exercises.plan_substitutes: that list, copied when the plan is
--   started (a snapshot: later plan edits don't reach a started workout), so
--   the live swap sheet lists it on any device. After a swap to one, the new
--   exercise's list holds the original (with its targets), so "swap back" is
--   a swap to it.
-- session_exercises.substituted_for: the planned exercise this one stands in
--   for ("instead of Bench Press"); NULL = not a substitute.
-- sessions.plan_name: the started plan's name (a snapshot, so history's "from
--   Push Day" survives a rename or delete); NULL = not from a plan, or the
--   plan had no name.
--
-- Existing rows are untouched (NULL everywhere). Harmless to the old code (it
-- never reads or writes these columns), so apply it BEFORE deploying.
-- Apply: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f migrations/2027-01-01-plan-substitutes.sql
SET lock_timeout = '5s';
ALTER TABLE plan_exercises ADD COLUMN IF NOT EXISTS substitutes JSONB
  CHECK (substitutes IS NULL OR (jsonb_typeof(substitutes) = 'array' AND jsonb_array_length(substitutes) BETWEEN 1 AND 3));
ALTER TABLE session_exercises ADD COLUMN IF NOT EXISTS plan_substitutes JSONB
  CHECK (plan_substitutes IS NULL OR (jsonb_typeof(plan_substitutes) = 'array' AND jsonb_array_length(plan_substitutes) BETWEEN 1 AND 4));
ALTER TABLE session_exercises ADD COLUMN IF NOT EXISTS substituted_for TEXT
  CHECK (substituted_for IS NULL OR char_length(substituted_for) BETWEEN 1 AND 60);
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS plan_name TEXT
  CHECK (plan_name IS NULL OR char_length(plan_name) BETWEEN 1 AND 60);
