#!/usr/bin/env bash
# Nightly backup of the live LiftLog Postgres DB.
#
# pg_dump -Fc (custom format, compressed; restore with pg_restore) using
# DATABASE_URL from backend/.env. The password goes to pg_dump through
# PGPASSWORD, never on the command line, so it doesn't show up in `ps`.
#
# Keeps the newest $KEEP liftlog-*.dump files in $DEST (dir 0700, files 0600).
# Other files in $DEST (e.g. manual pre-deploy dumps) are never rotated.
# Usage: scripts/backup-db.sh            (defaults below)
#        LIFTLOG_ENV=/path/.env LIFTLOG_BACKUP_DIR=/path KEEP=14 scripts/backup-db.sh
set -euo pipefail

APP_DIR="${LIFTLOG_APP_DIR:-/var/work/LiftLog}"
ENV_FILE="${LIFTLOG_ENV:-$APP_DIR/backend/.env}"
DEST="${LIFTLOG_BACKUP_DIR:-/var/backups/liftlog}"
KEEP="${KEEP:-14}"
case "$KEEP" in '' | *[!0-9]*) KEEP=14 ;; esac
[ "$KEEP" -ge 1 ] || KEEP=1 # never rotate away the backup just taken

umask 077
[ -r "$ENV_FILE" ] || { echo "backup-db: cannot read $ENV_FILE" >&2; exit 1; }
mkdir -p "$DEST"
chmod 700 "$DEST"

# One run at a time (a slow run must not overlap the next cron run).
exec 9>"$DEST/.backup-db.lock"
flock -n 9 || { echo "backup-db: another backup is running; skipping" >&2; exit 1; }

# Split DATABASE_URL into a password-free URL + the password. Errors here must
# never echo the URL (it holds the password).
PARTS=$(node -e '
  const fs = require("fs");
  const line = fs.readFileSync(process.argv[1], "utf8").split("\n")
    .filter((l) => /^\s*DATABASE_URL\s*=/.test(l)).pop();
  if (!line) { console.error("backup-db: no DATABASE_URL in env file"); process.exit(1); }
  const url = line.replace(/^\s*DATABASE_URL\s*=\s*/, "").trim().replace(/^(["\x27])(.*)\1$/, "$2");
  const m = url.match(/^(postgres(?:ql)?:\/\/)([^:@\/]*)(?::([^@]*))?@(.*)$/);
  if (!m) { console.error("backup-db: DATABASE_URL is not a postgres URL with a user"); process.exit(1); }
  console.log(m[1] + m[2] + "@" + m[4]);
  console.log(m[3] ? decodeURIComponent(m[3]) : "");
' "$ENV_FILE")
DB_URL=$(printf '%s\n' "$PARTS" | sed -n 1p)
PGPASSWORD=$(printf '%s\n' "$PARTS" | sed -n 2p)
export PGPASSWORD
unset PARTS

OUT="$DEST/liftlog-$(date -u +%Y%m%dT%H%M%SZ).dump"
TMP="$OUT.partial"
rm -f "$TMP"
# On any failure, don't leave a partial dump behind.
trap 'rm -f "$TMP"' EXIT

pg_dump --format=custom --file="$TMP" "$DB_URL"

# Refuse to keep a dump pg_restore can't read.
if ! pg_restore --list "$TMP" >/dev/null; then
  echo "backup-db: pg_restore --list failed for $TMP" >&2
  exit 1
fi

mv "$TMP" "$OUT"
chmod 600 "$OUT"

# Rotate: keep the newest $KEEP.
ls -1t "$DEST"/liftlog-*.dump 2>/dev/null | tail -n +"$((KEEP + 1))" | while read -r old; do
  rm -f -- "$old"
done

echo "backup-db: wrote $OUT ($(stat -c %s "$OUT") bytes)"
