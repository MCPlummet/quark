#!/bin/bash
# Container init (root): hand the volume roots to the unprivileged user, then
# run the session as that user. Fresh volumes mount root-owned.
set -euo pipefail

chown quark:quark /work /home/quark

# /run lives on the container's own disk, which survives a stop and start:
# clear the last run's bus socket, keyring control sockets, WebDriver session
# id and ready marker, so nothing can mistake them for this run's.
rm -rf /run/e2e
install -d -o quark -g quark -m 0755 /run/e2e
install -d -o quark -g quark -m 0700 /run/e2e/xdg

# setpriv, not su/runuser: no PAM, and the image ENV (PATH, DISPLAY, bus
# address, caches) passes through untouched.
exec setpriv --reuid=quark --regid=quark --init-groups /opt/e2e/session.sh
