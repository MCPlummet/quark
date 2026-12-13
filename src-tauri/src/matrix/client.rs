use matrix_sdk::{
    config::SyncSettings,
    ruma::{
        api::client::filter::{FilterDefinition, RoomEventFilter, RoomFilter},
        presence::PresenceState,
        UInt,
    },
    Client,
};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::Emitter;
use tokio::task::JoinHandle;
use tracing::{error, info, warn};

/// Tauri state holding the Matrix client.
pub struct MatrixState(pub Mutex<Option<Client>>);

/// Tauri state holding the sync loop handle so we can prevent duplicate loops,
/// and a flag to track whether event handlers have been registered on the client
/// (since `client.add_event_handler()` accumulates — calling it again would
/// produce duplicate callbacks for every sync event).
pub struct SyncState {
    pub handle: Mutex<Option<JoinHandle<()>>>,
    pub handlers_registered: Mutex<bool>,
}

/// Tauri state holding the cancel flag for an in-progress server-side message
/// search. `search_room_messages` resets it on start and checks it each page;
/// `cancel_room_search` sets it to request an early stop.
#[derive(Default)]
pub struct SearchState(pub std::sync::atomic::AtomicBool);

/// Serializes event-cache back-pagination used by server-side search. The
/// matrix-sdk `RoomPagination` is a single per-room resource; overlapping
/// `run_backwards` calls error with "expected Idle, observed Paginating".
/// Searches set the cancel flag first (to stop any in-flight scan promptly)
/// then acquire this lock, so only one scan paginates the cache at a time.
#[derive(Default)]
pub struct PaginationLock(pub tokio::sync::Mutex<()>);

/// Per-room backward-pagination token for the live timeline. The initial-open
/// and "load older" commands fetch history with the raw `room.messages()` API
/// (transient, bounded — it does *not* persist into the event cache, so a room's
/// first open never deserializes a search-bloated cache). This map remembers the
/// `prev_batch` token between an `open_room_timeline` and subsequent
/// `load_older_timeline` calls. `None` value = start of history reached.
#[derive(Default)]
pub struct TimelineTokens(pub tokio::sync::Mutex<std::collections::HashMap<String, Option<String>>>);

/// Serializable session info for persistence.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionInfo {
    pub user_id: String,
    pub device_id: String,
    pub access_token: String,
    pub homeserver_url: String,
}

/// Build a Matrix client with an **encrypted** SQLite store at the given data
/// directory. `store_key` is the passphrase matrix-sdk uses to encrypt the
/// sensitive values in the state/crypto/event-cache stores at rest (room keys,
/// cross-signing secrets, cached event bodies, …). It must be a stable,
/// high-entropy value sourced from the OS keyring (see `crate::secrets`); the
/// same key has to be supplied on every open or the store won't decrypt.
pub async fn build_client(
    homeserver_url: &str,
    data_dir: PathBuf,
    store_key: &str,
) -> Result<Client, String> {
    let homeserver = homeserver_url
        .parse::<url::Url>()
        .map_err(|e| format!("Invalid homeserver URL: {e}"))?;

    {
        let dir = data_dir.clone();
        if let Err(e) =
            tokio::task::spawn_blocking(move || discard_event_cache_the_upgrade_empties(&dir)).await
        {
            warn!("Could not check the event cache's version: {e}");
        }
    }

    let client = client_builder()
        .homeserver_url(homeserver)
        .sqlite_store(&data_dir, Some(store_key))
        .build()
        .await
        .map_err(|e| format!("Failed to build Matrix client: {e}"))?;

    Ok(client)
}

/// The file matrix-sdk-sqlite keeps the event cache in, inside the data directory.
const EVENT_CACHE_DB: &str = "matrix-sdk-event-cache.sqlite3";

/// The first event cache version matrix-sdk 0.20 opens without passing through
/// matrix-sdk 0.9's `events` table, which its migration to version 6 drops.
const FIRST_EVENT_CACHE_VERSION_KEPT: u8 = 6;

/// Delete an event cache that still has matrix-sdk 0.9's `events` table, before
/// matrix-sdk opens it.
///
/// 0.9 could store an event twice in a room, and 0.20's migration to version 5
/// puts a unique index over `(event_id, room_id)`. On a store holding such a
/// pair that migration fails on every launch. The SDK opens all four stores
/// together, so the failure also stops the state and crypto stores and the
/// session can't be restored. Deleting the file loses nothing the upgrade keeps:
/// migration 6 drops the events, gaps and chunks, 10 drops the media table
/// (most of a 0.9 cache's size), and 11 empties whatever is left. The cache's
/// own cipher goes with it, and the SDK makes a new one.
///
/// Anything that can't be read as an event cache older than version 6 is left
/// for the SDK to open or report.
fn discard_event_cache_the_upgrade_empties(data_dir: &std::path::Path) {
    let db = data_dir.join(EVENT_CACHE_DB);
    if !db.is_file() {
        return;
    }
    let version = rusqlite::Connection::open_with_flags(
        &db,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .and_then(|conn| {
        conn.query_row("SELECT value FROM kv WHERE key = 'version'", [], |row| {
            row.get::<_, Vec<u8>>(0)
        })
    });
    let version = match version.as_deref() {
        Ok([v]) => *v,
        _ => return,
    };
    if version == 0 || version >= FIRST_EVENT_CACHE_VERSION_KEPT {
        return;
    }

    info!("Discarding the event cache at version {version}: the matrix-sdk 0.20 upgrade empties it");
    // The database last: a WAL left behind by a deleted database could be
    // replayed into the new one the SDK creates in its place.
    for suffix in ["-wal", "-shm", "-journal", ""] {
        let path = data_dir.join(format!("{EVENT_CACHE_DB}{suffix}"));
        match std::fs::remove_file(&path) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => {
                warn!("Could not delete {}: {e}", path.display());
                return;
            }
        }
    }
}

/// `Client::builder()` with the settings every Quark client shares, whatever
/// its store or homeserver. Every `Client` the app builds starts here: the
/// app's own and the push wake's (`push_wake::background_client`) both through
/// [`build_client`], and the test harness (`test_support`) directly, so tests
/// run against the same configuration the app does.
pub(crate) fn client_builder() -> matrix_sdk::ClientBuilder {
    // Room-history sharing on invite (MSC4268) is on by default since
    // matrix-sdk 0.20, and kept off here, as 0.9 had it. With it on,
    // `Room::invite_user_by_id` first downloads the room's keys from backup,
    // uploads them as an encrypted bundle and sends that to each of the
    // invitee's devices, and a failure at any step cancels the invite; joining
    // after an invite would also accept a bundle from the inviter.
    //
    // A synced message that won't decrypt has its room key fetched from the
    // server-side key backup, once this device holds the backup key (sent to
    // it by another of the user's sessions after verification). The SDK's
    // default downloads nothing. This covers `/sync` only: history Quark loads
    // through `room.messages()` never reaches the SDK's handler for it.
    let encryption = matrix_sdk::encryption::EncryptionSettings {
        backup_download_strategy: matrix_sdk::encryption::BackupDownloadStrategy::AfterDecryptionFailure,
        ..Default::default()
    };
    let builder = Client::builder()
        .with_enable_share_history_on_invite(false)
        .with_encryption_settings(encryption);
    #[cfg(target_os = "android")]
    let builder = with_bundled_roots(builder);
    builder
}

/// Trust Mozilla's root store, compiled into the binary, instead of the OS's.
///
/// Android only (compiled on the host for its tests). matrix-sdk 0.20's reqwest
/// 0.13 verifies certificates through rustls-platform-verifier, which on Android
/// asks the system's `X509TrustManager` over JNI. That needs
/// `rustls_platform_verifier::android::init_*` to have run, and the
/// `rustls-platform-verifier-android` AAR's Kotlin classes on the classpath;
/// Quark has neither, so the verifier's first handshake panics ("Expect
/// rustls-platform-verifier to be initialized"). Disabling the built-in roots
/// puts reqwest on its `tls_certs_only` path, a plain webpki verifier over
/// exactly the certificates given here, which never touches the platform
/// verifier. These are the roots matrix-sdk 0.9's reqwest 0.12 (`rustls-tls`,
/// i.e. webpki-roots) trusted on Android, so its behaviour carries over.
///
/// The certificates alone, with the built-ins left on, don't work: reqwest 0.13
/// then hands them to the platform verifier as extra roots, which it can't do
/// on Android, and the client fails to build ("rustls-platform-verifier could
/// not load extra certs").
#[cfg(any(target_os = "android", test))]
fn with_bundled_roots(builder: matrix_sdk::ClientBuilder) -> matrix_sdk::ClientBuilder {
    builder
        .disable_built_in_root_certificates()
        .add_root_certificates(bundled_root_certificates())
}

/// The Mozilla root store (`webpki-root-certs`) as reqwest certificates.
#[cfg(any(target_os = "android", test))]
fn bundled_root_certificates() -> Vec<matrix_sdk::reqwest::Certificate> {
    webpki_root_certs::TLS_SERVER_ROOT_CERTS
        .iter()
        .filter_map(|der| match matrix_sdk::reqwest::Certificate::from_der(der) {
            Ok(cert) => Some(cert),
            // Unreachable with reqwest's rustls backend, which only copies the
            // bytes here; a skipped root is still better than no client.
            Err(e) => {
                warn!("Skipping a bundled root certificate: {e}");
                None
            }
        })
        .collect()
}

/// Human-readable device name reported to the homeserver at login, so this
/// session is recognizable in device lists / the verification picker, e.g.
/// "Quark (macOS)", "Quark (Linux-Flatpak)", "Quark (Linux-AppImage)". The
/// platform comes from the build target; on Linux a packaging suffix is added
/// for the sandboxed/portable formats that can be identified at runtime
/// (Flatpak/AppImage/Snap). The native deb and rpm packages are produced from a
/// single shared binary in CI and install to the same prefix, so they can't be
/// told apart — both report plain "Quark (Linux)".
fn device_display_name() -> String {
    let platform = if cfg!(target_os = "macos") {
        "macOS"
    } else if cfg!(target_os = "windows") {
        "Windows"
    } else if cfg!(target_os = "ios") {
        "iOS"
    } else if cfg!(target_os = "android") {
        "Android"
    } else if cfg!(target_os = "linux") {
        "Linux"
    } else {
        "Unknown"
    };

    #[cfg(target_os = "linux")]
    {
        if let Some(suffix) = linux_packaging_suffix() {
            return format!("Quark ({platform}-{suffix})");
        }
    }

    format!("Quark ({platform})")
}

/// Detect sandboxed/portable Linux packaging at runtime. Native deb/rpm share a
/// single binary (bundled together in CI) and install to the same prefix, so
/// they can't be identified here and fall through to `None` → plain "Linux".
#[cfg(target_os = "linux")]
fn linux_packaging_suffix() -> Option<String> {
    use std::path::Path;
    if Path::new("/.flatpak-info").exists() || std::env::var_os("FLATPAK_ID").is_some() {
        return Some("Flatpak".to_string());
    }
    if std::env::var_os("APPIMAGE").is_some() {
        return Some("AppImage".to_string());
    }
    if std::env::var_os("SNAP").is_some() {
        return Some("Snap".to_string());
    }
    None
}

/// Perform a password login and return session info.
pub async fn login_with_password(
    client: &Client,
    username: &str,
    password: &str,
) -> Result<SessionInfo, String> {
    let device_name = device_display_name();
    let response = client
        .matrix_auth()
        .login_username(username, password)
        .initial_device_display_name(&device_name)
        .send()
        .await
        .map_err(|e| format!("Login failed: {e}"))?;

    let session = SessionInfo {
        user_id: response.user_id.to_string(),
        device_id: response.device_id.to_string(),
        access_token: response.access_token.clone(),
        homeserver_url: client.homeserver().to_string(),
    };

    info!(user_id = %session.user_id, "Logged in successfully");
    Ok(session)
}

/// Why a stored session could not be restored onto a client built over its
/// store. The split decides whether the caller may throw the stored data away,
/// which loses this device's Megolm and cross-signing keys for good, so only
/// [`RestoreError::Unusable`] permits it.
#[derive(Debug)]
pub enum RestoreError {
    /// No retry will ever restore this session over this store: the stored
    /// user ID doesn't parse, or the crypto store belongs to another account.
    Unusable(String),
    /// Anything else: store I/O, a lock, a value that failed to load. The
    /// stored data may well be fine, so it must be left alone.
    Failed(String),
}

impl std::fmt::Display for RestoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Unusable(e) | Self::Failed(e) => f.write_str(e),
        }
    }
}

/// Sort a failed `Client::restore_session` into [`RestoreError`].
///
/// Restoring reads the state store (rooms, sync token, ignore list) and then
/// builds the `OlmMachine` over the crypto store (matrix-sdk-base
/// `BaseClient::activate` → `regenerate_olm`). Every failure in there is an
/// error reading data that is present, except one: `OlmMachine::from_builder`
/// (matrix-sdk-crypto `machine/mod.rs`) refuses a store whose Olm account has a
/// different user or device ID with `CryptoStoreError::MismatchedAccount`. The
/// SDK has no way to open such a store for this session, and the session has no
/// other store, so that alone is `Unusable`. It reaches us as
/// `Error::OlmError(OlmError::Store(..))`, because `regenerate_olm` wraps it
/// with `OlmError::from` and matrix-sdk boxes the base error's `OlmError`
/// variant as is; the bare `CryptoStoreError` arm covers the same error taking
/// the other route.
fn classify_restore_error(e: matrix_sdk::Error) -> RestoreError {
    use matrix_sdk::encryption::{CryptoStoreError, OlmError};

    let mismatched = match &e {
        matrix_sdk::Error::OlmError(olm) => {
            matches!(**olm, OlmError::Store(CryptoStoreError::MismatchedAccount { .. }))
        }
        matrix_sdk::Error::CryptoStoreError(store) => {
            matches!(**store, CryptoStoreError::MismatchedAccount { .. })
        }
        _ => false,
    };
    let message = format!("Failed to restore session: {e}");
    if mismatched {
        RestoreError::Unusable(message)
    } else {
        RestoreError::Failed(message)
    }
}

/// Restore a previous session from saved credentials.
pub async fn restore_session_from_info(
    client: &Client,
    session: &SessionInfo,
) -> Result<(), RestoreError> {
    use matrix_sdk::authentication::matrix::MatrixSession;
    use matrix_sdk::ruma::{OwnedDeviceId, OwnedUserId, UserId};

    // ruma's client-side user ID check accepts historical IDs, so one that
    // fails it was never a user ID a homeserver handed us.
    let user_id: OwnedUserId = UserId::parse(&session.user_id)
        .map_err(|e| RestoreError::Unusable(format!("Invalid user_id: {e}")))?;
    let device_id: OwnedDeviceId = session.device_id.as_str().into();

    let matrix_session = MatrixSession {
        meta: matrix_sdk::SessionMeta {
            user_id,
            device_id,
        },
        tokens: matrix_sdk::SessionTokens {
            access_token: session.access_token.clone(),
            refresh_token: None,
        },
    };

    client
        .restore_session(matrix_session)
        .await
        .map_err(classify_restore_error)?;

    info!(user_id = %session.user_id, "Session restored successfully");
    Ok(())
}

/// Own user profile info.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OwnProfile {
    pub user_id: String,
    pub display_name: Option<String>,
    pub avatar_url: Option<String>,
}

/// Fetch the current user's own profile (display name + avatar URL).
pub async fn get_own_profile(client: &Client) -> Result<OwnProfile, String> {
    let user_id = client
        .user_id()
        .ok_or("Not logged in")?
        .to_string();

    let display_name = client
        .account()
        .get_display_name()
        .await
        .map_err(|e| format!("Failed to get display name: {e}"))?;

    let avatar_url = client
        .account()
        .get_avatar_url()
        .await
        .ok()
        .flatten()
        .map(|u| u.to_string());

    Ok(OwnProfile {
        user_id,
        display_name,
        avatar_url,
    })
}

/// Set the current user's display name.
pub async fn set_display_name(client: &Client, name: String) -> Result<(), String> {
    client
        .account()
        .set_display_name(Some(&name))
        .await
        .map_err(|e| format!("Failed to set display name: {e}"))
}

/// Upload a new avatar image and set it as the account avatar. Returns the
/// mxc:// URI (`Account::upload_avatar` performs both steps: `Media::upload`,
/// then `set_avatar_url`).
pub async fn set_avatar(
    client: &Client,
    data_base64: &str,
    mime: &str,
) -> Result<String, String> {
    let bytes = crate::matrix::media::from_base64(data_base64)?;
    let content_type: mime::Mime = mime
        .parse()
        .map_err(|e| format!("Invalid mime type {mime:?}: {e}"))?;
    let size = bytes.len();
    let mxc = client
        .account()
        .upload_avatar(&content_type, bytes)
        .await
        .map_err(|e| crate::matrix::media::map_upload_sdk_error("Failed to upload avatar", &e, size))?;
    Ok(mxc.to_string())
}

/// Maximum backoff duration on sync errors (2 minutes).
const MAX_BACKOFF_SECS: u64 = 120;

/// The sync token persisted in the state store, if any.
///
/// Read straight from the store rather than trusting the client's in-memory
/// copy: when that copy is unset, `sync` and `sync_once` silently fall back to
/// an *initial* sync. On the push path that was the difference between a 42-byte
/// response and 2.6 MiB, and nothing about the outcome revealed which had
/// happened.
pub async fn stored_sync_token(client: &Client) -> Option<String> {
    client
        .state_store()
        .get_kv_data(matrix_sdk_base::StateStoreDataKey::SyncToken)
        .await
        .ok()
        .flatten()
        .and_then(|value| value.into_sync_token())
}

/// Which sync token the next sync attempt should present.
///
/// `sync_with_callback` does advance the token as it goes — but on the
/// `SyncSettings` it was *handed*, and the loop hands it a clone that dies with
/// the call. Re-presenting the settings the loop was built from therefore
/// rewinds `since` to app launch on every error, and the homeserver replays
/// every joined room from there: the sync-storm shape this app has overloaded
/// a homeserver with before.
///
/// So the position lives here instead, across attempts, and only ever moves
/// forward. A store read that finds nothing is missing information rather than
/// an instruction to start over — falling back to `None` would ask for a full
/// initial sync.
struct SyncCursor {
    token: Option<String>,
}

impl SyncCursor {
    fn new(initial: Option<String>) -> Self {
        Self { token: initial }
    }

    /// Take up a token just read from the store, if there was one.
    fn observe(&mut self, stored: Option<String>) {
        if stored.is_some() {
            self.token = stored;
        }
    }

    fn token(&self) -> Option<&str> {
        self.token.as_deref()
    }

    /// `base` with this cursor's position on it — the settings for one attempt.
    fn settings(&self, base: &SyncSettings) -> SyncSettings {
        match self.token.clone() {
            Some(token) => base.clone().token(token),
            None => base.clone(),
        }
    }
}

/// The sync filter used by **every** sync this app performs.
///
/// Shared rather than duplicated because a sync token is produced *under a
/// filter*, and presenting that token with a different filter makes the server
/// treat each room's timeline as limited and re-send a chunk of history. When
/// the push path used `SyncSettings::default()` here, one wake pulled 274
/// events spanning six months across every joined room — invisible to the user
/// (the read-marker filter dropped them all) but paid for in battery and in
/// load on a homeserver this app has overwhelmed before.
///
/// The timeline limit bounds a genuine initial sync; incremental syncs only
/// carry new events regardless.
pub fn sync_filter() -> FilterDefinition {
    let mut timeline_filter = RoomEventFilter::default();
    timeline_filter.limit = Some(UInt::from(20u32));

    let mut room_filter = RoomFilter::default();
    room_filter.timeline = timeline_filter;

    let mut filter = FilterDefinition::default();
    filter.room = room_filter;
    filter
}

/// Start a background sync task. Returns immediately; sync runs in background.
///
/// If a sync loop is already running (tracked via `SyncState`), it is aborted
/// before spawning a new one — this prevents duplicate loops that would flood
/// the homeserver with concurrent E2EE key uploads.
///
/// If an `app_handle` is provided, sync event handlers are registered before
/// the sync loop starts so the frontend receives push notifications for new
/// messages, typing indicators, and other sync events.
/// Listen for newly-received room keys (e.g. after verification or key-backup
/// restore) and forward the affected room IDs to the frontend so it can retry
/// decryption of any room it's showing. The base event cache doesn't re-decrypt
/// stored events when keys arrive, so this is what makes a displayed room
/// refresh from `🔒 unable to decrypt` to plaintext without a manual re-open.
fn spawn_room_key_listener(client: Client, app_handle: tauri::AppHandle) {
    use futures_util::StreamExt;
    tokio::spawn(async move {
        let Some(mut stream) = client.encryption().room_keys_received_stream().await else {
            warn!("room_keys_received_stream unavailable (no olm machine)");
            return;
        };
        while let Some(update) = stream.next().await {
            let Ok(infos) = update else { continue }; // lagged broadcast — skip
            let mut room_ids: Vec<String> = infos.into_iter().map(|i| i.room_id.to_string()).collect();
            room_ids.sort();
            room_ids.dedup();
            if room_ids.is_empty() {
                continue;
            }
            if let Err(e) = app_handle.emit(
                crate::events::EVENT_ROOM_KEYS,
                crate::events::RoomKeysReceived { room_ids },
            ) {
                error!("Failed to emit {}: {}", crate::events::EVENT_ROOM_KEYS, e);
            }
        }
    });
}

/// The right to sync on this process's Matrix client.
///
/// `JoinHandle::abort` only *requests* cancellation: the aborted task is
/// dropped the next time the runtime gets to it, and until then a `/sync` (and
/// the E2EE outgoing-request flush either side of it) may still be in flight.
/// Spawning the replacement straight after the abort therefore left a window
/// with two syncers on one `Client` — the duplicate-flush shape `start_sync`
/// exists to prevent. Every syncer holds this for as long as it syncs, so a new
/// loop — or a push wake — begins only once the previous holder has actually
/// been dropped.
///
/// Process-wide rather than per-client: there is only ever one app client, and
/// the cold push client exists only when there is no app, so the two never
/// contend for real.
static SYNC_TURN: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Wait for, and take, the right to sync. See [`SYNC_TURN`].
pub async fn take_sync_turn() -> tokio::sync::MutexGuard<'static, ()> {
    if let Ok(turn) = SYNC_TURN.try_lock() {
        return turn;
    }
    info!("Waiting for the previous syncer to stand down");
    SYNC_TURN.lock().await
}

pub async fn start_sync(
    client: Client,
    app_handle: Option<tauri::AppHandle>,
    sync_state: &SyncState,
) {
    spawn_sync_loop(client, app_handle, sync_state, false);
}

/// Tear down a running sync loop and start a fresh one in its place — the
/// supervision answer to a loop that has stopped delivering (#52).
///
/// Runs on Tauri's runtime whatever runtime calls it. The caller that needs this
/// is a push wake, which runs on a runtime its JNI entry point builds and drops
/// per call; a loop spawned there would die with it.
///
/// Returns `false`, and starts nothing, when no loop is running: a loop that was
/// stopped — by logout, above all — is not the supervisor's to bring back.
pub async fn restart_sync(app: tauri::AppHandle) -> Result<bool, String> {
    use tauri::Manager;
    tauri::async_runtime::spawn(async move {
        let client = app
            .try_state::<MatrixState>()
            .and_then(|state| state.0.lock().ok().and_then(|guard| guard.clone()))
            .ok_or("Not logged in")?;
        let sync_state = app.try_state::<SyncState>().ok_or("No sync state")?;
        Ok(spawn_sync_loop(client, Some(app.clone()), &sync_state, true))
    })
    .await
    .map_err(|e| format!("Sync restart task failed: {e}"))?
}

/// Replace whatever sync loop is running with a new one.
///
/// With `only_if_running`, does nothing (and returns `false`) when there is no
/// loop to replace. The check, the abort and the spawn all happen under the
/// `SyncState` lock, which is also what `logout` takes to stop the loop — so a
/// restart and a logout cannot interleave into a loop running on a logged-out
/// client.
fn spawn_sync_loop(
    client: Client,
    app_handle: Option<tauri::AppHandle>,
    sync_state: &SyncState,
    only_if_running: bool,
) -> bool {
    // Only register event handlers once per client lifetime — add_event_handler
    // accumulates, so calling it again would produce duplicate callbacks for
    // every sync event (duplicate messages, notifications, etc.).
    //
    // A restart checks for a running loop first so it never touches a client
    // that is being logged out; the check is repeated under the lock below,
    // which is the one that counts.
    if only_if_running && sync_state.handle.lock().expect("SyncState lock poisoned").is_none() {
        return false;
    }
    if let Some(ref handle) = app_handle {
        let mut registered = sync_state.handlers_registered.lock().expect("SyncState lock poisoned");
        if !*registered {
            info!("Registering sync event handlers");
            crate::events::setup_sync_event_handlers(&client, handle);
            spawn_room_key_listener(client.clone(), handle.clone());
            *registered = true;
        } else {
            warn!("Skipping event handler registration — already registered on this client");
        }
    }

    // Message search reads locally cached events offline, so it needs the
    // event cache. The matrix-sdk 0.20 builder enables it by default
    // (`ClientBuilder::with_event_cache`) and persists it in the SQLite store,
    // so there is nothing to switch on here. Warn if a build ever turns it off.
    if client.event_cache().is_none() {
        warn!("Event cache is disabled; offline message search will find nothing");
    }

    // Held from here until the new handle is stored: see `only_if_running`.
    let mut guard = sync_state.handle.lock().expect("SyncState lock poisoned");
    if only_if_running && guard.is_none() {
        return false;
    }
    // Abort any existing sync loop before starting a new one. The new task
    // cannot overlap it: it waits for `SYNC_TURN`, which the old task holds
    // until it has actually been dropped.
    if let Some(prev) = guard.take() {
        warn!("Aborting previous sync loop before starting a new one");
        prev.abort();
    }

    let handle = tokio::spawn(async move {
        let _turn = take_sync_turn().await;
        let mode = configured_sync_mode(app_handle.as_ref());
        let protocol = crate::matrix::sliding::choose_protocol(&client, mode).await;
        info!("Sync mode {mode:?}: using {} sync", protocol.name());
        if let crate::matrix::sliding::Protocol::Sliding(version) = protocol.clone() {
            crate::matrix::sliding::record_protocol(&client, &protocol).await;
            // Returns only when the server turns out not to serve Sliding Sync
            // after all; classic sync takes over for the rest of this loop.
            run_sliding_loop(&client, app_handle.as_ref(), version).await;
            warn!("Falling back to classic sync");
        }
        crate::matrix::sliding::record_protocol(&client, &crate::matrix::sliding::Protocol::Classic).await;
        run_classic_loop(&client, app_handle.as_ref()).await;
    });

    // Store the handle so future calls can abort this loop.
    *guard = Some(handle);

    // Tell the push path this process is already syncing. A push that wakes us
    // now must stand down rather than open a second connection to the
    // homeserver — the service runs in this same process but has no AppHandle
    // to discover that through, so it reads a process-wide flag instead.
    // Stamping it also restarts the liveness window, which is what stops a burst
    // of pushes restarting a freshly restarted loop again.
    crate::push_wake::set_warm_sync_active(true);
    true
}

/// The configured `[sync] mode`, or the default when there is no app to ask.
fn configured_sync_mode(app: Option<&tauri::AppHandle>) -> crate::config::app_config::SyncMode {
    use tauri::Manager;
    app.and_then(|app| app.try_state::<Mutex<crate::config::app_config::AppConfig>>())
        .and_then(|state| state.lock().ok().map(|config| config.sync.mode))
        .unwrap_or_default()
}

/// Tell the frontend the connection came up or went down, on a change only.
fn set_connected(app: Option<&tauri::AppHandle>, connected: &mut bool, now: bool) {
    if *connected == now {
        return;
    }
    *connected = now;
    if let Some(handle) = app {
        let _ = handle.emit(crate::events::EVENT_CONNECTED, now);
    }
}

/// Exponential backoff with jitter, so retries can't become a thundering herd
/// against the homeserver (e.g. causing Synapse's OTK upload worker lock
/// backoff to overflow). Sleeps, then doubles `backoff_secs` up to the cap.
async fn back_off(backoff_secs: &mut u64) {
    let jitter = rand::random::<u64>() % ((*backoff_secs).max(1));
    let delay = *backoff_secs + jitter;
    info!("Retrying sync in {delay}s (backoff {backoff_secs}s + jitter {jitter}s)");
    tokio::time::sleep(std::time::Duration::from_secs(delay)).await;
    *backoff_secs = (*backoff_secs * 2).min(MAX_BACKOFF_SECS);
}

/// The classic `/v3/sync` long-poll, until the task is aborted.
async fn run_classic_loop(client: &Client, app_handle: Option<&tauri::AppHandle>) {
    // Use Unavailable so Synapse does not write a presence update on every
    // sync poll — avoids lock contention on the presence table.
    let base_settings = SyncSettings::default()
        .filter(sync_filter().into())
        .set_presence(PresenceState::Unavailable);
    // Same reason as the push path: without an explicit token the first
    // sync of a freshly-built client is a full initial sync. Every attempt
    // after this one gets its token from the cursor, which is re-read from
    // the store rather than carried over from the settings the last attempt
    // was built from.
    let mut cursor = SyncCursor::new(stored_sync_token(client).await);
    let mut connected = false;
    let mut backoff_secs: u64 = 1;

    loop {
        // `sync_with_callback` rather than `sync`, for the callback alone:
        // it fires once per sync response, which is the only signal that
        // this loop is *working* rather than merely alive. `sync` itself
        // loops internally and returns only on error, so its `Ok` arm is
        // reached about as often as never — reporting progress from there
        // would leave the push path deferring to a loop that has been
        // frozen or stuck in backoff for hours.
        //
        // It is also where room-list changes are noticed: the response has
        // been folded into the store by the time the callback runs, so a
        // refresh the frontend makes on the event already sees the room
        // that was joined, left or renamed (see `room_list_watch`).
        let progress = |response: matrix_sdk::sync::SyncResponse| {
            let client = client.clone();
            let app = app_handle.cloned();
            async move {
                crate::push_wake::note_warm_sync_progress();
                crate::matrix::room_list_watch::apply_sync_response(&client, &response, app.as_ref()).await;
                matrix_sdk::LoopCtrl::Continue
            }
        };
        match client.sync_with_callback(cursor.settings(&base_settings), progress).await {
            Ok(_) => {
                backoff_secs = 1;
                info!("Sync completed");
                set_connected(app_handle, &mut connected, true);
            }
            Err(e) => {
                error!("Sync error: {e}");
                set_connected(app_handle, &mut connected, false);

                // Pick up everything the failed call managed to sync
                // first. matrix-sdk persists each response's `next_batch`
                // before returning, so the store holds the last good
                // position — and re-reading it is what keeps this retry
                // from asking the server to replay from app launch.
                cursor.observe(stored_sync_token(client).await);
                info!("Resuming sync from token: {}", cursor.token().unwrap_or("(none)"));
                back_off(&mut backoff_secs).await;
            }
        }
    }
}

/// The Sliding Sync loop (see `matrix::sliding`), until the task is aborted —
/// or until the server shows it does not serve Sliding Sync, which returns so
/// the caller can fall back to classic sync.
///
/// The SDK's stream ends at the first error; the connection is then rebuilt
/// from the position the SDK persisted after the last good response. Each
/// response is what `sync_with_callback`'s callback is to the classic loop:
/// the liveness signal the push path reads, and the point where room-list
/// changes are noticed (through a [`SyncTap`]).
///
/// [`SyncTap`]: crate::matrix::room_list_watch::SyncTap
async fn run_sliding_loop(
    client: &Client,
    app_handle: Option<&tauri::AppHandle>,
    version: matrix_sdk::sliding_sync::Version,
) {
    use futures_util::StreamExt;

    // Sliding Sync takes `set_presence` from the client rather than per
    // request. Unavailable, as in the classic loop, so Synapse does not write
    // a presence update on every poll.
    if let Err(e) = client.set_presence(PresenceState::Unavailable, None, false).await {
        warn!("Could not set sync presence: {e}");
    }
    let sliding = match crate::matrix::sliding::build(client, version, crate::matrix::sliding::Purpose::Warm).await {
        Ok(sliding) => sliding,
        Err(e) => {
            error!("{e}");
            return;
        }
    };
    let mut tap = crate::matrix::room_list_watch::SyncTap::new(client);
    let mut connected = false;
    let mut ever_synced = false;
    let mut backoff_secs: u64 = 1;

    loop {
        let failure = {
            let stream = sliding.sync();
            futures_util::pin_mut!(stream);
            let mut failure = None;
            while let Some(update) = stream.next().await {
                match update {
                    Ok(summary) => {
                        crate::push_wake::note_warm_sync_progress();
                        tap.flush(app_handle).await;
                        backoff_secs = 1;
                        if !ever_synced {
                            info!("Sliding sync connected");
                        }
                        ever_synced = true;
                        set_connected(app_handle, &mut connected, true);
                        tracing::debug!(
                            "Sliding sync response: {} room(s), lists {:?}",
                            summary.rooms.len(),
                            summary.lists
                        );
                    }
                    Err(e) => {
                        failure = Some(e);
                        break;
                    }
                }
            }
            failure
        };

        let Some(e) = failure else {
            // Only `stop_sync` ends the stream without an error, and nothing
            // calls it; rebuild rather than spin.
            warn!("Sliding sync stream ended; restarting it");
            back_off(&mut backoff_secs).await;
            continue;
        };
        if crate::matrix::sliding::is_unknown_pos(&e) {
            info!("Sliding sync connection expired on the server; starting a new one");
            crate::events::note_sync_restarted_from_scratch();
            continue;
        }
        error!("Sliding sync error: {e}");
        set_connected(app_handle, &mut connected, false);
        if !ever_synced && crate::matrix::sliding::is_unsupported(&e) {
            warn!("Homeserver does not serve Sliding Sync");
            return;
        }
        back_off(&mut backoff_secs).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_0_9_event_cache_is_discarded() {
        let dir = tempfile::tempdir().unwrap();
        test_fixtures::write_0_9_event_cache(dir.path(), false);

        discard_event_cache_the_upgrade_empties(dir.path());

        assert!(!dir.path().join(EVENT_CACHE_DB).exists());
    }

    #[test]
    fn an_event_cache_that_cant_be_read_is_left_for_the_sdk() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join(EVENT_CACHE_DB);
        std::fs::write(&db, b"not a database").unwrap();

        discard_event_cache_the_upgrade_empties(dir.path());

        assert!(db.exists());
    }

    #[test]
    fn the_bundled_roots_are_the_whole_mozilla_store() {
        let roots = bundled_root_certificates();
        assert!(!roots.is_empty(), "Android would trust no server at all");
        assert_eq!(roots.len(), webpki_root_certs::TLS_SERVER_ROOT_CERTS.len());
    }

    #[tokio::test]
    async fn a_synced_message_that_wont_decrypt_asks_the_key_backup_for_its_key() {
        use crate::matrix::test_support::{own_join, TestHomeserver};
        use serde_json::json;
        use wiremock::matchers::{method, path};
        use wiremock::{Mock, ResponseTemplate};

        let hs = TestHomeserver::new().await;
        Mock::given(method("POST"))
            .and(path("/_matrix/client/v3/room_keys/version"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "version": "1" })))
            .mount(&hs.server)
            .await;
        hs.client.encryption().backups().create().await.expect("create a key backup");

        // A message whose room key this device never received.
        let undecryptable = json!({
            "type": "m.room.encrypted",
            "event_id": "$undecryptable",
            "sender": "@other:example.org",
            "origin_server_ts": 1_700_000_000_000u64,
            "content": {
                "algorithm": "m.megolm.v1.aes-sha2",
                "ciphertext": "AwgAEhAQ",
                "sender_key": "SENDERKEYSENDERKEYSENDERKEYSENDERKEYSENDER",
                "device_id": "OTHERDEVICE",
                "session_id": "the-missing-session",
            },
        });
        hs.sync(json!({
            "next_batch": "backup-download-1",
            "rooms": { "join": { "!backup-download:example.org": {
                "state": { "events": [own_join()] },
                "timeline": { "events": [undecryptable] },
            } } },
        }))
        .await;

        // The download is queued and runs after a short delay.
        for _ in 0..100 {
            if hs.requests_to("/room_keys/keys/").await > 0 {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        panic!("the key backup was never asked for the missing room key");
    }

    #[tokio::test]
    async fn a_client_builds_trusting_only_the_bundled_roots() {
        // `build()` is where reqwest turns the roots into a rustls store, and a
        // root rustls can't parse fails the whole client. That code is the same
        // on every target, so this catches on the host what would otherwise
        // first surface as Android failing to log in.
        let client = with_bundled_roots(client_builder())
            .homeserver_url("https://matrix.example.org")
            .build()
            .await;
        assert!(client.is_ok(), "{:?}", client.err());
    }

    #[tokio::test]
    async fn a_replacement_syncer_waits_for_the_aborted_one_to_be_dropped() {
        // #52 and the duplicate-loop guard both rest on this: `abort` only asks,
        // so the next syncer must be held off until the old one is really gone.
        let (held_tx, held_rx) = tokio::sync::oneshot::channel();
        let old = tokio::spawn(async move {
            let _turn = take_sync_turn().await;
            let _ = held_tx.send(());
            std::future::pending::<()>().await;
        });
        held_rx.await.expect("old syncer took its turn");

        let next = tokio::spawn(take_sync_turn());
        tokio::task::yield_now().await;
        assert!(!next.is_finished(), "no second syncer while the first is alive");

        old.abort();
        let _turn = tokio::time::timeout(std::time::Duration::from_secs(5), next)
            .await
            .expect("the turn passes once the aborted syncer is dropped")
            .expect("next syncer task");
    }

    #[test]
    fn a_cursor_presents_the_token_it_started_with() {
        let cursor = SyncCursor::new(Some("s_launch".to_owned()));
        assert_eq!(cursor.token(), Some("s_launch"));
    }

    #[test]
    fn a_cursor_with_no_token_presents_none() {
        // A genuinely fresh client has nothing on disk, and an initial sync is
        // the correct answer for it.
        let cursor = SyncCursor::new(None);
        assert_eq!(cursor.token(), None);
    }

    #[test]
    fn a_cursor_adopts_a_newer_stored_token() {
        // The regression this type exists for: the loop used to hand every
        // retry the settings it was built with, so a sync error rewound `since`
        // to whatever was on disk at app launch and the homeserver replayed
        // everything since.
        let mut cursor = SyncCursor::new(Some("s_launch".to_owned()));
        cursor.observe(Some("s_after_an_hour".to_owned()));
        assert_eq!(cursor.token(), Some("s_after_an_hour"));
    }

    #[test]
    fn a_cursor_keeps_its_token_when_the_store_read_finds_nothing() {
        // A failed or empty store read is absence of information, not a
        // instruction to start over: falling back to `None` here would ask the
        // server for an initial sync.
        let mut cursor = SyncCursor::new(Some("s_launch".to_owned()));
        cursor.observe(None);
        assert_eq!(cursor.token(), Some("s_launch"));
    }

    #[test]
    fn a_cursor_never_rewinds_across_repeated_failures() {
        // Three errors in a row, each re-reading the same stored token: the
        // cursor must still be at the newest one, not back at launch.
        let mut cursor = SyncCursor::new(Some("s_launch".to_owned()));
        cursor.observe(Some("s_1".to_owned()));
        cursor.observe(None);
        cursor.observe(Some("s_2".to_owned()));
        cursor.observe(None);
        assert_eq!(cursor.token(), Some("s_2"));
    }
}

/// Stores as older SDK versions left them on disk, for tests of the upgrade.
#[cfg(test)]
pub(crate) mod test_fixtures {
    use std::path::Path;

    /// matrix-sdk-sqlite 0.9's event cache schema, version 3: its migrations
    /// 001–003, unchanged.
    const EVENT_CACHE_0_9: &str = r#"
        CREATE TABLE "kv" ("key" TEXT PRIMARY KEY NOT NULL, "value" BLOB NOT NULL);
        CREATE TABLE "media" (
            "uri" BLOB NOT NULL, "format" BLOB NOT NULL, "data" BLOB NOT NULL,
            "last_access" INTEGER NOT NULL, PRIMARY KEY ("uri", "format")
        );
        CREATE TABLE "lease_locks" (
            "key" TEXT PRIMARY KEY NOT NULL, "holder" TEXT NOT NULL, "expiration" REAL NOT NULL
        );
        CREATE TABLE "linked_chunks" (
            "id" INTEGER, "room_id" BLOB NOT NULL, "previous" INTEGER, "next" INTEGER,
            "type" TEXT CHECK("type" IN ('E', 'G')) NOT NULL
        );
        CREATE UNIQUE INDEX "linked_chunks_id_and_room_id" ON linked_chunks (id, room_id);
        CREATE TABLE "gaps" (
            "chunk_id" INTEGER NOT NULL, "room_id" BLOB NOT NULL, "prev_token" BLOB NOT NULL,
            FOREIGN KEY(chunk_id, room_id) REFERENCES linked_chunks(id, room_id) ON DELETE CASCADE
        );
        CREATE TABLE "events" (
            "chunk_id" INTEGER NOT NULL, "room_id" BLOB NOT NULL, "event_id" TEXT,
            "content" BLOB NOT NULL, "position" INTEGER NOT NULL,
            FOREIGN KEY(chunk_id, room_id) REFERENCES linked_chunks(id, room_id) ON DELETE CASCADE
        );
        INSERT INTO kv VALUES ('version', x'03');
        INSERT INTO linked_chunks VALUES (0, x'01', NULL, NULL, 'E');
        INSERT INTO events VALUES (0, x'01', '$event', x'00', 0);
        INSERT INTO media VALUES (x'01', x'01', x'00', 0);
    "#;

    /// Replace the event cache in `dir` with one matrix-sdk 0.9 could have
    /// left, holding one cached event and one cached media file. `duplicate`
    /// stores the event a second time, at the next position of the same chunk,
    /// as 0.9 could.
    pub(crate) fn write_0_9_event_cache(dir: &Path, duplicate: bool) {
        for suffix in ["", "-wal", "-shm"] {
            let _ = std::fs::remove_file(dir.join(format!("matrix-sdk-event-cache.sqlite3{suffix}")));
        }
        let db = rusqlite::Connection::open(dir.join("matrix-sdk-event-cache.sqlite3")).unwrap();
        db.execute_batch(EVENT_CACHE_0_9).unwrap();
        if duplicate {
            db.execute("INSERT INTO events VALUES (0, x'01', '$event', x'00', 1)", []).unwrap();
        }
    }
}
