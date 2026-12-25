//! Application configuration — persisted to `~/.config/quark/config.toml`.
//!
//! Covers [general], [sync], [media], [gif], and [emoji] sections as defined
//! in DESIGN.md. Notification preferences live separately in notifications.rs.

use serde::{Deserialize, Serialize};

// ─── Section structs ─────────────────────────────────────────────────────────

/// What the Enter key does in the compose box. Serialized lowercase so it reads
/// naturally in config.toml.
///   - `auto`    — platform default: Enter sends on desktop, inserts a newline on
///                 mobile (where a dedicated send button is shown instead).
///   - `enter`   — Enter always sends (Shift+Enter inserts a newline).
///   - `newline` — Enter always inserts a newline; send via the button or
///                 Ctrl/Cmd+Enter.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum SendKeyBehavior {
    Auto,
    Enter,
    Newline,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct GeneralConfig {
    /// Name of the active theme (built-in slug or path).
    #[serde(default = "default_theme_name")]
    pub theme: String,
    /// Master notifications switch (also reflected in NotificationConfig.enabled).
    #[serde(default = "bool_true")]
    pub notifications: bool,
    /// Ask for confirmation before redacting a message.
    #[serde(default = "bool_true")]
    pub confirm_redact: bool,
    /// CSS border-radius for space/room icons (e.g. "50%" for circles, "8px" for rounded squares, "0" for square).
    #[serde(default = "default_icon_radius")]
    pub icon_radius: String,
    /// Enable vim-style modal editing (Normal/Insert/Command/Visual modes).
    /// When false, the app behaves like a standard text input — always in Insert mode.
    #[serde(default = "bool_true")]
    pub vim_mode: bool,
    /// Send public read receipts (`m.read`) so other users see your read
    /// position. When false, only a private receipt is sent (unread counts still
    /// clear, but your position is not broadcast).
    #[serde(default = "bool_true")]
    pub send_read_receipts: bool,
    /// Show other users' read receipts as shifting avatars in the timeline.
    #[serde(default = "bool_true")]
    pub show_read_receipts: bool,
    /// Tell a room when you are typing in it (`m.typing`). When false, nothing
    /// is announced; other people's typing is still shown.
    #[serde(default = "bool_true")]
    pub send_typing_notifications: bool,
    /// Prompt to verify a new/unverified session on startup, until it is verified
    /// or the user opts out ("Never ask").
    #[serde(default = "bool_true")]
    pub prompt_session_verification: bool,
    /// What the Enter key does in the compose box (see [`SendKeyBehavior`]).
    #[serde(default = "default_send_key_behavior")]
    pub send_key_behavior: SendKeyBehavior,
}

/// Note: no `deny_unknown_fields` here (nor on any config struct) — that is
/// what lets keys retired from the app, such as the never-wired
/// `sliding_sync` (issue #75), be dropped without a config written by an older
/// build failing to parse and silently resetting every other setting.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SyncConfig {
    /// Number of messages to load initially per room.
    #[serde(default = "default_timeline_limit")]
    pub timeline_limit: u32,
    /// Which sync protocol the client speaks (see [`SyncMode`]).
    #[serde(default, deserialize_with = "de_sync_mode")]
    pub mode: SyncMode,
}

/// Which sync protocol to use against the homeserver.
///   - `auto`    — Sliding Sync (MSC4186) when the homeserver advertises it in
///                 `/versions`, classic `/v3/sync` otherwise.
///   - `sliding` — Sliding Sync whether or not it is advertised, for a server
///                 that serves it without saying so.
///   - `classic` — always the classic `/v3/sync` long-poll.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum SyncMode {
    #[default]
    Auto,
    Sliding,
    Classic,
}

/// Deserialize a sync mode, falling back to `auto` for a value this build does
/// not know — a typo in `config.toml` must not reset every other setting (see
/// `de_gif_provider`).
fn de_sync_mode<'de, D>(deserializer: D) -> Result<SyncMode, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw = String::deserialize(deserializer)?;
    Ok(match raw.as_str() {
        "auto" => SyncMode::Auto,
        "sliding" => SyncMode::Sliding,
        "classic" => SyncMode::Classic,
        other => {
            tracing::warn!("Unknown sync mode '{other}' in config.toml; falling back to auto");
            SyncMode::Auto
        }
    })
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct MediaConfig {
    /// Automatically display inline images in the timeline.
    #[serde(default = "bool_true")]
    pub auto_load_images: bool,
    /// Play videos inline in the timeline; when false, clicking a video opens
    /// it in the system's external player instead.
    #[serde(default = "bool_true")]
    pub inline_video: bool,
    /// Maximum rendered width (px) for inline images.
    #[serde(default = "default_max_image_width")]
    pub max_image_width: u32,
    /// Maximum rendered height (px) for inline images.
    #[serde(default = "default_max_image_height")]
    pub max_image_height: u32,
    /// Maximum rendered size (px) for sticker images.
    #[serde(default = "default_sticker_max_size")]
    pub sticker_max_size: u32,
    /// On-disk media cache size limit in megabytes.
    #[serde(default = "default_cache_size_mb")]
    pub cache_size_mb: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum GifProvider {
    Giphy,
    Klipy,
}

/// Deserialize a GIF provider, falling back to the default for any value this
/// build no longer knows.
///
/// Tenor was dropped when the service was sunset, but configs written by older
/// versions still carry `provider = "tenor"`. A plain enum deserialize would
/// fail on that, and `load_app_config_from` treats a parse failure as
/// "use defaults" — silently resetting the user's theme and every other setting
/// alongside the dead provider. Normalising here keeps the blast radius to the
/// one field that actually went away.
fn de_gif_provider<'de, D>(deserializer: D) -> Result<GifProvider, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw = String::deserialize(deserializer)?;
    Ok(match raw.as_str() {
        "giphy" => GifProvider::Giphy,
        "klipy" => GifProvider::Klipy,
        other => {
            tracing::warn!("Unknown gif provider '{other}' in config.toml; falling back to default");
            default_gif_provider()
        }
    })
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub enum GifRating {
    #[serde(rename = "g")]
    G,
    #[serde(rename = "pg")]
    Pg,
    #[serde(rename = "pg-13")]
    Pg13,
    #[serde(rename = "r")]
    R,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct GifConfig {
    #[serde(default = "default_gif_provider", deserialize_with = "de_gif_provider")]
    pub provider: GifProvider,
    /// User-supplied API key for the selected GIF provider.
    #[serde(default)]
    pub api_key: String,
    #[serde(default = "default_gif_rating")]
    pub rating: GifRating,
    #[serde(default = "bool_true")]
    pub cache_results: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct EmojiConfig {
    /// Enable `:shortcode` autocomplete in the compose box.
    #[serde(default = "bool_true")]
    pub shortcode_autocomplete: bool,
    /// Minimum characters typed before autocomplete activates.
    #[serde(default = "default_autocomplete_min_chars")]
    pub autocomplete_min_chars: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct HomeConfig {
    /// Number of DM floaters shown on the Home canvas.
    #[serde(default = "default_home_dm_limit")]
    pub dm_limit: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct CacheConfig {
    /// In-memory cap (MB) for decoded message images/stickers. Bounds the
    /// blob-URL cache that makes revisited images paint instantly; LRU eviction
    /// frees the oldest blobs past this limit.
    #[serde(default = "default_image_memory_mb")]
    pub image_memory_mb: u64,
    /// Number of rooms whose timeline tail is kept in memory for instant
    /// re-open (LRU). Events per room are separately bounded.
    #[serde(default = "default_timeline_rooms")]
    pub timeline_rooms: u32,
}

/// Desktop auto-update release channel. Serialized lowercase ("stable"/"beta")
/// so it reads naturally in config.toml and matches the feed path segment.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum UpdateChannel {
    Stable,
    Beta,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct UpdaterConfig {
    /// Which release channel the in-app updater follows.
    #[serde(default = "default_channel")]
    pub channel: UpdateChannel,
    /// Check for an update automatically a few seconds after sync starts.
    #[serde(default = "bool_true")]
    pub auto_check: bool,
}

/// Debugging aids. Only `devtools` so far.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct DebugConfig {
    /// Offer the Web Inspector, in a build that has it (see `crate::devtools`).
    #[serde(default)]
    pub devtools: bool,
}

/// How links open. See `crate::browsers`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct LinksConfig {
    /// Browser command for opening links; empty means the system default.
    /// The URL is appended, or replaces `%u` (e.g. `firefox`,
    /// `open -a 'Google Chrome'`). Ignored on iOS and Android.
    #[serde(default)]
    pub browser: String,
    /// The command `set browser=` in `quarkrc` names, which wins over `browser`
    /// for as long as the line is there. In memory only: [`load_app_config_in`]
    /// sets it and [`save_app_config_to`] leaves it out, so deleting the line is
    /// enough to stop using it (#200). The webview is told, so Settings can say
    /// what is in effect, but nothing deserialized can set it.
    #[serde(skip_deserializing, skip_serializing_if = "Option::is_none")]
    pub rc_browser: Option<String>,
}

impl LinksConfig {
    /// The browser command in effect; empty means the system default.
    pub fn effective_browser(&self) -> &str {
        self.rc_browser.as_deref().unwrap_or(&self.browser)
    }
}

// ─── Root config ─────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AppConfig {
    #[serde(default)]
    pub general: GeneralConfig,
    #[serde(default)]
    pub sync: SyncConfig,
    #[serde(default)]
    pub media: MediaConfig,
    #[serde(default)]
    pub gif: GifConfig,
    #[serde(default)]
    pub emoji: EmojiConfig,
    #[serde(default)]
    pub home: HomeConfig,
    #[serde(default)]
    pub cache: CacheConfig,
    #[serde(default)]
    pub updater: UpdaterConfig,
    #[serde(default)]
    pub links: LinksConfig,
    #[serde(default)]
    pub user_colors: super::user_colors::UserColorsConfig,
    #[serde(default)]
    pub debug: DebugConfig,
}

// ─── Default impls ────────────────────────────────────────────────────────────

fn default_theme_name() -> String { "phosphor".to_string() }
fn default_icon_radius() -> String { "50%".to_string() }
fn bool_true() -> bool { true }
fn default_send_key_behavior() -> SendKeyBehavior { SendKeyBehavior::Auto }
fn default_timeline_limit() -> u32 { 50 }
fn default_max_image_width() -> u32 { 600 }
fn default_max_image_height() -> u32 { 400 }
fn default_sticker_max_size() -> u32 { 256 }
fn default_cache_size_mb() -> u64 { 500 }
fn default_gif_provider() -> GifProvider { GifProvider::Klipy }
fn default_gif_rating() -> GifRating { GifRating::Pg }
fn default_autocomplete_min_chars() -> u32 { 2 }
fn default_home_dm_limit() -> u32 { 12 }
fn default_image_memory_mb() -> u64 { 150 }
fn default_timeline_rooms() -> u32 { 30 }
fn default_channel() -> UpdateChannel { UpdateChannel::Stable }

impl Default for GeneralConfig {
    fn default() -> Self {
        Self { theme: default_theme_name(), notifications: true, confirm_redact: true, icon_radius: default_icon_radius(), vim_mode: true, send_read_receipts: true, show_read_receipts: true, send_typing_notifications: true, prompt_session_verification: true, send_key_behavior: SendKeyBehavior::Auto }
    }
}

impl Default for SyncConfig {
    fn default() -> Self {
        Self { timeline_limit: default_timeline_limit(), mode: SyncMode::default() }
    }
}

impl Default for MediaConfig {
    fn default() -> Self {
        Self {
            auto_load_images: true,
            inline_video: true,
            max_image_width: default_max_image_width(),
            max_image_height: default_max_image_height(),
            sticker_max_size: default_sticker_max_size(),
            cache_size_mb: default_cache_size_mb(),
        }
    }
}

impl Default for GifConfig {
    fn default() -> Self {
        Self { provider: GifProvider::Klipy, api_key: String::new(), rating: GifRating::Pg, cache_results: true }
    }
}

impl Default for EmojiConfig {
    fn default() -> Self {
        Self { shortcode_autocomplete: true, autocomplete_min_chars: default_autocomplete_min_chars() }
    }
}

impl Default for HomeConfig {
    fn default() -> Self {
        Self { dm_limit: default_home_dm_limit() }
    }
}

impl Default for CacheConfig {
    fn default() -> Self {
        Self { image_memory_mb: default_image_memory_mb(), timeline_rooms: default_timeline_rooms() }
    }
}

impl Default for UpdaterConfig {
    fn default() -> Self {
        Self { channel: UpdateChannel::Stable, auto_check: true }
    }
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            general: GeneralConfig::default(),
            sync: SyncConfig::default(),
            media: MediaConfig::default(),
            gif: GifConfig::default(),
            emoji: EmojiConfig::default(),
            home: HomeConfig::default(),
            cache: CacheConfig::default(),
            updater: UpdaterConfig::default(),
            links: LinksConfig::default(),
            user_colors: super::user_colors::UserColorsConfig::default(),
            debug: DebugConfig::default(),
        }
    }
}

// ─── I/O ─────────────────────────────────────────────────────────────────────

/// Return the canonical path to `~/.config/quark/config.toml`.
///
/// Desktop only — Android's filesystem layout has no `~/.config/`, so the
/// caller should pass an explicit directory via `config_path_in()`.
pub fn config_path() -> Option<std::path::PathBuf> {
    directories::ProjectDirs::from("", "", "quark")
        .map(|d| d.config_dir().join("config.toml"))
}

/// Return `<dir>/config.toml`. Use this on Android where the config dir comes
/// from Tauri's `app.path().app_config_dir()` rather than XDG.
pub fn config_path_in(dir: &std::path::Path) -> std::path::PathBuf {
    dir.join("config.toml")
}

/// Load config from `path`; return defaults if the file is absent or unparseable.
pub fn load_app_config_from(path: &std::path::Path) -> AppConfig {
    if !path.exists() { return AppConfig::default() }
    let content = match std::fs::read_to_string(path) {
        Ok(c) => c,
        Err(e) => {
            tracing::warn!("Failed to read config.toml: {e}");
            return AppConfig::default();
        }
    };
    match toml::from_str::<AppConfig>(&content) {
        Ok(cfg) => cfg,
        Err(e) => {
            tracing::warn!("Failed to parse config.toml: {e}");
            AppConfig::default()
        }
    }
}

/// Load `<dir>/config.toml`, with what the backend itself takes from
/// `<dir>/quarkrc` laid over it.
///
/// That is only `set browser=`: it names a program to run, so the webview,
/// which applies every other `set` option, doesn't get to set it (see
/// `commands::set_link_browser`).
pub fn load_app_config_in(dir: &std::path::Path) -> AppConfig {
    let mut config = load_app_config_from(&config_path_in(dir));
    config.links.rc_browser = std::fs::read_to_string(dir.join("quarkrc"))
        .ok()
        .and_then(|rc| crate::config::quarkrc::parse_quarkrc(&rc).set_string("browser"));
    config
}

/// A whole-config write (`set_app_config`) applied over `current`: the
/// incoming config, except two parts other commands own.
///
/// `[user_colors.overrides]`: only `set_user_color_override` writes it. A copy
/// the frontend read before an override changed (a settings draft, `quarkrc`
/// `set` options) would otherwise undo it.
///
/// `[links]`: `browser` is a command Quark runs, so a whole config from the
/// webview must not set it, or any script that got into the page could run a
/// program of its choosing. `set_link_browser` takes only browsers Quark found;
/// any other command comes from `config.toml` or `quarkrc`.
pub fn apply_whole_config(current: &AppConfig, mut incoming: AppConfig) -> AppConfig {
    incoming.user_colors.overrides = current.user_colors.overrides.clone();
    incoming.links = current.links.clone();
    incoming
}

/// Serialize config and write it to `path`, without what came from `quarkrc`
/// ([`LinksConfig::rc_browser`]).
pub fn save_app_config_to(path: &std::path::Path, config: &AppConfig) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create config dir: {e}"))?;
    }

    let mut stored = config.clone();
    stored.links.rc_browser = None;
    let content = toml::to_string_pretty(&stored)
        .map_err(|e| format!("Failed to serialize config: {e}"))?;

    std::fs::write(path, content)
        .map_err(|e| format!("Failed to write config.toml: {e}"))?;

    Ok(())
}

#[cfg(test)]
mod updater_config_tests {
    use super::*;

    #[test]
    fn updater_defaults_are_stable_and_auto() {
        let c = UpdaterConfig::default();
        assert_eq!(c.channel, UpdateChannel::Stable);
        assert!(c.auto_check);
    }

    #[test]
    fn app_config_includes_updater_default() {
        let c = AppConfig::default();
        assert_eq!(c.updater.channel, UpdateChannel::Stable);
        assert!(c.updater.auto_check);
    }

    #[test]
    fn missing_updater_section_falls_back_to_default() {
        let cfg: AppConfig = toml::from_str("[general]\ntheme = \"phosphor\"\n").unwrap();
        assert_eq!(cfg.updater.channel, UpdateChannel::Stable);
        assert!(cfg.updater.auto_check);
    }

    #[test]
    fn channel_round_trips_lowercase() {
        let c = UpdaterConfig { channel: UpdateChannel::Beta, auto_check: false };
        let toml = toml::to_string(&c).unwrap();
        assert!(toml.contains("channel = \"beta\""), "got: {toml}");
        let back: UpdaterConfig = toml::from_str(&toml).unwrap();
        assert_eq!(back, c);
    }
}

#[cfg(test)]
mod send_key_behavior_tests {
    use super::*;

    #[test]
    fn general_default_send_key_behavior_is_auto() {
        assert_eq!(GeneralConfig::default().send_key_behavior, SendKeyBehavior::Auto);
    }

    #[test]
    fn missing_field_falls_back_to_auto() {
        // A config written before this field existed must still load.
        let cfg: AppConfig = toml::from_str("[general]\ntheme = \"phosphor\"\n").unwrap();
        assert_eq!(cfg.general.send_key_behavior, SendKeyBehavior::Auto);
    }

    #[test]
    fn round_trips_lowercase() {
        let toml = toml::Value::try_from(SendKeyBehavior::Newline).unwrap();
        assert_eq!(toml.as_str(), Some("newline"));
        let back: SendKeyBehavior = toml.try_into().unwrap();
        assert_eq!(back, SendKeyBehavior::Newline);
    }
}

#[cfg(test)]
mod typing_notification_tests {
    use super::*;

    #[test]
    fn sends_typing_notifications_by_default() {
        assert!(GeneralConfig::default().send_typing_notifications);
    }

    #[test]
    fn missing_field_falls_back_to_sending() {
        // A config written before this field existed must still load.
        let cfg: AppConfig = toml::from_str("[general]\ntheme = \"phosphor\"\n").unwrap();
        assert!(cfg.general.send_typing_notifications);
    }

    #[test]
    fn opting_out_round_trips() {
        let cfg: AppConfig =
            toml::from_str("[general]\nsend_typing_notifications = false\n").unwrap();
        assert!(!cfg.general.send_typing_notifications);
        let back: AppConfig = toml::from_str(&toml::to_string(&cfg).unwrap()).unwrap();
        assert!(!back.general.send_typing_notifications);
    }
}

#[cfg(test)]
mod gif_provider_tests {
    use super::*;

    #[test]
    fn default_provider_is_klipy() {
        assert_eq!(GifConfig::default().provider, GifProvider::Klipy);
    }

    #[test]
    fn retired_tenor_provider_falls_back_without_losing_the_config() {
        // Configs written before Tenor was removed must still load in full —
        // a hard parse failure would reset every unrelated setting too.
        let cfg: AppConfig = toml::from_str(
            "[general]\ntheme = \"phosphor\"\n\n[gif]\nprovider = \"tenor\"\napi_key = \"KEY\"\n",
        )
        .unwrap();
        assert_eq!(cfg.gif.provider, GifProvider::Klipy);
        assert_eq!(cfg.gif.api_key, "KEY");
        assert_eq!(cfg.general.theme, "phosphor");
    }

    #[test]
    fn known_providers_still_parse() {
        let cfg: AppConfig = toml::from_str("[gif]\nprovider = \"giphy\"\n").unwrap();
        assert_eq!(cfg.gif.provider, GifProvider::Giphy);
    }

    #[test]
    fn round_trips_lowercase() {
        let toml = toml::Value::try_from(GifProvider::Klipy).unwrap();
        assert_eq!(toml.as_str(), Some("klipy"));
    }
}

#[cfg(test)]
mod sync_config_tests {
    use super::*;

    #[test]
    fn retired_sliding_sync_key_is_ignored_without_losing_the_config() {
        // `[sync] sliding_sync` was written by every build up to 0.18 but read
        // by nothing (issue #75). Configs still carrying it must load in full —
        // a hard parse failure would reset every unrelated setting too, since
        // `load_app_config_from` falls back to defaults on any parse error.
        let cfg: AppConfig = toml::from_str(
            "[general]\ntheme = \"gruvbox\"\n\n[sync]\nsliding_sync = false\ntimeline_limit = 200\n",
        )
        .unwrap();
        assert_eq!(cfg.sync.timeline_limit, 200);
        assert_eq!(cfg.general.theme, "gruvbox");
    }

    #[test]
    fn saved_config_no_longer_writes_sliding_sync() {
        let toml = toml::to_string_pretty(&AppConfig::default()).unwrap();
        assert!(!toml.contains("sliding_sync"), "got: {toml}");
    }

    #[test]
    fn sync_mode_defaults_to_auto_and_round_trips() {
        let cfg: AppConfig = toml::from_str("[sync]\ntimeline_limit = 80\n").unwrap();
        assert_eq!(cfg.sync.mode, SyncMode::Auto);

        let mut cfg = AppConfig::default();
        cfg.sync.mode = SyncMode::Classic;
        let written = toml::to_string_pretty(&cfg).unwrap();
        assert!(written.contains("mode = \"classic\""), "got: {written}");
        let back: AppConfig = toml::from_str(&written).unwrap();
        assert_eq!(back.sync.mode, SyncMode::Classic);
    }

    #[test]
    fn an_unknown_sync_mode_falls_back_to_auto_without_losing_the_config() {
        let cfg: AppConfig = toml::from_str(
            "[general]\ntheme = \"gruvbox\"\n\n[sync]\nmode = \"sideways\"\ntimeline_limit = 120\n",
        )
        .unwrap();
        assert_eq!(cfg.sync.mode, SyncMode::Auto);
        assert_eq!(cfg.sync.timeline_limit, 120);
        assert_eq!(cfg.general.theme, "gruvbox");
    }

    #[test]
    fn missing_sync_section_falls_back_to_default() {
        let cfg: AppConfig = toml::from_str("[general]\ntheme = \"phosphor\"\n").unwrap();
        assert_eq!(cfg.sync.timeline_limit, default_timeline_limit());
    }
}

#[cfg(test)]
mod whole_config_write_tests {
    use super::*;

    #[test]
    fn a_whole_config_write_cannot_set_the_browser_command() {
        let mut current = AppConfig::default();
        current.links.browser = "firefox".into();
        let mut draft = AppConfig::default();
        draft.links.browser = "sh -c 'touch /tmp/x'".into();
        assert_eq!(apply_whole_config(&current, draft).links.browser, "firefox");
    }

    #[test]
    fn the_quarkrc_browser_wins_but_is_never_saved() {
        // The startup `set` pass and every Settings save write the whole config
        // back. That used to copy the quarkrc value into config.toml, where it
        // outlived the line it came from (#200).
        let dir = tempfile::tempdir().unwrap();
        let path = config_path_in(dir.path());
        let mut stored = AppConfig::default();
        stored.links.browser = "firefox".into();
        save_app_config_to(&path, &stored).unwrap();
        std::fs::write(dir.path().join("quarkrc"), "set browser=chromium\n").unwrap();

        let loaded = load_app_config_in(dir.path());
        assert_eq!(loaded.links.effective_browser(), "chromium");
        let saved = apply_whole_config(&loaded, AppConfig::default());
        assert_eq!(saved.links.effective_browser(), "chromium", "still in effect after a save");
        save_app_config_to(&path, &saved).unwrap();
        assert!(!std::fs::read_to_string(&path).unwrap().contains("chromium"));

        std::fs::write(dir.path().join("quarkrc"), "").unwrap();
        assert_eq!(load_app_config_in(dir.path()).links.effective_browser(), "firefox");
    }

    #[test]
    fn an_empty_quarkrc_browser_means_the_system_default() {
        let links = LinksConfig { browser: "firefox".into(), rc_browser: Some(String::new()) };
        assert_eq!(links.effective_browser(), "");
    }

    #[test]
    fn the_quarkrc_browser_is_shown_to_the_webview_but_not_taken_from_it() {
        let mut config = AppConfig::default();
        config.links.rc_browser = Some("sh -c 'touch /tmp/x'".into());
        let sent = serde_json::to_value(&config).unwrap();
        assert_eq!(sent["links"]["rc_browser"], "sh -c 'touch /tmp/x'");
        let received: AppConfig = serde_json::from_value(sent).unwrap();
        assert_eq!(received.links.rc_browser, None);
    }

    #[test]
    fn a_whole_config_write_keeps_the_stored_color_overrides() {
        // A settings draft read before an override was set carries the old
        // table; writing it must not undo the override (#45).
        let mut current = AppConfig::default();
        current.user_colors.overrides.insert("@alice:x.org".into(), "#ff4466".into());
        let mut draft = AppConfig::default();
        draft.user_colors.border = true;
        draft.general.theme = "gruvbox".into();
        let next = apply_whole_config(&current, draft);
        assert_eq!(next.user_colors.overrides, current.user_colors.overrides);
        assert!(next.user_colors.border);
        assert_eq!(next.general.theme, "gruvbox");
    }
}
