# Quark as a Nix package. Consumed by flake.nix (packages.<system>.quark and
# overlays.default) via callPackage; buildable standalone with
# `nix build .#quark`.
#
# Build shape: rustPlatform.buildRustPackage + nixpkgs' cargo-tauri.hook. The
# frontend is built by tauri's beforeBuildCommand (`pnpm build`) against an
# offline pnpm store prepared by pnpmConfigHook. Per platform:
#
# - Linux: the hook runs `cargo tauri build --bundles deb` and its install
#   phase copies the deb staging tree — usr/bin/quark, the generated .desktop
#   file and hicolor icons — into $out. The webview is WebKitGTK, so the GTK/
#   GStreamer dependency set below and the wrapper env plumbing are Linux-only.
# - Darwin: the hook runs `cargo tauri build --bundles app` and installs the
#   .app into $out/Applications (nix-darwin links that into /Applications/Nix
#   Apps for systemPackages). The webview is the system WKWebView and the
#   keyring backend is Security.framework — both come from the stdenv Apple
#   SDK, so no GTK-side inputs and no wrapper are needed.
{
  lib,
  stdenv,
  rustPlatform,
  cargo-tauri,
  fetchPnpmDeps,
  nodejs_22,
  pnpm_10,
  # nixpkgs 26.05 holds pnpm_10 at 10.34.0 as a compatibility pin marked
  # insecure (later 10.x tightened tarball integrity checks); the patched 10.x
  # line is pnpm_10_latest. callPackage only passes a defaulted argument when
  # the attribute exists, so older nixpkgs without it fall back to pnpm_10.
  # The deps hash below reproduces under both (#164). To pin a different
  # pnpm via .override, override pnpm_10_latest: where it exists, an override
  # of pnpm_10 alone no longer reaches this package.
  pnpm_10_latest ? pnpm_10,
  pnpmConfigHook,
  pkg-config,
  wrapGAppsHook3,
  makeWrapper,
  desktop-file-utils,
  jq,
  moreutils,
  glib-networking,
  gsettings-desktop-schemas,
  gst_all_1,
  gtk3,
  librsvg,
  openssl,
  sqlcipher,
  dbus,
  webkitgtk_4_1,
  xdg-utils,
  # Build in the Web Inspector, off until Settings → General → Debug turns it
  # on (the crate's `devtools` feature; DESIGN.md → Debugging). For a machine
  # you debug on: `quark.override { withDevtools = true; }`.
  withDevtools ? false,
}:

let
  manifest = lib.importJSON ../package.json;
  # productName decides the .app bundle and its main binary name on darwin.
  tauriConf = lib.importJSON ../src-tauri/tauri.conf.json;

  # Same workaround as flatpak/quark-launch.sh: WebKitGTK's DMABuf/GBM
  # renderer fails on the NVIDIA proprietary driver under Wayland, but
  # AMD/Intel should keep hardware acceleration — so gate the env var on the
  # active GPU instead of setting it unconditionally, and let an explicit
  # user value win.
  nvidiaDmabufWorkaround = ''
    if [ -z "''${WEBKIT_DISABLE_DMABUF_RENDERER+x}" ] && grep -qsi nvidia /sys/class/drm/*/device/uevent 2>/dev/null; then
      export WEBKIT_DISABLE_DMABUF_RENDERER=1
    fi
  '';

  # SQLCipher for rusqlite and matrix-sdk-sqlite, which Cargo unifies into one
  # libsqlite3-sys (see the rusqlite comment in src-tauri/Cargo.toml). Linked from
  # nixpkgs instead of the copy `bundled-sqlcipher` would compile, so it gets
  # nixpkgs' SQLite and SQLCipher security fixes.
  #
  # The bundled build compiles with SQLITE_DEFAULT_FOREIGN_KEYS=1 and nixpkgs'
  # does not; this keeps the two alike. matrix-sdk-sqlite 0.9 depended on that
  # default (it turned foreign keys on only for its v3 event-cache migration).
  # 0.20 runs `PRAGMA foreign_keys = ON` on every connection it hands out, so
  # the SDK no longer needs it; it stays so that nothing else Quark opens
  # behaves differently under Nix than in the release builds. The cost is a
  # local SQLCipher build instead of a binary-cache hit.
  sqlcipherWithForeignKeys = sqlcipher.overrideAttrs (old: {
    env = old.env // {
      NIX_CFLAGS_COMPILE = toString [
        old.env.NIX_CFLAGS_COMPILE
        "-DSQLITE_DEFAULT_FOREIGN_KEYS=1"
      ];
    };
  });
in
rustPlatform.buildRustPackage (finalAttrs: {
  pname = "quark";
  version = manifest.version;

  # Only what the build reads — README/docs/spec churn doesn't rebuild the app.
  # src-tauri/ is taken whole (Cargo.*, tauri.conf.json, icons, capabilities,
  # build.rs); target/ is untracked so the flake source never contains it.
  src = lib.fileset.toSource {
    root = ../.;
    fileset = lib.fileset.unions [
      ../index.html
      ../package.json
      ../pnpm-lock.yaml
      ../pnpm-workspace.yaml
      ../tsconfig.json
      ../vite.config.ts
      ../src
      ../src-tauri
    ];
  };

  cargoLock.lockFile = ../src-tauri/Cargo.lock;
  cargoRoot = "src-tauri";
  buildFeatures = lib.optionals withDevtools [ "devtools" ];
  buildAndTestSubdir = finalAttrs.cargoRoot;

  pnpmDeps = fetchPnpmDeps {
    inherit (finalAttrs) pname version;
    # The fetcher only reads the manifest + lockfile + settings; narrowing its
    # src keeps unrelated source changes from re-running the (networked) fetch.
    # pnpm-workspace.yaml is listed so the fetch runs under the repo's pnpm
    # settings. Today it fetches the same store with or without the file. The
    # build needs its own copy (in `src` above) because the offline install
    # runs with --frozen-lockfile, which checks the settings the lockfile
    # records (overrides, patches, …) against the workspace file: fetch and
    # build must see the same one. That install also passes --ignore-scripts,
    # so esbuild's postinstall (`allowBuilds`) never runs in the Nix build.
    src = lib.fileset.toSource {
      root = ../.;
      fileset = lib.fileset.unions [
        ../package.json
        ../pnpm-lock.yaml
        ../pnpm-workspace.yaml
      ];
    };
    pnpm = pnpm_10_latest;
    fetcherVersion = 3;
    # Must be regenerated whenever pnpm-lock.yaml changes, or the flake breaks
    # for everyone installing it. .github/workflows/nix.yml gates exactly that
    # and prints the correct hash in its job summary, so a contributor without
    # Nix can fix it by copying a string. Locally: set to lib.fakeHash, rebuild,
    # copy the "got:" hash from the mismatch error.
    hash = "sha256-YgaQP+OY189pERY0OGMfJIPj//+p42DMdye8LRXTCEU=";
  };

  nativeBuildInputs = [
    cargo-tauri.hook
    nodejs_22
    pnpm_10_latest
    pnpmConfigHook
    pkg-config
    jq
    moreutils
  ]
  ++ lib.optionals stdenv.hostPlatform.isLinux [
    wrapGAppsHook3
    makeWrapper # shell wrapper (wrapProgramShell) — supports --run, see postFixup
    desktop-file-utils
  ];

  buildInputs = [
    openssl # native-tls for matrix-sdk/reqwest
    sqlcipherWithForeignKeys # rusqlite + matrix-sdk-sqlite; see its definition
  ]
  ++ lib.optionals stdenv.hostPlatform.isLinux ([
    gtk3
    webkitgtk_4_1
    glib-networking # TLS GIO module for the webview
    gsettings-desktop-schemas # GTK file chooser aborts without schemas
    dbus # keyring's Secret Service backend
    librsvg
  ]
  # Inline media playback in WebKitGTK (same set as the dev shell): VP8/VP9,
  # Matroska demuxing, H.264/AAC via FFmpeg. wrapGAppsHook3 forwards the
  # resulting GST_PLUGIN_SYSTEM_PATH_1_0 into the wrapper.
  ++ (with gst_all_1; [
    gstreamer
    gst-plugins-base
    gst-plugins-good
    gst-plugins-bad
    gst-libav
  ]));

  # A Nix-installed app can't self-update (read-only store), and updater
  # artifacts would want the signing key at bundle time.
  postPatch = ''
    jq '.bundle.createUpdaterArtifacts = false' src-tauri/tauri.conf.json \
      | sponge src-tauri/tauri.conf.json
  '';

  env.OPENSSL_NO_VENDOR = 1;
  # Link sqlcipherWithForeignKeys above through pkg-config, not the copy
  # `bundled-sqlcipher` compiles. nixpkgs 26.11's cargo setup hook exports it
  # too; setting it here makes older nixpkgs link the same way.
  env.LIBSQLITE3_SYS_USE_PKG_CONFIG = 1;

  # matrix-sdk 0.20 brings in aws-lc-sys 0.47 (rustls' crypto provider), and
  # nixpkgs 26.11's cargo setup hook exports AWS_LC_SYS_USE_SYSTEM=1. With that
  # set, aws-lc-sys stops the build unless it finds a system AWS-LC, and the
  # only libcrypto here is OpenSSL's. Build it from source instead, as every
  # other Quark build does: its cc build covers x86_64 and aarch64 Linux with
  # pre-generated bindings, so it needs no cmake or bindgen. The hook exports
  # its variable in preConfigure, after `env`, so this has to come later.
  preBuild = ''
    export AWS_LC_SYS_USE_SYSTEM=0
  '';

  # CI gates `pnpm test` + `cargo test` already; the sandbox lacks the D-Bus
  # session some backend tests expect.
  doCheck = false;

  # Linux: Tauri's generated .desktop entry is bare — align it with the curated
  # one shipped for flatpak (flatpak/tel.quark.app.desktop).
  # Darwin: the hook installed the .app; add a bin/ symlink so `quark` works
  # from a shell and meta.mainProgram resolves.
  postInstall =
    lib.optionalString stdenv.hostPlatform.isLinux ''
      desktop-file-edit \
        --set-comment="A terminal-aesthetic Matrix client" \
        --set-key=Categories --set-value="Network;InstantMessaging;Chat;" \
        --set-key=Keywords --set-value="matrix;chat;messaging;im;" \
        --set-key=StartupWMClass --set-value=quark \
        --set-key=SingleMainWindow --set-value=true \
        $out/share/applications/*.desktop
    ''
    + lib.optionalString stdenv.hostPlatform.isDarwin ''
      mkdir -p $out/bin
      mainBinaries=("$out"/Applications/*.app/Contents/MacOS/${tauriConf.productName})
      if [ ''${#mainBinaries[@]} -ne 1 ]; then
        echo "expected exactly one .app main binary, found ''${#mainBinaries[@]}" >&2
        exit 1
      fi
      ln -s "''${mainBinaries[0]}" "$out/bin/quark"

      # The Linux build declares the install read-only via the wrapper's
      # QUARK_IMMUTABLE_INSTALL; there is no wrapper here, and a Finder or Dock
      # launch would not see an env var anyway. nix-darwin also rsyncs the
      # bundle out of the store into /Applications/Nix Apps, so updater.rs's
      # /nix/store path check does not survive either. Mark the bundle instead
      # — see IMMUTABLE_MARKER in src-tauri/src/updater.rs.
      touch "$(dirname "''${mainBinaries[0]}")/.quark-immutable"
    '';

  # wrapGAppsHook3 wraps with makeBinaryWrapper, which can't run the
  # conditional NVIDIA snippet (`--run` is shell-wrapper-only). So let the
  # hook only collect gappsWrapperArgs (GIO modules, gsettings schemas,
  # GST_PLUGIN_SYSTEM_PATH_1_0, tauri's asset:// gst plugin) and apply them
  # ourselves with the shell wrapper.
  dontWrapGApps = true;

  postFixup = lib.optionalString stdenv.hostPlatform.isLinux ''
    wrapProgramShell $out/bin/quark \
      "''${gappsWrapperArgs[@]}" \
      --prefix PATH : ${lib.makeBinPath [ xdg-utils ]} \
      --set QUARK_IMMUTABLE_INSTALL 1 \
      --run ${lib.escapeShellArg nvidiaDmabufWorkaround}
  '';

  meta = {
    description = manifest.description;
    homepage = manifest.homepage;
    license = lib.licenses.agpl3Plus;
    mainProgram = "quark";
    platforms = lib.platforms.linux ++ lib.platforms.darwin;
  };
})
