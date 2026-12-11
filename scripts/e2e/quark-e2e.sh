#!/usr/bin/env bash
# Host-side driver for the Linux e2e container (Apple `container`). See
# README.md beside this file.
#
#   image                 build the harness image
#   up                    start the container (creates volumes on first run;
#                         recreates the container when the image was rebuilt)
#   sync                  copy the source checkout into the container
#   build                 sync, then `pnpm tauri build --debug --no-bundle`
#   wd <cmd> [args…]      WebDriver: start | stop | status | js | click | type |
#                         keys | text | wait   (see wd.mjs)
#   shot <file.png>       screenshot of the app window
#   logs [name] [-f]      app (default) | tauri-driver | xvnc | novnc | openbox |
#                         dbus | keyring
#   shell                 interactive shell as the app user
#   status                container, mounted checkout, noVNC link, WebDriver
#   down                  stop and remove the container (volumes kept)
#   reset [--all]         down, then delete the home volume (session, keyring,
#                         app data); --all also deletes the build cache volume
#
# Environment: QUARK_E2E_SRC (checkout to test; default: this repo),
# QUARK_E2E_CPUS (default 8), QUARK_E2E_MEMORY (default 8G).
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# -P: compared against the path the container recorded at creation.
SRC="$(cd "${QUARK_E2E_SRC:-$here/../..}" && pwd -P)"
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

# What the container was created with, from `container inspect`; jq has
# shipped with macOS since 15, and `container` needs 26.
mounted_src() {
  container inspect "$NAME" \
    | jq -er '.[0].configuration.mounts[] | select(.destination == "/host") | .source'
}
container_image() { container inspect "$NAME" | jq -er '.[0].configuration.image.descriptor.digest'; }
current_image() { container image inspect "$IMAGE" 2>/dev/null | jq -er '.[0].configuration.descriptor.digest'; }

# The checkout is bind-mounted when the container is created, and stays; $SRC
# is worked out afresh on every call. Refuse to sync, build or restart for a
# checkout other than the one this call names.
require_source() {
  local mounted
  mounted="$(mounted_src)" || die "can't read the container's /host mount"
  [ "$mounted" = "$SRC" ] && return
  die "the container mounts $mounted, not $SRC.
  To switch to $SRC:
    $0 down && QUARK_E2E_SRC=$SRC $0 up
  To keep using the mounted checkout, run with QUARK_E2E_SRC=$mounted
  Every checkout shares the signed-in state; a build on an older matrix-sdk
  than the one that last opened it loses the session (see README)."
}

# The password rides in the fragment, which the browser never sends: it stays
# out of websockify's request log.
novnc_url() {
  local password
  password="$(cx cat /home/quark/.config/quark-e2e/vnc-password 2>/dev/null)" || password=
  printf 'http://localhost:6080/vnc.html?autoconnect=1&resize=remote%s\n' \
    "${password:+#password=$password}"
}

ensure_volume() {
  container volume inspect "$1" >/dev/null 2>&1 || container volume create -s "$2" "$1" >/dev/null
}

# Deletes a volume unless it doesn't exist. `volume delete` fails the same way
# for a missing volume as for any other reason, so ask `volume inspect`.
delete_volume() {
  local err
  if ! err="$(container volume inspect "$1" 2>&1 >/dev/null)"; then
    case "$err" in
      *"volume not found"*) return 0 ;;
      *) die "can't inspect volume $1: $err" ;;
    esac
  fi
  container volume delete "$1" >/dev/null || die "couldn't delete volume $1"
}

cmd_image() {
  require_system
  container build -c 4 -m 4G -t "$IMAGE" -f "$here/Dockerfile" "$here"
}

cmd_up() {
  require_system
  local image
  image="$(current_image)" || die "no $IMAGE image: run \`$0 image\`"
  if exists; then
    require_source
    if [ "$(container_image)" != "$image" ]; then
      # A container is cloned from its image when created, so a rebuilt image
      # only reaches a new one. Safe: the state is all in the volumes.
      echo "$IMAGE was rebuilt since the container was created: recreating it" \
        "(volumes kept; a running app is stopped)"
      cmd_down
    elif running; then
      echo "already running"
    else
      container start "$NAME" >/dev/null
    fi
  fi
  if ! exists; then
    ensure_volume "$VOL_WORK" 80G
    ensure_volume "$VOL_HOME" 4G
    # The checkout goes in read-only; `sync` copies it to the work volume, so
    # nothing the build writes (node_modules, target/, gen/schemas) lands on
    # the host. noVNC is published on loopback (but see README: Isolation).
    # --init: a real PID 1 reaps the WebKit processes each app launch leaves.
    container run -d --init --progress none --name "$NAME" -c "$CPUS" -m "$MEMORY" \
      --mount "type=bind,source=$SRC,target=/host,readonly" \
      -v "$VOL_WORK:/work" -v "$VOL_HOME:/home/quark" \
      -p 127.0.0.1:6080:6080 \
      "$IMAGE" >/dev/null
  fi
  # session.sh marks itself ready once its services are; the marker can't be
  # a leftover, because entrypoint.sh clears /run/e2e on every start.
  local ok=
  for _ in $(seq 60); do
    running || die "the container stopped while starting; see: container logs $NAME"
    if cx test -e /run/e2e/ready 2>/dev/null && cx node /opt/e2e/wd.mjs status >/dev/null 2>&1; then
      ok=1
      break
    fi
    sleep 0.5
  done
  [ -n "$ok" ] || die "harness didn't come up; see: container logs $NAME"
  echo "source: $(mounted_src)"
  echo "watch:  $(novnc_url)"
}

cmd_sync() {
  require_running
  require_source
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
  if ! exists; then
    echo "not created"
    return
  fi
  local mounted image
  mounted="$(mounted_src)" || die "can't read the container's /host mount"
  if running; then echo "running"; else echo "stopped"; fi
  echo "source: $mounted"
  [ "$mounted" = "$SRC" ] \
    || echo "        not this checkout ($SRC): \`up\`, \`sync\` and \`build\` refuse"
  image="$(current_image)" || image=
  if [ -z "$image" ]; then
    echo "image:  no $IMAGE image"
  elif [ "$(container_image)" != "$image" ]; then
    echo "image:  rebuilt since the container was created; \`up\` recreates it"
  fi
  running || return 0
  echo "watch:  $(novnc_url)"
  cx node /opt/e2e/wd.mjs status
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
  delete_volume "$VOL_HOME"
  if [ "${1:-}" = "--all" ]; then
    delete_volume "$VOL_WORK"
  fi
}

cmd="${1:-}"
[ -n "$cmd" ] && shift || true
case "$cmd" in
  image | up | sync | build | wd | shot | logs | shell | status | down | reset) "cmd_$cmd" "$@" ;;
  # The header comment, up to the first line that isn't one.
  *) awk 'NR > 1 && !/^#/ { exit } NR > 1 { sub(/^# ?/, ""); print }' "$0"; exit 2 ;;
esac
