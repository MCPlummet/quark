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

Open <http://localhost:6080/vnc.html?autoconnect=1&resize=remote> to see the
window. On a fresh home volume the app shows its login screen: sign in there
yourself, with a test account. The session is kept in the container's keyring
and survives restarts until `reset`.

Then drive it:

```bash
scripts/e2e/quark-e2e.sh wd keys '{Esc}gg'           # vim-style input to the focused element
scripts/e2e/quark-e2e.sh wd js 'document.title'      # any JS in the page; `await` works
scripts/e2e/quark-e2e.sh wd js "return await window.__TAURI_INTERNALS__.invoke('get_rooms')"
scripts/e2e/quark-e2e.sh shot /tmp/quark.png         # window screenshot
scripts/e2e/quark-e2e.sh logs -f                     # the app's stdout/stderr
scripts/e2e/quark-e2e.sh wd stop                     # quits the app
```

After changing code: `build`, then `wd stop` and `wd start`.

## Testing another checkout

`QUARK_E2E_SRC` picks the checkout to build, for instance a worktree of the
branch under test:

```bash
scripts/e2e/quark-e2e.sh down
QUARK_E2E_SRC=~/src/quark-feature scripts/e2e/quark-e2e.sh up
```

The source is fixed when the container is created, hence the `down` first.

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
- **Network:** the container reaches the network like any other app. It
  publishes only noVNC, bound to `127.0.0.1:6080`, with no VNC password.
  WebDriver isn't published at all: `wd` runs inside the container.
- **Resources:** each `container` container is its own lightweight VM, given
  `QUARK_E2E_CPUS` (default 8) and `QUARK_E2E_MEMORY` (default 8G). A cold
  build of matrix-sdk needs most of that memory.

## Commands

`scripts/e2e/quark-e2e.sh` with no arguments lists them. Inside the container,
`shell` opens bash as the app user. Logs live in `/work/logs`: `app`,
`tauri-driver`, `xvnc`, `novnc` and `openbox`.

## Keeping it current

The Dockerfile's first package list mirrors the Linux dependencies CI installs
in `.github/workflows/ci.yml`. Change both together.
