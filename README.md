# LiftLog

A self-hosted workout tracker PWA, built mainly for iPhone Safari. The front end is plain HTML and vanilla JS modules in `frontend/`, served as static files by Caddy with no build step. The back end is Node/Express plus Postgres, in `backend/`.

**Where to read next**

- This README: layout, running it, tests, formatting, deploys, environments, DB roles, backups.
- [`HANDOFF.md`](HANDOFF.md): the index of the detailed docs in [`docs/handoff/`](docs/handoff/) — the API contract, the DB schema and one page per feature (plans, supersets, timed sets, cardio, drop sets, rest timer, leaderboards, …), each with its one-time migration.
- [`REFACTOR_PLAN.md`](REFACTOR_PLAN.md): the planned readability cleanup.

## Layout

```
frontend/             Static site, live from disk (no build step)
  index.html          The app: markup, inline <style>, and the main <script type="module">
  login.html          Login page
  js/*.js             ES modules imported by the pages (api, saveQueue, plans, supersets, timed, drops, rest, ...)
  css/  fonts/        Login styles, web fonts
backend/
  src/index.js        PM2 entry point: loads backend/.env, checks LEADERBOARD_TZ, listens on 127.0.0.1:$PORT
  src/app.js          Express app: rate limit, route mounting, /api/health
  src/routes/         One file per /api/<name> mount (auth, exercises, friends, feed, leaderboard, plans); sessions is a folder (sessions/index.js = its route table)
  src/db/             pg pool and query helpers (hydrate, paging, plans, supersets, drops, editWindow)
  src/validation/     Input rules (names, set fields, plans, tracking types, muscle groups)
  src/auth/  src/middleware/   JWT sign/verify, requireAuth
  src/leaderboard/    Scoring constants and timezone
  src/scripts/        create-user.js, backfill-owner.js (run by hand)
  schema.sql          Full idempotent schema for a NEW database (already includes every migration)
  migrations/         Dated idempotent SQL files, applied by hand to existing DBs
  test/               node --test suites (helpers/db.js = *_test DB guard, golden/ = API snapshots)
e2e/                  Playwright suite (WebKit iPhone 13 / SE + Chromium), screenshot baselines
scripts/backup-db.sh  Nightly pg_dump
deploy.sh             Prod deploy
stamp-assets.sh       ?v= cache-busting
deploy/Caddyfile.liftlog   Read-only snapshot of the live Caddy blocks
ecosystem.config.js   PM2 config for prod
package.json          Repo-level dev tooling only (Prettier, ESLint)
```

A fuller annotated tree is in [docs/handoff/overview.md](docs/handoff/overview.md#repo-structure).

### Where to make common edits

- **An API route:** `backend/src/routes/<name>.js`. Shared input rules live in `backend/src/validation/`. Add or extend a test in `backend/test/`.
- **The app UI:** `frontend/index.html` (CSS in the `<style>` block at the top, the app code in the `<script type="module">` block below the markup). Pure logic that can be unit-tested lives in `frontend/js/*.js`, and the backend test suite imports those files directly (the `*-client.test.js` files).
- **A colour:** only in `frontend/css/theme.css` (semantic tokens such as `--bg`, `--card`, `--text`, `--accent`, `--warn`; alpha variants via `rgba(var(--accent-rgb), 0.3)`). CSS uses `var(--token)`; JS uses `cssVar()` / `readColors()` from `frontend/js/theme.js`. `backend/test/theme-colors.test.js` fails on a colour literal anywhere else in `frontend/` (a short allowlist in that file, with reasons). A light palette would be one `:root[data-theme="light"] { … }` block in theme.css.
- **An `onclick="fn(…)"` handler in index.html:** the script is a module, so `fn` must also be in the `Object.assign(window, { … })` list near the end of the script. `backend/test/inline-handlers.test.js` checks both directions.
- **A new frontend file or import:** reference it with `?v=dev` and make sure the file that contains the reference is in `FILES` in `stamp-assets.sh` (see [Cache-busting](#cache-busting)).
- **A DB change:** add a dated, idempotent file in `backend/migrations/` (`IF NOT EXISTS`, additive where possible) and make the same change in `backend/schema.sql`, so a new DB gets it too. Document the one-time prod step in the feature's doc in `docs/handoff/`.
- **Limits that exist on both sides** (name lengths, set limits): change both; `backend/test/limits-parity.test.js` compares them.
- **Things that must not change:** the JWT payload and the `localStorage` keys (`liftlog_token`, `liftlog.*`). Changing either logs users out or loses drafts.

## Running it locally

You need Node.js (the VPS runs v22) and PostgreSQL.

```bash
cd backend
npm install
cp .env.example .env          # then edit: DATABASE_URL, JWT_SECRET, PORT
```

`backend/.env` keys (read by `backend/src/index.js`, the tests and `scripts/backup-db.sh`; the file is git-ignored and must never be committed):

| Key | Meaning |
|-----|---------|
| `DATABASE_URL` | `postgresql://<role>:<password>@127.0.0.1:5432/<db>` |
| `JWT_SECRET` | Long random string; tokens are signed with it (`openssl rand -hex 32`) |
| `PORT` | API port (default 3001) |
| `LISTEN_HOST` | Optional; default `127.0.0.1` (loopback only) |
| `LEADERBOARD_TZ` | Optional IANA zone for leaderboard weeks; default `America/New_York`. The API refuses to start on an invalid zone |

Create a database owned by a non-superuser role and load the schema as that role (the same pattern as the server; see [DB roles](#db-roles)). Name it with a `_test` suffix if you also want to run the integration tests against it:

```bash
sudo -u postgres createuser --pwprompt liftlog_test_app
sudo -u postgres createdb -O liftlog_test_app liftlog_test
set -a; . ./.env; set +a
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f schema.sql
node src/scripts/create-user.js <username> <password>    # an account to log in with
```

Then either:

- **API only:** `npm start` (or `npm run dev` for auto-restart with nodemon), and `curl http://127.0.0.1:3001/api/health` → `{"ok":true}`.
- **App + API on one port** (the frontend calls `/api` on its own origin, which Caddy provides on the server): from the repo root,
  ```bash
  node -e "require('./e2e/server.js').start().then((s) => console.log(s.url))"
  ```
  This is the e2e suite's stand-in for Caddy + PM2: it serves `frontend/` and mounts the real API on a random port. It only starts when `DATABASE_URL` names a `*_test` database.

## Tests

All tests run only against a database whose name ends in `_test`, which is `liftlog_test` through `backend/.env`. The shared guard is `backend/test/helpers/db.js`. In the staging worktree that is the **same database the staging site uses**: the tests never touch the staging site's process, but the integration tests add (and then delete) throwaway users in `liftlog_test`, and the e2e suite logs in as `zze2e_*` test users there.

- **Backend:** `cd backend && npm test` (`node --test`).
  - Unit and integration tests.
  - The golden API contract (`golden-api-contract.test.js`, snapshots in `test/golden/`). After an intended API change, re-record with `UPDATE_GOLDEN=1` and review the diff.
  - Auth edge cases.
  - `?v=` stamp consistency.
  - Client/server limit parity.
  - Inline-handler parity with the `window` export list.
- **End to end:** `cd e2e && npm install && npm test`, or `npm run test:e2e` from `backend/`.
  - Playwright from `/opt/browser-test`, running WebKit as iPhone 13 and as iPhone SE, plus Chromium.
  - It starts its own local server on a random port (not the `liftlog-test` PM2 process), using `backend/.env`, so it writes its `zze2e_*` test users and their workouts into `liftlog_test`.
  - Screenshots are compared with `e2e/baselines/`. After an intended UI change, run `npm run update-baselines` and look at the new PNGs before committing them.

## Formatting and lint

Dev tooling lives in the root `package.json` (run `npm install` once at the repo root). It is never needed at runtime.

- `npm run format` runs Prettier on `.js` files only (`.prettierrc`; `.prettierignore` keeps it off `.html`, `.css`, `.md` and `.json`). `npm run format:check` checks without writing.
- `npm run lint` runs ESLint (`eslint.config.js`, the recommended rules). Existing findings are warnings for now.
- The bulk-format commit is listed in `.git-blame-ignore-revs`. To skip it in `git blame`, run `git config blame.ignoreRevsFile .git-blame-ignore-revs` once. GitHub's blame view skips it automatically.
- `.editorconfig` sets UTF-8, LF line endings and 2-space indents for every file, including the hand-formatted `.html`.

## Environments: staging and prod

Both run on the same VPS, from two checkouts of this repo. Caddy serves each checkout's `frontend/` straight from disk and proxies `/api/*` to its PM2 process (snapshot of the live config: `deploy/Caddyfile.liftlog`; the live file is `/etc/caddy/Caddyfile`).

| | Prod | Staging |
|--|------|---------|
| Site | `liftlog.ianyarwood.com` | `test.liftlog.ianyarwood.com` |
| Checkout | `/var/work/LiftLog` (on `main`) | `/var/work/LiftLog-test` (a git worktree, on a feature branch) |
| PM2 process | `liftlog` (from `ecosystem.config.js`) | `liftlog-test` |
| API port | 3001 | 3099 (`PORT` in its `backend/.env`) |
| Database / role | `liftlog` / `liftlog_app` | `liftlog_test` / `liftlog_test_app` |

- **Frontend files are live on save** in both checkouts. Never edit files in the prod checkout: an edit there ships at once and blocks the next deploy (see below).
- **Staging** shows whatever branch is checked out in `/var/work/LiftLog-test`. After a backend change: `pm2 restart liftlog-test`. If it isn't registered with PM2:
  ```bash
  cd /var/work/LiftLog-test/backend && pm2 start src/index.js --name liftlog-test --cwd /var/work/LiftLog-test/backend
  ```
- The usual flow: branch from `origin/main` in the staging worktree → test on staging → PR → merge → migrate prod if needed → `./deploy.sh`.

## Deploying to prod

After the PR is merged into `main`, on the VPS:

```bash
cd /var/work/LiftLog
./deploy.sh
```

`deploy.sh` always works on `/var/work/LiftLog`. It:

1. un-stamps the frontend (`./stamp-assets.sh --reset`) so `git pull` is clean;
2. runs `git pull` (if that fails, it re-stamps the current checkout and stops);
3. stamps the frontend with the new commit (`./stamp-assets.sh`);
4. runs `npm install --omit=dev` in `backend/`;
5. runs `pm2 restart liftlog`;
6. polls `http://127.0.0.1:3001/api/health` for about 20 s, and on failure prints the last PM2 logs and exits non-zero.

**Migrations come first.** A change that adds columns or tables ships with a file in `backend/migrations/`, and its feature doc in `docs/handoff/` has the exact one-time command: back up, apply the SQL as the app role, check, then `./deploy.sh`. The migrations are written to be harmless to the old code, so they run before the deploy.

### Cache-busting

There is no service worker, so iOS Safari only re-fetches a JS/CSS file when its URL changes. Committed files reference assets with `?v=dev`; `stamp-assets.sh` rewrites every `?v=…` in the files listed in its `FILES` variable to `?v=<git short SHA>`. HTML pages are sent `Cache-Control: no-cache` by Caddy.

- After a deploy, the stamped files show as modified in the prod checkout's `git status`. That is expected, and `deploy.sh` resets them before the next pull.
- `stamp-assets.sh --reset` **refuses** (so the deploy stops) if a stamped file has any change other than `?v=` values, meaning someone edited prod by hand. Look at `git diff` there before doing anything.
- Every file that contains a `?v=` reference must be in `FILES`; `backend/test/stamp-consistency.test.js` checks it.

More detail: [docs/handoff/setup-and-deploy.md](docs/handoff/setup-and-deploy.md#frontend-cache-busting).

## DB roles

The apps connect as least-privilege roles that own their databases (neither is a superuser): `liftlog_app` owns `liftlog` (prod) and `liftlog_test_app` owns `liftlog_test` (staging). Both connect over TCP to `127.0.0.1:5432`. The password lives only in `DATABASE_URL` in that checkout's `backend/.env`, and PUBLIC CONNECT is revoked on both DBs.

- **Run migrations, `psql` and `pg_dump` as the app role**, so new objects are owned by it:
  ```bash
  set -a; . backend/.env; set +a
  psql "$DATABASE_URL"
  ```
- Use `sudo -u postgres` (peer auth) only for admin work on the maintenance DB `postgres`: `createuser`, `createdb`, `dropdb`, `REVOKE CONNECT`. Anything `postgres` creates inside an app DB is owned by `postgres`, and the app then gets "permission denied".
- After re-cloning staging from prod, run the rotation script's `reown-staging` step (the script is kept on the server, not in the repo; see [Restore](#restore)).

More detail: [docs/handoff/setup-and-deploy.md](docs/handoff/setup-and-deploy.md#db-roles).

## Backups

`scripts/backup-db.sh` takes a `pg_dump -Fc` of the live DB. It reads `DATABASE_URL` from `backend/.env` and passes the password through `PGPASSWORD`, never on the command line.

- **Location:** dumps go to `/var/backups/liftlog/liftlog-<UTC timestamp>.dump`. The directory is `0700` and the files are `0600`.
- **Retention:** the newest 14 `liftlog-*.dump` files are kept. Other files there, such as manual `pre-*.dump` taken before a deploy, are never rotated.
- **Overlap and checks:** `flock` stops two runs overlapping, and a dump that `pg_restore --list` can't read is discarded.
- **Installed copy:** `/usr/local/sbin/liftlog-backup-db.sh`. Re-install it after changing the script:
  ```bash
  install -m 0755 scripts/backup-db.sh /usr/local/sbin/liftlog-backup-db.sh
  ```
- **Schedule:** a root crontab entry runs it nightly at 03:45 and logs to `/var/log/liftlog-backup.log`:
  ```
  45 3 * * * /usr/local/sbin/liftlog-backup-db.sh >> /var/log/liftlog-backup.log 2>&1
  ```
- **Overrides:** `LIFTLOG_ENV=/path/.env LIFTLOG_BACKUP_DIR=/path KEEP=14 scripts/backup-db.sh`.

The backups stay on this VPS by design: on-server copies are judged enough for this app, so there is no off-server copy step.

### Restore

The apps connect as least-privilege roles that own their databases: `liftlog_app` owns `liftlog` (prod), and `liftlog_test_app` owns `liftlog_test` (staging). Both connect over TCP to `127.0.0.1:5432` with the password in `backend/.env`.

**Always restore as the app role.** As `postgres`, everything comes back owned by `postgres`, and the app then gets "permission denied" on every table. Run `dropdb`/`createdb` as `postgres` through peer auth on the maintenance DB. The app role then runs `pg_restore --no-owner --no-acl` over TCP, so it owns every object.

This helper prints the password from an `.env`'s `DATABASE_URL`. It is used as `PGPASSWORD=$(...)`, so the password never appears in `ps` or on screen:

```bash
pw_from_env() {
  node -e 'const m=require("fs").readFileSync(process.argv[1],"utf8").match(/^DATABASE_URL=["\x27]?postgres(?:ql)?:\/\/[^:@\/]*:([^@]*)@/m); console.log(decodeURIComponent(m[1]))' "$1"
}
```

**1. Check a dump in a scratch DB first.** The scratch DB is owned by the staging role, so the prod role never gets a second database:

```bash
DUMP=/var/backups/liftlog/liftlog-YYYYMMDDTHHMMSSZ.dump
export PGPASSWORD=$(pw_from_env /var/work/LiftLog-test/backend/.env)
APP=postgresql://liftlog_test_app@127.0.0.1:5432/liftlog_restore_check
su postgres -c "createdb -O liftlog_test_app liftlog_restore_check"
pg_restore --no-owner --no-acl --exit-on-error -d "$APP" "$DUMP"
psql "$APP" -c "select count(*) from users"          # spot-check as the app role
psql "$APP" -c "select count(*) from pg_tables where schemaname='public' and tableowner<>'liftlog_test_app'"   # expect 0
su postgres -c "dropdb liftlog_restore_check"
unset PGPASSWORD
```

**2. Restore prod.** Never restore between 03:40 and 04:00 server time, because the nightly backup runs at 03:45. Run it in two parts, and paste them separately: an interactive shell keeps going after a failed command, so pasting everything at once could drop the DB with no fresh backup.

**2a.** Stop the app and take a fresh safety dump of the current state. If the dump fails, this restarts the app:

```bash
DUMP=/var/backups/liftlog/liftlog-YYYYMMDDTHHMMSSZ.dump   # the dump to restore
pm2 stop liftlog
/usr/local/sbin/liftlog-backup-db.sh || pm2 start liftlog
```

**Only continue if 2a printed `backup-db: wrote <path>`** (note that path). If it printed anything else, stop here: prod is running again on its current data.

**2b.** Restore, in the same shell (it uses `$DUMP` and `pw_from_env` from above):

```bash
su postgres -c "dropdb liftlog"
su postgres -c "createdb -O liftlog_app liftlog"
su postgres -c "psql -d postgres -c 'REVOKE CONNECT ON DATABASE liftlog FROM PUBLIC'"
PGPASSWORD=$(pw_from_env /var/work/LiftLog/backend/.env) \
  pg_restore --no-owner --no-acl --exit-on-error \
  -d postgresql://liftlog_app@127.0.0.1:5432/liftlog "$DUMP"
pm2 start liftlog
curl -s http://127.0.0.1:3001/api/health                  # {"ok":true}
curl -s -o /dev/null -w '%{http_code}\n' https://liftlog.ianyarwood.com/   # 200
```

If `pg_restore` fails partway, set `DUMP=` to the safety-dump path that `backup-db: wrote …` printed (not the dump that just failed), then repeat from `dropdb` to put prod back as it was.

**3. Restore staging** (for example, to refresh it from a prod dump). Use the same steps with the staging names, then give everything back to the staging role:

```bash
pm2 stop liftlog-test
su postgres -c "dropdb liftlog_test"
su postgres -c "createdb -O liftlog_test_app liftlog_test"
PGPASSWORD=$(pw_from_env /var/work/LiftLog-test/backend/.env) \
  pg_restore --no-owner --no-acl --exit-on-error \
  -d postgresql://liftlog_test_app@127.0.0.1:5432/liftlog_test "$DUMP"
pm2 start liftlog-test
<rotation-script> reown-staging    # kept on the server, not in the repo
```

`reown-staging` re-checks ownership and revokes PUBLIC CONNECT. It also strips any `liftlog_app` privileges, then runs a health check and the tests. It refuses to run between 03:40 and 04:00, because the backup cron runs at 03:45. The same applies after cloning staging with `createdb liftlog_test --template liftlog`.
