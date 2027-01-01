-- Assign plans to people (idempotent; safe to re-run; additive only).
-- plan_assignments: a plan (or routine) its owner assigned to another user.
-- In LiftLog the assignee must be an accepted friend (routes/plans.js,
-- db/assignments.js assignableUsers); FEY Fitness reuses the same table for
-- coach -> client (the picker source is the only difference).
--   plan_id            the plan (deleted with it)
--   user_id            the assignee (deleted with them)
--   assigned_by        who assigned it (today always the plan's owner)
--   assigned_at        when
--   started_session_id the assignee's workout started from it (their own
--                      copy, like a friend's start); NULL = not started. A
--                      discarded or deleted workout sets it back to NULL.
--   done_at            when that workout was finished (set by the finish);
--                      a new start clears it. Done = both set.
--   hidden             the assignee removed it from their plans (the owner
--                      still sees them, marked "removed it").
-- One row per (plan, assignee). A plan with at least one row leaves the
-- all-friends feed: only its owner and its assignees see it.
--
-- New table only: harmless to the old code (it never reads it; with no rows
-- every plan behaves as before), so apply it BEFORE deploying.
-- Apply: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f migrations/2027-01-02-plan-assignments.sql
SET lock_timeout = '5s';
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
-- "plans assigned to me" (GET /api/plans), and the finish's lookup by workout.
CREATE INDEX IF NOT EXISTS idx_plan_assignments_user ON plan_assignments (user_id, plan_id);
CREATE INDEX IF NOT EXISTS idx_plan_assignments_session ON plan_assignments (started_session_id)
  WHERE started_session_id IS NOT NULL;
