//! Syncing with the homeserver, by whichever protocol the session speaks.
//!
//! Two parties sync: the app's long-lived warm loop ([`run_warm`]) and a push
//! wake (`push_wake`), which syncs once on a woken device. Both drive the same
//! [`SyncSession`], which hides the protocol: classic `/v3/sync`
//! ([`classic`]) or Sliding Sync, MSC4186 ([`sliding`]). One response at a
//! time, it folds the response into the store (where the SDK also runs the
//! event handlers in `events.rs`) and tells the room list what changed
//! (through a [`SyncTap`]). What differs between the two parties — long-polling
//! or not, retrying forever or once — is theirs to decide.
//!
//! ## Which protocol
//!
//! The warm loop picks one from the `[sync] mode` setting and the server's
//! `/versions` ([`choose_protocol`]), and records it in the store once it has
//! synced with it ([`record_protocol`]). A push wake uses whatever was recorded:
//! a cold wake has no config and no `/versions` of its own to decide with, and
//! the recorded protocol is the one whose stored position is current. Resuming
//! the other protocol's position means replaying everything since that one last
//! ran.
//!
//! ## Starting over
//!
//! A session that does not resume where the last one stopped — a Sliding Sync
//! connection the server forgot (`M_UNKNOWN_POS`), or a switch of protocol —
//! re-sends each room's latest events. Those from before the last successful
//! sync were delivered then, and notified or not then; notifying them again
//! would be a burst of stale notifications. [`last_synced_ms`] is when that
//! was, for the party syncing to treat as its catch-up floor. Events after it
//! are still news: they were never delivered.
//!
//! A start-over is remembered in the store ([`unfinished_restart`]) until a
//! session syncs: the SDK drops a forgotten connection's position at once, so
//! whoever opens the next session — a push wake in another process, say —
//! starts over too, without seeing the error that said so.
//!
//! [`SyncTap`]: crate::matrix::room_list_watch::SyncTap

pub mod classic;
pub mod sliding;

use matrix_sdk::ruma::presence::PresenceState;
use matrix_sdk::sliding_sync::Version;
use matrix_sdk::{Client, SlidingSync};
use tauri::Emitter;
use tracing::{error, info, warn};

use crate::config::app_config::SyncMode;
use crate::matrix::room_list_watch::SyncTap;

/// Who is syncing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Purpose {
    /// The app's long-lived loop: long-polls once it is caught up.
    Warm,
    /// A push wake: one request, answered with whatever the server has. The
    /// push already said there is something there, and a long poll on a woken
    /// device is battery spent waiting for nothing.
    Wake,
}

// ─── Protocol ────────────────────────────────────────────────────────────────

/// The sync protocol a session uses.
#[derive(Debug, Clone)]
pub enum Protocol {
    Classic,
    Sliding(Version),
}

impl Protocol {
    /// What [`record_protocol`] writes for this protocol.
    fn marker(&self) -> &'static str {
        match self {
            Protocol::Classic => "classic",
            Protocol::Sliding(Version::Stable) => "sliding-stable",
            // `None` never reaches here (see `sliding::sliding_version`);
            // written as the unstable endpoint, which is what an unadvertised
            // server serves.
            Protocol::Sliding(_) => "sliding-unstable",
        }
    }

    fn from_marker(marker: &str) -> Option<Self> {
        match marker {
            "classic" => Some(Protocol::Classic),
            "sliding-stable" => Some(Protocol::Sliding(Version::Stable)),
            "sliding-unstable" => Some(Protocol::Sliding(Version::Unstable)),
            _ => None,
        }
    }

    pub fn name(&self) -> &'static str {
        match self {
            Protocol::Classic => "classic",
            Protocol::Sliding(_) => "sliding",
        }
    }

    /// Whether two protocols resume from the same stored position.
    fn same_as(&self, other: &Protocol) -> bool {
        self.marker() == other.marker()
    }
}

/// Where in the state store [`record_protocol`] keeps its marker.
const PROTOCOL_KEY: &[u8] = b"tel.quark.sync_protocol";

/// Remember which protocol this session last synced with.
pub async fn record_protocol(client: &Client, protocol: &Protocol) {
    let marker = protocol.marker();
    if let Err(e) = client.state_store().set_custom_value(PROTOCOL_KEY, marker.as_bytes().to_vec()).await {
        warn!("Could not record the sync protocol ({marker}): {e}");
    }
}

/// The protocol this session last synced with. A session from before Sliding
/// Sync support has no marker and has only ever synced classically.
pub async fn recorded_protocol(client: &Client) -> Protocol {
    match client.state_store().get_custom_value(PROTOCOL_KEY).await {
        Ok(Some(bytes)) => std::str::from_utf8(&bytes)
            .ok()
            .and_then(Protocol::from_marker)
            .unwrap_or(Protocol::Classic),
        Ok(None) => Protocol::Classic,
        Err(e) => {
            warn!("Could not read the recorded sync protocol: {e}");
            Protocol::Classic
        }
    }
}

/// Decide which protocol the warm loop speaks, from the configured mode and the
/// homeserver's `/versions`.
///
/// `auto` uses Sliding Sync only where the server advertises it. When
/// `/versions` cannot be read (offline at launch, say) the session keeps the
/// protocol it last used rather than guessing: switching protocols is a
/// catch-up from wherever the other one stopped.
pub async fn choose_protocol(client: &Client, mode: SyncMode) -> Protocol {
    if mode == SyncMode::Classic {
        return Protocol::Classic;
    }
    match client.supported_versions().await {
        Ok(supported) => match sliding::sliding_version(&supported, mode) {
            Some(version) => Protocol::Sliding(version),
            None => {
                info!("Homeserver does not advertise Sliding Sync; using classic sync");
                Protocol::Classic
            }
        },
        Err(e) => {
            let last = recorded_protocol(client).await;
            match (mode, last) {
                (SyncMode::Sliding, Protocol::Classic) => {
                    warn!("Could not read /versions ({e}); Sliding Sync forced, using the unstable endpoint");
                    Protocol::Sliding(Version::Unstable)
                }
                (_, last) => {
                    warn!("Could not read /versions ({e}); keeping the last sync protocol ({})", last.name());
                    last
                }
            }
        }
    }
}

// ─── Last successful sync ────────────────────────────────────────────────────

/// Where in the state store [`last_synced_ms`] is kept.
pub(crate) const LAST_SYNCED_KEY: &[u8] = b"tel.quark.last_synced_ms";

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// When this session last finished a sync, by either party and in any process
/// — the floor below which a session that starts over is replaying events
/// already delivered (see the module docs).
pub async fn last_synced_ms(client: &Client) -> Option<u64> {
    let bytes = client.state_store().get_custom_value(LAST_SYNCED_KEY).await.ok().flatten()?;
    std::str::from_utf8(&bytes).ok()?.parse().ok()
}

/// Where in the state store [`unfinished_restart`] is kept.
const RESTART_FLOOR_KEY: &[u8] = b"tel.quark.restart_floor_ms";

/// The session is starting over: what it re-sends from before the last
/// successful sync is catch-up, not news. Raises this process's catch-up floor
/// and remembers it for whichever session syncs next. Returns the floor.
pub async fn starting_over(client: &Client) -> Option<u64> {
    let at = last_synced_ms(client).await?;
    crate::events::raise_catch_up_floor(at);
    if let Err(e) = client.state_store().set_custom_value(RESTART_FLOOR_KEY, at.to_string().into_bytes()).await {
        warn!("Could not record the restart floor: {e}");
    }
    Some(at)
}

/// The catch-up floor of a start-over no session has synced since, if any. A
/// session opened now starts over with it.
pub async fn unfinished_restart(client: &Client) -> Option<u64> {
    let bytes = client.state_store().get_custom_value(RESTART_FLOOR_KEY).await.ok().flatten()?;
    std::str::from_utf8(&bytes).ok()?.parse().ok()
}

async fn stamp_synced(client: &Client) {
    let now = now_ms().to_string();
    if let Err(e) = client.state_store().set_custom_value(LAST_SYNCED_KEY, now.into_bytes()).await {
        warn!("Could not record the sync time: {e}");
    }
}

// ─── Session ─────────────────────────────────────────────────────────────────

/// Why a sync attempt failed, as far as what to do next is concerned.
#[derive(Debug)]
pub enum SyncFailure {
    /// The server forgot the Sliding Sync connection (`M_UNKNOWN_POS`). The
    /// session is spent: open a new one, which starts over.
    Reset,
    /// The server does not serve the protocol at all (404, 405,
    /// `M_UNRECOGNIZED`).
    Unsupported(String),
    /// The server answered, but not with what was asked: a request error (4xx)
    /// or a response that cannot be read.
    Refused(String),
    /// No usable answer: offline, timed out, a server error (5xx) or rate
    /// limit — the server restarting looks like this — or a local failure.
    Failed(String),
}

impl std::fmt::Display for SyncFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SyncFailure::Reset => f.write_str("the server forgot the sync connection"),
            SyncFailure::Unsupported(e) | SyncFailure::Refused(e) | SyncFailure::Failed(e) => f.write_str(e),
        }
    }
}

impl SyncFailure {
    fn from_error(error: matrix_sdk::Error) -> Self {
        if sliding::is_unknown_pos(&error) {
            SyncFailure::Reset
        } else if sliding::is_unsupported(&error) {
            SyncFailure::Unsupported(error.to_string())
        } else if is_refusal(&error) {
            SyncFailure::Refused(error.to_string())
        } else {
            SyncFailure::Failed(error.to_string())
        }
    }
}

/// Whether the server itself answered a request it could not or would not
/// serve, rather than being down, overloaded or behind a proxy that is.
fn is_refusal(error: &matrix_sdk::Error) -> bool {
    use matrix_sdk::ruma::api::error::{ErrorBody, FromHttpResponseError};
    use matrix_sdk::HttpError;
    if let Some(api) = error.as_client_api_error() {
        let status = api.status_code;
        // A gateway's HTML error page is not the homeserver speaking.
        let from_the_server = !matches!(api.body, ErrorBody::NotJson { .. });
        return status.is_client_error() && status.as_u16() != 429 && from_the_server;
    }
    matches!(
        error,
        matrix_sdk::Error::Http(http)
            if matches!(http.as_ref(), HttpError::Api(api)
                if matches!(api.as_ref(), FromHttpResponseError::Deserialization(_)))
    )
}

enum Connection {
    Classic(classic::ClassicSession),
    Sliding(SlidingSync),
}

/// One run of syncing with one protocol, from the position the store holds.
///
/// Each [`SyncSession::next`] is one response, folded into the store with the
/// room list told what changed. A failed attempt leaves the session usable for
/// a retry, except after [`SyncFailure::Reset`].
pub struct SyncSession {
    client: Client,
    connection: Connection,
    tap: SyncTap,
    /// Whether a response has been handled; see [`unfinished_restart`].
    synced: bool,
}

impl SyncSession {
    pub async fn open(client: &Client, protocol: &Protocol, purpose: Purpose) -> Result<Self, String> {
        // Sliding Sync takes `set_presence` from the client rather than per
        // request. Unavailable, as classic sync asks for, so Synapse does not
        // write a presence update on every poll.
        if let Err(e) = client.set_presence(PresenceState::Unavailable, None, false).await {
            warn!("Could not set sync presence: {e}");
        }
        // Before the first request, so it sees the first response.
        let tap = SyncTap::new(client);
        let connection = match protocol {
            Protocol::Classic => Connection::Classic(classic::ClassicSession::open(client, purpose).await),
            Protocol::Sliding(version) => {
                Connection::Sliding(sliding::build(client, version.clone(), purpose).await?)
            }
        };
        Ok(Self { client: client.clone(), connection, tap, synced: false })
    }

    /// Sync once. Returns how many rooms the response updated.
    pub async fn next(&mut self, app: Option<&tauri::AppHandle>) -> Result<usize, SyncFailure> {
        let rooms = match &mut self.connection {
            Connection::Classic(session) => session.next(&self.client).await.map_err(SyncFailure::from_error)?,
            Connection::Sliding(sliding) => {
                use futures_util::StreamExt;
                // The SDK's stream is a loop of single requests; one item of a
                // fresh stream is one request.
                let stream = sliding.sync();
                futures_util::pin_mut!(stream);
                match stream.next().await {
                    Some(Ok(summary)) => summary.rooms.len(),
                    Some(Err(e)) => return Err(SyncFailure::from_error(e)),
                    None => return Err(SyncFailure::Failed("the sync stream ended".to_owned())),
                }
            }
        };
        self.tap.flush(app).await;
        stamp_synced(&self.client).await;
        if !self.synced {
            self.synced = true;
            // The start-over, if this was one, is done; whoever syncs next
            // resumes from this response.
            if let Err(e) = self.client.state_store().remove_custom_value(RESTART_FLOOR_KEY).await {
                warn!("Could not clear the restart floor: {e}");
            }
        }
        Ok(rooms)
    }
}

// ─── Warm loop ───────────────────────────────────────────────────────────────

/// Maximum backoff on sync errors (2 minutes).
const MAX_BACKOFF_SECS: u64 = 120;

/// Consecutive errors from a server that advertises Sliding Sync, before `auto`
/// gives up on it for this run and syncs classically. Only before Sliding Sync
/// has worked at all: a half-finished implementation should not leave the app
/// unable to sync where classic sync would.
const REFUSALS_BEFORE_FALLBACK: u32 = 3;

/// Exponential backoff with jitter, so retries can't become a thundering herd
/// against the homeserver (e.g. causing Synapse's OTK upload worker lock
/// backoff to overflow).
struct Backoff {
    secs: u64,
}

impl Backoff {
    fn new() -> Self {
        Self { secs: 1 }
    }

    fn reset(&mut self) {
        self.secs = 1;
    }

    /// Sleep, then double the next wait up to the cap.
    async fn wait(&mut self) {
        let jitter = rand::random::<u64>() % self.secs.max(1);
        let delay = self.secs + jitter;
        info!("Retrying sync in {delay}s (backoff {}s + jitter {jitter}s)", self.secs);
        tokio::time::sleep(std::time::Duration::from_secs(delay)).await;
        self.secs = (self.secs * 2).min(MAX_BACKOFF_SECS);
    }
}

/// The configured `[sync] mode`, or the default when there is no app to ask.
pub fn configured_mode(app: Option<&tauri::AppHandle>) -> SyncMode {
    use tauri::Manager;
    app.and_then(|app| app.try_state::<std::sync::Mutex<crate::config::app_config::AppConfig>>())
        .and_then(|state| state.lock().ok().map(|config| config.sync.mode))
        .unwrap_or_default()
}

/// Consecutive failures before the frontend hears the connection is lost. One
/// is routine — the first poll after the machine wakes from sleep, a dropped
/// long poll — and is retried within a couple of seconds.
const FAILURES_BEFORE_DISCONNECTED: u32 = 2;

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

/// The app's sync loop, until its task is aborted.
///
/// Each response is the liveness signal the push path reads
/// (`note_warm_sync_progress`). Errors back off and retry on the same session;
/// a connection the server forgot gets a new session at once, and backs off
/// only if that keeps happening. Sliding Sync that the server turns out not to
/// serve gives way to classic sync for the rest of the run.
pub async fn run_warm(client: &Client, app: Option<&tauri::AppHandle>, mode: SyncMode) {
    let mut protocol = choose_protocol(client, mode).await;
    info!("Sync mode {mode:?}: using {} sync", protocol.name());
    let mut connected = false;
    let mut backoff = Backoff::new();
    // Whether `protocol` has synced once this run: a protocol that has worked
    // is not abandoned over later errors.
    let mut worked = false;
    let mut resets = 0u32;
    let mut refusals = 0u32;
    let mut failures = 0u32;

    loop {
        if !protocol.same_as(&recorded_protocol(client).await) {
            starting_over(client).await;
        }
        let mut session = match SyncSession::open(client, &protocol, Purpose::Warm).await {
            Ok(session) => session,
            Err(e) => {
                error!("{e}");
                backoff.wait().await;
                continue;
            }
        };
        // Recorded once the session has synced, not before: until then the
        // position a push wake should resume from is the old protocol's.
        let mut recorded = false;
        loop {
            match session.next(app).await {
                Ok(rooms) => {
                    crate::push_wake::note_warm_sync_progress();
                    if !worked {
                        info!("{} sync connected", protocol.name());
                        worked = true;
                    }
                    if !recorded {
                        record_protocol(client, &protocol).await;
                        recorded = true;
                    }
                    backoff.reset();
                    resets = 0;
                    refusals = 0;
                    failures = 0;
                    set_connected(app, &mut connected, true);
                    tracing::debug!("Sync response: {rooms} room(s)");
                }
                Err(SyncFailure::Reset) => {
                    info!("The server forgot the sync connection; starting a new one");
                    starting_over(client).await;
                    resets += 1;
                    // Once is routine; every time is a server (or a proxy in
                    // front of one) that cannot keep a connection, and each
                    // fresh connection is an initial sync's worth of work.
                    if resets > 1 {
                        backoff.wait().await;
                    }
                    break;
                }
                Err(failure) => {
                    error!("Sync error ({} sync): {failure}", protocol.name());
                    failures += 1;
                    if failures >= FAILURES_BEFORE_DISCONNECTED {
                        set_connected(app, &mut connected, false);
                    }
                    if let SyncFailure::Refused(_) = failure {
                        refusals += 1;
                    }
                    if should_fall_back(&protocol, mode, worked, &failure, refusals) {
                        warn!("Homeserver does not serve Sliding Sync; falling back to classic sync");
                        protocol = Protocol::Classic;
                        break;
                    }
                    backoff.wait().await;
                }
            }
        }
    }
}

/// Whether a Sliding Sync failure means this run should sync classically.
fn should_fall_back(protocol: &Protocol, mode: SyncMode, worked: bool, failure: &SyncFailure, refusals: u32) -> bool {
    if !matches!(protocol, Protocol::Sliding(_)) || worked {
        return false;
    }
    match failure {
        SyncFailure::Unsupported(_) => true,
        SyncFailure::Refused(_) => mode == SyncMode::Auto && refusals >= REFUSALS_BEFORE_FALLBACK,
        SyncFailure::Reset | SyncFailure::Failed(_) => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_protocol_marker_round_trips() {
        for protocol in [
            Protocol::Classic,
            Protocol::Sliding(Version::Stable),
            Protocol::Sliding(Version::Unstable),
        ] {
            let back = Protocol::from_marker(protocol.marker()).expect("known marker");
            assert_eq!(back.marker(), protocol.marker());
        }
        assert!(Protocol::from_marker("sliding-sideways").is_none());
    }

    #[test]
    fn only_sliding_sync_that_never_worked_falls_back() {
        let sliding = Protocol::Sliding(Version::Unstable);
        let gone = SyncFailure::Unsupported("404".into());
        let refused = SyncFailure::Refused("500".into());
        let offline = SyncFailure::Failed("offline".into());

        assert!(should_fall_back(&sliding, SyncMode::Sliding, false, &gone, 0));
        assert!(!should_fall_back(&sliding, SyncMode::Auto, true, &gone, 0), "it worked earlier this run");
        assert!(!should_fall_back(&Protocol::Classic, SyncMode::Auto, false, &gone, 0));

        // A server that advertises Sliding Sync and keeps refusing it: `auto`
        // gives up after a few, a forced `sliding` never does.
        assert!(!should_fall_back(&sliding, SyncMode::Auto, false, &refused, REFUSALS_BEFORE_FALLBACK - 1));
        assert!(should_fall_back(&sliding, SyncMode::Auto, false, &refused, REFUSALS_BEFORE_FALLBACK));
        assert!(!should_fall_back(&sliding, SyncMode::Sliding, false, &refused, 99));

        // Being offline says nothing about the server.
        assert!(!should_fall_back(&sliding, SyncMode::Auto, false, &offline, 99));
    }

    #[tokio::test]
    async fn the_recorded_protocol_survives_in_the_store() {
        let hs = crate::matrix::test_support::TestHomeserver::new().await;
        assert!(matches!(recorded_protocol(&hs.client).await, Protocol::Classic));
        record_protocol(&hs.client, &Protocol::Sliding(Version::Stable)).await;
        assert!(matches!(recorded_protocol(&hs.client).await, Protocol::Sliding(Version::Stable)));
        record_protocol(&hs.client, &Protocol::Classic).await;
        assert!(matches!(recorded_protocol(&hs.client).await, Protocol::Classic));
    }

    #[tokio::test]
    async fn classic_mode_needs_no_versions() {
        let hs = crate::matrix::test_support::TestHomeserver::new().await;
        assert!(matches!(choose_protocol(&hs.client, SyncMode::Classic).await, Protocol::Classic));
        assert_eq!(hs.requests_to("/versions").await, 0);
    }
}

#[cfg(test)]
mod warm_loop_tests {
    use super::*;
    use crate::matrix::test_support::{joined_rooms, own_join, sliding_rooms, TestHomeserver, SLIDING_SYNC_PATH};
    use serde_json::json;
    use wiremock::matchers::{method, path};
    use wiremock::{Mock, ResponseTemplate};

    /// Run the warm loop until `done` says so (or five seconds pass), then stop it.
    async fn run_until<F, Fut>(hs: &TestHomeserver, mode: SyncMode, done: F)
    where
        F: Fn() -> Fut,
        Fut: std::future::Future<Output = bool>,
    {
        // The loop reports each response to the push path's completion count,
        // which push_wake's tests wait on.
        let _serial = crate::push_wake::COMPLETION_TESTS.lock().await;
        let client = hs.client.clone();
        let task = tokio::spawn(async move { run_warm(&client, None, mode).await });
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
        while !done().await {
            assert!(tokio::time::Instant::now() < deadline, "the warm loop did not get there in time");
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        task.abort();
    }

    async fn mount_sliding_once(hs: &TestHomeserver, priority: u8, response: ResponseTemplate) {
        Mock::given(method("POST"))
            .and(path(SLIDING_SYNC_PATH))
            .respond_with(response)
            .up_to_n_times(1)
            .with_priority(priority)
            .mount(&hs.server)
            .await;
    }

    #[tokio::test]
    async fn a_server_without_sliding_sync_gets_classic_sync() {
        let hs = TestHomeserver::new().await;
        let not_here = json!({ "errcode": "M_UNRECOGNIZED", "error": "Unrecognized request" });
        let _ss = Mock::given(method("POST"))
            .and(path(SLIDING_SYNC_PATH))
            .respond_with(ResponseTemplate::new(404).set_body_json(not_here))
            .mount_as_scoped(&hs.server)
            .await;
        let _sync = hs.mount_sync(joined_rooms(&[("!fallback:example.org", vec![own_join()])])).await;
        // As if Sliding Sync had worked on an earlier run.
        record_protocol(&hs.client, &Protocol::Sliding(Version::Unstable)).await;

        // Recorded once classic sync has synced.
        run_until(&hs, SyncMode::Sliding, || async {
            matches!(recorded_protocol(&hs.client).await, Protocol::Classic)
        })
        .await;

        assert_eq!(hs.sliding_sync_requests().await.len(), 1, "one try, then classic");
    }

    /// A server restarting answers with gateway errors for a while. That is no
    /// reason to give up on Sliding Sync for the run — the fallback would be a
    /// classic sync from no position at all.
    #[test]
    fn only_the_server_itself_refusing_counts_against_sliding_sync() {
        use matrix_sdk::ruma::api::error::{ErrorBody, FromHttpResponseError, StandardErrorBody};
        use matrix_sdk::ruma::api::client::uiaa::UiaaResponse;
        use matrix_sdk::HttpError;

        let answered = |status: u16, body: ErrorBody| -> matrix_sdk::Error {
            let error = body.into_error(matrix_sdk::ruma::exports::http::StatusCode::from_u16(status).unwrap());
            let api = UiaaResponse::MatrixError(error);
            HttpError::Api(Box::new(FromHttpResponseError::Server(api))).into()
        };
        let matrix = || {
            ErrorBody::Standard(
                serde_json::from_value::<StandardErrorBody>(json!({ "errcode": "M_FORBIDDEN", "error": "no" })).unwrap(),
            )
        };
        let html = || ErrorBody::NotJson {
            bytes: Default::default(),
            deserialization_error: std::sync::Arc::new(serde_json::from_str::<serde_json::Value>("<html>").unwrap_err()),
        };

        assert!(matches!(SyncFailure::from_error(answered(400, matrix())), SyncFailure::Refused(_)));
        assert!(matches!(SyncFailure::from_error(answered(502, matrix())), SyncFailure::Failed(_)));
        assert!(matches!(SyncFailure::from_error(answered(429, matrix())), SyncFailure::Failed(_)));
        assert!(matches!(SyncFailure::from_error(answered(403, html())), SyncFailure::Failed(_)));
    }

    /// After `M_UNKNOWN_POS` the next connection starts from the first batch of
    /// the list, as a new connection does, rather than asking for the whole
    /// account at once.
    #[tokio::test]
    async fn a_forgotten_connection_starts_over_from_the_first_batch() {
        let hs = TestHomeserver::new().await;
        let room = "!reset:example.org";
        let ok = |pos: &str| ResponseTemplate::new(200).set_body_json(sliding_rooms(pos, &[(room, vec![own_join()])], vec![]));
        let forgot = json!({ "errcode": "M_UNKNOWN_POS", "error": "Unknown position" });
        let started = now_ms();
        mount_sliding_once(&hs, 1, ok("reset-1")).await;
        mount_sliding_once(&hs, 2, ResponseTemplate::new(400).set_body_json(forgot)).await;
        let _rest = hs.mount_sliding_sync(sliding_rooms("reset-2", &[(room, vec![own_join()])], vec![])).await;

        // The reset is remembered from the second request until the new
        // connection's first response.
        run_until(&hs, SyncMode::Sliding, || async {
            hs.sliding_sync_requests().await.len() >= 3 && unfinished_restart(&hs.client).await.is_none()
        })
        .await;

        let requests = hs.sliding_sync_requests().await;
        let pos = |i: usize| {
            let (request, body) = &requests[i];
            body["pos"].as_str().map(str::to_owned).or_else(|| {
                request.url.query_pairs().find(|(k, _)| k == "pos").map(|(_, v)| v.into_owned())
            })
        };
        assert_eq!(pos(1).as_deref(), Some("reset-1"));
        assert_eq!(pos(2), None, "the new connection has no position");
        assert_eq!(requests[2].1["lists"][sliding::LIST_NAME]["ranges"], json!([[0, 49]]));
        assert!(matches!(recorded_protocol(&hs.client).await, Protocol::Sliding(_)));
        assert!(
            crate::events::is_catch_up(started),
            "what the new connection re-sends from before the reset is catch-up"
        );
    }
}
