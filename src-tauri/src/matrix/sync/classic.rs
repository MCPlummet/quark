//! Classic `/v3/sync`: the filter every classic sync uses, and the position a
//! classic session resumes from.

use matrix_sdk::{
    config::SyncSettings,
    ruma::{
        api::client::filter::{FilterDefinition, RoomEventFilter, RoomFilter},
        presence::PresenceState,
        UInt,
    },
    Client,
};
use tracing::{info, warn};

use super::Purpose;

/// The sync filter used by **every** classic sync this app performs.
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

/// One classic sync session: each [`ClassicSession::next`] is one `/sync`
/// request from where the last one left off.
pub struct ClassicSession {
    base: SyncSettings,
    cursor: SyncCursor,
    purpose: Purpose,
    /// When the last request went out, for [`MIN_WARM_INTERVAL`].
    last_request: Option<tokio::time::Instant>,
}

/// The least time between two of the warm loop's requests. A long poll that
/// returns early — typing, receipts, a busy account — would otherwise be
/// followed at once by the next, as fast as the server answers. The SDK's own
/// sync loop, which the warm loop used before, throttles to the same second.
const MIN_WARM_INTERVAL: std::time::Duration = std::time::Duration::from_secs(1);

impl ClassicSession {
    pub async fn open(client: &Client, purpose: Purpose) -> Self {
        // Unavailable so Synapse does not write a presence update on every poll.
        let mut base = SyncSettings::default()
            .filter(sync_filter().into())
            .set_presence(PresenceState::Unavailable);
        if purpose == Purpose::Wake {
            // Answer with whatever the server has instead of long-polling. The
            // push already said there is something there, and a long poll on a
            // woken device is battery spent waiting for nothing.
            base = base.timeout(std::time::Duration::from_secs(0));
        }
        // Without an explicit token the first sync of a freshly built client is
        // a full initial sync; see `stored_sync_token`.
        let cursor = SyncCursor::new(stored_sync_token(client).await);
        if purpose == Purpose::Wake {
            info!("Push wake starting from sync token: {}", describe_token(cursor.token()));
        }
        Self { base, cursor, purpose, last_request: None }
    }

    /// One `/sync`, folded into the store. Returns how many rooms it updated.
    pub async fn next(&mut self, client: &Client) -> Result<usize, matrix_sdk::Error> {
        if self.purpose == Purpose::Warm {
            if let Some(last) = self.last_request {
                tokio::time::sleep_until(last + MIN_WARM_INTERVAL).await;
            }
            self.last_request = Some(tokio::time::Instant::now());
        }
        let before = self.cursor.token().map(str::to_owned);
        match client.sync_once(self.cursor.settings(&self.base)).await {
            Ok(response) => {
                self.cursor.advance(response.next_batch.clone());
                if self.purpose == Purpose::Wake && before.as_deref() == self.cursor.token() {
                    warn!(
                        "Push wake did not advance the sync token ({}) — the next wake will ask \
                         the homeserver for the same window again",
                        describe_token(self.cursor.token())
                    );
                }
                if self.purpose == Purpose::Wake {
                    // A room comes back `limited` when the server could not
                    // give a delta and resent a chunk of timeline instead. One
                    // or two is ordinary; all of them means this wake did an
                    // initial sync's worth of work, which the read-marker
                    // filter would hide by dropping every event it produced.
                    let limited = response.rooms.joined.values().filter(|r| r.timeline.limited).count();
                    if limited > 0 {
                        info!(
                            "Push wake: {limited} of {} joined rooms returned a limited timeline",
                            response.rooms.joined.len()
                        );
                    }
                    info!("Push wake advanced the sync token to {}", describe_token(self.cursor.token()));
                }
                let rooms = &response.rooms;
                Ok(rooms.joined.len() + rooms.invited.len() + rooms.left.len() + rooms.knocked.len())
            }
            Err(e) => {
                // Pick up everything the failed call managed to sync first:
                // matrix-sdk persists each response's `next_batch` before
                // returning, so the store holds the last good position — and
                // re-reading it is what keeps the retry from asking the server
                // to replay from app launch.
                self.cursor.observe(stored_sync_token(client).await);
                Err(e)
            }
        }
    }
}

/// Which sync token the next sync attempt should present.
///
/// `sync_with_callback` does advance the token as it goes — but on the
/// `SyncSettings` it was *handed*, and a loop that hands it a clone loses that
/// with the call. Re-presenting the settings the loop was built from therefore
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

    /// Take up the token a response just handed back.
    fn advance(&mut self, next_batch: String) {
        self.token = Some(next_batch);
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

/// A short, stable fingerprint of a sync token for logs.
///
/// Hashed rather than truncated: a Synapse token's trailing characters are its
/// least variable part, so a suffix makes two genuinely different tokens look
/// identical — which is exactly the question this is asked to answer.
pub fn describe_token(token: Option<&str>) -> String {
    match token {
        None => "<none>".to_owned(),
        Some(token) => {
            let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
            for byte in token.as_bytes() {
                hash ^= u64::from(*byte);
                hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
            }
            format!("#{hash:012x}")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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

    #[test]
    fn a_cursor_moves_to_each_response_s_token() {
        let mut cursor = SyncCursor::new(Some("s_launch".to_owned()));
        cursor.advance("s_next".to_owned());
        assert_eq!(cursor.token(), Some("s_next"));
    }

    /// Successive requests of one session carry each response's token, and a
    /// wake's carries no long-poll.
    #[tokio::test]
    async fn a_session_resumes_from_the_store_and_follows_each_response() {
        use crate::matrix::test_support::{joined_rooms, TestHomeserver};
        let hs = TestHomeserver::new().await;
        let mut body = joined_rooms(&[]);
        body["next_batch"] = serde_json::json!("s_first");
        hs.sync(body).await;

        let mut body = joined_rooms(&[]);
        body["next_batch"] = serde_json::json!("s_second");
        let _sync = hs.mount_sync(body).await;
        let mut session = ClassicSession::open(&hs.client, Purpose::Wake).await;
        session.next(&hs.client).await.unwrap();
        session.next(&hs.client).await.unwrap();

        let requests: Vec<_> = hs
            .server
            .received_requests()
            .await
            .unwrap()
            .into_iter()
            .filter(|r| r.url.path() == "/_matrix/client/v3/sync")
            .collect();
        let since = |i: usize| {
            requests[i].url.query_pairs().find(|(k, _)| k == "since").map(|(_, v)| v.into_owned())
        };
        assert_eq!(since(1).as_deref(), Some("s_first"), "resumed from the stored token");
        assert_eq!(since(2).as_deref(), Some("s_second"), "then from the response's");
        assert!(requests[1].url.query_pairs().any(|(k, v)| k == "timeout" && v == "0"));
    }
}
