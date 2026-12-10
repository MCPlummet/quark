#!/bin/bash
# The desktop session the app runs in (as `quark`): session bus, unlocked
# keyring, virtual display + noVNC, and tauri-driver. Stays in the foreground
# as the container's main process; if any service dies the container stops,
# so a broken harness is never mistaken for a broken app.
set -euo pipefail

mkdir -p "$E2E_LOGS"
log() { printf '[e2e] %s\n' "$*"; }

# Session bus at the fixed address the image ENV names, so `container exec`
# shells (and the app tauri-driver launches) all share it.
rm -f /run/e2e/bus
dbus-daemon --session --address="$DBUS_SESSION_BUS_ADDRESS" --fork --nopidfile

# Secret Service for the `keyring` crate. `--unlock` reads the login keyring's
# password from stdin, creating the keyring on first start (it lives in the
# home volume). The password protects nothing — anyone who can read the volume
# can read this file too — it only has to be the same every start.
printf 'quark-e2e' | gnome-keyring-daemon --unlock --components=secrets --daemonize >/dev/null

# Virtual display, VNC on loopback only; noVNC (websockify) is the one port
# published to the host, and `quark-e2e.sh up` binds that to 127.0.0.1.
Xvnc "$DISPLAY" -geometry 1400x900 -depth 24 -SecurityTypes None -localhost \
    -rfbport 5900 -AlwaysShared >"$E2E_LOGS/xvnc.log" 2>&1 &
for _ in $(seq 50); do [ -e "/tmp/.X11-unix/X${DISPLAY#:}" ] && break; sleep 0.1; done
openbox >"$E2E_LOGS/openbox.log" 2>&1 &
websockify --web /usr/share/novnc 6080 localhost:5900 >"$E2E_LOGS/novnc.log" 2>&1 &

# WebDriver. Each session launches $QUARK_BIN through /opt/e2e/quark-app.
tauri-driver --port 4444 >"$E2E_LOGS/tauri-driver.log" 2>&1 &

log "ready: display $DISPLAY, noVNC :6080, WebDriver :4444"
wait -n
log "a harness service exited; stopping"
exit 1
