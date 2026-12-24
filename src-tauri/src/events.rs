//! Tauri event emission for Matrix sync updates.
//!
//! This module defines serializable event payload structs and the function
//! that registers matrix-sdk event handlers to push sync events to the frontend
//! via Tauri's event system.

use matrix_sdk::{
    event_handler::{Ctx, RawEvent},
    ruma::events::{
        key::verification::request::ToDeviceKeyVerificationRequestEventContent,
        presence::PresenceEvent,
        reaction::ReactionEventContent,
        receipt::{ReceiptEventContent, ReceiptThread, ReceiptType},
        room::{
            encrypted::RoomEncryptedEventContent,
            message::{OriginalSyncRoomMessageEvent, SyncRoomMessageEvent},
            redaction::OriginalSyncRoomRedactionEvent,
        },
        sticker::StickerEventContent,
        typing::SyncTypingEvent,
        AnySyncMessageLikeEvent, AnySyncTimelineEvent, OriginalSyncMessageLikeEvent,
        SyncEphemeralRoomEvent, SyncMessageLikeEvent, ToDeviceEvent,
    },
    ruma::serde::Raw,
    ruma::{OwnedUserId, UserId},
    Client, Room,
};
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::sync::{Mutex, OnceLock};
use tauri::{Emitter, Manager};
use tracing::{debug, error};

/// Wall-clock time (ms since UNIX epoch) when the app finished initializing.
///
/// Used to suppress OS notifications for messages whose `origin_server_ts`
/// predates this moment — those events arrive via the catch-up sync at
/// startup and have already been "seen" in the user's sense (they were sent
/// while the app was closed). Without this guard, every unread message
/// fires a notification on launch.
pub static STARTUP_TIME_MS: OnceLock<u64> = OnceLock::new();

/// Record the moment startup completed. Called once from `lib.rs::run()`.
pub fn init_startup_time() {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let _ = STARTUP_TIME_MS.set(now);
}

/// Event IDs already surfaced as an OS notification, newest at the back.
/// Bounded to the most recent [`MAX_NOTIFIED_IDS`] entries.
static NOTIFIED_EVENT_IDS: Mutex<VecDeque<String>> = Mutex::new(VecDeque::new());

/// Upper bound on remembered notification event IDs. A few hundred covers any
/// realistic burst of re-deliveries while keeping the scan and memory trivial.
const MAX_NOTIFIED_IDS: usize = 256;

/// Record that `event_id` is about to be notified, returning `true` if it is
/// new (notify) or `false` if it was already notified (skip).
///
/// The matrix-sdk sync loop can hand the same message event to our handler more
/// than once — e.g. when `client.sync()` retries after a transient error and
/// re-delivers events from before the sync token advanced. Without this guard
/// each re-delivery raises another OS notification, so one message can produce
/// a burst of duplicates. Deduping by event ID collapses them to one.
pub(crate) fn claim_notification(event_id: &str) -> bool {
    let mut ids = match NOTIFIED_EVENT_IDS.lock() {
        Ok(ids) => ids,
        // On a poisoned lock, fail open: better one possible duplicate than a
        // silently dropped notification.
        Err(_) => return true,
    };
    if ids.iter().any(|id| id == event_id) {
        return false;
    }
    ids.push_back(event_id.to_string());
    if ids.len() > MAX_NOTIFIED_IDS {
        ids.pop_front();
    }
    true
}

use crate::{
    matrix::timeline::TimelineEvent,
    notifications::NotificationConfig,
};

// ─── Event Name Constants ─────────────────────────────────────────────────────

pub const EVENT_NEW_MESSAGE: &str = "quark://sync/message";
pub const EVENT_ROOM_UPDATE: &str = "quark://sync/rooms";
pub const EVENT_TYPING: &str = "quark://sync/typing";
pub const EVENT_READ_RECEIPT: &str = "quark://sync/read_receipt";
pub const EVENT_PRESENCE: &str = "quark://sync/presence";
pub const EVENT_VERIFICATION_REQUEST: &str = "quark://sync/verification_request";
pub const EVENT_UNREAD_COUNT: &str = "quark://sync/unread_count";
pub const EVENT_CONNECTED: &str = "quark://sync/connected";
pub const EVENT_REACTION: &str = "quark://sync/reaction";
pub const EVENT_REDACTION: &str = "quark://sync/redaction";
/// Emitted when new room (megolm) keys are received — e.g. after the session is
/// verified or key backup is restored — so the frontend can retry decryption of
/// rooms it's showing.
pub const EVENT_ROOM_KEYS: &str = "quark://sync/room_keys";

/// Emitted for each message that matches an in-progress server-side search.
pub const EVENT_SEARCH_HIT: &str = "quark://search/hit";
/// Emitted periodically during a server-side search to report scan progress.
pub const EVENT_SEARCH_PROGRESS: &str = "quark://search/progress";

// ─── Event Payload Structs ────────────────────────────────────────────────────

/// Emitted when a new message arrives in a room.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncNewMessage {
    pub room_id: String,
    pub event: TimelineEvent,
}

/// Emitted when the room list changes (join/leave/invite/rename/space edit).
///
/// A signal, not a snapshot: the frontend re-reads rooms, spaces and invites
/// itself, debounced, so a burst of changes costs one refresh. Shipping the
/// room list in the payload made every emit pay for a `get_rooms` the listener
/// then threw away.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SyncRoomUpdate {}

/// Emitted when typing indicators change in a room.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncTypingUpdate {
    pub room_id: String,
    /// Everyone typing except this user — see [`others_typing`].
    pub user_ids: Vec<String>,
}

/// The server's `m.typing` list for a room without this user in it. The list
/// includes the reader, and the session's own ID is always known here, where
/// the frontend learns it only once the profile fetch succeeds — so the reader
/// is dropped before the list leaves the backend.
fn others_typing(user_ids: &[OwnedUserId], own_user_id: &UserId) -> Vec<String> {
    user_ids
        .iter()
        .filter(|u| **u != *own_user_id)
        .map(|u| u.to_string())
        .collect()
}

/// Emitted when a read receipt is received.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncReadReceipt {
    pub room_id: String,
    pub event_id: String,
    pub user_id: String,
    /// When the receipt was sent (ms since epoch), if the server provided it.
    /// Used by the frontend to place the avatar on the nearest rendered message
    /// and to show "read at" times in the hover list.
    pub ts: Option<u64>,
}

/// Emitted when a user's presence changes.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncPresenceUpdate {
    pub user_id: String,
    pub presence: String,
    pub status_msg: Option<String>,
}

/// Emitted when a verification request is received that the SDK holds in an
/// actionable (not yet answered) state — see `matrix::verification`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncVerificationRequest {
    pub user_id: String,
    pub device_id: String,
    /// The requesting device's display name, if it set one.
    #[serde(default)]
    pub device_name: Option<String>,
    pub flow_id: String,
}

/// Emitted when unread counts change for a room.
///
/// The two count fields are named exactly as `RoomInfo` names them, so the
/// frontend listener can fold this into its cached room entry without a
/// per-field mapping — one less place for the #59 swap to come back.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncRoomUnreadCount {
    pub room_id: String,
    pub unread_count: u64,
    pub notification_count: u64,
}

/// Build the live-sync unread payload for a room.
///
/// The SDK-to-UI mapping itself lives in `RoomUnread`, shared with the room-list
/// fetch path (`matrix/rooms.rs`): the two have to agree on which SDK count is
/// "unread", and for a long time they did not (#59). A swap is invisible in
/// every room where the two counts happen to be equal, so it is pinned by tests
/// on both sides of the one conversion rather than at each call site.
fn unread_payload(
    room_id: String,
    counts: matrix_sdk::sync::UnreadNotificationsCount,
) -> SyncRoomUnreadCount {
    let unread = crate::matrix::rooms::RoomUnread::from(counts);
    SyncRoomUnreadCount {
        room_id,
        unread_count: unread.unread_count,
        notification_count: unread.notification_count,
    }
}

/// Emitted when a message is redacted in a room.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncRedactionUpdate {
    pub room_id: String,
    pub redacted_event_id: String,
}

/// Emitted when new room keys arrive, listing the affected rooms (all of them
/// if the SDK lost count, see `matrix::room_keys`) so the frontend can refresh
/// any it is displaying.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RoomKeysReceived {
    pub room_ids: Vec<String>,
}

/// Emitted for each message matching an in-progress server-side search.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SearchHit {
    pub room_id: String,
    pub event: TimelineEvent,
}

/// Emitted periodically during a server-side search to report progress.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SearchProgress {
    pub scanned: u64,
    /// Oldest message timestamp (epoch ms) scanned so far, as a running minimum.
    /// Drives the "back to «date»" readout and the date-scope progress bar.
    /// `None` until at least one event with a timestamp has been scanned.
    pub oldest_ts: Option<u64>,
}

/// Emitted when a reaction is added to an event in a room.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncReactionUpdate {
    pub room_id: String,
    pub target_event_id: String,
    pub sender: String,
    pub key: String,
    pub reaction_event_id: String,
}

// ─── Handler Registration ─────────────────────────────────────────────────────

/// Run a freshly-converted timeline event through the notification pipeline:
/// gate cheaply (own message / focused window / catch-up replay / config),
/// render via `notify::evaluate`, dedup via `claim_notification`, deliver.
///
/// Shared by the message and sticker handlers, so every notifying event type
/// goes through one path (and a future push transport reuses it unchanged).
async fn maybe_notify(
    app: &tauri::AppHandle,
    room: &Room,
    sender_id: &matrix_sdk::ruma::UserId,
    timeline_event: &crate::matrix::timeline::TimelineEvent,
    push_actions: &[matrix_sdk::ruma::push::Action],
) {
    let room_id = room.room_id().to_string();

    let is_own = room.own_user_id() == sender_id;
    let window_focused = app
        .get_webview_window("main")
        .and_then(|w: tauri::WebviewWindow| w.is_focused().ok())
        .unwrap_or(false);
    // Skip messages whose server timestamp predates app startup — those come
    // from the initial catch-up sync.
    let pre_startup = STARTUP_TIME_MS
        .get()
        .map(|&start_ms| timeline_event.timestamp < start_ms)
        .unwrap_or(false);

    let Some(config) = app
        .try_state::<Mutex<NotificationConfig>>()
        .and_then(|s| s.lock().ok().map(|c| c.clone()))
    else {
        crate::push_wake::note_warm_event(&timeline_event.event_id);
        return;
    };

    // The display-name lookup is a store read — only pay for it when the
    // cheap gates have already passed.
    let sender_label = if !is_own && !window_focused && !pre_startup {
        room.get_member_no_sync(sender_id)
            .await
            .ok()
            .flatten()
            .and_then(|m| m.display_name().map(str::to_string))
            .unwrap_or_else(|| timeline_event.sender.clone())
    } else {
        timeline_event.sender.clone()
    };

    let input = crate::notify::NotificationInput {
        room_id: room_id.clone(),
        room_name: crate::notify::resolve_room_title(room).await,
        event_id: timeline_event.event_id.clone(),
        sender: sender_label,
        body: timeline_event.body.clone(),
        is_edit: timeline_event.is_edit,
        is_own,
        window_focused,
        pre_startup,
        push: crate::notify::PushEval::from_actions(push_actions),
    };

    // `claim_notification` stays the dedup gate: an event ID is only
    // remembered when we genuinely notify, and a re-delivered event (sync
    // retry replay) is suppressed here.
    match crate::notify::assess(&input, &config) {
        Ok(spec) => {
            if claim_notification(&spec.event_id) {
                crate::notify::deliver(app, &spec);
            }
        }
        Err(reason) => debug!("not notifying {} in {room_id}: {reason:?}", input.event_id),
    }
    // Last, so a push waiting on this event (`WakePlan::HandOff`) is released
    // only once whatever notification it deserved is already on screen.
    crate::push_wake::note_warm_event(&timeline_event.event_id);
}

/// Whether `maybe_notify` reports this event to the push handoff itself: the
/// original (unredacted) messages and stickers the handlers above route
/// through it.
fn notify_pipeline_owns(ev: &AnySyncTimelineEvent) -> bool {
    matches!(
        ev,
        AnySyncTimelineEvent::MessageLike(
            AnySyncMessageLikeEvent::RoomMessage(SyncMessageLikeEvent::Original(_))
                | AnySyncMessageLikeEvent::Sticker(SyncMessageLikeEvent::Original(_))
        )
    )
}

/// The row for a synced event that could not be decrypted, the same as the one
/// it gets when it is read from history.
fn undecryptable_message(raw: RawEvent) -> Option<TimelineEvent> {
    crate::matrix::timeline::convert_raw_message_like(&Raw::from_json(raw.0))
}

/// Register matrix-sdk event handlers that push sync events to the frontend.
///
/// This must be called after the client has logged in and before sync starts,
/// so the handlers are in place when the first sync response arrives.
pub fn setup_sync_event_handlers(client: &Client, app_handle: &tauri::AppHandle) {
    // Store the AppHandle as event handler context so closures can access it.
    client.add_event_handler_context(app_handle.clone());

    // ── New messages ──────────────────────────────────────────────────────────
    client.add_event_handler(
        |ev: SyncRoomMessageEvent,
         room: Room,
         Ctx(app): Ctx<tauri::AppHandle>,
         push_actions: Vec<matrix_sdk::ruma::push::Action>| async move {
            // Only handle original (non-redacted) messages.
            if let SyncRoomMessageEvent::Original(original_ev) = ev {
                let room_id = room.room_id().to_string();
                let sender_id = original_ev.sender.clone();
                let event_id = original_ev.event_id.clone();
                if let Some(timeline_event) = convert_room_message_event(original_ev) {
                    let now_ms = std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .map(|d| d.as_millis() as u64)
                        .unwrap_or(0);
                    debug!(
                        "sync message received in {} ({}ms delivery latency)",
                        room_id,
                        now_ms.saturating_sub(timeline_event.timestamp)
                    );

                    // Record the room's recency so get_rooms can sort without
                    // probing the homeserver per room.
                    if let Some(recency) = app.try_state::<crate::matrix::rooms::RecencyState>() {
                        recency.bump(&room_id, timeline_event.timestamp);
                    }
                    // Feed the Home view's latest-message bubble (edits keep
                    // the original bubble; recency above still moves the room).
                    if !timeline_event.is_edit {
                        if let Some(cache) = app.try_state::<crate::matrix::rooms::LastEventCache>() {
                            cache.record(&room_id, crate::matrix::rooms::LastEventInfo {
                                sender: timeline_event.sender.clone(),
                                body: crate::matrix::rooms::snippet(
                                    &timeline_event.body,
                                    crate::matrix::rooms::HOME_SNIPPET_MAX,
                                ),
                                is_utd: timeline_event.msg_type == "m.room.encrypted",
                                msg_type: timeline_event.msg_type.clone(),
                                ts: timeline_event.timestamp,
                            });
                        }
                    }

                    // ── OS notification via the notify pipeline ──
                    maybe_notify(&app, &room, &sender_id, &timeline_event, &push_actions)
                        .await;

                    // Feed the live message into the search index so it's
                    // searchable immediately, with no re-scan, and so a
                    // fully-indexed room stays current. Skip undecryptable events.
                    if timeline_event.msg_type != "m.room.encrypted" {
                        if let Some(idx) = app
                            .try_state::<crate::search_index::SearchIndexState>()
                            .and_then(|s| s.get())
                        {
                            let m = crate::search_index::IndexedMessage {
                                event_id: timeline_event.event_id.clone(),
                                sender: timeline_event.sender.clone(),
                                timestamp: timeline_event.timestamp,
                                body: timeline_event.body.clone(),
                                formatted_body: timeline_event.formatted_body.clone(),
                                msg_type: timeline_event.msg_type.clone(),
                            };
                            if let Err(e) = idx.upsert(&room_id, &[m]) {
                                tracing::warn!("search index upsert (sync) failed: {e}");
                            }
                        }
                    }

                    let payload = SyncNewMessage {
                        room_id: room_id.clone(),
                        event: timeline_event,
                    };
                    if let Err(e) = app.emit(EVENT_NEW_MESSAGE, &payload) {
                        error!("Failed to emit {}: {}", EVENT_NEW_MESSAGE, e);
                    } else {
                        debug!("emitted {} for {}", EVENT_NEW_MESSAGE, room_id);
                    }

                    // Also emit updated unread counts for the room.
                    let unread_payload = unread_payload(room_id, room.unread_notification_counts());
                    if let Err(e) = app.emit(EVENT_UNREAD_COUNT, &unread_payload) {
                        error!("Failed to emit {}: {}", EVENT_UNREAD_COUNT, e);
                    }
                } else {
                    // Never reaches `maybe_notify`, and the catch-all below
                    // leaves original messages to it — so release a push
                    // waiting on this one here.
                    crate::push_wake::note_warm_event(event_id.as_str());
                }
            }
        },
    );

    // ── Sticker events ────────────────────────────────────────────────────────
    client.add_event_handler(
        |ev: SyncMessageLikeEvent<StickerEventContent>,
         room: Room,
         Ctx(app): Ctx<tauri::AppHandle>,
         push_actions: Vec<matrix_sdk::ruma::push::Action>| async move {
            if let SyncMessageLikeEvent::Original(original_ev) = ev {
                let room_id = room.room_id().to_string();
                let sender_id = original_ev.sender.clone();
                let timeline_event =
                    crate::matrix::timeline::convert_sync_sticker_event(original_ev);
                if let Some(recency) = app.try_state::<crate::matrix::rooms::RecencyState>() {
                    recency.bump(&room_id, timeline_event.timestamp);
                }
                if let Some(cache) = app.try_state::<crate::matrix::rooms::LastEventCache>() {
                    cache.record(&room_id, crate::matrix::rooms::LastEventInfo {
                        sender: timeline_event.sender.clone(),
                        body: crate::matrix::rooms::snippet(
                            &timeline_event.body,
                            crate::matrix::rooms::HOME_SNIPPET_MAX,
                        ),
                        is_utd: false,
                        msg_type: timeline_event.msg_type.clone(),
                        ts: timeline_event.timestamp,
                    });
                }
                // Same pipeline as messages — whether a sticker actually fires
                // depends on the push rules, as in other clients.
                maybe_notify(&app, &room, &sender_id, &timeline_event, &push_actions).await;
                let payload = SyncNewMessage {
                    room_id,
                    event: timeline_event,
                };
                if let Err(e) = app.emit(EVENT_NEW_MESSAGE, &payload) {
                    error!("Failed to emit {}: {}", EVENT_NEW_MESSAGE, e);
                }
            }
        },
    );

    // ── Push handoff for events outside the notify pipeline ─────────────────
    // A push waiting on the warm loop (`WakePlan::HandOff`) is released when
    // the loop reports the event it names. `maybe_notify` reports messages and
    // stickers — after their notification is up, which is why this handler
    // leaves those to it rather than racing it (handlers run concurrently).
    // Everything else the push rules can fire for — undecryptable messages,
    // redactions, polls, calls — is reported here; without it a push for one of
    // those found a healthy loop silent and restarted it.
    client.add_event_handler(|raw: Raw<AnySyncTimelineEvent>| async move {
        match raw.deserialize() {
            Ok(ev) if notify_pipeline_owns(&ev) => {}
            Ok(ev) => crate::push_wake::note_warm_event(ev.event_id().as_str()),
            // No typed handler could read it either, so nothing else will
            // report it.
            Err(_) => {
                if let Ok(Some(id)) = raw.get_field::<String>("event_id") {
                    crate::push_wake::note_warm_event(&id);
                }
            }
        }
    });

    // ── Still-encrypted events (decryption failed at sync time) ──────────────
    // The SDK dispatches successfully decrypted events as their decrypted type
    // (the message handler above), so this fires only for events that stay
    // undecryptable. A message we can't read yet is still a message: bump
    // recency and feed the Home bubble (rendered as an encrypted placeholder)
    // so active E2EE rooms sort correctly while keys are missing, and hand it to
    // the frontend, or an open room would not show that it was sent at all until
    // it was opened again (#203). No notification: there is nothing to say yet.
    client.add_event_handler(
        |ev: SyncMessageLikeEvent<RoomEncryptedEventContent>,
         raw: RawEvent,
         room: Room,
         Ctx(app): Ctx<tauri::AppHandle>| async move {
            if let SyncMessageLikeEvent::Original(original_ev) = ev {
                let room_id = room.room_id().to_string();
                let ts: u64 = original_ev.origin_server_ts.get().into();
                if let Some(recency) = app.try_state::<crate::matrix::rooms::RecencyState>() {
                    recency.bump(&room_id, ts);
                }
                if let Some(cache) = app.try_state::<crate::matrix::rooms::LastEventCache>() {
                    cache.record(&room_id, crate::matrix::rooms::LastEventInfo {
                        sender: original_ev.sender.to_string(),
                        body: String::new(),
                        is_utd: true,
                        msg_type: "m.room.encrypted".to_string(),
                        ts,
                    });
                }
                // If its keys arrive later, the SDK decrypts it in the event
                // cache without this handler or the message one seeing it, so
                // the search index never gets it: let tier-2 search walk the
                // room's stored cache again rather than trust the index (#189).
                if let Some(idx) = app
                    .try_state::<crate::search_index::SearchIndexState>()
                    .and_then(|s| s.get())
                {
                    idx.forget_seeded_from_cache(&room_id);
                }
                if let Some(event) = undecryptable_message(raw) {
                    let payload = SyncNewMessage { room_id: room_id.clone(), event };
                    if let Err(e) = app.emit(EVENT_NEW_MESSAGE, &payload) {
                        error!("Failed to emit {}: {}", EVENT_NEW_MESSAGE, e);
                    }
                    let unread_payload = unread_payload(room_id, room.unread_notification_counts());
                    if let Err(e) = app.emit(EVENT_UNREAD_COUNT, &unread_payload) {
                        error!("Failed to emit {}: {}", EVENT_UNREAD_COUNT, e);
                    }
                }
            }
        },
    );

    // ── Typing indicators ─────────────────────────────────────────────────────
    client.add_event_handler(
        |ev: SyncTypingEvent, room: Room, Ctx(app): Ctx<tauri::AppHandle>| async move {
            let room_id = room.room_id().to_string();
            let user_ids = others_typing(&ev.content.user_ids, room.own_user_id());
            let payload = SyncTypingUpdate { room_id, user_ids };
            if let Err(e) = app.emit(EVENT_TYPING, &payload) {
                error!("Failed to emit {}: {}", EVENT_TYPING, e);
            }
        },
    );

    // ── Read receipts ─────────────────────────────────────────────────────────
    client.add_event_handler(
        |ev: SyncEphemeralRoomEvent<ReceiptEventContent>,
         room: Room,
         Ctx(app): Ctx<tauri::AppHandle>| async move {
            let room_id = room.room_id().to_string();
            let own_id = room.own_user_id().to_owned();

            // Walk the receipt map: event_id -> receipt_type -> user_id -> Receipt
            for (event_id, receipts_by_type) in ev.content.iter() {
                for (receipt_type, user_receipts) in receipts_by_type.iter() {
                    // Any read receipt from the own user — public or private,
                    // from any device — means the room was seen: dismiss its
                    // OS notifications (Signal-style read-state hygiene).
                    if matches!(*receipt_type, ReceiptType::Read | ReceiptType::ReadPrivate)
                        && user_receipts.iter().any(|(user_id, _)| *user_id == own_id)
                    {
                        crate::notify::cancel_room(&app, &room_id);
                    }
                    // Only surface public read receipts. `m.read.private` is the
                    // own user's private marker (and is never sent for others), and
                    // the fully-read marker isn't a read position — skip both so we
                    // don't render the own user's own avatar.
                    if *receipt_type != ReceiptType::Read {
                        continue;
                    }
                    for (user_id, receipt) in user_receipts.iter() {
                        // Never render the own user's receipt (Element-style).
                        if *user_id == own_id {
                            continue;
                        }
                        // Skip receipts confined to a sub-thread — they point at
                        // thread replies that aren't in the main timeline. Main and
                        // Unthreaded both belong on the main timeline.
                        if matches!(receipt.thread, ReceiptThread::Thread(_)) {
                            continue;
                        }
                        let payload = SyncReadReceipt {
                            room_id: room_id.clone(),
                            event_id: event_id.to_string(),
                            user_id: user_id.to_string(),
                            ts: receipt.ts.map(|t| u64::from(t.get())),
                        };
                        if let Err(e) = app.emit(EVENT_READ_RECEIPT, &payload) {
                            error!("Failed to emit {}: {}", EVENT_READ_RECEIPT, e);
                        }
                    }
                }
            }
        },
    );

    // ── Presence ──────────────────────────────────────────────────────────────
    client.add_event_handler(
        |ev: PresenceEvent, Ctx(app): Ctx<tauri::AppHandle>| async move {
            let payload = SyncPresenceUpdate {
                user_id: ev.sender.to_string(),
                presence: ev.content.presence.to_string(),
                status_msg: ev.content.status_msg.clone(),
            };
            if let Err(e) = app.emit(EVENT_PRESENCE, &payload) {
                error!("Failed to emit {}: {}", EVENT_PRESENCE, e);
            }
        },
    );

    // ── Verification requests (to-device) ─────────────────────────────────────
    //
    // Handlers run after the SDK has processed the sync, so by now it has
    // registered the request, silently dropped it (unknown device, stale
    // timestamp) or cancelled it (another flow with that user was open).
    // `on_incoming_request` works out which and only prompts for usable ones.
    client.add_event_handler(
        |ev: ToDeviceEvent<ToDeviceKeyVerificationRequestEventContent>,
         client: Client,
         Ctx(app): Ctx<tauri::AppHandle>| async move {
            crate::matrix::verification::on_incoming_request(client, app, ev).await;
        },
    );

    // ── Redactions ────────────────────────────────────────────────────────────
    client.add_event_handler(
        |ev: OriginalSyncRoomRedactionEvent,
         room: Room,
         Ctx(app): Ctx<tauri::AppHandle>| async move {
            // The redacted event ID is in `ev.redacts` (older spec) or
            // `ev.content.redacts` (newer spec / MSC2174). Try both.
            let redacted_id = ev.redacts
                .as_deref()
                .or(ev.content.redacts.as_deref())
                .map(|id| id.to_string());

            if let Some(redacted_event_id) = redacted_id {
                let payload = SyncRedactionUpdate {
                    room_id: room.room_id().to_string(),
                    redacted_event_id,
                };
                if let Err(e) = app.emit(EVENT_REDACTION, &payload) {
                    error!("Failed to emit {}: {}", EVENT_REDACTION, e);
                }
            }
        },
    );

    // ── Reactions ─────────────────────────────────────────────────────────────
    client.add_event_handler(
        |ev: OriginalSyncMessageLikeEvent<ReactionEventContent>,
         room: Room,
         Ctx(app): Ctx<tauri::AppHandle>| async move {
            let payload = SyncReactionUpdate {
                room_id: room.room_id().to_string(),
                target_event_id: ev.content.relates_to.event_id.to_string(),
                sender: ev.sender.to_string(),
                key: ev.content.relates_to.key.clone(),
                reaction_event_id: ev.event_id.to_string(),
            };
            if let Err(e) = app.emit(EVENT_REACTION, &payload) {
                error!("Failed to emit {}: {}", EVENT_REACTION, e);
            }
        },
    );
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

pub(crate) fn convert_room_message_event(ev: OriginalSyncRoomMessageEvent) -> Option<TimelineEvent> {
    use matrix_sdk::ruma::events::room::message::Relation;

    let event_id = ev.event_id.to_string();
    let sender = ev.sender.to_string();
    let timestamp: u64 = ev.origin_server_ts.get().into();
    let content = &ev.content;

    // For replacement (edit) events use m.new_content so we get the actual updated
    // body instead of the "* fallback" body stored in the top-level msgtype.
    let effective_msgtype = if let Some(Relation::Replacement(r)) = &content.relates_to {
        &r.new_content.msgtype
    } else {
        &content.msgtype
    };

    // Shared with the room-load path rather than re-derived here. The two
    // used to carry near-identical copies of this match, and they had already
    // drifted: this one never read `VideoInfo.thumbnail_source`, so a video
    // arriving over live sync showed no thumbnail until the room was reloaded.
    // That is the same divergence #41 and #48 were, one layer down.
    let parts = crate::matrix::timeline::extract_message_content(effective_msgtype);

    // Shared with the room-load path for the same reason `extract_message_content`
    // is — this was a second copy of the same match, and the two had already
    // drifted once.
    let (is_edit, relates_to_event_id, in_reply_to, thread_root) =
        crate::matrix::timeline::extract_relations(content.relates_to.as_ref());

    let (caption, caption_formatted) =
        crate::matrix::timeline::extract_caption(effective_msgtype);

    Some(TimelineEvent {
        event_id,
        sender,
        body: parts.body,
        formatted_body: parts.formatted_body,
        timestamp,
        msg_type: parts.msg_type,
        is_edit,
        relates_to_event_id,
        in_reply_to,
        thread_root,
        thread_reply_count: None,
        thread_latest_reply_ts: None,
        media_url: parts.media_url,
        media_mimetype: parts.media_mimetype,
        media_width: parts.media_width,
        media_height: parts.media_height,
        caption,
        caption_formatted,
        filename: parts.filename,
        media_encryption_info: parts.media_encryption_info,
        media_thumbnail_url: parts.media_thumbnail_url,
        media_thumbnail_encryption_info: parts.media_thumbnail_encryption_info,
        encrypted_source: None,
        reactions: vec![],
    })
}

// ─── Room-list change signal ──────────────────────────────────────────────────

/// Tell the frontend the room list changed. See [`SyncRoomUpdate`].
pub fn emit_room_list_changed(app_handle: &tauri::AppHandle) {
    if let Err(e) = app_handle.emit(EVENT_ROOM_UPDATE, SyncRoomUpdate::default()) {
        error!("Failed to emit {}: {}", EVENT_ROOM_UPDATE, e);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json;

    // ── Push handoff ownership ────────────────────────────────────────────────

    fn timeline(json: serde_json::Value) -> AnySyncTimelineEvent {
        serde_json::from_value(json).expect("valid timeline event")
    }

    fn event(kind: &str, content: serde_json::Value, unsigned: serde_json::Value) -> serde_json::Value {
        serde_json::json!({
            "type": kind, "event_id": "$e:x", "sender": "@a:x",
            "origin_server_ts": 1, "content": content, "unsigned": unsigned,
        })
    }

    #[test]
    fn the_notify_pipeline_reports_only_original_messages_and_stickers() {
        let none = serde_json::json!({});
        let owned = [
            event("m.room.message", serde_json::json!({"msgtype": "m.text", "body": "hi"}), none.clone()),
            event("m.sticker", serde_json::json!({"body": "s", "url": "mxc://x/y", "info": {}}), none.clone()),
        ];
        for ev in owned {
            assert!(notify_pipeline_owns(&timeline(ev)));
        }

        let redacted = serde_json::json!({"redacted_because": {
            "type": "m.room.redaction", "event_id": "$r:x", "sender": "@a:x",
            "origin_server_ts": 2, "redacts": "$e:x", "content": {},
        }});
        // Every one of these can be pushed by the default rules, and none
        // passes through `maybe_notify` — so the catch-all must report them.
        let unowned = [
            event("m.room.message", serde_json::json!({}), redacted),
            event(
                "m.room.encrypted",
                serde_json::json!({"algorithm": "m.megolm.v1.aes-sha2", "ciphertext": "c",
                    "session_id": "s", "sender_key": "k", "device_id": "D"}),
                none.clone(),
            ),
            event(
                "m.call.invite",
                serde_json::json!({"call_id": "c", "lifetime": 1, "version": 0,
                    "offer": {"type": "offer", "sdp": ""}}),
                none,
            ),
        ];
        for ev in unowned {
            assert!(!notify_pipeline_owns(&timeline(ev)));
        }
    }

    // ── SyncNewMessage ────────────────────────────────────────────────────────

    fn make_timeline_event() -> TimelineEvent {
        TimelineEvent {
            event_id: "$ev:example.com".to_string(),
            sender: "@alice:example.com".to_string(),
            body: "Hello".to_string(),
            formatted_body: None,
            timestamp: 1_700_000_000_000,
            msg_type: "m.text".to_string(),
            is_edit: false,
            relates_to_event_id: None,
            in_reply_to: None,
            thread_root: None,
            thread_reply_count: None,
            thread_latest_reply_ts: None,
            media_url: None,
            media_mimetype: None,
            media_width: None,
            media_height: None,
            caption: None,
            caption_formatted: None,
            filename: None,
            media_encryption_info: None,
            media_thumbnail_url: None,
            media_thumbnail_encryption_info: None,
            encrypted_source: None,
            reactions: vec![],
        }
    }

    /// A message whose key is missing reaches the frontend as the placeholder
    /// row, carrying what it takes to decrypt it once the key is here (#203).
    #[tokio::test]
    async fn a_live_message_without_its_key_is_shown_and_can_be_decrypted_later() {
        use crate::matrix::test_support::{joined_rooms, own_join, RemoteSession, TestHomeserver};
        let hs = TestHomeserver::new().await;
        let (tx, mut rows) = tokio::sync::mpsc::unbounded_channel();
        hs.client.add_event_handler(
            move |_: SyncMessageLikeEvent<RoomEncryptedEventContent>, raw: RawEvent| {
                let tx = tx.clone();
                async move {
                    let _ = tx.send(undecryptable_message(raw).expect("a row"));
                }
            },
        );

        let room = "!live:example.org";
        let mut alice = RemoteSession::new(room);
        let mut body = joined_rooms(&[(room, vec![own_join()])]);
        body["rooms"]["join"][room]["timeline"] =
            serde_json::json!({ "events": [alice.message("$1", "@alice:example.org", 1, "hello")] });
        hs.sync(body).await;
        let row = rows.try_recv().expect("the message was dispatched");
        assert_eq!((row.event_id.as_str(), row.msg_type.as_str()), ("$1", "m.room.encrypted"));

        alice.deliver_key_to(&hs.client).await;
        let sources = vec![row.encrypted_source.expect("ciphertext")];
        let decrypted =
            crate::matrix::timeline::decrypt_events(&hs.client, room, sources).await.expect("decrypt");
        assert_eq!(decrypted[0].event.as_ref().expect("a message").body, "hello");
    }

    #[test]
    fn test_sync_new_message_roundtrip() {
        let payload = SyncNewMessage {
            room_id: "!room:example.com".to_string(),
            event: make_timeline_event(),
        };
        let json = serde_json::to_string(&payload).expect("serialize");
        let back: SyncNewMessage = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(back.room_id, "!room:example.com");
        assert_eq!(back.event.sender, "@alice:example.com");
    }

    // ── SyncRoomUpdate ────────────────────────────────────────────────────────

    #[test]
    fn test_sync_room_update_is_an_empty_signal() {
        let json = serde_json::to_string(&SyncRoomUpdate::default()).expect("serialize");
        assert_eq!(json, "{}");
    }

    // ── SyncTypingUpdate ──────────────────────────────────────────────────────

    #[test]
    fn test_sync_typing_update_roundtrip() {
        let payload = SyncTypingUpdate {
            room_id: "!room:example.com".to_string(),
            user_ids: vec!["@alice:example.com".to_string(), "@bob:example.com".to_string()],
        };
        let json = serde_json::to_string(&payload).expect("serialize");
        let back: SyncTypingUpdate = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(back.room_id, "!room:example.com");
        assert_eq!(back.user_ids.len(), 2);
        assert_eq!(back.user_ids[0], "@alice:example.com");
    }

    #[test]
    fn typing_list_leaves_out_the_reader() {
        let own = UserId::parse("@me:x").unwrap();
        let ids = |s: &[&str]| -> Vec<OwnedUserId> {
            s.iter().map(|u| UserId::parse(*u).unwrap()).collect()
        };
        assert!(others_typing(&ids(&["@me:x"]), &own).is_empty());
        assert_eq!(
            others_typing(&ids(&["@alice:x", "@me:x", "@bob:x"]), &own),
            vec!["@alice:x", "@bob:x"],
        );
        assert!(others_typing(&[], &own).is_empty());
    }

    #[test]
    fn test_sync_typing_update_empty_users() {
        let payload = SyncTypingUpdate {
            room_id: "!room:example.com".to_string(),
            user_ids: vec![],
        };
        let json = serde_json::to_string(&payload).expect("serialize");
        let back: SyncTypingUpdate = serde_json::from_str(&json).expect("deserialize");
        assert!(back.user_ids.is_empty());
    }

    // ── SyncReadReceipt ───────────────────────────────────────────────────────

    #[test]
    fn test_sync_read_receipt_roundtrip() {
        let payload = SyncReadReceipt {
            room_id: "!room:example.com".to_string(),
            event_id: "$event:example.com".to_string(),
            user_id: "@alice:example.com".to_string(),
            ts: Some(1_700_000_000_000),
        };
        let json = serde_json::to_string(&payload).expect("serialize");
        let back: SyncReadReceipt = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(back.room_id, "!room:example.com");
        assert_eq!(back.event_id, "$event:example.com");
        assert_eq!(back.user_id, "@alice:example.com");
        assert_eq!(back.ts, Some(1_700_000_000_000));
    }

    // ── SyncPresenceUpdate ────────────────────────────────────────────────────

    #[test]
    fn test_sync_presence_update_roundtrip() {
        let payload = SyncPresenceUpdate {
            user_id: "@alice:example.com".to_string(),
            presence: "online".to_string(),
            status_msg: Some("Working from home".to_string()),
        };
        let json = serde_json::to_string(&payload).expect("serialize");
        let back: SyncPresenceUpdate = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(back.user_id, "@alice:example.com");
        assert_eq!(back.presence, "online");
        assert_eq!(back.status_msg.as_deref(), Some("Working from home"));
    }

    #[test]
    fn test_sync_presence_update_no_status_msg() {
        let payload = SyncPresenceUpdate {
            user_id: "@bob:example.com".to_string(),
            presence: "offline".to_string(),
            status_msg: None,
        };
        let json = serde_json::to_string(&payload).expect("serialize");
        let back: SyncPresenceUpdate = serde_json::from_str(&json).expect("deserialize");
        assert!(back.status_msg.is_none());
    }

    // ── SyncVerificationRequest ───────────────────────────────────────────────

    #[test]
    fn test_sync_verification_request_roundtrip() {
        let payload = SyncVerificationRequest {
            user_id: "@alice:example.com".to_string(),
            device_id: "DEVICE123".to_string(),
            device_name: Some("Quark on Linux".to_string()),
            flow_id: "abc123flow".to_string(),
        };
        let json = serde_json::to_string(&payload).expect("serialize");
        let back: SyncVerificationRequest = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(back.user_id, "@alice:example.com");
        assert_eq!(back.device_id, "DEVICE123");
        assert_eq!(back.device_name.as_deref(), Some("Quark on Linux"));
        assert_eq!(back.flow_id, "abc123flow");

        // A payload without the name (older emitter) still parses.
        let old = r#"{"user_id":"@a:x","device_id":"D","flow_id":"f"}"#;
        let back: SyncVerificationRequest = serde_json::from_str(old).expect("deserialize");
        assert!(back.device_name.is_none());
    }

    // ── SyncRoomUnreadCount ───────────────────────────────────────────────────

    #[test]
    fn test_sync_room_unread_count_roundtrip() {
        let payload = SyncRoomUnreadCount {
            room_id: "!room:example.com".to_string(),
            unread_count: 5,
            notification_count: 2,
        };
        let json = serde_json::to_string(&payload).expect("serialize");
        let back: SyncRoomUnreadCount = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(back.room_id, "!room:example.com");
        assert_eq!(back.unread_count, 5);
        assert_eq!(back.notification_count, 2);
    }

    #[test]
    fn test_sync_room_unread_count_zero() {
        let payload = SyncRoomUnreadCount {
            room_id: "!room:example.com".to_string(),
            unread_count: 0,
            notification_count: 0,
        };
        let json = serde_json::to_string(&payload).expect("serialize");
        let back: SyncRoomUnreadCount = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(back.unread_count, 0);
        assert_eq!(back.notification_count, 0);
    }

    // ── Event name constants ──────────────────────────────────────────────────

    #[test]
    fn test_event_name_constants() {
        assert_eq!(EVENT_NEW_MESSAGE, "quark://sync/message");
        assert_eq!(EVENT_ROOM_UPDATE, "quark://sync/rooms");
        assert_eq!(EVENT_TYPING, "quark://sync/typing");
        assert_eq!(EVENT_READ_RECEIPT, "quark://sync/read_receipt");
        assert_eq!(EVENT_PRESENCE, "quark://sync/presence");
        assert_eq!(EVENT_VERIFICATION_REQUEST, "quark://sync/verification_request");
        assert_eq!(EVENT_UNREAD_COUNT, "quark://sync/unread_count");
        assert_eq!(EVENT_CONNECTED, "quark://sync/connected");
    }

    // ── Notification dedup ────────────────────────────────────────────────────

    #[test]
    fn test_claim_notification_dedupes_repeated_event() {
        // Use unique IDs so this test is independent of the process-global set.
        let id = "$claim-dedupe-test:example.com";
        assert!(claim_notification(id), "first delivery should notify");
        assert!(!claim_notification(id), "re-delivery should be suppressed");
        assert!(!claim_notification(id), "still suppressed on a third delivery");
    }

    #[test]
    fn test_claim_notification_evicts_oldest_past_cap() {
        let first = "$evict-test-first:example.com";
        assert!(claim_notification(first));
        // Fill past the cap so `first` is evicted from the back-bounded deque.
        for i in 0..MAX_NOTIFIED_IDS {
            assert!(claim_notification(&format!("$evict-test-{i}:example.com")));
        }
        // Evicted → treated as new again (notifies). Acceptable: the cap only
        // bounds memory; a duplicate this far back in history is implausible.
        assert!(claim_notification(first), "evicted ID should be claimable again");
    }

    // ── Unread counts ─────────────────────────────────────────────────────────

    #[test]
    fn test_unread_payload_uses_notification_count_for_unread() {
        // The room-list fetch path (matrix/rooms.rs) reports the *notification*
        // count as the unread count. The live-sync payload has to agree, or the
        // two disagree the moment a sync update lands (#59).
        let counts = matrix_sdk::sync::UnreadNotificationsCount {
            notification_count: 7,
            highlight_count: 2,
        };

        let payload = unread_payload("!room:example.com".to_owned(), counts);

        assert_eq!(payload.unread_count, 7, "unread is the SDK notification count");
        assert_eq!(payload.notification_count, 2, "the badge count is the SDK highlight count");
    }

    #[test]
    fn test_unread_payload_keeps_the_two_counts_distinct() {
        // A swap is invisible whenever the counts happen to be equal, so pin the
        // asymmetric case: every message highlights, none of them do.
        let all_highlights = matrix_sdk::sync::UnreadNotificationsCount {
            notification_count: 3,
            highlight_count: 3,
        };
        let no_highlights = matrix_sdk::sync::UnreadNotificationsCount {
            notification_count: 3,
            highlight_count: 0,
        };

        assert_eq!(unread_payload("!a:x".to_owned(), all_highlights).notification_count, 3);
        assert_eq!(unread_payload("!a:x".to_owned(), no_highlights).notification_count, 0);
        assert_eq!(unread_payload("!a:x".to_owned(), no_highlights).unread_count, 3);
    }
}
