-- Starting a friend's plan (idempotent; safe to re-run; additive only).
-- A workout started from someone else's one-off plan remembers whose plan it
-- was, so the live workout can say "from <username>'s plan". NULL for every
-- other workout. The friend's plan itself is never touched (it is not
-- soft-consumed: plans.started_session_id is only ever set for your own plan).
-- Harmless to the old code (nullable column), so apply it BEFORE deploying:
-- the new code reads/writes sessions.plan_owner_id.
-- Apply: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f migrations/2026-11-30-friend-plan-start.sql
-- Don't queue behind a long-running query holding a lock on sessions (and
-- block every request behind us): give up after 5s and re-run later.
SET lock_timeout = '5s';
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS plan_owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL;
