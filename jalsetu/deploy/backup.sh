#!/usr/bin/env bash
# A daily copy of JalSetu's database, kept for 14 days in /var/backups/jalsetu.
# setup.sh installs it as /etc/cron.daily/jalsetu-backup, so the server runs it once a day by itself;
# update.sh also runs it before every update.
#
# A copy on the same server is lost with the server: now and then, also download one to your own computer
# (deploy/README.md, "Backups").
set -euo pipefail

DB=/var/lib/jalsetu/jalsetu.db
# The daily copy is named by date. A copy with a name of its own (update.sh passes "before-update-<time>") gets that
# added, so the daily copy later the same day can't overwrite the one taken just before an update.
OUT=/var/backups/jalsetu/jalsetu-$(date +%F)${1:+-$1}.db
[ -f "$DB" ] || exit 0

# SQLite's own backup copies a consistent snapshot, even while the site is writing to the database
runuser -u jalsetu -- /opt/jalsetu/venv/bin/python -c '
import sqlite3, sys
src, dst = sqlite3.connect(sys.argv[1]), sqlite3.connect(sys.argv[2])
src.backup(dst)
dst.close(); src.close()' "$DB" "$OUT"

find /var/backups/jalsetu -name 'jalsetu-*.db' -mtime +14 -delete
