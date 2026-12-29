# LiftLog — Claude Code Handoff

## What this is
A personal workout tracker web app migrated from a browser artifact (localStorage) to a self-hosted VPS app. The UI is a single vanilla HTML file — no framework, no build step. The backend is Express + PostgreSQL.

## Workflow
- **Local (Windows):** develop here, push to GitHub
- **VPS (Hostinger Ubuntu):** `git pull` + `pm2 restart` to deploy
- **Claude Code:** runs locally, reads this file, implements features, commits

## Repo structure
```
liftlog/
├── frontend/
│   └── index.html          # Full app UI — vanilla JS, no build step
├── backend/
│   ├── package.json
│   ├── .env.example        # Copy to .env on VPS, fill in DB password
│   ├── schema.sql          # Run ONCE on VPS to create tables + seed exercises
│   └── src/
│       ├── index.js        # Express entry point (port 3001)
│       ├── db/
│       │   └── pool.js     # pg Pool singleton
│       └── routes/
│           ├── exercises.js # GET/POST/DELETE /api/exercises
│           └── sessions.js  # All session/exercise/set routes
├── ecosystem.config.js     # PM2 config
├── deploy.sh               # Run on VPS after git pull
└── deploy/Caddyfile.liftlog # Read-only copy of the live /etc/caddy/Caddyfile blocks
```

## Stack
- **Frontend:** Single `index.html` served as a static file by Caddy
- **Backend:** Node.js + Express (no TypeScript)
- **Database:** PostgreSQL installed directly on VPS (not Docker)
- **Process manager:** PM2
- **Reverse proxy:** Caddy
- **Domain:** `liftlog.ianyarwood.com` (A record → VPS IP already set in Squarespace DNS)

## VPS context
- Hostinger VPS running Ubuntu
- Deploy path: `/var/work/LiftLog`
- Caddy config: `/etc/caddy/Caddyfile` — already configured for `liftlog.ianyarwood.com` and `test.liftlog.ianyarwood.com` (snapshot: `deploy/Caddyfile.liftlog`)
- PM2 and Caddy are installed and running

## DB roles
- **Least-privilege roles:** the apps connect as roles that each own their database, and neither is a superuser.
  - Prod: `liftlog_app` owns `liftlog`.
  - Staging: `liftlog_test_app` owns `liftlog_test`.
  - Both connect over TCP to `127.0.0.1:5432`. `DATABASE_URL` in each checkout's `backend/.env` is the only place their passwords live. PUBLIC CONNECT is revoked on both DBs.
- **Manual work:** for psql, pg_dump and migrations, use `set -a; . backend/.env; set +a` and then `psql "$DATABASE_URL"`. Run migrations as the app role, so new tables are owned by it.
  - Avoid `sudo -u postgres psql -d liftlog`: pg_hba requires a password for the `liftlog` DB, and anything `postgres` creates is owned by `postgres`, which `liftlog_app` cannot use.
- **Superuser:** the `postgres` password is in `/root/.secrets/postgres-superuser.pw` (0600). Use `sudo -u postgres` (peer auth) only for admin work against the maintenance DB `postgres`: `createuser`, `createdb`, `dropdb`, `REVOKE CONNECT`.
- **Restores:** always restore as the app role. See README "Backups → Restore".
  - After re-cloning staging from prod (`createdb liftlog_test --template liftlog`, or restoring a prod dump), run `/root/liftlog-db-rotation.sh reown-staging`.

---

## One-time VPS setup (already done or do manually via SSH — NOT Claude Code's job)

These steps are done once by hand over SSH. Claude Code does not need to do these.

```bash
# 1. Clone the repo
mkdir -p /var/work
cd /var/work
git clone https://github.com/IYarwood/LiftLog.git
cd LiftLog

# 2. Install backend dependencies
cd backend && npm install --omit=dev && cd ..

# 3. Set up environment
cp backend/.env.example backend/.env
nano backend/.env
# Set: DATABASE_URL=postgresql://liftlog_app:APP_PASSWORD@127.0.0.1:5432/liftlog

# 4. Create the app role + DB, then run schema AS the app role (ONE TIME ONLY; see "DB roles")
sudo -u postgres createuser --pwprompt liftlog_app        # same password as in .env
sudo -u postgres createdb -O liftlog_app liftlog
sudo -u postgres psql -d postgres -c "REVOKE CONNECT ON DATABASE liftlog FROM PUBLIC;"
set -a; . backend/.env; set +a
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f backend/schema.sql

# 5. Start with PM2
pm2 start ecosystem.config.js
pm2 save
pm2 startup  # follow the printed command to enable on reboot

# 6. Reload Caddy (blocks already in /etc/caddy/Caddyfile; copy in deploy/Caddyfile.liftlog)
sudo systemctl reload caddy
```

### Verify it's working
```bash
curl https://liftlog.ianyarwood.com/api/health
# → {"ok":true}

curl https://liftlog.ianyarwood.com/api/exercises
# → ["Bench Press","Squat", ...]
```

---

## Ongoing deploy workflow (after initial setup)

On the VPS via SSH:
```bash
cd /var/work/LiftLog
./deploy.sh
```

`deploy.sh` does: un-stamp asset versions → `git pull` → `stamp-assets.sh` → `npm install` → `pm2 restart liftlog`

### Frontend cache-busting
`index.html`, `login.html` and `js/auth.js` reference `api.js` / `auth.js` /
`auth.css` with `?v=dev`. `stamp-assets.sh` (run by `deploy.sh`) rewrites that
to `?v=<git short SHA>` so Safari fetches fresh copies after every deploy.
After a deploy those three files show as modified in `git status` — expected;
`deploy.sh` resets them before the next pull. A new script/stylesheet/import
should use `?v=dev` and be listed in `stamp-assets.sh`.

---

## User accounts migration (one-time, on the VPS)

Run these **in order** — the owner account must exist before its sessions can be backfilled:

```bash
cd /var/work/LiftLog
git pull
cd backend && npm install            # pulls in bcryptjs, jsonwebtoken

# 1. Add a JWT secret to backend/.env (one line):
echo "JWT_SECRET=$(openssl rand -hex 32)" >> .env

# 2. Apply idempotent schema changes (safe to re-run), as the app role:
set -a; . ./.env; set +a
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f schema.sql

# 3. Create the owner account:
node src/scripts/create-user.js ian <password>

# 4. Backfill existing sessions to the owner:
node src/scripts/backfill-owner.js ian

# 5. Restart:
pm2 restart liftlog
```

### Verify
```bash
# login returns a token
curl -s -X POST https://liftlog.ianyarwood.com/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"username":"ian","password":"<password>"}'

# sessions now require auth (401 without a token)
curl -s -o /dev/null -w '%{http_code}\n' https://liftlog.ianyarwood.com/api/sessions   # → 401

# exercises stay public
curl -s https://liftlog.ianyarwood.com/api/exercises   # → ["Bench Press", ...]
```

---

## Claude Code's job

Claude Code works **locally** only. Its responsibilities:
- Implement features, fix bugs, write code
- Run and test the backend locally if needed (`node backend/src/index.js`)
- Commit and push to GitHub
- Never SSH into the VPS or run deploy steps

---

## Database schema

Four tables (see `backend/schema.sql` for full DDL):
- `exercises` — library of exercise names (seeded with 15 defaults)
- `sessions` — workout sessions (started_at, finished_at)
- `session_exercises` — exercises within a session, ordered by `position`
- `sets` — individual sets (reps, weight, saved_at), ordered by `position`

Client generates all IDs (`uid()` → random string). `saved_at` is null until the user taps "save" on a set.

---

## API contract

All routes under `/api`. Caddy proxies `/api/*` to `localhost:3001`.

### Auth
| Method | Path | Body | Notes |
|--------|------|------|-------|
| POST | `/api/auth/login` | `{ username, password }` | → `{ token, username }` or 401 (generic) |
| GET | `/api/auth/me` | — | Bearer token → `{ username }` or 401 |

All `/api/sessions/*` routes now require `Authorization: Bearer <token>`.
`/api/exercises` and `/api/health` remain public.

### Exercises
| Method | Path | Body | Notes |
|--------|------|------|-------|
| GET | `/api/exercises` | — | Returns `string[]` |
| POST | `/api/exercises` | `{ name }` | → `{ ok, name }`; **409** `{ error, name }` if the name exists ignoring case (`name` = existing library spelling) |
| DELETE | `/api/exercises/:name` | — | Removes from library |

### Sessions
| Method | Path | Body | Notes |
|--------|------|------|-------|
| GET | `/api/sessions` | — | All completed sessions, full shape |
| GET | `/api/sessions/active` | — | In-progress session or `null` |
| GET | `/api/sessions/:id` | — | Single session, full shape |
| POST | `/api/sessions` | `{ id, startedAt }` | Start session. **409** `{ error, activeId }` if one is already in progress (one live workout per user; the user row is locked `FOR NO KEY UPDATE`) |
| PATCH | `/api/sessions/:id/finish` | — | Sets finished_at = NOW(); fills partly typed planned rows from their target, deletes unsaved 0/empty × 0/empty rows (see Planned workouts). **409** `{ code: 'empty_workout' }` (nothing changed) if no set has reps > 0 or weight > 0 — the client offers to discard |
| POST | `/api/sessions/:id/exercises` | `{ id, name }` | Add exercise to session. Position = last + 1 (server-assigned; a sent `position` is ignored). **409** `{ error, id, name }` if the session already has that name ignoring case; re-sending the same `{ id, name }` is a 200 no-op |
| DELETE | `/api/sessions/:id/exercises/:exId` | — | Remove exercise |
| POST | `/api/sessions/:id/exercises/:exId/swap` | `{ name }` | LIVE only. Swap the exercise (see Swap + reorder). → `{ ok, mode: 'renamed'\|'split'\|'merged', exerciseId, session }`. 400 bad/same name, 404 not yours, 409 `already_finished` |
| PUT | `/api/sessions/:id/exercises/order` | `{ ids: [...] }` | LIVE only. Every exercise id of the workout, in the new order → positions 0..n-1. 400 `order_mismatch` if the list isn't exactly the workout's ids, 404 not yours, 409 `already_finished` |
| POST | `/api/sessions/:id/exercises/:exId/sets` | `{ id }` | Add empty set. Position = last + 1 (server-assigned) |
| PATCH | `/api/sessions/:id/exercises/:exId/sets/:setId` | `{ reps?, weight?, savedAt? }` | Update set fields. Omitted field = unchanged; `null` (or `''`) = clear. reps 0–9999 whole, weight 0–9999.99, else **400**. With `savedAt` (the save tap), a set that would have neither reps nor weight (> 0) is **400** `{ code: 'empty_set' }` |
| DELETE | `/api/sessions/:id/exercises/:exId/sets/:setId` | — | Remove set |
| DELETE | `/api/sessions/:id` | — | Delete a whole workout (owner only; a finished one only inside the edit window) |
| DELETE | `/api/sessions/:id?discard=1` / `?discard=empty` | — | Discard a LIVE workout: **409** `already_finished` if it was finished; with `empty` also **409** `has_sets` if any set has reps > 0 or weight > 0. → `{ ok, planRestored }` |

**Edit window.** The writes above (add/remove exercise, add/edit/remove set, delete workout)
also work on a FINISHED workout, but only for its owner and only within
`EDIT_WINDOW_DAYS` (7, `backend/src/db/editWindow.js`) of `finished_at`. After that they
return **403** `{ error: "Editing closed: ...", code: "edit_window_closed" }`. In-progress
workouts are never limited. Any write to a finished workout sets `sessions.edited_at`
(shown as an "edited" tag in the detail view, the feed and on strength-board PRs).
`PATCH /finish` on an already-finished workout is a 200 no-op (it no longer moves `finished_at`).
Session shape gains `editedAt` (null if never edited) and `editableUntil`.
The edit UI never autosaves set values: typed changes live in a local draft
(`frontend/js/editDraft.js`) and only **done** sends them, one PATCH per changed set with only
the changed fields, after validation. Leaving without done discards the draft (confirm if
changed). Add/delete set, remove exercise and delete workout are immediate. A PATCH that would
clear reps/weight (null) on a finished workout is a 400. Live workouts keep the autosave queue.

### Session shape returned by API
```json
{
  "id": "_abc123",
  "startedAt": "2025-01-15T14:30:00.000Z",
  "finishedAt": "2025-01-15T15:45:00.000Z",
  "exercises": [
    {
      "id": "_def456",
      "name": "Bench Press",
      "sets": [
        { "id": "_ghi789", "reps": 8, "weight": 185, "savedAt": "2025-01-15T14:35:00.000Z" }
      ]
    }
  ]
}
```

---

## Known gotchas
- `GET /api/sessions/active` must be registered BEFORE `GET /api/sessions/:id` in the router — already handled correctly in `sessions.js`.
- `updateSetField` debounces API calls by 600ms to avoid hammering the server on every keystroke — intentional. The queue lives in `frontend/js/saveQueue.js`: it captures the target ids at edit time and merges a set's fields. `finishSession` and `reloadActive` await `setSaves.flushAll()` first, so nothing typed just before FINISH is lost.
  `finishSession` also waits for in-flight "save" taps (`settleSetSaves()`) before the flush and
  before `PATCH /finish`; a save tap that failed (network/timeout/5xx) stops the finish with
  "Your sets didn't save — check your connection, then tap FINISH again."
- Every API call has a timeout (`frontend/js/api.js`: `DEFAULT_TIMEOUT_MS` 15s, per call
  `{ timeoutMs }`, 0 = none; the full history `GET /sessions` uses `LONG_TIMEOUT_MS` 60s). A timeout
  throws a status-less `TimeoutError` (`err.timeout`), i.e. a network error: the save queue keeps
  and retries it, and the UI shows the usual "check your connection" message.
- Exercise names can contain spaces/apostrophes. DELETE uses `:name` as a URL param — `encodeURIComponent` on frontend (done), `req.params.name` in query (done).
- `exerciseStats` computes PR/avg from the in-memory `sessions` array. Stats for the active session won't include the current workout — by design.

---

## MVP cuts (intentional, add later)
- No signup, password reset, or token refresh — username/password login only. Exercise library remains shared.
- No data export
- No exercise reordering within a session
- No editing of completed sessions
- No rep/weight units toggle (lbs only)

---

## Friends migration (one-time, on the VPS)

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

---

## Case-insensitive exercise names migration (one-time, on the VPS)

Adds a unique index on `lower(exercises.name)` so the shared library can't hold
"Squat" and "squat" side by side (the API returns 409 for both exact and
case-variant duplicates). Idempotent, safe to re-run. Back up first.

```bash
cd /var/work/LiftLog
git pull
cd backend
set -a; . ./.env; set +a
pg_dump "$DATABASE_URL" -Fc -f ~/liftlog-$(date +%F-%H%M).dump      # backup
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f migrations/2026-11-22-exercise-name-ci-unique.sql
psql "$DATABASE_URL" -c '\d exercises'      # expect idx_exercises_name_lower UNIQUE (lower(name))
pm2 restart liftlog
```

### If it fails with "exercises has names that differ only by case"
The guard aborts before creating anything and lists the clashing names. Find them with:

```sql
SELECT lower(name) AS key, array_agg(name ORDER BY created_at) AS variants
  FROM exercises GROUP BY lower(name) HAVING count(*) > 1;
```

Then, for each group, keep one spelling and rename or delete the others (with the
owner's say-so — the library is shared). Logged workouts store the name as text
(`session_exercises.name`), so deleting a library row never touches history.
Re-run the migration afterwards.

---

## Leaderboards

Tab **RANKS** (5th bottom tab) → page with a Weekly | Monthly | Strength segmented control.
No new tables, indexes or migrations: computed on the fly (small data).

Who's on a board: the viewer + **accepted** friends only (same rule as `/api/feed`).
What counts: **finished** sessions only. All under `requireAuth`.

| Method | Path | Notes |
|--------|------|-------|
| GET | `/api/leaderboard/weekly?offset=0` | Points board, Monday 00:00 reset. `offset=-1` = last week (0 to -520) |
| GET | `/api/leaderboard/monthly?offset=0` | Points board, 1st 00:00 reset |
| GET | `/api/leaderboard/strength` | One row per exercise anyone on the board has done, with its holder |
| GET | `/api/leaderboard/strength/:exercise` | Everyone's best for one exercise (name matched ignoring case); 404 if nobody on the board did it |

Scoring constants live in `backend/src/leaderboard/points.js` (timezone, caps, 25% guard,
rep range). Timezone defaults to `America/New_York`; set `LEADERBOARD_TZ=<IANA zone>` in
`backend/.env` (and `pm2 restart`) to change it without a code change.

- **Progress:** per exercise (case-insensitive), best e1RM = weight × (1 + reps/30) from
  sets with 1–12 reps and weight > 0, this period vs the 8 weeks before the period
  started. Points = round(% gain × 10), min 0, cap 50/week or 100/month per exercise.
  No baseline → 0 (sets the baseline). Gain > 25% → 0 (ignored as a likely typo).
  All progress points together are capped at `PROGRESS_TOTAL_CAP` = 150/week, 400/month
  (`progressRaw` / `progress` / `progressCapped` in the API; "capped" line in the UI).
- **Consistency:** 10 pts per distinct local day with a finished workout that logged at
  least one set with reps ≥ 1; cap 4 days/week, 16 days/month.
- **Strength:** heaviest weight (reps ≥ 1, weight > 0); tiebreak more reps, then earliest
  finished session. e1RM is shown only for ≤ 12 reps and never used for ranking.
  Bodyweight sets (weight 0) don't appear.
  **Crown guard** (`CROWN_MAX_JUMP_PCT` = 50), judged per WORKOUT: take each user's best
  lift per workout; a workout's best only ranks if a DIFFERENT workout's best is within 50%
  of it, either way (so 2250 typed for all 3 sets of one workout can't back itself up, and a
  bogus 9999 can't back up a bogus 2250). The user's ranked lift is their heaviest backed-up
  workout best; the ones above it come back in `unverified` (greyed out in the UI). A user
  with one workout of an exercise has no ranked entry yet; an exercise may have `holder: null`.

---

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

---

## Planned workouts + routines

Home → **planned** section (next 3 plans, each with **start**) and **plans & routines ›**
→ PLANS page with a planned | routines switch. Tapping a plan opens the editor
(exercise picker = the same add-exercise sheet; sets × reps steppers; optional target lb).

- **Plan** (`kind: 'plan'`): one-off, for a date. **Start** turns it into today's live
  workout and the plan is used up: soft-consumed (`plans.started_session_id` = the
  workout, hidden from every plan query), deleted when that workout is **finished**, and
  back again if the workout is **discarded/deleted** (FK `ON DELETE SET NULL`).
  "Save as routine" copies it.
- **Routine** (`kind: 'routine'`): named template. **Start** creates a workout and keeps it.
  "Plan for a date" copies it into a new plan.
- **Starting** (`POST /api/plans/:id/start`) creates a normal in-progress session: one
  exercise per planned exercise and N set rows (N = target sets) with `reps`/`weight` NULL
  and `sets.target_reps` / `sets.target_weight` holding the target (shown as placeholders).
  409 `{ activeId }` if a workout is already in progress.
- **Saving a planned row** ("save" tap) fills its blank fields from the target
  (`setSaveValues` in `frontend/js/plans.js`); no target weight → 0, as for normal rows.
  A normal row with both fields blank isn't saved (inline hint); the server refuses
  any save that would be 0 × 0 (`empty_set`).
- **FINISH with nothing logged** asks "Nothing logged — discard this workout?" and uses
  `?discard=empty`; the "discard workout" link uses `?discard=1`. Neither can delete a
  finished workout. If the server says `empty_workout` while the screen shows sets, the
  client says the sets didn't save instead of offering to discard.
- **Unfilled rows never count.** `PATCH /api/sessions/:id/finish`, in one transaction:
  (1) an unsaved planned row with exactly one of reps/weight typed gets the other from its
  target (weight: target or 0) — what "save" stores; (2) every unsaved row still
  0/empty × 0/empty (planned or not) is deleted, and so is an exercise left with no sets
  by that; (3) 409 `empty_workout` if nothing is logged; (4) the soft-consumed plan is
  deleted. The client keeps the same copy locally (`finishedCopy` in `frontend/js/plans.js`). Live workouts are never in stats/leaderboard/feed (finished only), so the
  rows are gone before anything can count them.
- **Friends** see your **upcoming one-off plans** (today or later, in `LEADERBOARD_TZ`):
  on your profile (friend history page, "planned") and in their feed ("planned · next 7
  days"). Never routines, never past plans. Non-friends get 404. Plans are separate tables,
  so they never touch the leaderboard, streaks or stats.
- **Friends can start your plans.** Those friend plan cards have **start**: the same
  `POST /api/plans/:id/start` creates the FRIEND's own live workout copied from your plan
  (same exercises, N target rows, target reps + weight). Only a plan the friend can see
  (accepted friend, one-off, today or later, not started) — anything else is 404, so
  routines stay private. Your plan is NOT consumed: `started_session_id` is only ever set
  for your own plan, so finishing/discarding the friend's copy never touches it. All the
  own-start rules apply (user lock, 409 `{ activeId }`, save = target, finish prune,
  discard). The session stores `sessions.plan_owner_id` → `fromUsername` on the live
  session (`/sessions/active`, the start response), shown as "from <username>'s plan".
  Friend plan items now include `id` (still never the owner's user id or `kind`).

| Method | Path | Notes |
|--------|------|-------|
| GET | `/api/plans` | `{ plans: [...soonest first], routines: [...by name] }` (mine) |
| GET | `/api/plans/:id` | one of mine, else 404 |
| POST | `/api/plans` | `{ kind, name?, plannedFor?, exercises: [{ name, sets, reps, weight? }] }` |
| PUT | `/api/plans/:id` | replace name / date / exercises (kind can't change) |
| DELETE | `/api/plans/:id` | |
| POST | `/api/plans/:id/start` | → new live session (same shape as `/sessions/active`); also an accepted friend's visible plan (copied, not consumed; `fromUsername`) |
| GET | `/api/friends/:username/plans` | friend's upcoming plans; 404 unless accepted friends |
| GET | `/api/feed/planned` | all friends' plans for the next 7 days, with `username` |

Validation (`backend/src/validation/plan.js`): sets 1–20, reps 1–100 (whole), weight
optional 0–9999.99, exercise names as everywhere (Title Cased, 1–60, once per plan
ignoring case), routine name required (≤ 60), plan date `YYYY-MM-DD`, ≤ 30 exercises,
≤ 200 plans + routines per user. Set shape gains `targetReps` / `targetWeight` (null for
normal sets).

### Planned-workouts migration (one-time, on the VPS)

New tables `plans`, `plan_exercises`, nullable `plans.started_session_id` (FK to
sessions, `ON DELETE SET NULL`) and two nullable columns on `sets`. Additive, idempotent,
harmless to the old code, so apply it BEFORE deploying (the new code reads
`sets.target_reps` and `plans.started_session_id`). The SQL file only arrives with the pull, so fetch it first:

```bash
cd /var/work/LiftLog
set -a; . backend/.env; set +a
pg_dump "$DATABASE_URL" -Fc -f ~/liftlog-$(date +%F-%H%M).dump      # backup
git fetch origin
git show origin/main:backend/migrations/2026-11-30-planned-workouts.sql \
  | psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f -
psql "$DATABASE_URL" -c '\d plans' -c '\d sets'   # expect target_reps, target_weight on sets
./deploy.sh
```

---

## Swap + reorder (live workout)

Each exercise card in a live workout has **⇄ swap** (next to ×). It opens the add-exercise
sheet in swap mode ("SWAP EXERCISE · replacing X"); pick or create the replacement. The
client flushes the save queue first (typed values reach the server before rows move) and
refuses while a value on that exercise is invalid.

`POST /api/sessions/:id/exercises/:exId/swap` — one transaction (session, exercise and its
sets locked):
- **Saved sets never move** — they were done on the old exercise and stay there for
  history, PRs, stats and the leaderboard.
- **Unsaved rows** (planned target rows included) move, keeping typed/target **reps**; their
  **weight** (typed and target) is cleared — a weight for another movement means nothing.
- **No saved sets** → `renamed`: renamed in place (same id, position, rows).
- **Some saved** → `split`: client confirms ("Keep your 2 saved sets on Bench Press and move
  the rest to Dumbbell Press?"); the old exercise keeps its saved sets and the new one is
  inserted right after it with the rest (empty if nothing was left).
- **Name already in the workout** → `merged`: client confirms; the unsaved rows are
  appended to that exercise; the old one keeps its saved sets, or is removed if it had none.
  (Merge rather than block: at the gym "the bench is taken, do the DB press I had later"
  is the common case.)
- A retried request is harmless (nothing unsaved is left to move).
- **Late saves.** A set PATCH aimed at the old exercise after its row moved gets **409
  `{ code: 'moved', exId }`** (never a 200 that saved nothing); also when the old exercise
  was merged away. The client waits for in-flight "save" taps and the save queue before
  swapping, and on `moved` reloads the workout and tells the user to save again.
- **Live intent (`?live=1`).** Add/remove exercise, add/delete set and set PATCH are shared
  by the live screen and the edit-a-finished-workout flow. The live screen sends `?live=1`
  (header `X-Live: 1` also works): if that workout is finished (e.g. on another device) it is
  **409 `already_finished`** and nothing changes — checked first, so a set/exercise pruned at
  finish says "finished", not 404/moved. The edit flow sends no flag and is unchanged.
  Swap and reorder are live-only and also check finished first.
- Every `409 already_finished` on the live screen — and `reloadActive()` finding no live
  workout or a different one — goes through `workoutFinishedElsewhere()`: drop the local
  live workout and queued saves, say so, go home. No ghost live workout.
- The live check is **atomic with the write**: each live write carries
  `EXISTS (session not finished ... FOR SHARE)` in the same statement, so it waits for a
  finish that is in flight and then changes nothing (0 rows → 409 `already_finished`).
- A **404** from any live write (the workout was discarded elsewhere, or the row is gone)
  goes through `reloadActive()`: no live workout on the server → `workoutFinishedElsewhere()`;
  a different live workout → that one is shown instead. The same check runs when the app
  comes back to the foreground (`visibilitychange`). Our own FINISH in flight never reads
  as "finished elsewhere".
- A save refused with `moved` is re-queued for the returned `exId` with the typed **reps
  only** (a swap clears weight on purpose), then the workout reloads. `reloadActive()`
  checks queued saves against the server copy before flushing, so that save is sent.
- × on an exercise with saved sets confirms ("Remove Bench Press and its 2 saved sets?");
  with none it is still instant.

**Reorder**: a **reorder** link above the exercises (2+ exercises) switches to compact cards
with ↑ / ↓ (44px); **done** goes back. A mode rather than always-on arrows keeps the normal
logging view uncluttered and avoids drag-and-drop, which is fiddly on iPhone. Each tap moves
the card at once; the full id list is sent with `PUT /api/sessions/:id/exercises/order`, one
request at a time and always the latest order (fast taps all count). Sets belong to their
exercise, so saved sets, unsaved rows and typed values move with it. FINISH waits for a
pending order save; history keeps the order (it reads `ORDER BY position`). The plan/routine
editor has ↑ / ↓ on each card; the order is saved with the plan (`plan_exercises.position`).

**iPhone taps**: `* { touch-action: manipulation; }` (index.html, auth.css) stops a fast
second tap on a stepper/save/arrow from double-tap-zooming the page, so both taps count.
Pinch-zoom still works; the viewport meta is deliberately NOT `user-scalable=no` /
`maximum-scale`. All inputs are ≥ 16px (the login inputs were 15px), so focusing one never
auto-zooms.

### Friend-plan migration (one-time, on the VPS)

Adds the nullable `sessions.plan_owner_id` (FK users, `ON DELETE SET NULL`). Additive,
idempotent, harmless to the old code, so apply it BEFORE deploying (the new code reads and
writes the column; plan start and `/sessions/active` fail without it). Order: the
planned-workouts migration above must already be applied (it is, if PR #16 is live), then:

One chain, so `deploy.sh` never runs if the backup or the migration fails (the migration
gives up after 5s if it can't get its lock — just re-run):

```bash
cd /var/work/LiftLog && set -a && . backend/.env && set +a \
  && pg_dump "$DATABASE_URL" -Fc -f ~/liftlog-$(date +%F-%H%M).dump \
  && git fetch origin \
  && git show origin/main:backend/migrations/2026-11-30-friend-plan-start.sql \
       | psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f - \
  && psql "$DATABASE_URL" -Atc "SELECT 1 FROM information_schema.columns WHERE table_name='sessions' AND column_name='plan_owner_id'" | grep -qx 1 \
  && ./deploy.sh
```

---

## Supersets

Exercises done back to back ("10 dips straight into 10 push-ups, rest, repeat") can be
linked. **Sets stay per exercise** exactly as before: a superset is only a label on the
exercises, so stats, PRs, the leaderboard and the strength board keep counting each
exercise on its own. A "round" is just set *n* of every exercise in the group.

**Storage** (migration `backend/migrations/2026-12-03-supersets.sql`, additive):
- `session_exercises.superset_id TEXT` — exercises of one workout with the same value are
  one superset; NULL = normal. The order inside a group is `position`.
- `session_exercises.round_offset INTEGER` — rounds a member starts late by (NULL = 0;
  see swap below). Cleared whenever the exercise leaves its group.
- `plan_exercises.superset_group INTEGER` — the same for plans/routines (1, 2, … per plan).

**Rules the server keeps** (`backend/src/db/supersets.js`): a group is contiguous by
position and has ≥ 2 exercises. A group left with one exercise (exercise removed, merged
away by a swap, pruned at FINISH) goes back to NULL; a group split apart by a plain reorder
becomes its runs. 2+ exercises per group are supported.

**API** (shape: session exercises gain `supersetId` and plan exercises gain `superset`
**only when linked** — unlinked data has the exact old shape):

| Method | Path | Notes |
|--------|------|-------|
| PUT | `/api/sessions/:id/exercises/order` | Optional `supersets: { <exId>: <groupId> }` for every LINKED exercise (client-made ids, `_` + letters/digits ≤ 64; `{}` = none). Omitted = keep the stored groups. 400 `superset_split` if a group isn't contiguous in `ids`. Link/unlink/split all go through this call, so they share the reorder's one-at-a-time queue and its guards (409 `already_finished`, 404, `order_mismatch`) |
| POST | `/api/sessions/:id/exercises` | Optional `supersetWith: <exId>` (+ `supersetId`): positions are renumbered 0..n-1 first (old data can hold ties), then the new exercise goes right after that exercise's superset and is linked to it (the anchor's group id wins). 404 if the anchor isn't in the workout. Response adds `supersetId` — the stored one, read back after normalizing |
| POST | `/api/sessions/:id/exercises/:exId/sets` | Optional `targetReps` (1–100) / `targetWeight` (0–9999.99, needs targetReps): a planned row, **live writes only** (`?live=1`, else 400). Used when a typed line is added to a live workout |
| DELETE | `/api/sessions/:id/exercises/:exId` | One statement: removing one of a superset of two also unlinks the other |
| POST | `/api/plans`, PUT `/api/plans/:id` | Exercises may carry `superset` (number or short text): neighbours with the same value are one superset; stored/returned as 1, 2, … |
| POST | `/api/plans/:id/start` | Own or a friend's plan: the new workout's exercises start linked |

Swap inside a superset: `renamed` keeps the group; `merged` away → the group is re-checked.
`split` (the old exercise has saved sets, i.e. some rounds are done): the old exercise keeps
its saved sets and **leaves** the superset, as a normal card right above it; the replacement
takes its place in the group with `round_offset` = old offset + the index of the old
exercise's FIRST UNSAVED row, so it continues at that round, lined up with its partners
(rounds 1 and 3 saved, 2 not → it starts at round 2; its moved rows follow one per round) (`roundOffset` in the
API; rounds, history and the share card all honour it). The group never grows a dead member.

**Client** (`frontend/js/supersets.js` pure helpers; UI in `index.html`):
- Live workout: a superset is ONE card "Dips + Push-Up", logged round by round. Only the
  current round (first not finished) is open, with the REPS/LB header once; finished rounds
  fold to one line and later rounds to a quiet "Round 3 · 10 + 10" line (tap opens either).
  Uneven sets = a "half round". Locally, any change of an exercise's group drops its
  `roundOffset` (`setGroup` in `js/supersets.js`), as the server does. **split** unlinks;
  × removes the whole superset (asks); each exercise has its own ⇄ swap and × in the card.
  **+ add round** adds one set row to each exercise. **+ superset** on any card opens the
  picker ("SUPERSET WITH DIPS"): a new exercise is added linked (with as many set rows as
  the superset has rounds); one already in the workout is moved next to it and linked.
- Reorder mode: a superset is one block that moves as a unit; "link A and B" joints
  between neighbours, "linked · tap to unlink" inside a block.
- Weight placeholder in a superset row = that exercise's previous round's weight; "save"
  with a blank weight stores it (only for a row that has reps; it beats the plan target).
  FINISH does the same: rows with reps typed and a blank weight get that carried weight
  queued as typed input (`carryFills`) before the flush, so save and finish store the same.
- The live ADD EXERCISE search parses typed lines too ("Dips 3x10 + Push-Up 3x10" → "＋ add
  superset …": added linked, each with its rounds as planned rows). Text that looks like a
  plan line is never offered as `+ create` (no junk library names). Different set counts in
  one superset line take the larger as the rounds count.
- History detail: a round table (row per round, column per exercise, "8 × 135", reps only
  without weight), then rounds + each exercise's max (or total reps). Pills: one
  superset-coloured pill per superset (history, home, feed, friend history).
- Plans: card line "Dips + Push-Up  3 × 10 + 10" / "4 × 8 @ 135 + 8" (a weight sits next to
  its own exercise; none = nothing printed; the live card's target uses the same parts); editor card with a shared **rounds**
  stepper, reps + lb per exercise, "split into two exercises", "+ superset". Typing a line
  like `Dips + Push-Up 3 × 10 + 10`, `Dips 3x10 + Pushups 3x10` or `Squat 5x5 @ 225` into
  the editor's ADD EXERCISE search offers "＋ add …" with those targets (`parsePlanLine` in
  `frontend/js/plans.js`; names matched to the library ignoring case/punctuation/plural).
- Share image: a superset is a block with a periwinkle rail, "superset · N rounds" with
  round numbers over the set columns, a dashed line between its exercises, and a
  "superset" key entry only when the card has one.

### Supersets migration (one-time, on the VPS)

Additive, idempotent, harmless to the old code — apply it BEFORE deploying (the new code
reads both columns). Gives up after 5s if it can't get its lock; just re-run.

```bash
cd /var/work/LiftLog && set -a && . backend/.env && set +a \
  && pg_dump "$DATABASE_URL" -Fc -f ~/liftlog-$(date +%F-%H%M).dump \
  && git fetch origin \
  && git show origin/main:backend/migrations/2026-12-03-supersets.sql \
       | psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f - \
  && psql "$DATABASE_URL" -Atc "SELECT count(*) FROM information_schema.columns WHERE (table_name, column_name) IN (('session_exercises','superset_id'),('session_exercises','round_offset'),('plan_exercises','superset_group'))" | grep -qx 3 \
  && ./deploy.sh
```

## Muscle groups

Every library exercise has exactly one muscle group from a fixed list, in this order:
chest · back · shoulders · arms · quads · hams/glutes · core · misc. "all" is only a filter.

**Storage** (migration `backend/migrations/2026-12-07-muscle-groups.sql`, additive):
`exercises.muscle_group TEXT`, nullable, with a CHECK on the list. NULL = no group yet and
shows as misc. The migration backfills known names (lower-cased, trimmed, from a fixed
name list) and only ever fills a NULL, so re-running it never overwrites a group someone
chose. Unknown names stay NULL. The list lives in `backend/src/validation/muscleGroup.js`
and `frontend/js/muscleGroups.js`, and in the CHECK. Keep all three in step.

**API** (`backend/src/routes/exercises.js`):
- `GET /api/exercises` is unchanged (`["Bench Press", ...]`). `GET /api/exercises?groups=1`
  returns `[{ name, group }]` (group null = misc). The app uses the second.
- `POST /api/exercises` and `PATCH /api/exercises/:name` take an optional `group`: one of the
  list, case-insensitive, or null. Anything else gives 400. On PATCH, leaving it out keeps the
  group and null clears it. Both return `{ ok, name, group }`. A 409 on POST also returns the
  existing row's `group`, and that group is not changed. Anyone can set a group, the same as
  renaming.

**Client** (`frontend/js/muscleGroups.js` pure helpers; UI in `index.html`):
- Add sheet (add, swap, "+ superset", plan editor): one row of chips under the search box.
  Add opens on the last chip used on this device (`localStorage` `liftlog.addChip`). Swap
  opens on the replaced exercise's group. "+ superset" opens on all. The search box is not
  autofocused. With "all", the list is A to Z with a group tag. With a chip, search works
  inside the chip, shows "in other groups" below, and has a "N in X · M in all · show all"
  footer. With a chip on, create puts the exercise in that chip. From "all", it asks for a
  group first, or "skip, put it in misc" (NULL). New names from a typed plan line go into the
  chip's group, or NULL.
- Exercises page: chips with counts, sections by group. "edit" changes the name and group
  together. The new-exercise box shows group chips once you type, defaulting to the viewed
  chip, or misc.
- History, feed and friend-history cards show a "chest · shoulders · arms" line, built from
  the library groups of the logged exercises. Misc exercises and names no longer in the
  library are left out.

### Muscle groups migration (one-time, on the VPS)

Additive, idempotent, harmless to the old code. Apply it BEFORE deploying, because the new
code selects the column. It gives up after 5s if it can't get its lock; just re-run it.

```bash
cd /var/work/LiftLog && set -a && . backend/.env && set +a \
  && pg_dump "$DATABASE_URL" -Fc -f ~/liftlog-$(date +%F-%H%M).dump \
  && git fetch origin \
  && git show origin/main:backend/migrations/2026-12-07-muscle-groups.sql \
       | psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f - \
  && psql "$DATABASE_URL" -Atc "SELECT count(*) FROM information_schema.columns WHERE table_name = 'exercises' AND column_name = 'muscle_group'" | grep -qx 1 \
  && ./deploy.sh
```

## Timed sets (log time, weight, or both)

An exercise **tracks** a list of set fields: `reps_weight` (reps + lb, the default),
`time`, or `time_weight` (time + lb; the weight is optional). The table is in
`backend/src/validation/tracking.js` and `frontend/js/timed.js` (keep them in step); a
later type such as cardio is a new entry there, a column per new field, and the value
added to the CHECKs.

**Storage** (migration `backend/migrations/2026-12-08-timed-sets.sql`, additive):
- `exercises.tracks` (NULL = reps + lb). Anyone can change it, like the group. The
  migration sets obvious timed names (Plank, Side Plank, Wall Sit, Dead Hang, Hollow Hold,
  L-Sit, Farmer's Carry/Walk, Suitcase Carry, ...) only where it is still NULL.
- `session_exercises.tracks`: copied from the library (or sent by the client) when the
  exercise is added to a workout. A logged workout always reads the way it was logged; a
  library change only reaches a LIVE workout's exercise that has nothing logged yet.
- `sets.duration_sec` (whole seconds, 0–35999) and `sets.target_duration`;
  `plan_exercises.target_duration`. A timed plan row has no `target_reps`, so that
  column's NOT NULL became `CHECK (target_reps IS NOT NULL OR target_duration IS NOT NULL)`.

**API**: `GET /api/exercises?groups=1` items gain `tracks`; POST/PATCH `/api/exercises`
take `tracks` (null = default). Session exercises carry `tracks`; sets carry `duration`
and `targetDuration`. `PATCH .../sets/:id` takes `duration` and refuses (400
`wrong_field`) a value for a field the exercise doesn't log; saving a timed set needs a
time > 0 (`empty_set`). Plans take `duration` (seconds) instead of `reps`. Finish fills /
prunes timed planned rows like reps rows. The leaderboard never counts a timed set as a
lift (a planks-only workout still counts as a training day).

**Client**: the TIME box takes digits that fill from the right (3 → 0:03, 3 0 → 0:30;
"90" becomes 1:30 on blur). The optional timer stores its start time in `localStorage`
(`liftlog.timer`), so it survives a reload / locked phone, keeps the screen awake via the
Wake Lock API where supported, and STOP only fills the TIME box (save is still a tap).
FINISH with a timer running asks to stop it and log that time.

### Timed sets migration (one-time, on the VPS)

Additive, idempotent, harmless to the old code. Apply it BEFORE deploying (the new code
selects the columns). It gives up after 5s if it can't get its lock; just re-run it.

```bash
cd /var/work/LiftLog && set -a && . backend/.env && set +a \
  && pg_dump "$DATABASE_URL" -Fc -f ~/liftlog-$(date +%F-%H%M).dump \
  && git fetch origin \
  && git show origin/main:backend/migrations/2026-12-08-timed-sets.sql \
       | psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f - \
  && psql "$DATABASE_URL" -Atc "SELECT count(*) FROM information_schema.columns WHERE (table_name, column_name) IN (('exercises','tracks'),('session_exercises','tracks'),('sets','duration_sec'),('sets','target_duration'),('plan_exercises','target_duration'))" | grep -qx 5 \
  && ./deploy.sh
```

## Cardio (Update 04)

A fourth **tracks** type, `cardio`, plus a `cardio` muscle group (before misc). Each cardio
set is an **interval** logging a **time** (required), a **distance** and an **incline** (both
optional). There is **no pace input**: pace is always time ÷ distance, shown read-only
(live card, history, share). Same tables as timed sets (`backend/src/validation/tracking.js`,
`frontend/js/timed.js`); cardio counts as timed, so the TIME box, the timer, finish fill /
prune and the leaderboard rule (never a lift; a cardio-only workout is a training day) all apply.

**Units** are per exercise: `exercises.distance_unit` `mi` (NULL = mi, the default) / `km` /
`m` (pace per 500 m: the rower). Copied to `session_exercises.distance_unit` when added, like
`tracks`, so a logged workout keeps its unit. "Best pace" only counts intervals of at least a
mile (500 m for metres). Weekly cardio time / distance (all units added up in miles) shows on
History only, never on Ranks.

**Storage** (migration `backend/migrations/2026-12-11-cardio.sql`, additive, idempotent):
- `sets.distance NUMERIC(7,2)`, `sets.incline NUMERIC(4,1)` (0–40 %), `sets.target_distance`,
  `sets.target_incline`; `exercises.distance_unit`, `session_exercises.distance_unit`.
- `plan_exercises.target_intervals JSONB`: a cardio plan row's
  `[{ duration, distance, incline }]` (one planned set per interval; `target_duration` is the
  first one's time, `target_sets` the count). `plan_exercises.distance_unit` is the unit those
  distances are in (NULL on older rows = the library's); starting the plan converts them if
  the library's unit has changed since.
- The group / tracks CHECKs are widened (swapped only while they lack `'cardio'`; the small
  tables are scanned under the ALTER's lock). The library's **Elliptical** moves to the cardio group and type; nothing logged
  is touched.

**API**: library items / POST / PATCH carry `unit` for cardio; session exercises carry `unit`;
cardio sets carry `distance`, `incline`, `targetDistance`, `targetIncline` (other exercises'
JSON is unchanged). `PATCH .../sets/:id` takes `distance` / `incline` (400 `wrong_field` on a
non-cardio exercise); a finished interval's distance / incline may be cleared, its time may
not. Plans take `intervals` instead of `sets` + `reps` / `duration`. A library type or unit
change follows only the **caller's own** live workout, for an exercise with nothing logged.
Swaps clear a distance unless the new exercise is cardio in the same unit.

**Client**: plan lines like "Treadmill 30:00 @ 12%, 2 mi", "Rower 20:00, 4000m",
"Treadmill 5:00 then 20:00 @ 8%" (incline carries over), "Treadmill 5:00 + Rower 4:00"
(superset); "mph" is not understood. Cardio works in supersets (run / row back and forth).

### Cardio migration (one-time, on the VPS)

Additive, idempotent, harmless to the old code (which would show a cardio exercise as reps +
lb, so deploy right after). Apply it BEFORE deploying; it gives up after 5s if it can't get
its lock — just re-run.

```bash
cd /var/work/LiftLog && set -a && . backend/.env && set +a \
  && pg_dump "$DATABASE_URL" -Fc -f ~/liftlog-$(date +%F-%H%M).dump \
  && git fetch origin \
  && git show origin/main:backend/migrations/2026-12-11-cardio.sql \
       | psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f - \
  && psql "$DATABASE_URL" -Atc "SELECT count(*) FROM information_schema.columns WHERE (table_name, column_name) IN (('exercises','distance_unit'),('session_exercises','distance_unit'),('sets','distance'),('sets','incline'),('sets','target_distance'),('sets','target_incline'),('plan_exercises','target_intervals'),('plan_exercises','distance_unit'))" | grep -qx 8 \
  && ./deploy.sh
```

## Drop sets (Update 05)

A **drop** is a child of one set, done straight after it with no rest: Bench 8 × 160 ↓ 4 × 135
↓ 4 × 115. Each drop has its own reps (a time on time + lb) and weight. It is **not** a
superset. Only exercises that log a weight have drops (`reps_weight`, `time_weight`); never
time-only or cardio. At most **3 drops per set** (server-enforced).

**Storage** (migration `backend/migrations/2026-12-12-drop-sets.sql`, additive, idempotent):
- `sets.parent_set_id` (NULL = a normal set) + `sets.drop_index` (1, 2, 3 under the set).
  FK `(parent_set_id, session_exercise_id) → sets (id, session_exercise_id)` ON DELETE
  CASCADE, ON UPDATE CASCADE: a drop is always under its set's exercise, deleting a set
  deletes its drops, and a swap that moves an unsaved set takes its drops along. A CHECK keeps
  both columns NULL or both set. Existing rows are untouched (both NULL = normal set).
- `plan_exercises.target_drops JSONB` `[{ reps|duration, weight }]` and
  `plan_exercises.drops_every BOOLEAN` (NULL/false = drops on the last set only).

**Rules** (`backend/src/db/drops.js`, `frontend/js/drops.js`): the API **nests** drops under
their set (`set.drops = [{ ...set fields, dropIndex }]`, only when there are some), so every
existing walk of `exercise.sets` — set numbers, "next set", superset rounds, set counts,
PR / max / avg / best weight, the share card's best + PR — sees normal sets only. The
leaderboard queries add `parent_set_id IS NULL`. **Volume** ("lb lifted" on the share card)
**includes** drops. A drop is never amber / a PR.

**API**: `POST .../sets` with `parentSetId` adds a drop (400 `no_drops` on a non-weighted
exercise, 400 `drop_of_drop`, 400 `too_many_drops`; a re-sent add is a 200 no-op;
`targetWeight` may be sent alone — the live card's suggested weight). Live and edit flow alike.
Saving a drop (`savedAt`) needs its set saved first (400 `parent_unsaved`; the live card saves
the set first) and reps > 0 (400 `empty_set`). Finish: an unsaved drop with reps typed and no
weight takes its target weight; an unsaved drop with no reps is pruned; a pruned set takes its
drops. Plans take `drops` + `dropsOn: 'last'|'every'` per exercise; starting the plan creates
the drop rows (with targets) under the last / every set.

**Client**: live card shows "↓ add drop" under the set saved last (it moves under each saved
drop); the suggested weight is ~15% lighter rounded to the nearest 5 lb (160 → 135 → 115).
Other sets' drops fold to one line ("↓ 4 × 135 ↓ 4 × 115 · edit", tap to open). × on a set
with drops confirms "Delete set N and its K drops?". Typed plan lines: "Bench 3x8 @ 160 drop
4 @ 135" (repeat "drop" for more; bare "drop" = one drop ~15% lighter, reps blank;
"every set" / "each" at the end; "+ drop" works unless the library has an exercise called
Drop; in a superset line the drop belongs to the exercise before it).

### Drop sets migration (one-time, on the VPS)

Additive, idempotent, harmless to the old code (it never reads the new columns). Apply it
BEFORE deploying; it gives up after 5s if it can't get its lock — just re-run.

**Reverting after drops were logged:** the old code doesn't know drops and would show every
drop row as an extra set (and count it in PRs / the leaderboard). Before deploying an older
build, delete the drop rows first:
`psql "$DATABASE_URL" -c "DELETE FROM sets WHERE parent_set_id IS NOT NULL"` (back up first;
the columns themselves can stay).

```bash
cd /var/work/LiftLog && set -a && . backend/.env && set +a \
  && pg_dump "$DATABASE_URL" -Fc -f ~/liftlog-$(date +%F-%H%M).dump \
  && git fetch origin \
  && git show origin/main:backend/migrations/2026-12-12-drop-sets.sql \
       | psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f - \
  && psql "$DATABASE_URL" -Atc "SELECT count(*) FROM information_schema.columns WHERE (table_name, column_name) IN (('sets','parent_set_id'),('sets','drop_index'),('plan_exercises','target_drops'),('plan_exercises','drops_every'))" | grep -qx 4 \
  && ./deploy.sh
```

---

## Rest timer

A countdown between sets. Its UI is a **peek bar** above the tabs (a mini ring, the digits, −15 / +15 / skip).
Tapping it opens a **sheet** with a 248px ring and 92px digits, "Next: Bench Press, set 3 / last set
7 × 185", and 56px −15 / skip / +15 buttons. Tapping the big digits opens the presets (1:00 1:30
2:00 3:00) and the "after each set / by hand" switch. While the keyboard is up (any text field
focused, or the visual viewport squeezed), the peek folds into a pill in the nav, so it never
covers the set inputs.
The logic is in `frontend/js/rest.js` (pure, unit-tested in `backend/test/rest-client.test.js`),
and the UI is in `index.html` ("Rest timer between sets").

- **Start.** It starts automatically after a "save" tap lands (a set or a drop), unless set to
  "by hand". In a superset it starts only once the round is done. Cardio has no rest timer. To
  start it by hand, tap "rest 1:30" on the workout's "N sets saved" line.
- **Length.** It uses the plan's rest for that exercise (the workout was started from a plan on
  this phone). Otherwise it uses the exercise's remembered rest (the last preset picked for it),
  else 1:30. A preset sets the current rest (measured from when the rest started) and becomes
  that exercise's rest from then on, including over the plan's rest for the rest of that
  workout. ±15 changes only the current rest.
- **Time.** It is computed from a stored end timestamp, so a screen lock, a background tab or a
  reload shows the true time. It re-syncs on `visibilitychange` and `pageshow`. At zero it turns
  amber and counts up ("+0:12"), with no limit. In overtime the controls are +15 / dismiss ("back
  to set 3" in the sheet).
- **Screen, sound, buzz.** The screen is kept awake with the timed-set wake lock while the rest
  runs, and up to 10 minutes into overtime. It plays a short two-tone beep at zero if the app is
  in the foreground. The beep is on by default, with a "sound on/off" toggle in the sheet. Audio
  is unlocked inside the save tap (iOS rule). Phones that have `navigator.vibrate` also vibrate;
  iOS doesn't. A locked or backgrounded iPhone runs no JS: no beep there (no push notifications,
  by design). Coming back late shows the overtime and doesn't beep late.
- **Accessibility.** All targets are 44px. A polite live region speaks "Rest started, 2
  minutes", "1 minute left", "10 seconds left", "Rest over. Next: …", then once a minute over.
  It never speaks every second. The controls' names are rounded to 15 s. With reduced motion,
  the sheet doesn't slide and nothing flashes.
- **Client-only state (localStorage, keys frozen):**
  - `liftlog.rest`: the running rest, `{ sessionId, exId, name, setId, startedAt, endsAt, beeped }`.
  - `liftlog.restPrefs`: `{ sound, auto, byExercise: { "<lower name>": secs } }`.
  - `liftlog.restPlan`: `{ sessionId, rests }`, written when a plan is started.

  The remembered rest is per phone on purpose. The exercise library is shared by every user, so
  a per-user server value would need a new table, and a rest preference isn't worth a migration
  and an API.
- **Plans.** Each exercise has an optional **rest**: preset chips, or a box that fills digits
  from the right like a TIME box (1 3 0 → 1:30). Blank means not set. A superset has one rest
  for its round, stored on every member. The API takes `rest` in whole seconds, 5–600 (0:05–10:00;
  `validation/plan.js` MIN_REST / MAX_REST, the same as `REST_LIMITS` in `js/rest.js`). The
  field is present in plan responses only when set.

### Plan rest migration (one-time, on the VPS)

`backend/migrations/2026-12-29-plan-rest.sql` adds the nullable column
`plan_exercises.rest_seconds INTEGER CHECK (5..600)`. It is additive and idempotent, and the
old code never reads the column, so it is harmless to it. Apply it BEFORE deploying, because
the new plan queries read the column. Reverting needs nothing: the old code ignores the column.

```bash
cd /var/work/LiftLog && set -a && . backend/.env && set +a \
  && pg_dump "$DATABASE_URL" -Fc -f ~/liftlog-$(date +%F-%H%M).dump \
  && git fetch origin \
  && git show origin/main:backend/migrations/2026-12-29-plan-rest.sql \
       | psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f - \
  && psql "$DATABASE_URL" -Atc "SELECT count(*) FROM information_schema.columns WHERE table_name = 'plan_exercises' AND column_name = 'rest_seconds'" | grep -qx 1 \
  && ./deploy.sh
```
