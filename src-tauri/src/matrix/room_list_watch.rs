//! Deciding when a sync response changes what the room list shows.
//!
//! The frontend's room list, space strip and invite count are all built from a
//! `get_rooms` / `get_invites` / space-children read, and it re-reads them on
//! `quark://sync/rooms`. For a long time nothing emitted that event — the only
//! refreshes came from reconnecting and from room keys arriving — so a room
//! joined, left or renamed from another client did not appear here until the
//! app was restarted, and an invite never appeared at all.
//!
//! Every sync — the warm loop's and a push wake's, classic or Sliding Sync —
//! runs with a [`SyncTap`] on the client (see `matrix::sync::SyncSession`),
//! flushed after each response the SDK has folded into the store. A flush
//! writes back the space-child removals the SDK drops, then runs
//! [`room_list_changed`] and emits the event when it says so. Both parties
//! advance the stored sync position, so a response one of them skips is never
//! seen again.
//!
//! It is deliberately a cheap, conservative test over the raw events rather
//! than a diff of the room list: a false positive costs one debounced refresh,
//! a false negative is the bug this module exists to fix.

use matrix_sdk::ruma::events::AnyGlobalAccountDataEvent;
use matrix_sdk::ruma::serde::Raw;
use matrix_sdk::sync::RoomUpdates;
use matrix_sdk::Client;
use serde::Deserialize;

/// What one sync's room updates and global account data mean for the room
/// list.
///
/// Writes back the space-child removals the SDK dropped, then — when there is
/// an app to tell — signals the frontend if the list changed. The removals go
/// first so the refresh the signal triggers reads a store that has them. A
/// push wake in a process with no app passes `None`: the store is what the app
/// reads when it next starts.
async fn apply_room_updates(
    client: &Client,
    rooms: &RoomUpdates,
    account_data: &[Raw<AnyGlobalAccountDataEvent>],
    app: Option<&tauri::AppHandle>,
) {
    let removals = removed_space_children(rooms);
    crate::matrix::spaces::persist_child_removals(client, removals).await;
    let Some(app) = app else { return };
    let own_user_id = client.user_id().map(|u| u.to_string()).unwrap_or_default();
    if room_list_changed(rooms, account_data, &own_user_id) {
        crate::events::emit_room_list_changed(app);
    }
}

/// What each sync response did to the room list, collected as the SDK
/// processes it.
///
/// Sliding Sync's stream yields an `UpdateSummary` — room IDs and list names —
/// rather than the response, so the events this module inspects are gathered
/// on the side: room updates from [`Client::subscribe_to_all_room_updates`]
/// (sent once per response, after the store has it), and global account data
/// from an event handler. The SDK runs both for classic `/sync` responses too
/// (`call_sync_response_handlers`), so one tap serves either protocol. Both are
/// filled before the sync call returns, so [`SyncTap::flush`] right after it
/// sees exactly that response.
///
/// Holds the handler for as long as it lives; dropping the tap (its sync loop
/// stopping) takes it off the client.
pub struct SyncTap {
    client: Client,
    rooms: tokio::sync::broadcast::Receiver<RoomUpdates>,
    account_data: std::sync::Arc<std::sync::Mutex<Vec<Raw<AnyGlobalAccountDataEvent>>>>,
    handler: Option<matrix_sdk::event_handler::EventHandlerHandle>,
}

impl SyncTap {
    pub fn new(client: &Client) -> Self {
        let account_data: std::sync::Arc<std::sync::Mutex<Vec<Raw<AnyGlobalAccountDataEvent>>>> =
            Default::default();
        let sink = account_data.clone();
        let handler = client.add_event_handler(move |raw: Raw<AnyGlobalAccountDataEvent>| {
            let sink = sink.clone();
            async move {
                // Only the types this module looks at; there is no reason to
                // hold on to the rest.
                if raw_is_room_list_account_data(&raw) {
                    sink.lock().unwrap_or_else(|e| e.into_inner()).push(raw);
                }
            }
        });
        Self {
            client: client.clone(),
            rooms: client.subscribe_to_all_room_updates(),
            account_data,
            handler: Some(handler),
        }
    }

    /// Apply everything collected since the last flush.
    pub async fn flush(&mut self, app: Option<&tauri::AppHandle>) {
        let Collected { batches, account_data, lagged } = self.collect();
        for (i, rooms) in batches.iter().enumerate() {
            // Account data is not per batch: hand it to the first only.
            let data: &[Raw<AnyGlobalAccountDataEvent>] = if i == 0 { &account_data } else { &[] };
            apply_room_updates(&self.client, rooms, data, app).await;
        }
        if lagged {
            if let Some(app) = app {
                crate::events::emit_room_list_changed(app);
            }
        }
    }

    /// Take everything collected since the last call.
    ///
    /// A receiver that fell behind has lost room updates for good, so that is
    /// reported as `lagged` and signals a refresh regardless: a false positive
    /// costs one debounced re-read, a false negative is a stale room list.
    fn collect(&mut self) -> Collected {
        use tokio::sync::broadcast::error::TryRecvError;
        let account_data =
            std::mem::take(&mut *self.account_data.lock().unwrap_or_else(|e| e.into_inner()));
        let mut lagged = false;
        let mut batches = Vec::new();
        loop {
            match self.rooms.try_recv() {
                Ok(rooms) => batches.push(rooms),
                Err(TryRecvError::Lagged(n)) => {
                    tracing::warn!("Missed {n} room update batch(es); refreshing the room list");
                    lagged = true;
                }
                Err(TryRecvError::Empty | TryRecvError::Closed) => break,
            }
        }
        if batches.is_empty() && !account_data.is_empty() {
            batches.push(RoomUpdates::default());
        }
        Collected { batches, account_data, lagged }
    }
}

/// What a [`SyncTap`] gathered from the responses since it last flushed.
struct Collected {
    batches: Vec<RoomUpdates>,
    account_data: Vec<Raw<AnyGlobalAccountDataEvent>>,
    lagged: bool,
}

impl Drop for SyncTap {
    fn drop(&mut self) {
        if let Some(handler) = self.handler.take() {
            self.client.remove_event_handler(handler);
        }
    }
}

/// State event types whose change alters a room's row, its place in a space,
/// or whether it is listed at all.
///
/// `m.room.member` is handled separately: only the account's *own* membership
/// moves a room in or out of the list, and every other member event (which is
/// most state traffic in a busy room) must not trigger a refresh.
const ROOM_LIST_STATE_TYPES: &[&str] = &[
    "m.room.name",
    "m.room.avatar",
    "m.room.canonical_alias",
    "m.room.topic",
    "m.room.create",
    "m.room.encryption",
    "m.room.tombstone",
    "m.space.child",
    "m.space.parent",
];

/// Global account data that re-files rooms: `m.direct` moves a room between
/// the DMs and Group Rooms tabs, `m.push_rules` carries the mute flag the list
/// draws, and `tel.quark.room_views` is the tab definitions themselves.
const ROOM_LIST_ACCOUNT_DATA: &[&str] = &["m.direct", "m.push_rules", crate::matrix::room_views::VIEWS_EVENT];

/// Room account data that re-files a room: its tags, which tabs filter and
/// group by.
const ROOM_LIST_ROOM_ACCOUNT_DATA: &[&str] = &["m.tag"];

/// The two fields of an event this module looks at, without deserializing the
/// rest of it.
#[derive(Deserialize)]
struct EventHead {
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    state_key: Option<String>,
}

/// Whether one event, given its type and state key, changes the room list.
pub fn is_room_list_event(event_type: &str, state_key: Option<&str>, own_user_id: &str) -> bool {
    if event_type == "m.room.member" {
        return state_key == Some(own_user_id);
    }
    // A message-like event never has a state key; one carrying a state-event
    // type without one is not a state change.
    state_key.is_some() && ROOM_LIST_STATE_TYPES.contains(&event_type)
}

/// A sync's state changes for one room. Which variant the server sent (state
/// before the timeline, or after it) doesn't matter here: either lists the
/// state events worth looking at.
fn state_events(state: &matrix_sdk::sync::State) -> &[matrix_sdk::ruma::serde::Raw<matrix_sdk::ruma::events::AnySyncStateEvent>] {
    match state {
        matrix_sdk::sync::State::Before(events) | matrix_sdk::sync::State::After(events) => events,
    }
}

fn raw_is_room_list_event<T>(raw: &Raw<T>, own_user_id: &str) -> bool {
    raw.deserialize_as_unchecked::<EventHead>()
        .map(|head| is_room_list_event(&head.kind, head.state_key.as_deref(), own_user_id))
        .unwrap_or(false)
}

fn raw_is_room_list_account_data<T>(raw: &Raw<T>) -> bool {
    raw_type_in(raw, ROOM_LIST_ACCOUNT_DATA)
}

fn raw_is_room_list_room_account_data<T>(raw: &Raw<T>) -> bool {
    raw_type_in(raw, ROOM_LIST_ROOM_ACCOUNT_DATA)
}

fn raw_type_in<T>(raw: &Raw<T>, types: &[&str]) -> bool {
    raw.get_field::<String>("type")
        .ok()
        .flatten()
        .is_some_and(|kind| types.contains(&kind.as_str()))
}

/// Whether a sync response changes what the room list shows.
///
/// Any invite, leave or knock section is a membership change by definition —
/// the server only lists a room there when this account's membership in it
/// moved. Joined rooms are checked event by event: a room joined since the
/// last sync carries our own `m.room.member` join, in its state or timeline.
pub fn room_list_changed(
    rooms: &RoomUpdates,
    account_data: &[Raw<AnyGlobalAccountDataEvent>],
    own_user_id: &str,
) -> bool {
    if !rooms.invited.is_empty() || !rooms.left.is_empty() || !rooms.knocked.is_empty() {
        return true;
    }
    if account_data.iter().any(raw_is_room_list_account_data) {
        return true;
    }
    rooms.joined.values().any(|update| {
        update.account_data.iter().any(raw_is_room_list_room_account_data)
            || state_events(&update.state).iter().any(|raw| raw_is_room_list_event(raw, own_user_id))
            || update
                .timeline
                .events
                .iter()
                .any(|ev| raw_is_room_list_event(ev.raw(), own_user_id))
    })
}

/// The child an `m.space.child` event removes, if it is a removal: the spec
/// removes a child by replacing its event with one that has no `via`.
fn child_removal<T>(raw: &Raw<T>) -> Option<String> {
    #[derive(Deserialize)]
    struct Head {
        #[serde(rename = "type")]
        kind: String,
        state_key: Option<String>,
        #[serde(default)]
        content: serde_json::Value,
    }
    let head = raw.deserialize_as_unchecked::<Head>().ok()?;
    if head.kind != "m.space.child" {
        return None;
    }
    let has_via = head
        .content
        .get("via")
        .and_then(|v| v.as_array())
        .is_some_and(|via| !via.is_empty());
    if has_via {
        return None;
    }
    head.state_key.filter(|k| !k.is_empty())
}

/// Space-child removals in a sync's joined rooms, as `(space, child, raw
/// event)`.
///
/// These are what `spaces::persist_child_removals` writes back. That was a
/// workaround for matrix-sdk 0.9, which threw away any state event it could not
/// deserialize — and ruma requires `via` on `m.space.child`, so the SDK never
/// stored a removal and the removed child stayed in the store for good. 0.20
/// stores such removals itself: it keys state events by type and state key
/// alone (`RawStateEventWithKeys::try_from_raw_state_event` in
/// matrix-sdk-base) and saves the raw event whether or not its content
/// deserializes. Writing them again is now redundant but harmless; removing
/// the workaround is tracked in #190.
pub fn removed_space_children(rooms: &RoomUpdates) -> Vec<crate::matrix::spaces::ChildRemoval> {
    let mut out = Vec::new();
    for (room_id, update) in &rooms.joined {
        for raw in state_events(&update.state) {
            if let Some(child) = child_removal(raw) {
                out.push((room_id.clone(), child, raw.clone()));
            }
        }
        for ev in &update.timeline.events {
            if let Some(child) = child_removal(ev.raw()) {
                out.push((room_id.clone(), child, ev.raw().clone().cast_unchecked()));
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const ME: &str = "@me:example.org";

    /// A room we joined, seen through Sliding Sync's `required_state` alone:
    /// no account data in the response, so nothing else could set it off.
    #[tokio::test]
    async fn a_sync_tap_sees_a_join_in_a_sliding_sync_response() {
        use crate::matrix::test_support::{own_join, sliding_rooms, TestHomeserver};
        use futures_util::StreamExt;

        let hs = TestHomeserver::new().await;
        let room = "!tap-joined:example.org";
        let _ss = hs.mount_sliding_sync(sliding_rooms("tap-1", &[(room, vec![own_join()])], vec![])).await;

        let mut tap = SyncTap::new(&hs.client);
        let sliding = crate::matrix::sync::sliding::build(
            &hs.client,
            matrix_sdk::sliding_sync::Version::Unstable,
            crate::matrix::sync::Purpose::Wake,
        )
        .await
        .unwrap();
        {
            let stream = sliding.sync();
            futures_util::pin_mut!(stream);
            stream.next().await.unwrap().unwrap();
        }

        let Collected { batches, account_data, lagged } = tap.collect();
        assert!(!lagged);
        assert!(account_data.is_empty());
        assert_eq!(batches.len(), 1);
        assert!(batches[0].joined.keys().any(|id| id.as_str() == room));
        assert!(room_list_changed(&batches[0], &account_data, ME));

        // Nothing new since: the next flush has nothing to say.
        let again = tap.collect();
        assert!(again.batches.is_empty() && again.account_data.is_empty());
    }

    /// The same tap serves classic `/sync`: the SDK broadcasts its room updates
    /// and runs its account-data handlers just the same.
    #[tokio::test]
    async fn a_sync_tap_sees_a_classic_sync_response() {
        use crate::matrix::test_support::{joined_rooms, own_join, TestHomeserver};

        let hs = TestHomeserver::new().await;
        let room = "!tap-classic:example.org";
        let mut tap = SyncTap::new(&hs.client);
        let mut body = joined_rooms(&[(room, vec![own_join()])]);
        body["account_data"] = serde_json::json!({ "events": [{ "type": "m.direct", "content": {} }] });
        hs.sync(body).await;

        let Collected { batches, account_data, .. } = tap.collect();
        assert_eq!(batches.len(), 1);
        assert!(batches[0].joined.keys().any(|id| id.as_str() == room));
        assert_eq!(account_data.len(), 1, "m.direct re-files rooms, so it is kept");
        assert!(room_list_changed(&batches[0], &[], ME), "the join alone changes the list");
    }

    #[tokio::test]
    async fn dropping_a_sync_tap_takes_its_handler_off_the_client() {
        use crate::matrix::test_support::{sliding_rooms, TestHomeserver};
        use futures_util::StreamExt;

        let hs = TestHomeserver::new().await;
        let first = SyncTap::new(&hs.client);
        let sink = first.account_data.clone();
        drop(first);

        let direct = serde_json::json!({ "type": "m.direct", "content": {} });
        let _ss = hs.mount_sliding_sync(sliding_rooms("tap-drop-1", &[], vec![direct])).await;
        let sliding = crate::matrix::sync::sliding::build(
            &hs.client,
            matrix_sdk::sliding_sync::Version::Unstable,
            crate::matrix::sync::Purpose::Wake,
        )
        .await
        .unwrap();
        let stream = sliding.sync();
        futures_util::pin_mut!(stream);
        stream.next().await.unwrap().unwrap();

        assert!(sink.lock().unwrap().is_empty(), "a dropped tap collects nothing");
    }

    #[test]
    fn our_own_membership_changes_the_list() {
        assert!(is_room_list_event("m.room.member", Some(ME), ME));
    }

    #[test]
    fn someone_elses_membership_does_not() {
        // Most state traffic in a busy room is other people joining and
        // leaving; refreshing the whole list for each would be a storm.
        assert!(!is_room_list_event("m.room.member", Some("@them:example.org"), ME));
    }

    #[test]
    fn a_rename_or_a_space_edit_changes_the_list() {
        for kind in ["m.room.name", "m.space.child", "m.space.parent", "m.room.avatar"] {
            assert!(is_room_list_event(kind, Some(""), ME), "{kind}");
        }
        // m.space.child is keyed by the child's room ID, not the empty string.
        assert!(is_room_list_event("m.space.child", Some("!child:example.org"), ME));
    }

    #[test]
    fn messages_and_unrelated_state_do_not() {
        assert!(!is_room_list_event("m.room.message", None, ME));
        assert!(!is_room_list_event("m.reaction", None, ME));
        assert!(!is_room_list_event("m.room.power_levels", Some(""), ME));
        assert!(!is_room_list_event("m.room.pinned_events", Some(""), ME));
    }

    #[test]
    fn a_state_type_without_a_state_key_is_not_a_state_change() {
        assert!(!is_room_list_event("m.room.name", None, ME));
    }

    #[test]
    fn raw_events_are_read_by_type_and_state_key() {
        let join: Raw<serde_json::Value> = Raw::new(&serde_json::json!({
            "type": "m.room.member", "state_key": ME, "sender": ME,
            "content": { "membership": "join" },
        }))
        .unwrap();
        assert!(raw_is_room_list_event(&join, ME));

        let message: Raw<serde_json::Value> = Raw::new(&serde_json::json!({
            "type": "m.room.message", "sender": ME, "content": { "body": "hi" },
        }))
        .unwrap();
        assert!(!raw_is_room_list_event(&message, ME));

        // Garbage is not a reason to refresh, and not a reason to panic.
        let junk: Raw<serde_json::Value> = Raw::new(&serde_json::json!([1, 2])).unwrap();
        assert!(!raw_is_room_list_event(&junk, ME));
    }

    #[test]
    fn a_space_child_without_via_is_a_removal() {
        let removal: Raw<serde_json::Value> = Raw::new(&serde_json::json!({
            "type": "m.space.child", "state_key": "!c:x", "sender": ME, "content": {},
        }))
        .unwrap();
        assert_eq!(child_removal(&removal).as_deref(), Some("!c:x"));

        let empty_via: Raw<serde_json::Value> = Raw::new(&serde_json::json!({
            "type": "m.space.child", "state_key": "!c:x", "sender": ME, "content": { "via": [] },
        }))
        .unwrap();
        assert_eq!(child_removal(&empty_via).as_deref(), Some("!c:x"));

        let live: Raw<serde_json::Value> = Raw::new(&serde_json::json!({
            "type": "m.space.child", "state_key": "!c:x", "sender": ME, "content": { "via": ["x"] },
        }))
        .unwrap();
        assert_eq!(child_removal(&live), None);

        let other: Raw<serde_json::Value> = Raw::new(&serde_json::json!({
            "type": "m.room.name", "state_key": "", "sender": ME, "content": {},
        }))
        .unwrap();
        assert_eq!(child_removal(&other), None);
    }

    #[test]
    fn dm_and_push_rule_account_data_refile_rooms() {
        let direct: Raw<serde_json::Value> =
            Raw::new(&serde_json::json!({ "type": "m.direct", "content": {} })).unwrap();
        assert!(raw_is_room_list_account_data(&direct));
        let other: Raw<serde_json::Value> =
            Raw::new(&serde_json::json!({ "type": "im.ponies.user_emotes", "content": {} })).unwrap();
        assert!(!raw_is_room_list_account_data(&other));
    }

    #[test]
    fn tab_definitions_and_room_tags_refile_rooms() {
        let views: Raw<serde_json::Value> =
            Raw::new(&serde_json::json!({ "type": "tel.quark.room_views", "content": {} })).unwrap();
        assert!(raw_is_room_list_account_data(&views));
        let tag: Raw<serde_json::Value> =
            Raw::new(&serde_json::json!({ "type": "m.tag", "content": { "tags": {} } })).unwrap();
        assert!(raw_is_room_list_room_account_data(&tag));
        let read_marker: Raw<serde_json::Value> =
            Raw::new(&serde_json::json!({ "type": "m.fully_read", "content": {} })).unwrap();
        assert!(!raw_is_room_list_room_account_data(&read_marker));
    }
}
