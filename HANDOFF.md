# LiftLog — Claude Code Handoff

This file is now an **index**. The handoff was split by topic into [`docs/handoff/`](docs/handoff/); every heading that used to be here is kept below, with a link to where its text lives now, so old links to `HANDOFF.md#…` still land on the right heading.

Start with the [README](README.md) for layout, running locally, tests, deploys and backups.

| File | Covers |
|------|--------|
| [overview.md](docs/handoff/overview.md) | What this is, workflow, repo structure, stack, VPS, agent rules |
| [setup-and-deploy.md](docs/handoff/setup-and-deploy.md) | DB roles, one-time VPS setup, deploys and cache-busting, user-accounts migration |
| [api.md](docs/handoff/api.md) | DB schema, auth/exercises/sessions API, session shape, gotchas, MVP cuts |
| [friends.md](docs/handoff/friends.md) | Friends and feed API, friends migration |
| [exercise-names.md](docs/handoff/exercise-names.md) | Case-insensitive exercise names |
| [leaderboards.md](docs/handoff/leaderboards.md) | Leaderboards and scoring |
| [edited-workouts.md](docs/handoff/edited-workouts.md) | Edited-workouts migration |
| [plans.md](docs/handoff/plans.md) | Planned workouts and routines |
| [swap-reorder.md](docs/handoff/swap-reorder.md) | Swap and reorder in a live workout, friend plans |
| [supersets.md](docs/handoff/supersets.md) | Supersets |
| [muscle-groups.md](docs/handoff/muscle-groups.md) | Muscle groups |
| [timed-sets.md](docs/handoff/timed-sets.md) | Timed sets |
| [cardio.md](docs/handoff/cardio.md) | Cardio (Update 04) |
| [drop-sets.md](docs/handoff/drop-sets.md) | Drop sets (Update 05) |
| [rest-timer.md](docs/handoff/rest-timer.md) | Rest timer |
| [substitutes.md](docs/handoff/substitutes.md) | Plan substitutes |
| [plan-assign.md](docs/handoff/plan-assign.md) | Assign plans to friends (and the FEY coach → client reuse) |

Older history: [docs/db-auth-fix.md](docs/db-auth-fix.md) (superseded by "DB roles").

## What this is
Moved to [docs/handoff/overview.md](docs/handoff/overview.md#what-this-is).

## Workflow
Moved to [docs/handoff/overview.md](docs/handoff/overview.md#workflow).

## Repo structure
Moved to [docs/handoff/overview.md](docs/handoff/overview.md#repo-structure).

## Stack
Moved to [docs/handoff/overview.md](docs/handoff/overview.md#stack).

## VPS context
Moved to [docs/handoff/overview.md](docs/handoff/overview.md#vps-context).

## DB roles
Moved to [docs/handoff/setup-and-deploy.md](docs/handoff/setup-and-deploy.md#db-roles).

## One-time VPS setup (already done or do manually via SSH — NOT Claude Code's job)
Moved to [docs/handoff/setup-and-deploy.md](docs/handoff/setup-and-deploy.md#one-time-vps-setup-already-done-or-do-manually-via-ssh--not-claude-codes-job).

### Verify it's working
Moved to [docs/handoff/setup-and-deploy.md](docs/handoff/setup-and-deploy.md#verify-its-working).

## Ongoing deploy workflow (after initial setup)
Moved to [docs/handoff/setup-and-deploy.md](docs/handoff/setup-and-deploy.md#ongoing-deploy-workflow-after-initial-setup).

### Frontend cache-busting
Moved to [docs/handoff/setup-and-deploy.md](docs/handoff/setup-and-deploy.md#frontend-cache-busting).

## User accounts migration (one-time, on the VPS)
Moved to [docs/handoff/setup-and-deploy.md](docs/handoff/setup-and-deploy.md#user-accounts-migration-one-time-on-the-vps).

### Verify
Moved to [docs/handoff/setup-and-deploy.md](docs/handoff/setup-and-deploy.md#verify).

## Claude Code's job
Moved to [docs/handoff/overview.md](docs/handoff/overview.md#claude-codes-job).

## Database schema
Moved to [docs/handoff/api.md](docs/handoff/api.md#database-schema).

## API contract
Moved to [docs/handoff/api.md](docs/handoff/api.md#api-contract).

### Auth
Moved to [docs/handoff/api.md](docs/handoff/api.md#auth).

### Exercises
Moved to [docs/handoff/api.md](docs/handoff/api.md#exercises).

### Sessions
Moved to [docs/handoff/api.md](docs/handoff/api.md#sessions).

### Session shape returned by API
Moved to [docs/handoff/api.md](docs/handoff/api.md#session-shape-returned-by-api).

## Known gotchas
Moved to [docs/handoff/api.md](docs/handoff/api.md#known-gotchas).

## MVP cuts (intentional, add later)
Moved to [docs/handoff/api.md](docs/handoff/api.md#mvp-cuts-intentional-add-later).

## Friends migration (one-time, on the VPS)
Moved to [docs/handoff/friends.md](docs/handoff/friends.md#friends-migration-one-time-on-the-vps).

## Case-insensitive exercise names migration (one-time, on the VPS)
Moved to [docs/handoff/exercise-names.md](docs/handoff/exercise-names.md#case-insensitive-exercise-names-migration-one-time-on-the-vps).

### If it fails with "exercises has names that differ only by case"
Moved to [docs/handoff/exercise-names.md](docs/handoff/exercise-names.md#if-it-fails-with-exercises-has-names-that-differ-only-by-case).

## Leaderboards
Moved to [docs/handoff/leaderboards.md](docs/handoff/leaderboards.md#leaderboards).

## Edited-workouts migration (one-time, on the VPS)
Moved to [docs/handoff/edited-workouts.md](docs/handoff/edited-workouts.md#edited-workouts-migration-one-time-on-the-vps).

## Planned workouts + routines
Moved to [docs/handoff/plans.md](docs/handoff/plans.md#planned-workouts--routines).

### Planned-workouts migration (one-time, on the VPS)
Moved to [docs/handoff/plans.md](docs/handoff/plans.md#planned-workouts-migration-one-time-on-the-vps).

## Swap + reorder (live workout)
Moved to [docs/handoff/swap-reorder.md](docs/handoff/swap-reorder.md#swap--reorder-live-workout).

### Friend-plan migration (one-time, on the VPS)
Moved to [docs/handoff/swap-reorder.md](docs/handoff/swap-reorder.md#friend-plan-migration-one-time-on-the-vps).

## Supersets
Moved to [docs/handoff/supersets.md](docs/handoff/supersets.md#supersets).

### Supersets migration (one-time, on the VPS)
Moved to [docs/handoff/supersets.md](docs/handoff/supersets.md#supersets-migration-one-time-on-the-vps).

## Muscle groups
Moved to [docs/handoff/muscle-groups.md](docs/handoff/muscle-groups.md#muscle-groups).

### Muscle groups migration (one-time, on the VPS)
Moved to [docs/handoff/muscle-groups.md](docs/handoff/muscle-groups.md#muscle-groups-migration-one-time-on-the-vps).

## Timed sets (log time, weight, or both)
Moved to [docs/handoff/timed-sets.md](docs/handoff/timed-sets.md#timed-sets-log-time-weight-or-both).

### Timed sets migration (one-time, on the VPS)
Moved to [docs/handoff/timed-sets.md](docs/handoff/timed-sets.md#timed-sets-migration-one-time-on-the-vps).

## Cardio (Update 04)
Moved to [docs/handoff/cardio.md](docs/handoff/cardio.md#cardio-update-04).

### Cardio migration (one-time, on the VPS)
Moved to [docs/handoff/cardio.md](docs/handoff/cardio.md#cardio-migration-one-time-on-the-vps).

## Drop sets (Update 05)
Moved to [docs/handoff/drop-sets.md](docs/handoff/drop-sets.md#drop-sets-update-05).

### Drop sets migration (one-time, on the VPS)
Moved to [docs/handoff/drop-sets.md](docs/handoff/drop-sets.md#drop-sets-migration-one-time-on-the-vps).

## Rest timer
Moved to [docs/handoff/rest-timer.md](docs/handoff/rest-timer.md#rest-timer).

### Plan rest migration (one-time, on the VPS)
Moved to [docs/handoff/rest-timer.md](docs/handoff/rest-timer.md#plan-rest-migration-one-time-on-the-vps).
