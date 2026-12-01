#!/usr/bin/env bash
# Set up a fresh Ubuntu 24.04 server to run JalSetu at your domain, with HTTPS.
#
#   sudo bash setup.sh getjalsetu.com
#
# Run it once, as root, after the domain already points at this server (deploy/README.md, steps 1-4). Running it
# again is safe: it skips what is already done. To bring the live site up to date later, use update.sh instead.
set -euo pipefail

DOMAIN="${1:-}"
if [[ ! "$DOMAIN" =~ ^[a-z0-9.-]+\.[a-z]{2,}$ ]]; then
  echo "Usage: sudo bash setup.sh yourdomain.com   (lowercase, without https:// or www.)"
  exit 1
fi
[ "$(id -u)" = 0 ] || { echo "Run it as root: sudo bash setup.sh $DOMAIN"; exit 1; }

REPO="https://github.com/Ujjwal-ray/jal-setu.git"
BASE=/opt/jalsetu          # the jalsetu user's home: code and Python packages
CODE=$BASE/app             # the git repository
APP=$CODE/jalsetu          # app.py, serve.py, backend/, frontend/, deploy/
VENV=$BASE/venv
DATA=/var/lib/jalsetu      # the database
BACKUPS=/var/backups/jalsetu
ENVFILE=/etc/jalsetu/jalsetu.env

# run a command as the jalsetu user (never as root), with its own home for the npm and pip caches
as_jalsetu() { runuser -u jalsetu -- env HOME=$BASE PATH="$PATH" "$@"; }

echo "== 1/8 System packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -y -q git python3 python3-venv curl ufw gnupg debian-keyring debian-archive-keyring apt-transport-https

echo "== 2/8 Node.js 24 (the website needs Node 20.9 or newer)"
if ! node --version 2>/dev/null | grep -qE '^v(2[2-9]|[3-9][0-9])\.'; then
  curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
  apt-get install -y -q nodejs
fi
node --version

echo "== 3/8 Caddy (the web server in front, with automatic HTTPS)"
if ! command -v caddy >/dev/null; then
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
  chmod o+r /usr/share/keyrings/caddy-stable-archive-keyring.gpg /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -q
  apt-get install -y -q caddy
fi

echo "== 4/8 Swap space (building the website needs about 2 GB of memory)"
if [ -z "$(swapon --show)" ] && [ "$(free -m | awk '/^Mem:/ {print $2}')" -lt 3000 ]; then
  fallocate -l 2G /swapfile
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

echo "== 5/8 A user for JalSetu, the code, and the settings"
id jalsetu >/dev/null 2>&1 || useradd --system --create-home --home-dir $BASE --shell /usr/sbin/nologin jalsetu
install -d -o jalsetu -g jalsetu -m 750 $DATA $BACKUPS
install -d -m 755 /etc/jalsetu
if [ ! -d $CODE/.git ]; then
  as_jalsetu git clone -q "$REPO" $CODE
fi
if [ ! -f $ENVFILE ]; then
  # only root and the jalsetu user can read it: it will hold the email password
  install -m 640 -o root -g jalsetu $APP/deploy/jalsetu.env.example $ENVFILE
fi

echo "== 6/8 Python packages, and building the website (a few minutes)"
[ -d $VENV ] || as_jalsetu python3 -m venv $VENV
as_jalsetu $VENV/bin/pip install -q --upgrade pip
as_jalsetu $VENV/bin/pip install -q -r $APP/requirements.txt
(cd $APP/frontend && as_jalsetu npm ci --no-audit --no-fund && as_jalsetu npm run build)

echo "== 7/8 Services: backend, website, Caddy, daily backups"
install -m 644 $APP/deploy/jalsetu-backend.service $APP/deploy/jalsetu-frontend.service /etc/systemd/system/
install -m 755 $APP/deploy/jalsetu-flask.sh /usr/local/bin/jalsetu-flask
install -m 755 $APP/deploy/backup.sh /etc/cron.daily/jalsetu-backup
sed "s/__DOMAIN__/$DOMAIN/g" $APP/deploy/Caddyfile > /etc/caddy/Caddyfile
systemctl daemon-reload
systemctl enable --now jalsetu-backend jalsetu-frontend
systemctl enable caddy
systemctl restart caddy

echo "== 8/8 Firewall: only SSH, HTTP and HTTPS from outside"
# keep SSH open on every port sshd really listens on (22 on most servers), so you can't be locked out
for port in 22 $(ss -Htlnp 2>/dev/null | awk '/sshd/ {n = split($4, a, ":"); print a[n]}' | sort -u); do
  ufw allow "$port/tcp" >/dev/null
done
ufw allow 80/tcp >/dev/null
ufw allow 443/tcp >/dev/null
ufw --force enable >/dev/null

echo "== Checking"
ok=1
for i in $(seq 1 30); do
  curl -fs http://127.0.0.1:5000/api/health >/dev/null && break
  [ "$i" = 30 ] && { ok=0; echo "!! The backend isn't answering: sudo journalctl -u jalsetu-backend -n 50"; }
  sleep 1
done
for i in $(seq 1 30); do
  curl -fs -o /dev/null http://127.0.0.1:3000/ && break
  [ "$i" = 30 ] && { ok=0; echo "!! The website isn't answering: sudo journalctl -u jalsetu-frontend -n 50"; }
  sleep 1
done
[ "$ok" = 1 ] && echo "Backend and website are running."

cat <<EOF

Done. Next:
  1. Create your admin account (it asks for the password twice):
       sudo jalsetu-flask create-admin jalsetu075@gmail.com
  2. Connect the email account that sends the codes, so people can sign up (deploy/README.md, step 7):
       sudo nano $ENVFILE
       sudo systemctl restart jalsetu-backend
  3. Open https://$DOMAIN  (the HTTPS certificate can take a minute or two the first time)
EOF
