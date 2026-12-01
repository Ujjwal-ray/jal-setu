#!/usr/bin/env bash
# Run one of JalSetu's server commands on the live server, with the live settings, as the jalsetu user.
# setup.sh installs it as /usr/local/bin/jalsetu-flask.
#
#   sudo jalsetu-flask create-admin jalsetu075@gmail.com      add an admin (asks for the password twice)
#   sudo jalsetu-flask reset-password jalsetu075@gmail.com    set a new password for any account
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "Run it with sudo: sudo jalsetu-flask $*"; exit 1; }

set -a                       # every setting read next is passed on to the command
. /etc/jalsetu/jalsetu.env
set +a
cd /opt/jalsetu/app/jalsetu
exec runuser -u jalsetu -- env HOME=/opt/jalsetu /opt/jalsetu/venv/bin/flask --app app "$@"
