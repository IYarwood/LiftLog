[← Docs index](../../HANDOFF.md) · [README](../../README.md)

## DB roles
- **Least-privilege roles:** the apps connect as roles that each own their database, and neither is a superuser.
  - Prod: `liftlog_app` owns `liftlog`.
  - Staging: `liftlog_test_app` owns `liftlog_test`.
  - Both connect over TCP to `127.0.0.1:5432`. `DATABASE_URL` in each checkout's `backend/.env` is the only place their passwords live. PUBLIC CONNECT is revoked on both DBs.
- **Manual work:** for psql, pg_dump and migrations, use `set -a; . backend/.env; set +a` and then `psql "$DATABASE_URL"`. Run migrations as the app role, so new tables are owned by it.
  - Avoid `sudo -u postgres psql -d liftlog`: pg_hba requires a password for the `liftlog` DB, and anything `postgres` creates is owned by `postgres`, which `liftlog_app` cannot use.
- **Superuser:** the `postgres` password is in a root-only secrets file on the server. Use `sudo -u postgres` (peer auth) only for admin work against the maintenance DB `postgres`: `createuser`, `createdb`, `dropdb`, `REVOKE CONNECT`.
- **Restores:** always restore as the app role. See [README → Restore](../../README.md#restore).
  - After re-cloning staging from prod (`createdb liftlog_test --template liftlog`, or restoring a prod dump), run the rotation script's `reown-staging` step (the script is kept on the server, not in the repo).

## One-time VPS setup (already done or do manually via SSH — NOT Claude Code's job)

These steps are done once by hand over SSH. Claude Code does not need to do these.

```bash
# 1. Clone the repo
mkdir -p /var/work
cd /var/work
git clone https://github.com/IYarwood/LiftLog.git
cd LiftLog

# 2. Install backend dependencies
cd backend && npm install --omit=dev && cd ..

# 3. Set up environment
cp backend/.env.example backend/.env
nano backend/.env
# Set: DATABASE_URL=postgresql://liftlog_app:APP_PASSWORD@127.0.0.1:5432/liftlog

# 4. Create the app role + DB, then run schema AS the app role (ONE TIME ONLY; see "DB roles")
sudo -u postgres createuser --pwprompt liftlog_app        # same password as in .env
sudo -u postgres createdb -O liftlog_app liftlog
sudo -u postgres psql -d postgres -c "REVOKE CONNECT ON DATABASE liftlog FROM PUBLIC;"
set -a; . backend/.env; set +a
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f backend/schema.sql

# 5. Start with PM2
pm2 start ecosystem.config.js
pm2 save
pm2 startup  # follow the printed command to enable on reboot

# 6. Reload Caddy (blocks already in /etc/caddy/Caddyfile; copy in deploy/Caddyfile.liftlog)
sudo systemctl reload caddy
```

### Verify it's working
```bash
curl https://liftlog.ianyarwood.com/api/health
# → {"ok":true}

curl -s -o /dev/null -w '%{http_code}\n' https://liftlog.ianyarwood.com/api/exercises
# → 401 (every /api route except /api/health and /api/auth/login needs a token)
```

## Ongoing deploy workflow (after initial setup)

On the VPS via SSH:
```bash
cd /var/work/LiftLog
./deploy.sh
```

`deploy.sh` does: un-stamp asset versions (`stamp-assets.sh --reset`) → `git pull` → `stamp-assets.sh` → `npm install --omit=dev` in `backend/` → `pm2 restart liftlog` → poll `http://127.0.0.1:3001/api/health` for up to ~20 s, printing the last PM2 logs and exiting non-zero if it never answers.

- It always works on `/var/work/LiftLog` (hard-coded), whatever directory you run it from. It is the **prod** deploy only.
- If `git pull` fails it re-stamps the current checkout and stops, so the live site is never left on `?v=dev`.
- `stamp-assets.sh --reset` refuses (and the deploy stops) if a stamped file has any local edit other than `?v=` values: someone edited prod by hand. Inspect with `git diff` before doing anything.
- A change that needs a migration: run the migration first (see that feature's doc), then `./deploy.sh`.

**Staging** has no deploy script. Check out the branch in `/var/work/LiftLog-test`; frontend files are live on save. For backend changes run `pm2 restart liftlog-test` (if it isn't registered: `cd /var/work/LiftLog-test/backend && pm2 start src/index.js --name liftlog-test --cwd /var/work/LiftLog-test/backend`). Staging takes its port (3099) from `PORT` in its `backend/.env`; prod gets `PORT=3001` from `ecosystem.config.js`.

### Frontend cache-busting
There is no service worker and no bundler. Every `<script>`, `<link>` and `import`
of a frontend file is written with `?v=dev` in the committed code (for example
`import { api } from './js/api.js?v=dev'`). `stamp-assets.sh` (run by `deploy.sh`)
rewrites every `?v=<anything>` in the files listed in its `FILES` variable to
`?v=<git short SHA>`, so iOS Safari fetches fresh copies after every deploy. HTML
pages themselves are sent `Cache-Control: no-cache` by Caddy.

- `FILES` lists every file that **contains** a `?v=` reference (today: `index.html`,
  `login.html`, and `js/auth.js`, `editDraft.js`, `plans.js`, `supersets.js`,
  `setFields.js`, `shareCard.js`, `drops.js`). A file that is only imported and imports
  nothing itself (such as `api.js`) does not need to be listed.
- After a deploy those files show as modified in `git status` in the prod checkout —
  expected; `deploy.sh` resets them before the next pull.
- **Adding** a new script, stylesheet or `import`: reference it with `?v=dev`, and if the
  file you wrote that reference in is not in `FILES` yet, add it. `backend/test/stamp-consistency.test.js` fails if a
  file with `?v=` is missing from `FILES`.

## User accounts migration (one-time, on the VPS)

> **History:** these are one-time steps that are already applied on prod. They are kept for reference; prod is now deployed only with `./deploy.sh` (plus any new migration its feature doc lists).

Run these **in order** — the owner account must exist before its sessions can be backfilled:

```bash
cd /var/work/LiftLog
git pull
cd backend && npm install            # pulls in bcryptjs, jsonwebtoken

# 1. Add a JWT secret to backend/.env (one line):
echo "JWT_SECRET=$(openssl rand -hex 32)" >> .env

# 2. Apply idempotent schema changes (safe to re-run), as the app role:
set -a; . ./.env; set +a
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f schema.sql

# 3. Create the owner account:
node src/scripts/create-user.js alice <password>

# 4. Backfill existing sessions to the owner:
node src/scripts/backfill-owner.js alice

# 5. Restart:
pm2 restart liftlog
```

### Verify
```bash
# login returns a token
curl -s -X POST https://liftlog.ianyarwood.com/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"username":"alice","password":"<password>"}'

# sessions now require auth (401 without a token)
curl -s -o /dev/null -w '%{http_code}\n' https://liftlog.ianyarwood.com/api/sessions   # → 401

# exercises now need a token too (401 without one; at the time of this migration they were public)
curl -s -o /dev/null -w '%{http_code}\n' https://liftlog.ianyarwood.com/api/exercises  # → 401
```
