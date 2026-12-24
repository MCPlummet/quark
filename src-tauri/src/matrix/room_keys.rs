//! Room (megolm) keys that arrive after the messages they decrypt (#203).
//!
//! Two jobs, both started once per client by [`watch`]:
//!
//! - Tell the frontend which rooms received keys. What it shows was read from
//!   `/messages` and decrypted with the keys held at that moment, so it has to
//!   have those events decrypted again (`timeline::decrypt_events`).
//! - Ask the key backup again for keys it did not have yet
//!   ([`retry_backup_downloads`]).

use std::collections::HashMap;
use std::time::Duration;

use futures_util::{Stream, StreamExt};
use matrix_sdk::ruma::events::room::encrypted::{EncryptedEventScheme, OriginalSyncRoomEncryptedEvent};
use matrix_sdk::ruma::OwnedRoomId;
use matrix_sdk::{Client, Room};
use matrix_sdk_base::crypto::store::types::RoomKeyInfo;
use tauri::Emitter;
use tokio::sync::mpsc;
use tokio::time::Instant;
use tracing::{debug, error, info, warn};

use crate::events::{RoomKeysReceived, EVENT_ROOM_KEYS};

/// Follow `client`'s room keys for as long as it lives. Once per client: it
/// registers an event handler.
pub fn watch(client: &Client, app: tauri::AppHandle) {
    retry_backup_downloads(client, BACKUP_RETRY_DELAYS.to_vec());

    let client = client.clone();
    tokio::spawn(async move {
        let Some(updates) = client.encryption().room_keys_received_stream().await else {
            warn!("room_keys_received_stream unavailable (no olm machine)");
            return;
        };
        let all_rooms = || client.joined_rooms().iter().map(|r| r.room_id().to_string()).collect();
        announce_room_keys(updates, all_rooms, |room_ids| {
            if let Err(e) = app.emit(EVENT_ROOM_KEYS, RoomKeysReceived { room_ids }) {
                error!("Failed to emit {EVENT_ROOM_KEYS}: {e}");
            }
        })
        .await;
        // The stream belongs to the client's `OlmMachine`, which the SDK only
        // replaces under its cross-process store lock. Quark never takes that,
        // so this line in a log means that has changed.
        warn!("The room key stream ended; messages whose keys arrive from now on stay undecrypted on screen");
    });
}

/// Pass on the rooms each update of the SDK's room key stream is about.
///
/// The stream is a broadcast channel that holds only a few updates (16), and
/// each key fetched from the backup is one. A reader that falls behind loses the
/// oldest and is told only that it did, so every room is announced then: the
/// frontend tries again only what it shows as undecryptable.
async fn announce_room_keys<E>(
    updates: impl Stream<Item = Result<Vec<RoomKeyInfo>, E>>,
    all_rooms: impl Fn() -> Vec<String>,
    announce: impl Fn(Vec<String>),
) {
    let mut updates = std::pin::pin!(updates);
    while let Some(update) = updates.next().await {
        let mut room_ids: Vec<String> = match update {
            Ok(keys) => keys.into_iter().map(|key| key.room_id.to_string()).collect(),
            Err(_) => {
                warn!("Missed some room key updates; announcing keys for every room");
                all_rooms()
            }
        };
        room_ids.sort();
        room_ids.dedup();
        if room_ids.is_empty() {
            continue;
        }
        debug!("Room keys arrived for {room_ids:?}");
        announce(room_ids);
    }
}

/// How long after a message failed to decrypt the backup is asked again for its
/// key, then how long after each further failure.
///
/// The first is short for the ordinary case: the user's other session has the
/// key and uploads it to the backup within seconds (Element waits up to ten),
/// which is after the SDK's only attempt, 100 ms in. The rest cover a session
/// that was offline, or a network that was.
const BACKUP_RETRY_DELAYS: &[Duration] = &[
    Duration::from_secs(15),
    Duration::from_secs(60),
    Duration::from_secs(5 * 60),
    Duration::from_secs(30 * 60),
];

/// Missing sessions kept for a retry at once. A device that is short of more
/// keys than this is not waiting for a few late uploads.
const MAX_BACKUP_RETRIES: usize = 200;

/// Ask the key backup again for the key of a synced message that would not
/// decrypt, if it doesn't arrive.
///
/// `BackupDownloadStrategy::AfterDecryptionFailure` (`client_builder`) asks once
/// when a message fails to decrypt. If the backup hasn't got the key, the SDK
/// remembers that in memory and ignores the session for a minute, then two, and
/// so on up to a day, and even then asks only if another of its messages fails
/// to decrypt. A key uploaded a moment too late was therefore not fetched until
/// Quark was restarted, which forgets the failure.
///
/// Requests go out one at a time, and stop as soon as the key arrives from
/// anywhere.
fn retry_backup_downloads(client: &Client, delays: Vec<Duration>) {
    let (undecryptable, missing) = mpsc::unbounded_channel();
    client.add_event_handler(move |ev: OriginalSyncRoomEncryptedEvent, room: Room| {
        let undecryptable = undecryptable.clone();
        async move {
            if let EncryptedEventScheme::MegolmV1AesSha2(content) = ev.content.scheme {
                debug!("No room key for {} in {} (session {})", ev.event_id, room.room_id(), content.session_id);
                let _ = undecryptable.send((room.room_id().to_owned(), content.session_id));
            }
        }
    });
    tokio::spawn(run_backup_retries(client.clone(), missing, delays));
}

/// A megolm session: the room it is for, and its ID.
type MegolmSession = (OwnedRoomId, String);

struct Retry {
    /// Index into the delays of the wait that ends at `due`.
    attempt: usize,
    due: Instant,
}

async fn run_backup_retries(
    client: Client,
    mut missing: mpsc::UnboundedReceiver<MegolmSession>,
    delays: Vec<Duration>,
) {
    let Some(arrived) = client.encryption().room_keys_received_stream().await else { return };
    let mut arrived = std::pin::pin!(arrived);
    let mut pending: HashMap<MegolmSession, Retry> = HashMap::new();

    loop {
        let next = pending.iter().min_by_key(|(_, retry)| retry.due).map(|(s, retry)| (s.clone(), retry.due));
        let next_due = async {
            match next {
                Some((session, due)) => {
                    tokio::time::sleep_until(due).await;
                    session
                }
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            // A missing key is noted before its arrival is.
            biased;
            Some(session) = missing.recv() => {
                if pending.len() < MAX_BACKUP_RETRIES {
                    pending
                        .entry(session)
                        .or_insert_with(|| Retry { attempt: 0, due: Instant::now() + delays[0] });
                }
            }
            update = arrived.next() => match update {
                Some(Ok(keys)) => {
                    for key in keys {
                        pending.remove(&(key.room_id, key.session_id));
                    }
                }
                // Missed some: at worst a key we now hold is asked for again.
                Some(Err(_)) => {}
                None => return,
            },
            session = next_due => {
                let (room_id, session_id) = &session;
                if download_from_backup(&client, room_id, session_id).await {
                    info!("The key backup now has the key of session {session_id} in {room_id}");
                    pending.remove(&session);
                    continue;
                }
                let Some(retry) = pending.get_mut(&session) else { continue };
                retry.attempt += 1;
                match delays.get(retry.attempt) {
                    Some(delay) => retry.due = Instant::now() + *delay,
                    None => {
                        info!("Still no key for session {session_id} in {room_id}; no longer asking the key backup");
                        pending.remove(&session);
                    }
                }
            }
        }
    }
}

/// Whether the backup had the key. It is in the store then, and announced like
/// any other.
async fn download_from_backup(client: &Client, room_id: &OwnedRoomId, session_id: &str) -> bool {
    let backups = client.encryption().backups();
    if !backups.are_enabled().await {
        return false;
    }
    match backups.download_room_key(room_id, session_id).await {
        Ok(found) => found,
        Err(e) => {
            debug!("The key backup did not return session {session_id} in {room_id}: {e}");
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::matrix::test_support::{joined_rooms, own_join, RemoteSession, TestHomeserver};
    use crate::matrix::timeline::{decrypt_events, get_timeline};
    use serde_json::{json, Value};
    use wiremock::matchers::{method, path_regex};
    use wiremock::{Mock, ResponseTemplate};

    const ALICE: &str = "@alice:example.org";
    /// The path of every request for a key.
    const BACKUP: &str = "/room_keys/keys/";

    /// The backup's answer to a request for a key: `times` over, or for good.
    async fn mount_backup(hs: &TestHomeserver, status: u16, body: Value, times: Option<u64>) {
        let mock = Mock::given(method("GET"))
            .and(path_regex(BACKUP))
            .respond_with(ResponseTemplate::new(status).set_body_json(body));
        match times {
            Some(times) => mock.up_to_n_times(times).mount(&hs.server).await,
            None => mock.mount(&hs.server).await,
        }
    }

    fn not_found() -> Value {
        json!({ "errcode": "M_NOT_FOUND", "error": "No room_keys found" })
    }

    /// `event` arrives in `room` through sync.
    async fn sync_message(hs: &TestHomeserver, room: &str, event: &Value) {
        let mut body = joined_rooms(&[(room, vec![own_join()])]);
        body["rooms"]["join"][room]["timeline"] = json!({ "events": [event] });
        hs.sync(body).await;
    }

    /// What Quark shows for the only message of `room`.
    async fn shown(hs: &TestHomeserver, room: &str) -> String {
        get_timeline(&hs.client, room, 50, None).await.expect("timeline").events[0].body.clone()
    }

    async fn settle() {
        tokio::time::sleep(Duration::from_millis(500)).await;
    }

    #[tokio::test]
    async fn a_key_uploaded_to_the_backup_late_is_still_fetched() {
        let hs = TestHomeserver::new().await;
        let backup = hs.create_key_backup().await;
        retry_backup_downloads(&hs.client, vec![Duration::from_millis(1000), Duration::from_millis(300)]);

        let room = "!late-backup:example.org";
        let mut alice = RemoteSession::new(room);
        let message = alice.message("$1", ALICE, 1, "hello");
        mount_backup(&hs, 404, not_found(), Some(1)).await;
        sync_message(&hs, room, &message).await;
        assert!(hs.wait_for_requests(BACKUP, 1).await, "the SDK's own attempt");

        // The user's other session uploads the key now.
        mount_backup(&hs, 200, alice.backed_up(&backup), None).await;
        hs.mount_messages(vec![message]).await;
        assert_eq!(shown(&hs, room).await, "\u{1f512} unable to decrypt");

        assert!(hs.wait_for_requests(BACKUP, 2).await, "asked again");
        settle().await;
        assert_eq!(shown(&hs, room).await, "hello");
        assert_eq!(hs.requests_to(BACKUP).await, 2, "and not again once it is here");
    }

    /// Why the retry is needed, and why a restart helped: left to itself the SDK
    /// does not ask again for a session the backup did not have, whatever else
    /// of it fails to decrypt, until its in-memory back-off (a minute at first)
    /// has passed.
    #[tokio::test]
    async fn the_sdk_alone_does_not_ask_the_backup_again() {
        let hs = TestHomeserver::new().await;
        hs.create_key_backup().await;
        let room = "!sdk-alone:example.org";
        let mut alice = RemoteSession::new(room);
        mount_backup(&hs, 404, not_found(), None).await;
        sync_message(&hs, room, &alice.message("$1", ALICE, 1, "one")).await;
        assert!(hs.wait_for_requests(BACKUP, 1).await);
        settle().await;

        let second = alice.message("$2", ALICE, 2, "two");
        sync_message(&hs, room, &second).await;
        hs.mount_messages(vec![second]).await;
        shown(&hs, room).await;
        settle().await;
        assert_eq!(hs.requests_to(BACKUP).await, 1);
    }

    #[tokio::test]
    async fn a_key_that_arrives_by_itself_is_not_asked_for_again() {
        let hs = TestHomeserver::new().await;
        hs.create_key_backup().await;
        retry_backup_downloads(&hs.client, vec![Duration::from_millis(1000)]);

        let room = "!arrives:example.org";
        let mut alice = RemoteSession::new(room);
        mount_backup(&hs, 404, not_found(), None).await;
        sync_message(&hs, room, &alice.message("$1", ALICE, 1, "hello")).await;
        assert!(hs.wait_for_requests(BACKUP, 1).await);
        alice.deliver_key_to(&hs.client).await;

        tokio::time::sleep(Duration::from_millis(1500)).await;
        assert_eq!(hs.requests_to(BACKUP).await, 1);
    }

    #[tokio::test]
    async fn a_key_the_backup_never_gets_is_given_up_on() {
        let hs = TestHomeserver::new().await;
        hs.create_key_backup().await;
        retry_backup_downloads(&hs.client, vec![Duration::from_millis(800), Duration::from_millis(100)]);

        let room = "!never:example.org";
        let mut alice = RemoteSession::new(room);
        mount_backup(&hs, 404, not_found(), None).await;
        // Two messages of one session are one missing key.
        sync_message(&hs, room, &alice.message("$1", ALICE, 1, "one")).await;
        sync_message(&hs, room, &alice.message("$2", ALICE, 2, "two")).await;

        assert!(hs.wait_for_requests(BACKUP, 3).await, "the SDK's attempt and both retries");
        settle().await;
        assert_eq!(hs.requests_to(BACKUP).await, 3);
    }

    /// History read with `/messages` asks the backup too: `Room::messages`
    /// decrypts through `Room::decrypt_event`, which reports the failure.
    #[tokio::test]
    async fn loaded_history_that_wont_decrypt_asks_the_backup() {
        let hs = TestHomeserver::new().await;
        hs.create_key_backup().await;
        let room = "!history:example.org";
        hs.sync(joined_rooms(&[(room, vec![own_join()])])).await;
        hs.mount_messages(vec![RemoteSession::new(room).message("$1", ALICE, 1, "hello")]).await;

        shown(&hs, room).await;
        assert!(hs.wait_for_requests(BACKUP, 1).await);
    }

    /// What is on screen is decrypted from what it holds: the events that can be
    /// read now come back, the rest don't, and the homeserver is not asked.
    #[tokio::test]
    async fn events_already_loaded_are_decrypted_without_reading_them_again() {
        let hs = TestHomeserver::new().await;
        let room = "!held:example.org";
        hs.sync(joined_rooms(&[(room, vec![own_join()])])).await;
        let (mut alice, mut bob) = (RemoteSession::new(room), RemoteSession::new(room));
        hs.mount_messages(vec![
            alice.message("$2", ALICE, 2, "hello"),
            bob.message("$1", "@bob:example.org", 1, "never readable"),
        ])
        .await;
        let held = get_timeline(&hs.client, room, 50, None).await.expect("timeline").events;
        let sources: Vec<String> = held.into_iter().filter_map(|e| e.encrypted_source).collect();
        assert_eq!(sources.len(), 2);
        let decrypt = || decrypt_events(&hs.client, room, sources.clone());
        assert!(decrypt().await.expect("decrypt").is_empty(), "no key yet");

        alice.deliver_key_to(&hs.client).await;
        let requests = hs.requests_to("/rooms/").await;
        let decrypted = decrypt().await.expect("decrypt");
        assert_eq!(decrypted.len(), 1);
        assert_eq!(decrypted[0].event_id, "$2");
        let event = decrypted[0].event.as_ref().expect("a message");
        assert_eq!((event.body.as_str(), event.timestamp), ("hello", 2));
        assert_eq!(event.encrypted_source, None);
        assert_eq!(hs.requests_to("/rooms/").await, requests);
    }

    #[tokio::test]
    async fn no_room_is_left_out_when_the_key_stream_lags() {
        let hs = TestHomeserver::new().await;
        let updates = hs.client.encryption().room_keys_received_stream().await.expect("olm machine");
        // One update each, more than the channel holds.
        let rooms: Vec<String> = (10..50).map(|n| format!("!lag-{n}:example.org")).collect();
        for room in &rooms {
            RemoteSession::new(room).deliver_key_to(&hs.client).await;
        }

        let announced = std::sync::Mutex::new(std::collections::BTreeSet::new());
        let _ = tokio::time::timeout(
            Duration::from_millis(500),
            announce_room_keys(updates, || rooms.clone(), |ids| announced.lock().unwrap().extend(ids)),
        )
        .await;
        assert_eq!(announced.into_inner().unwrap().into_iter().collect::<Vec<_>>(), rooms);
    }
}
