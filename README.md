# LiftLog

A self-hosted workout tracker PWA. The front end is vanilla JS in `frontend/`, served as static files by Caddy. The back end is Node/Express plus Postgres, in `backend/`.

See `HANDOFF.md` for architecture, the API and deploy history, and `REFACTOR_PLAN.md` for the planned cleanup.

## Tests

All tests run only against a database whose name ends in `_test`, which is `liftlog_test` through `backend/.env`. The shared guard is `backend/test/helpers/db.js`.

- **Backend:** `cd backend && npm test` (`node --test`).
  - Unit and integration tests.
  - The golden API contract (`golden-api-contract.test.js`, snapshots in `test/golden/`). After an intended API change, re-record with `UPDATE_GOLDEN=1` and review the diff.
  - Auth edge cases.
  - `?v=` stamp consistency.
  - Client/server limit parity.
  - Inline-handler parity with the `window` export list.
- **End to end:** `cd e2e && npm install && npm test`, or `npm run test:e2e` from `backend/`.
  - Playwright from `/opt/browser-test`, running WebKit as iPhone 13 and as iPhone SE, plus Chromium.
  - It uses a local server on a random port and never touches staging.
  - Screenshots are compared with `e2e/baselines/`. After an intended UI change, run `npm run update-baselines` and look at the new PNGs before committing them.

## Formatting and lint

Dev tooling lives in the root `package.json` (run `npm install` once at the repo root). It is never needed at runtime.

- `npm run format` runs Prettier on `.js` files only (`.prettierrc`; `.prettierignore` keeps it off `.html`, `.css`, `.md` and `.json`). `npm run format:check` checks without writing.
- `npm run lint` runs ESLint (`eslint.config.js`, the recommended rules). Existing findings are warnings for now.
- The bulk-format commit is listed in `.git-blame-ignore-revs`. To skip it in `git blame`, run `git config blame.ignoreRevsFile .git-blame-ignore-revs` once. GitHub's blame view skips it automatically.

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

**2. Restore prod.** Never restore between 03:40 and 04:00 server time, because the nightly backup runs at 03:45. Stop the app, then take a fresh safety dump of the current state. **If that dump fails, stop**: the command below restarts the app and goes no further. Continue only if it printed `backup-db: wrote <path>`.

```bash
DUMP=/var/backups/liftlog/liftlog-YYYYMMDDTHHMMSSZ.dump   # the dump to restore
pm2 stop liftlog
/usr/local/sbin/liftlog-backup-db.sh || { pm2 start liftlog; false; }   # STOP here on failure; note the path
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
/root/liftlog-db-rotation.sh reown-staging
```

`reown-staging` re-checks ownership and revokes PUBLIC CONNECT. It also strips any `liftlog_app` privileges, then runs a health check and the tests. It refuses to run between 03:40 and 04:00, because the backup cron runs at 03:45. The same applies after cloning staging with `createdb liftlog_test --template liftlog`.
