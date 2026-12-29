[← Docs index](../../HANDOFF.md) · [README](../../README.md)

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
