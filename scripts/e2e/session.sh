#!/bin/bash
# The desktop session the app runs in (as `quark`): session bus, unlocked
# keyring, virtual display + noVNC, and tauri-driver. Every service runs in
# the foreground as a child of this script, the container's main process:
# when any of them exits, the script stops and takes the container with it,
# so a broken harness is never mistaken for a broken app. `quark-e2e.sh up`
# starts it again.
set -euo pipefail

mkdir -p "$E2E_LOGS"
log() { printf '[e2e] %s\n' "$*"; }

# pid → service name, which is also its log's name in $E2E_LOGS.
declare -A services=()
started() { services[$!]=$1; }

# until_ready <pid> <what> <command…>: poll until the command succeeds. Give
# up after 10 s, or at once if the service it waits on has exited.
until_ready() {
  local pid=$1 what=$2
  shift 2
  for _ in $(seq 100); do
    "$@" >/dev/null 2>&1 && return
    if ! kill -0 "$pid" 2>/dev/null; then
      log "${services[$pid]} exited before $what was up; see $E2E_LOGS/${services[$pid]}.log"
      exit 1
    fi
    sleep 0.1
  done
  log "timed out waiting for $what"
  exit 1
}

bus() {
  local method=$1
  shift
  dbus-send --session --print-reply=literal --dest=org.freedesktop.DBus \
    /org/freedesktop/DBus "org.freedesktop.DBus.$method" "$@"
}
# Asks the bus, not the service: a call to org.freedesktop.secrets itself
# would have D-Bus activate a second, locked keyring if ours isn't up yet.
secrets_owned() { bus NameHasOwner string:org.freedesktop.secrets | grep -q 'boolean true'; }

# Session bus at the fixed address the image ENV names, so `container exec`
# shells (and the app tauri-driver launches) all share it.
dbus-daemon --session --address="$DBUS_SESSION_BUS_ADDRESS" --nofork --nopidfile \
  >"$E2E_LOGS/dbus.log" 2>&1 &
started dbus
until_ready $! "the session bus" bus GetId

# Secret Service for the `keyring` crate. `--unlock` reads the login keyring's
# password from stdin, creating the keyring on first start (it lives in the
# home volume). The password protects nothing — anyone who can read the volume
# can read this file too — it only has to be the same every start. The daemon
# takes its bus name after unlocking, so owning the name means unlocked.
printf 'quark-e2e' | gnome-keyring-daemon --foreground --unlock --components=secrets \
  >"$E2E_LOGS/keyring.log" 2>&1 &
started keyring
until_ready $! "the Secret Service" secrets_owned

# VNC password. websockify listens on every interface, and the container has
# its own address on `container`'s network, so noVNC is reachable from the
# host and other containers there, not only through the loopback port `up`
# publishes. The password is made once and kept in the home volume; the noVNC
# link `quark-e2e.sh up` and `status` print carries it.
vnc_password="$HOME/.config/quark-e2e/vnc-password"
if [ ! -s "$vnc_password" ]; then
  (umask 077 && mkdir -p "${vnc_password%/*}" \
    && python3 -c 'import secrets; print(secrets.token_urlsafe(6))' >"$vnc_password")
fi
(umask 077 && vncpasswd -f <"$vnc_password" >/run/e2e/vncpasswd)

# Virtual display. The container's disk survives a stop and start, and with
# it the last run's lock file and socket: Xvnc refuses a display whose lock
# names a live PID (after a restart, likely some other process), and the
# socket would satisfy the wait below before this Xvnc is up.
display=${DISPLAY#:}
rm -f "/tmp/.X$display-lock" "/tmp/.X11-unix/X$display"
Xvnc "$DISPLAY" -geometry 1400x900 -depth 24 -localhost -rfbport 5900 -AlwaysShared \
  -SecurityTypes VncAuth -rfbauth /run/e2e/vncpasswd >"$E2E_LOGS/xvnc.log" 2>&1 &
started xvnc
until_ready $! "the X display" test -S "/tmp/.X11-unix/X$display"

openbox >"$E2E_LOGS/openbox.log" 2>&1 &
started openbox
websockify --web /usr/share/novnc 6080 localhost:5900 >"$E2E_LOGS/novnc.log" 2>&1 &
started novnc

# WebDriver, on 127.0.0.1. Each session launches $QUARK_BIN through
# /opt/e2e/quark-app.
tauri-driver --port 4444 >"$E2E_LOGS/tauri-driver.log" 2>&1 &
started tauri-driver

touch /run/e2e/ready
log "ready: display $DISPLAY, noVNC :6080, WebDriver 127.0.0.1:4444"

# `|| true`: wait -n returns the status of the service that ended, and under
# set -e a non-zero one would end the script before it could say which.
wait -n || true
gone=()
for pid in "${!services[@]}"; do
  kill -0 "$pid" 2>/dev/null || gone+=("${services[$pid]}")
done
log "harness service exited (${gone[*]}); stopping. Logs: $E2E_LOGS"
exit 1
