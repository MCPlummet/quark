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

/// A megolm session belonging to another user's device: it encrypts messages to
/// a room, and its key can reach the test client late, the ways a real one does.
pub struct RemoteSession {
    room: String,
    outbound: matrix_sdk::encryption::vodozemac::megolm::GroupSession,
    /// What both a key export and the server-side backup hold of the session.
    key: Value,
}

impl RemoteSession {
    pub fn new(room: &str) -> Self {
        use matrix_sdk::encryption::vodozemac::{
            megolm::{GroupSession, InboundGroupSession, SessionConfig},
            Curve25519PublicKey, Curve25519SecretKey, Ed25519SecretKey,
        };
        let outbound = GroupSession::new(SessionConfig::version_1());
        let mut inbound =
            InboundGroupSession::new(&outbound.session_key(), SessionConfig::version_1());
        let key = json!({
            "algorithm": "m.megolm.v1.aes-sha2",
            "sender_key": Curve25519PublicKey::from(&Curve25519SecretKey::new()).to_base64(),
            "session_key": inbound.export_at(0).expect("index 0").to_base64(),
            "sender_claimed_keys": { "ed25519": Ed25519SecretKey::new().public_key().to_base64() },
            "forwarding_curve25519_key_chain": [],
        });
        Self { room: room.to_owned(), outbound, key }
    }

    pub fn session_id(&self) -> String {
        self.outbound.session_id()
    }

    /// `body` as `sender` sent it: an `m.room.encrypted` timeline event.
    pub fn message(&mut self, event_id: &str, sender: &str, ts: u64, body: &str) -> Value {
        let plaintext = json!({
            "type": "m.room.message",
            "room_id": self.room,
            "content": { "msgtype": "m.text", "body": body },
        });
        let ciphertext = self.outbound.encrypt(plaintext.to_string()).to_base64();
        json!({
            "type": "m.room.encrypted",
            "event_id": event_id,
            "sender": sender,
            "origin_server_ts": ts,
            "content": {
                "algorithm": "m.megolm.v1.aes-sha2",
                "ciphertext": ciphertext,
                "sender_key": self.key["sender_key"],
                "device_id": "OTHERDEVICE",
                "session_id": self.outbound.session_id(),
            },
        })
    }

    /// The key reaches `client`'s store, and is broadcast as any other is.
    pub async fn deliver_key_to(&self, client: &Client) {
        let mut key = self.key.clone();
        key["room_id"] = json!(self.room);
        key["session_id"] = json!(self.outbound.session_id());
        let keys: Vec<matrix_sdk_base::crypto::olm::ExportedRoomKey> =
            serde_json::from_value(json!([key])).expect("exported room key");
        let export =
            matrix_sdk_base::crypto::encrypt_room_key_export(&keys, "pass", 1).expect("export");
        let dir = tempfile::tempdir().expect("temp dir");
        let file = dir.path().join("keys.txt");
        std::fs::write(&file, export).expect("write export");
        let imported = client.encryption().import_room_keys(file, "pass").await.expect("import");
        assert_eq!(imported.imported_count, 1);
    }

    /// The key as the server-side backup returns it, encrypted to the backup's
    /// public key.
    pub fn backed_up(&self, backup_public_key: &str) -> Value {
        use matrix_sdk::encryption::vodozemac::{
            base64_encode, pk_encryption::PkEncryption, Curve25519PublicKey,
        };
        let public = Curve25519PublicKey::from_base64(backup_public_key).expect("backup key");
        let message = PkEncryption::from_key(public)
            .encrypt(self.key.to_string().as_bytes())
            .expect("encrypt for the backup");
        json!({
            "first_message_index": 0,
            "forwarded_count": 0,
            "is_verified": false,
            "session_data": {
                "ephemeral": base64_encode(message.ephemeral_key.to_vec()),
                "ciphertext": base64_encode(message.ciphertext),
                "mac": base64_encode(message.mac),
            },
        })
    }
}

impl TestHomeserver {
    /// Create a key backup, as if this device had received its key. Returns the
    /// backup's public key.
    pub async fn create_key_backup(&self) -> String {
        Mock::given(method("POST"))
            .and(path("/_matrix/client/v3/room_keys/version"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "version": "1" })))
            .mount(&self.server)
            .await;
        self.client.encryption().backups().create().await.expect("create a key backup");
        let requests = self.server.received_requests().await.expect("recorded requests");
        let created = requests
            .iter()
            .find(|r| r.url.path().ends_with("/room_keys/version") && r.method.as_str() == "POST")
            .expect("the backup's creation");
        let body: Value = created.body_json().expect("JSON body");
        body["auth_data"]["public_key"].as_str().expect("public key").to_owned()
    }

    /// Answer `GET /messages` for any room with `events`, newest first, as the
    /// whole of its history.
    pub async fn mount_messages(&self, events: Vec<Value>) {
        Mock::given(method("GET"))
            .and(wiremock::matchers::path_regex(r"^/_matrix/client/v3/rooms/[^/]+/messages$"))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(json!({ "start": "s", "chunk": events })),
            )
            .mount(&self.server)
            .await;
    }

    /// Wait until `n` requests have reached a path containing `fragment`.
    /// False if that takes more than two seconds.
    pub async fn wait_for_requests(&self, fragment: &str, n: usize) -> bool {
        for _ in 0..100 {
            if self.requests_to(fragment).await >= n {
                return true;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        false
    }
}
