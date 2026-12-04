-- Run this once to set up the database
-- psql -U postgres -d liftlog -f schema.sql

CREATE TABLE IF NOT EXISTS exercises (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Guard: refuse to build the index while case-variant duplicates exist.
DO $$
DECLARE dups TEXT;
BEGIN
  SELECT string_agg(variants, '; ') INTO dups FROM (
    SELECT string_agg(quote_literal(name), ', ' ORDER BY name) AS variants
      FROM exercises GROUP BY lower(name) HAVING count(*) > 1
  ) d;
  IF dups IS NOT NULL THEN
    RAISE EXCEPTION 'exercises has names that differ only by case: %', dups
      USING HINT = 'Rename or delete all but one of each group, then re-run. See HANDOFF.md.';
  END IF;
END $$;

-- One exercise per name, ignoring case ("Squat" blocks "squat").
CREATE UNIQUE INDEX IF NOT EXISTS idx_exercises_name_lower ON exercises (lower(name));

CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,           -- client-generated uid
  started_at TIMESTAMPTZ NOT NULL,
  finished_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Per-user ownership of sessions (nullable; backfilled by scripts/backfill-owner.js)
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS user_id INTEGER REFERENCES users(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);

-- Edited marker: set when a FINISHED session is changed (within the edit window)
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS edited_at TIMESTAMPTZ;

-- Whose plan a workout was started from, when it was a FRIEND's plan (NULL
-- otherwise). Shown as "from <username>'s plan" on the live workout.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS plan_owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS session_exercises (
  id TEXT PRIMARY KEY,           -- client-generated uid
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,  -- order within session
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Supersets: exercises of one workout with the same superset_id are done back
-- to back (one group, contiguous by position). NULL = a normal exercise.
ALTER TABLE session_exercises ADD COLUMN IF NOT EXISTS superset_id TEXT;
-- Rounds a superset member starts late by (a swap mid-superset); NULL = 0.
ALTER TABLE session_exercises ADD COLUMN IF NOT EXISTS round_offset INTEGER;

CREATE TABLE IF NOT EXISTS sets (
  id TEXT PRIMARY KEY,           -- client-generated uid
  session_exercise_id TEXT NOT NULL REFERENCES session_exercises(id) ON DELETE CASCADE,
  reps INTEGER,
  weight NUMERIC(6,2),
  saved_at TIMESTAMPTZ,
  position INTEGER NOT NULL DEFAULT 0,  -- order within exercise
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Friendships (request + accept). One row per pair of users, whichever direction
-- it was requested in. Decline / cancel / remove simply delete the row.
CREATE TABLE IF NOT EXISTS friendships (
  id SERIAL PRIMARY KEY,
  requester_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  addressee_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  accepted_at TIMESTAMPTZ,
  CHECK (requester_id <> addressee_id)
);
-- At most one row per unordered pair (A→B and B→A can't both exist)
CREATE UNIQUE INDEX IF NOT EXISTS idx_friendships_pair
  ON friendships (LEAST(requester_id, addressee_id), GREATEST(requester_id, addressee_id));
CREATE INDEX IF NOT EXISTS idx_friendships_addressee ON friendships(addressee_id);

-- Activity feed: friends' finished sessions, newest first
CREATE INDEX IF NOT EXISTS idx_sessions_user_finished
  ON sessions(user_id, finished_at DESC) WHERE finished_at IS NOT NULL;

-- Planned workouts + routines (see migrations/2026-11-30-planned-workouts.sql)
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
-- Supersets in a plan/routine: contiguous exercises with the same number.
ALTER TABLE plan_exercises ADD COLUMN IF NOT EXISTS superset_group INTEGER;

-- A one-off plan that was started is soft-consumed: it points at the live
-- session it became and is hidden everywhere. Finishing that workout deletes
-- the plan; deleting/discarding the workout sets this back to NULL (FK
-- ON DELETE SET NULL), so a mistaken start -> discard gives the plan back.
ALTER TABLE plans ADD COLUMN IF NOT EXISTS started_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_plans_started_session ON plans(started_session_id) WHERE started_session_id IS NOT NULL;

-- Set rows created by starting a plan carry the target they were planned with
-- (shown as placeholder text). NULL for every set logged the normal way.
-- At finish (PATCH /api/sessions/:id/finish) a planned row with one field typed
-- gets the other from its target, and any unsaved row that is still 0/empty x
-- 0/empty is deleted, so it never counts as a set.
ALTER TABLE sets ADD COLUMN IF NOT EXISTS target_reps INTEGER;
ALTER TABLE sets ADD COLUMN IF NOT EXISTS target_weight NUMERIC(6,2);

-- Seed default exercises
INSERT INTO exercises (name) VALUES
  ('Bench Press'),('Squat'),('Deadlift'),('Overhead Press'),('Barbell Row'),
  ('Pull-Up'),('Dumbbell Curl'),('Tricep Pushdown'),('Leg Press'),('Lateral Raise'),
  ('Romanian Deadlift'),('Cable Fly'),('Incline Dumbbell Press'),('Face Pull'),('Hip Thrust')
-- No conflict target: skip a default that already exists in any case
-- (idx_exercises_name_lower), not just an exact match.
ON CONFLICT DO NOTHING;
