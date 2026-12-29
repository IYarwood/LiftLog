-- Rest timer: a plan row's optional rest between sets (idempotent; safe to
-- re-run; additive only).
-- plan_exercises.rest_seconds: seconds to rest after each set of that
--   exercise when the plan is started (the live workout's rest timer counts
--   down from it). NULL = not set: the timer uses the exercise's remembered
--   rest (kept on the phone), else 1:30. Limits 5..600 (0:05..10:00), the
--   same as src/validation/plan.js and frontend/js/rest.js.
--
-- Existing rows are untouched (NULL = "not set"). Harmless to the old code (it
-- never reads or writes the column), so apply it BEFORE deploying.
-- Apply: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f migrations/2026-12-29-plan-rest.sql
SET lock_timeout = '5s';
ALTER TABLE plan_exercises ADD COLUMN IF NOT EXISTS rest_seconds INTEGER
  CHECK (rest_seconds BETWEEN 5 AND 600);
