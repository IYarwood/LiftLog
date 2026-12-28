# LiftLog

A self-hosted workout tracker PWA. The front end is vanilla JS in `frontend/`, served as static files by Caddy. The back end is Node/Express plus Postgres, in `backend/`.

See `HANDOFF.md` for architecture, the API and deploy history, and `REFACTOR_PLAN.md` for the planned cleanup.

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

Always test a restore into a scratch DB first:

```bash
DUMP=/var/backups/liftlog/liftlog-YYYYMMDDTHHMMSSZ.dump
su postgres -c "createdb liftlog_restore_check"
su postgres -c "pg_restore --no-owner --exit-on-error -d liftlog_restore_check" < "$DUMP"
su postgres -c "psql -d liftlog_restore_check -c 'select count(*) from users'"   # spot-check
su postgres -c "dropdb liftlog_restore_check"
```

To replace prod, first stop the app and take a fresh dump of the current state:

```bash
pm2 stop liftlog
/usr/local/sbin/liftlog-backup-db.sh
su postgres -c "dropdb liftlog && createdb liftlog"
su postgres -c "pg_restore --no-owner --exit-on-error -d liftlog" < "$DUMP"
pm2 start liftlog
```

`pg_restore` runs as `postgres` through peer auth, and the dump is fed on stdin, so the `postgres` user doesn't need read access to `/var/backups/liftlog`.
