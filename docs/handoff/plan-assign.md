[← Docs index](../../HANDOFF.md) · [README](../../README.md)

## Assign plans to people

The owner of a plan or routine can assign it to accepted friends. Each assignee finds it in their
own plans, marked "from @owner". For them it is read-only: they can start it, copy it to their own
plans, or remove it from their list. It stays one shared plan, so the owner's edits reach the
assignees at once. There are no push notifications: the owner sees each person's status on the
plan card ("with @flagpost · done 7:40 PM") and in the assign sheet.

- **Data.** `plan_assignments` (migration `backend/migrations/2027-01-02-plan-assignments.sql`):
  one row per (plan, assignee), holding `assigned_by`, `assigned_at`, `started_session_id` (the
  assignee's workout from it, `ON DELETE SET NULL`), `done_at` and `hidden` (removed by the
  assignee). Deleting the plan or either user deletes the row.
- **Visibility.** A plan with at least one assignee leaves the all-friends feed
  (`/api/feed/planned`) and friend profiles (`/api/friends/:u/plans`). There the rule is "no
  assignments, or I'm assigned" (`db/plans.js` `upcomingPlansOf`, `viewerId`). Plans with no
  assignees behave exactly as before. Another friend can't start a plan with assignees (404).
- **Status (per person).** The status comes from the row and the assignee's workout
  (`db/assignments.js` `STATUS_SQL`):
  - **not started**
  - **in progress:** their workout from it is live.
  - **done:** the finish sets `done_at` (`routes/sessions/finish.js`).
  - **Back to not started:** when they discard or delete that workout.
  - **New start:** clears an older done.
  - **"removed it":** shown to the owner for a hidden row. The row keeps its place when the
    owner saves the list, and only the owner's **add again** (`readd`) gives the plan back.
- **Assignee's lists.** `GET /api/plans` adds `assigned` (only when non-empty: the golden response
  shape is otherwise unchanged).
  - It holds the assigned plans and routines, each with `from`.
  - A plan is hidden while their own workout from it is live.
  - A one-off plan leaves their list once they finish it. A routine stays.
  - The owner's own started/done state doesn't affect them.
- **Permissions.**
  - **Owner:** edits, deletes, assigns and removes people. Only the owner manages assignees.
  - **Everyone else:** gets 404 from `PUT/DELETE /api/plans/:id` and `/:id/assignees`, because
    those routes are scoped to `user_id`.
  - **Assignee start:** uses the friend-copy path (`sessions.plan_owner_id` → "from X's plan").
    It never uses up the owner's plan.
- **Unfriending** removes the plans either of the two had assigned to the other
  (`routes/friends.js`). It runs two statements in one transaction, so a concurrent assigning PUT
  is waited for and cleaned up.

### API

| Call | Who | What |
|---|---|---|
| `GET /api/plans/:id/assignees` | owner | `{ assignees: [{ username, status, doneAt?, removed? }], friends: [{ username, assigned }] }` |
| `PUT /api/plans/:id/assignees` | owner | body `{ usernames: [...] }`, the full list (at most 50). 400 `not_friends` with `usernames` if anyone can't be assigned (never the owner). Rows still on the list keep their status, "removed" included: saving the list for another reason (adding someone else) never gives it back. Optional `readd: [usernames]` (each must be on the list) un-hides those people: the sheet's **add again** on a "removed it" row. Removing someone and adding them back also gives it back (a new row). Response as GET. |
| `DELETE /api/plans/:id/assignment` | assignee | "remove from my plans" (hidden). 404 unless assigned and not yet removed. |
| `GET /api/plans/:id` | owner or assignee | the owner gets `assignees`; an assignee gets `from` |
| `POST /api/plans/:id/start` | owner, assignee, or (no assignees) a friend | an assignee's row then points at the workout |

Start by an assignee: the assignment is checked again after the plan lock, in a new statement
(`FOR SHARE`). An unassign or unfriend that committed while the start waited for the lock then
gives 404, not a workout.

Lock order:
- **PUT:** the plan row (FOR UPDATE), then the friendship rows (FOR SHARE), then `plan_assignments`.
- **Start:** the users row, then the plan, then the caller's assignment row.
- **Finish:** the session row, then the caller's assignment row.

### UI (`frontend/index.html`, helpers in `frontend/js/assign.js`)

- **Plan editor:** a "who it's for" row ("You and @x" + **assign**). A new plan has to be saved
  first.
- **Assign sheet:** search, the **assigned** list with statuses and **remove** (plus **add again** on a "removed it" row), then the
  **friends** list with **add**. Each tap saves (a PUT with the full list).
- **Home / plans list:** assigned plans sit in the normal lists by date, with "from @owner" on
  top. Tapping one opens a read-only view with START WORKOUT / COPY TO MY PLANS (an unsaved copy in
  the editor) / remove from my plans.
- **Owner's cards:** a footer, "with @x · done 7:40 PM", or "1 of 3 done" for several people.

### Reuse: FEY Fitness coach → client

The API was designed so FEY can take it over unchanged:
- The owner is the coach and the assignee is the client. A `plan_assignments` row is a workout
  assignment, and its status (`started_session_id`, `done_at`) is compliance.
- The only LiftLog-specific part is **who may be assigned**: `assignableUsers` and `assignableIds`
  in `backend/src/db/assignments.js` (accepted friends). FEY swaps those two for its
  `coach_clients` relation. The routes, the table, the statuses and the UI stay the same.
- FEY can later add a due date, a coach note and "view the client's logged sets" as columns or
  joins on the same row.

### Plan assignments migration (one-time, on the VPS)

`backend/migrations/2027-01-02-plan-assignments.sql` creates `plan_assignments` (table, primary
key, two indexes). It is new-table-only, idempotent and harmless to the old code, which never
reads it. Apply it BEFORE deploying: it gives up after 5s if it can't get its lock, so just re-run
it then. Run it as the app role (from `backend/.env`), so the table is owned by it.

In the prod checkout:

```bash
set -a && . backend/.env && set +a \
  && pg_dump "$DATABASE_URL" -Fc -f ~/liftlog-$(date +%F-%H%M).dump \
  && git fetch origin \
  && git show origin/main:backend/migrations/2027-01-02-plan-assignments.sql \
       | psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f - \
  && psql "$DATABASE_URL" -Atc "SELECT count(*) FROM pg_indexes WHERE tablename = 'plan_assignments'" | grep -qx 3 \
  && psql "$DATABASE_URL" -Atc "SELECT tableowner = current_user FROM pg_tables WHERE tablename = 'plan_assignments'" | grep -qx t \
  && ./deploy.sh
```

**Reverting the code:** an older build doesn't know `plan_assignments`. Plans that had assignees
go back to being visible to **all** accepted friends (feed, profiles, start a copy), and
assignees no longer see them on their Home. Nothing breaks and the rows stay. Redeploying this
build brings the assignments back as they were. If an assigned plan must not be seen by other
friends meanwhile, its owner has to delete it before the revert.

