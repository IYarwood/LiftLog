[← Docs index](../../HANDOFF.md) · [README](../../README.md)

## Edited-workouts migration (one-time, on the VPS)

Adds the nullable `sessions.edited_at` column. Idempotent, safe to re-run, and harmless
to the old code, so apply it BEFORE deploying: the new code reads the column (the
leaderboard strength query fails without it). Same statement as
`backend/migrations/2026-11-23-session-edited-at.sql`, inlined because that file only
arrives with the pull that `deploy.sh` does.

```bash
cd /var/work/LiftLog
set -a; . backend/.env; set +a
pg_dump "$DATABASE_URL" -Fc -f ~/liftlog-$(date +%F-%H%M).dump      # backup
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -c 'ALTER TABLE sessions ADD COLUMN IF NOT EXISTS edited_at TIMESTAMPTZ;'
psql "$DATABASE_URL" -c '\d sessions'     # expect: edited_at | timestamp with time zone
./deploy.sh                                 # pull, stamp, npm install, pm2 restart liftlog
```
