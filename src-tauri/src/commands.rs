use crate::{
    config::{
        app_config::AppConfig,
        quarkrc::ParsedRc,
    },
    gif::GifResult,
    matrix::{
        client::{MatrixState, OwnProfile, SyncState},
        crypto::{CrossSigningInfo, KeyBackupStatus, VerificationStatus},
        emoji::EmojiPack,
        media::MediaDownload,
        reactions::ReactionGroup,
        relations::SendTarget,
        rooms::{CreateRoomOptions, PinnedEventInfo, PublicRoomInfo, ReadReceiptInfo, RoomInfo, RoomMemberInfo},
        spaces::SpaceChild,
        threads::ThreadRoot,
        timeline::{Caption, TimelineEvent, TimelinePage},
    },
    media_cache::CacheStats,
    notifications::NotificationConfig,
    CacheState, MediaServerState,
};
use crate::secrets::ReadError;
use matrix_sdk::Client;
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::sync::Mutex;
use tauri::{AppHandle, Manager, State};

/// Helper: clone the client out of the state so it doesn't hold the lock across awaits.
fn get_client(state: &State<'_, MatrixState>) -> Result<Client, String> {
    let guard = state.0.lock().map_err(|_| "State lock poisoned")?;
    guard.as_ref().cloned().ok_or_else(|| "Not logged in".to_string())
}

/// Open the encrypted message-search index for this session and install it in
/// managed state. Best-effort: a failure (keyring/SQLCipher issue, Android)
/// just leaves the index absent and search falls back to the event-cache scan,
/// so this never blocks login/restore. Runs the blocking open off the executor.
async fn open_search_index(app_handle: &AppHandle, data_dir: std::path::PathBuf, store_key: String) {
    let path = data_dir.join("search_index.sqlite3");
    match tokio::task::spawn_blocking(move || crate::search_index::SearchIndex::open(&path, &store_key))
        .await
    {
        Ok(Ok(idx)) => {
            if let Some(state) = app_handle.try_state::<crate::search_index::SearchIndexState>() {
                state.set(std::sync::Arc::new(idx));
                tracing::info!("Search index opened");
            }
        }
        Ok(Err(e)) => tracing::warn!("Search index unavailable: {e}"),
        Err(e) => tracing::warn!("Search index open task panicked: {e}"),
    }
}

/// Remove all matrix-sdk SQLite store files from the data directory.
/// Called on logout and before a fresh login to prevent crypto store conflicts
/// when switching accounts.
/// Does this path name one of the SQLite files that together make up "the store"?
///
/// A single definition, shared by `clear_store` and `store_exists` because those
/// two are exact opposites and a drift between them would be silent: a file type
/// one deletes but the other ignores makes a wiped store look present, and
/// `restore_session` trusts `store_exists` to tell it otherwise.
fn is_store_file(path: &Path) -> bool {
    path.extension().is_some_and(|e| e == "sqlite3" || e == "db")
}

fn clear_store(data_dir: &Path) {
    if let Ok(entries) = std::fs::read_dir(data_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if is_store_file(&path) {
                let _ = std::fs::remove_file(&path);
            }
        }
    }
}

/// Is there a store on disk for a restored session to open?
///
/// False means the data directory holds nothing `clear_store` would remove:
/// either no login has happened here yet, or the directory was wiped underneath
/// a keyring that outlived it.
fn store_exists(data_dir: &Path) -> bool {
    std::fs::read_dir(data_dir)
        .map(|entries| entries.flatten().any(|e| is_store_file(&e.path())))
        .unwrap_or(false)
}

/// Remove all local session state: the SQLite store files plus the keyring's
/// session and store-encryption key. Used on logout and before a fresh login so
/// switching accounts never reuses a prior account's encrypted store or key.
/// Synchronous (filesystem + blocking keyring I/O) — call inside `spawn_blocking`.
fn wipe_local_session(data_dir: &Path) {
    clear_store(data_dir);
    let _ = crate::secrets::clear_session(data_dir);
    let _ = crate::secrets::delete_store_key(data_dir);
}

// ─── Auth Commands ────────────────────────────────────────────────────────────

/// Pay off pusher deletes an earlier session could not complete — an opt-out
/// taken while logged out, or a cleanup that failed offline.
///
/// Detached on purpose: this is a debt owed to the homeserver, not something a
/// user waiting to see their rooms should block on, and nothing on screen
/// depends on the outcome.
fn settle_pending_pushers(
    client: matrix_sdk::Client,
    config_dir: std::path::PathBuf,
    app_handle: AppHandle,
) {
    tokio::spawn(async move {
        if let Err(e) = crate::push::retry_pending_deletes(&client, &config_dir).await {
            tracing::warn!("{e}");
        }

        // Ask the transport for an address if push is on and none ever arrived.
        // Enabling push before installing a distributor is the ordinary way that
        // happens, and nothing else would ever ask again.
        let config = crate::notifications::load_notification_config_from(&config_dir);
        // Seed the extension's copy of the privacy flags. `set_notification_config`
        // keeps it current afterwards; this is what puts it there at all on a
        // fresh install, or on the first launch of a build that added it.
        if let Err(e) = crate::secrets::write_nse_display(config.show_body, config.show_sender) {
            tracing::warn!(
                "Could not share display preferences with the notification extension: {e}"
            );
        }
        let has_endpoint = crate::push::load_push_state(&config_dir)
            .and_then(|state| state.endpoint)
            .is_some();
        if crate::push::should_request_endpoint(config.push_enabled, has_endpoint) {
            match crate::unifiedpush::subscribe_async(&app_handle).await {
                Ok(true) => tracing::info!("Asked the distributor for a push endpoint"),
                Ok(false) => tracing::info!("Push is on but no distributor is installed"),
                Err(e) => tracing::warn!("Could not reach a distributor: {e}"),
            }
        }
        // Register whatever address the transport left on disk. This is the one
        // path that recovers a distributor endpoint delivered to a process with
        // no session to register it against — without it, an endpoint rotation
        // while the user is logged out leaves push silently dead.
        #[cfg(target_os = "android")]
        if let Err(e) = crate::unifiedpush::register_stored_endpoint(&config_dir).await {
            tracing::warn!("Could not register the stored push endpoint: {e}");
        }
        // The same recovery on iOS, plus two things the Android path does not
        // need: it asks the OS for a token when push is on (nothing registers
        // for remote notifications at launch any more), and it picks up a token
        // parked in `apns.rs` by a callback that landed before `setup()` had
        // resolved a config dir to write it to.
        #[cfg(target_os = "ios")]
        if let Err(e) = crate::apns::register_stored_token(&config_dir).await {
            tracing::warn!("Could not register the stored APNs token: {e}");
        }
    });
}

#[tauri::command]
pub async fn login(
    state: State<'_, MatrixState>,
    sync_state: State<'_, SyncState>,
    paths: State<'_, crate::Paths>,
    app_handle: AppHandle,
    homeserver_url: String,
    username: String,
    password: String,
) -> Result<(), String> {
    let data_path = app_handle.path().app_data_dir()
        .map_err(|e| format!("Could not resolve app data dir: {e}"))?;

    // Refuse to start an encrypted session if secure storage is unreachable —
    // we never silently fall back to writing the session/key in plaintext.
    {
        let dp = data_path.clone();
        let available = tokio::task::spawn_blocking(move || crate::secrets::is_available(&dp))
            .await
            .map_err(|e| format!("secrets task failed: {e}"))?;
        if !available {
            return Err(crate::secrets::unavailable_message());
        }
    }

    // Fresh login: wipe any leftover local state (old store, key, session) so a
    // different account never inherits the previous one's encrypted store, then
    // mint a fresh store-encryption key for the new store.
    let store_key = {
        let dp = data_path.clone();
        tokio::task::spawn_blocking(move || {
            wipe_local_session(&dp);
            crate::secrets::get_or_create_store_key(&dp)
        })
        .await
        .map_err(|e| format!("secrets task failed: {e}"))??
    };

    let client = crate::matrix::client::build_client(&homeserver_url, data_path.clone(), &store_key).await?;
    let session = crate::matrix::client::login_with_password(&client, &username, &password).await?;

    // Hand the iOS notification service extension its own copy. It runs in a
    // separate process with no access to the keychain, so the app-group file is
    // the only channel it has. Best-effort: an unprovisioned app group costs a
    // notification its sender and room name, not the login.
    if let Err(e) =
        crate::secrets::write_nse_credentials(&session.homeserver_url, &session.access_token)
    {
        tracing::warn!("Could not share credentials with the notification extension: {e}");
    }

    // Persist the session in the OS keyring — it is never returned to the
    // frontend or written to localStorage.
    {
        let dp = data_path.clone();
        tokio::task::spawn_blocking(move || crate::secrets::save_session(&dp, &session))
            .await
            .map_err(|e| format!("secrets task failed: {e}"))??;
    }

    {
        let mut guard = state.0.lock().map_err(|_| "State lock poisoned")?;
        *guard = Some(client.clone());
    }
    // `handlers_registered` tracks the *current* client. We just built a fresh one
    // (which has no event handlers), so reset the flag — otherwise start_sync skips
    // registration and the new client's sync loop emits nothing, leaving the
    // frontend with no live updates after a re-login or page reload.
    *sync_state.handlers_registered.lock().map_err(|_| "Sync state lock poisoned")? = false;

    open_search_index(&app_handle, data_path.clone(), store_key.clone()).await;

    settle_pending_pushers(client.clone(), paths.config_dir.clone(), app_handle.clone());
    crate::matrix::client::start_sync(client, Some(app_handle), &sync_state).await;
    Ok(())
}

/// Outcome of a session-restore attempt. The discriminant tells the frontend
/// whether it is safe to wipe local state: only `Invalid` means "the stored
/// session is genuinely unusable, throw it away." `Unavailable` (a locked or
/// unreachable keyring) and `StoreUnavailable` (a store that won't open) must
/// **not** trigger a wipe, or a transient failure at startup would destroy the
/// encrypted SQLite crypto store on disk.
#[derive(Debug, PartialEq, Serialize)]
pub enum RestoreOutcome {
    /// A session was found and the client is now syncing.
    Restored,
    /// Nothing to restore (fresh install or pre-keyring upgrade) — show login.
    NoSession,
    /// Secure storage is locked/unreachable — show login with the unlock
    /// guidance, but leave all local state untouched so a retry can recover.
    Unavailable,
    /// The session and its key were read, but the local store they describe
    /// could not be opened or restored from (a failed schema migration,
    /// SQLCipher, lock or I/O error; see `open_stored_session`). Show login with
    /// a "nothing was deleted" note and leave all local state untouched.
    StoreUnavailable,
    /// A stored session existed but can't be used (missing key, corrupt stored
    /// value, a crypto store that belongs to another account) — the frontend
    /// should `clear_session` and show login.
    Invalid,
}

/// Restore a previously saved session from the OS keyring.
///
/// Never returns `Err` for an expected keyring/session condition — those map to
/// a `RestoreOutcome` so the frontend can tell a transient lock (`Unavailable`,
/// don't wipe) apart from a dead session (`Invalid`, wipe). `Err` is reserved
/// for unexpected internal failures (e.g. the blocking task panicking).
#[tauri::command]
pub async fn restore_session(
    state: State<'_, MatrixState>,
    sync_state: State<'_, SyncState>,
    paths: State<'_, crate::Paths>,
    app_handle: AppHandle,
) -> Result<RestoreOutcome, String> {
    let data_path = app_handle.path().app_data_dir()
        .map_err(|e| format!("Could not resolve app data dir: {e}"))?;

    // Secure storage unreachable/locked → do not touch anything. Wiping here on a
    // transient lock would delete the encrypted crypto store (forcing device
    // re-verification + full re-sync). Tell the frontend to show login instead.
    {
        let dp = data_path.clone();
        let available = tokio::task::spawn_blocking(move || crate::secrets::is_available(&dp))
            .await
            .map_err(|e| format!("secrets task failed: {e}"))?;
        if !available {
            return Ok(RestoreOutcome::Unavailable);
        }
    }

    // Load the saved session. A storage failure is treated as transient
    // (Unavailable, non-destructive) rather than wiping. A value that was read
    // but can't be parsed is not: no retry will read it differently, and the
    // frontend keeps retrying `Unavailable` on iOS and tells the user the
    // session will come back.
    let session = {
        let dp = data_path.clone();
        match tokio::task::spawn_blocking(move || crate::secrets::load_session(&dp))
            .await
            .map_err(|e| format!("secrets task failed: {e}"))?
        {
            Ok(s) => s,
            Err(ReadError::Storage(_)) => return Ok(RestoreOutcome::Unavailable),
            Err(ReadError::Corrupt(e)) => {
                tracing::warn!("Discarding the stored session: {e}");
                return Ok(RestoreOutcome::Invalid);
            }
        }
    };

    let Some(session) = session else {
        // Nothing to restore. Proactively wipe any orphaned store left by an
        // older (pre-encryption) version: without a key/session it is unusable,
        // and leaving it keeps plaintext crypto/state data on disk.
        let dp = data_path.clone();
        let _ = tokio::task::spawn_blocking(move || clear_store(&dp)).await;
        return Ok(RestoreOutcome::NoSession);
    };

    // The store-encryption key must accompany the saved session.
    let store_key = {
        let dp = data_path.clone();
        match tokio::task::spawn_blocking(move || crate::secrets::get_store_key(&dp))
            .await
            .map_err(|e| format!("secrets task failed: {e}"))?
        {
            Ok(Some(k)) => k,
            // Keyring read failed → transient, don't wipe.
            Err(ReadError::Storage(_)) => return Ok(RestoreOutcome::Unavailable),
            // A key that isn't even UTF-8 can't decrypt the store.
            Err(ReadError::Corrupt(e)) => {
                tracing::warn!("Discarding the stored session: store key {e}");
                return Ok(RestoreOutcome::Invalid);
            }
            // Session present but its key is gone → the on-disk store can't be
            // decrypted, so it's dead weight. Safe to discard.
            Ok(None) => return Ok(RestoreOutcome::Invalid),
        }
    };

    // Session and key both survived, but the store they describe did not.
    //
    // On iOS this is the reinstall case: the Keychain outlives an app delete
    // while the container does not, and `dir_tag` is deliberately constant
    // there, so the session is found again under a data directory that no
    // longer holds anything. Falling through would hand `sqlite_store` a key
    // for a store that isn't there, and it would create a fresh empty one and
    // report a perfectly successful restore — logged in, with no Megolm keys,
    // no cross-signing, and every encrypted room undecryptable, against an
    // access token the homeserver still honours. That state cannot heal; only
    // a fresh login can.
    //
    // `Invalid` is exactly the outcome for it: the frontend already responds by
    // clearing and showing login. Deliberately not gated to iOS — desktop
    // reaches the same state whenever a data directory is removed without the
    // keyring being cleared, and PR CI type-checks Linux alone, so a
    // platform-gated version of this would first be exercised at release.
    if !store_exists(&data_path) {
        return Ok(RestoreOutcome::Invalid);
    }

    let client = match open_stored_session(&session, data_path.clone(), &store_key).await {
        Ok(c) => c,
        Err(outcome) => return Ok(outcome),
    };

    // Refresh the extension's copy on every restore, not just at login: nothing
    // else rewrites it, so a device that logged in once and has been restoring
    // ever since would otherwise be left with whatever the app group held the
    // first time — including nothing at all, on a build that predates this.
    if let Err(e) =
        crate::secrets::write_nse_credentials(&session.homeserver_url, &session.access_token)
    {
        tracing::warn!("Could not share credentials with the notification extension: {e}");
    }

    {
        let mut guard = state.0.lock().map_err(|_| "State lock poisoned")?;
        *guard = Some(client.clone());
    }
    // Fresh client → reset the handler-registration guard so start_sync re-registers
    // event handlers on it. Without this, a page reload (which rebuilds the client
    // and calls restore_session again) leaves the new sync loop with no handlers,
    // so no messages/typing/badges reach the frontend until a full app restart.
    *sync_state.handlers_registered.lock().map_err(|_| "Sync state lock poisoned")? = false;

    open_search_index(&app_handle, data_path.clone(), store_key.clone()).await;

    settle_pending_pushers(client.clone(), paths.config_dir.clone(), app_handle.clone());
    crate::matrix::client::start_sync(client, Some(app_handle), &sync_state).await;
    Ok(RestoreOutcome::Restored)
}

/// Build a client over the stored data and restore the stored session onto it.
/// The `Err` is the outcome to report, and it is `Invalid`, the one that has
/// the frontend wipe everything, only when no retry could ever succeed.
///
/// A client that fails to *build* is never that. Since matrix-sdk 0.20,
/// `ClientBuilder::build` opens the SQLite stores and runs their schema
/// migrations, the 0.9 → 0.20 ones included on the first launch after the
/// upgrade. SQLCipher, cross-process-lock and I/O errors surface there too, and
/// so does a store key that doesn't decrypt the store. None of them means the
/// data on disk is bad, and wiping it would cost this device's Megolm and
/// cross-signing keys for good. So they report `StoreUnavailable` and leave
/// everything in place; a fresh login is the user's call, and it wipes then.
async fn open_stored_session(
    session: &crate::matrix::client::SessionInfo,
    data_path: std::path::PathBuf,
    store_key: &str,
) -> Result<Client, RestoreOutcome> {
    use crate::matrix::client::RestoreError;

    // Checked here, not left to `build_client`, so that only a stored value
    // that can't be read is `Invalid` — matching a session whose JSON won't
    // parse — and a build failure never is.
    if let Err(e) = session.homeserver_url.parse::<url::Url>() {
        tracing::warn!("Discarding the stored session: homeserver URL {e}");
        return Err(RestoreOutcome::Invalid);
    }

    let client = crate::matrix::client::build_client(&session.homeserver_url, data_path, store_key)
        .await
        .map_err(|e| {
            tracing::error!("Could not open the local store; leaving it in place: {e}");
            RestoreOutcome::StoreUnavailable
        })?;

    match crate::matrix::client::restore_session_from_info(&client, session).await {
        Ok(()) => Ok(client),
        Err(RestoreError::Unusable(e)) => {
            tracing::warn!("Discarding the stored session: {e}");
            Err(RestoreOutcome::Invalid)
        }
        Err(RestoreError::Failed(e)) => {
            tracing::error!("Could not restore the stored session; leaving it in place: {e}");
            Err(RestoreOutcome::StoreUnavailable)
        }
    }
}

/// Start the background sync loop and register push-event handlers.
///
/// The frontend should call this command after a successful login or session
/// restore if it needs to restart sync (e.g., after the app was suspended).
/// If a sync loop is already running it is aborted first — only one loop is
/// ever active at a time to avoid flooding the homeserver with duplicate
/// requests (which can trigger exponential backoff overflow in Synapse's
/// E2EE key upload worker).
#[tauri::command]
pub async fn start_sync(
    state: State<'_, MatrixState>,
    sync_state: State<'_, SyncState>,
    app_handle: AppHandle,
) -> Result<(), String> {
    let client = get_client(&state)?;
    crate::matrix::client::start_sync(client, Some(app_handle), &sync_state).await;
    Ok(())
}

#[tauri::command]
pub async fn logout(
    state: State<'_, MatrixState>,
    sync_state: State<'_, SyncState>,
    paths: State<'_, crate::Paths>,
    colors: State<'_, crate::matrix::user_colors::UserColorState>,
    app_handle: AppHandle,
) -> Result<(), String> {
    // Other people's colors as this account saw them go with the account.
    colors.0.clear();
    // Abort the sync loop before logging out to stop all background requests.
    {
        let mut guard = sync_state.handle.lock().map_err(|_| "SyncState lock poisoned")?;
        if let Some(handle) = guard.take() {
            handle.abort();
        }
    }
    // Nothing is syncing now, so a push arriving mid-logout must not stand down
    // waiting for a loop that is gone. (Its own session check is what stops it
    // acting on a logged-out account.)
    crate::push_wake::set_warm_sync_active(false);
    // Reset handler registration flag so a fresh login re-registers handlers
    // on the new client instance.
    {
        let mut registered = sync_state.handlers_registered.lock().map_err(|_| "SyncState lock poisoned")?;
        *registered = false;
    }

    let client = {
        let mut guard = state.0.lock().map_err(|_| "State lock poisoned")?;
        guard.take()
    };

    if let Some(c) = client {
        // Remove the pusher while the token that owns it still works. After
        // revocation nothing can delete it, and the homeserver would go on
        // pushing every message to an endpoint that no longer resolves to a
        // logged-in session. Best-effort: a failure here is recorded as owed
        // and retried on the next login, and must not block the logout.
        if let Err(e) = crate::push::unregister(&c, &paths.config_dir).await {
            tracing::warn!("Deferring pusher removal on logout: {e}");
        }
        // Best-effort server-side token revocation; don't fail if the network is down.
        let _ = c.matrix_auth().logout().await;
    }

    // Always clear local session state (SQLite store + keyring session + store
    // key) so the next login starts clean, regardless of whether the server-side
    // revocation succeeded.
    if let Ok(data_path) = app_handle.path().app_data_dir() {
        let _ = tokio::task::spawn_blocking(move || wipe_local_session(&data_path)).await;
    }
    // push.json lives in the config dir, so `wipe_local_session` does not touch
    // it. Whatever survived the unregister above belonged to the revoked token
    // and is unreachable now — keeping it would only convince the next login it
    // was already registered.
    crate::push::forget_local_registrations(&paths.config_dir);
    // Nor does it touch the app group, which is outside the data dir entirely.
    // An access token left in a container another process can read is a leak,
    // not untidiness.
    crate::secrets::clear_nse_credentials();

    Ok(())
}

/// Clear local session state without contacting the server. The frontend calls
/// this when `restore_session` fails (stale token, missing key, keyring error)
/// so the next launch starts from a clean login rather than looping on the bad
/// session.
#[tauri::command]
pub async fn clear_session(
    paths: State<'_, crate::Paths>,
    colors: State<'_, crate::matrix::user_colors::UserColorState>,
    app_handle: AppHandle,
) -> Result<(), String> {
    colors.0.clear();
    if let Ok(data_path) = app_handle.path().app_data_dir() {
        let _ = tokio::task::spawn_blocking(move || wipe_local_session(&data_path)).await;
    }
    // No usable token means no way to delete the pushers this session
    // registered — and the homeserver drops them with the token anyway. Holding
    // the records would only make the next login think it was already
    // registered and skip registering at all.
    crate::push::forget_local_registrations(&paths.config_dir);
    crate::secrets::clear_nse_credentials();
    Ok(())
}

// ─── Room Commands ────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn get_rooms(
    state: State<'_, MatrixState>,
    recency: State<'_, crate::matrix::rooms::RecencyState>,
) -> Result<Vec<RoomInfo>, String> {
    let client = get_client(&state)?;
    crate::matrix::rooms::get_rooms(&client, &recency).await
}

/// The account's room-list tab definitions (`tel.quark.room_views`), or null.
#[tauri::command]
pub async fn get_room_views(state: State<'_, MatrixState>) -> Result<serde_json::Value, String> {
    let client = get_client(&state)?;
    Ok(crate::matrix::room_views::get_room_views(&client).await)
}

/// The account's tab definitions as the homeserver has them, or null. A
/// request; the view store makes it once before its first write.
#[tauri::command]
pub async fn fetch_room_views(state: State<'_, MatrixState>) -> Result<serde_json::Value, String> {
    let client = get_client(&state)?;
    crate::matrix::room_views::fetch_room_views(&client).await
}

#[tauri::command]
pub async fn set_room_views(state: State<'_, MatrixState>, content: serde_json::Value) -> Result<(), String> {
    let client = get_client(&state)?;
    crate::matrix::room_views::set_room_views(&client, &content).await
}

/// Add (`on`) or remove one `m.tag` on a room.
#[tauri::command]
pub async fn set_room_tag(
    state: State<'_, MatrixState>,
    room_id: String,
    tag: String,
    on: bool,
) -> Result<(), String> {
    let client = get_client(&state)?;
    crate::matrix::room_views::set_room_tag(&client, &room_id, &tag, on).await
}

/// Resolve the existing DM room shared with `user_id` from the account's
/// `m.direct` mapping, or `None` when there is none to open.
///
/// Local store read only — see `rooms::find_dm_room`.
#[tauri::command]
pub async fn find_dm_room(
    state: State<'_, MatrixState>,
    recency: State<'_, crate::matrix::rooms::RecencyState>,
    user_id: String,
) -> Result<Option<String>, String> {
    let client = get_client(&state)?;
    Ok(crate::matrix::rooms::find_dm_room(&client, &user_id, &recency))
}

#[tauri::command]
pub async fn get_room_members(
    state: State<'_, MatrixState>,
    room_id: String,
) -> Result<Vec<RoomMemberInfo>, String> {
    let client = get_client(&state)?;
    crate::matrix::rooms::get_room_members(&client, &room_id).await
}

#[tauri::command]
pub async fn join_room(
    state: State<'_, MatrixState>,
    room_id_or_alias: String,
) -> Result<String, String> {
    let client = get_client(&state)?;
    crate::matrix::rooms::join_room(&client, &room_id_or_alias).await
}

#[tauri::command]
pub async fn leave_room(
    state: State<'_, MatrixState>,
    room_id: String,
) -> Result<(), String> {
    let client = get_client(&state)?;
    crate::matrix::rooms::leave_room(&client, &room_id).await
}

#[tauri::command]
pub async fn create_room(
    state: State<'_, MatrixState>,
    options: CreateRoomOptions,
) -> Result<String, String> {
    let client = get_client(&state)?;
    crate::matrix::rooms::create_room(&client, options).await
}

/// Pending invites (rooms in the invited state). Local store read only.
#[tauri::command]
pub async fn get_invites(
    state: State<'_, MatrixState>,
) -> Result<Vec<crate::matrix::invites::InviteInfo>, String> {
    let client = get_client(&state)?;
    crate::matrix::invites::get_invites(&client).await
}

#[tauri::command]
pub async fn accept_invite(
    state: State<'_, MatrixState>,
    room_id: String,
) -> Result<String, String> {
    let client = get_client(&state)?;
    crate::matrix::invites::accept_invite(&client, &room_id).await
}

#[tauri::command]
pub async fn decline_invite(
    state: State<'_, MatrixState>,
    room_id: String,
) -> Result<(), String> {
    let client = get_client(&state)?;
    crate::matrix::invites::decline_invite(&client, &room_id).await
}

#[tauri::command]
pub async fn get_room_nickname(
    state: State<'_, MatrixState>,
    room_id: String,
) -> Result<Option<String>, String> {
    let client = get_client(&state)?;
    crate::matrix::rooms::get_room_nickname(&client, &room_id).await
}

/// Set (or with `None`, reset to the global name) this account's display name
/// in one room.
#[tauri::command]
pub async fn set_room_nickname(
    state: State<'_, MatrixState>,
    room_id: String,
    nickname: Option<String>,
) -> Result<(), String> {
    let client = get_client(&state)?;
    crate::matrix::rooms::set_room_nickname(&client, &room_id, nickname).await
}

#[tauri::command]
pub async fn mark_room_read(
    state: State<'_, MatrixState>,
    config_state: State<'_, Mutex<AppConfig>>,
    room_id: String,
) -> Result<(), String> {
    let client = get_client(&state)?;
    // Respect the "send my read receipts" privacy setting; default to sending
    // the public receipt if the config lock is somehow unavailable.
    let send_public = config_state
        .lock()
        .map(|c| c.general.send_read_receipts)
        .unwrap_or(true);
    crate::matrix::rooms::mark_room_read(&client, &room_id, send_public).await
}

/// Announce that the user is (or has stopped) typing in a room. The frontend
/// decides when (`src/app/typing.ts`) and already skips announcing when the
/// user has opted out; the opt-out is enforced here as well, since the
/// frontend's copy of the setting arrives after startup. A stop always passes
/// through, which covers opting out mid-sentence — and needs no config read,
/// so a poisoned config lock refuses announcements without blocking stops.
#[tauri::command]
pub async fn set_typing(
    state: State<'_, MatrixState>,
    config_state: State<'_, Mutex<AppConfig>>,
    room_id: String,
    typing: bool,
) -> Result<(), String> {
    if typing {
        let enabled = config_state
            .lock()
            .map_err(|_| "App config lock poisoned")?
            .general
            .send_typing_notifications;
        if !enabled {
            return Ok(());
        }
    }
    let client = get_client(&state)?;
    crate::matrix::rooms::set_typing(&client, &room_id, typing).await
}

/// Load other members' latest public read positions for a room (initial seed).
#[tauri::command]
pub async fn get_room_receipts(
    state: State<'_, MatrixState>,
    room_id: String,
) -> Result<Vec<ReadReceiptInfo>, String> {
    let client = get_client(&state)?;
    crate::matrix::rooms::get_room_receipts(&client, &room_id).await
}

/// Get pinned events for a room.
#[tauri::command]
pub async fn get_pinned_events(
    state: State<'_, MatrixState>,
    room_id: String,
) -> Result<Vec<PinnedEventInfo>, String> {
    let client = get_client(&state)?;
    crate::matrix::rooms::get_pinned_events(&client, &room_id).await
}

/// Search the public room directory.
#[tauri::command]
pub async fn search_room_directory(
    state: State<'_, MatrixState>,
    filter: Option<String>,
    limit: Option<u32>,
) -> Result<Vec<PublicRoomInfo>, String> {
    let client = get_client(&state)?;
    crate::matrix::rooms::search_room_directory(&client, filter, limit).await
}

// ─── Room Settings Commands ───────────────────────────────────────────────────

#[tauri::command]
pub async fn get_power_levels(
    state: State<'_, MatrixState>,
    room_id: String,
) -> Result<crate::matrix::rooms::PowerLevels, String> {
    let client = get_client(&state)?;
    crate::matrix::rooms::get_power_levels(&client, &room_id).await
}

#[tauri::command]
pub async fn set_power_levels(
    state: State<'_, MatrixState>,
    room_id: String,
    levels: crate::matrix::rooms::PowerLevels,
) -> Result<(), String> {
    let client = get_client(&state)?;
    crate::matrix::rooms::set_power_levels(&client, &room_id, levels).await
}

#[tauri::command]
pub async fn set_room_name(
    state: State<'_, MatrixState>,
    room_id: String,
    name: String,
) -> Result<(), String> {
    let client = get_client(&state)?;
    crate::matrix::rooms::set_room_name(&client, &room_id, name).await
}

#[tauri::command]
pub async fn set_room_topic(
    state: State<'_, MatrixState>,
    room_id: String,
    topic: String,
) -> Result<(), String> {
    let client = get_client(&state)?;
    crate::matrix::rooms::set_room_topic(&client, &room_id, topic).await
}

#[tauri::command]
pub async fn set_room_join_rule(
    state: State<'_, MatrixState>,
    room_id: String,
    rule: String,
) -> Result<(), String> {
    let client = get_client(&state)?;
    crate::matrix::rooms::set_room_join_rule(&client, &room_id, &rule).await
}

#[tauri::command]
pub async fn set_room_direct(
    state: State<'_, MatrixState>,
    room_id: String,
    is_direct: bool,
) -> Result<(), String> {
    let client = get_client(&state)?;
    crate::matrix::rooms::set_room_direct(&client, &room_id, is_direct).await
}

#[tauri::command]
pub async fn set_room_history_visibility(
    state: State<'_, MatrixState>,
    room_id: String,
    visibility: String,
) -> Result<(), String> {
    let client = get_client(&state)?;
    crate::matrix::rooms::set_room_history_visibility(&client, &room_id, &visibility).await
}

#[tauri::command]
pub async fn get_room_state_events(
    state: State<'_, MatrixState>,
    room_id: String,
) -> Result<Vec<crate::matrix::rooms::RawStateEvent>, String> {
    let client = get_client(&state)?;
    crate::matrix::rooms::get_room_state_events(&client, &room_id).await
}

#[tauri::command]
pub async fn get_raw_event(
    state: State<'_, MatrixState>,
    room_id: String,
    event_id: String,
) -> Result<String, String> {
    let client = get_client(&state)?;
    crate::matrix::rooms::get_raw_event(&client, &room_id, &event_id).await
}

// ─── Timeline Commands ────────────────────────────────────────────────────────

#[tauri::command]
pub async fn get_timeline(
    state: State<'_, MatrixState>,
    room_id: String,
    limit: Option<usize>,
    before: Option<String>,
) -> Result<TimelinePage, String> {
    let client = get_client(&state)?;
    crate::matrix::timeline::get_timeline(&client, &room_id, limit.unwrap_or(50), before).await
}

#[tauri::command]
pub async fn get_event_context(
    state: State<'_, MatrixState>,
    room_id: String,
    event_id: String,
    context_size: Option<usize>,
) -> Result<crate::matrix::timeline::EventContextPage, String> {
    let client = get_client(&state)?;
    crate::matrix::timeline::get_event_context(&client, &room_id, &event_id, context_size.unwrap_or(25)).await
}

/// Try undecryptable events again, now that their room has received keys.
#[tauri::command]
pub async fn decrypt_events(
    state: State<'_, MatrixState>,
    room_id: String,
    sources: Vec<String>,
) -> Result<Vec<crate::matrix::timeline::DecryptedEvent>, String> {
    let client = get_client(&state)?;
    crate::matrix::timeline::decrypt_events(&client, &room_id, sources).await
}

/// A single message by ID, for resolving an out-of-window reply target.
#[tauri::command]
pub async fn get_event(
    state: State<'_, MatrixState>,
    room_id: String,
    event_id: String,
) -> Result<Option<crate::matrix::timeline::TimelineEvent>, String> {
    let client = get_client(&state)?;
    crate::matrix::timeline::get_event(&client, &room_id, &event_id).await
}

#[tauri::command]
pub async fn paginate_forward(
    state: State<'_, MatrixState>,
    room_id: String,
    after: String,
    limit: Option<usize>,
) -> Result<crate::matrix::timeline::TimelineForwardPage, String> {
    let client = get_client(&state)?;
    crate::matrix::timeline::paginate_forward(&client, &room_id, after, limit.unwrap_or(50)).await
}

/// Open a room's live timeline via the raw `room.messages()` API (transient,
/// bounded — does not persist into the event cache). Fetches the most recent
/// `limit` events and remembers the backward-pagination token for subsequent
/// `load_older_timeline` calls. Cancels any in-flight search first so the open
/// isn't queued behind a long scan.
#[tauri::command]
pub async fn open_room_timeline(
    state: State<'_, MatrixState>,
    search_state: State<'_, crate::matrix::client::SearchState>,
    tokens: State<'_, crate::matrix::client::TimelineTokens>,
    room_id: String,
    limit: Option<usize>,
) -> Result<crate::matrix::timeline::CachedTimelinePage, String> {
    let client = get_client(&state)?;
    search_state.0.store(true, std::sync::atomic::Ordering::Relaxed);
    let page =
        crate::matrix::timeline::get_timeline(&client, &room_id, limit.unwrap_or(100), None).await?;
    let reached_start = page.prev_batch.is_none();
    tokens.0.lock().await.insert(room_id.clone(), page.prev_batch);
    Ok(crate::matrix::timeline::CachedTimelinePage { events: page.events, reached_start })
}

/// Load older history for the live timeline via raw `room.messages()`, resuming
/// from the stored backward-pagination token, and return the newly-fetched
/// events (oldest-first) for prepending.
#[tauri::command]
pub async fn load_older_timeline(
    state: State<'_, MatrixState>,
    tokens: State<'_, crate::matrix::client::TimelineTokens>,
    room_id: String,
    batch_size: Option<usize>,
) -> Result<crate::matrix::timeline::CachedTimelinePage, String> {
    let client = get_client(&state)?;

    // Resume from the token left by the last open/load. A missing entry or a
    // stored `None` means we've already reached the start of history.
    let before = match tokens.0.lock().await.get(&room_id) {
        Some(Some(tok)) => tok.clone(),
        _ => {
            return Ok(crate::matrix::timeline::CachedTimelinePage {
                events: Vec::new(),
                reached_start: true,
            })
        }
    };

    let page =
        crate::matrix::timeline::get_timeline(&client, &room_id, batch_size.unwrap_or(300), Some(before))
            .await?;
    let reached_start = page.prev_batch.is_none();
    tokens.0.lock().await.insert(room_id.clone(), page.prev_batch);
    Ok(crate::matrix::timeline::CachedTimelinePage { events: page.events, reached_start })
}

/// Tier 2 — search locally cached/persisted events (offline, fast).
#[tauri::command]
pub async fn search_room_cache(
    state: State<'_, MatrixState>,
    index_state: State<'_, crate::search_index::SearchIndexState>,
    room_id: String,
    query: String,
) -> Result<Vec<TimelineEvent>, String> {
    let client = get_client(&state)?;
    let index = index_state.get();
    crate::matrix::timeline::search_room_cache(&client, &room_id, &query, index.as_deref()).await
}

/// Tiers 3/4 — streaming server-side search. Emits hits/progress as Tauri
/// events; resolves with a summary when the scan ends. Resets the cancel flag
/// on entry so a prior cancel doesn't abort this run.
#[tauri::command]
pub async fn search_room_messages(
    state: State<'_, MatrixState>,
    search_state: State<'_, crate::matrix::client::SearchState>,
    pagination_lock: State<'_, crate::matrix::client::PaginationLock>,
    index_state: State<'_, crate::search_index::SearchIndexState>,
    app_handle: AppHandle,
    room_id: String,
    query: String,
    until_ts: Option<u64>,
    max_events: Option<u32>,
) -> Result<crate::matrix::timeline::SearchSummary, String> {
    let client = get_client(&state)?;
    let index = index_state.get();
    // Ask any in-flight scan to stop, then serialize on the shared paginator.
    // Reset our own cancel flag only *after* acquiring the lock, so the prior
    // scan (which we just signalled) isn't confused with this fresh run.
    search_state.0.store(true, std::sync::atomic::Ordering::Relaxed);
    let _guard = pagination_lock.0.lock().await;
    search_state.0.store(false, std::sync::atomic::Ordering::Relaxed);
    crate::matrix::timeline::search_messages(
        &client,
        &app_handle,
        &room_id,
        &query,
        until_ts,
        max_events,
        &search_state.0,
        index.as_deref(),
    )
    .await
}

/// Request cancellation of an in-progress server-side search.
#[tauri::command]
pub async fn cancel_room_search(
    search_state: State<'_, crate::matrix::client::SearchState>,
) -> Result<(), String> {
    search_state.0.store(true, std::sync::atomic::Ordering::Relaxed);
    Ok(())
}

/// Last-known total event count for a room, recorded by a prior completed
/// entire-history search (now stored in the search index). `None` if no full
/// scan has run yet, or the index is unavailable. Lets the search dialog show a
/// real percentage bar for the "entire history" tier.
#[tauri::command]
pub async fn get_room_scan_total(
    index_state: State<'_, crate::search_index::SearchIndexState>,
    room_id: String,
) -> Result<Option<u64>, String> {
    Ok(index_state.get().and_then(|idx| idx.room_total(&room_id).ok().flatten()))
}

#[tauri::command]
pub async fn send_message(
    state: State<'_, MatrixState>,
    room_id: String,
    body: String,
    formatted_body: Option<String>,
    in_reply_to: Option<String>,
) -> Result<String, String> {
    let client = get_client(&state)?;
    crate::matrix::timeline::send_message(&client, &room_id, &body, formatted_body.as_deref(), in_reply_to.as_deref()).await
}

#[tauri::command]
pub async fn edit_message(
    state: State<'_, MatrixState>,
    room_id: String,
    event_id: String,
    new_body: String,
    new_formatted_body: Option<String>,
) -> Result<String, String> {
    let client = get_client(&state)?;
    crate::matrix::timeline::edit_message(&client, &room_id, &event_id, &new_body, new_formatted_body.as_deref()).await
}

#[tauri::command]
pub async fn redact_message(
    state: State<'_, MatrixState>,
    room_id: String,
    event_id: String,
    reason: Option<String>,
) -> Result<String, String> {
    let client = get_client(&state)?;
    crate::matrix::timeline::redact_message(&client, &room_id, &event_id, reason.as_deref()).await
}

#[tauri::command]
pub async fn get_message_revisions(
    state: State<'_, MatrixState>,
    room_id: String,
    event_id: String,
) -> Result<Vec<crate::matrix::timeline::TimelineEvent>, String> {
    let client = get_client(&state)?;
    crate::matrix::timeline::get_message_revisions(&client, &room_id, &event_id).await
}

// ─── Reaction Commands ────────────────────────────────────────────────────────

#[tauri::command]
pub async fn send_reaction(
    state: State<'_, MatrixState>,
    room_id: String,
    event_id: String,
    key: String,
) -> Result<String, String> {
    let client = get_client(&state)?;
    crate::matrix::reactions::send_reaction(&client, &room_id, &event_id, &key).await
}

#[tauri::command]
pub async fn get_reactions(
    state: State<'_, MatrixState>,
    room_id: String,
    event_id: String,
) -> Result<Vec<ReactionGroup>, String> {
    let client = get_client(&state)?;
    crate::matrix::reactions::get_reactions(&client, &room_id, &event_id).await
}

// ─── Emoji Commands ───────────────────────────────────────────────────────────

#[tauri::command]
pub async fn get_emoji_packs(
    state: State<'_, MatrixState>,
    room_id: Option<String>,
) -> Result<Vec<EmojiPack>, String> {
    let client = get_client(&state)?;
    crate::matrix::emoji::get_emoji_packs(&client, room_id.as_deref()).await
}

// ─── Pack Management Commands (#12) ───────────────────────────────────────────
//
// One command per kind of edit; each re-reads the pack from the server and
// patches only what it changes (see matrix/packs.rs).

use crate::matrix::packs::{
    AddImagesResult, EditablePack, FavoritePack, MetaPatchArg, NewImageArg, PackLocation, RoomPacks,
};

#[tauri::command]
pub async fn get_user_pack(state: State<'_, MatrixState>) -> Result<EditablePack, String> {
    let client = get_client(&state)?;
    crate::matrix::packs::get_user_pack(&client).await
}

#[tauri::command]
pub async fn get_room_packs(state: State<'_, MatrixState>, room_id: String) -> Result<RoomPacks, String> {
    let client = get_client(&state)?;
    crate::matrix::packs::get_room_packs(&client, &room_id).await
}

#[tauri::command]
pub async fn get_favorite_packs(state: State<'_, MatrixState>) -> Result<Vec<FavoritePack>, String> {
    let client = get_client(&state)?;
    crate::matrix::packs::get_favorite_packs(&client).await
}

#[tauri::command]
pub async fn upload_pack_media(
    state: State<'_, MatrixState>,
    data_base64: String,
    mimetype: String,
) -> Result<String, String> {
    let client = get_client(&state)?;
    crate::matrix::packs::upload_pack_media(&client, &data_base64, &mimetype).await
}

#[tauri::command]
pub async fn add_pack_images(
    state: State<'_, MatrixState>,
    location: PackLocation,
    images: Vec<NewImageArg>,
) -> Result<AddImagesResult, String> {
    let client = get_client(&state)?;
    crate::matrix::packs::add_pack_images(&client, &location, images).await
}

#[tauri::command]
pub async fn rename_pack_image(
    state: State<'_, MatrixState>,
    location: PackLocation,
    from: String,
    to: String,
) -> Result<EditablePack, String> {
    let client = get_client(&state)?;
    crate::matrix::packs::rename_pack_image(&client, &location, &from, &to).await
}

#[tauri::command]
pub async fn set_pack_image_usage(
    state: State<'_, MatrixState>,
    location: PackLocation,
    shortcode: String,
    usage: Option<Vec<String>>,
) -> Result<EditablePack, String> {
    let client = get_client(&state)?;
    crate::matrix::packs::set_pack_image_usage(&client, &location, &shortcode, usage).await
}

#[tauri::command]
pub async fn set_pack_image_body(
    state: State<'_, MatrixState>,
    location: PackLocation,
    shortcode: String,
    body: Option<String>,
) -> Result<EditablePack, String> {
    let client = get_client(&state)?;
    crate::matrix::packs::set_pack_image_body(&client, &location, &shortcode, body).await
}

#[tauri::command]
pub async fn remove_pack_image(
    state: State<'_, MatrixState>,
    location: PackLocation,
    shortcode: String,
) -> Result<EditablePack, String> {
    let client = get_client(&state)?;
    crate::matrix::packs::remove_pack_image(&client, &location, &shortcode).await
}

#[tauri::command]
pub async fn set_pack_meta(
    state: State<'_, MatrixState>,
    location: PackLocation,
    patch: MetaPatchArg,
) -> Result<EditablePack, String> {
    let client = get_client(&state)?;
    crate::matrix::packs::set_pack_meta(&client, &location, patch).await
}

#[tauri::command]
pub async fn create_room_pack(
    state: State<'_, MatrixState>,
    room_id: String,
    display_name: String,
) -> Result<EditablePack, String> {
    let client = get_client(&state)?;
    crate::matrix::packs::create_room_pack(&client, &room_id, &display_name).await
}

#[tauri::command]
pub async fn delete_room_pack(
    state: State<'_, MatrixState>,
    room_id: String,
    state_key: String,
) -> Result<(), String> {
    let client = get_client(&state)?;
    crate::matrix::packs::delete_room_pack(&client, &room_id, &state_key).await
}

#[tauri::command]
pub async fn set_pack_favorite(
    state: State<'_, MatrixState>,
    room_id: String,
    state_key: String,
    favorite: bool,
) -> Result<(), String> {
    let client = get_client(&state)?;
    crate::matrix::packs::set_pack_favorite(&client, &room_id, &state_key, favorite).await
}

// ─── Sticker Commands ─────────────────────────────────────────────────────────

#[tauri::command]
pub async fn get_sticker_packs(
    state: State<'_, MatrixState>,
    room_id: Option<String>,
) -> Result<Vec<EmojiPack>, String> {
    let client = get_client(&state)?;
    crate::matrix::stickers::get_sticker_packs(&client, room_id.as_deref()).await
}

// ─── Media Commands ───────────────────────────────────────────────────────────

#[tauri::command]
pub async fn download_media(
    state: State<'_, MatrixState>,
    cache_state: State<'_, CacheState>,
    mxc_url: String,
    thumbnail: bool,
    thumbnail_width: Option<u32>,
    thumbnail_height: Option<u32>,
    encryption_info: Option<String>,
) -> Result<MediaDownload, String> {
    let client = get_client(&state)?;
    crate::matrix::media::download_media_with_cache(
        &client,
        &mxc_url,
        thumbnail,
        thumbnail_width,
        thumbnail_height,
        Some(&cache_state.0),
        encryption_info.as_deref(),
    )
    .await
}

#[tauri::command]
pub async fn upload_media(
    state: State<'_, MatrixState>,
    file_path: String,
) -> Result<String, String> {
    let client = get_client(&state)?;
    crate::matrix::media::upload_file(&client, &file_path).await
}

/// Map a media MIME type to a file extension. Returns "bin" for unknown types.
fn ext_for_media_mime(mime: &str) -> &'static str {
    match mime {
        "video/mp4" | "video/x-m4v" => "mp4",
        "video/webm" => "webm",
        "video/ogg" => "ogv",
        "video/quicktime" => "mov",
        "video/x-matroska" => "mkv",
        "video/x-msvideo" => "avi",
        "audio/mpeg" => "mp3",
        "audio/ogg" => "ogg",
        "audio/wav" => "wav",
        "audio/flac" => "flac",
        _ => "bin",
    }
}

/// If `filename` already carries a recognised media extension, return it
/// (lowercased) so it can be preserved verbatim.
fn known_media_ext(filename: &str) -> Option<String> {
    let ext = std::path::Path::new(filename)
        .extension()
        .and_then(|e| e.to_str())?
        .to_ascii_lowercase();
    const KNOWN: &[&str] = &[
        "mp4", "m4v", "webm", "ogv", "mov", "mkv", "avi", "mp3", "ogg", "wav", "flac",
    ];
    KNOWN.contains(&ext.as_str()).then_some(ext)
}

/// Decode the downloaded media bytes and write them to a stable temp file whose
/// extension reflects the real media type, returning the absolute path.
///
/// The extension is critical: Tauri's asset protocol (used for inline video
/// streaming) derives the HTTP `Content-Type` from it, and WebKit refuses to
/// play `application/octet-stream`. `sniff_mime_type` can't recognise webm/mkv,
/// so the extension is chosen by preference: (1) a known extension already on
/// `filename`, then (2) the event's declared mimetype (`mime_hint`), then
/// (3) the sniffed download mime.
///
/// The file is named `quark-media-<mxc-hash>.<ext>` so repeated views of the
/// same message reuse one file (no duplicates, no collisions between videos).
fn write_media_to_temp(
    mxc_url: &str,
    dl: &crate::matrix::media::MediaDownload,
    filename: Option<&str>,
    mime_hint: Option<&str>,
) -> Result<std::path::PathBuf, String> {
    // Extension precedence: the event's declared mimetype is the most reliable
    // signal of the actual content type — a user-supplied filename can be
    // mislabelled — so it wins over a known extension on the filename; the
    // sniffed download mime is the last resort.
    let ext: String = mime_hint
        .map(ext_for_media_mime)
        .filter(|e| *e != "bin")
        .map(str::to_string)
        .or_else(|| filename.and_then(known_media_ext))
        .unwrap_or_else(|| ext_for_media_mime(&dl.mime_type).to_string());

    let basename = {
        use sha2::{Digest, Sha256};
        let mut h = Sha256::new();
        h.update(mxc_url.as_bytes());
        format!("quark-media-{:x}.{}", h.finalize(), ext)
    };

    let dest = std::env::temp_dir().join(basename);
    let bytes = crate::matrix::media::decode_base64(&dl.data_base64)?;
    // The name is content-addressed (mxc hash), so an existing file of the same
    // size already holds the right bytes. Skip the rewrite — truncating to
    // rewrite could corrupt a read the media server is doing for a still-playing
    // copy of the same video.
    let already_complete = std::fs::metadata(&dest)
        .map(|m| m.len() == bytes.len() as u64)
        .unwrap_or(false);
    if !already_complete {
        std::fs::write(&dest, &bytes).map_err(|e| format!("Failed to write temp file: {e}"))?;
    }
    Ok(dest)
}

/// Download a video/audio file from the homeserver and write it to a temporary
/// file on disk, returning the absolute path. The frontend converts the path to
/// an asset-protocol URL (`convertFileSrc`) for inline `<video>` streaming, or
/// passes it to the system player.
///
/// `mime_type` carries the event's declared mimetype (`info.mimetype`), which is
/// more reliable than the sniffed download mime for choosing the file extension
/// — see `write_media_to_temp`. A stable name derived from the mxc URL hash is
/// used so repeated clicks on the same message don't create duplicate files.
#[tauri::command]
pub async fn save_media_to_temp(
    state: State<'_, MatrixState>,
    cache_state: State<'_, CacheState>,
    mxc_url: String,
    encryption_info: Option<String>,
    filename: Option<String>,
    mime_type: Option<String>,
) -> Result<String, String> {
    let client = get_client(&state)?;

    let dl = crate::matrix::media::download_media_with_cache(
        &client,
        &mxc_url,
        false,
        None,
        None,
        Some(&cache_state.0),
        encryption_info.as_deref(),
    )
    .await?;

    let dest = write_media_to_temp(&mxc_url, &dl, filename.as_deref(), mime_type.as_deref())?;

    dest.to_str()
        .map(|s| s.to_string())
        .ok_or_else(|| "Temp path is not valid UTF-8".to_string())
}

/// Download a video/audio file to a temp file and return a loopback HTTP URL
/// (`http://127.0.0.1:<port>/<token>/<name>`) that streams it with Range
/// support. This is the transport for inline `<video>`: unlike the asset
/// protocol or a `blob:` URL, a real localhost HTTP source is seekable in
/// WebKitGTK and streams from disk. Errors if the media server isn't running,
/// in which case the frontend falls back to the external player.
#[tauri::command]
pub async fn serve_media(
    state: State<'_, MatrixState>,
    cache_state: State<'_, CacheState>,
    server: State<'_, MediaServerState>,
    mxc_url: String,
    encryption_info: Option<String>,
    mime_type: Option<String>,
    filename: Option<String>,
) -> Result<String, String> {
    let server = server
        .0
        .clone()
        .ok_or_else(|| "Media server is not running".to_string())?;
    let client = get_client(&state)?;
    let dl = crate::matrix::media::download_media_with_cache(
        &client,
        &mxc_url,
        false,
        None,
        None,
        Some(&cache_state.0),
        encryption_info.as_deref(),
    )
    .await?;
    let path = write_media_to_temp(&mxc_url, &dl, filename.as_deref(), mime_type.as_deref())?;
    let basename = path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| "Temp filename is not valid UTF-8".to_string())?;
    Ok(server.url_for(basename))
}

/// Download a media file from the homeserver and save it to disk via the OS
/// **native save dialog**. The destination comes from the dialog — the user
/// picks it — never from the frontend, so this can't be turned into an
/// arbitrary-file-write primitive the way a frontend-supplied path could.
///
/// On Linux the dialog goes through the XDG desktop portal: it works in `tauri
/// dev` and inside the Flatpak sandbox (where the portal is the only way to
/// write outside the sandbox), and it avoids the GTK/GSettings stack that
/// crashed the previous native picker on some Linux setups. macOS/Windows use
/// the native picker. Returns the written path, or `None` if the user cancelled.
#[tauri::command]
pub async fn save_media_with_dialog(
    app_handle: AppHandle,
    state: State<'_, MatrixState>,
    cache_state: State<'_, CacheState>,
    mxc_url: String,
    encryption_info: Option<String>,
    suggested_filename: Option<String>,
    mime_type: Option<String>,
) -> Result<Option<String>, String> {
    let client = get_client(&state)?;

    let dl = crate::matrix::media::download_media_with_cache(
        &client,
        &mxc_url,
        false,
        None,
        None,
        Some(&cache_state.0),
        encryption_info.as_deref(),
    )
    .await?;

    let bytes = crate::matrix::media::decode_base64(&dl.data_base64)?;
    let mime = crate::media_save::effective_mime(mime_type.as_deref(), &dl.mime_type);
    save_bytes_via_dialog(&app_handle, bytes, suggested_filename.as_deref(), mime).await
}

/// Download media from the homeserver and add it to the device's photo library
/// (Android `MediaStore` under Pictures/Quark, iOS Photos). Mobile only — the
/// frontend offers it nowhere else, and desktop answers with an error.
///
/// `mime_type` is the event's declared `info.mimetype`, preferred over the
/// sniffed type — see [`crate::media_save::effective_mime`].
///
/// Returns where it went, for the confirmation toast; the user can't cancel
/// this one, but iOS can refuse it (Photos access denied), which is an error.
#[tauri::command]
pub async fn save_media_to_photos(
    app_handle: AppHandle,
    state: State<'_, MatrixState>,
    cache_state: State<'_, CacheState>,
    mxc_url: String,
    encryption_info: Option<String>,
    suggested_filename: Option<String>,
    mime_type: Option<String>,
) -> Result<Option<String>, String> {
    let client = get_client(&state)?;

    let dl = crate::matrix::media::download_media_with_cache(
        &client,
        &mxc_url,
        false,
        None,
        None,
        Some(&cache_state.0),
        encryption_info.as_deref(),
    )
    .await?;

    let bytes = crate::matrix::media::decode_base64(&dl.data_base64)?;
    let mime = crate::media_save::effective_mime(mime_type.as_deref(), &dl.mime_type);
    let name = crate::media_save::export_filename(suggested_filename.as_deref(), mime);
    let staged = crate::media_save::stage(&bytes, &name)?;
    crate::media_save::save_staged(
        &app_handle,
        &staged,
        mime,
        crate::media_save::SaveTarget::Photos,
    )
    .await
}

/// macOS builds the save panel on the main (AppKit) thread. A Tauri `async`
/// command runs on a tokio worker, and `rfd`'s `AsyncFileDialog` constructs its
/// panel synchronously on the calling thread — off the main thread that lookup
/// is unreliable and `rfd` panics building the modal (`modal_future.rs`), so the
/// dialog never appears. Hop to the main thread via `run_on_main_thread` and run
/// the *blocking* picker there (the standard `runModal` path), ferrying the
/// chosen path back over a oneshot channel.
#[cfg(target_os = "macos")]
async fn save_bytes_via_dialog(
    app_handle: &AppHandle,
    bytes: Vec<u8>,
    suggested_filename: Option<&str>,
    _mime: &str,
) -> Result<Option<String>, String> {
    let suggested = suggested_filename.map(str::to_owned);
    let (tx, rx) = tokio::sync::oneshot::channel();

    app_handle
        .run_on_main_thread(move || {
            let mut dialog = rfd::FileDialog::new();
            if let Some(name) = suggested {
                dialog = dialog.set_file_name(name);
            }
            let _ = tx.send(dialog.save_file());
        })
        .map_err(|e| format!("Failed to open save dialog: {e}"))?;

    let Some(path) = rx
        .await
        .map_err(|_| "Save dialog closed unexpectedly".to_string())?
    else {
        return Ok(None); // user cancelled
    };

    std::fs::write(&path, &bytes).map_err(|e| format!("Failed to write file: {e}"))?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

/// Linux (`xdg-portal`, pure D-Bus) and Windows are thread-agnostic enough to
/// drive `rfd`'s async picker directly from the command's worker thread.
#[cfg(any(target_os = "linux", target_os = "windows"))]
async fn save_bytes_via_dialog(
    _app_handle: &AppHandle,
    bytes: Vec<u8>,
    suggested_filename: Option<&str>,
    _mime: &str,
) -> Result<Option<String>, String> {
    let mut dialog = rfd::AsyncFileDialog::new();
    if let Some(name) = suggested_filename {
        dialog = dialog.set_file_name(name);
    }

    let Some(handle) = dialog.save_file().await else {
        return Ok(None); // user cancelled
    };

    let path = handle.path().to_path_buf();
    std::fs::write(&path, &bytes).map_err(|e| format!("Failed to write file: {e}"))?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

/// Mobile (iOS/Android) has no `rfd`; the platform's own save dialog takes a
/// file rather than a path to write to, so the bytes are staged under the name
/// the user will see and handed over (`media_save.rs`). The result is a name to
/// show, not a filesystem path — on both platforms the destination is a
/// document URI the app never sees as a path.
#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
async fn save_bytes_via_dialog(
    app_handle: &AppHandle,
    bytes: Vec<u8>,
    suggested_filename: Option<&str>,
    mime: &str,
) -> Result<Option<String>, String> {
    let name = crate::media_save::export_filename(suggested_filename, mime);
    let staged = crate::media_save::stage(&bytes, &name)?;
    crate::media_save::save_staged(app_handle, &staged, mime, crate::media_save::SaveTarget::Files)
        .await
}

/// Return the compile-time target OS ("linux", "macos", "windows", "ios",
/// "android"). The frontend uses this to pick the inline-video transport:
/// Linux/WebKitGTK needs the loopback HTTP server (its media pipeline can't read
/// the asset protocol for `<video>`); other webviews use the asset protocol,
/// which avoids loading `http://127.0.0.1` (and the App Transport Security /
/// loopback restrictions that come with it on Apple/Windows).
#[tauri::command]
pub fn get_platform() -> String {
    std::env::consts::OS.to_string()
}

/// Download a video/audio file to a temp path and open it in the system's
/// default media player. Uses `desktop_open` (Linux), open (macOS), or
/// explorer (Windows) directly, bypassing the shell-plugin URL scope
/// restrictions.
#[tauri::command]
pub async fn open_media_externally(
    state: State<'_, MatrixState>,
    cache_state: State<'_, CacheState>,
    mxc_url: String,
    encryption_info: Option<String>,
    filename: Option<String>,
) -> Result<(), String> {
    // Re-use the download+write logic from save_media_to_temp.
    // We inline the call rather than calling the command directly because
    // Tauri commands can't invoke other commands; both share the same State.
    let path = {
        let client = get_client(&state)?;
        let dl = crate::matrix::media::download_media_with_cache(
            &client,
            &mxc_url,
            false,
            None,
            None,
            Some(&cache_state.0),
            encryption_info.as_deref(),
        )
        .await?;

        write_media_to_temp(&mxc_url, &dl, filename.as_deref(), None)?
    };

    // Open with the platform default handler.
    #[cfg(target_os = "linux")]
    crate::desktop_open::open_detached(&path)?;

    #[cfg(target_os = "macos")]
    std::process::Command::new("open")
        .arg(&path)
        .spawn()
        .map_err(|e| format!("open failed: {e}"))?;

    #[cfg(target_os = "windows")]
    std::process::Command::new("explorer")
        .arg(&path)
        .spawn()
        .map_err(|e| format!("explorer failed: {e}"))?;

    Ok(())
}

/// Upload attachment bytes, streaming real byte progress to the frontend when
/// the caller asked for it.
///
/// The upload id is minted by the frontend so it can correlate
/// [`EVENT_ATTACHMENT_PROGRESS`](crate::matrix::media::EVENT_ATTACHMENT_PROGRESS)
/// events with the composer row it is already showing. Without one we take the
/// plain upload path, which skips the SDK's streaming request body.
///
/// The id and the handle the events are emitted on arrive together because
/// neither is any use without the other: a caller that reports no progress —
/// `send_gif` — then has no idle `AppHandle` to thread through for the sake of
/// a parameter that could never be read.
async fn upload_attachment(
    client: &Client,
    room_id: &str,
    data: Vec<u8>,
    mime_type: &str,
    progress: Option<(&AppHandle, String)>,
) -> Result<matrix_sdk::ruma::events::room::MediaSource, String> {
    use tauri::Emitter;

    // The room decides whether the bytes are encrypted before they leave, so it
    // is resolved here rather than at each call site — no send path can skip the
    // question (#81).
    let parsed = matrix_sdk::ruma::RoomId::parse(room_id)
        .map_err(|e| format!("Invalid room ID: {e}"))?;
    let room = client
        .get_room(&parsed)
        .ok_or_else(|| format!("Room {room_id} not found"))?;

    let Some((app, upload_id)) = progress else {
        return crate::matrix::media::upload_media(client, &room, data, mime_type).await;
    };

    let app = app.clone();
    crate::matrix::media::upload_media_with_progress(client, &room, data, mime_type, move |transferred, total| {
        let _ = app.emit(
            crate::matrix::media::EVENT_ATTACHMENT_PROGRESS,
            crate::matrix::media::AttachmentProgress {
                upload_id: upload_id.clone(),
                transferred,
                total,
            },
        );
    })
    .await
}

/// Upload image data (base64-encoded) and send it as an m.image event, with an
/// optional MSC2530 caption, optionally into a thread and/or as a reply. Used
/// for clipboard paste and picked images from the frontend.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn send_pasted_image(
    app: AppHandle,
    state: State<'_, MatrixState>,
    room_id: String,
    data_base64: String,
    mime_type: String,
    filename: String,
    caption: Option<String>,
    formatted_caption: Option<String>,
    reply_to_event_id: Option<String>,
    thread_root_event_id: Option<String>,
    upload_id: Option<String>,
) -> Result<crate::matrix::timeline::SentMessage, String> {
    let client = get_client(&state)?;

    let data = crate::matrix::media::decode_base64(&data_base64)?;

    let source =
        upload_attachment(&client, &room_id, data, &mime_type, upload_id.map(|id| (&app, id))).await?;

    crate::matrix::timeline::send_image(
        &client,
        &room_id,
        &filename,
        Caption { body: caption.as_deref(), formatted: formatted_caption.as_deref() },
        source,
        &mime_type,
        None,
        None,
        SendTarget {
            thread_root: thread_root_event_id.as_deref(),
            in_reply_to: reply_to_event_id.as_deref(),
        },
    )
    .await
}

/// Read a file the user dropped onto the window, so the frontend can attach it
/// the way it attaches a picked or pasted one (#83). Only paths a native drop
/// recorded in `DroppedFiles` can be read — see `local_files`.
#[tauri::command]
pub async fn read_dropped_file(
    app: AppHandle,
    path: String,
) -> Result<crate::matrix::media::MediaDownload, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dropped = app.state::<crate::local_files::DroppedFiles>();
        crate::local_files::read_dropped_file(&path, |p| dropped.contains(p))
    })
    .await
    .map_err(|e| format!("Failed to read dropped file: {e}"))?
}

/// Read the files a file manager copied to the OS clipboard, so a paste can
/// attach them (WebKitGTK shows the page only their `file://` text). Takes no
/// path from the frontend: it reads only what the OS clipboard lists — see
/// `clipboard_files`. Empty when the clipboard holds no file list.
#[tauri::command]
pub async fn read_clipboard_files(
    app: AppHandle,
) -> Result<crate::clipboard_files::ClipboardFiles, String> {
    // A list Quark itself is serving was written by the webview — a page's
    // `copy` handler can put any URI list there — so reading it would let the
    // page name the files it gets back. Only another app's copy is the user's.
    if quark_owns_clipboard(&app).await? {
        tracing::debug!("Quark owns the clipboard; not reading it as copied files");
        return Ok(Default::default());
    }
    // A clipboard owner that never answers would otherwise hold the paste open
    // for good; the blocking read is abandoned (not cancelled) past this.
    let read = tauri::async_runtime::spawn_blocking(crate::clipboard_files::read_clipboard_files);
    let files = match tokio::time::timeout(std::time::Duration::from_secs(5), read).await {
        Ok(joined) => joined.map_err(|e| format!("Failed to read the clipboard: {e}"))??,
        Err(_) => return Err("The clipboard didn't answer".into()),
    };
    // Asked again, because a page can write its list after the first answer and
    // have the read pick it up.
    if quark_owns_clipboard(&app).await? {
        tracing::debug!("Quark took the clipboard during the read; dropping what it returned");
        return Ok(Default::default());
    }
    Ok(files)
}

/// Whether this process owns the clipboard selection. GDK tracks that on both
/// its X11 and Wayland backends; it must be asked on the main thread.
#[cfg(target_os = "linux")]
async fn quark_owns_clipboard(app: &AppHandle) -> Result<bool, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let owner = gtk::gdk::selection_owner_get(&gtk::gdk::SELECTION_CLIPBOARD);
        let _ = tx.send(owner.is_some_and(|w| is_quarks_window(w.window_type())));
    })
    .map_err(|e| format!("Failed to check the clipboard: {e}"))?;
    // Fail closed: an unanswered check is not permission to read.
    rx.await.map_err(|_| "Failed to check the clipboard".to_owned())
}

/// Whether a clipboard owner GDK names with a window of this type is Quark. On
/// X11, GDK names any window it knows, and it wraps other clients' as `Foreign`:
/// each new clipboard owner it is told about, and each client that asks for
/// Quark's selection. Under Xwayland that is the compositor, which owns X
/// `CLIPBOARD` for whatever a Wayland app copies.
#[cfg(target_os = "linux")]
fn is_quarks_window(kind: gtk::gdk::WindowType) -> bool {
    kind != gtk::gdk::WindowType::Foreign
}

#[cfg(not(target_os = "linux"))]
async fn quark_owns_clipboard(_app: &AppHandle) -> Result<bool, String> {
    Ok(false)
}

/// Upload file data (base64-encoded) and send it as an m.file event, with an
/// optional MSC2530 caption. Used for the file picker attach flow.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn send_file(
    app: AppHandle,
    state: State<'_, MatrixState>,
    room_id: String,
    data_base64: String,
    mime_type: String,
    filename: String,
    file_size: Option<u64>,
    caption: Option<String>,
    formatted_caption: Option<String>,
    reply_to_event_id: Option<String>,
    thread_root_event_id: Option<String>,
    upload_id: Option<String>,
) -> Result<crate::matrix::timeline::SentMessage, String> {
    let client = get_client(&state)?;

    let data = crate::matrix::media::decode_base64(&data_base64)?;

    let source =
        upload_attachment(&client, &room_id, data, &mime_type, upload_id.map(|id| (&app, id))).await?;

    crate::matrix::timeline::send_file(
        &client,
        &room_id,
        &filename,
        Caption { body: caption.as_deref(), formatted: formatted_caption.as_deref() },
        source,
        &mime_type,
        file_size,
        SendTarget {
            thread_root: thread_root_event_id.as_deref(),
            in_reply_to: reply_to_event_id.as_deref(),
        },
    )
    .await
}

/// Upload video data (base64-encoded) and send it as an m.video event.
/// Used for the file picker attach flow when a video file is chosen, so it
/// renders as a playable embed rather than a generic file attachment.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn send_video(
    app: AppHandle,
    state: State<'_, MatrixState>,
    room_id: String,
    data_base64: String,
    mime_type: String,
    filename: String,
    width: Option<u64>,
    height: Option<u64>,
    duration_ms: Option<u64>,
    file_size: Option<u64>,
    caption: Option<String>,
    formatted_caption: Option<String>,
    reply_to_event_id: Option<String>,
    thread_root_event_id: Option<String>,
    upload_id: Option<String>,
) -> Result<crate::matrix::timeline::SentMessage, String> {
    let client = get_client(&state)?;

    let data = crate::matrix::media::decode_base64(&data_base64)?;

    let source =
        upload_attachment(&client, &room_id, data, &mime_type, upload_id.map(|id| (&app, id))).await?;

    crate::matrix::timeline::send_video(
        &client,
        &room_id,
        &filename,
        Caption { body: caption.as_deref(), formatted: formatted_caption.as_deref() },
        source,
        &mime_type,
        width,
        height,
        duration_ms,
        file_size,
        SendTarget {
            thread_root: thread_root_event_id.as_deref(),
            in_reply_to: reply_to_event_id.as_deref(),
        },
    )
    .await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn send_sticker(
    state: State<'_, MatrixState>,
    room_id: String,
    shortcode: String,
    url: String,
    body: Option<String>,
    pack_id: String,
    pack_name: Option<String>,
    reply_to_event_id: Option<String>,
    thread_root_event_id: Option<String>,
) -> Result<String, String> {
    let client = get_client(&state)?;
    let sticker = crate::matrix::stickers::StickerInfo {
        shortcode,
        url,
        body,
        pack_id,
        pack_name,
    };
    crate::matrix::stickers::send_sticker(
        &client,
        &room_id,
        &sticker,
        SendTarget {
            thread_root: thread_root_event_id.as_deref(),
            in_reply_to: reply_to_event_id.as_deref(),
        },
    )
    .await
}

// ─── URL Preview Commands ─────────────────────────────────────────────────────

/// OpenGraph-like metadata returned by the homeserver's URL preview API.
#[derive(Debug, serde::Serialize)]
pub struct UrlPreview {
    pub title: Option<String>,
    pub description: Option<String>,
    /// mxc:// URL for the preview image (resolve via download_media).
    pub image_url: Option<String>,
    pub site_name: Option<String>,
}

/// The homeserver's preview of `url`, if it gives one with a title,
/// description or image.
///
/// Asked at the authenticated `/_matrix/client/v1/media/preview_url` (Matrix
/// 1.11, MSC3916) on a server that advertises it: that's the only path a server
/// on authenticated media need answer, and Synapse doesn't route the legacy one
/// there at all. Any other server gets the legacy `/_matrix/media/v3/preview_url`.
///
/// Decided here, not left to ruma: on a server advertising neither, ruma sends
/// the authenticated request to MSC3916's unstable path regardless.
async fn homeserver_url_preview(client: &matrix_sdk::Client, url: &str) -> Option<UrlPreview> {
    use matrix_sdk::ruma::api::client::authenticated_media::get_media_preview::v1;
    use matrix_sdk::ruma::api::Metadata;

    let supported = client.supported_versions().await.ok()?;
    let data = if <v1::Request as Metadata>::PATH_BUILDER.is_supported(&supported) {
        client.send(v1::Request::new(url.to_owned())).await.ok()?.data?
    } else {
        #[allow(deprecated)]
        let request =
            matrix_sdk::ruma::api::client::media::get_media_preview::v3::Request::new(url.to_owned());
        client.send(request).await.ok()?.data?
    };
    let value = serde_json::from_str::<serde_json::Value>(data.get()).ok()?;
    let field = |key: &str| value.get(key).and_then(|v| v.as_str()).map(str::to_string);
    let (title, description, image_url, site_name) =
        (field("og:title"), field("og:description"), field("og:image"), field("og:site_name"));
    (title.is_some() || description.is_some() || image_url.is_some())
        .then_some(UrlPreview { title, description, image_url, site_name })
}

/// Fetch URL preview metadata from the homeserver (`homeserver_url_preview`).
/// Falls back to a direct HTTP GET + OG-tag extraction if the homeserver API fails.
/// Returns None if neither source yields usable metadata.
#[tauri::command]
pub async fn get_url_preview(
    state: State<'_, MatrixState>,
    url: String,
) -> Result<Option<UrlPreview>, String> {
    let client = get_client(&state)?;

    // Only http(s) URLs have a page to preview; anything else (matrix:, mailto:,
    // javascript:, …) is dropped before it can reach the homeserver preview API
    // or the direct fetch below.
    match url::Url::parse(&url).ok().as_ref().map(|u| u.scheme()) {
        Some("http") | Some("https") => {}
        _ => return Ok(None),
    }

    // ── 1. Try the Matrix homeserver URL-preview API ──────────────────────
    if let Some(preview) = homeserver_url_preview(&client, &url).await {
        return Ok(Some(preview));
    }

    // ── 2. Direct HTTP fallback: fetch the page and extract OG tags ───────
    //
    // `url` is attacker-controlled (it comes straight from message content and
    // auto-previews fire on it), so the fetch goes through the SSRF guard:
    // http(s) only, no private/loopback/link-local targets, redirects
    // re-validated per hop, the connect IP pinned to the validated address, and
    // a capped body read. A blocked or failed target just means "no preview".
    const PREVIEW_UA: &str = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
    let resp = match crate::net_guard::guarded_get(
        &url,
        PREVIEW_UA,
        std::time::Duration::from_secs(8),
        &[
            // Mimic a real browser request so CDN/bot-detection layers serve full HTML
            ("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"),
            ("Accept-Language", "en-US,en;q=0.5"),
            // Request uncompressed content; reqwest doesn't have gzip enabled by default
            ("Accept-Encoding", "identity"),
            ("Cache-Control", "no-cache"),
            ("Upgrade-Insecure-Requests", "1"),
        ],
    )
    .await
    {
        Ok(r) => r,
        Err(_) => return Ok(None),
    };

    // Only parse HTML responses
    let content_type = resp.headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();

    if !content_type.contains("text/html") {
        return Ok(None);
    }

    // Read up to 128 KB — OG tags live in <head> which is usually within 32 KB,
    // but some JS-heavy sites push it further down. Capped so a hostile target
    // can't stream an unbounded body into memory.
    let bytes = crate::net_guard::read_body_capped(resp, 131_072).await?;
    let html = String::from_utf8_lossy(&bytes).into_owned();

    let title = extract_og_tag(&html, "og:title")
        .or_else(|| extract_html_title(&html));
    let description = extract_og_tag(&html, "og:description");
    let image_url = extract_og_tag(&html, "og:image");
    let site_name = extract_og_tag(&html, "og:site_name");

    if title.is_none() && description.is_none() && image_url.is_none() {
        return Ok(None);
    }

    Ok(Some(UrlPreview { title, description, image_url, site_name }))
}

/// Extract a `<meta property="og:…" content="…">` value from HTML.
///
/// Handles:
/// - Both attribute orderings (property before/after content)
/// - Both double-quote and single-quote attribute delimiters
/// - ASCII-case-insensitive matching
fn extract_og_tag(html: &str, property: &str) -> Option<String> {
    let lower = html.to_ascii_lowercase();
    let prop_lc = property.to_ascii_lowercase();

    // Build both quote variants of the property needle once.
    let dq_prop = format!("property=\"{}\"", prop_lc);
    let sq_prop = format!("property='{}'", prop_lc);

    let mut search_from = 0;
    loop {
        // Find the earliest occurrence of either quote style.
        let found = [dq_prop.as_str(), sq_prop.as_str()]
            .iter()
            .filter_map(|n| lower[search_from..].find(n).map(|i| i + search_from))
            .min();
        let prop_pos = found?;

        // Walk back to the opening <meta of this tag.
        let tag_start = lower[..prop_pos].rfind("<meta")?;
        // Walk forward to the closing > of this tag.
        let tag_end = lower[prop_pos..].find('>').map(|i| i + prop_pos + 1)
            .unwrap_or(lower.len());

        // Extract the content attribute value (both quote styles).
        let tag_lower = &lower[tag_start..tag_end];
        if let Some(val) = extract_attr(html, tag_lower, tag_start, "content") {
            if !val.is_empty() {
                return Some(decode_html_entities(&val));
            }
        }

        search_from = prop_pos + 1;
    }
}

/// Extract an attribute value from a tag, supporting both `attr="val"` and `attr='val'`.
/// `tag_lower` is the lowercased slice; `tag_start` is its byte offset in the original `html`.
fn extract_attr(html: &str, tag_lower: &str, tag_start: usize, attr: &str) -> Option<String> {
    for (open, close) in [("=\"", '"'), ("='", '\'')] {
        let needle = format!("{}{}", attr, open);
        if let Some(rel_start) = tag_lower.find(&needle) {
            let val_start = tag_start + rel_start + needle.len();
            if let Some(val_len) = html[val_start..].find(close) {
                return Some(html[val_start..val_start + val_len].to_string());
            }
        }
    }
    None
}

/// Extract `<title>` text as a last-resort title source.
fn extract_html_title(html: &str) -> Option<String> {
    let lower = html.to_ascii_lowercase();
    let start = lower.find("<title>")? + 7;
    let end = lower[start..].find("</title>").map(|i| i + start)?;
    let raw = html[start..end].trim();
    if raw.is_empty() { None } else { Some(decode_html_entities(raw)) }
}

/// Decode the most common HTML entities found in OG attribute values.
fn decode_html_entities(s: &str) -> String {
    s.replace("&amp;", "&")
     .replace("&lt;", "<")
     .replace("&gt;", ">")
     .replace("&quot;", "\"")
     .replace("&#39;", "'")
     .replace("&apos;", "'")
     .replace("&nbsp;", " ")
}

// ─── Crypto Commands ──────────────────────────────────────────────────────────

#[tauri::command]
pub async fn get_verification_status(
    state: State<'_, MatrixState>,
) -> Result<VerificationStatus, String> {
    let client = get_client(&state)?;
    crate::matrix::crypto::get_own_verification_status(&client).await
}

/// Start verifying `device_id`. Returns the flow ID — which is the ID of an
/// already-pending incoming request from that device when there is one (the
/// request is accepted instead of a competing one being sent).
#[tauri::command]
pub async fn start_sas_verification(
    state: State<'_, MatrixState>,
    app_handle: AppHandle,
    user_id: String,
    device_id: String,
) -> Result<String, String> {
    let client = get_client(&state)?;
    crate::matrix::verification::start_sas_verification(&client, &app_handle, &user_id, &device_id).await
}

#[tauri::command]
pub async fn accept_verification_request(
    state: State<'_, MatrixState>,
    app_handle: AppHandle,
    user_id: String,
    flow_id: String,
) -> Result<(), String> {
    let client = get_client(&state)?;
    crate::matrix::verification::accept_verification_request(&client, &app_handle, &user_id, &flow_id).await
}

#[tauri::command]
pub async fn accept_sas_verification(
    state: State<'_, MatrixState>,
    app_handle: AppHandle,
    user_id: String,
    flow_id: String,
) -> Result<(), String> {
    let client = get_client(&state)?;
    crate::matrix::verification::accept_sas_verification(&client, &app_handle, &user_id, &flow_id).await
}

#[tauri::command]
pub async fn confirm_sas_verification(
    state: State<'_, MatrixState>,
    app_handle: AppHandle,
    user_id: String,
    flow_id: String,
) -> Result<(), String> {
    let client = get_client(&state)?;
    crate::matrix::verification::confirm_sas_verification(&client, &app_handle, &user_id, &flow_id).await
}

/// Cancel a flow — the SAS and/or the request. `mismatch: true` reports the
/// emoji as not matching (`m.mismatched_sas`) instead of a plain user cancel.
#[tauri::command]
pub async fn cancel_sas_verification(
    state: State<'_, MatrixState>,
    user_id: String,
    flow_id: String,
    mismatch: Option<bool>,
) -> Result<(), String> {
    let client = get_client(&state)?;
    crate::matrix::verification::cancel_sas_verification(&client, &user_id, &flow_id, mismatch.unwrap_or(false)).await
}

#[tauri::command]
pub async fn get_sas_info(
    state: State<'_, MatrixState>,
    user_id: String,
    flow_id: String,
) -> Result<Option<crate::matrix::verification::SasInfo>, String> {
    let client = get_client(&state)?;
    crate::matrix::verification::get_sas_info(&client, &user_id, &flow_id).await
}

/// Current state of a verification flow (same payload as the
/// `quark://verification/state` event), or `None` if it is unknown.
#[tauri::command]
pub async fn get_verification_state(
    state: State<'_, MatrixState>,
    app_handle: AppHandle,
    user_id: String,
    flow_id: String,
) -> Result<Option<crate::matrix::verification::VerificationUpdate>, String> {
    let client = get_client(&state)?;
    crate::matrix::verification::get_verification_state(&client, &app_handle, &user_id, &flow_id).await
}

/// Incoming verification requests still awaiting an answer. The frontend asks
/// once its event listeners are registered, because the backend starts syncing
/// (and may emit a request) before they are.
#[tauri::command]
pub async fn pending_verification_requests(
    state: State<'_, MatrixState>,
    app_handle: AppHandle,
) -> Result<Vec<crate::events::SyncVerificationRequest>, String> {
    let client = get_client(&state)?;
    crate::matrix::verification::pending_verification_requests(&client, &app_handle).await
}

#[tauri::command]
pub async fn get_cross_signing_status(
    state: State<'_, MatrixState>,
) -> Result<CrossSigningInfo, String> {
    let client = get_client(&state)?;
    crate::matrix::crypto::get_cross_signing_status(&client).await
}

#[tauri::command]
pub async fn bootstrap_cross_signing(
    state: State<'_, MatrixState>,
    password: Option<String>,
) -> Result<(), String> {
    let client = get_client(&state)?;
    crate::matrix::crypto::bootstrap_cross_signing(&client, password).await
}

#[tauri::command]
pub async fn reset_cross_signing(
    state: State<'_, MatrixState>,
    password: Option<String>,
) -> Result<(), String> {
    let client = get_client(&state)?;
    crate::matrix::crypto::reset_cross_signing(&client, password).await
}

#[tauri::command]
pub async fn get_key_backup_status(
    state: State<'_, MatrixState>,
) -> Result<KeyBackupStatus, String> {
    let client = get_client(&state)?;
    crate::matrix::crypto::get_key_backup_status(&client).await
}


#[tauri::command]
pub async fn get_user_devices(
    state: State<'_, MatrixState>,
    user_id: String,
) -> Result<Vec<VerificationStatus>, String> {
    let client = get_client(&state)?;
    crate::matrix::crypto::get_user_verification_statuses(&client, &user_id).await
}

#[tauri::command]
pub async fn list_sessions(
    state: State<'_, MatrixState>,
) -> Result<Vec<crate::matrix::devices::SessionInfo>, String> {
    let client = get_client(&state)?;
    crate::matrix::devices::list_sessions(&client).await
}

#[tauri::command]
pub async fn rename_device(
    state: State<'_, MatrixState>,
    device_id: String,
    name: String,
) -> Result<(), String> {
    let client = get_client(&state)?;
    crate::matrix::devices::rename_device(&client, &device_id, &name).await
}

#[tauri::command]
pub async fn delete_devices(
    state: State<'_, MatrixState>,
    device_ids: Vec<String>,
    password: Option<String>,
) -> Result<(), String> {
    let client = get_client(&state)?;
    crate::matrix::devices::delete_devices(&client, device_ids, password).await
}

/// Decide whether the post-login "verify this session" prompt should be shown,
/// logging the reason at INFO so the decision is visible in the app log.
///
/// Returns `Some(own_user_id)` when the prompt should appear (the caller starts
/// the SAS flow for that user), or `None` to skip. Skips when the user turned the
/// prompt off, this session is already cross-signed, or there is no other device
/// to emoji-compare against. Centralised here (rather than in the frontend) so
/// the gating inputs are read where they live and the skip reason lands in the
/// backend log.
#[tauri::command]
pub async fn verification_prompt_target(
    state: State<'_, MatrixState>,
    config_state: State<'_, Mutex<AppConfig>>,
) -> Result<Option<String>, String> {
    let enabled = {
        let guard = config_state.lock().map_err(|_| "App config lock poisoned")?;
        guard.general.prompt_session_verification
    };
    if !enabled {
        tracing::info!("verification prompt: skipped (disabled in settings)");
        return Ok(None);
    }

    let client = get_client(&state)?;
    let status = crate::matrix::crypto::get_own_verification_status(&client).await?;
    if status.is_cross_signed {
        tracing::info!("verification prompt: skipped (session already cross-signed)");
        return Ok(None);
    }

    let devices =
        crate::matrix::crypto::get_user_verification_statuses(&client, &status.user_id).await?;
    let others = devices.iter().filter(|d| d.device_id != status.device_id).count();
    if others == 0 {
        tracing::info!("verification prompt: skipped (no other device to compare against)");
        return Ok(None);
    }

    tracing::info!(other_devices = others, "verification prompt: showing (session unverified)");
    Ok(Some(status.user_id))
}

/// Record (at INFO) which action the user took on the verify-this-session prompt
/// — "verify", "later", or "never" — so the choice is visible in the app log
/// alongside the show/skip decision above.
#[tauri::command]
pub fn log_verification_prompt_choice(choice: String) {
    tracing::info!(choice = %choice, "verification prompt: user choice");
}

// ─── Spaces Commands ──────────────────────────────────────────────────────────

#[tauri::command]
pub async fn get_space_hierarchy(
    state: State<'_, MatrixState>,
    space_room_id: String,
    max_depth: Option<u8>,
) -> Result<Vec<SpaceChild>, String> {
    let client = get_client(&state)?;
    crate::matrix::spaces::get_space_hierarchy(&client, &space_room_id, max_depth).await
}

/// Direct children of a space in listing order, from local state when the
/// space is joined (see `spaces::get_space_children`).
#[tauri::command]
pub async fn get_space_children(
    state: State<'_, MatrixState>,
    space_room_id: String,
) -> Result<Vec<SpaceChild>, String> {
    let client = get_client(&state)?;
    crate::matrix::spaces::get_space_children(&client, &space_room_id).await
}

/// Reorder the listed rooms of a space. Returns the number of events written.
#[tauri::command]
pub async fn reorder_space_children(
    state: State<'_, MatrixState>,
    space_room_id: String,
    room_ids: Vec<String>,
) -> Result<usize, String> {
    let client = get_client(&state)?;
    crate::matrix::spaces::reorder_space_children(&client, &space_room_id, &room_ids).await
}

/// List `child_room_id` in a space (writes its `m.space.child`).
#[tauri::command]
pub async fn add_space_child(
    state: State<'_, MatrixState>,
    space_room_id: String,
    child_room_id: String,
) -> Result<(), String> {
    let client = get_client(&state)?;
    crate::matrix::spaces::add_space_child(&client, &space_room_id, &child_room_id).await
}

#[tauri::command]
pub async fn get_user_spaces(
    state: State<'_, MatrixState>,
) -> Result<Vec<SpaceChild>, String> {
    let client = get_client(&state)?;
    crate::matrix::spaces::get_user_spaces(&client).await
}

// ─── Profile Commands ─────────────────────────────────────────────────────────

#[tauri::command]
pub async fn get_own_profile(
    state: State<'_, MatrixState>,
) -> Result<OwnProfile, String> {
    let client = get_client(&state)?;
    crate::matrix::client::get_own_profile(&client).await
}

/// The account's published color (`tel.quark.usercolor`, #45) and whether the
/// homeserver lets it be changed (`None`: it doesn't say — saving will tell).
#[tauri::command]
pub async fn get_own_user_color(
    state: State<'_, MatrixState>,
    colors: State<'_, crate::matrix::user_colors::UserColorState>,
    app: AppHandle,
) -> Result<crate::matrix::user_colors::OwnUserColor, String> {
    use crate::matrix::user_colors::{fetch_color, own_can_set, OwnUserColor};
    let client = get_client(&state)?;
    let me = client.user_id().ok_or("Not logged in")?.to_owned();
    let (color, can_set) = tokio::join!(fetch_color(&client, &me), own_can_set(&client));
    // Only a definite answer updates the cache; a failed read leaves it be.
    let color = match color {
        Ok(color) => {
            announce_own_color(&colors, &app, me.as_str(), color.clone());
            color
        }
        Err(_) => None,
    };
    Ok(OwnUserColor { color, can_set })
}

/// Publish (or, with `None`, remove) the account's color. Returns it as stored.
#[tauri::command]
pub async fn set_own_user_color(
    state: State<'_, MatrixState>,
    colors: State<'_, crate::matrix::user_colors::UserColorState>,
    app: AppHandle,
    color: Option<String>,
) -> Result<Option<String>, String> {
    let client = get_client(&state)?;
    let me = client.user_id().ok_or("Not logged in")?.to_string();
    let stored = crate::matrix::user_colors::set_own_color(&client, color.as_deref()).await?;
    announce_own_color(&colors, &app, &me, stored.clone());
    Ok(stored)
}

/// Record the account's own color first-hand and repaint its messages now,
/// rather than when its cache entry would next expire.
fn announce_own_color(
    colors: &State<'_, crate::matrix::user_colors::UserColorState>,
    app: &AppHandle,
    me: &str,
    color: Option<String>,
) {
    use crate::matrix::user_colors::{now_secs, UserColorUpdate, EVENT};
    use tauri::Emitter;
    colors.0.ensure_account(me);
    colors.0.put_own(me, color.clone(), now_secs());
    colors.0.persist();
    let _ = app.emit(EVENT, UserColorUpdate { user_id: me.to_string(), color });
}

/// What's known of `user_ids`' colors right now (stale answers included,
/// unknown IDs absent), with lookups started in the background for the ones
/// that are unknown or stale. Their answers arrive as `quark://user-color`.
/// `force` (a profile being opened) counts an answer as stale once it's a
/// minute old rather than a day. Rate-safety lives in the cache: see
/// `matrix::user_colors`.
#[tauri::command]
pub async fn request_user_colors(
    state: State<'_, MatrixState>,
    colors: State<'_, crate::matrix::user_colors::UserColorState>,
    app: AppHandle,
    user_ids: Vec<String>,
    force: Option<bool>,
) -> Result<std::collections::HashMap<String, Option<String>>, String> {
    use crate::matrix::user_colors::{now_secs, refresh, UserColorUpdate, EVENT};
    use tauri::Emitter;
    let client = get_client(&state)?;
    let me = client.user_id().ok_or("Not logged in")?.to_string();
    let ids: Vec<String> = user_ids
        .into_iter()
        .filter(|id| crate::config::user_colors::is_user_id(id))
        .collect();
    let cache = colors.0.clone();
    cache.ensure_account(&me);
    let known = cache.snapshot(&ids);
    let due = if force.unwrap_or(false) {
        cache.take_refetch(&ids, now_secs())
    } else {
        cache.take_due(&ids, now_secs())
    };
    if !due.is_empty() {
        tokio::spawn(refresh(client, cache, due, move |user_id, color| {
            let _ = app.emit(EVENT, UserColorUpdate { user_id: user_id.to_string(), color });
        }));
    }
    Ok(known)
}

#[tauri::command]
pub async fn set_display_name(
    state: State<'_, MatrixState>,
    name: String,
) -> Result<(), String> {
    let client = get_client(&state)?;
    crate::matrix::client::set_display_name(&client, name).await
}

/// Upload and set the account avatar from base64 image data. Returns the
/// mxc:// URI.
#[tauri::command]
pub async fn set_avatar(
    state: State<'_, MatrixState>,
    data_base64: String,
    mime: String,
) -> Result<String, String> {
    let client = get_client(&state)?;
    crate::matrix::client::set_avatar(&client, &data_base64, &mime).await
}

/// The `limit` most recently active 1:1 DMs with latest-message previews,
/// for the Home view.
#[tauri::command]
pub async fn get_home_data(
    state: State<'_, MatrixState>,
    recency: State<'_, crate::matrix::rooms::RecencyState>,
    last_events: State<'_, crate::matrix::rooms::LastEventCache>,
    limit: u32,
) -> Result<Vec<crate::matrix::rooms::HomeDmInfo>, String> {
    let client = get_client(&state)?;
    crate::matrix::rooms::get_home_data(&client, &recency, &last_events, limit as usize).await
}

#[tauri::command]
pub async fn invite_user(
    state: State<'_, MatrixState>,
    room_id: String,
    user_id: String,
) -> Result<(), String> {
    let client = get_client(&state)?;
    crate::matrix::rooms::invite_user(&client, &room_id, &user_id).await
}

#[tauri::command]
pub async fn kick_user(
    state: State<'_, MatrixState>,
    room_id: String,
    user_id: String,
    reason: Option<String>,
) -> Result<(), String> {
    let client = get_client(&state)?;
    crate::matrix::rooms::kick_user(&client, &room_id, &user_id, reason.as_deref()).await
}

#[tauri::command]
pub async fn ban_user(
    state: State<'_, MatrixState>,
    room_id: String,
    user_id: String,
    reason: Option<String>,
) -> Result<(), String> {
    let client = get_client(&state)?;
    crate::matrix::rooms::ban_user(&client, &room_id, &user_id, reason.as_deref()).await
}

#[tauri::command]
pub async fn unban_user(
    state: State<'_, MatrixState>,
    room_id: String,
    user_id: String,
) -> Result<(), String> {
    let client = get_client(&state)?;
    crate::matrix::rooms::unban_user(&client, &room_id, &user_id).await
}

#[tauri::command]
pub async fn set_presence_status(
    state: State<'_, MatrixState>,
    status_msg: String,
) -> Result<(), String> {
    use matrix_sdk::ruma::{
        api::client::presence::set_presence::v3::Request as SetPresenceRequest,
        presence::PresenceState,
    };
    let client = get_client(&state)?;
    let user_id = client
        .user_id()
        .ok_or_else(|| "Not logged in".to_string())?
        .to_owned();
    let mut req = SetPresenceRequest::new(user_id, PresenceState::Online);
    req.status_msg = if status_msg.is_empty() { None } else { Some(status_msg) };
    client
        .send(req)
        .await
        .map_err(|e| format!("Failed to set presence: {e}"))?;
    Ok(())
}

/// Presence state for a user, returned by `get_presence_status`.
#[derive(Debug, Serialize, Deserialize)]
pub struct PresenceInfo {
    pub user_id: String,
    pub presence: String,
    pub status_msg: Option<String>,
}

#[tauri::command]
pub async fn get_presence_status(
    state: State<'_, MatrixState>,
    user_id: String,
) -> Result<PresenceInfo, String> {
    use matrix_sdk::ruma::{
        api::client::presence::get_presence::v3::Request as GetPresenceRequest,
        OwnedUserId,
    };
    let client = get_client(&state)?;
    let uid: OwnedUserId = user_id
        .parse()
        .map_err(|e| format!("Invalid user ID: {e}"))?;
    let req = GetPresenceRequest::new(uid);
    let resp = client
        .send(req)
        .await
        .map_err(|e| format!("Failed to fetch presence: {e}"))?;
    Ok(PresenceInfo {
        user_id,
        presence: resp.presence.to_string(),
        status_msg: resp.status_msg,
    })
}

// ─── Thread Commands ──────────────────────────────────────────────────────────

#[tauri::command]
pub async fn get_thread_roots(
    state: State<'_, MatrixState>,
    room_id: String,
) -> Result<Vec<ThreadRoot>, String> {
    let client = get_client(&state)?;
    crate::matrix::threads::get_thread_roots(&client, &room_id).await
}

#[tauri::command]
pub async fn get_thread_timeline(
    state: State<'_, MatrixState>,
    room_id: String,
    thread_root_event_id: String,
) -> Result<crate::matrix::threads::ThreadTimeline, String> {
    let client = get_client(&state)?;
    crate::matrix::threads::get_thread_timeline(&client, &room_id, &thread_root_event_id).await
}

#[tauri::command]
pub async fn send_thread_reply(
    state: State<'_, MatrixState>,
    room_id: String,
    thread_root_event_id: String,
    body: String,
    formatted_body: Option<String>,
    reply_to_event_id: Option<String>,
) -> Result<String, String> {
    let client = get_client(&state)?;
    crate::matrix::threads::send_thread_reply(
        &client,
        &room_id,
        &thread_root_event_id,
        &body,
        formatted_body.as_deref(),
        reply_to_event_id.as_deref(),
    )
    .await
}

// ─── GIF Commands ─────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn search_gifs(
    query: String,
    provider: String,
    api_key: String,
    limit: Option<u32>,
    rating: Option<String>,
) -> Result<Vec<GifResult>, String> {
    use crate::gif::GifProvider;

    let limit = limit.unwrap_or(20);
    let rating_str = rating.as_deref().unwrap_or("pg");

    match provider.as_str() {
        "giphy" => {
            let key = crate::gif::validate_api_key("Giphy", &api_key)?;
            let client = crate::gif::giphy::GiphyClient::new(key);
            client.search(&query, limit, rating_str).await
        }
        "klipy" => {
            let key = crate::gif::validate_api_key("Klipy", &api_key)?;
            let client = crate::gif::klipy::KlipyClient::new(key);
            client.search(&query, limit, rating_str).await
        }
        other => Err(format!("Unknown GIF provider: '{}'", other)),
    }
}

/// Parse the pixel dimensions from the GIF header (logical screen descriptor).
///
/// A GIF starts with the 6-byte signature "GIF87a"/"GIF89a" followed by the
/// logical screen width and height as little-endian u16s. GIF providers (and
/// remote clients) frequently omit dimensions, leaving the frontend to reserve
/// no layout space and jump as the image decodes — so we read them straight
/// from the bytes we already downloaded. Returns None if the data isn't a GIF
/// or the dimensions are zero.
fn gif_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 10 || &bytes[0..3] != b"GIF" {
        return None;
    }
    let w = u16::from_le_bytes([bytes[6], bytes[7]]) as u32;
    let h = u16::from_le_bytes([bytes[8], bytes[9]]) as u32;
    if w == 0 || h == 0 {
        None
    } else {
        Some((w, h))
    }
}

/// Download a GIF from an external URL, upload it to the homeserver, and send
/// it as an `m.image` event. This avoids leaking external URLs to recipients.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn send_gif(
    state: State<'_, MatrixState>,
    room_id: String,
    gif_url: String,
    title: String,
    width: u32,
    height: u32,
    reply_to_event_id: Option<String>,
    thread_root_event_id: Option<String>,
) -> Result<String, String> {
    let client = get_client(&state)?;

    // Download GIF bytes from the external URL.
    let http = reqwest::Client::new();
    let response = http
        .get(&gif_url)
        .send()
        .await
        .map_err(|e| format!("Failed to download GIF: {e}"))?;

    if !response.status().is_success() {
        return Err(format!("GIF download failed: HTTP {}", response.status()));
    }

    let bytes = response
        .bytes()
        .await
        .map_err(|e| format!("Failed to read GIF bytes: {e}"))?
        .to_vec();

    // Prefer dimensions probed from the actual bytes — providers often pass 0×0
    // (e.g. when no HD rendition metadata is available), which would leave the
    // recipient's client with no layout space to reserve. Fall back to the
    // caller's values only when they're non-zero, else send None. Computed
    // before the upload moves `bytes`.
    let (w, h) = match gif_dimensions(&bytes) {
        Some((w, h)) => (Some(w as u64), Some(h as u64)),
        None if width > 0 && height > 0 => (Some(width as u64), Some(height as u64)),
        None => (None, None),
    };

    // Upload to the homeserver. Encrypted in an encrypted room like any other
    // attachment: a GIF picked from a public search is not public *here* — the
    // fact that this room received it is exactly what E2EE is protecting (#81).
    let source = upload_attachment(&client, &room_id, bytes, "image/gif", None).await?;

    // Send as m.image event. The title is the body, not an MSC2530 caption
    // (no distinct filename), matching how GIF pickers label sends.
    crate::matrix::timeline::send_image(
        &client,
        &room_id,
        &title,
        Caption::none(),
        source,
        "image/gif",
        w,
        h,
        SendTarget {
            thread_root: thread_root_event_id.as_deref(),
            in_reply_to: reply_to_event_id.as_deref(),
        },
    )
    .await
    // A GIF paints optimistically before the send (gif.ts), so it only needs
    // the id to confirm that bubble.
    .map(|sent| sent.event_id)
}

#[cfg(test)]
mod tests {
    use super::{apply_mute_attempt, clear_store, gif_dimensions, store_exists};

    #[cfg(target_os = "linux")]
    #[test]
    fn only_a_window_of_quarks_own_counts_as_owning_the_clipboard() {
        use gtk::gdk::WindowType;
        // What a copy made in Quark is owned by: GTK's own clipboard window.
        assert!(super::is_quarks_window(WindowType::Temp));
        assert!(super::is_quarks_window(WindowType::Toplevel));
        // Xwayland's compositor, holding X CLIPBOARD for a Wayland app.
        assert!(!super::is_quarks_window(WindowType::Foreign));
    }

    // ── mute_rooms ────────────────────────────────────────────────────────────
    //
    // The list holds only the mutes the homeserver did not take. It used to hold
    // every mute attempted here, which left an entry meaning either "the write
    // failed, silence this locally" or "this synced long ago and has since been
    // unmuted from another client" — indistinguishable, so the two readers chose
    // differently and a room came out muted or not depending on whether the
    // window had focus.

    #[test]
    fn a_failed_mute_is_recorded_so_this_device_still_silences_it() {
        let mut rooms = vec![];
        apply_mute_attempt(&mut rooms, "!room:example.com", false);
        assert_eq!(rooms, vec!["!room:example.com".to_string()]);
    }

    #[test]
    fn a_synced_mute_records_nothing_because_the_push_rule_is_the_mute() {
        let mut rooms = vec![];
        apply_mute_attempt(&mut rooms, "!room:example.com", true);
        assert!(rooms.is_empty());
    }

    #[test]
    fn a_retry_that_syncs_clears_the_earlier_failure() {
        let mut rooms = vec!["!room:example.com".to_string()];
        apply_mute_attempt(&mut rooms, "!room:example.com", true);
        assert!(rooms.is_empty(), "nothing left to be mistaken for a live mute");
    }

    #[test]
    fn a_repeated_failure_does_not_duplicate_the_entry() {
        let mut rooms = vec!["!room:example.com".to_string()];
        apply_mute_attempt(&mut rooms, "!room:example.com", false);
        assert_eq!(rooms.len(), 1);
    }

    #[test]
    fn other_rooms_are_left_alone() {
        let mut rooms = vec!["!other:example.com".to_string()];
        apply_mute_attempt(&mut rooms, "!room:example.com", true);
        assert_eq!(rooms, vec!["!other:example.com".to_string()]);
    }


    /// `store_exists` and `clear_store` must agree on what "the store" is.
    /// These exercise the pair together, since the failure that matters is them
    /// disagreeing rather than either being wrong alone.
    mod store_presence {
        use super::{clear_store, store_exists};

        fn touch(dir: &std::path::Path, name: &str) {
            std::fs::write(dir.join(name), b"x").unwrap();
        }

        #[test]
        fn absent_when_the_directory_is_empty() {
            let dir = tempfile::tempdir().unwrap();
            assert!(!store_exists(dir.path()));
        }

        #[test]
        fn absent_when_the_directory_does_not_exist() {
            // The reinstall case as the filesystem actually presents it: the
            // container is gone entirely, not merely emptied.
            let dir = tempfile::tempdir().unwrap();
            let gone = dir.path().join("never-created");
            assert!(!store_exists(&gone));
        }

        #[test]
        fn present_for_each_extension_clear_store_removes() {
            for name in ["matrix-sdk-state.sqlite3", "legacy.db"] {
                let dir = tempfile::tempdir().unwrap();
                touch(dir.path(), name);
                assert!(store_exists(dir.path()), "{name} should count as a store");
            }
        }

        #[test]
        fn absent_when_only_unrelated_files_are_present() {
            let dir = tempfile::tempdir().unwrap();
            touch(dir.path(), "config.toml");
            touch(dir.path(), "last_activity.json");
            assert!(!store_exists(dir.path()));
        }

        #[test]
        fn clearing_a_store_makes_it_absent() {
            // The invariant restore_session depends on: whatever clear_store
            // removes, store_exists must stop reporting. If these two ever drift
            // apart, a wiped store reads as present and a stale session is
            // restored against an empty one.
            let dir = tempfile::tempdir().unwrap();
            touch(dir.path(), "matrix-sdk-state.sqlite3");
            touch(dir.path(), "matrix-sdk-crypto.sqlite3");
            touch(dir.path(), "config.toml");
            assert!(store_exists(dir.path()));

            clear_store(dir.path());

            assert!(!store_exists(dir.path()));
            // and it left everything else alone
            assert!(dir.path().join("config.toml").exists());
        }
    }

    /// `open_stored_session` decides between `Invalid`, which has the frontend
    /// wipe the store and with it this device's keys, and `StoreUnavailable`,
    /// which leaves it. These run the real SDK over a real SQLite store.
    mod stored_session {
        use super::super::{open_stored_session, store_exists, RestoreOutcome};
        use crate::matrix::client::{build_client, restore_session_from_info, SessionInfo};

        const KEY: &str = "the-store-key";

        fn session(homeserver: &str, device_id: &str) -> SessionInfo {
            SessionInfo {
                user_id: "@me:example.org".into(),
                device_id: device_id.into(),
                access_token: "token".into(),
                homeserver_url: homeserver.into(),
            }
        }

        /// A store on disk holding `device_id`'s Olm account, as a login leaves it.
        async fn make_store(dir: &std::path::Path, homeserver: &str, device_id: &str) {
            let client = build_client(homeserver, dir.to_path_buf(), KEY).await.expect("build");
            restore_session_from_info(&client, &session(homeserver, device_id))
                .await
                .expect("first restore creates the account");
        }

        #[tokio::test]
        async fn the_session_restores_over_its_own_store() {
            let server = wiremock::MockServer::start().await;
            let dir = tempfile::tempdir().unwrap();
            make_store(dir.path(), &server.uri(), "DEVICEA").await;

            let opened =
                open_stored_session(&session(&server.uri(), "DEVICEA"), dir.path().into(), KEY).await;
            assert!(opened.is_ok(), "{:?}", opened.err());
        }

        #[tokio::test]
        async fn a_store_key_that_doesnt_decrypt_the_store_leaves_it_in_place() {
            // What used to be `Invalid` and wiped. A build failure says nothing
            // about the data, so it is never grounds to throw the keys away.
            let server = wiremock::MockServer::start().await;
            let dir = tempfile::tempdir().unwrap();
            make_store(dir.path(), &server.uri(), "DEVICEA").await;

            let opened =
                open_stored_session(&session(&server.uri(), "DEVICEA"), dir.path().into(), "not-the-key")
                    .await;
            assert_eq!(opened.err(), Some(RestoreOutcome::StoreUnavailable));
            assert!(store_exists(dir.path()));
        }

        #[tokio::test]
        async fn a_store_that_cant_be_opened_at_all_is_left_alone() {
            // An I/O failure: the data directory is a file.
            let server = wiremock::MockServer::start().await;
            let dir = tempfile::tempdir().unwrap();
            let not_a_dir = dir.path().join("data");
            std::fs::write(&not_a_dir, b"x").unwrap();

            let opened =
                open_stored_session(&session(&server.uri(), "DEVICEA"), not_a_dir.clone(), KEY).await;
            assert_eq!(opened.err(), Some(RestoreOutcome::StoreUnavailable));
            assert!(not_a_dir.is_file());
        }

        #[tokio::test]
        async fn a_crypto_store_of_another_device_is_invalid() {
            // The SDK refuses it (`CryptoStoreError::MismatchedAccount`) and
            // this session has no other store, so nothing can ever restore it.
            let server = wiremock::MockServer::start().await;
            let dir = tempfile::tempdir().unwrap();
            make_store(dir.path(), &server.uri(), "DEVICEA").await;

            let opened =
                open_stored_session(&session(&server.uri(), "DEVICEB"), dir.path().into(), KEY).await;
            assert_eq!(opened.err(), Some(RestoreOutcome::Invalid));
        }

        #[tokio::test]
        async fn a_stored_homeserver_url_that_doesnt_parse_is_invalid() {
            let dir = tempfile::tempdir().unwrap();
            let opened =
                open_stored_session(&session("not a url", "DEVICEA"), dir.path().into(), KEY).await;
            assert_eq!(opened.err(), Some(RestoreOutcome::Invalid));
        }

        #[tokio::test]
        async fn a_stored_user_id_that_doesnt_parse_is_invalid() {
            let server = wiremock::MockServer::start().await;
            let dir = tempfile::tempdir().unwrap();
            let mut bad = session(&server.uri(), "DEVICEA");
            bad.user_id = "me".into();
            let opened = open_stored_session(&bad, dir.path().into(), KEY).await;
            assert_eq!(opened.err(), Some(RestoreOutcome::Invalid));
        }

        #[tokio::test]
        async fn a_0_9_event_cache_upgrades() {
            let server = wiremock::MockServer::start().await;
            let dir = tempfile::tempdir().unwrap();
            make_store(dir.path(), &server.uri(), "DEVICEA").await;
            crate::matrix::client::test_fixtures::write_0_9_event_cache(dir.path(), false);

            let opened =
                open_stored_session(&session(&server.uri(), "DEVICEA"), dir.path().into(), KEY).await;
            assert!(opened.is_ok(), "{:?}", opened.err());
        }

        #[tokio::test]
        async fn a_0_9_event_cache_holding_an_event_twice_doesnt_block_the_restore() {
            // 0.9's event cache let an event be stored twice in a room, and
            // 0.20's migration to version 5 puts a unique index over exactly
            // that, so the store failed to open on every launch after the
            // upgrade and took the session with it.
            let server = wiremock::MockServer::start().await;
            let dir = tempfile::tempdir().unwrap();
            make_store(dir.path(), &server.uri(), "DEVICEA").await;
            crate::matrix::client::test_fixtures::write_0_9_event_cache(dir.path(), true);

            let opened =
                open_stored_session(&session(&server.uri(), "DEVICEA"), dir.path().into(), KEY).await;
            assert!(opened.is_ok(), "{:?}", opened.err());
        }

        #[tokio::test]
        async fn the_event_cache_a_current_client_left_is_kept() {
            // Only 0.9's caches are discarded; a cache 0.20 wrote survives the
            // next launch.
            let server = wiremock::MockServer::start().await;
            let dir = tempfile::tempdir().unwrap();
            make_store(dir.path(), &server.uri(), "DEVICEA").await;
            let db = dir.path().join("matrix-sdk-event-cache.sqlite3");
            rusqlite::Connection::open(&db)
                .unwrap()
                .execute("INSERT INTO kv VALUES ('quark-test-marker', x'01')", [])
                .unwrap();

            let opened =
                open_stored_session(&session(&server.uri(), "DEVICEA"), dir.path().into(), KEY).await;
            assert!(opened.is_ok(), "{:?}", opened.err());
            let markers: i64 = rusqlite::Connection::open(&db)
                .unwrap()
                .query_row("SELECT count(*) FROM kv WHERE key = 'quark-test-marker'", [], |r| r.get(0))
                .unwrap();
            assert_eq!(markers, 1);
        }
    }

    /// Where `homeserver_url_preview` asks for a preview. Matrix 1.11 moved
    /// it to the authenticated `/_matrix/client/v1/media/preview_url`, and a
    /// server on authenticated media need not answer the legacy path at all.
    mod url_preview {
        use super::super::homeserver_url_preview;
        use crate::matrix::test_support::TestHomeserver;
        use matrix_sdk::ruma::api::MatrixVersion;
        use serde_json::json;
        use wiremock::matchers::{method, path, query_param};
        use wiremock::{Mock, ResponseTemplate};

        const V1: &str = "/_matrix/client/v1/media/preview_url";
        const LEGACY: &str = "/_matrix/media/v3/preview_url";

        async fn mount_preview(hs: &TestHomeserver, at: &str) {
            Mock::given(method("GET"))
                .and(path(at))
                .and(query_param("url", "https://example.org/"))
                .respond_with(
                    ResponseTemplate::new(200).set_body_json(json!({ "og:title": "Example" })),
                )
                .mount(&hs.server)
                .await;
        }

        #[tokio::test]
        async fn a_server_on_authenticated_media_previews_through_it() {
            let hs = TestHomeserver::with_versions([MatrixVersion::V1_11]).await;
            mount_preview(&hs, V1).await;

            let preview = homeserver_url_preview(&hs.client, "https://example.org/").await;

            assert_eq!(preview.and_then(|p| p.title).as_deref(), Some("Example"));
            assert_eq!(hs.requests_to(LEGACY).await, 0);
        }

        #[tokio::test]
        async fn an_older_server_previews_through_the_legacy_endpoint() {
            let hs = TestHomeserver::with_versions([MatrixVersion::V1_1]).await;
            mount_preview(&hs, LEGACY).await;

            let preview = homeserver_url_preview(&hs.client, "https://example.org/").await;

            assert_eq!(preview.and_then(|p| p.title).as_deref(), Some("Example"));
            assert_eq!(hs.requests_to(V1).await, 0);
        }
    }

    /// Minimal GIF header: "GIF89a" + logical screen width/height as LE u16.
    fn gif_header(w: u16, h: u16) -> Vec<u8> {
        let mut b = b"GIF89a".to_vec();
        b.extend_from_slice(&w.to_le_bytes());
        b.extend_from_slice(&h.to_le_bytes());
        b.extend_from_slice(&[0u8; 4]); // packed fields etc. — unused by the parser
        b
    }

    #[test]
    fn reads_dimensions_from_header() {
        assert_eq!(gif_dimensions(&gif_header(480, 270)), Some((480, 270)));
        assert_eq!(gif_dimensions(&gif_header(1, 1)), Some((1, 1)));
    }

    #[test]
    fn rejects_non_gif_or_zero_or_truncated() {
        assert_eq!(gif_dimensions(b"PNG\x89 not a gif here"), None);
        assert_eq!(gif_dimensions(&gif_header(0, 200)), None);
        assert_eq!(gif_dimensions(&gif_header(200, 0)), None);
        assert_eq!(gif_dimensions(b"GIF"), None); // too short
        assert_eq!(gif_dimensions(&[]), None);
    }
}

// ─── App Config Commands ──────────────────────────────────────────────────────

/// Return the current application configuration.
#[tauri::command]
pub async fn get_app_config(
    config_state: State<'_, Mutex<AppConfig>>,
) -> Result<AppConfig, String> {
    let guard = config_state.lock().map_err(|_| "App config lock poisoned")?;
    Ok(guard.clone())
}

/// Persist updated application configuration to disk and update in-memory state.
/// Also syncs the media cache size limit when `media.cache_size_mb` changes.
/// `[user_colors.overrides]` and `[links]` are kept as stored:
/// `set_user_color_override` and `set_link_browser` own them.
#[tauri::command]
pub async fn set_app_config(
    app: tauri::AppHandle,
    config_state: State<'_, Mutex<AppConfig>>,
    cache_state: State<'_, CacheState>,
    paths: State<'_, crate::Paths>,
    config: AppConfig,
) -> Result<(), String> {
    use crate::config::app_config::{apply_whole_config, config_path_in, save_app_config_to};
    let path = config_path_in(&paths.config_dir);
    // Saved and swapped under the lock, like `set_user_color_override`, so the
    // file and the state can't end up holding different writes.
    let mut guard = config_state.lock().map_err(|_| "App config lock poisoned")?;
    let next = apply_whole_config(&guard, config);
    save_app_config_to(&path, &next)?;
    let new_cache_mb = next.media.cache_size_mb;
    let devtools = next.debug.devtools;
    *guard = next;
    drop(guard);
    // Sync MediaCache size limit in case it changed.
    let _ = cache_state.0.set_max_size_mb(new_cache_mb);
    crate::devtools::apply(&app, devtools);
    Ok(())
}

/// What this build can do with the Web Inspector: `always`, `toggle` (with
/// `[debug] devtools`), or `none`.
#[tauri::command]
pub fn get_devtools_support() -> crate::devtools::DevtoolsSupport {
    crate::devtools::SUPPORT
}

/// Open the Web Inspector, or say why this build or setting can't.
#[tauri::command]
pub fn open_devtools(
    app: tauri::AppHandle,
    config_state: State<'_, Mutex<AppConfig>>,
) -> Result<(), String> {
    let setting = config_state.lock().map_err(|_| "App config lock poisoned")?.debug.devtools;
    crate::devtools::open(&app, setting)
}

/// Set (or, with `None`, remove) this device's local color for another user
/// (#45). Mutates `[user_colors.overrides]` under the config lock and saves.
/// This is the table's only writer — `set_app_config` keeps the stored one —
/// so a whole-config write with a stale copy can't undo it. Returns the color
/// as stored (normalized).
#[tauri::command]
pub async fn set_user_color_override(
    config_state: State<'_, Mutex<AppConfig>>,
    paths: State<'_, crate::Paths>,
    user_id: String,
    color: Option<String>,
) -> Result<Option<String>, String> {
    use crate::config::user_colors::{is_user_id, normalize_color};
    if !is_user_id(&user_id) {
        return Err(format!("Not a user ID: {user_id}"));
    }
    let color = match color {
        Some(raw) => Some(normalize_color(&raw).ok_or_else(|| format!("Not a color: {raw}"))?),
        None => None,
    };
    let path = crate::config::app_config::config_path_in(&paths.config_dir);
    let mut guard = config_state.lock().map_err(|_| "App config lock poisoned")?;
    let mut next = guard.clone();
    match &color {
        Some(c) => next.user_colors.overrides.insert(user_id, c.clone()),
        None => next.user_colors.overrides.remove(&user_id),
    };
    crate::config::app_config::save_app_config_to(&path, &next)?;
    *guard = next;
    Ok(color)
}

/// Check the user's configured channel for an available update. Returns
/// metadata when one exists (the `Update` itself is stashed in `UpdaterState`
/// for `update_install`), `None` when up to date. Desktop-only.
#[tauri::command]
pub async fn update_check(
    app: AppHandle,
    config_state: State<'_, Mutex<AppConfig>>,
    updater_state: State<'_, crate::updater::UpdaterState>,
) -> Result<Option<crate::updater::UpdateInfo>, String> {
    let channel = {
        let guard = config_state.lock().map_err(|_| "App config lock poisoned")?;
        guard.updater.channel
    };
    #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
    {
        // Store-managed installs (Nix/Flatpak/Snap) can't self-update against
        // their read-only store; report "no update" so the auto path stays
        // quiet instead of offering an install that cannot work (#28).
        if crate::updater::immutable_install() {
            return Ok(None);
        }
        crate::updater::check(&app, channel, &updater_state).await
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    {
        let _ = (&app, channel, &updater_state);
        Err("auto-update is desktop-only".into())
    }
}

/// Download + install the pending update (from the last `update_check`), then
/// relaunch the app. Desktop-only.
#[tauri::command]
pub async fn update_install(
    app: AppHandle,
    updater_state: State<'_, crate::updater::UpdaterState>,
) -> Result<(), String> {
    #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
    {
        if crate::updater::immutable_install() {
            return Err("This install is managed by a system package manager — update it there.".into());
        }
        crate::updater::install(&app, &updater_state).await
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    {
        let _ = (&app, &updater_state);
        Err("auto-update is desktop-only".into())
    }
}

/// Whether in-app updates can work for this install: a desktop build that is
/// not store-managed (Nix/Flatpak/Snap). The frontend uses this to swap the
/// Updates settings for a package-manager hint and skip update checks (#28).
#[tauri::command]
pub fn update_supported() -> bool {
    #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
    {
        !crate::updater::immutable_install()
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    {
        false
    }
}

// ─── Config Commands ──────────────────────────────────────────────────────────

/// Load a theme file and return it as a JSON value.
///
/// `theme_path` is an absolute path, or the name of a file in the themes
/// folder (`nord-tweaked.toml`, or `nord-tweaked`) — see
/// [`crate::config::theme::resolve_theme_path`].
///
/// The TOML is parsed leniently — only valid TOML syntax is required; missing
/// theme fields are fine because the TypeScript `applyTheme` already handles
/// partial data (all fields optional).  Strict per-field color validation
/// (validate_theme) is NOT run here: bad values just fall back to CSS defaults
/// on the frontend, which is better UX than blocking with an error.
#[tauri::command]
pub async fn load_theme(
    paths: State<'_, crate::Paths>,
    theme_path: String,
) -> Result<serde_json::Value, String> {
    let path = crate::config::theme::resolve_theme_path(&paths.config_dir, &theme_path);
    let content = std::fs::read_to_string(&path)
        .map_err(|e| format!("Failed to read theme file '{}': {e}", path.display()))?;
    let toml_val: toml::Value = toml::from_str(&content)
        .map_err(|e| format!("Failed to parse theme TOML: {e}"))?;
    serde_json::to_value(&toml_val)
        .map_err(|e| format!("Failed to convert theme to JSON: {e}"))
}

/// Scan `<config_dir>/themes/` for *.toml files and return their names, ids
/// and paths.  Every .toml file is included regardless of whether it is a
/// complete valid theme — display name falls back to the filename stem when
/// the [meta] table is absent.  Full validation happens later when the user
/// clicks Apply.
#[tauri::command]
pub async fn list_custom_themes(
    paths: State<'_, crate::Paths>,
) -> Result<Vec<crate::config::theme::CustomThemeEntry>, String> {
    crate::config::theme::list_custom_themes_in(&paths.config_dir)
}

/// Save an imported theme as `<file_stem>.toml` in the themes folder. Without
/// `overwrite`, an existing file of that name is left alone and reported.
#[tauri::command]
pub async fn import_custom_theme(
    paths: State<'_, crate::Paths>,
    file_stem: String,
    content: String,
    overwrite: bool,
) -> Result<crate::config::theme::SaveThemeOutcome, String> {
    crate::config::theme::save_custom_theme(&paths.config_dir, &file_stem, &content, overwrite)
}

/// The themes folder as the user would find it, or `None` where they can't:
/// on iOS and Android it sits inside the app sandbox, so the UI talks about
/// importing instead of a folder.
///
/// The folder is created here if it doesn't exist yet: Settings tells the user
/// to put theme files in it, and on a fresh install nothing else has made it.
#[tauri::command]
pub fn custom_themes_dir(paths: State<'_, crate::Paths>) -> Option<String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = paths;
        None
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let dir = crate::config::theme::themes_dir(&paths.config_dir);
        // Still worth naming if this fails: the user can make it themselves.
        if let Err(e) = std::fs::create_dir_all(&dir) {
            tracing::warn!("Failed to create themes folder {}: {e}", dir.display());
        }
        Some(dir.to_string_lossy().into_owned())
    }
}

#[tauri::command]
pub async fn parse_quarkrc(content: String) -> Result<ParsedRc, String> {
    Ok(crate::config::quarkrc::parse_quarkrc(&content))
}

/// Load and parse the user's quarkrc from the resolved config dir.
/// Returns an empty ParsedRc if the file does not exist.
#[tauri::command]
pub async fn load_quarkrc(paths: State<'_, crate::Paths>) -> Result<ParsedRc, String> {
    let rc_path = paths.config_dir.join("quarkrc");

    if !rc_path.exists() {
        return Ok(ParsedRc { directives: vec![], errors: vec![] });
    }

    let content = std::fs::read_to_string(&rc_path)
        .map_err(|e| format!("Failed to read quarkrc: {}", e))?;

    Ok(crate::config::quarkrc::parse_quarkrc(&content))
}

// ─── Cache Management Commands ────────────────────────────────────────────────

/// Return aggregate statistics about the on-disk media cache.
#[tauri::command]
pub async fn get_cache_stats(
    cache_state: State<'_, CacheState>,
) -> Result<CacheStats, String> {
    Ok(cache_state.0.stats())
}

/// Wipe all entries from the media cache.
#[tauri::command]
pub async fn clear_media_cache(
    cache_state: State<'_, CacheState>,
) -> Result<(), String> {
    cache_state.0.clear()
}

/// Update the maximum cache size. Evicts LRU entries if the current size exceeds the new limit.
#[tauri::command]
pub async fn set_cache_size_limit(
    cache_state: State<'_, CacheState>,
    size_mb: u64,
) -> Result<(), String> {
    cache_state.0.set_max_size_mb(size_mb)
}

/// On-disk size of the matrix-sdk event-cache store, split into the main SQLite
/// DB and its `-wal`/`-shm` sidecars. Returns `(main_bytes, sidecar_bytes)`.
fn event_cache_store_bytes(app_handle: &AppHandle) -> Result<(u64, u64), String> {
    let data_dir = app_handle
        .path()
        .app_data_dir()
        .map_err(|e| format!("Could not resolve data dir: {e}"))?;
    let size_of = |suffix: &str| -> u64 {
        let path = data_dir.join(format!("matrix-sdk-event-cache.sqlite3{suffix}"));
        std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0)
    };
    let main = size_of("");
    let sidecars = size_of("-wal") + size_of("-shm");
    Ok((main, sidecars))
}

/// On-disk size of the matrix-sdk event-cache store (the SQLite DB that
/// server-side search persists scanned events into). Sums the main DB plus its
/// `-wal`/`-shm` sidecars. This is typically the largest local store, and grows
/// with deep history searches — surfaced so the user can clear it.
#[tauri::command]
pub async fn get_event_cache_size(
    app_handle: AppHandle,
    index_state: State<'_, crate::search_index::SearchIndexState>,
) -> Result<u64, String> {
    let (main, sidecars) = event_cache_store_bytes(&app_handle)?;
    // Include the search index — it's the other half of the on-disk "search
    // cache" and grows with indexed history, so the Settings readout should
    // reflect both.
    let index_bytes = index_state.get().map(|idx| idx.size_bytes()).unwrap_or(0);
    Ok(main + sidecars + index_bytes)
}

/// Global, on-demand diagnostics snapshot of the event cache: how much is
/// actually cached (events / rooms) alongside the on-disk store size. Used by
/// the `:debug cache` viewer and the Settings cache summary so cache behaviour
/// (e.g. "did search populate the cache?") is debuggable.
#[derive(Serialize)]
pub struct EventCacheDiagnostics {
    /// `matrix-sdk-event-cache.sqlite3` main DB size in bytes.
    store_main_bytes: u64,
    /// `-wal` + `-shm` sidecar size in bytes.
    store_wal_bytes: u64,
    /// main + sidecars.
    store_total_bytes: u64,
    /// Joined rooms (the population we inspect).
    rooms_total: usize,
    /// Joined rooms that currently hold at least one cached event.
    rooms_with_cached_events: usize,
    /// Total cached events summed across all joined rooms.
    total_cached_events: usize,
}

/// Build an [`EventCacheDiagnostics`] snapshot. Iterates joined rooms and counts
/// each room's stored events across every chunk on disk (`count_stored_events`,
/// chunk metadata only), not the event cache's in-memory view, which since
/// matrix-sdk 0.20 holds only the last chunk (#189). Per-room errors are
/// skipped (best-effort) so one bad room can't fail the whole snapshot.
#[tauri::command]
pub async fn get_event_cache_diagnostics(
    state: State<'_, MatrixState>,
    app_handle: AppHandle,
) -> Result<EventCacheDiagnostics, String> {
    let client = get_client(&state)?;
    let (store_main_bytes, store_wal_bytes) = event_cache_store_bytes(&app_handle)?;

    let rooms = client.joined_rooms();
    let rooms_total = rooms.len();
    let mut rooms_with_cached_events = 0usize;
    let mut total_cached_events = 0usize;

    for room in rooms {
        let Ok(n) = crate::matrix::timeline::count_stored_events(&client, room.room_id()).await else {
            continue;
        };
        if n > 0 {
            rooms_with_cached_events += 1;
            total_cached_events += n;
        }
    }

    Ok(EventCacheDiagnostics {
        store_main_bytes,
        store_wal_bytes,
        store_total_bytes: store_main_bytes + store_wal_bytes,
        rooms_total,
        rooms_with_cached_events,
        total_cached_events,
    })
}

/// Per-room event-cache footprint (cached event count + estimated bytes +
/// timestamp range) for the current room shown in the `:debug cache` viewer.
#[tauri::command]
pub async fn get_room_cache_diagnostics(
    state: State<'_, MatrixState>,
    room_id: String,
) -> Result<crate::matrix::timeline::RoomCacheDiagnostics, String> {
    let client = get_client(&state)?;
    crate::matrix::timeline::room_cache_diagnostics(&client, &room_id).await
}

/// Clear the matrix-sdk event-cache store. The event cache only backs
/// server-side search now (the live timeline uses raw `room.messages()`), so
/// this is a safe, rebuildable cache to wipe — it just means the next search
/// re-fetches from the homeserver. Clears the persisted chunks at the store
/// level, with no per-room reload.
///
/// Notes: (1) SQLite frees the pages for reuse but doesn't shrink the file on
/// disk until it's compacted on a later restart, so the on-disk size may not
/// drop immediately even though the content is gone. (2) Rooms whose cache was
/// already loaded into memory this session keep that copy until restart; the
/// persisted store is what's wiped.
#[tauri::command]
pub async fn clear_event_cache(
    state: State<'_, MatrixState>,
    index_state: State<'_, crate::search_index::SearchIndexState>,
) -> Result<(), String> {
    let client = get_client(&state)?;
    // Through the event cache rather than its store, so live room views are
    // told they were cleared instead of holding events the store no longer has.
    client
        .event_cache()
        .ok_or("Event cache is disabled")?
        .clear_all_rooms()
        .await
        .map_err(|e| format!("Failed to clear event cache: {e}"))?;
    // Also wipe the search index — it's the other half of the "search cache" and
    // would otherwise keep serving (now-orphaned) results. Rooms drop back to
    // re-scanning until indexed again.
    if let Some(idx) = index_state.get() {
        if let Err(e) = idx.clear() {
            tracing::warn!("failed to clear search index: {e}");
        }
    }
    Ok(())
}

// ─── Notification Commands ────────────────────────────────────────────────────

/// Return the current notification configuration.
#[tauri::command]
pub async fn get_notification_config(
    config_state: State<'_, Mutex<NotificationConfig>>,
) -> Result<NotificationConfig, String> {
    let guard = config_state.lock().map_err(|_| "Notification config lock poisoned")?;
    Ok(guard.clone())
}

/// Apply a Settings edit to the notification configuration and persist it.
///
/// Only the fields Settings owns are taken from `config` — see
/// [`NotificationConfig::with_preferences`]. Mutes and push each have their
/// own command because each has a homeserver- or OS-side effect to keep in
/// step, and a stale Settings draft must not be able to undo one.
#[tauri::command]
pub async fn set_notification_config(
    config_state: State<'_, Mutex<NotificationConfig>>,
    paths: State<'_, crate::Paths>,
    config: NotificationConfig,
) -> Result<(), String> {
    let mut guard = config_state.lock().map_err(|_| "Notification config lock poisoned")?;
    let merged = guard.with_preferences(config);
    crate::notifications::save_notification_config_to(&paths.config_dir, &merged)?;
    // The iOS extension renders notifications this process never sees, and it
    // cannot read the config dir. Without this, turning previews off would leave
    // message text on the lock screen for every pushed notification.
    if let Err(e) = crate::secrets::write_nse_display(merged.show_body, merged.show_sender) {
        tracing::warn!("Could not share display preferences with the notification extension: {e}");
    }
    *guard = merged;
    Ok(())
}

/// Mute a room: set the Matrix push rule, and record it locally.
///
/// The push rule is the part that matters under push notifications — a local
/// list is invisible to the homeserver, which would go on waking the device
/// for every message in a room the user muted, only for the device to discard
/// it. The rule also syncs the mute to the user's other clients.
///
/// The local list records the rule writes that *failed*, and is what silences
/// the room on this device when one does. A successful mute is not recorded:
/// the rule already silences the room everywhere, and an entry that outlived it
/// could not be told apart from a real failure — see the note on the write.
///
/// Returns whether the rule reached the homeserver. It is deliberately not an
/// `Err`: the mute *did* take effect locally, so failing the whole call would
/// misreport it. What the caller must not do is ignore the outcome — see
/// `notifications::mute_outcome`.
#[tauri::command]
pub async fn mute_room(
    state: State<'_, MatrixState>,
    config_state: State<'_, Mutex<NotificationConfig>>,
    paths: State<'_, crate::Paths>,
    room_id: String,
) -> Result<crate::notifications::MuteOutcome, String> {
    let rule = set_room_mute(&state, &room_id, true).await;
    // The list records only the mutes the homeserver did *not* take. DESIGN.md
    // gives it exactly one job — stopping a failed rule write from making the
    // mute appear to do nothing on this device — and recording successful mutes
    // too is what stopped it doing that job: an entry could mean either "the
    // write failed, honour this locally" or "this synced ages ago and has since
    // been unmuted from another client", and nothing could tell the two apart.
    // So the readers had to choose, and they chose differently: the OS gate
    // honoured every entry while the in-app toast ignored any entry for a room
    // it had cached, leaving a room muted or not depending on whether the window
    // had focus. A successful mute now leaves nothing behind to go stale, and
    // both gates can honour the list unconditionally.
    let synced = rule.is_ok();
    update_mute_list(&config_state, &paths, |rooms| {
        apply_mute_attempt(rooms, &room_id, synced)
    })?;
    Ok(crate::notifications::mute_outcome(rule, true))
}

/// Unmute a room: clear the Matrix push rule, and drop it from the local list.
#[tauri::command]
pub async fn unmute_room(
    state: State<'_, MatrixState>,
    config_state: State<'_, Mutex<NotificationConfig>>,
    paths: State<'_, crate::Paths>,
    room_id: String,
) -> Result<crate::notifications::MuteOutcome, String> {
    let rule = set_room_mute(&state, &room_id, false).await;
    update_mute_list(&config_state, &paths, |rooms| {
        rooms.retain(|r| r != &room_id);
    })?;
    Ok(crate::notifications::mute_outcome(rule, false))
}

/// Apply the mute to the homeserver's push rules, reporting whether it landed.
///
/// Used to swallow every failure into a `tracing::warn!`, which was survivable
/// while the local list could still silence the room here. Under push it is
/// not: the homeserver goes on waking the device for a room the user muted,
/// and a failed *unmute* leaves a rule that keeps the room silent everywhere
/// while the UI says otherwise. Neither is something to discover from a log.
async fn set_room_mute(
    state: &State<'_, MatrixState>,
    room_id: &str,
    mute: bool,
) -> Result<(), String> {
    use matrix_sdk::notification_settings::{IsEncrypted, IsOneToOne, RoomNotificationMode};
    use matrix_sdk::ruma::RoomId;

    let client = get_client(state)?;
    let parsed = RoomId::parse(room_id).map_err(|e| format!("Not a room id: {e}"))?;

    let settings = client.notification_settings().await;
    let result = if mute {
        settings
            .set_room_notification_mode(&parsed, RoomNotificationMode::Mute)
            .await
    } else if let Some(room) = client.get_room(&parsed) {
        // Unmuting needs the room's shape to know which default to restore.
        let is_encrypted: IsEncrypted = room.latest_encryption_state().await.map(|s| s.is_encrypted()).unwrap_or(false).into();
        // The SDK defines one-to-one as exactly two members, not as "is a DM" —
        // it selects between the `.m.rule.room_one_to_one` and `.m.rule.message`
        // defaults, so a DM that grew a third member is no longer one-to-one.
        let is_one_to_one: IsOneToOne = (room.active_members_count() == 2).into();
        settings.unmute_room(&parsed, is_encrypted, is_one_to_one).await
    } else {
        // Not synced yet (cold start), or left/forgotten. Bailing out here would
        // strand the `.m.rule.override` Mute rule on the homeserver while the
        // local list says unmuted — and a server-side Mute empties push_actions,
        // so `notify::evaluate` would drop every event from the room forever
        // with the UI insisting it was unmuted. Dropping the user-defined rules
        // clears the override without needing the room's shape; the account
        // default then applies, which is what unmuting means.
        tracing::warn!("Room {room_id} not in store, clearing its push rules instead");
        settings.delete_user_defined_room_rules(&parsed).await
    };
    result.map_err(|e| {
        tracing::warn!("Failed to set push rule for {room_id}: {e}");
        e.to_string()
    })
}

/// Move `mute_rooms` to match the outcome of a mute attempt: an entry when the
/// rule write failed, no entry when it landed.
///
/// Split out of `mute_room` because that needs Tauri state to run and this rule
/// is the whole of the fix — see the note at the call site for why recording
/// successful mutes broke the list's one job.
fn apply_mute_attempt(rooms: &mut Vec<String>, room_id: &str, synced: bool) {
    if synced {
        rooms.retain(|r| r != room_id);
    } else if !rooms.iter().any(|r| r == room_id) {
        rooms.push(room_id.to_owned());
    }
}

/// Mutate the local mute list and persist it. Persisting is the point: without
/// it a mute is forgotten on restart, and the next Settings save can resurrect
/// or drop mutes depending on how stale the frontend's cached config is.
fn update_mute_list(
    config_state: &State<'_, Mutex<NotificationConfig>>,
    paths: &State<'_, crate::Paths>,
    mutate: impl FnOnce(&mut Vec<String>),
) -> Result<(), String> {
    let mut guard = config_state.lock().map_err(|_| "Notification config lock poisoned")?;
    mutate(&mut guard.mute_rooms);
    let snapshot = guard.clone();
    crate::notifications::save_notification_config_to(&paths.config_dir, &snapshot)
}

/// Create the Android notification channels (Messages / Mentions / Background
/// sync). No-op on other platforms. Invoked from the frontend's notification
/// init rather than app setup, because the mobile plugin's Kotlin side only
/// becomes callable once the webview has loaded.
#[tauri::command]
pub async fn init_notification_channels(app_handle: AppHandle) -> Result<(), String> {
    crate::notify::setup_channels(&app_handle);
    Ok(())
}

/// Dismiss all live OS notifications for a room (e.g. when it's opened
/// locally; the read-receipt sync path covers reads from other devices).
#[tauri::command]
pub async fn clear_room_notifications(
    app_handle: AppHandle,
    room_id: String,
) -> Result<(), String> {
    crate::notify::cancel_room(&app_handle, &room_id);
    Ok(())
}

/// Current push state for the Settings UI.
///
/// Read-only: opening Settings must not be what mints `push.json`, which on
/// desktop would create the file for a platform that can never use it.
///
/// The account-wide mute is read here rather than left to a second call,
/// because it is a rung of the same ladder: without it the whole chain can
/// report green while `.m.rule.master` guarantees the homeserver sends nothing.
/// A session is not required to answer — a logged-out client simply is not
/// muted — so a missing client narrows the answer instead of failing it.
#[tauri::command]
pub async fn get_push_status(
    matrix_state: State<'_, MatrixState>,
    config_state: State<'_, Mutex<NotificationConfig>>,
    paths: State<'_, crate::Paths>,
    app_handle: AppHandle,
) -> Result<crate::push::PushStatus, String> {
    let config = config_state
        .lock()
        .map_err(|_| "Notification config lock poisoned")?
        .clone();
    let state = crate::push::load_push_state(&paths.config_dir);
    let transport = crate::unifiedpush::transport_status_async(&app_handle).await;
    let account_muted = match get_client(&matrix_state) {
        Ok(client) => crate::notifications::account_muted(&client).await,
        Err(_) => false,
    };
    Ok(crate::push::status(&config, state.as_ref(), &transport, account_muted))
}

/// Is the account-wide `.m.rule.master` mute on?
///
/// Separate from `get_push_status` because it is not a push question. The rule
/// empties `push_actions` on the warm sync path too, so a desktop build — which
/// has no push section at all, and therefore never sees `PushReadiness` — is
/// silenced just as completely and needs somewhere to be told so.
///
/// Reads the SDK's cached ruleset, not the homeserver; see
/// `notifications::account_muted`.
#[tauri::command]
pub async fn get_account_mute(state: State<'_, MatrixState>) -> Result<bool, String> {
    match get_client(&state) {
        Ok(client) => Ok(crate::notifications::account_muted(&client).await),
        // No session yet: there is no account to be muted, and reporting that
        // as an error would put a toast in front of a user who has done nothing
        // wrong.
        Err(_) => Ok(false),
    }
}

/// Turn the account-wide mute on or off.
///
/// The action half of the report above: the rule was written by another client,
/// so without this the only way out of the state Quark just diagnosed is to go
/// and find that client. A real `Err` on failure — there is no local fallback
/// here, so nothing took effect and saying otherwise would leave the account
/// silent with the UI claiming it was fixed.
#[tauri::command]
pub async fn set_account_mute(state: State<'_, MatrixState>, muted: bool) -> Result<(), String> {
    let client = get_client(&state)?;
    crate::notifications::set_account_muted(&client, muted).await
}

/// Turn push on or off.
///
/// Switching it off unregisters immediately — leaving the pusher in place
/// would have the homeserver keep pushing to a device that has opted out — and
/// stops the transport, so the distributor is no longer waking the device for a
/// feature the user switched off.
///
/// Switching it on asks the transport for an address. On Android that address
/// arrives asynchronously at `PushEventService`, so returning `Ok` means the
/// request was made, not that pushes are flowing; `get_push_status` reports the
/// difference.
#[tauri::command]
pub async fn set_push_enabled(
    state: State<'_, MatrixState>,
    config_state: State<'_, Mutex<NotificationConfig>>,
    paths: State<'_, crate::Paths>,
    app_handle: AppHandle,
    enabled: bool,
) -> Result<(), String> {
    {
        let mut guard = config_state
            .lock()
            .map_err(|_| "Notification config lock poisoned")?;
        guard.push_enabled = enabled;
        let snapshot = guard.clone();
        crate::notifications::save_notification_config_to(&paths.config_dir, &snapshot)?;
    }

    if !enabled {
        // Best-effort: the preference is already saved, so a failed unregister
        // must not report the toggle itself as failed. Either way the delete is
        // recorded as owed — with no session there is no token to delete with,
        // and silently dropping it would leave the gateway holding a live
        // address for a user who opted out, with nothing left in Settings to
        // act on. `retry_pending_deletes` pays it off on the next login.
        match get_client(&state) {
            Ok(client) => {
                if let Err(e) = crate::push::unregister(&client, &paths.config_dir).await {
                    tracing::warn!("Deferring pusher removal: {e}");
                }
            }
            Err(_) => crate::push::defer_unregister(&paths.config_dir)?,
        }
        // Stop the transport too. Leaving the distributor subscribed would keep
        // waking the device for a feature the user just switched off.
        if let Err(e) = crate::unifiedpush::unsubscribe_async(&app_handle).await {
            tracing::warn!("Could not unsubscribe from the distributor: {e}");
        }
        // And forget the address, which is not something we can wait to be told
        // about. `on_unregistered` would do it, but the call above ends with
        // `removeDistributor`, so the callback has no distributor left to reach
        // us through and never arrives. A stale endpoint on disk is worse than
        // none: `should_request_endpoint` reads it as "already have one" and no
        // later login ever asks the transport again, leaving push permanently
        // dead with nothing in Settings admitting it.
        //
        // Android only. The APNs token is not a subscription — opting out tears
        // nothing down, and asking again hands back the same token — so it
        // cannot go stale the way a distributor endpoint can, and keeping it
        // lets re-enabling register immediately instead of waiting on a round
        // trip through the OS.
        #[cfg(target_os = "android")]
        if let Err(e) = crate::push::forget_endpoint(&paths.config_dir) {
            tracing::warn!("Could not forget the push endpoint: {e}");
        }
        return Ok(());
    }

    // Turning push on, iOS: ask the OS for a token — this opt-in is the first
    // moment one is warranted, since registering at launch minted one for every
    // install that never opted in — and register whatever is already on disk
    // from an earlier opt-in. Without this the toggle reads "on" while no
    // pusher exists until the next launch's `settle_pending_pushers`, which is
    // exactly the lying-switch state the readiness ladder exists to prevent.
    #[cfg(target_os = "ios")]
    {
        if let Err(e) = crate::apns::register_stored_token(&paths.config_dir).await {
            tracing::warn!("Could not register the stored APNs token: {e}");
        }
        return Ok(());
    }

    // Turning push on, Android: ask the distributor for an address. The
    // endpoint does not come back here — it arrives at PushEventService moments
    // later and registers itself — so a `true` return means "asked", not
    // "receiving". Settings reports the difference from `registered`.
    #[allow(unreachable_code)]
    match crate::unifiedpush::subscribe_async(&app_handle).await {
        Ok(true) => {}
        Ok(false) => {
            tracing::info!("Push enabled but no distributor is available");
            return Ok(());
        }
        Err(e) => {
            tracing::warn!("Could not reach a distributor: {e}");
            return Ok(());
        }
    }
    // A distributor that already had an endpoint for us may not announce it
    // again, so register whatever is on disk rather than waiting for a callback
    // that is not coming.
    #[cfg(target_os = "android")]
    if let Err(e) = crate::unifiedpush::register_stored_endpoint(&paths.config_dir).await {
        tracing::warn!("Could not register the stored push endpoint: {e}");
    }
    Ok(())
}

/// Commit to one named distributor and register with it.
///
/// The escape hatch for the case `set_push_enabled` cannot resolve on its own:
/// with several distributors installed and none saved, the connector refuses to
/// guess and registration stalls at `Waiting` with nothing the user can do.
/// Settings lists what `get_push_status` reported and calls this with the one
/// they picked.
#[tauri::command]
pub async fn select_push_distributor(
    app_handle: AppHandle,
    distributor: String,
) -> Result<(), String> {
    if distributor.trim().is_empty() {
        return Err("No distributor named".to_string());
    }
    // A `false` here means the distributor declined rather than that anything
    // broke — the endpoint arrives asynchronously at PushEventService either
    // way, and `get_push_status` is what reports whether it did.
    match crate::unifiedpush::select_distributor_async(&app_handle, &distributor).await {
        Ok(true) => Ok(()),
        Ok(false) => Err(format!("{distributor} would not accept the registration")),
        Err(e) => Err(e),
    }
}

/// Read-and-delete the cold-start notification action the platform captured —
/// MainActivity's mirror file on Android, `apns::quark_notification_tapped` on
/// iOS; both write the same `notify::PendingNotificationAction`. The frontend
/// calls this at boot to replay a tap that arrived before its listener was
/// registered, after warm taps to discard the duplicate file, and on iOS
/// whenever the tap event announces a fresh one.
#[tauri::command]
pub async fn take_pending_notification_action(
    app_handle: AppHandle,
) -> Result<Option<crate::notify::PendingNotificationAction>, String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let path = app_handle
            .path()
            .app_data_dir()
            .map_err(|e| e.to_string())?
            .join(crate::notify::PENDING_ACTION_FILENAME);
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        Ok(crate::notify::take_pending_action_from(&path, now_ms))
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let _ = app_handle;
        Ok(None)
    }
}

/// Send a test OS notification to verify the system is working.
#[tauri::command]
pub async fn test_notification(app_handle: AppHandle) -> Result<(), String> {
    use tauri_plugin_notification::NotificationExt;
    app_handle
        .notification()
        .builder()
        .title("Quark")
        .body("Notifications are working!")
        .show()
        .map_err(|e| format!("Failed to send test notification: {e}"))
}

// ─── Shell Commands ──────────────────────────────────────────────────────────

/// Open an http(s) URL in the browser `[links] browser` names, or the system
/// default.
///
/// Wraps `tauri-plugin-shell`'s `Shell::open` because the plugin's mobile JS
/// surface (`plugin:shell|open`) is broken on iOS and Android: the Swift /
/// Kotlin plugins call `parseArgs(String)` expecting a raw JSON string, but
/// `@tauri-apps/plugin-shell` (and the equivalent raw `invoke`) sends
/// `{ path, with }`, which fails to decode. Going through the Rust API
/// serializes the URL as a raw string, which the mobile plugins accept.
#[tauri::command]
pub async fn open_external_url(
    app_handle: AppHandle,
    config_state: State<'_, Mutex<AppConfig>>,
    url: String,
) -> Result<(), String> {
    // Only hand safe, web-style schemes to the OS opener. This is reachable from
    // message links, so the gate must live here, not only in the (bypassable)
    // frontend: `file:`, `javascript:`, `data:`, and OS-specific custom-protocol
    // handlers must never make it to `shell().open`. (`matrix:`/`mxc:` survive
    // HTML sanitization but aren't externally openable resources, so they're
    // dropped here too.)
    let parsed = url::Url::parse(&url).map_err(|_| "Invalid URL".to_string())?;
    let scheme = parsed.scheme();
    if !matches!(scheme, "http" | "https" | "mailto" | "ftp" | "magnet") {
        return Err(format!("refusing to open URL with scheme '{scheme}'"));
    }
    // What was checked is what gets opened, not the string it was parsed from.
    let url = parsed.to_string();

    // `[links] browser` takes web links on desktop; `mailto:` and `magnet:`
    // belong to whatever the OS has registered for them, not a browser. A
    // browser that fails to start falls back to the default rather than
    // swallowing the click.
    if cfg!(desktop) && matches!(scheme, "http" | "https") {
        let browser = config_state
            .lock()
            .map_err(|_| "App config lock poisoned")?
            .links
            .effective_browser()
            .to_string();
        if !browser.trim().is_empty() {
            let link = url.clone();
            let opened = tauri::async_runtime::spawn_blocking(move || crate::browsers::open_with(&browser, &link)).await;
            match opened.unwrap_or_else(|e| Err(e.to_string())) {
                Ok(()) => return Ok(()),
                Err(e) => tracing::warn!("{e}; opening the link with the system default"),
            }
        }
    }

    // The plugin's handler would inherit Quark's own environment; see
    // `child_env`.
    #[cfg(target_os = "linux")]
    {
        let _ = app_handle;
        crate::desktop_open::open_detached(&url)
    }
    #[cfg(not(target_os = "linux"))]
    {
        use tauri_plugin_shell::ShellExt;
        #[allow(deprecated)]
        app_handle.shell().open(url, None).map_err(|e| e.to_string())
    }
}

/// Choose the browser links open in: the system default (empty), or the command
/// of one `list_browsers` found. Nothing else is accepted from the webview,
/// because Quark runs what is stored here (see `apply_whole_config`). A
/// `set browser=` in `quarkrc` still wins over it (`LinksConfig::rc_browser`).
#[tauri::command]
pub async fn set_link_browser(
    config_state: State<'_, Mutex<AppConfig>>,
    paths: State<'_, crate::Paths>,
    command: String,
) -> Result<(), String> {
    if !crate::browsers::is_choice(&command, &list_browsers().await) {
        return Err("Not a browser found on this machine".into());
    }
    let path = crate::config::app_config::config_path_in(&paths.config_dir);
    let mut guard = config_state.lock().map_err(|_| "App config lock poisoned")?;
    let mut next = guard.clone();
    next.links.browser = command;
    crate::config::app_config::save_app_config_to(&path, &next)?;
    *guard = next;
    Ok(())
}

/// Browsers found on this machine, offered as presets for `[links] browser`.
#[tauri::command]
pub async fn list_browsers() -> Vec<crate::browsers::Browser> {
    tauri::async_runtime::spawn_blocking(crate::browsers::detect).await.unwrap_or_default()
}
