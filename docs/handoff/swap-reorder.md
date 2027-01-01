[← Docs index](../../HANDOFF.md) · [README](../../README.md)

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
- **Plan substitutes** (an exercise started from a plan with substitutes): the moved rows take
  the substitute's targets, and the new exercise says what it stands in for, with "swap back".
  See [substitutes.md](substitutes.md).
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
