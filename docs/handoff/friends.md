[← Docs index](../../HANDOFF.md) · [README](../../README.md)

Friends are other users, addressed by username (user ids are never sent to the client).
A friendship is a `friendships` row, `pending` until the other side accepts. Routes are in
`backend/src/routes/friends.js` and `backend/src/routes/feed.js`, all behind `requireAuth`:

| Method | Path | Notes |
|--------|------|-------|
| GET | `/api/friends` | Friends plus incoming/outgoing pending requests |
| GET | `/api/friends/search?q=` | Username lookup |
| POST | `/api/friends/requests` | `{ username }`: send a request |
| POST | `/api/friends/requests/:username/accept` | Accept an incoming request |
| DELETE | `/api/friends/requests/:username` | Decline an incoming or cancel an outgoing request |
| DELETE | `/api/friends/:username` | Unfriend (either side) |
| GET | `/api/friends/:username/sessions?before=&limit=` | A friend's finished workouts, paged (`backend/src/db/paging.js`) |
| GET | `/api/friends/:username/sessions/:id` | One finished workout of a friend |
| GET | `/api/friends/:username/plans` | A friend's upcoming one-off plans (see [plans](plans.md)) |
| GET | `/api/feed?before=&limit=` | Finished workouts of all accepted friends, paged |
| GET | `/api/feed/planned` | Friends' plans for the next 7 days |

## Friends migration (one-time, on the VPS)

> **History:** these are one-time steps that are already applied on prod. They are kept for reference; prod is now deployed only with `./deploy.sh` (plus any new migration its feature doc lists).

Adds the `friendships` table + indexes. Idempotent (`IF NOT EXISTS` everywhere), safe to re-run.
Uses the standalone migration file rather than re-running `schema.sql`, so the
default-exercise seed doesn't re-add library exercises that were removed.

```bash
cd /var/work/LiftLog
git pull
cd backend
set -a; . ./.env; set +a                       # DATABASE_URL (app role liftlog_app)
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f migrations/2026-11-21-friends.sql
psql "$DATABASE_URL" -c '\d friendships'       # verify
pm2 restart liftlog
```

Note: `npm test` includes integration tests that write to the DB; they skip
themselves unless `DATABASE_URL` names a `*_test` database. Never run them on prod.
