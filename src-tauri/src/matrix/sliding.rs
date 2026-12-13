//! Sliding Sync (MSC4186): which sync protocol a session speaks, and how its
//! Sliding Sync connection is shaped.
//!
//! Quark reads everything it shows from the SDK's store and the event handlers
//! in `events.rs`, and both work the same whichever protocol filled them: the
//! SDK turns each Sliding Sync response into the same `SyncResponse` shape the
//! classic `/v3/sync` produces before running handlers on it. So the
//! connection here is built to keep the store as complete as classic sync did:
//! one list over every room (joined and invited, spaces included), grown in
//! batches from the most recently active, with the state the app reads from
//! the store requested for each room. What Sliding Sync buys over the classic
//! loop is the order — recent rooms first, so a cold start shows the rooms that
//! matter before the long tail arrives — and lazy-loaded members, which the
//! classic filter never asked for.
//!
//! The warm loop (`client::spawn_sync_loop`) and a push wake (`push_wake`)
//! share one connection: same ID, same list, and the position persisted in the
//! store after every response (`share_pos`), so either can resume where the
//! other stopped. Which protocol the session last synced with is recorded in
//! the store too ([`record_protocol`]), because a cold push wake has no config
//! and no `/versions` of its own to decide with, and resuming the wrong
//! protocol's position means replaying everything since the other one last ran.

use matrix_sdk::ruma::events::StateEventType;
use matrix_sdk::sliding_sync::{PollTimeout, Version};
use matrix_sdk::{Client, SlidingSync, SlidingSyncList, SlidingSyncMode};
use tracing::{info, warn};

use crate::config::app_config::SyncMode;

/// The Sliding Sync connection ID (at most 16 characters, an SDK limit). Part
/// of the key the connection's position is stored under, so changing it starts
/// every session over with a fresh connection.
pub const CONNECTION_ID: &str = "quark";

/// The one list the connection keeps: every room, by recency.
pub const LIST_NAME: &str = "all_rooms";

/// Rooms added to the list per request while it grows to cover the account.
/// Each growth step is answered immediately (no long-poll), so this trades
/// request count against the size of each response.
const LIST_BATCH: u32 = 50;

/// Timeline events per room, matching the classic sync filter's limit
/// (`client::sync_filter`) so notifications and unread counts see the same
/// window of a busy room whichever protocol delivered it.
pub const TIMELINE_LIMIT: u32 = 20;

/// The state each room in the list carries, as `(type, state key)`.
///
/// Classic sync handed over a room's whole state; Sliding Sync hands over what
/// is asked for here, and only that reaches the store. Every type the app
/// reads from the store must be listed, or the read finds nothing:
///
/// - the room's row: name, topic, avatar, canonical alias, encryption, create
///   (room type, version), tombstone, join rules, history visibility, power
///   levels, and the member hints the SDK uses to name a room;
/// - spaces: every `m.space.child` and `m.space.parent`;
/// - emoji: every room pack (`im.ponies.room_emotes`), which can be keyed by
///   any state key;
/// - pinned events, for the pinned-messages panel;
/// - members, lazily: this account's own (`$ME`) and the senders of the
///   timeline events sent alongside (`$LAZY`). The member list fetches the rest
///   from `/members` when it is opened, which the SDK does on its own for a
///   room whose members it has not synced.
pub fn required_state() -> Vec<(StateEventType, String)> {
    const STATE: &[(&str, &str)] = &[
        ("m.room.name", ""),
        ("m.room.topic", ""),
        ("m.room.avatar", ""),
        ("m.room.canonical_alias", ""),
        ("m.room.encryption", ""),
        ("m.room.create", ""),
        ("m.room.tombstone", ""),
        ("m.room.join_rules", ""),
        ("m.room.history_visibility", ""),
        ("m.room.power_levels", ""),
        ("m.room.pinned_events", ""),
        ("io.element.functional_members", ""),
        ("m.space.child", "*"),
        ("m.space.parent", "*"),
        (crate::matrix::packs::ROOM_PACK_EVENT, "*"),
        ("m.room.member", "$LAZY"),
        ("m.room.member", "$ME"),
    ];
    STATE.iter().map(|(kind, key)| (StateEventType::from(*kind), (*key).to_owned())).collect()
}

/// Who is syncing on the connection.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Purpose {
    /// The app's long-lived loop: long-polls once the list covers every room.
    Warm,
    /// A push wake: one request, answered with whatever the server has. The
    /// push already said there is something there, and a long poll on a woken
    /// device is battery spent waiting for nothing.
    Wake,
}

/// Build the session's Sliding Sync connection.
///
/// The list starts small on every build and grows by [`LIST_BATCH`] per
/// request; with the position restored from the store, the server answers each
/// step with only what changed since the connection last saw those rooms.
pub async fn build(client: &Client, version: Version, purpose: Purpose) -> Result<SlidingSync, String> {
    let mut list = SlidingSyncList::builder(LIST_NAME)
        .sync_mode(SlidingSyncMode::new_growing(LIST_BATCH))
        .timeline_limit(TIMELINE_LIMIT)
        .required_state(required_state());
    if purpose == Purpose::Wake {
        list = list.requires_timeout(|_| PollTimeout::None);
    }
    client
        .sliding_sync(CONNECTION_ID)
        .map_err(|e| format!("Could not start Sliding Sync: {e}"))?
        .version(version)
        .share_pos()
        .with_all_extensions()
        .add_list(list)
        .build()
        .await
        .map_err(|e| format!("Could not start Sliding Sync: {e}"))
}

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
            // `None` never reaches here (see `sliding_version`); written as the
            // unstable endpoint, which is what an unadvertised server serves.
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
}

/// Where in the state store [`record_protocol`] keeps its marker.
const PROTOCOL_KEY: &[u8] = b"tel.quark.sync_protocol";

/// Remember which protocol this session's warm loop syncs with.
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
        Ok(supported) => match sliding_version(&supported, mode) {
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

/// The Sliding Sync version to use given what the server advertises, or `None`
/// for classic sync.
///
/// The stable endpoint where advertised, else MSC4186's unstable one. A server
/// advertising neither gets classic sync under `auto`, and the unstable
/// endpoint under a forced `sliding` — it is what Synapse served before the
/// MSC merged and what other implementations serve without advertising.
fn sliding_version(
    supported: &matrix_sdk::ruma::api::SupportedVersions,
    mode: SyncMode,
) -> Option<Version> {
    use matrix_sdk::sliding_sync::VersionBuilder;
    match (VersionBuilder::Discover.build(Some(supported)), mode) {
        (Ok(version), SyncMode::Auto | SyncMode::Sliding) => Some(version),
        (Err(_), SyncMode::Sliding) => Some(Version::Unstable),
        (_, _) => None,
    }
}

/// Whether a Sliding Sync error means the server does not serve the endpoint
/// at all — as opposed to a failure worth retrying.
pub fn is_unsupported(error: &matrix_sdk::Error) -> bool {
    use matrix_sdk::ruma::api::error::ErrorKind;
    if matches!(error.client_api_error_kind(), Some(ErrorKind::Unrecognized)) {
        return true;
    }
    error
        .as_client_api_error()
        .is_some_and(|e| matches!(e.status_code.as_u16(), 404 | 405))
}

/// Whether a Sliding Sync error is the server forgetting the connection
/// (`M_UNKNOWN_POS`). The SDK has already dropped the position by the time the
/// error surfaces, so the next request starts a new connection; there is
/// nothing to back off from.
pub fn is_unknown_pos(error: &matrix_sdk::Error) -> bool {
    use matrix_sdk::ruma::api::error::ErrorKind;
    matches!(error.client_api_error_kind(), Some(ErrorKind::UnknownPos))
}

#[cfg(test)]
mod tests {
    use super::*;
    use matrix_sdk::ruma::api::{FeatureFlag, MatrixVersion, SupportedVersions};

    fn advertising(features: &[FeatureFlag]) -> SupportedVersions {
        SupportedVersions {
            versions: [MatrixVersion::V1_1].into_iter().collect(),
            features: features.iter().cloned().collect(),
        }
    }

    #[test]
    fn auto_prefers_the_stable_endpoint_then_the_unstable_one() {
        let both = advertising(&[FeatureFlag::Msc4186, FeatureFlag::Msc4186Stable]);
        assert!(matches!(sliding_version(&both, SyncMode::Auto), Some(Version::Stable)));
        let unstable = advertising(&[FeatureFlag::Msc4186]);
        assert!(matches!(sliding_version(&unstable, SyncMode::Auto), Some(Version::Unstable)));
    }

    #[test]
    fn auto_uses_classic_sync_where_sliding_sync_is_not_advertised() {
        assert!(sliding_version(&advertising(&[]), SyncMode::Auto).is_none());
    }

    #[test]
    fn forced_sliding_sync_uses_the_unstable_endpoint_when_not_advertised() {
        assert!(matches!(sliding_version(&advertising(&[]), SyncMode::Sliding), Some(Version::Unstable)));
    }

    #[test]
    fn classic_mode_never_asks_the_server() {
        let both = advertising(&[FeatureFlag::Msc4186Stable]);
        assert!(sliding_version(&both, SyncMode::Classic).is_none());
    }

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
    fn required_state_covers_what_the_app_reads_from_the_store() {
        let state = required_state();
        let has = |kind: &str, key: &str| {
            state.iter().any(|(k, s)| k.to_string() == kind && s == key)
        };
        // Spaces, emoji packs and the room row all read these from the store.
        assert!(has("m.space.child", "*"));
        assert!(has("m.space.parent", "*"));
        assert!(has("im.ponies.room_emotes", "*"));
        assert!(has("m.room.power_levels", ""));
        assert!(has("m.room.pinned_events", ""));
        assert!(has("m.room.create", ""));
        // Members are lazy, but our own is always there: membership, room
        // nickname and DM detection read it.
        assert!(has("m.room.member", "$ME"));
        assert!(has("m.room.member", "$LAZY"));
        assert!(!has("m.room.member", "*"));
    }

    #[test]
    fn the_connection_id_fits_the_sdk_limit() {
        assert!(CONNECTION_ID.len() <= 16);
    }
}

#[cfg(test)]
mod connection_tests {
    use super::*;
    use crate::matrix::test_support::{own_join, sliding_rooms, space_child, state_event, TestHomeserver, ME};
    use futures_util::StreamExt;
    use matrix_sdk::ruma::RoomId;
    use serde_json::json;

    async fn one_response(sliding: &SlidingSync) {
        let stream = sliding.sync();
        futures_util::pin_mut!(stream);
        stream.next().await.expect("a response").expect("the response is handled");
    }

    #[tokio::test]
    async fn a_response_fills_the_store_with_the_requested_state() {
        let hs = TestHomeserver::new().await;
        let (room, child) = ("!ss-store:example.org", "!ss-store-child:example.org");
        let name = state_event("m.room.name", "", ME, json!({ "name": "Sliding" }));
        let _ss = hs
            .mount_sliding_sync(sliding_rooms("pos-1", &[(room, vec![own_join(), name, space_child(child)])], vec![]))
            .await;

        let sliding = build(&hs.client, Version::Unstable, Purpose::Warm).await.unwrap();
        one_response(&sliding).await;

        let stored = hs.client.get_room(&RoomId::parse(room).unwrap()).expect("the room is stored");
        assert_eq!(stored.name().as_deref(), Some("Sliding"));
        assert!(
            stored.get_state_event(StateEventType::SpaceChild, child).await.unwrap().is_some(),
            "space children reach the store"
        );

        let requests = hs.sliding_sync_requests().await;
        let (_, body) = requests.first().expect("a sliding sync request");
        assert_eq!(body["conn_id"], CONNECTION_ID);
        let list = &body["lists"][LIST_NAME];
        assert_eq!(list["timeline_limit"], TIMELINE_LIMIT);
        assert_eq!(list["ranges"], json!([[0, 49]]));
        let required: Vec<(String, String)> = serde_json::from_value(list["required_state"].clone()).unwrap();
        assert!(required.contains(&("m.space.child".to_owned(), "*".to_owned())));
        assert!(required.contains(&("m.room.member".to_owned(), "$LAZY".to_owned())));
        for extension in ["to_device", "e2ee", "account_data", "receipts", "typing"] {
            assert_eq!(body["extensions"][extension]["enabled"], true, "{extension} is on");
        }
    }

    #[tokio::test]
    async fn a_new_connection_resumes_the_position_the_last_one_stored() {
        let hs = TestHomeserver::new().await;
        let room = "!ss-resume:example.org";
        let first = hs.mount_sliding_sync(sliding_rooms("pos-resume-1", &[(room, vec![own_join()])], vec![])).await;
        let warm = build(&hs.client, Version::Unstable, Purpose::Warm).await.unwrap();
        one_response(&warm).await;
        drop(first);

        // A push wake (or the next launch) builds its own connection object.
        let _second = hs.mount_sliding_sync(sliding_rooms("pos-resume-2", &[], vec![])).await;
        let wake = build(&hs.client, Version::Unstable, Purpose::Wake).await.unwrap();
        one_response(&wake).await;

        let requests = hs.sliding_sync_requests().await;
        assert_eq!(requests.len(), 2);
        let (first_request, first_body) = &requests[0];
        let (second_request, second_body) = &requests[1];
        assert!(first_body.get("pos").is_none_or(|p| p.is_null()) && !first_request.url.query().unwrap_or("").contains("pos="));
        let resumed = second_body["pos"].as_str().map(str::to_owned).or_else(|| {
            second_request.url.query_pairs().find(|(k, _)| k == "pos").map(|(_, v)| v.into_owned())
        });
        assert_eq!(resumed.as_deref(), Some("pos-resume-1"));
        // A wake answers at once rather than long-polling.
        assert!(!second_request.url.query().unwrap_or("").contains("timeout="));
    }

    #[tokio::test]
    async fn the_recorded_protocol_survives_in_the_store() {
        let hs = TestHomeserver::new().await;
        assert!(matches!(recorded_protocol(&hs.client).await, Protocol::Classic));
        record_protocol(&hs.client, &Protocol::Sliding(Version::Stable)).await;
        assert!(matches!(recorded_protocol(&hs.client).await, Protocol::Sliding(Version::Stable)));
        record_protocol(&hs.client, &Protocol::Classic).await;
        assert!(matches!(recorded_protocol(&hs.client).await, Protocol::Classic));
    }
}
