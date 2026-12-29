[← Docs index](../../HANDOFF.md) · [README](../../README.md)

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
