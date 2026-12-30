[← Docs index](../../HANDOFF.md) · [README](../../README.md)

## What this is
A personal workout tracker web app, first built as a browser artifact (localStorage) and then moved to a self-hosted VPS. The UI is plain HTML and vanilla JS modules: no framework, no build step. The backend is Express + PostgreSQL.

## Workflow
Everything runs on the VPS. There are two checkouts of the same GitHub repo:

- **Staging worktree** `/var/work/LiftLog-test`: work happens here, on a branch made from `origin/main`. Its `frontend/` is served live at the staging site, its API runs as PM2 `liftlog-test` on port 3099, and it uses the `liftlog_test` DB.
- **Prod checkout** `/var/work/LiftLog`: only ever updated by `./deploy.sh` after a PR is merged into `main`. Never edit files or commit there; its `frontend/` is live, so any saved edit ships at once.

The flow for a change:
1. Branch from `origin/main` in the staging worktree, make the change, run the tests.
2. Restart `liftlog-test` if the backend changed (frontend edits are live on save) and check the staging site.
3. Push the branch and open a PR against `main`. After it is reviewed and merged:
4. Run any migration the change needs on prod (see the feature's "migration" section), then `./deploy.sh` in the prod checkout.

## Repo structure
```
LiftLog/
├── frontend/                 # Served as static files by Caddy (no build step)
│   ├── index.html            # The app: markup, inline <style> and the main inline <script type="module">
│   ├── login.html            # Login page
│   ├── css/                  # auth.css (login), fonts.css
│   ├── fonts/
│   └── js/                   # ES modules imported by index.html / login.html
│       ├── api.js            #   fetch wrapper, token storage, timeouts
│       ├── auth.js           #   login page logic
│       ├── saveQueue.js      #   debounced set autosave queue
│       ├── setFields.js      #   set field parsing/validation
│       ├── timed.js          #   tracking types (reps/time/cardio), timer
│       ├── supersets.js  drops.js  plans.js  muscleGroups.js  rest.js
│       └── editDraft.js  shareCard.js
├── backend/
│   ├── package.json          # Runtime deps + `npm test`
│   ├── .env.example          # Copy to .env (never commit .env)
│   ├── schema.sql            # Full, idempotent schema for a NEW database (includes every migration)
│   ├── migrations/           # Dated, idempotent SQL files applied to existing DBs (see each feature doc)
│   ├── src/
│   │   ├── index.js          # PM2 entry: loads backend/.env, checks LEADERBOARD_TZ, listens
│   │   ├── app.js            # Express app: middleware, login rate limit, route mounting, /api/health
│   │   ├── auth/tokens.js    # JWT sign/verify
│   │   ├── middleware/auth.js# requireAuth (Bearer token)
│   │   ├── routes/           # auth, exercises, sessions, friends, feed, leaderboard, plans (sessions/ is a folder)
│   │   ├── db/               # pool.js (pg Pool) + query helpers: hydrate, paging, plans, supersets, drops, editWindow
│   │   ├── validation/       # input rules shared by routes (names, set fields, plans, tracking, muscle groups)
│   │   ├── leaderboard/      # points.js: scoring constants and timezone
│   │   └── scripts/          # create-user.js, backfill-owner.js (run by hand)
│   └── test/                 # node --test suites; helpers/db.js is the *_test DB guard; golden/ snapshots
├── e2e/                      # Playwright suite (iPhone WebKit + Chromium) with screenshot baselines
├── scripts/backup-db.sh      # Nightly pg_dump (installed copy in /usr/local/sbin)
├── deploy/Caddyfile.liftlog  # Read-only copy of the live /etc/caddy/Caddyfile blocks
├── deploy.sh                 # Prod deploy (run in /var/work/LiftLog)
├── stamp-assets.sh           # ?v= cache-busting for frontend files
├── ecosystem.config.js       # PM2 config for prod (`liftlog`)
├── package.json              # Repo-level dev tooling only: Prettier + ESLint
└── docs/                     # This handoff, split by topic, plus history notes
```

## Stack
- **Frontend:** static `index.html` + `login.html` + ES modules in `frontend/js/`, served by Caddy
- **Backend:** Node.js + Express (no TypeScript)
- **Database:** PostgreSQL installed directly on the VPS (not Docker)
- **Process manager:** PM2
- **Reverse proxy:** Caddy
- **Domain:** `liftlog.ianyarwood.com` (staging: `test.liftlog.ianyarwood.com`)

## VPS context
- A VPS running Ubuntu
- Prod checkout: `/var/work/LiftLog` (PM2 `liftlog`, port 3001, DB `liftlog`)
- Staging worktree: `/var/work/LiftLog-test` (PM2 `liftlog-test`, port 3099, DB `liftlog_test`)
- Caddy config: `/etc/caddy/Caddyfile` — already configured for `liftlog.ianyarwood.com` and `test.liftlog.ianyarwood.com` (snapshot: `deploy/Caddyfile.liftlog`)
- PM2 and Caddy are installed and running

## Claude Code's job
Claude Code agents work in the **staging worktree only**. Their responsibilities:
- Implement features and fixes on a branch from `origin/main`, with tests
- Run the tests (they only ever touch `liftlog_test`) and check the change on staging
- Push the branch and open a PR; never merge it and never push to `main`
- Never edit, `git pull`, migrate, restart or deploy the prod checkout (`/var/work/LiftLog`) unless the owner asks for that specific deploy
