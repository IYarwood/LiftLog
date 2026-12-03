-- Supersets (idempotent; safe to re-run; additive only).
-- Exercises done back to back ("10 dips straight into 10 push-ups, rest,
-- repeat") are linked into one group. Sets stay per exercise exactly as
-- before; the group is only a label on the exercises, so stats, PRs and the
-- leaderboard keep counting each exercise on its own.
--
-- session_exercises.superset_id: exercises of one workout sharing a value are
--   one superset. NULL = a normal exercise. The order inside a group is the
--   exercises' `position` (a group is always contiguous: the API keeps it so,
--   and a group left with one exercise goes back to NULL).
-- session_exercises.round_offset: rounds this exercise starts late by (NULL =
--   0). Set when an exercise with saved sets is swapped mid-superset: the
--   replacement continues at the next unfinished round, so its set 1 is round
--   (offset + 1) and stays lined up with its partners. Cleared when unlinked.
-- plan_exercises.superset_group: the same for a plan/routine (a small number,
--   1, 2, ... per plan). Starting the plan links the new workout's exercises.
--
-- Harmless to the old code (nullable columns it never reads), so apply it
-- BEFORE deploying: the new code reads and writes both columns.
-- Apply: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f migrations/2026-12-03-supersets.sql
-- Don't queue behind a long-running query holding a lock (and block every
-- request behind us): give up after 5s and re-run later.
SET lock_timeout = '5s';
ALTER TABLE session_exercises ADD COLUMN IF NOT EXISTS superset_id TEXT;
ALTER TABLE session_exercises ADD COLUMN IF NOT EXISTS round_offset INTEGER;
ALTER TABLE plan_exercises ADD COLUMN IF NOT EXISTS superset_group INTEGER;
