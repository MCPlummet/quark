# Linux end-to-end harness: the real Quark debug build (Rust backend +
# WebKitGTK window) on a virtual display, driven over WebDriver by
# tauri-driver, with noVNC to watch or take over. See README.md beside this
# file; `quark-e2e.sh` is the only thing that should need to build or run it.
#
# Built for Apple's `container`, but it's a plain OCI image: Docker, Podman and
# OrbStack build it unchanged.

FROM debian:trixie-slim

ARG NODE_MAJOR=24

ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8

# Build dependencies: the same set CI installs for `cargo test`
# (.github/workflows/ci.yml, "Install Linux system dependencies") — keep the
# two in step. cmake is extra, for aws-lc-sys (rustls' crypto under
# matrix-sdk 0.20) should its build fall back to the cmake path.
RUN apt-get update && apt-get install -y --no-install-recommends \
        libwebkit2gtk-4.1-dev \
        libgtk-3-dev \
        libglib2.0-dev \
        libjavascriptcoregtk-4.1-dev \
        libsoup-3.0-dev \
        librsvg2-dev \
        patchelf \
        libxdo-dev \
        libayatana-appindicator3-dev \
        libssl-dev \
        libsqlite3-dev \
        build-essential \
        pkg-config \
        file \
        xdg-utils \
        cmake \
        ca-certificates curl git rsync xz-utils procps \
    && rm -rf /var/lib/apt/lists/*

# Harness: a VNC X server (the virtual display, viewable through noVNC) and
# vncpasswd for its password file, a small window manager so GTK focus
# behaves, WebKit's WebDriver, a private session bus with gnome-keyring as the
# Secret Service the `keyring` crate stores the Matrix session in, and fonts
# so text and emoji render.
RUN apt-get update && apt-get install -y --no-install-recommends \
        tigervnc-standalone-server tigervnc-tools \
        openbox \
        novnc websockify \
        webkit2gtk-driver \
        dbus dbus-x11 \
        gnome-keyring libsecret-tools \
        fonts-dejavu-core fonts-noto-color-emoji \
    && rm -rf /var/lib/apt/lists/*

RUN useradd --create-home --uid 1000 --shell /bin/bash quark \
    && install -d -o quark -g quark /opt/rust /work

# Node from nodejs.org, checked against the release's SHASUMS256.txt. Debian's
# nodejs lags (20.x in trixie), and the pnpm that package.json's
# "packageManager" pins is fetched by corepack at first use.
RUN set -eux; \
    case "$(dpkg --print-architecture)" in \
        arm64) arch=arm64 ;; amd64) arch=x64 ;; \
        *) echo "unsupported architecture" >&2; exit 1 ;; \
    esac; \
    base="https://nodejs.org/dist/latest-v${NODE_MAJOR}.x"; \
    cd /tmp; \
    curl -fsSLO "$base/SHASUMS256.txt"; \
    file="$(grep -o "node-v[0-9.]*-linux-${arch}\.tar\.xz" SHASUMS256.txt | head -n1)"; \
    curl -fsSLO "$base/$file"; \
    grep " $file\$" SHASUMS256.txt | sha256sum -c -; \
    tar -xJf "$file" -C /usr/local --strip-components=1 --no-same-owner; \
    rm -f "$file" SHASUMS256.txt; \
    npm install -g corepack; \
    corepack enable

# Rust (stable) and tauri-driver, owned by the unprivileged user. At runtime
# CARGO_HOME moves to the work volume so the crate cache survives a rebuilt
# image; the toolchain and installed binaries stay here.
USER quark
ENV RUSTUP_HOME=/opt/rust/rustup \
    PATH=/opt/rust/cargo/bin:$PATH
RUN curl -fsSL https://sh.rustup.rs \
      | CARGO_HOME=/opt/rust/cargo sh -s -- -y --no-modify-path --profile minimal --default-toolchain stable \
    && CARGO_HOME=/opt/rust/cargo cargo install tauri-driver --locked \
    && rm -rf /opt/rust/cargo/registry /opt/rust/cargo/git
USER root

COPY entrypoint.sh session.sh quark-app wd.mjs /opt/e2e/
RUN chmod 0755 /opt/e2e/entrypoint.sh /opt/e2e/session.sh /opt/e2e/quark-app

# Fixed paths so every `container exec` shell sees the same display, bus and
# caches as the session that launched the app.
ENV HOME=/home/quark \
    CARGO_HOME=/work/.cargo \
    COREPACK_HOME=/work/.corepack \
    npm_config_store_dir=/work/.pnpm-store \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    DISPLAY=:99 \
    XDG_RUNTIME_DIR=/run/e2e/xdg \
    DBUS_SESSION_BUS_ADDRESS=unix:path=/run/e2e/bus \
    E2E_LOGS=/work/logs \
    QUARK_BIN=/work/src/src-tauri/target/debug/quark \
    NO_AT_BRIDGE=1 \
    WEBKIT_DISABLE_DMABUF_RENDERER=1 \
    LIBGL_ALWAYS_SOFTWARE=1

# noVNC (password-protected; see session.sh). WebDriver (tauri-driver, 4444)
# listens on 127.0.0.1 only: wd.mjs runs in here too.
EXPOSE 6080

ENTRYPOINT ["/opt/e2e/entrypoint.sh"]
