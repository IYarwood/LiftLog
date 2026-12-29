[← Docs index](../../HANDOFF.md) · [README](../../README.md)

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
