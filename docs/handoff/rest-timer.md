[← Docs index](../../HANDOFF.md) · [README](../../README.md)

## Rest timer

A countdown between sets. Its UI is a **peek bar** above the tabs (a mini ring, the digits, −15 / +15 / skip).
Tapping it opens a **sheet** with a 248px ring and 92px digits, "Next: Bench Press, set 3 / last set
7 × 185", and 56px −15 / skip / +15 buttons. Tapping the big digits opens the presets (1:00 1:30
2:00 3:00) and the "start after each set / I start it" switch. While the keyboard is up (any text field
focused, or the visual viewport squeezed), the peek folds into a pill in the nav, so it never
covers the set inputs.
The logic is in `frontend/js/rest.js` (pure, unit-tested in `backend/test/rest-client.test.js`),
and the UI is in `index.html` ("Rest timer between sets").

- **Start.** It starts automatically after a "save" tap lands (a set or a drop), unless auto
  rest is off. In a superset it starts only once the round is done. Cardio has no rest timer. To
  start it by hand, tap "rest 1:30" on the workout's "N sets saved" line.
- **Auto rest on/off.** One per-phone setting (`liftlog.restPrefs.auto`, default on), with two
  controls: the always-visible "auto rest" switch (`role="switch"`) on the "N sets saved" line,
  and the sheet's "start after each set / I start it". With it off, a save that would have
  started a rest instead puts a **start rest 2:30** button under that set, on the "add drop"
  line (`restOffer` / `restGoHtml` in `index.html`; the time is the rest it would use). The
  button goes once any rest starts, a set box is typed in or a set timer started, or auto rest
  is switched back on. It is not kept across a reload. A superset round that finished folds to
  one line, so there the button sits under that line (`.rd-after`). Under 400px wide the "N sets
  saved · from X's plan" text has its own line and the link + switch a second one; the link is
  hidden with `visibility` while a rest runs, so the header never changes height. Per-exercise control in plans (a
  `plan_exercises.rest_auto` column) was considered and left out on purpose.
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
