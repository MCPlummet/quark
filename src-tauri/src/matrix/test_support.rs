//! A homeserver for tests: a `wiremock` server and a `Client` logged in to it.
//!
//! For behaviour that lives in what the SDK stores from a sync and in which
//! requests the backend then sends — neither of which a pure-function test can
//! see. Sync the state a test needs with [`TestHomeserver::sync`], mount any
//! other endpoint the code under test is meant to reach, and count the requests
//! that arrived with [`TestHomeserver::requests_to`].
//!
//! Anything left unmounted answers 404. The SDK's own background traffic (key
//! uploads after a sync, for instance) lands there harmlessly, so tests count
//! the paths they care about rather than every request.
//!
//! Space and hierarchy state is cached process-wide (`spaces::HIERARCHY_CACHE`,
//! `RECONCILED`), and tests share the process: give each test its own room IDs.

use matrix_sdk::config::SyncSettings;
use matrix_sdk::authentication::matrix::MatrixSession;
use matrix_sdk::store::RoomLoadSettings;
use matrix_sdk::ruma::api::MatrixVersion;
use matrix_sdk::sync::SyncResponse;
use matrix_sdk::{Client, SessionMeta};
use serde_json::{json, Value};
use wiremock::matchers::{method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

/// The account every test client is logged in as.
pub const ME: &str = "@me:example.org";

pub struct TestHomeserver {
    pub server: MockServer,
    pub client: Client,
}

impl TestHomeserver {
    pub async fn new() -> Self {
        Self::with_versions([MatrixVersion::V1_1]).await
    }

    /// A homeserver advertising `versions`, for code whose request depends on
    /// them (ruma picks an endpoint's path from what the server supports).
    pub async fn with_versions(versions: impl IntoIterator<Item = MatrixVersion>) -> Self {
        let server = MockServer::start().await;
        // The app's own builder settings, so tests see what the app would.
        let client = crate::matrix::client::client_builder()
            .homeserver_url(server.uri())
            // Known up front, so the client never asks `/versions`.
            .server_versions(versions)
            .build()
            .await
            .expect("build test client");
        client
            .matrix_auth()
            .restore_session(MatrixSession {
                meta: SessionMeta {
                    user_id: ME.try_into().expect("user ID"),
                    device_id: "QUARKTEST".into(),
                },
                tokens: matrix_sdk::SessionTokens { access_token: "token".into(), refresh_token: None },
            }, RoomLoadSettings::default())
            .await
            .expect("restore test session");
        Self { server, client }
    }

    /// Answer the next `/sync` with `body` and run one sync through the SDK, so
    /// its store holds what `body` describes.
    pub async fn sync(&self, body: Value) -> SyncResponse {
        let _sync = self.mount_sync(body).await;
        self.client
            .sync_once(SyncSettings::default())
            .await
            .expect("sync against the test homeserver")
    }

    /// Answer `/sync` with `body` until the guard drops — for code under test
    /// that runs its own sync.
    pub async fn mount_sync(&self, body: Value) -> wiremock::MockGuard {
        Mock::given(method("GET"))
            .and(path("/_matrix/client/v3/sync"))
            .respond_with(ResponseTemplate::new(200).set_body_json(body))
            .mount_as_scoped(&self.server)
            .await
    }

    /// Answer Sliding Sync requests with `body` until the guard drops.
    pub async fn mount_sliding_sync(&self, body: Value) -> wiremock::MockGuard {
        Mock::given(method("POST"))
            .and(path(SLIDING_SYNC_PATH))
            .respond_with(ResponseTemplate::new(200).set_body_json(body))
            .mount_as_scoped(&self.server)
            .await
    }

    /// The bodies of the Sliding Sync requests received so far, oldest first.
    pub async fn sliding_sync_requests(&self) -> Vec<(wiremock::Request, Value)> {
        self.server
            .received_requests()
            .await
            .unwrap_or_default()
            .into_iter()
            .filter(|r| r.url.path() == SLIDING_SYNC_PATH)
            .map(|r| {
                let body = serde_json::from_slice(&r.body).unwrap_or(Value::Null);
                (r, body)
            })
            .collect()
    }

    /// Answer `GET /hierarchy` for `space` with `status` and `body`.
    ///
    /// Matched by suffix: the SDK picks the stable `v1` path or MSC2946's
    /// unstable one from the server's advertised versions.
    pub async fn mount_hierarchy(&self, space: &str, status: u16, body: Value) {
        let suffix = format!("/rooms/{space}/hierarchy");
        Mock::given(method("GET"))
            .and(move |req: &wiremock::Request| req.url.path().ends_with(&suffix))
            .respond_with(ResponseTemplate::new(status).set_body_json(body))
            .mount(&self.server)
            .await;
    }

    /// How many requests reached a path containing `fragment`.
    pub async fn requests_to(&self, fragment: &str) -> usize {
        self.server
            .received_requests()
            .await
            .unwrap_or_default()
            .iter()
            .filter(|r| r.url.path().contains(fragment))
            .count()
    }
}

/// A state event as a sync response carries it.
pub fn state_event(kind: &str, state_key: &str, sender: &str, content: Value) -> Value {
    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let n = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    json!({
        "type": kind,
        "state_key": state_key,
        "sender": sender,
        "content": content,
        "event_id": format!("$test-{n}"),
        "origin_server_ts": 1_700_000_000_000u64 + n,
    })
}

/// Our own join, which a joined room's state needs for the SDK to list it.
pub fn own_join() -> Value {
    state_event("m.room.member", ME, ME, json!({ "membership": "join" }))
}

/// A space's `m.space.child` for `child`, live (`via` set).
pub fn space_child(child: &str) -> Value {
    state_event("m.space.child", child, ME, json!({ "via": ["example.org"] }))
}

/// A `/sync` body whose `rooms.join` holds each `(room ID, state events)`.
///
/// Each body gets its own `next_batch`: the SDK skips a response whose token
/// matches the one it already holds, as a repeat.
pub fn joined_rooms(rooms: &[(&str, Vec<Value>)]) -> Value {
    static BATCH: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let batch = BATCH.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let join: serde_json::Map<String, Value> = rooms
        .iter()
        .map(|(id, state)| {
            (id.to_string(), json!({ "state": { "events": state }, "timeline": { "events": [] } }))
        })
        .collect();
    json!({ "next_batch": format!("test-batch-{batch}"), "rooms": { "join": join } })
}

/// The `m.room.create` that makes a room a space.
pub fn space_create() -> Value {
    state_event("m.room.create", "", ME, json!({ "creator": ME, "type": "m.space" }))
}

/// Where the SDK sends Sliding Sync requests (MSC4186's unstable endpoint).
pub const SLIDING_SYNC_PATH: &str = "/_matrix/client/unstable/org.matrix.simplified_msc3575/sync";

/// A Sliding Sync response at position `pos` carrying each
/// `(room ID, required state)` as a newly sent room, and `global_account_data`
/// in the account-data extension.
pub fn sliding_rooms(pos: &str, rooms: &[(&str, Vec<Value>)], global_account_data: Vec<Value>) -> Value {
    let rooms: serde_json::Map<String, Value> = rooms
        .iter()
        .map(|(id, state)| {
            (
                id.to_string(),
                json!({
                    "initial": true,
                    "required_state": state,
                    "timeline": [],
                    "joined_count": 1,
                    "invited_count": 0,
                }),
            )
        })
        .collect();
    json!({
        "pos": pos,
        "lists": { crate::matrix::sync::sliding::LIST_NAME: { "count": rooms.len() } },
        "rooms": rooms,
        "extensions": { "account_data": { "global": global_account_data, "rooms": {} } },
    })
}
