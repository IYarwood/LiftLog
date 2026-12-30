[← Docs index](../../HANDOFF.md) · [README](../../README.md)

## Database schema

Eight tables (see `backend/schema.sql` for the full DDL; it already includes every
migration, so a new DB needs only that file):
- `exercises` — the shared library of exercise names (seeded with 15 defaults), with
  muscle group, tracking type and distance unit
- `users` — login accounts (`username`, bcrypt `password_hash`)
- `sessions` — workout sessions (`user_id`, started_at, finished_at, edited_at)
- `session_exercises` — exercises within a session, ordered by `position`
- `sets` — individual sets (reps, weight, duration, distance, saved_at, targets,
  drop-set parent), ordered by `position`
- `friendships` — friend requests and accepted friends
- `plans`, `plan_exercises` — planned workouts and routines

Each feature doc in this folder describes the columns it added and its migration file.

Client generates all IDs (`uid()` → random string). `saved_at` is null until the user taps "save" on a set.

## API contract

All routes under `/api`. Caddy proxies `/api/*` to `localhost:3001` (prod) or
`localhost:3099` (staging). Routes are mounted in `backend/src/app.js`; each mount
point has one file in `backend/src/routes/`.

### Auth
| Method | Path | Body | Notes |
|--------|------|------|-------|
| POST | `/api/auth/login` | `{ username, password }` | → `{ token, username }` or 401 (generic) |
| GET | `/api/auth/me` | — | Bearer token → `{ username }` or 401 |

Every route except `POST /api/auth/login` and `GET /api/health` requires
`Authorization: Bearer <token>` (`requireAuth` in `backend/src/middleware/auth.js`,
applied per mount in `app.js`). `/api/exercises` was public at first and now needs a
token too. Login is rate-limited to 10 attempts per IP per 15 minutes.

### Exercises
| Method | Path | Body | Notes |
|--------|------|------|-------|
| GET | `/api/exercises` | — | Returns `string[]`; `?groups=1` returns `[{ name, group, tracks, … }]` (see Muscle groups, Timed sets, Cardio) |
| POST | `/api/exercises` | `{ name }` | → `{ ok, name }`; **409** `{ error, name }` if the name exists ignoring case (`name` = existing library spelling) |
| PATCH | `/api/exercises/:name` | `{ name?, group?, tracks?, unit? }` | Rename / regroup a library exercise (see Muscle groups) |
| DELETE | `/api/exercises/:name` | — | Removes from library |

Friends (`/api/friends`), the feed (`/api/feed`), leaderboards (`/api/leaderboard`) and
plans (`/api/plans`) are described in their own docs: [friends](friends.md),
[leaderboards](leaderboards.md), [plans](plans.md).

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

## Known gotchas
- `GET /api/sessions/active` must be registered BEFORE `GET /api/sessions/:id` in the router — already handled in `backend/src/routes/sessions/index.js` (the route table; pinned by `backend/test/sessions-routes-order.test.js`).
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

## MVP cuts (intentional, add later)
- No signup, password reset, or token refresh — username/password login only. Exercise library remains shared.
- No data export
- ~~No exercise reordering within a session~~ — added since (see [Swap + reorder](swap-reorder.md))
- ~~No editing of completed sessions~~ — added since, within a 7-day edit window (see "Edit window" above)
- No rep/weight units toggle (lbs only)
