[← Docs index](../../HANDOFF.md) · [README](../../README.md)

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
