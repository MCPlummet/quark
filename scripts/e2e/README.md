# Linux e2e container

Runs the real Quark debug build — Rust backend, matrix-sdk, WebKitGTK window —
in a Debian container on a virtual display, so it can be driven over WebDriver
(`tauri-driver`) by a script or an agent, and watched or taken over through
noVNC. Everything goes through the real backend: unlike `pnpm dev` in a
browser, there is no mock IPC anywhere.

It covers the shared Rust backend and frontend on Linux. macOS- and iOS-only
code (Keychain, the notification service extension, APNs) still needs those
platforms.

## Requirements

Apple's [`container`](https://github.com/apple/container) on an Apple-silicon
Mac, with its services started (`container system start`). The image is plain
OCI, so Docker or Podman can build it too, but `quark-e2e.sh` speaks
`container`'s CLI.

## Quick start

```bash
scripts/e2e/quark-e2e.sh image     # once, and after changing anything in scripts/e2e/
scripts/e2e/quark-e2e.sh up
scripts/e2e/quark-e2e.sh build     # first build is a cold Rust build: several minutes
scripts/e2e/quark-e2e.sh wd start  # launches the app
```

Open the `watch:` link that `up` prints (`status` prints it again) to see the
window in noVNC. It carries the VNC password, so it connects straight away. On
a fresh home volume the app shows its login screen: sign in there yourself,
with a test account. The session is kept in the container's keyring and
survives restarts until `reset`.

`up` also brings an existing container in line with a rebuilt image: if
`quark-e2e:latest` has changed since the container was created, `up` deletes
the container and creates a new one, stopping the app if it's running. Nothing
is lost, because all the state lives in the volumes.

Then drive it:

```bash
scripts/e2e/quark-e2e.sh wd keys '{Esc}gg'           # vim-style input to the focused element
scripts/e2e/quark-e2e.sh wd js 'document.title'      # an expression: prints its value
scripts/e2e/quark-e2e.sh wd js "await window.__TAURI_INTERNALS__.invoke('get_rooms')"
scripts/e2e/quark-e2e.sh wd js 'const n = 2; return n * 21'   # statements: say what to `return`
scripts/e2e/quark-e2e.sh wd wait .room-list__item 30s # until a selector matches
scripts/e2e/quark-e2e.sh shot /tmp/quark.png         # window screenshot
scripts/e2e/quark-e2e.sh logs -f                     # the app's stdout/stderr
scripts/e2e/quark-e2e.sh wd stop                     # quits the app
```

After changing code: `build`, then `wd stop` and `wd start`.

## Testing another checkout

`QUARK_E2E_SRC` picks the checkout to build, for instance a worktree of the
branch under test. Without it, the checkout is the one the script itself is in.

The checkout is mounted when the container is created and can't change after.
`up`, `sync` and `build` check the container's mount against the checkout they
were asked for, and refuse if the two differ, so a container never silently
builds a checkout other than the one you meant. `status` shows the mounted
one. To switch:

```bash
scripts/e2e/quark-e2e.sh down
QUARK_E2E_SRC=~/src/quark-feature scripts/e2e/quark-e2e.sh up
```

Every checkout shares the signed-in state in the home volume. A build on an
older matrix-sdk than the one that last opened the store can't use it, and the
session is lost: you have to sign in again.

## Isolation

- **Source:** mounted read-only at `/host`. `sync` copies it into the
  container, so nothing the build writes (`node_modules`, `target/`,
  `gen/schemas`) reaches the host checkout.
- **State:** two named volumes.
  - `quark-e2e-home` holds the keyring, Quark's config and data: the signed-in
    state. `reset` deletes it.
  - `quark-e2e-work` holds the synced source and the build caches. `reset --all`
    deletes it too.
- **Host keychain and data:** never touched. The container has its own keyring.
  Its password is the fixed string `quark-e2e`, which protects nothing beyond
  the volume itself.
- **Network:** the container reaches the network like any other app.
  - noVNC (websockify) listens on every interface in the container. `up`
    publishes it on `127.0.0.1:6080` only, but the container also has its own
    address on `container`'s default network (192.168.64.x; see
    `container list`). The host and every other container on that network
    can reach noVNC there too.
  - VNC therefore asks for a password: a random one, generated into the home
    volume on first start. The `watch:` link carries it in its `#` fragment,
    so it never reaches a server log.
  - WebDriver can't be reached from outside the container at all: tauri-driver
    listens on `127.0.0.1`, and `wd` runs inside.
- **Resources:** each `container` container is its own lightweight VM, given
  `QUARK_E2E_CPUS` (default 8) and `QUARK_E2E_MEMORY` (default 8G). A cold
  build of matrix-sdk needs most of that memory.

## Commands

`scripts/e2e/quark-e2e.sh` with no arguments lists them. Inside the container,
`shell` opens bash as the app user. Logs live in `/work/logs`: `app`,
`tauri-driver`, `xvnc`, `novnc`, `openbox`, `dbus` and `keyring`.

The harness services are children of one supervising script. If any of them
exits, the container stops (`container logs quark-e2e` says which service it
was), so a broken harness can't pass for a broken app; `up` starts it again.

## Keeping it current

The Dockerfile's first package list mirrors the Linux dependencies CI installs
in `.github/workflows/ci.yml`. Change both together.
