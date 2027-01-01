[← Docs index](../../HANDOFF.md) · [README](../../README.md)

## Plan substitutes

A plan exercise can list up to **3 substitutes** in case its station is taken ("if Bench Press
is taken: or Dumbbell Press, or Push-Up Hold").

- **Plan editor.** The "⇄ add substitute" link sits next to "↓ add drop" and "+ superset". A
  superset gets one link per member. It opens the add-exercise sheet as "ADD SUBSTITUTE · for
  X". Cardio can't stand in for strength, or the other way round, so those rows are greyed
  out, along with the exercise itself. Substitutes are listed under a dashed rule, "if X is
  taken", one "or" row each with a ×.
  - **Same kind** (reps ↔ reps, time ↔ time): it keeps the sets and the reps / time. The
    weight is optional and blank by default, because 185 on a barbell means nothing on
    dumbbells.
  - **The other kind:** it asks for its own reps / time, shown in amber as "counts time, not
    reps". The default is the app's usual 8 reps / 0:30.
  - **Cardio:** names only, because the intervals carry over.
- **Plan card.** One quiet line under the exercise: "or Dumbbell Press, Push-Up Hold".
- **Live workout.**
  - The card shows "plan subs: …", and ⇄ swap shows a count.
  - The swap sheet lists the plan's substitutes **first**, each with the targets it will get
    ("2 sets left, 6 reps @ 70 lb"), then "or anything else" (the library).
  - The swap itself is the existing one ([swap-reorder.md](swap-reorder.md)): saved sets stay
    on the original, and the unsaved rows move. The one change is that the moved rows take the
    **substitute's** targets.
  - The new card says "instead of Bench Press · swap back". The original, once it holds only
    saved sets, says "1 set done, the rest moved to Dumbbell Press".
  - **swap back** swaps to the planned exercise without a confirm, and its targets come back.
- **History.** The substitute is its own exercise (own PRs and stats, leaderboard untouched).
  It gets one line: "sub for Bench Press, from Push Day".

Front end: `frontend/js/substitutes.js` (pure, tested in
`backend/test/substitutes-client.test.js`), plus `index.html` ("Substitutes").

### API

- **Plans** (`POST` / `PUT /api/plans`): each exercise takes an optional
  `substitutes: [{ name, reps?, duration?, weight? }]` (1–3). It is validated in
  `validation/plan.js` (`readSubstitutes`), then against the library in `routes/plans.js`
  (`substitutesError`, 400 `code: 'bad_substitute'`):
  - The name follows the usual exercise-name rules. It can't be the exercise itself and can't
    appear twice.
  - Cardio (a row with `intervals`) takes cardio substitutes, names only. Strength takes
    strength. A name that isn't in the library counts as reps + lb.
  - `reps` / `duration` must be what the substitute counts. `weight` is 0–9999.99.
  - A substitute that counts the other way (time vs reps) from the planned exercise needs its
    own `reps` / `duration`, because it can't take the planned one. A time-only substitute
    takes no `weight`. The editor asks for the same.

  Plan responses include `substitutes` only when there are some.
- **Start** (`POST /api/plans/:id/start`, including a friend's plan): each session exercise
  gets `planSubstitutes`, a **snapshot**, so later plan edits don't reach a workout that has
  already started. The session gets `planName`, also a snapshot (absent when the plan has no
  name).
- **Swap** (`POST /api/sessions/:id/exercises/:exId/swap`): when the exercise has
  `planSubstitutes`, the swap does this (`db/substitutes.js` `planSwap`, unit-tested):
  - **Targets.** For a name on the list, the moved rows take its targets: its own reps / time
    where it counts the other way (or as an override), and its weight when it logs one. The
    existing rule for typed values is unchanged.
  - **Renamed / split.** The exercise the rows went to gets `substitutedFor` (the planned
    name). After the first swap, the stored list holds **every option** of the plan row (at
    most 4), in a fixed order: the planned exercise first, then the plan's substitutes as
    planned.
    - Each swap only refreshes the entry of the exercise being left, with the targets its
      rows had. So the order never changes, swap back included.
    - The API leaves each exercise's own entry out (`db/hydrate.js` `planExFields`).
    - "Swap back" is therefore just a swap to the original. Swapping to the planned name
      clears `substitutedFor`, and sub → another sub keeps it pointing at the planned exercise.
    - A free pick (not on the list) isn't added to the list.
  - **Inherited targets.** An entry with no reps / time of its own (a substitute of the planned
    exercise's kind) gets the planned exercise's reps / time written into the list. It keeps
    them when the swap comes from a substitute of the other kind, whose rows' reps / times are
    cleared on the way (Plank 0:30 → Crunch 15 reps → Side Plank still gets 0:30). The swap
    sheet follows the same rule (`frontend/js/substitutes.js` `subTargets`, `orig`).
  - **Merged.** The exercise merged into keeps its own list and `substitutedFor`.
  - Without a list, the swap is exactly as before.
- Session responses (your live workout and history) carry `planSubstitutes` / `substitutedFor`
  on an exercise and `planName` on the session, each only when set. **Friend views** (feed,
  friend history and detail: `hydrateSessions(rows, { friend: true })`) get only
  `substitutedFor` (an exercise name). They never get the plan's name or its substitutes list.

### Plan substitutes migration (one-time, on the VPS)

`backend/migrations/2027-01-01-plan-substitutes.sql` adds four nullable columns:

- `plan_exercises.substitutes JSONB`: array, 1–3 entries.
- `session_exercises.plan_substitutes JSONB`: array, 1–4 entries.
- `session_exercises.substituted_for TEXT`: 1–60 characters.
- `sessions.plan_name TEXT`: 1–60 characters.

It is additive and idempotent, and every existing row stays NULL. The old code never reads or
writes these columns. Apply it BEFORE deploying, because the new plan, start and swap queries
write them. Reverting needs nothing: the old code ignores the columns.

From the prod checkout:

```bash
set -a && . backend/.env && set +a \
  && pg_dump "$DATABASE_URL" -Fc -f ~/liftlog-$(date +%F-%H%M).dump \
  && git fetch origin \
  && git show origin/main:backend/migrations/2027-01-01-plan-substitutes.sql \
       | psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f - \
  && psql "$DATABASE_URL" -Atc "SELECT count(*) FROM information_schema.columns WHERE (table_name, column_name) IN (('plan_exercises','substitutes'),('session_exercises','plan_substitutes'),('session_exercises','substituted_for'),('sessions','plan_name'))" | grep -qx 4 \
  && ./deploy.sh
```
