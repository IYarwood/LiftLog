-- Muscle groups for library exercises (idempotent; safe to re-run; additive only).
--
-- exercises.muscle_group: one of the fixed list below, or NULL. NULL means
--   "no group yet" and shows as misc. Kept in step with
--   src/validation/muscleGroup.js and frontend/js/muscleGroups.js.
--
-- Backfill: known names (compared lower-cased and trimmed) get a group. It only
-- ever fills a NULL, so re-running it never overwrites a group someone chose,
-- and a name it doesn't know stays NULL (misc).
--
-- Harmless to the old code (a nullable column it never reads), so apply it
-- BEFORE deploying: the new code reads and writes it.
-- Apply: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f migrations/2026-12-07-muscle-groups.sql
-- Don't queue behind a long-running query holding a lock (and block every
-- request behind us): give up after 5s and re-run later.
SET lock_timeout = '5s';
ALTER TABLE exercises ADD COLUMN IF NOT EXISTS muscle_group TEXT
  CHECK (muscle_group IN ('chest', 'back', 'shoulders', 'arms', 'quads', 'hams/glutes', 'core', 'misc'));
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
