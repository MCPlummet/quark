#!/usr/bin/env bash
# Host-side driver for the Linux e2e container (Apple `container`). See
# README.md beside this file.
#
#   image                 build the harness image
#   up                    start the container (creates volumes on first run)
#   sync                  copy the source checkout into the container
#   build                 sync, then `pnpm tauri build --debug --no-bundle`
#   wd <cmd> [args…]      WebDriver: start | stop | status | js | click | type |
#                         keys | text | wait   (see wd.mjs)
#   shot <file.png>       screenshot of the app window
#   logs [name] [-f]      app (default) | tauri-driver | xvnc | novnc | openbox
#   shell                 interactive shell as the app user
#   status                container, WebDriver session
#   down                  stop and remove the container (volumes kept)
#   reset [--all]         down, then delete the home volume (session, keyring,
#                         app data); --all also deletes the build cache volume
#
# Environment: QUARK_E2E_SRC (checkout to test; default: this repo),
# QUARK_E2E_CPUS (default 8), QUARK_E2E_MEMORY (default 8G).
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC="$(cd "${QUARK_E2E_SRC:-$here/../..}" && pwd)"
CPUS="${QUARK_E2E_CPUS:-8}"
MEMORY="${QUARK_E2E_MEMORY:-8G}"

NAME=quark-e2e
IMAGE=quark-e2e:latest
VOL_WORK=quark-e2e-work   # synced source, node_modules, target/, crate cache
VOL_HOME=quark-e2e-home   # keyring, Quark config + data: the signed-in state

die() { echo "quark-e2e: $*" >&2; exit 1; }

require_system() {
  # Not `container system status`: 1.7.1 reports "not running" while the
  # apiserver is up and answering.
  container list -q >/dev/null 2>&1 \
    || die "container services aren't running: run \`container system start\`"
}
running() { container list -q | grep -qx "$NAME"; }
exists() { container list -a -q | grep -qx "$NAME"; }
require_running() { running || die "container not running: run \`$0 up\`"; }

# Everything in the container runs as the unprivileged `quark` user.
cx() { container exec -u quark "$NAME" "$@"; }

ensure_volume() {
  container volume inspect "$1" >/dev/null 2>&1 || container volume create -s "$2" "$1" >/dev/null
}

cmd_image() {
  require_system
  container build -c 4 -m 4G -t "$IMAGE" -f "$here/Dockerfile" "$here"
}

cmd_up() {
  require_system
  if running; then
    echo "already running (source: $(cx cat /run/e2e/src 2>/dev/null || echo '?'))"
    return
  fi
  if exists; then
    container start "$NAME" >/dev/null
  else
    ensure_volume "$VOL_WORK" 80G
    ensure_volume "$VOL_HOME" 4G
    # The checkout goes in read-only; `sync` copies it to the work volume, so
    # nothing the build writes (node_modules, target/, gen/schemas) lands on
    # the host. noVNC is published on loopback only.
    # --init: a real PID 1 reaps the WebKit processes each app launch leaves.
    container run -d --init --progress none --name "$NAME" -c "$CPUS" -m "$MEMORY" \
      --mount "type=bind,source=$SRC,target=/host,readonly" \
      -v "$VOL_WORK:/work" -v "$VOL_HOME:/home/quark" \
      -p 127.0.0.1:6080:6080 \
      "$IMAGE" >/dev/null
  fi
  for _ in $(seq 60); do
    cx test -S /run/e2e/bus 2>/dev/null && cx node /opt/e2e/wd.mjs status >/dev/null 2>&1 && break
    sleep 0.5
  done
  cx node /opt/e2e/wd.mjs status >/dev/null 2>&1 || die "harness didn't come up; see: container logs $NAME"
  printf '%s\n' "$SRC" | container exec -i -u quark "$NAME" tee /run/e2e/src >/dev/null
  echo "up: source $SRC"
  echo "watch: http://localhost:6080/vnc.html?autoconnect=1&resize=remote"
}

cmd_sync() {
  require_running
  # Build products and platform trees stay out; --delete doesn't touch
  # excluded paths, so the container's node_modules and target/ survive.
  cx rsync -a --delete \
    --exclude=/.git --exclude=/.worktrees --exclude=.DS_Store \
    --exclude=/node_modules --exclude=/dist \
    --exclude=/src-tauri/target --exclude=/src-tauri/gen/schemas \
    --exclude=/src-tauri/gen/apple --exclude=/src-tauri/gen/android \
    /host/ /work/src/
}

cmd_build() {
  cmd_sync
  # CI=true: pnpm never stops to ask (e.g. before replacing a node_modules
  # another pnpm version laid out); nothing here has a terminal to answer it.
  cx bash -c 'cd /work/src && CI=true pnpm install --frozen-lockfile && pnpm tauri build --debug --no-bundle'
}

cmd_wd() { require_running; cx node /opt/e2e/wd.mjs "$@"; }

cmd_shot() {
  [ $# -eq 1 ] || die "usage: shot <file.png>"
  require_running
  local tmp="$1.part"
  cx node /opt/e2e/wd.mjs shot >"$tmp" && mv "$tmp" "$1" || { rm -f "$tmp"; exit 1; }
}

cmd_logs() {
  require_running
  local name=app follow=()
  for arg in "$@"; do
    case "$arg" in
      -f) follow=(-F) ;;
      *) name="$arg" ;;
    esac
  done
  # ${a[@]+…}: bash 3.2 (macOS) treats an empty array as unset under set -u.
  cx tail -n 200 ${follow[@]+"${follow[@]}"} "/work/logs/$name.log"
}

cmd_shell() { require_running; container exec -it -u quark -w /work/src "$NAME" bash; }

cmd_status() {
  require_system
  if running; then
    echo "running (source: $(cx cat /run/e2e/src 2>/dev/null || echo '?'))"
    cx node /opt/e2e/wd.mjs status
  elif exists; then
    echo "stopped"
  else
    echo "not created"
  fi
}

cmd_down() {
  require_system
  if exists; then
    running && container stop "$NAME" >/dev/null
    container delete "$NAME" >/dev/null
  fi
}

cmd_reset() {
  cmd_down
  container volume delete "$VOL_HOME" >/dev/null 2>&1 || true
  if [ "${1:-}" = "--all" ]; then
    container volume delete "$VOL_WORK" >/dev/null 2>&1 || true
  fi
}

cmd="${1:-}"
[ -n "$cmd" ] && shift || true
case "$cmd" in
  image | up | sync | build | wd | shot | logs | shell | status | down | reset) "cmd_$cmd" "$@" ;;
  *) sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
