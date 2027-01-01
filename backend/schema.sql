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

-- Muscle group (migrations/2026-12-07-muscle-groups.sql): one of a fixed list,
-- or NULL = no group yet (shows as misc).
ALTER TABLE exercises ADD COLUMN IF NOT EXISTS muscle_group TEXT
  CHECK (muscle_group IN ('chest', 'back', 'shoulders', 'arms', 'quads', 'hams/glutes', 'core', 'misc'));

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

-- A one-off plan that was started points at the session it became and is
-- hidden everywhere while that session is live. Finishing the workout keeps
-- the plan ("done": it points at a finished session; the user may delete
-- it); deleting/discarding the workout sets this back to NULL (FK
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

-- Timed sets (migrations/2026-12-08-timed-sets.sql): what an exercise tracks
-- (NULL = reps + lb), a set's duration in seconds, planned durations. A timed
-- plan row has target_duration instead of target_reps.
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

-- Seed default exercises
INSERT INTO exercises (name) VALUES
  ('Bench Press'),('Squat'),('Deadlift'),('Overhead Press'),('Barbell Row'),
  ('Pull-Up'),('Dumbbell Curl'),('Tricep Pushdown'),('Leg Press'),('Lateral Raise'),
  ('Romanian Deadlift'),('Cable Fly'),('Incline Dumbbell Press'),('Face Pull'),('Hip Thrust')
-- No conflict target: skip a default that already exists in any case
-- (idx_exercises_name_lower), not just an exact match.
ON CONFLICT DO NOTHING;

-- Give known exercises their muscle group. Only fills a NULL, so a group
-- someone chose is never overwritten; unknown names stay NULL (misc).
UPDATE exercises e SET muscle_group = m.g
  FROM (VALUES
    -- chest
    ('bench press', 'chest'), ('barbell bench press', 'chest'), ('flat bench press', 'chest'),
    ('dumbbell bench press', 'chest'), ('incline bench press', 'chest'), ('incline barbell bench press', 'chest'),
    ('decline bench press', 'chest'), ('smith machine bench press', 'chest'),
    ('dumbbell press', 'chest'), ('incline dumbbell press', 'chest'), ('incline press', 'chest'),
    ('chest press', 'chest'), ('machine chest press', 'chest'),
    ('cable fly', 'chest'), ('cable flys', 'chest'), ('cable flye', 'chest'), ('cable flyes', 'chest'),
    ('cable crossover', 'chest'), ('cable crossovers', 'chest'),
    ('dumbbell fly', 'chest'), ('dumbbell flys', 'chest'), ('dumbbell flye', 'chest'), ('dumbbell flyes', 'chest'),
    ('chest fly', 'chest'), ('machine fly', 'chest'), ('pec deck', 'chest'), ('pec fly', 'chest'),
    ('dips', 'chest'), ('dip', 'chest'), ('chest dip', 'chest'), ('chest dips', 'chest'),
    ('push-up', 'chest'), ('push-ups', 'chest'), ('push up', 'chest'), ('push ups', 'chest'),
    ('pushup', 'chest'), ('pushups', 'chest'),
    -- back
    ('barbell row', 'back'), ('barbell rows', 'back'), ('bent over row', 'back'), ('bent-over row', 'back'),
    ('pendlay row', 'back'), ('t-bar row', 'back'), ('seal row', 'back'), ('chest supported row', 'back'),
    ('cable row', 'back'), ('cable rows', 'back'), ('seated cable row', 'back'), ('seated row', 'back'),
    ('machine row', 'back'), ('inverted row', 'back'),
    ('dumbbell row', 'back'), ('dumbbell rows', 'back'), ('one arm dumbbell row', 'back'),
    ('single arm dumbbell row', 'back'),
    ('deadlift', 'back'), ('deadlifts', 'back'), ('conventional deadlift', 'back'), ('sumo deadlift', 'back'),
    ('rack pull', 'back'), ('rack pulls', 'back'),
    ('pull-up', 'back'), ('pull-ups', 'back'), ('pull up', 'back'), ('pull ups', 'back'),
    ('pullup', 'back'), ('pullups', 'back'),
    ('chin-up', 'back'), ('chin-ups', 'back'), ('chin up', 'back'), ('chin ups', 'back'),
    ('chinup', 'back'), ('chinups', 'back'),
    ('lat pulldown', 'back'), ('lat pulldowns', 'back'), ('lat pull-down', 'back'), ('lat pull down', 'back'),
    ('pulldown', 'back'), ('pulldowns', 'back'), ('wide grip pulldown', 'back'), ('close grip pulldown', 'back'),
    ('straight arm pulldown', 'back'),
    ('back extension', 'back'), ('back extensions', 'back'), ('hyperextension', 'back'), ('hyperextensions', 'back'),
    ('shrug', 'back'), ('shrugs', 'back'), ('barbell shrug', 'back'), ('dumbbell shrug', 'back'),
    -- shoulders
    ('overhead press', 'shoulders'), ('ohp', 'shoulders'), ('military press', 'shoulders'),
    ('shoulder press', 'shoulders'), ('dumbbell shoulder press', 'shoulders'), ('machine shoulder press', 'shoulders'),
    ('arnold press', 'shoulders'), ('push press', 'shoulders'),
    ('lateral raise', 'shoulders'), ('lateral raises', 'shoulders'), ('dumbbell lateral raise', 'shoulders'),
    ('cable lateral raise', 'shoulders'), ('side lateral raise', 'shoulders'),
    ('front raise', 'shoulders'), ('front raises', 'shoulders'),
    ('face pull', 'shoulders'), ('face pulls', 'shoulders'),
    ('rear delt fly', 'shoulders'), ('rear delt flye', 'shoulders'), ('reverse fly', 'shoulders'),
    ('reverse pec deck', 'shoulders'), ('upright row', 'shoulders'),
    -- arms
    ('dumbbell curl', 'arms'), ('dumbbell curls', 'arms'), ('curl', 'arms'), ('curls', 'arms'),
    ('bicep curl', 'arms'), ('bicep curls', 'arms'), ('biceps curl', 'arms'), ('biceps curls', 'arms'),
    ('barbell curl', 'arms'), ('barbell curls', 'arms'), ('ez bar curl', 'arms'), ('ez-bar curl', 'arms'),
    ('hammer curl', 'arms'), ('hammer curls', 'arms'), ('preacher curl', 'arms'), ('preacher curls', 'arms'),
    ('concentration curl', 'arms'), ('cable curl', 'arms'), ('cable curls', 'arms'),
    ('incline dumbbell curl', 'arms'), ('incline curl', 'arms'), ('spider curl', 'arms'), ('reverse curl', 'arms'),
    ('wrist curl', 'arms'), ('wrist curls', 'arms'),
    ('tricep pushdown', 'arms'), ('tricep pushdowns', 'arms'), ('triceps pushdown', 'arms'),
    ('rope pushdown', 'arms'), ('cable pushdown', 'arms'),
    ('tricep extension', 'arms'), ('tricep extensions', 'arms'), ('triceps extension', 'arms'),
    ('overhead tricep extension', 'arms'), ('overhead triceps extension', 'arms'), ('lying tricep extension', 'arms'),
    ('skull crusher', 'arms'), ('skull crushers', 'arms'), ('skullcrusher', 'arms'), ('skullcrushers', 'arms'),
    ('tricep kickback', 'arms'), ('tricep kickbacks', 'arms'),
    ('close grip bench press', 'arms'), ('close-grip bench press', 'arms'),
    -- quads
    ('squat', 'quads'), ('squats', 'quads'), ('back squat', 'quads'), ('barbell squat', 'quads'),
    ('front squat', 'quads'), ('front squats', 'quads'), ('box squat', 'quads'), ('smith machine squat', 'quads'),
    ('goblet squat', 'quads'), ('goblet squats', 'quads'), ('hack squat', 'quads'), ('sissy squat', 'quads'),
    ('pistol squat', 'quads'),
    ('bulgarian split squat', 'quads'), ('bulgarian split squats', 'quads'), ('split squat', 'quads'),
    ('split squats', 'quads'),
    ('leg press', 'quads'), ('leg extension', 'quads'), ('leg extensions', 'quads'),
    ('lunge', 'quads'), ('lunges', 'quads'), ('walking lunge', 'quads'), ('walking lunges', 'quads'),
    ('reverse lunge', 'quads'), ('reverse lunges', 'quads'),
    ('step-up', 'quads'), ('step-ups', 'quads'), ('step up', 'quads'), ('step ups', 'quads'),
    -- hams/glutes
    ('hip thrust', 'hams/glutes'), ('hip thrusts', 'hams/glutes'), ('barbell hip thrust', 'hams/glutes'),
    ('glute bridge', 'hams/glutes'), ('glute bridges', 'hams/glutes'),
    ('leg curl', 'hams/glutes'), ('leg curls', 'hams/glutes'), ('lying leg curl', 'hams/glutes'),
    ('seated leg curl', 'hams/glutes'), ('hamstring curl', 'hams/glutes'), ('hamstring curls', 'hams/glutes'),
    ('nordic curl', 'hams/glutes'), ('nordic curls', 'hams/glutes'), ('nordic hamstring curl', 'hams/glutes'),
    ('romanian deadlift', 'hams/glutes'), ('romanian deadlifts', 'hams/glutes'), ('rdl', 'hams/glutes'),
    ('rdls', 'hams/glutes'), ('stiff leg deadlift', 'hams/glutes'), ('stiff-leg deadlift', 'hams/glutes'),
    ('stiff legged deadlift', 'hams/glutes'), ('stiff-legged deadlift', 'hams/glutes'),
    ('good morning', 'hams/glutes'), ('good mornings', 'hams/glutes'),
    ('glute kickback', 'hams/glutes'), ('cable kickback', 'hams/glutes'), ('hip abduction', 'hams/glutes'),
    ('cable pull-through', 'hams/glutes'), ('kettlebell swing', 'hams/glutes'), ('kettlebell swings', 'hams/glutes'),
    -- core
    ('crunch', 'core'), ('crunches', 'core'), ('decline crunch', 'core'), ('decline crunches', 'core'),
    ('cable crunch', 'core'), ('cable crunches', 'core'), ('bicycle crunch', 'core'), ('bicycle crunches', 'core'),
    ('sit-up', 'core'), ('sit-ups', 'core'), ('sit up', 'core'), ('sit ups', 'core'), ('situp', 'core'),
    ('situps', 'core'),
    ('plank', 'core'), ('planks', 'core'), ('side plank', 'core'),
    ('russian twist', 'core'), ('russian twists', 'core'),
    ('hanging leg raise', 'core'), ('hanging leg raises', 'core'), ('leg raise', 'core'), ('leg raises', 'core'),
    ('hanging knee raise', 'core'), ('hanging knee raises', 'core'), ('toes to bar', 'core'),
    ('ab wheel', 'core'), ('ab wheel rollout', 'core'), ('ab rollout', 'core'), ('ab rollouts', 'core'),
    ('mountain climber', 'core'), ('mountain climbers', 'core'), ('dead bug', 'core'), ('dead bugs', 'core'),
    ('hollow hold', 'core'), ('v-up', 'core'), ('v-ups', 'core'), ('pallof press', 'core'),
    ('woodchop', 'core'), ('cable woodchop', 'core'), ('l-sit', 'core')
  ) AS m(n, g)
  WHERE e.muscle_group IS NULL AND lower(btrim(e.name)) = m.n;

-- Give obvious timed exercises their type. Only fills a NULL, so a type
-- someone chose is never overwritten.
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

-- Cardio (migrations/2026-12-11-cardio.sql): a 'cardio' muscle group and
-- tracks type; per-exercise distance unit; a set's distance / incline and
-- their targets; a cardio plan row's intervals. Elliptical becomes cardio.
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

-- Drop sets (migrations/2026-12-12-drop-sets.sql): a drop is a child row of
-- one set (same exercise), ordered by drop_index; a plan row's planned drops.
ALTER TABLE sets ADD COLUMN IF NOT EXISTS parent_set_id TEXT;
ALTER TABLE sets ADD COLUMN IF NOT EXISTS drop_index SMALLINT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_sets_id_exercise ON sets (id, session_exercise_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sets_parent_drop ON sets (parent_set_id, drop_index) WHERE parent_set_id IS NOT NULL;
ALTER TABLE plan_exercises ADD COLUMN IF NOT EXISTS target_drops JSONB;
ALTER TABLE plan_exercises ADD COLUMN IF NOT EXISTS drops_every BOOLEAN;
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

-- Rest timer (migrations/2026-12-29-plan-rest.sql): a plan row's optional rest
-- between sets, in seconds (NULL = not set).
ALTER TABLE plan_exercises ADD COLUMN IF NOT EXISTS rest_seconds INTEGER
  CHECK (rest_seconds BETWEEN 5 AND 600);

-- Plan substitutes (migrations/2027-01-01-plan-substitutes.sql): a plan row's
-- stand-ins [{ name, reps?, duration?, weight? }] (1..3); their snapshot on a
-- started workout's exercise (up to 4: after a swap it also holds the
-- original); which planned exercise a workout exercise stands in for; the
-- started plan's name.
ALTER TABLE plan_exercises ADD COLUMN IF NOT EXISTS substitutes JSONB
  CHECK (substitutes IS NULL OR (jsonb_typeof(substitutes) = 'array' AND jsonb_array_length(substitutes) BETWEEN 1 AND 3));
ALTER TABLE session_exercises ADD COLUMN IF NOT EXISTS plan_substitutes JSONB
  CHECK (plan_substitutes IS NULL OR (jsonb_typeof(plan_substitutes) = 'array' AND jsonb_array_length(plan_substitutes) BETWEEN 1 AND 4));
ALTER TABLE session_exercises ADD COLUMN IF NOT EXISTS substituted_for TEXT
  CHECK (substituted_for IS NULL OR char_length(substituted_for) BETWEEN 1 AND 60);
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS plan_name TEXT
  CHECK (plan_name IS NULL OR char_length(plan_name) BETWEEN 1 AND 60);

-- Assign plans (migrations/2027-01-02-plan-assignments.sql): a plan its owner
-- assigned to a friend; a plan with assignees leaves the friends feed.
CREATE TABLE IF NOT EXISTS plan_assignments (
  plan_id INTEGER NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  assigned_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  done_at TIMESTAMPTZ,
  hidden BOOLEAN NOT NULL DEFAULT false,
  PRIMARY KEY (plan_id, user_id),
  CHECK (user_id <> assigned_by)
);
CREATE INDEX IF NOT EXISTS idx_plan_assignments_user ON plan_assignments (user_id, plan_id);
CREATE INDEX IF NOT EXISTS idx_plan_assignments_session ON plan_assignments (started_session_id)
  WHERE started_session_id IS NOT NULL;
