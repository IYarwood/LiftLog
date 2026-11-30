-- Planned workouts + routines (idempotent; safe to re-run; additive only).
-- Same DDL as the plans section of schema.sql, without the exercise seed.
-- Harmless to the old code (new tables + nullable columns), so apply it BEFORE
-- deploying: the new code reads sets.target_reps / sets.target_weight.
-- Apply: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f migrations/2026-11-30-planned-workouts.sql

-- A plan is either a one-off workout planned for a date (kind 'plan') or a
-- reusable routine/template (kind 'routine', has a name, no date).
CREATE TABLE IF NOT EXISTS plans (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('plan', 'routine')),
  name TEXT,
  planned_for DATE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK ((kind = 'plan' AND planned_for IS NOT NULL)
      OR (kind = 'routine' AND planned_for IS NULL AND name IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_plans_user ON plans(user_id, kind, planned_for);

-- What a plan holds: exercise + target sets x reps (+ optional weight).
CREATE TABLE IF NOT EXISTS plan_exercises (
  id SERIAL PRIMARY KEY,
  plan_id INTEGER NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
  position INTEGER NOT NULL DEFAULT 0,
  name TEXT NOT NULL,
  target_sets INTEGER NOT NULL CHECK (target_sets BETWEEN 1 AND 20),
  target_reps INTEGER NOT NULL CHECK (target_reps BETWEEN 1 AND 100),
  target_weight NUMERIC(6,2) CHECK (target_weight >= 0)
);
CREATE INDEX IF NOT EXISTS idx_plan_exercises_plan ON plan_exercises(plan_id);

-- Set rows created by starting a plan carry the target they were planned with
-- (shown as placeholder text). NULL for every set logged the normal way.
-- A planned row the user never fills in is deleted when the workout is
-- finished (PATCH /api/sessions/:id/finish), so it never counts as a set.
ALTER TABLE sets ADD COLUMN IF NOT EXISTS target_reps INTEGER;
ALTER TABLE sets ADD COLUMN IF NOT EXISTS target_weight NUMERIC(6,2);
