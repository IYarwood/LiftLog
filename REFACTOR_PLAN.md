# REFACTOR_PLAN: LiftLog

Read-only audit, 2026-12-28. **Goal:** readable, hand-editable code with an obvious layout. API responses, status codes, URLs, the JWT payload, `localStorage` keys, the DB schema and UI behaviour all stay the same.

## Current state
- **Front end:** `frontend/index.html` (6,169 lines, served live by Caddy from the checkout, no build step):
  - about 750 lines of inline CSS;
  - a roughly 5,200-line inline module script with 73 globals;
  - 148 inline `on*` handlers, kept working by an `Object.assign(window, …)` list that is synced by hand.
  - Helper modules in `frontend/js/` (`auth.js`, `plans.js`, `supersets.js`, `setFields.js`, `shareCard.js`, `drops.js`, `editDraft.js`), plus `login.html`.
- **Server:** Node/Express in `backend/src/` (`app.js`, `index.js`, `routes/`, `db/`, `middleware/`, `auth/`, `validation/`, `leaderboard/`).
  - `routes/sessions.js` is 1,253 lines, with 7 copies of the `BEGIN`/`COMMIT`/`ROLLBACK`/`release` transaction boilerplate and a 146-line finish handler.
- **Data:** Postgres, DB `liftlog` (prod) and `liftlog_test` (staging and tests). Schema in `backend/schema.sql` plus `backend/migrations/`.
  - Each DB is owned by its app role (`liftlog_app` and `liftlog_test_app`, not superusers), which connects over TCP 127.0.0.1.
- **Tests:** `backend/test/` (`node --test`, about 40 files), mostly integration tests against `liftlog_test`.
- **Hosting:**
  - Prod: PM2 `liftlog` on :3001, checkout `/var/work/LiftLog`.
  - Staging: PM2 `liftlog-test` on :3099, worktree `/var/work/LiftLog-test`.
  - Caddy blocks are in `/etc/caddy/Caddyfile` (about lines 11–26).
  - `deploy.sh` and `stamp-assets.sh` handle deploys and `?v=` cache-busting.

## Readability problems
- **index.html**
  - CSS, markup and the whole client in one file.
  - 73 module globals with no grouping.
  - The inline handlers and the `window` export list must be kept in sync by hand; a missed name only fails at click time.
- **sessions.js**
  - Too many concerns in one file.
  - Transaction boilerplate is copy-pasted 7 times.
  - The finish handler is 146 lines of unnamed steps.
- **Docs**
  - No README.
  - `HANDOFF.md` is 852 lines, mixing setup, architecture and a per-PR deploy log.
- **Tooling:** no formatter or linter.
- **Deploy config**
  - `Caddyfile.snippet` is stale: it has no `Cache-Control` header and no staging block.
  - `ecosystem.config.js` has an `env_file` that PM2 ignores; `.env` is actually loaded by `dotenv` in `index.js`.

## Tests
- **Covered:** auth, exercises, sessions, supersets, drop sets, timed sets, cardio, plans, friends, leaderboards, paging, schema and several pure client modules.
- **Add before the matching step (step 4):**
  1. A shared `_test` DB guard helper: refuse to run unless the DB name ends in `_test`.
  2. Golden API contract tests: the response shape of every route.
  3. Auth edge cases: expired, malformed and wrong-secret tokens.
  4. Stamp consistency: every `?v=` reference is listed in `stamp-assets.sh`.
  5. Client/server limit parity (name lengths, set limits).
  6. Inline-handler parity: every `on*="fn(…)"` name exists in the `window` export list.
  7. A Playwright e2e smoke test (iPhone viewport) with screenshot baselines.

## Target structure
Keep `backend/src/index.js` (PM2 entry), every URL, the schema, `frontend/index.html` and `login.html` as entry pages.
```
backend/src/  app.js  index.js
              db/       pool.js  transaction.js (withTransaction)  finish.js  …
              routes/   sessions/{index,crud,exercises,sets,finish}.js  …
frontend/     index.html (markup only)  login.html
              css/app.css
              js/app/main.js  (later: js/app/views/*.js)
              js/*.js         (existing helper modules)
deploy/Caddyfile.liftlog
scripts/backup-db.sh
README.md  HANDOFF.md (+ docs/handoff/*)  .editorconfig  .prettierrc  eslint.config.js
```

## Steps
Each step is one PR. [T] = tests first. [WRITE] = touches DB write paths. Work in the staging worktree against `liftlog_test`.
1. **Backup.**
   - `scripts/backup-db.sh`: `pg_dump -Fc` to `/var/backups/liftlog`, flock, keep 14.
   - A nightly root cron.
   - A proven restore into a scratch DB.
   - A README backup and restore section.
   - **Restores run as the app role** (`liftlog_app` for prod, `liftlog_test_app` for staging):
     - `createdb -O <role>` as `postgres` through peer auth on the maintenance DB;
     - then `pg_restore --no-owner --no-acl` as the role over TCP, with `PGPASSWORD` from `backend/.env`.
     - Restoring as `postgres` leaves every table owned by `postgres`, and the app gets "permission denied".
     - Staging restores end with the rotation script's `reown-staging` step (kept on the server, not in the repo).
2. **Git hygiene.**
   - Extend `.gitignore`: credentials, dumps, backups, `mockups/` and editor files.
   - Move the staging worktree onto a branch from `origin/main`.
3. **Caddy snapshot.**
   - Copy the live blocks to `deploy/Caddyfile.liftlog` and delete `Caddyfile.snippet`.
   - Fix the references to it.
   - Drop the no-op `env_file`.
4. **Test harness:** tests 1–7 above.
5. **Tooling.** Prettier on `.js` only (**never `.html`**) and ESLint, as devDependencies. Run the formatter in its own PR.
6. **Docs.** Write a README, and split `HANDOFF.md` into smaller files while keeping its headings so old links still land.
7. [T] **Tidy sessions.js** in place: name the helpers and constants, with no behaviour change.
8. [T, WRITE] **`withTransaction`** in `db/transaction.js` replaces the 7 boilerplate copies.
9. [T, WRITE] **Split the sessions routes** into `routes/sessions/*.js`, **keeping the registration order** (specific paths before `/:id`).
10. [T, WRITE] **Name the finish steps** in `db/finish.js`. **Take a backup before deploying.**
11. [T] **Other routes:** the same treatment for `plans`, `friends`, `exercises` and `feed` where it helps.
12. [T, e2e] **CSS out** to `frontend/css/app.css`.
13. [T, e2e] **The inline script out** to `frontend/js/app/main.js`, and add it to the `FILES` list in `stamp-assets.sh`.
14. [T, e2e] **Readability passes** on `main.js`. Names exported to `window` stay unchanged.
15. Optional: split `main.js` into view modules.
16. Optional: deploy hardening.

## Risks
- **No service worker,** so cache-busting depends only on `stamp-assets.sh` stamping `?v=`. Every new script or stylesheet must use `?v=dev` and be listed in `FILES`, or iOS Safari serves a stale copy.
- **The prod tree is always "dirty"** with stamps. `deploy.sh` resets them before pulling. Never commit from the prod checkout.
- **The JWT payload and `localStorage` keys are frozen.** Changing either logs users out or loses drafts.
- **iOS share must happen inside the user gesture.** Don't add an `await` before `navigator.share` when moving code.
- **The front end is live from disk.** Any edit on the prod checkout ships immediately. Staging reflects the checked-out branch.
- **Tests must never touch prod.** Every test helper checks that the DB name ends in `_test`.
- **DB objects must stay owned by the app role.** Run migrations and restores as `liftlog_app`/`liftlog_test_app`, never as `postgres`.
- **The remote is public.** Never commit `.env`, `TEST_CREDENTIALS.txt`, dumps or anything with real data.
