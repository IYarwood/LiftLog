[← Docs index](../../HANDOFF.md) · [README](../../README.md)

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
