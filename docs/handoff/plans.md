[← Docs index](../../HANDOFF.md) · [README](../../README.md)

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
