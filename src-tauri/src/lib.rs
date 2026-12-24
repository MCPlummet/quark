// matrix-sdk 0.20 sends through reqwest 0.13, whose response future is nested
// several tower layers deep (retry, redirect, decompression). Proving the sync
// loop's future `Send` for `tokio::spawn` walks that whole type and overflows
// the default limit of 128.
#![recursion_limit = "256"]

pub mod apns;
pub mod browsers;
pub mod child_env;
pub mod clipboard_files;
pub mod commands;
pub mod config;
#[cfg(target_os = "linux")]
pub mod desktop_open;
pub mod devtools;
pub mod events;
pub mod gif;
#[cfg(not(target_os = "android"))]
pub mod ios_keychain;
pub mod local_files;
pub mod matrix;
pub mod media_cache;
pub mod media_save;
pub mod media_server;
pub mod net_guard;
pub mod notifications;
pub mod notify;
pub mod push;
pub mod push_jni;
pub mod push_wake;
pub mod search_index;
pub mod secrets;
pub mod unifiedpush;
pub mod updater;

use matrix::client::{MatrixState, PaginationLock, SearchState, SyncState, TimelineTokens};
use media_cache::MediaCache;
use std::sync::{Arc, Mutex};
use tauri::Manager;

/// Tauri managed state for the media cache.
pub struct CacheState(pub Arc<MediaCache>);

/// Tauri managed state for the loopback media-streaming server used by inline
/// video. `None` if the server failed to bind; callers then fall back to the
/// external player.
pub struct MediaServerState(pub Option<Arc<media_server::MediaServer>>);

/// Resolved on-disk locations. Populated in `.setup()` so the values come from
/// Tauri's per-platform path resolver — important on Android where the
/// `directories` crate doesn't return a writable path.
pub struct Paths {
    pub config_dir: std::path::PathBuf,
}

/// Whether any DRM device is bound to the NVIDIA driver.
#[cfg(target_os = "linux")]
fn has_nvidia_gpu() -> bool {
    let Ok(entries) = std::fs::read_dir("/sys/class/drm") else { return false };
    entries.flatten().any(|e| {
        std::fs::read_to_string(e.path().join("device/uevent"))
            .is_ok_and(|uevent| uevent.to_ascii_lowercase().contains("nvidia"))
    })
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // WebKitGTK rendering and video-playback workarounds. Must be set before
    // WebKit/GTK initialises, while the process is still single-threaded — so
    // this is the first thing we do. Harmless on non-Linux targets (cfg guard).
    #[cfg(target_os = "linux")]
    {
        // WebKit's DMA-BUF renderer fails on the NVIDIA proprietary driver, so
        // disable it there (same check as nix/package.nix and the flatpak
        // launcher). Everywhere else keep it: the fallback rasterises every
        // frame in software on the web process's main thread, which makes
        // scrolling and typing lag. An explicit value always wins.
        if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() && has_nvidia_gpu() {
            child_env::set_for_quark("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
        }
        // Hardware video decoders (VA-API / NVDEC) in WebKit's GStreamer pipeline
        // corrupt frames on seek/replay; derank them to NONE so the reliable
        // software decoders (avdec_*, from gst-libav) handle playback instead.
        child_env::set_for_quark(
            "GST_PLUGIN_FEATURE_RANK",
            "vah264dec:NONE,vah265dec:NONE,vavp8dec:NONE,vavp9dec:NONE,vaav1dec:NONE,vaapih264dec:NONE,vaapih265dec:NONE,vaapivp8dec:NONE,vaapivp9dec:NONE,nvh264dec:NONE,nvh265dec:NONE,nvvp8dec:NONE,nvvp9dec:NONE,nvav1dec:NONE",
        );
    }

    // Android discards stdout, so the ordinary fmt subscriber logs into the void
    // there — the app has effectively had no logs on a device. Route them to
    // logcat instead; everywhere else stdout is what you want.
    #[cfg(target_os = "android")]
    push_jni::init_logging();
    #[cfg(not(target_os = "android"))]
    let _ = tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::from_default_env()
                .add_directive("quark=debug".parse().unwrap())
                // The SDK's own verification decisions (request dropped for an
                // unknown device, "cancelling both requests", start-collision
                // resolution) — silent otherwise, and only logged while a
                // verification is running.
                .add_directive("matrix_sdk_crypto::verification=info".parse().unwrap()),
        )
        .try_init();

    // Record the moment of app launch so the message event handler can
    // suppress OS notifications for messages that predate startup (catch-up
    // sync would otherwise fire a notification for every unread message).
    events::init_startup_time();

    // Configs and the media cache are populated inside `.setup()` once the
    // AppHandle's path resolver is available (needed for Android, where
    // `directories::ProjectDirs` returns None). Until then the managed state
    // holds defaults; the setup callback swaps in the persisted values.
    let initial_cache = Arc::new(
        MediaCache::with_dir(
            std::env::temp_dir().join("quark_media_cache"),
            config::app_config::AppConfig::default().media.cache_size_mb,
        )
        .expect("Could not create initial media cache"),
    );
    initial_cache.spawn_flusher();

    // Loopback HTTP server that streams decrypted media to inline <video> with
    // Range support (seekable, low memory), serving the temp dir that
    // `write_media_to_temp` writes to. Linux/WebKitGTK can't feed the asset
    // protocol to <video> at all, and Android's WebView only serves the first
    // range of an asset-protocol response (#130); macOS/Windows/iOS stream via
    // the asset protocol, so we don't bind an unused socket there. Every request
    // must carry the server's random token, which matters on Android, where
    // other apps share the loopback interface. If it can't bind, video falls
    // back to the external player.
    let media_server = if cfg!(any(target_os = "linux", target_os = "android")) {
        media_server::MediaServer::start(std::env::temp_dir())
            .map_err(|e| tracing::warn!("media server failed to start: {e}"))
            .ok()
    } else {
        None
    };

    let builder = tauri::Builder::default();

    // Desktop: enforce a single running instance — a second launch would open
    // another window whose process contends for the same matrix-sdk SQLite
    // store (#35). Must be the first plugin registered so it runs before any
    // other init; a re-launch just surfaces the existing window.
    #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
        }
    }));

    let builder = builder
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_notification::init());

    // Android: register the app-local Kotlin plugins driving UnifiedPush
    // distributor selection (unifiedpush.rs) and saving media to the gallery or
    // through the system file picker (media_save.rs).
    #[cfg(target_os = "android")]
    let builder = builder.plugin(unifiedpush::init()).plugin(media_save::init());

    // Desktop auto-updater (AppImage / macOS .app / Windows NSIS). Endpoints are
    // set per-channel at runtime in updater.rs; the config endpoint is a fallback.
    #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
    let builder = builder.plugin(tauri_plugin_updater::Builder::new().build());

    builder
        .manage(MatrixState(Mutex::new(None)))
        .manage(SyncState {
            handle: Mutex::new(None),
            handlers_registered: Mutex::new(false),
        })
        .manage(SearchState::default())
        .manage(search_index::SearchIndexState::default())
        .manage(PaginationLock::default())
        .manage(TimelineTokens::default())
        .manage(CacheState(initial_cache))
        .manage(MediaServerState(media_server))
        .manage(Mutex::new(config::app_config::AppConfig::default()))
        .manage(Mutex::new(notifications::NotificationConfig::default()))
        .manage(matrix::rooms::RecencyState::default())
        .manage(matrix::verification::VerificationFlows::default())
        .manage(matrix::rooms::LastEventCache::default())
        .manage(notify::NotificationRegistry::default())
        .manage(updater::UpdaterState::default())
        .manage(local_files::DroppedFiles::default())
        // Recorded here, from the drop itself, so `read_dropped_file` reads
        // only what the user actually dropped.
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) = event {
                window.state::<local_files::DroppedFiles>().record(paths);
            }
        })
        .invoke_handler(tauri::generate_handler![
            // Auth
            commands::login,
            commands::logout,
            commands::restore_session,
            commands::clear_session,
            commands::start_sync,
            // Rooms
            commands::get_rooms,
            commands::get_room_views,
            commands::fetch_room_views,
            commands::set_room_views,
            commands::set_room_tag,
            commands::find_dm_room,
            commands::get_room_members,
            commands::join_room,
            commands::leave_room,
            commands::create_room,
            commands::get_invites,
            commands::accept_invite,
            commands::decline_invite,
            commands::get_room_nickname,
            commands::set_room_nickname,
            commands::mark_room_read,
            commands::set_typing,
            commands::get_room_receipts,
            commands::get_pinned_events,
            commands::search_room_directory,
            // Room settings
            commands::get_power_levels,
            commands::set_power_levels,
            commands::set_room_name,
            commands::set_room_topic,
            commands::set_room_join_rule,
            commands::set_room_history_visibility,
            commands::set_room_direct,
            // Debug viewer
            commands::get_room_state_events,
            commands::get_raw_event,
            // Timeline
            commands::get_timeline,
            commands::get_event_context,
            commands::get_event,
            commands::decrypt_events,
            commands::paginate_forward,
            commands::open_room_timeline,
            commands::load_older_timeline,
            commands::search_room_cache,
            commands::search_room_messages,
            commands::cancel_room_search,
            commands::get_room_scan_total,
            commands::get_message_revisions,
            commands::send_message,
            commands::edit_message,
            commands::redact_message,
            // Reactions
            commands::send_reaction,
            commands::get_reactions,
            // Emoji
            commands::get_emoji_packs,
            // Pack management (#12)
            commands::get_user_pack,
            commands::get_room_packs,
            commands::get_favorite_packs,
            commands::upload_pack_media,
            commands::add_pack_images,
            commands::rename_pack_image,
            commands::set_pack_image_usage,
            commands::set_pack_image_body,
            commands::remove_pack_image,
            commands::set_pack_meta,
            commands::create_room_pack,
            commands::delete_room_pack,
            commands::set_pack_favorite,
            // Stickers
            commands::get_sticker_packs,
            commands::send_sticker,
            // URL Preview
            commands::get_url_preview,
            // Media
            commands::download_media,
            commands::save_media_to_temp,
            commands::serve_media,
            commands::save_media_with_dialog,
            commands::save_media_to_photos,
            commands::get_platform,
            commands::open_media_externally,
            commands::upload_media,
            commands::send_pasted_image,
            commands::send_file,
            commands::send_video,
            commands::read_dropped_file,
            commands::read_clipboard_files,
            commands::get_cache_stats,
            commands::clear_media_cache,
            commands::set_cache_size_limit,
            commands::get_event_cache_size,
            commands::clear_event_cache,
            commands::get_event_cache_diagnostics,
            commands::get_room_cache_diagnostics,
            // Crypto
            commands::get_verification_status,
            commands::get_cross_signing_status,
            commands::bootstrap_cross_signing,
            commands::reset_cross_signing,
            commands::get_key_backup_status,
            commands::get_user_devices,
            commands::list_sessions,
            commands::rename_device,
            commands::delete_devices,
            commands::verification_prompt_target,
            commands::log_verification_prompt_choice,
            commands::start_sas_verification,
            commands::accept_verification_request,
            commands::accept_sas_verification,
            commands::confirm_sas_verification,
            commands::cancel_sas_verification,
            commands::get_sas_info,
            commands::get_verification_state,
            commands::pending_verification_requests,
            // Spaces
            commands::get_space_hierarchy,
            commands::get_space_children,
            commands::reorder_space_children,
            commands::add_space_child,
            commands::get_user_spaces,
            // Profile
            commands::get_own_profile,
            commands::set_display_name,
            commands::get_own_user_color,
            commands::set_own_user_color,
            commands::request_user_colors,
            commands::set_avatar,
            commands::get_home_data,
            commands::set_presence_status,
            commands::get_presence_status,
            // Member management
            commands::invite_user,
            commands::kick_user,
            commands::ban_user,
            commands::unban_user,
            // Threads
            commands::get_thread_roots,
            commands::get_thread_timeline,
            commands::send_thread_reply,
            // GIF
            commands::search_gifs,
            commands::send_gif,
            // App Config
            commands::get_app_config,
            commands::set_app_config,
            commands::get_devtools_support,
            commands::open_devtools,
            commands::set_user_color_override,
            commands::set_link_browser,
            // Updater
            commands::update_check,
            commands::update_install,
            commands::update_supported,
            // Config
            commands::load_theme,
            commands::list_custom_themes,
            commands::import_custom_theme,
            commands::custom_themes_dir,
            commands::parse_quarkrc,
            commands::load_quarkrc,
            // Notifications
            commands::get_notification_config,
            commands::set_notification_config,
            commands::mute_room,
            commands::unmute_room,
            commands::test_notification,
            commands::init_notification_channels,
            commands::clear_room_notifications,
            commands::take_pending_notification_action,
            commands::get_push_status,
            commands::get_account_mute,
            commands::set_account_mute,
            commands::set_push_enabled,
            commands::select_push_distributor,
            // Shell
            commands::open_external_url,
            commands::list_browsers,
        ])
        .setup(|app| {
            eprintln!("[quark] setup callback running...");

            // Resolve the platform's writable config dir.
            //
            // Desktop: keep using `directories::ProjectDirs` so the path
            // matches what every prior release used (~/.config/quark on
            // Linux, ~/Library/Application Support/quark on macOS,
            // %APPDATA%/quark on Windows). Switching to Tauri's resolver
            // on desktop would silently move every user's settings.
            //
            // Mobile (iOS/Android): the `directories` crate doesn't return
            // a usable path, so fall through to Tauri's per-platform
            // resolver. On Android that's /data/data/<id>/files; on iOS
            // it's the app sandbox's Library/Application Support.
            let config_dir = {
                #[cfg(any(target_os = "android", target_os = "ios"))]
                {
                    app.path()
                        .app_config_dir()
                        .unwrap_or_else(|_| std::env::temp_dir().join("quark"))
                }
                #[cfg(not(any(target_os = "android", target_os = "ios")))]
                {
                    directories::ProjectDirs::from("", "", "quark")
                        .map(|d| d.config_dir().to_path_buf())
                        .unwrap_or_else(|| std::env::temp_dir().join("quark"))
                }
            };
            tracing::info!("Config directory: {}", config_dir.display());

            // Now that we know the directory, load persisted configs and
            // replace the placeholder default values we stashed in managed
            // state at builder time.
            let mut loaded_app =
                config::app_config::load_app_config_from(&config::app_config::config_path_in(&config_dir));
            // `set browser=` is applied here, from the file on disk, and not with
            // the frontend's other `set` options: it names a program to run, so
            // the webview doesn't get to set it (see `commands::set_link_browser`).
            if let Some(browser) = std::fs::read_to_string(config_dir.join("quarkrc"))
                .ok()
                .and_then(|rc| config::quarkrc::parse_quarkrc(&rc).set_string("browser"))
            {
                loaded_app.links.browser = browser;
            }
            let loaded_notif = notifications::load_notification_config_from(&config_dir);
            if let Some(cfg_state) = app.try_state::<Mutex<config::app_config::AppConfig>>() {
                if let Ok(mut g) = cfg_state.lock() { *g = loaded_app.clone(); }
            }
            if let Some(notif_state) = app.try_state::<Mutex<notifications::NotificationConfig>>() {
                if let Ok(mut g) = notif_state.lock() { *g = loaded_notif; }
            }
            // The windows exist by now; a feature build offers the inspector only
            // if `[debug] devtools` says so.
            devtools::apply(app.handle(), loaded_app.debug.devtools);

            // Swap the media cache to the persistent data dir. Same desktop-
            // vs-mobile split as the config dir above so desktop users keep
            // their existing cache location (`<data>/quark/media_cache`).
            let cache_dir_opt: Option<std::path::PathBuf> = {
                #[cfg(any(target_os = "android", target_os = "ios"))]
                { app.path().app_data_dir().ok().map(|d| d.join("media_cache")) }
                #[cfg(not(any(target_os = "android", target_os = "ios")))]
                {
                    directories::ProjectDirs::from("", "", "quark")
                        .map(|d| d.data_dir().join("media_cache"))
                }
            };
            if let Some(cache_dir) = cache_dir_opt {
                let cache_size_mb = loaded_app.media.cache_size_mb;
                if let Ok(real_cache) = MediaCache::with_dir(cache_dir, cache_size_mb) {
                    // CacheState's field is an Arc, not Mutex<Arc>, so we have
                    // to swap by re-managing — Tauri allows re-managing the
                    // same type and the new value wins.
                    let real_cache = Arc::new(real_cache);
                    real_cache.spawn_flusher();
                    app.manage(CacheState(real_cache));
                }
            }

            app.manage(Paths { config_dir });

            // Other users' colors (#45), cached beside the session store so
            // a relaunch doesn't re-ask the homeserver for every sender.
            let colors_path = app.path().app_data_dir().ok().map(|d| d.join("user_colors.json"));
            app.manage(matrix::user_colors::UserColorState(Arc::new(
                matrix::user_colors::UserColorCache::new(colors_path),
            )));

            // Publish the handle for work that arrives from Kotlin rather than
            // from a command — a push has no AppHandle of its own, and needs
            // this one to reuse the app's Matrix client instead of opening a
            // second one over the same store.
            push_wake::set_app_handle(app.handle().clone());

            // Load persisted room-activity timestamps and start their
            // periodic flusher (flush() is a no-op while nothing changed).
            let recency_path: Option<std::path::PathBuf> = {
                #[cfg(any(target_os = "android", target_os = "ios"))]
                { app.path().app_data_dir().ok().map(|d| d.join("last_activity.json")) }
                #[cfg(not(any(target_os = "android", target_os = "ios")))]
                {
                    directories::ProjectDirs::from("", "", "quark")
                        .map(|d| d.data_dir().join("last_activity.json"))
                }
            };
            if let Some(path) = recency_path {
                app.state::<matrix::rooms::RecencyState>().init(path);
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    loop {
                        tokio::time::sleep(std::time::Duration::from_secs(30)).await;
                        if let Some(recency) = handle.try_state::<matrix::rooms::RecencyState>() {
                            if let Err(e) = recency.flush() {
                                tracing::warn!("recency flush failed: {e}");
                            }
                        }
                    }
                });
            }

            // Allow the asset protocol to read the temp dir, where decrypted
            // media is written for inline <video> streaming (the frontend turns
            // these paths into asset URLs via `convertFileSrc`). The static
            // `assetProtocol.scope` in tauri.conf.json covers `$TEMP`; this also
            // registers the resolved $TMPDIR in case it differs from Tauri's
            // `$TEMP` expansion. recursive=false → the dir's direct files only.
            if let Err(e) = app
                .asset_protocol_scope()
                .allow_directory(std::env::temp_dir(), false)
            {
                tracing::warn!("Failed to allow temp dir in asset scope: {e}");
            }

            let window = app.get_webview_window("main")
                .expect("no main window found");
            eprintln!("[quark] main window acquired");
            #[cfg(desktop)]
            if let Some(icon) = app.default_window_icon() {
                let _ = window.set_icon(icon.clone());
            }
            let _ = window;
            Ok(())
        })
        .build(tauri::generate_context!())
        .unwrap_or_else(|e| {
            eprintln!("[quark] FATAL: {e}");
            std::process::exit(1);
        })
        .run(|app_handle, event| {
            // Persist any deferred media-cache index changes on shutdown so the
            // LRU ordering and freshly-cached entries survive a restart.
            if let tauri::RunEvent::Exit = event {
                if let Some(cache) = app_handle.try_state::<CacheState>() {
                    if let Err(e) = cache.0.flush() {
                        eprintln!("[quark] media cache flush on exit failed: {e}");
                    }
                }
                if let Some(recency) = app_handle.try_state::<matrix::rooms::RecencyState>() {
                    if let Err(e) = recency.flush() {
                        eprintln!("[quark] recency flush on exit failed: {e}");
                    }
                }
            }
        });
}
