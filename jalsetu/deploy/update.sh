#!/usr/bin/env bash
# Bring the live site up to date with what's on GitHub (after new work has been pushed there).
#
#   sudo bash /opt/jalsetu/app/jalsetu/deploy/update.sh
#
# Backs up the database first, because the backend upgrades the database's tables when it restarts.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "Run it as root: sudo bash $0"; exit 1; }

BASE=/opt/jalsetu
CODE=$BASE/app
APP=$CODE/jalsetu
VENV=$BASE/venv
as_jalsetu() { runuser -u jalsetu -- env HOME=$BASE PATH="$PATH" "$@"; }

echo "== Backing up the database"
/etc/cron.daily/jalsetu-backup "before-update-$(date +%H%M%S)"

echo "== Getting the new code"
as_jalsetu git -C $CODE pull --ff-only

echo "== Python packages, and building the website (a few minutes)"
as_jalsetu $VENV/bin/pip install -q -r $APP/requirements.txt
(cd $APP/frontend && as_jalsetu npm ci --no-audit --no-fund && as_jalsetu npm run build)

echo "== Restarting"
install -m 644 $APP/deploy/jalsetu-backend.service $APP/deploy/jalsetu-frontend.service /etc/systemd/system/
install -m 755 $APP/deploy/jalsetu-flask.sh /usr/local/bin/jalsetu-flask
install -m 755 $APP/deploy/backup.sh /etc/cron.daily/jalsetu-backup
systemctl daemon-reload
systemctl restart jalsetu-backend jalsetu-frontend

for i in $(seq 1 30); do
  curl -fs http://127.0.0.1:5000/api/health >/dev/null && { echo "Updated, and the backend is answering."; exit 0; }
  sleep 1
done
echo "!! The backend isn't answering after the update: sudo journalctl -u jalsetu-backend -n 50"
exit 1
