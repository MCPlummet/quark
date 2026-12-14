//! Handling an inbound push: what a wake-up means, and who is allowed to act on
//! it.
//!
//! Transport-agnostic on purpose. What arrives on the wire is the Matrix Push
//! Gateway API's notification body — UnifiedPush's Matrix gateway forwards it
//! verbatim, and Sygnal derives its APNs payload from the same object — so
//! everything here is about the *protocol*, not about Android. The Android glue
//! that receives it lives in `unifiedpush.rs`.

use std::sync::atomic::{AtomicBool, Ordering};

// ─── What a push is asking for ───────────────────────────────────────────────

/// The actionable content of a push.
///
/// Under `event_id_only` (the only format we register — see `push.rs`) a push
/// carries no sender, body or room name. Everything the user eventually sees is
/// resolved on-device afterwards; this is just the address to resolve.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PushWake {
    /// An event happened. Sync and let the existing pipeline decide whether it
    /// is worth showing — the push rules already said it might be, but focus,
    /// mutes and the master switch have not been consulted yet.
    Event { room_id: String, event_id: String },
    /// A counts-only push: the unread count moved with no event to show. Sent
    /// when notifications are read elsewhere, so the answer is never "notify"
    /// — but it is often "un-notify", which is why the room id is kept.
    ///
    /// Synapse omits it: its read-receipt push is `{"counts": {"unread": N}}`
    /// with N the account-wide total. That still says the user read *something*
    /// somewhere, so a missing room id is answered by asking the homeserver
    /// which notifications on screen are read (see [`WakePlan::Reconcile`])
    /// rather than ignored.
    ///
    /// `unread` is what makes "read elsewhere" a claim rather than an
    /// assumption: a counts push whose count went *up* is not a room the user
    /// has dealt with. `None` means the homeserver sent no counts at all, which
    /// is not evidence either way.
    Clear { room_id: Option<String>, unread: Option<u64> },
}

/// Parse a push gateway notification body.
///
/// `Err` is reserved for a payload that is not a notification at all — a
/// distributor's own test message, or a truncated body. Anything shaped like a
/// notification but missing the ids is a [`PushWake::Clear { room_id: None }`]: the spec allows
/// exactly that, and erroring would log noise on every read receipt.
pub fn parse_wake(payload: &str) -> Result<PushWake, String> {
    let value: serde_json::Value =
        serde_json::from_str(payload).map_err(|e| format!("Unparsable push payload: {e}"))?;
    let notification = value
        .get("notification")
        .ok_or("Push payload has no `notification` object")?;

    let room_id = notification.get("room_id").and_then(|v| v.as_str());
    let event_id = notification.get("event_id").and_then(|v| v.as_str());
    let unread = notification
        .get("counts")
        .and_then(|counts| counts.get("unread"))
        .and_then(serde_json::Value::as_u64);

    match (room_id, event_id) {
        (Some(room_id), Some(event_id)) if !room_id.is_empty() && !event_id.is_empty() => {
            Ok(PushWake::Event {
                room_id: room_id.to_owned(),
                event_id: event_id.to_owned(),
            })
        }
        // Keeping the room id here is what lets a "read elsewhere" push clear
        // this device's shade without a sync. Dropping it, as this used to,
        // left notifications the user had already dealt with sitting there
        // until they next opened the app.
        _ => Ok(PushWake::Clear {
            room_id: room_id.filter(|id| !id.is_empty()).map(str::to_owned),
            unread,
        }),
    }
}

// ─── Deciding whether to act ─────────────────────────────────────────────────

/// What a wake-up should do.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WakePlan {
    /// Run a bounded sync and let the notification pipeline decide the rest.
    Sync,
    /// The app's own sync loop claims to be live, so give it a bounded window
    /// to show it has handled this event before syncing ourselves.
    ///
    /// This used to be a flat `Ignore(WarmSyncRunning)`, and that was the
    /// wrong answer for exactly the process push exists for: one Android keeps
    /// resident but has frozen. The loop's clock was stamped seconds before the
    /// freeze, so it read as live; the push stood down, the service stopped at
    /// once, and the OS re-froze the process before the loop it deferred to
    /// had run a single instruction. The event was delivered to nobody (#90).
    ///
    /// Waiting is what makes deferring honest. The push service holds the
    /// process in the foreground — unfrozen, and exempt from Doze's network
    /// cut — while the loop gets its chance, and only a loop that then fails
    /// to show the event is raced.
    HandOff { room_id: String, event_id: String },
    /// The app's own loop exists but has stopped delivering. Restart it and let
    /// *it* deliver, rather than syncing alongside it: a second sync on the same
    /// `Client` doubles the E2EE outgoing-request flush (#52). The restart
    /// leaves exactly one syncer, and the push is what says now is a good time
    /// to try again.
    RestartWarmSync { room_id: String, event_id: String },
    /// Take down this room's notifications. The user read it somewhere else, so
    /// the work is subtraction: no network, no store, no lease — just tell the
    /// OS to drop what it is still showing.
    Dismiss { room_id: String },
    /// A counts push with no room id — Synapse's only read-receipt push. Some
    /// notification on screen may have been read elsewhere, and only the
    /// homeserver knows which: ask it, per event, which of the notifications it
    /// generated the user has read (`GET /notifications`), and take down
    /// exactly those that are on screen. No client is built and no store is
    /// opened.
    ///
    /// The count is not trusted to stand in for that, even at zero. Synapse
    /// computes it in the background and sends it with no ordering against
    /// event pushes, so a zero retried late can land after a newer message was
    /// posted — and dismissing on it would take that message down unseen.
    Reconcile,
    /// Stand down. The reason is kept because these are the interesting lines
    /// in a bug report about push that "does nothing".
    Ignore(IgnoreReason),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IgnoreReason {
    /// The user turned push off. A pusher can outlive the preference — an
    /// opt-out we could not deliver to the homeserver is owed, not applied —
    /// so pushes keep arriving for a while afterwards.
    PushDisabled,
    /// A counts-only push arrived while the app's own sync loop is live *and
    /// recently made progress*; that loop will see the receipt and clear the
    /// room itself. Event pushes no longer stand down on this — they hand off
    /// ([`WakePlan::HandOff`]) — because a loop that merely claims liveness is
    /// not a loop that will deliver, and a message push is not safe to drop.
    WarmSyncRunning,
    /// A counts-only push that named no room and carried no count. Nothing to
    /// render, and nothing says anything was read.
    NothingToShow,
    /// A counts-only push whose room still has unread messages. It moved the
    /// badge but it is not the "read on another device" signal a dismissal
    /// stands on, and acting on it would clear notifications the user has not
    /// seen.
    StillUnread,
}

/// What a wake produced, once it ran.
///
/// More than one list, because a wake can *subtract*: a push saying the user
/// read something elsewhere is answered by taking notifications down, and the
/// only thing that still knows what is on screen after a cold push is the OS
/// itself.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct WakeOutcome {
    /// Notifications to post.
    pub specs: Vec<crate::notify::NotificationSpec>,
    /// Room ids whose live notifications should all be dismissed.
    pub dismiss: Vec<String>,
    /// Single notifications to dismiss, by id ([`crate::notify::NotificationSpec::id`]):
    /// what a reconcile found read, in rooms that may still hold unread ones.
    pub dismiss_ids: Vec<i32>,
}

impl WakeOutcome {
    /// A wake that decided to do nothing at all.
    fn nothing() -> Self {
        Self::default()
    }

    fn posting(specs: Vec<crate::notify::NotificationSpec>) -> Self {
        WakeOutcome { specs, ..Self::default() }
    }

    fn dismissing(room_id: String) -> Self {
        WakeOutcome { dismiss: vec![room_id], ..Self::default() }
    }

    fn dismissing_ids(ids: Vec<i32>) -> Self {
        WakeOutcome { dismiss_ids: ids, ..Self::default() }
    }
}

/// Decide what to do about a wake-up, before any network or store access.
pub fn plan_wake(wake: &PushWake, push_enabled: bool, warm: WarmSync) -> WakePlan {
    if !push_enabled {
        return WakePlan::Ignore(IgnoreReason::PushDisabled);
    }
    if warm == WarmSync::Live {
        return match wake {
            PushWake::Event { room_id, event_id } => WakePlan::HandOff {
                room_id: room_id.clone(),
                event_id: event_id.clone(),
            },
            // A warm app clears its own notifications from the receipt it is
            // about to see; there is nothing here worth holding the process for.
            PushWake::Clear { .. } => WakePlan::Ignore(IgnoreReason::WarmSyncRunning),
        };
    }
    match wake {
        // A stalled loop is restarted, never raced: it is still polling the
        // same `Client` a wake would sync on. (A dismissal needs no sync, so a
        // stalled loop does not stand in its way.)
        PushWake::Event { room_id, event_id } if warm == WarmSync::Stalled => WakePlan::RestartWarmSync {
            room_id: room_id.clone(),
            event_id: event_id.clone(),
        },
        PushWake::Event { .. } => WakePlan::Sync,
        // A dismissal is cheap enough that it could run unconditionally, but it
        // stays behind the two gates above on purpose: a warm app clears its own
        // notifications from the receipt it will see, and a user who switched
        // push off should not have this device acting on pushes at all.
        // Only a count that reached zero says the user dealt with this room.
        // A homeserver that sends no counts at all is not contradicting that,
        // so absence still dismisses — it is a count above zero, and only that,
        // which means the room is still waiting for them.
        PushWake::Clear { room_id: Some(_), unread: Some(unread) } if *unread > 0 => {
            WakePlan::Ignore(IgnoreReason::StillUnread)
        }
        PushWake::Clear { room_id: Some(room_id), .. } => {
            WakePlan::Dismiss { room_id: room_id.clone() }
        }
        // No room named: the count is account-wide, and says only that
        // something changed. What was read is the homeserver's to say, per
        // event, whatever the count is.
        PushWake::Clear { room_id: None, unread: Some(_) } => WakePlan::Reconcile,
        PushWake::Clear { room_id: None, unread: None } => WakePlan::Ignore(IgnoreReason::NothingToShow),
    }
}

// ─── Read elsewhere, room unknown ────────────────────────────────────────────

/// How long a reconcile may take, waiting its turn included. It is a few small
/// requests, but they run inside the push service's foreground window, and a
/// slow server must not hold that open: giving up leaves the shade as it was,
/// which is what the push would have done before.
const RECONCILE_BUDGET: std::time::Duration = std::time::Duration::from_secs(20);

/// Notifications fetched per `/notifications` page, and the most pages one
/// reconcile reads. The newest 300 the homeserver generated cover anything a
/// shade realistically still shows; an older notification is left up rather
/// than chased.
const NOTIFICATIONS_PAGE: u32 = 100;
const NOTIFICATIONS_PAGES: usize = 3;

/// One reconcile at a time. Synapse sends a badge push for every read on every
/// device, so a burst of reading is a burst of pushes; queued, each is a few
/// indexed lookups, and each later one sees the later state. (Not
/// [`WakeGuard`]: that coalesces syncs, where the first one covers the rest. A
/// reconcile that started before a read cannot answer for it.)
static RECONCILE_TURN: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// A message notification on screen, as Kotlin reports it
/// (`PushNotifier.liveNotifications`): its id, which is
/// [`crate::notify::stable_id`] of the event it shows, and the room it is
/// grouped under. Group summaries are not reported — they stand for a room,
/// not an event, and go when the room's last message does.
#[derive(Debug, Clone, PartialEq, Eq, serde::Deserialize)]
pub struct LiveNotification {
    pub id: i32,
    pub room: String,
}

/// The reported notifications that belong to a room, once each.
fn room_notifications(live: &[LiveNotification]) -> Vec<LiveNotification> {
    let mut out: Vec<LiveNotification> = Vec::new();
    for n in live {
        if n.room.starts_with('!') && !out.contains(n) {
            out.push(n.clone());
        }
    }
    out
}

/// Answer [`WakePlan::Reconcile`]: dismiss the notifications on screen whose
/// event the homeserver says the user has read. Every failure dismisses
/// nothing — a notification left up is recoverable, one wrongly taken down is
/// a message the user never sees.
async fn reconcile_read_notifications(data_dir: &std::path::Path, live: &[LiveNotification]) -> WakeOutcome {
    let live = room_notifications(live);
    if live.is_empty() {
        tracing::info!("Push wake: counts push, but no room notifications are on screen");
        return WakeOutcome::nothing();
    }
    let work = async {
        let _turn = RECONCILE_TURN.lock().await;
        server_notifications(data_dir, &live).await
    };
    match tokio::time::timeout(RECONCILE_BUDGET, work).await {
        Ok(Ok(server)) => {
            let read = read_on_screen(&live, &server);
            tracing::info!(
                "Push wake: {} of {} notification(s) on screen were read elsewhere",
                read.len(),
                live.len()
            );
            WakeOutcome::dismissing_ids(read)
        }
        Ok(Err(e)) => {
            tracing::warn!("Push wake could not ask which notifications are read: {e}");
            WakeOutcome::nothing()
        }
        Err(_) => {
            tracing::warn!("Push wake gave up asking which notifications are read after {RECONCILE_BUDGET:?}");
            WakeOutcome::nothing()
        }
    }
}

/// One notification the homeserver generated, and whether the user's read
/// receipt in its room has passed it.
#[derive(Debug, Clone, PartialEq, Eq)]
struct ServerNotification {
    room_id: String,
    event_id: String,
    read: bool,
}

/// The notifications the homeserver generated for this user, newest first,
/// paged until every one on screen is accounted for or the page budget runs
/// out. If a later page fails, what the earlier ones said still stands — each
/// answer is about one event.
///
/// `GET /notifications` rather than a filtered `/sync`, for three reasons:
/// - It answers per *event*. A room's count can be zero while Quark shows a
///   message the server never counted (a mention in an encrypted room set to
///   mentions-only: the server cannot see the mention, Quark can). Such an
///   event is simply not in this list, so it is never taken down.
/// - Synapse caches `/sync` responses for two minutes, keyed on the request,
///   and a reconcile's request repeats exactly; a second read within that
///   window would be answered with the first one's counts. This endpoint is not
///   cached.
/// - An initial `/sync` does work for every joined room however tightly it is
///   filtered; this is an indexed read of the user's own push actions.
///
/// Straight to the homeserver with the stored session rather than through a
/// `Client`: building one opens the stores and an `OlmMachine`, which is the
/// costly part of a cold wake and the risky part when the app may start
/// alongside it. This needs neither, and writes nothing back.
async fn server_notifications(
    data_dir: &std::path::Path,
    live: &[LiveNotification],
) -> Result<Vec<ServerNotification>, String> {
    let session = crate::secrets::load_session(data_dir)?.ok_or("No stored session")?;
    let endpoint = client_api_url(&session.homeserver_url, "_matrix/client/v3/notifications")?;
    let http = reqwest::Client::builder()
        .timeout(RECONCILE_BUDGET)
        .build()
        .map_err(|e| format!("Could not build an HTTP client: {e}"))?;

    let mut found = Vec::new();
    let mut from: Option<String> = None;
    for page_index in 0..NOTIFICATIONS_PAGES {
        let (page, next) = match notifications_page(&http, &endpoint, &session.access_token, from.as_deref()).await {
            Ok(page) => page,
            Err(e) if page_index == 0 => return Err(e),
            Err(e) => {
                tracing::warn!("Push wake: stopping at page {page_index} of /notifications: {e}");
                break;
            }
        };
        let last_page = page.is_empty() || next.is_none();
        found.extend(page);
        if last_page || accounted_for(live, &found) {
            break;
        }
        from = next;
    }
    Ok(found)
}

/// One page of `GET /notifications`, from `from` (the previous page's
/// `next_token`) or from the newest.
async fn notifications_page(
    http: &reqwest::Client,
    endpoint: &reqwest::Url,
    access_token: &str,
    from: Option<&str>,
) -> Result<(Vec<ServerNotification>, Option<String>), String> {
    let mut url = endpoint.clone();
    {
        let mut query = url.query_pairs_mut();
        query.append_pair("limit", &NOTIFICATIONS_PAGE.to_string());
        if let Some(from) = from {
            query.append_pair("from", from);
        }
    }
    let response = http
        .get(url)
        .bearer_auth(access_token)
        .send()
        .await
        .map_err(|e| format!("Notifications request failed: {e}"))?;
    if !response.status().is_success() {
        return Err(format!("Notifications request returned {}", response.status()));
    }
    let body: serde_json::Value = response
        .json()
        .await
        .map_err(|e| format!("Unreadable notifications response: {e}"))?;
    Ok(parse_notifications_page(&body))
}

/// `path` under the session's homeserver URL. That URL is the resolved one the
/// client was built with, so no discovery is needed — but it may carry a path
/// prefix, and `join` replaces the last path segment unless the path ends in
/// `/`, which would drop it.
fn client_api_url(homeserver: &str, path: &str) -> Result<reqwest::Url, String> {
    let mut url = reqwest::Url::parse(homeserver).map_err(|e| format!("Bad homeserver URL: {e}"))?;
    if !url.path().ends_with('/') {
        let prefixed = format!("{}/", url.path());
        url.set_path(&prefixed);
    }
    url.join(path).map_err(|e| format!("Bad endpoint URL: {e}"))
}

/// One `/notifications` page and the token for the next. An entry without a
/// room or event id is skipped; one without `read` counts as unread, which can
/// only keep a notification up.
fn parse_notifications_page(body: &serde_json::Value) -> (Vec<ServerNotification>, Option<String>) {
    let page = body
        .get("notifications")
        .and_then(serde_json::Value::as_array)
        .map(|entries| {
            entries
                .iter()
                .filter_map(|entry| {
                    Some(ServerNotification {
                        room_id: entry.get("room_id")?.as_str()?.to_owned(),
                        event_id: entry.pointer("/event/event_id")?.as_str()?.to_owned(),
                        read: entry.get("read").and_then(serde_json::Value::as_bool).unwrap_or(false),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    let next = body
        .get("next_token")
        .and_then(serde_json::Value::as_str)
        .filter(|token| !token.is_empty())
        .map(str::to_owned);
    (page, next)
}

/// Whether every notification on screen has turned up in what the homeserver
/// returned so far, read or not — at which point there is nothing left to page
/// for.
fn accounted_for(live: &[LiveNotification], server: &[ServerNotification]) -> bool {
    let seen: std::collections::HashSet<(&str, i32)> = server
        .iter()
        .map(|n| (n.room_id.as_str(), crate::notify::stable_id(&n.event_id)))
        .collect();
    live.iter().all(|n| seen.contains(&(n.room.as_str(), n.id)))
}

/// The ids of the notifications on screen whose event the homeserver reports
/// read. Matched on room *and* id, so a notification is only ever taken down
/// on the server's word about that very event. One the server never listed —
/// older than the pages read, or never counted by it at all — stays.
fn read_on_screen(live: &[LiveNotification], server: &[ServerNotification]) -> Vec<i32> {
    let read: std::collections::HashSet<(&str, i32)> = server
        .iter()
        .filter(|n| n.read)
        .map(|n| (n.room_id.as_str(), crate::notify::stable_id(&n.event_id)))
        .collect();
    live.iter()
        .filter(|n| read.contains(&(n.room.as_str(), n.id)))
        .map(|n| n.id)
        .collect()
}

// ─── Coalescing concurrent wakes ─────────────────────────────────────────────

/// Admits one push sync at a time, process-wide.
///
/// A burst of pushes — five messages arriving at once, or a distributor
/// re-delivering an unacknowledged one — must not become five concurrent syncs
/// against the homeserver. That failure mode has taken this homeserver down
/// before, and the cold path is the worst place for it: nothing else is running
/// to notice. One sync sees every event in the burst anyway, so the losers have
/// nothing to do but stand down.
#[derive(Default)]
pub struct WakeGuard(AtomicBool);

/// Proof that the holder is the one sync allowed to run. Releases on drop, so
/// an early return or a panic cannot wedge the guard shut for the rest of the
/// process's life.
pub struct WakeLease<'a>(&'a WakeGuard);

impl WakeGuard {
    pub const fn new() -> Self {
        WakeGuard(AtomicBool::new(false))
    }

    /// Take the lease, or `None` if a sync is already running.
    pub fn try_enter(&self) -> Option<WakeLease<'_>> {
        self.0
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .ok()
            .map(|_| WakeLease(self))
    }
}

impl Drop for WakeLease<'_> {
    fn drop(&mut self) {
        self.0 .0.store(false, Ordering::Release);
    }
}

// ─── Is the app already syncing? ─────────────────────────────────────────────

/// The running app, if there is one.
///
/// Push work is reached from Kotlin, not from a Tauri command, so it arrives
/// with no `AppHandle` and no way to ask what this process already has. Set once
/// during app setup; absent means no Tauri is running here — which is itself the
/// answer to the question that matters most, "could another `Client` exist?"
static APP_HANDLE: std::sync::OnceLock<tauri::AppHandle> = std::sync::OnceLock::new();

/// Publish the app handle for the push paths. Called once from app setup.
pub fn set_app_handle(app: tauri::AppHandle) {
    let _ = APP_HANDLE.set(app);
}

pub fn app_handle() -> Option<&'static tauri::AppHandle> {
    APP_HANDLE.get()
}

/// A process-wide slot for a client that must not be built twice at once.
///
/// `tokio::sync::OnceCell` was the obvious fit and the wrong one. It gives the
/// "never build twice concurrently" half, but it cannot be emptied — clearing
/// needs `&mut`, which a `static` never yields — and what goes in this slot has
/// a lifetime much shorter than the process (see `release_cold_client`).
///
/// A mutex held across the build gives the same guarantee and adds the missing
/// one. Generic only so its rules can be tested without a Matrix session:
/// the cell just clones and drops what it is handed.
struct ClientCell<T> {
    slot: tokio::sync::Mutex<Option<T>>,
}

impl<T: Clone> ClientCell<T> {
    const fn new() -> Self {
        Self { slot: tokio::sync::Mutex::const_new(None) }
    }

    /// The cached value, building it under the lock if the slot is empty.
    ///
    /// A failed build leaves the slot empty, so a wake that arrives before the
    /// session is readable does not poison every later one.
    async fn get_or_try_init<F, Fut, E>(&self, build: F) -> Result<T, E>
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = Result<T, E>>,
    {
        let mut slot = self.slot.lock().await;
        if let Some(existing) = slot.as_ref() {
            return Ok(existing.clone());
        }
        let built = build().await?;
        *slot = Some(built.clone());
        Ok(built)
    }

    /// Empty the slot, handing back whatever was in it.
    async fn release(&self) -> Option<T> {
        self.slot.lock().await.take()
    }
}

/// The one `Client` this process builds for itself, when there is no app to
/// borrow one from.
static COLD_CLIENT: ClientCell<matrix_sdk::Client> = ClientCell::new();

/// Drop the client this module built for a Tauri-less wake, if there is one.
///
/// Both reasons are about lifetime rather than memory, and neither is optional.
///
/// The `Client` owns I/O registered against the runtime it was built on — a
/// connection pool, the send-queue and lock-refresh tasks. Every JNI entry
/// point builds its own runtime and drops it when the call returns, so a client
/// cached past that point outlives its reactor: the next push would drive
/// pooled sockets bound to a dead driver and the background tasks would simply
/// be gone. So the slot is emptied before the runtime that filled it goes.
///
/// And once Tauri starts in this process the app builds its own `Client` over
/// the same store. A leftover here would make two, which means two
/// `OlmMachine`s — the documented cause of Olm-account corruption when an app
/// and an extension share a store (element-ios#3817).
pub async fn release_cold_client() {
    if COLD_CLIENT.release().await.is_some() {
        tracing::debug!("Released the wake's own Matrix client");
    }
}

/// A Matrix client for work with no `AppHandle` behind it.
///
/// Prefers the app's own client, and this is not an optimisation: two `Client`s
/// over one store means two `OlmMachine`s, which is the documented cause of
/// Olm-account corruption when an app and an extension share a store
/// (element-ios#3817). Building a fresh one is safe only in the case this
/// reaches it — no Tauri in the process, so no other client can exist.
///
/// The serialisation has to live *here* rather than at the call sites, because
/// the callers do not share a lock: `run_wake` holds `WAKE_GUARD`, but
/// `unifiedpush::register_stored_endpoint` and `unifiedpush::on_unregistered`
/// are driven straight off distributor callbacks and hold nothing. A
/// distributor that re-announces its endpoint while delivering a queued message
/// — an ordinary wake-up, not an exotic race — would otherwise have two of
/// these under construction over one store at once.
pub async fn background_client(data_dir: &std::path::Path) -> Result<matrix_sdk::Client, String> {
    use tauri::Manager;

    if let Some(app) = app_handle() {
        // Tauri has started in this process since the last wake, so anything
        // built here is now a second `Client` over one store. Drop it before
        // handing back the app's own.
        release_cold_client().await;
        let existing = app
            .try_state::<crate::matrix::client::MatrixState>()
            .and_then(|state| state.0.lock().ok().and_then(|guard| guard.clone()));
        // Deliberately not cached: the app owns this client's lifetime, and
        // holding a clone past a logout would keep a dead session alive in a
        // static for the rest of the process.
        return existing.ok_or_else(|| "The app is running but not logged in".to_string());
    }

    COLD_CLIENT
        .get_or_try_init(|| async {
            let session = crate::secrets::load_session(data_dir)?.ok_or("No stored session")?;
            let store_key =
                crate::secrets::get_store_key(data_dir)?.ok_or("No store-encryption key")?;
            let client = crate::matrix::client::build_client(
                &session.homeserver_url,
                data_dir.to_path_buf(),
                &store_key,
            )
            .await?;
            crate::matrix::client::restore_session_from_info(&client, &session)
                .await
                .map_err(|e| e.to_string())?;
            Ok::<_, String>(client)
        })
        .await
}

/// Set while the app's own sync loop is running.
///
/// Process-wide rather than Tauri-managed on purpose: the push service runs in
/// the same process as the app but has no `AppHandle` to ask, and this is the
/// one question it must be able to answer before opening a second connection to
/// the homeserver.
static WARM_SYNC_ACTIVE: AtomicBool = AtomicBool::new(false);

/// When the warm loop last completed a sync, in Unix ms. Zero means never.
///
/// A task handle existing is not the same claim as a sync happening, and on
/// Android the two come apart routinely: the process stays resident while Doze
/// freezes it and cuts its network, so the loop sits in backoff for minutes at
/// a time. Without this clock a push arriving then stands down for a loop that
/// cannot answer it — push declining to work in precisely the situation it was
/// added to fix.
static WARM_SYNC_PROGRESS_MS: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(0);

/// How stale the warm loop's last sync may be before push stops deferring to it.
///
/// Sits just under the loop's own `MAX_BACKOFF_SECS` (120 s): a loop that has
/// gone this long without a completed sync is either at the top of its backoff
/// ladder or frozen, and in both cases it is not about to deliver this event.
/// Erring long is the safer direction — the cost of waiting too eagerly is a
/// missed notification, while the cost of not waiting is a second sync against
/// a homeserver this app has overwhelmed before.
const WARM_SYNC_LIVENESS_MS: u64 = 90_000;

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Record whether the long-lived sync loop is running. Called by `start_sync`
/// and by the paths that abort it.
///
/// Starting also stamps the progress clock, so a loop that has just been spun
/// up counts as healthy through its first window rather than being written off
/// before it has had the chance to complete a sync.
pub fn set_warm_sync_active(active: bool) {
    WARM_SYNC_PROGRESS_MS.store(if active { now_ms() } else { 0 }, Ordering::Release);
    WARM_SYNC_ACTIVE.store(active, Ordering::Release);
}

/// Note that the warm loop completed a sync. Called from the loop's success arm.
pub fn note_warm_sync_progress() {
    WARM_SYNC_PROGRESS_MS.store(now_ms(), Ordering::Release);
    WARM_SYNC_COMPLETIONS.fetch_add(1, Ordering::AcqRel);
    WARM_SYNC_PROGRESSED.notify_waiters();
}

/// Whether the warm loop is both running and recently alive.
///
/// Split out as a pure function because the interesting cases — a stalled loop,
/// a clock that jumped backwards — are the ones that would otherwise need a
/// frozen phone to reproduce.
pub fn warm_sync_is_live(running: bool, last_progress_ms: u64, now_ms: u64) -> bool {
    // `saturating_sub` rather than a subtraction: `SystemTime` is not monotonic
    // and a device that corrects its clock backwards (NTP after a cold boot, a
    // timezone-confused RTC) would otherwise underflow into "wildly stale" and
    // silently stop deferring to a perfectly healthy loop.
    running && now_ms.saturating_sub(last_progress_ms) <= WARM_SYNC_LIVENESS_MS
}

/// What the app's own sync loop is doing, as far as a push is concerned.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WarmSync {
    /// No loop in this process — the push has the client to itself.
    Absent,
    /// A loop that has completed a sync recently. It will deliver this event.
    Live,
    /// A loop that exists but has not completed a sync within
    /// `WARM_SYNC_LIVENESS_MS`. It is not going to deliver this event, but it is
    /// still polling the client, so nothing else may sync alongside it.
    Stalled,
}

/// Classify the warm loop. Pure for the same reason `warm_sync_is_live` is.
pub fn classify_warm_sync(running: bool, last_progress_ms: u64, now_ms: u64) -> WarmSync {
    if !running {
        WarmSync::Absent
    } else if warm_sync_is_live(running, last_progress_ms, now_ms) {
        WarmSync::Live
    } else {
        WarmSync::Stalled
    }
}

pub fn warm_sync_state() -> WarmSync {
    classify_warm_sync(
        WARM_SYNC_ACTIVE.load(Ordering::Acquire),
        WARM_SYNC_PROGRESS_MS.load(Ordering::Acquire),
        now_ms(),
    )
}

// ─── Handing a push to the warm loop ─────────────────────────────────────────

/// Event ids the warm loop's notification handler has finished with, newest
/// last. What a [`WakePlan::HandOff`] waits to see.
///
/// Progress on the loop's clock is not the same claim: a response the server
/// composed just before the event arrived still stamps progress when it is
/// finally read. "The warm handler has processed *this event*" is the question
/// the push actually needs answered, and it is cheap to ask.
static WARM_SEEN: std::sync::Mutex<std::collections::VecDeque<String>> =
    std::sync::Mutex::new(std::collections::VecDeque::new());

/// How many recent event ids [`WARM_SEEN`] keeps. A push names one event and
/// is answered within seconds, so this only has to outlast a burst.
const WARM_SEEN_CAPACITY: usize = 128;

/// How long a push waits for the warm loop before syncing itself.
///
/// A healthy loop answers in well under a second once it can run: the push
/// means the homeserver has something, so its long-poll returns at once. Ten
/// seconds covers thawing and a reconnect after Doze. A loop still silent after
/// that is stuck — typically in a long-poll whose socket died while the process
/// was frozen, which it will not notice until its own request timeout.
pub const WARM_HANDOFF: std::time::Duration = std::time::Duration::from_secs(10);

/// Record that the warm loop has handled an event. Called by
/// `events::maybe_notify` for every message it processes, after any
/// notification has been posted — whether or not one was — and by the
/// catch-all timeline handler for every event that pipeline never sees
/// (undecryptable, redacted, polls, calls…), which the default push rules
/// still push for.
pub fn note_warm_event(event_id: &str) {
    let mut seen = WARM_SEEN.lock().unwrap_or_else(|e| e.into_inner());
    remember(&mut seen, event_id, WARM_SEEN_CAPACITY);
}

fn remember(ring: &mut std::collections::VecDeque<String>, id: &str, capacity: usize) {
    if ring.iter().any(|seen| seen == id) {
        return;
    }
    ring.push_back(id.to_owned());
    while ring.len() > capacity {
        ring.pop_front();
    }
}

/// Whether the warm loop has already handled `event_id`.
pub fn warm_has_seen(event_id: &str) -> bool {
    WARM_SEEN
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .any(|seen| seen == event_id)
}

/// Whether the warm client already holds `room_id` as an invite.
///
/// The one push the event-id ring cannot answer: an invite arrives as stripped
/// state, which carries no event id, so the id the push names is never seen.
/// The room turning up in the invited state is the same claim made another
/// way — the loop has synced the invite. A room that is joined by now reads
/// `false`, so an old invite cannot vouch for a later message in the room.
fn warm_holds_invite(room_id: &str) -> bool {
    use tauri::Manager;

    let Ok(room_id) = matrix_sdk::ruma::RoomId::parse(room_id) else {
        return false;
    };
    app_handle()
        .and_then(|app| app.try_state::<crate::matrix::client::MatrixState>())
        .and_then(|state| state.0.lock().ok().and_then(|guard| guard.clone()))
        .and_then(|client| client.get_room(&room_id))
        .is_some_and(|room| room.state() == matrix_sdk::RoomState::Invited)
}

/// Whether the warm loop has handled the push for `event_id` in `room_id`.
fn warm_has_handled(room_id: &str, event_id: &str) -> bool {
    warm_has_seen(event_id) || warm_holds_invite(room_id)
}

/// Wait up to `budget` for the warm loop to handle `event_id` in `room_id`.
///
/// `true` means the loop got there and the push has nothing left to do. The
/// caller holds a foreground service for the duration, which is the point: it
/// keeps the process thawed and on the network long enough for the loop to run.
async fn await_warm_handoff(room_id: &str, event_id: &str, budget: std::time::Duration) -> bool {
    let deadline = tokio::time::Instant::now() + budget;
    loop {
        if warm_has_handled(room_id, event_id) {
            return true;
        }
        if tokio::time::Instant::now() >= deadline {
            return false;
        }
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    }
}

/// How many syncs the warm loop has completed in this process's life.
///
/// The progress clock cannot answer "has the loop synced *since* I restarted
/// it?": starting a loop stamps it too, so that a fresh loop counts as live
/// through its first window. A counter only moves on a real completion.
static WARM_SYNC_COMPLETIONS: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(0);

/// Held by every test that bumps or counts `WARM_SYNC_COMPLETIONS` — the
/// warm-loop tests in `matrix::sync` among them — so one test's completions
/// can't satisfy another's wait.
#[cfg(test)]
pub(crate) static COMPLETION_TESTS: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Woken on every warm-loop completion, for a wake waiting on a restarted loop.
static WARM_SYNC_PROGRESSED: tokio::sync::Notify = tokio::sync::Notify::const_new();

/// Wait until the warm loop has completed more than `before` syncs.
///
/// Unbounded on purpose — the caller owns the budget, and a `timeout` around
/// this is the only sensible way to give up.
async fn warm_sync_completed_since(before: u64) {
    loop {
        // Register interest before reading the counter, so a completion landing
        // between the read and the `await` cannot be missed.
        let notified = WARM_SYNC_PROGRESSED.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if WARM_SYNC_COMPLETIONS.load(Ordering::Acquire) > before {
            return;
        }
        notified.await;
    }
}

/// How many syncs a restarted loop may complete without delivering the pushed
/// event before the wake stops waiting for it.
///
/// One is not enough. The first sync after a restart re-sends the `since` token
/// the stalled loop was last polling with, and Synapse answers a repeated
/// request from its response cache for a couple of minutes — so a long-poll
/// that completed while the process was frozen (its answer lost with the
/// socket) comes back verbatim, from before the pushed event existed. The event
/// is in the *next* sync. Ending the wake on that first completion stopped the
/// foreground service, and in Doze that cut the network before the next sync
/// could run, so the notification never came (#123).
///
/// Two is enough. A loop has at most one request in flight, so a stall leaves
/// at most one answer to replay; the sync after it asks from a token nobody has
/// asked from before, and returns at once with the pushed event if the event is
/// coming at all. More would not fit anyway: a sync with nothing new long-polls
/// for the SDK's 30 s default, past [`WAKE_BUDGET`], so a third completion
/// would only ever be reached by the budget. That same long-poll means the cap
/// only cuts the wait short when there was a stale answer to spend; without
/// one, an event the timeline never carries holds the wake to its budget.
const RESTART_SYNCS_WITHOUT_EVENT: u64 = 2;

/// Wait for a restarted warm loop to deliver: until the warm handler reports
/// the pushed event, or until the loop has completed enough syncs since
/// `before` that waiting longer would not help. Unbounded in time; the caller
/// owns the budget.
async fn await_restarted_delivery(room_id: &str, event_id: &str, before: u64) {
    let seen = async {
        while !warm_has_handled(room_id, event_id) {
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        }
    };
    tokio::select! {
        _ = seen => {}
        _ = warm_sync_completed_since(before + RESTART_SYNCS_WITHOUT_EVENT - 1) => {
            // Handlers run before the loop counts the sync, so an event that came
            // in the last sync is recorded by now even if the 200 ms poll above
            // hasn't looked yet. Only warn about one that really didn't come.
            if !warm_has_handled(room_id, event_id) {
                tracing::warn!(
                    "Restarted warm sync loop completed {RESTART_SYNCS_WITHOUT_EVENT} syncs without delivering {event_id}"
                );
            }
        }
    }
}

/// The one wake allowed to sync at a time, for the life of the process.
pub static WAKE_GUARD: WakeGuard = WakeGuard::new();

// ─── Running the wake ────────────────────────────────────────────────────────

/// Wall-clock ceiling for the whole wake, from cold client to rendered specs.
///
/// Not a race against Android: a `shortService` gets roughly three minutes
/// before `onTimeout`, so there is no cliff here to duck under. The budget is
/// about what a wake is *for*. Past twenty seconds a sync has stopped being a
/// wake-up and become a session — radio held open, battery spent — for a
/// notification whose whole value was arriving promptly. Stopping also leaves
/// the service ample headroom to post what we found, and bounds how long a
/// hung homeserver can hold the wake lease shut against the pushes behind it.
const WAKE_BUDGET: std::time::Duration = std::time::Duration::from_secs(20);

/// Most notifications one wake will post.
///
/// A wake syncs a *batch*, not the single event the push named, so a device
/// that has been off for a while can come back to a great many notifiable
/// events at once. Past a handful they stop being information and start being
/// a wall to swipe away; the room list and unread counts carry the rest.
const MAX_WAKE_NOTIFICATIONS: usize = 8;

/// Whether an event predates the user's read marker in its room.
///
/// The marker moves when the room is read on *any* device, which is what makes
/// this the right question to ask: "never delivered to this phone" and "never
/// seen by this person" are different things, and only the second one should
/// produce a notification.
///
/// No marker means no evidence either way, so the event still notifies —
/// suppressing there would silence precisely the rooms never opened.
pub fn already_seen(event_ts: u64, read_marker_ts: Option<u64>) -> bool {
    read_marker_ts.is_some_and(|marker| event_ts <= marker)
}

/// Trim a wake to [`MAX_WAKE_NOTIFICATIONS`], keeping the newest, and report
/// how many were dropped so the caller can say so rather than silently truncate.
pub fn cap_wake_notifications(
    mut specs: Vec<crate::notify::NotificationSpec>,
) -> (Vec<crate::notify::NotificationSpec>, usize) {
    if specs.len() <= MAX_WAKE_NOTIFICATIONS {
        return (specs, 0);
    }
    // Sync order is chronological, so the tail is the most recent.
    let dropped = specs.len() - MAX_WAKE_NOTIFICATIONS;
    specs.drain(..dropped);
    (specs, dropped)
}

/// How a wake's bounded sync ended.
enum WakeSyncEnd {
    /// It ran to completion.
    Completed,
    /// It returned an error.
    Failed(String),
    /// It was still going when [`WAKE_BUDGET`] ran out.
    OutOfTime,
}

/// What a wake hands back, given how its sync ended and whatever its handlers
/// collected before that.
///
/// Collected work is never thrown away, however the sync ended. matrix-sdk
/// persists the sync token *before* it dispatches handlers — `process_sync`
/// calls `receive_sync_response`, which writes the token, and only then runs
/// the handlers — so by the time a spec exists at all, the homeserver already
/// believes this device has read that far. Reporting only the error would lose
/// those notifications permanently: no later sync offers those events again,
/// and the dedupe ring has claimed them besides. A notification posted late
/// beats one that is never posted.
///
/// The error still surfaces when there is nothing to salvage. A wake that came
/// back empty because it ran out of time is a different thing from one that
/// came back empty because there was nothing worth showing, and only the first
/// is worth a line in a bug report about push that "does nothing".
fn salvage(
    end: WakeSyncEnd,
    collected: Vec<crate::notify::NotificationSpec>,
) -> Result<Vec<crate::notify::NotificationSpec>, String> {
    let (specs, dropped) = cap_wake_notifications(collected);
    if dropped > 0 {
        tracing::info!("Push wake capped at {MAX_WAKE_NOTIFICATIONS}; dropped {dropped} older");
    }

    let cut_short = match end {
        WakeSyncEnd::Completed => return Ok(specs),
        WakeSyncEnd::Failed(e) => e,
        WakeSyncEnd::OutOfTime => "Push sync exceeded its time budget".to_owned(),
    };

    if specs.is_empty() {
        return Err(cut_short);
    }
    tracing::warn!(
        "Push wake cut short ({cut_short}) but posting the {} notification(s) it had already \
         rendered: the sync token has moved past those events, so nothing else will show them",
        specs.len()
    );
    Ok(specs)
}

/// Everything the collecting event handlers need. No `AppHandle` — that is the
/// entire point of this path.
#[derive(Clone)]
struct Collector {
    config: std::sync::Arc<crate::notifications::NotificationConfig>,
    out: std::sync::Arc<std::sync::Mutex<Vec<crate::notify::NotificationSpec>>>,
    /// Read-marker timestamp per room, so a batch of events in one room costs
    /// one store lookup rather than one per event.
    read_markers:
        std::sync::Arc<tokio::sync::Mutex<std::collections::HashMap<String, Option<u64>>>>,
    /// How many events this wake dropped as already read elsewhere. Reported
    /// afterwards, so "the filter did something" is visible rather than
    /// inferred from an absence.
    suppressed: std::sync::Arc<std::sync::atomic::AtomicUsize>,
    /// Oldest and newest event timestamp this wake saw. A wake is supposed to
    /// carry what arrived since the last one; a span of days means the sync is
    /// re-delivering history, which costs the homeserver and the battery even
    /// when the read-marker filter stops it reaching the user.
    span: std::sync::Arc<std::sync::Mutex<Option<(u64, u64)>>>,
    /// Events sent before this (ms since the epoch) are replay, not news: set
    /// when the sync started over (see `matrix::sync`) to the last time this
    /// session synced, since everything before then was delivered already.
    catch_up_floor: std::sync::Arc<std::sync::atomic::AtomicU64>,
}

/// The latest of several candidate marker timestamps.
///
/// Pure so the precedence is testable without a `Room`: the receipts differ in
/// *which* are present, never in what a later timestamp means, and picking the
/// newest is right for every combination.
fn latest_marker(candidates: impl IntoIterator<Item = Option<u64>>) -> Option<u64> {
    candidates.into_iter().flatten().max()
}

impl Collector {
    /// When the user last read this room, on any device.
    ///
    /// Reads all four receipts — public and private, unthreaded and main — and
    /// takes the newest. The private one is the load-bearing half: `mark_room_read`
    /// sends `Read` only when the `send_read_receipts` preference is on, while
    /// `ReadPrivate` goes out unconditionally. Consulting the public receipt
    /// alone made this filter a permanent no-op for anyone who had turned that
    /// preference off, so a cold wake re-notified their whole synced batch —
    /// silently, since a filter that never fires looks exactly like a filter
    /// with nothing to do. `Main` is checked alongside `Unthreaded` for the same
    /// reason `rooms.rs` does it: clients disagree about which a room-level read
    /// belongs in, and missing the one in use costs the whole signal.
    async fn read_marker(&self, room: &matrix_sdk::Room) -> Option<u64> {
        use matrix_sdk::ruma::events::receipt::{ReceiptThread, ReceiptType};

        let room_id = room.room_id().to_string();
        if let Some(cached) = self.read_markers.lock().await.get(&room_id) {
            return *cached;
        }

        let mut found = Vec::with_capacity(4);
        for (receipt_type, thread) in [
            (ReceiptType::Read, ReceiptThread::Unthreaded),
            (ReceiptType::Read, ReceiptThread::Main),
            (ReceiptType::ReadPrivate, ReceiptThread::Unthreaded),
            (ReceiptType::ReadPrivate, ReceiptThread::Main),
        ] {
            found.push(
                room.load_user_receipt(receipt_type, &thread, room.own_user_id())
                    .await
                    .ok()
                    .flatten()
                    .and_then(|(_, receipt)| receipt.ts)
                    .map(|ts| u64::from(ts.0)),
            );
        }
        let marker = latest_marker(found);

        // Logged because a marker that is always absent turns this filter into a
        // permanent no-op, and a no-op filter is indistinguishable from a
        // working one whenever nothing happens to be already-read.
        tracing::debug!("Read marker for {room_id}: {marker:?}");
        self.read_markers.lock().await.insert(room_id, marker);
        marker
    }
}

/// Wake up, sync once, and render whatever the notification pipeline selects.
///
/// `data_dir` is Android's `Context.dataDir`, which is what Tauri's
/// `app_data_dir()` *and* `app_config_dir()` both resolve to there — so the
/// store, the secrets and `notifications.toml` are all under this one path.
///
/// `live` is every notification the OS is showing for this app, as Kotlin read
/// it just before the call: its id and group key. Room notifications are
/// grouped by room id; anything else (a foreground-service notice) is ignored.
/// Only the OS knows this after a cold start, and a counts push that names no
/// room has nothing else to dismiss against.
///
/// Deliberately runs a real (if bounded) sync rather than fetching the single
/// event the push named. The SDK's `Vec<Action>` extractor hands the handler the
/// server's own push-rule evaluation, which means `notify::evaluate` sees
/// *identical* inputs to the warm path — same mute rules, same highlight
/// decision, no second implementation to drift. It also picks up everything else
/// that arrived in the same window, which is why a burst coalesces cleanly.
pub async fn run_wake(
    data_dir: &std::path::Path,
    wake: &PushWake,
    live: &[LiveNotification],
) -> Result<WakeOutcome, String> {
    let config = crate::notifications::load_notification_config_from(data_dir);
    if let PushWake::Event { room_id, event_id } = wake {
        tracing::info!("Push wake for {event_id} in {room_id}");
    }
    match plan_wake(wake, config.push_enabled, warm_sync_state()) {
        WakePlan::Sync => {}
        WakePlan::HandOff { room_id, event_id } => {
            if await_warm_handoff(&room_id, &event_id, WARM_HANDOFF).await {
                tracing::info!("Push wake handed {event_id} to the warm sync loop, which handled it");
                return Ok(WakeOutcome::nothing());
            }
            // The loop claimed to be live and did not deliver. Syncing beside it
            // would put two syncs on one `Client` (#52) — and would only queue
            // behind the loop's `SYNC_TURN` anyway. Restart it instead, so the
            // event is delivered by exactly one syncer.
            tracing::warn!(
                "Warm sync loop did not handle {event_id} within {WARM_HANDOFF:?}; restarting it"
            );
            return restart_warm_sync(&room_id, &event_id).await;
        }
        WakePlan::RestartWarmSync { room_id, event_id } => {
            return restart_warm_sync(&room_id, &event_id).await;
        }
        // Answered without a client, a lease or a byte of network: the whole
        // point of recognising this push is that it costs nothing to honour.
        WakePlan::Dismiss { room_id } => {
            tracing::info!("Push wake dismissing notifications for {room_id}");
            return Ok(WakeOutcome::dismissing(room_id));
        }
        WakePlan::Reconcile => return Ok(reconcile_read_notifications(data_dir, live).await),
        WakePlan::Ignore(reason) => {
            tracing::info!("Push wake ignored: {reason:?}");
            return Ok(WakeOutcome::nothing());
        }
    }

    // Losing this race is a success, not an error: the sync that holds the
    // lease covers this event too.
    let Some(_lease) = WAKE_GUARD.try_enter() else {
        tracing::info!("Push wake coalesced into the sync already running");
        return Ok(WakeOutcome::nothing());
    };

    // The collector's output lives out here rather than inside the sync,
    // because the sync is the part that can be cancelled: `timeout` drops that
    // future whole, and everything it owned with it. Handing it an `Arc` means
    // a wake that runs out of time can still be asked what it managed to
    // render — see `salvage` for why that matters so much.
    let out: std::sync::Arc<std::sync::Mutex<Vec<crate::notify::NotificationSpec>>> =
        Default::default();

    let end = match tokio::time::timeout(
        WAKE_BUDGET,
        sync_and_collect(data_dir, config, out.clone()),
    )
    .await
    {
        Ok(Ok(())) => WakeSyncEnd::Completed,
        Ok(Err(e)) => WakeSyncEnd::Failed(e),
        Err(_) => WakeSyncEnd::OutOfTime,
    };

    // A poisoned lock means a handler panicked partway through the batch. What
    // it had already written is still there and still worth posting, so take it
    // rather than treating the panic as a reason to drop the lot.
    let collected = out.lock().unwrap_or_else(|e| e.into_inner()).clone();

    salvage(end, collected).map(WakeOutcome::posting)
}

/// Answer a push that found the warm loop stalled: restart the loop, then wait
/// (within [`WAKE_BUDGET`]) for the restarted loop to deliver the pushed event
/// (see [`await_restarted_delivery`]).
///
/// The wake never syncs itself here. The stalled loop is still polling the
/// app's `Client`, and a `sync_once` beside it is two concurrent E2EE
/// outgoing-request flushes from one device (#52). Restarting tears the stalled
/// task down and respawns it, and the respawned task cannot begin syncing until
/// the old one has been dropped (`client::take_sync_turn`), so at no point do
/// two syncs share the client. The restarted loop delivers the event through
/// the warm path's own handlers, which post the notification themselves — so
/// this wake has nothing to hand Kotlin, and says so.
///
/// Waiting matters on Android: once the push service returns, Doze is free to
/// freeze the process again, and a restarted loop that hasn't yet reached the
/// pushed event would deliver nothing. Its first completed sync is not enough
/// on its own: that can be a replay from before the event (#123).
async fn restart_warm_sync(room_id: &str, event_id: &str) -> Result<WakeOutcome, String> {
    // Serialised with every other wake: a burst of pushes restarts the loop
    // once, and the restart stamps the liveness clock, so the pushes behind it
    // see a live loop and stand down rather than restarting it again.
    let Some(_lease) = WAKE_GUARD.try_enter() else {
        tracing::info!("Push wake coalesced into the wake already running");
        return Ok(WakeOutcome::nothing());
    };
    // A wake that queued behind this guard, or waited out a handoff, may find
    // the loop has since delivered its event after all.
    if warm_has_handled(room_id, event_id) {
        tracing::info!("Warm sync loop handled the pushed event before a restart was needed");
        return Ok(WakeOutcome::nothing());
    }
    let Some(app) = app_handle() else {
        // A warm loop cannot exist without Tauri, so this is a flag that
        // outlived its app. Nothing to restart and nothing to race.
        return Err("Warm sync reported stalled but no app is running".to_owned());
    };

    tracing::warn!(
        "Push wake is restarting the warm sync loop (stalled past {WARM_SYNC_LIVENESS_MS} ms, or silent through a handoff)"
    );
    let restarted = tokio::time::timeout(WAKE_BUDGET, async {
        if !crate::matrix::client::restart_sync(app.clone()).await? {
            // Stopped between the plan and the restart — a logout, most likely.
            // Not ours to bring back.
            return Ok::<_, String>(false);
        }
        // Counted from here, not from before the restart: a thawing process
        // can let the stalled loop finish one last sync before the abort lands,
        // and that must not use up the new loop's allowance. Nothing new is
        // missed either — the new loop can't sync until the old one has dropped
        // its turn (`client::take_sync_turn`).
        let before = WARM_SYNC_COMPLETIONS.load(Ordering::Acquire);
        // Done when the warm handler reports the pushed event — not merely when
        // the new loop completes a sync, which may predate it (see
        // `RESTART_SYNCS_WITHOUT_EVENT`).
        await_restarted_delivery(room_id, event_id, before).await;
        Ok(true)
    })
    .await;

    match restarted {
        Ok(Ok(true)) => tracing::info!("Restarted warm sync loop has caught up"),
        Ok(Ok(false)) => tracing::info!("Warm sync loop was stopped before it could be restarted"),
        Ok(Err(e)) => return Err(format!("Could not restart the warm sync loop: {e}")),
        // Not an error: the loop is running and will deliver when it can. The
        // wake only stops holding the service open for it.
        Err(_) => tracing::warn!(
            "Restarted warm sync loop has not delivered within the wake budget"
        ),
    }
    Ok(WakeOutcome::nothing())
}

async fn sync_and_collect(
    data_dir: &std::path::Path,
    config: crate::notifications::NotificationConfig,
    out: std::sync::Arc<std::sync::Mutex<Vec<crate::notify::NotificationSpec>>>,
) -> Result<(), String> {
    let client = background_client(data_dir).await?;
    wake_sync(&client, config, out).await
}

/// One push wake's sync on `client`, collecting what it should notify about
/// into `out`.
async fn wake_sync(
    client: &matrix_sdk::Client,
    config: crate::notifications::NotificationConfig,
    out: std::sync::Arc<std::sync::Mutex<Vec<crate::notify::NotificationSpec>>>,
) -> Result<(), String> {
    // Only one party syncs on a client at a time. When the app's client is the
    // one handed back, a warm loop started while this wake runs waits for its
    // turn instead of flushing E2EE requests alongside it. Held until this
    // function returns — or until `WAKE_BUDGET` drops the whole future.
    let _turn = crate::matrix::client::take_sync_turn().await;

    let suppressed = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let span: std::sync::Arc<std::sync::Mutex<Option<(u64, u64)>>> = Default::default();
    let catch_up_floor = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
    // Held until this function returns, at which point the handlers come off
    // the client again — see `register_collectors`.
    let _collectors = register_collectors(
        client,
        Collector {
            config: std::sync::Arc::new(config),
            out: out.clone(),
            read_markers: Default::default(),
            suppressed: suppressed.clone(),
            span: span.clone(),
            catch_up_floor: catch_up_floor.clone(),
        },
    );

    sync_once_for_wake(client, &catch_up_floor).await?;

    if let Some((oldest, newest)) = span.lock().ok().and_then(|s| *s) {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        tracing::info!(
            "Push wake saw events spanning {}s, oldest {}s before now",
            (newest.saturating_sub(oldest)) / 1000,
            (now.saturating_sub(oldest)) / 1000,
        );
    }
    let suppressed = suppressed.load(Ordering::Relaxed);
    if suppressed > 0 {
        tracing::info!("Push wake skipped {suppressed} event(s) already read elsewhere");
    }
    let rendered = out.lock().unwrap_or_else(|e| e.into_inner()).len();
    tracing::info!("Push wake rendered {rendered} notification(s)");
    Ok(())
}

/// A push wake's one sync, by the protocol the warm loop last synced with —
/// the one whose stored position is current (see `matrix::sync`).
///
/// A Sliding Sync connection the server has forgotten gets one retry on a new
/// connection. That connection re-sends each room's latest events, and those
/// from before this session last synced were delivered then: they are marked
/// catch-up through `catch_up_floor`, or a cold process — whose dedup ring is
/// empty — would notify every unread one again. The same holds when the
/// connection was found forgotten earlier and nothing has synced since: the
/// SDK has already dropped its position, so this wake's connection is new too.
async fn sync_once_for_wake(
    client: &matrix_sdk::Client,
    catch_up_floor: &std::sync::atomic::AtomicU64,
) -> Result<(), String> {
    use crate::matrix::sync::{Purpose, SyncFailure, SyncSession};

    let protocol = crate::matrix::sync::recorded_protocol(client).await;
    if let Some(at) = crate::matrix::sync::unfinished_restart(client).await {
        tracing::info!("Push wake: starting over from a connection found expired earlier");
        catch_up_floor.fetch_max(at, Ordering::AcqRel);
    }
    for attempt in 0..2 {
        let mut session = SyncSession::open(client, &protocol, Purpose::Wake).await?;
        match session.next(app_handle()).await {
            Ok(rooms) => {
                tracing::info!("Push wake ({} sync) updated {rooms} room(s)", protocol.name());
                return Ok(());
            }
            Err(SyncFailure::Reset) if attempt == 0 => {
                tracing::info!("Push wake: the sync connection expired; opening a new one");
                // Also raises the app's own floor: its handlers see this sync
                // too, on the app's client.
                if let Some(at) = crate::matrix::sync::starting_over(client).await {
                    catch_up_floor.fetch_max(at, Ordering::AcqRel);
                }
            }
            Err(e) => return Err(format!("Push sync failed: {e}")),
        }
    }
    Err("Push sync failed: the sync connection kept expiring".to_owned())
}

/// Register the same event handlers the warm path uses, differing only in where
/// the rendered spec goes.
///
/// Returns drop guards, and they are load-bearing rather than tidy. The client
/// this registers against is not always ours to scribble on: `background_client`
/// hands back the *running app's* `Client` whenever there is one, and the cold
/// client is now reused for the life of the process. A handler left behind on
/// either would go on racing `events::maybe_notify` for `claim_notification`
/// long after this wake ended — and whenever the collector won that race the
/// user would get no notification at all, because the spec it claimed is
/// collected into a `Vec` nobody is reading any more.
#[must_use = "dropping the guards immediately unregisters the handlers"]
fn register_collectors(
    client: &matrix_sdk::Client,
    collector: Collector,
) -> Vec<matrix_sdk::event_handler::EventHandlerDropGuard> {
    use matrix_sdk::{
        event_handler::Ctx,
        ruma::events::{
            room::message::SyncRoomMessageEvent, sticker::StickerEventContent, SyncMessageLikeEvent,
        },
        Room,
    };

    client.add_event_handler_context(collector);

    let message = client.add_event_handler(
        |ev: SyncRoomMessageEvent,
         room: Room,
         Ctx(collector): Ctx<Collector>,
         push_actions: Vec<matrix_sdk::ruma::push::Action>| async move {
            let SyncRoomMessageEvent::Original(original) = ev else { return };
            let sender_id = original.sender.clone();
            let Some(event) = crate::events::convert_room_message_event(original) else { return };
            collect(&collector, &room, &sender_id, &event, &push_actions).await;
        },
    );

    let sticker = client.add_event_handler(
        |ev: SyncMessageLikeEvent<StickerEventContent>,
         room: Room,
         Ctx(collector): Ctx<Collector>,
         push_actions: Vec<matrix_sdk::ruma::push::Action>| async move {
            let SyncMessageLikeEvent::Original(original) = ev else { return };
            let sender_id = original.sender.clone();
            let event = crate::matrix::timeline::convert_sync_sticker_event(original);
            collect(&collector, &room, &sender_id, &event, &push_actions).await;
        },
    );

    vec![
        client.event_handler_drop_guard(message),
        client.event_handler_drop_guard(sticker),
    ]
}

/// The cold-path twin of `events::maybe_notify`: identical inputs into
/// `notify::evaluate`, but the spec is collected for Kotlin instead of posted
/// through Tauri.
async fn collect(
    collector: &Collector,
    room: &matrix_sdk::Room,
    sender_id: &matrix_sdk::ruma::UserId,
    event: &crate::matrix::timeline::TimelineEvent,
    push_actions: &[matrix_sdk::ruma::push::Action],
) {
    let room_id = room.room_id().to_string();
    let is_own = room.own_user_id() == sender_id;

    if let Ok(mut span) = collector.span.lock() {
        let ts = event.timestamp;
        *span = Some(match *span {
            Some((lo, hi)) => (lo.min(ts), hi.max(ts)),
            None => (ts, ts),
        });
    }

    // A wake syncs a batch, so most of what arrives may already have been read
    // on another device. Delivered-to-this-phone and seen-by-this-person are
    // different things, and only the second earns silence.
    let marker = collector.read_marker(room).await;
    if already_seen(event.timestamp, marker) {
        tracing::debug!(
            "Push wake: {} in {room_id} is already read (event ts {}, read marker {marker:?})",
            event.event_id,
            event.timestamp
        );
        collector.suppressed.fetch_add(1, Ordering::Relaxed);
        return;
    }

    let sender = if is_own {
        event.sender.clone()
    } else {
        room.get_member_no_sync(sender_id)
            .await
            .ok()
            .flatten()
            .and_then(|m| m.display_name().map(str::to_string))
            .unwrap_or_else(|| event.sender.clone())
    };

    let input = crate::notify::NotificationInput {
        room_id: room_id.clone(),
        room_name: crate::notify::resolve_room_title(room).await,
        event_id: event.event_id.clone(),
        sender,
        body: event.body.clone(),
        is_edit: event.is_edit,
        is_own,
        // No window exists on this path. Nothing is catch-up replay unless the
        // sync started over: the stored position means these events have
        // never been delivered.
        window_focused: false,
        pre_startup: event.timestamp < collector.catch_up_floor.load(Ordering::Acquire),
        push: crate::notify::PushEval::from_actions(push_actions),
    };

    let spec = match crate::notify::assess(&input, &collector.config) {
        Ok(spec) => spec,
        Err(reason) => {
            // One line per declined event: a wake's batch is small, and the
            // reason is the whole diagnosis when a push "does nothing".
            tracing::info!("Push wake: not notifying {} in {room_id}: {reason:?}", input.event_id);
            return;
        }
    };
    // Shares the warm path's dedup ring, so a push that arrives for an event the
    // app already showed before its webview died does not show it twice.
    if !crate::events::claim_notification(&spec.event_id) {
        tracing::info!("Push wake: {} was already notified in this process", spec.event_id);
        return;
    }
    if let Ok(mut out) = collector.out.lock() {
        out.push(spec);
    }
}

// ─── Self-test ───────────────────────────────────────────────────────────────

/// Render a notification from a synthetic event, touching neither the network
/// nor the session store.
///
/// A real wake needs a logged-in device, and until one exists the whole
/// render-and-post half of the cold path — spec serialisation, the JSON
/// crossing back to Kotlin, `NotificationCompat`, the channel ids, the tap
/// intent — is unexercised. This makes that half provable on its own, which
/// matters because the JNI boundary is the part with no test coverage at all.
///
/// It deliberately reads the *real* config and runs the *real* `evaluate`, so a
/// notification that fails to appear because of a disabled master switch or a
/// muted room reports that rather than looking like a broken bridge.
pub fn self_test_spec(
    data_dir: &std::path::Path,
) -> Result<crate::notify::NotificationSpec, String> {
    let config = crate::notifications::load_notification_config_from(data_dir);
    let input = crate::notify::NotificationInput {
        room_id: "!quark-self-test:localhost".to_owned(),
        room_name: "Quark self-test".to_owned(),
        event_id: "$quark-self-test".to_owned(),
        sender: "Quark".to_owned(),
        body: "Push reached this device and rendered a notification.".to_owned(),
        is_edit: false,
        is_own: false,
        window_focused: false,
        pre_startup: false,
        push: crate::notify::PushEval { notify: true, highlight: false },
    };
    crate::notify::evaluate(&input, &config).ok_or_else(|| {
        "The push bridge worked, but your notification settings suppressed the result \
         (notifications disabled, or this room muted)."
            .to_owned()
    })
}

// ─── Tests ───────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    /// Stand-in for the `Client` a real cell holds: the cell only ever clones
    /// and drops what it is given, so a `String` exercises every path.
    async fn build_ok(builds: Arc<AtomicUsize>) -> Result<String, String> {
        builds.fetch_add(1, Ordering::SeqCst);
        // Force a suspension point so a concurrent caller has somewhere to
        // interleave — without it the first build would finish before the
        // second is ever polled and the test would prove nothing.
        tokio::task::yield_now().await;
        Ok("client".to_owned())
    }

    #[tokio::test]
    async fn a_cell_builds_once_for_concurrent_callers() {
        // Two `Client`s over one store means two `OlmMachine`s, which is the
        // documented cause of Olm-account corruption (element-ios#3817). A
        // distributor re-announcing its endpoint while delivering a message is
        // an ordinary wake-up, not an exotic race.
        let cell: ClientCell<String> = ClientCell::new();
        let builds = Arc::new(AtomicUsize::new(0));

        let (a, b) = tokio::join!(
            cell.get_or_try_init(|| build_ok(builds.clone())),
            cell.get_or_try_init(|| build_ok(builds.clone())),
        );

        assert_eq!(a.unwrap(), "client");
        assert_eq!(b.unwrap(), "client");
        assert_eq!(builds.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn releasing_lets_the_next_caller_build_again() {
        // The reason `release` has to exist: the runtime a push builds its
        // client on is dropped when the call returns, so the client must not
        // outlive it. The next push builds a fresh one.
        let cell: ClientCell<String> = ClientCell::new();
        let builds = Arc::new(AtomicUsize::new(0));

        cell.get_or_try_init(|| build_ok(builds.clone())).await.unwrap();
        assert_eq!(builds.load(Ordering::SeqCst), 1);

        assert_eq!(cell.release().await, Some("client".to_owned()));

        cell.get_or_try_init(|| build_ok(builds.clone())).await.unwrap();
        assert_eq!(builds.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn a_failed_build_leaves_the_cell_empty() {
        // A wake that arrives before the session is readable must not poison
        // every later one.
        let cell: ClientCell<String> = ClientCell::new();

        let failed: Result<String, String> =
            cell.get_or_try_init(|| async { Err("No stored session".to_owned()) }).await;
        assert_eq!(failed, Err("No stored session".to_owned()));

        let builds = Arc::new(AtomicUsize::new(0));
        cell.get_or_try_init(|| build_ok(builds.clone())).await.unwrap();
        assert_eq!(builds.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn releasing_an_empty_cell_is_harmless() {
        let cell: ClientCell<String> = ClientCell::new();
        assert_eq!(cell.release().await, None);
    }

    #[test]
    fn parses_an_event_id_only_notification() {
        // Exactly what a homeserver sends for a pusher registered with
        // `format: event_id_only` — no sender, no body, no room name.
        let payload = r#"{
            "notification": {
                "event_id": "$3957tyerfgewrf384",
                "room_id": "!slw48wfj34rpdEwuS:example.com",
                "counts": { "unread": 2 },
                "devices": [{ "app_id": "tel.quark.app.android", "pushkey": "https://ntfy.sh/x" }]
            }
        }"#;
        assert_eq!(
            parse_wake(payload).expect("valid notification"),
            PushWake::Event {
                room_id: "!slw48wfj34rpdEwuS:example.com".into(),
                event_id: "$3957tyerfgewrf384".into(),
            }
        );
    }

    #[test]
    fn a_counts_only_notification_is_a_clear_not_an_event() {
        // Sent when the unread count drops (read on another device). There is
        // no event to show, and notifying would resurrect a dismissed room.
        let payload = r#"{
            "notification": {
                "counts": { "unread": 0 },
                "devices": [{ "app_id": "tel.quark.app.android", "pushkey": "https://ntfy.sh/x" }]
            }
        }"#;
        assert_eq!(
            parse_wake(payload).expect("valid notification"),
            PushWake::Clear { room_id: None, unread: Some(0) }
        );
    }

    #[test]
    fn a_room_without_an_event_is_a_clear() {
        let payload = r#"{"notification": {"room_id": "!a:x", "counts": {"unread": 0}}}"#;
        assert_eq!(
            parse_wake(payload).expect("valid notification"),
            PushWake::Clear { room_id: Some("!a:x".to_owned()), unread: Some(0) }
        );
    }

    #[test]
    fn ignores_the_extra_fields_a_full_format_push_would_carry() {
        // We never register for this format, but a pusher left over from another
        // client — or a homeserver that ignores the format — must not break us.
        let payload = r#"{
            "notification": {
                "event_id": "$abc",
                "room_id": "!a:x",
                "type": "m.room.message",
                "sender": "@alice:x",
                "room_name": "General",
                "content": { "msgtype": "m.text", "body": "secret" },
                "counts": { "unread": 1 }
            }
        }"#;
        assert_eq!(
            parse_wake(payload).expect("valid notification"),
            PushWake::Event { room_id: "!a:x".into(), event_id: "$abc".into() }
        );
    }

    #[test]
    fn rejects_a_payload_that_is_not_a_notification() {
        // Distributors deliver their own test messages through the same channel.
        assert!(parse_wake("not json").is_err());
        assert!(parse_wake(r#"{"hello": "world"}"#).is_err());
        assert!(parse_wake("").is_err());
    }

    #[test]
    fn empty_ids_are_treated_as_absent() {
        let payload = r#"{"notification": {"room_id": "", "event_id": ""}}"#;
        assert_eq!(parse_wake(payload).expect("valid notification"), PushWake::Clear { room_id: None, unread: None });
    }

    #[test]
    fn an_event_push_syncs() {
        let wake = PushWake::Event { room_id: "!a:x".into(), event_id: "$e".into() };
        assert_eq!(plan_wake(&wake, true, WarmSync::Absent), WakePlan::Sync);
    }

    #[test]
    fn a_push_arriving_after_the_user_turned_push_off_is_ignored() {
        // The pusher outlives the preference: an opt-out we could not deliver to
        // the homeserver (offline, broken session) leaves it pushing for a
        // while. Syncing here would be doing the exact work they switched off.
        let wake = PushWake::Event { room_id: "!a:x".into(), event_id: "$e".into() };
        assert_eq!(plan_wake(&wake, false, WarmSync::Absent), WakePlan::Ignore(IgnoreReason::PushDisabled));
    }

    #[test]
    fn a_push_is_handed_to_a_warm_loop_rather_than_dropped() {
        // The warm loop should deliver this event through the same pipeline,
        // and a second sync would put two on the homeserver from one device —
        // but "should" is all a liveness clock can say. A process Android has
        // frozen reads as live for the clock's whole window, and standing down
        // flat let the OS re-freeze it before the loop ever ran (#90). So the
        // push waits for the loop to show it handled *this* event.
        let wake = PushWake::Event { room_id: "!a:x".into(), event_id: "$e".into() };
        assert_eq!(plan_wake(&wake, true, WarmSync::Live), WakePlan::HandOff { room_id: "!a:x".into(), event_id: "$e".into() });
    }

    #[test]
    fn the_seen_ring_dedupes_and_forgets_the_oldest() {
        let mut ring = std::collections::VecDeque::new();
        remember(&mut ring, "$a", 2);
        remember(&mut ring, "$a", 2);
        assert_eq!(ring.len(), 1, "a repeat is not a second entry");
        remember(&mut ring, "$b", 2);
        remember(&mut ring, "$c", 2);
        assert_eq!(ring, ["$b", "$c"], "capacity evicts the oldest");
    }

    #[tokio::test]
    async fn a_handoff_returns_as_soon_as_the_warm_loop_has_the_event() {
        let id = "$handoff-seen:test";
        note_warm_event(id);
        assert!(await_warm_handoff("!a:x", id, std::time::Duration::from_millis(10)).await);
    }

    #[tokio::test]
    async fn a_handoff_notices_the_event_arriving_mid_wait() {
        let id = "$handoff-late:test";
        let waiter = tokio::spawn(async move {
            await_warm_handoff("!a:x", id, std::time::Duration::from_secs(5)).await
        });
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        note_warm_event(id);
        assert!(waiter.await.unwrap());
    }

    #[tokio::test]
    async fn a_handoff_to_a_silent_loop_gives_up_at_its_budget() {
        // Giving up is what hands the event back to the push's own sync; a
        // wait that never ended would be the old stand-down with extra steps.
        let budget = std::time::Duration::from_millis(500);
        let started = tokio::time::Instant::now();
        assert!(!await_warm_handoff("!a:x", "$handoff-never:test", budget).await);
        assert!(started.elapsed() >= budget);
    }

    #[test]
    fn the_preference_is_checked_before_the_sync_state() {
        // Both apply; the user's explicit "off" is the more informative reason
        // to report, and it holds whether or not the app happens to be running.
        let wake = PushWake::Event { room_id: "!a:x".into(), event_id: "$e".into() };
        assert_eq!(plan_wake(&wake, false, WarmSync::Live), WakePlan::Ignore(IgnoreReason::PushDisabled));
    }

    #[test]
    fn a_clear_push_with_no_room_does_not_wake_the_network() {
        // Nothing to show and nothing to dismiss against: spending a sync on it
        // would burn battery for a push whose whole meaning is "less".
        assert_eq!(
            plan_wake(&PushWake::Clear { room_id: None, unread: None }, true, WarmSync::Absent),
            WakePlan::Ignore(IgnoreReason::NothingToShow)
        );
    }

    #[test]
    fn a_clear_push_naming_a_room_dismisses_it() {
        // The counts-only push a homeserver sends when the room is read on
        // another device. It carries a room id, and taking the notifications
        // down is both the right answer and a free one — no sync involved.
        assert_eq!(
            plan_wake(&PushWake::Clear { room_id: Some("!a:x".into()), unread: None }, true, WarmSync::Absent),
            WakePlan::Dismiss { room_id: "!a:x".to_owned() }
        );
    }

    #[test]
    fn a_dismissal_still_defers_to_a_live_warm_app() {
        // Cheap enough to run unconditionally, but a warm app clears its own
        // notifications from the receipt it is about to see, and a user who
        // switched push off should not have this device acting on pushes.
        let wake = PushWake::Clear { room_id: Some("!a:x".into()), unread: None };
        assert_eq!(plan_wake(&wake, true, WarmSync::Live), WakePlan::Ignore(IgnoreReason::WarmSyncRunning));
        assert_eq!(plan_wake(&wake, false, WarmSync::Absent), WakePlan::Ignore(IgnoreReason::PushDisabled));
    }

    #[test]
    fn the_newest_read_marker_wins_whichever_receipt_carried_it() {
        // The public receipt is optional — `send_read_receipts` gates it — so a
        // filter consulting it alone silently does nothing for anyone who turned
        // that off. Any one of the four present is enough, and the newest is
        // always the right answer.
        assert_eq!(latest_marker([None, Some(10), None, Some(40)]), Some(40));
        assert_eq!(latest_marker([Some(40), Some(10)]), Some(40));
        assert_eq!(latest_marker([None, Some(7)]), Some(7));
        assert_eq!(latest_marker([None, None, None, None]), None);
    }

    #[test]
    fn a_sync_loop_that_stopped_progressing_no_longer_holds_push_off() {
        // The failure this exists to stop: an Android process kept resident but
        // frozen by Doze still owns a sync task, so the old "is there a loop?"
        // check declined every push while the loop it deferred to was stalled
        // in backoff and could not deliver anything.
        let now = 1_000_000;
        assert!(warm_sync_is_live(true, now, now), "a loop syncing right now is live");
        assert!(warm_sync_is_live(true, now - 89_000, now), "inside the window is live");
        assert!(!warm_sync_is_live(true, now - 91_000, now), "past the window is not");
        assert!(!warm_sync_is_live(false, now, now), "no loop is never live");
        // A clock corrected backwards must not read as wildly stale.
        assert!(warm_sync_is_live(true, now + 5_000, now), "a backwards clock stays live");
    }

    #[test]
    fn the_warm_loop_is_absent_live_or_stalled() {
        let now = 1_000_000;
        assert_eq!(classify_warm_sync(false, now, now), WarmSync::Absent);
        assert_eq!(classify_warm_sync(false, 0, now), WarmSync::Absent);
        assert_eq!(classify_warm_sync(true, now - 89_000, now), WarmSync::Live);
        assert_eq!(classify_warm_sync(true, now - 91_000, now), WarmSync::Stalled);
        assert_eq!(classify_warm_sync(true, now + 5_000, now), WarmSync::Live);
    }

    #[test]
    fn an_event_push_restarts_a_stalled_loop_instead_of_racing_it() {
        // #52: a wake that synced past a stalled loop ran `sync_once` on the
        // very `Client` that loop was still polling — two concurrent E2EE
        // outgoing-request flushes from one device. Standing down is no better:
        // that is push doing nothing in the situation it exists for.
        let wake = PushWake::Event { room_id: "!a:x".into(), event_id: "$e".into() };
        assert_eq!(
            plan_wake(&wake, true, WarmSync::Stalled),
            WakePlan::RestartWarmSync { room_id: "!a:x".into(), event_id: "$e".into() }
        );
    }

    #[test]
    fn a_stalled_loop_is_not_restarted_for_a_user_who_turned_push_off() {
        let wake = PushWake::Event { room_id: "!a:x".into(), event_id: "$e".into() };
        assert_eq!(
            plan_wake(&wake, false, WarmSync::Stalled),
            WakePlan::Ignore(IgnoreReason::PushDisabled)
        );
    }

    #[test]
    fn a_dismissal_does_not_restart_a_stalled_loop() {
        // Taking notifications down needs no sync, so there is nothing to race
        // and no reason to disturb the loop.
        let wake = PushWake::Clear { room_id: Some("!a:x".into()), unread: None };
        assert_eq!(
            plan_wake(&wake, true, WarmSync::Stalled),
            WakePlan::Dismiss { room_id: "!a:x".to_owned() }
        );
        let nothing = PushWake::Clear { room_id: None, unread: None };
        assert_eq!(
            plan_wake(&nothing, true, WarmSync::Stalled),
            WakePlan::Ignore(IgnoreReason::NothingToShow)
        );
    }

    use super::COMPLETION_TESTS;

    /// Let spawned waiters run, then report whether `task` has finished.
    async fn settled<T>(task: &tokio::task::JoinHandle<T>) -> bool {
        for _ in 0..5 {
            tokio::task::yield_now().await;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        task.is_finished()
    }

    #[tokio::test]
    async fn a_restarted_loop_has_not_delivered_until_it_handles_the_pushed_event() {
        // #123: the first sync after a restart can be Synapse's cached answer to
        // the stalled loop's last request, from before the pushed event existed.
        let _serial = COMPLETION_TESTS.lock().await;
        let before = WARM_SYNC_COMPLETIONS.load(Ordering::Acquire);
        let waiter = tokio::spawn(async move {
            await_restarted_delivery("!r:x", "$restart-delivery-seen", before).await
        });
        note_warm_sync_progress(); // the stale first sync
        assert!(!settled(&waiter).await, "one completion without the event is not delivery");
        note_warm_event("$restart-delivery-seen");
        tokio::time::timeout(std::time::Duration::from_secs(5), waiter)
            .await
            .expect("handling the pushed event ends the wait")
            .expect("waiter task");
    }

    #[tokio::test]
    async fn a_restarted_loop_stops_being_waited_on_after_syncs_without_the_event() {
        let _serial = COMPLETION_TESTS.lock().await;
        let before = WARM_SYNC_COMPLETIONS.load(Ordering::Acquire);
        let waiter = tokio::spawn(async move {
            await_restarted_delivery("!r:x", "$restart-delivery-never", before).await
        });
        for _ in 1..RESTART_SYNCS_WITHOUT_EVENT {
            note_warm_sync_progress();
        }
        assert!(!settled(&waiter).await, "still inside the allowance");
        note_warm_sync_progress();
        tokio::time::timeout(std::time::Duration::from_secs(5), waiter)
            .await
            .expect("the allowance running out ends the wait")
            .expect("waiter task");
    }

    #[test]
    fn a_counts_only_push_never_restarts_a_stalled_loop() {
        // A restart waits on the pushed event, so only a push that names one
        // may ask for it. A dismissal needs no sync at all.
        let wake = PushWake::Clear { room_id: Some("!a:x".into()), unread: Some(0) };
        assert!(!matches!(
            plan_wake(&wake, true, WarmSync::Stalled),
            WakePlan::RestartWarmSync { .. }
        ));
    }

    #[tokio::test]
    async fn a_wake_waiting_on_a_restarted_loop_sees_its_next_completion() {
        // The counter is process-wide and other tests may bump it, so measure
        // from wherever it stands now.
        let _serial = COMPLETION_TESTS.lock().await;
        let before = WARM_SYNC_COMPLETIONS.load(Ordering::Acquire);
        let waiter = tokio::spawn(warm_sync_completed_since(before));
        tokio::task::yield_now().await;
        note_warm_sync_progress();
        tokio::time::timeout(std::time::Duration::from_secs(5), waiter)
            .await
            .expect("a completion must wake the waiter")
            .expect("waiter task");
    }

    #[tokio::test]
    async fn a_completion_that_already_happened_is_not_waited_for() {
        // The restart can finish its first sync before the wake gets round to
        // waiting; that must not read as "never synced".
        let _serial = COMPLETION_TESTS.lock().await;
        let before = WARM_SYNC_COMPLETIONS.load(Ordering::Acquire);
        note_warm_sync_progress();
        tokio::time::timeout(
            std::time::Duration::from_secs(5),
            warm_sync_completed_since(before),
        )
        .await
        .expect("an earlier completion satisfies the wait");
    }

    #[test]
    fn the_self_test_renders_a_notification_without_a_session() {
        // The point of the self-test: prove the render-and-post half works on a
        // device that has never logged in, where a real wake declines long
        // before it would reach a notification.
        let dir = tempfile::tempdir().unwrap();
        let spec = self_test_spec(dir.path()).expect("a default config should notify");
        assert!(spec.title.contains("Quark"), "got: {}", spec.title);
        assert_eq!(spec.channel, crate::notify::CHANNEL_MESSAGES);
    }

    #[test]
    fn the_self_test_explains_a_config_that_suppresses_it() {
        // Otherwise "I ran the self-test and nothing appeared" is independently
        // consistent with a broken JNI boundary and with notifications simply
        // being switched off — and those need opposite investigations.
        let dir = tempfile::tempdir().unwrap();
        let mut config = crate::notifications::NotificationConfig::default();
        config.enabled = false;
        crate::notifications::save_notification_config_to(dir.path(), &config).unwrap();

        let err = self_test_spec(dir.path()).expect_err("a disabled config must not notify");
        assert!(err.contains("notifications"), "got: {err}");
    }

    #[test]
    fn an_event_the_user_already_read_elsewhere_is_not_notified() {
        // The whole point. A cold wake syncs a batch, not one event, so without
        // this it re-notifies everything read on another device since the app
        // last ran — the flood this filter exists to stop.
        assert!(already_seen(1_000, Some(2_000)));
        assert!(already_seen(1_000, Some(1_000)), "read marker on the event itself");
    }

    #[test]
    fn an_event_newer_than_the_read_marker_still_notifies() {
        assert!(!already_seen(2_000, Some(1_000)));
    }

    #[test]
    fn a_room_that_was_never_read_still_notifies() {
        // No marker is not evidence of having seen anything. Suppressing here
        // would silence exactly the rooms the user has never opened.
        assert!(!already_seen(1_000, None));
    }

    #[test]
    fn a_wake_keeps_the_newest_notifications_when_there_are_too_many() {
        // Sync order is chronological, so the tail is the most recent — the
        // part a person woken by their phone actually wants.
        let specs: Vec<_> = (0..MAX_WAKE_NOTIFICATIONS + 3)
            .map(|i| spec_named(&format!("$e{i}")))
            .collect();

        let (kept, dropped) = cap_wake_notifications(specs);

        assert_eq!(kept.len(), MAX_WAKE_NOTIFICATIONS);
        assert_eq!(dropped, 3);
        assert_eq!(kept.last().unwrap().event_id, format!("$e{}", MAX_WAKE_NOTIFICATIONS + 2));
    }

    #[test]
    fn a_wake_under_the_cap_is_left_alone() {
        let specs = vec![spec_named("$a"), spec_named("$b")];
        let (kept, dropped) = cap_wake_notifications(specs);
        assert_eq!(kept.len(), 2);
        assert_eq!(dropped, 0);
    }

    fn spec_named(event_id: &str) -> crate::notify::NotificationSpec {
        crate::notify::NotificationSpec {
            id: 1,
            summary_id: 2,
            title: "t".into(),
            body: "b".into(),
            channel: crate::notify::CHANNEL_MESSAGES,
            group: "!r:x".into(),
            room_id: "!r:x".into(),
            event_id: event_id.into(),
            room_name: "r".into(),
            highlight: false,
        }
    }

    #[test]
    fn only_one_wake_may_sync_at_a_time() {
        let guard = WakeGuard::new();
        let first = guard.try_enter().expect("first wake runs");
        assert!(guard.try_enter().is_none(), "a burst must coalesce, not stack");
        drop(first);
        assert!(guard.try_enter().is_some(), "the guard reopens once the sync ends");
    }

    #[test]
    fn the_guard_reopens_even_if_the_sync_panics() {
        let guard = WakeGuard::new();
        // The panic below is the point of the test, not a failure — silence the
        // default hook so it doesn't print a backtrace into a passing run.
        let hook = std::panic::take_hook();
        std::panic::set_hook(Box::new(|_| {}));
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _lease = guard.try_enter().expect("first wake runs");
            panic!("sync blew up");
        }));
        std::panic::set_hook(hook);
        assert!(result.is_err(), "the panic must actually happen");
        assert!(
            guard.try_enter().is_some(),
            "a panicking sync must not wedge push shut for the process's life"
        );
    }

    /// A push that names a room but carries no event only means "read
    /// elsewhere" when the count actually went to zero. Dismissing on a count
    /// that went *up* wipes notifications the user has never seen.
    #[test]
    fn a_counts_only_push_that_still_has_unread_messages_does_not_dismiss() {
        let payload = r#"{
            "notification": {
                "room_id": "!a:x",
                "counts": { "unread": 3 }
            }
        }"#;
        let wake = parse_wake(payload).expect("valid notification");
        assert_eq!(wake, PushWake::Clear { room_id: Some("!a:x".to_owned()), unread: Some(3) });
        assert_eq!(plan_wake(&wake, true, WarmSync::Absent), WakePlan::Ignore(IgnoreReason::StillUnread));
    }

    #[test]
    fn a_counts_only_push_that_zeroes_the_count_dismisses() {
        let payload = r#"{
            "notification": {
                "room_id": "!a:x",
                "counts": { "unread": 0 }
            }
        }"#;
        let wake = parse_wake(payload).expect("valid notification");
        assert_eq!(wake, PushWake::Clear { room_id: Some("!a:x".to_owned()), unread: Some(0) });
        assert_eq!(plan_wake(&wake, true, WarmSync::Absent), WakePlan::Dismiss { room_id: "!a:x".to_owned() });
    }

    /// Not every homeserver sends counts, and absence is not evidence the room
    /// is still unread. This is also the shape the dismissal path was verified
    /// against on-device, so it keeps working.
    #[test]
    fn a_counts_only_push_with_no_counts_at_all_still_dismisses() {
        let payload = r#"{ "notification": { "room_id": "!a:x" } }"#;
        let wake = parse_wake(payload).expect("valid notification");
        assert_eq!(wake, PushWake::Clear { room_id: Some("!a:x".to_owned()), unread: None });
        assert_eq!(plan_wake(&wake, true, WarmSync::Absent), WakePlan::Dismiss { room_id: "!a:x".to_owned() });
    }

    // ── Read elsewhere, room unknown (Synapse's badge push) ──────────────────

    /// Synapse's `_send_badge` body, as the UnifiedPush gateway forwards it.
    const SYNAPSE_BADGE_PUSH: &str = r#"{
        "notification": {
            "id": "", "type": null, "sender": "",
            "counts": { "unread": 0 },
            "devices": [{ "app_id": "tel.quark.app.android", "pushkey": "https://ntfy.sh/x" }]
        }
    }"#;

    #[test]
    fn synapse_s_badge_push_asks_which_notifications_were_read_even_at_zero() {
        // A zero can arrive late (Synapse retries it, unordered against event
        // pushes), so even "everything is read" is checked rather than trusted.
        let wake = parse_wake(SYNAPSE_BADGE_PUSH).expect("valid notification");
        assert_eq!(wake, PushWake::Clear { room_id: None, unread: Some(0) });
        assert_eq!(plan_wake(&wake, true, WarmSync::Absent), WakePlan::Reconcile);
        let wake = PushWake::Clear { room_id: None, unread: Some(3) };
        assert_eq!(plan_wake(&wake, true, WarmSync::Absent), WakePlan::Reconcile);
    }

    #[test]
    fn roomless_clears_keep_the_gates_a_room_dismissal_has() {
        for unread in [Some(0), Some(3)] {
            let wake = PushWake::Clear { room_id: None, unread };
            // A live app clears rooms from the receipts it is about to see.
            assert_eq!(
                plan_wake(&wake, true, WarmSync::Live),
                WakePlan::Ignore(IgnoreReason::WarmSyncRunning)
            );
            assert_eq!(plan_wake(&wake, false, WarmSync::Absent), WakePlan::Ignore(IgnoreReason::PushDisabled));
            // It needs no sync, so a stalled loop is no reason to restart it.
            assert_eq!(plan_wake(&wake, true, WarmSync::Stalled), WakePlan::Reconcile);
        }
    }

    fn live(id: i32, room: &str) -> LiveNotification {
        LiveNotification { id, room: room.to_owned() }
    }

    fn server(room: &str, event: &str, read: bool) -> ServerNotification {
        ServerNotification { room_id: room.to_owned(), event_id: event.to_owned(), read }
    }

    fn id_of(event: &str) -> i32 {
        crate::notify::stable_id(event)
    }

    #[test]
    fn only_room_notifications_count_as_on_screen_and_each_once() {
        let reported = [live(1, "!a:x"), live(2, "quark-push-service"), live(3, "!b:x"), live(1, "!a:x"), live(4, "")];
        assert_eq!(room_notifications(&reported), vec![live(1, "!a:x"), live(3, "!b:x")]);
    }

    #[test]
    fn a_notifications_page_yields_each_event_its_read_flag_and_the_next_token() {
        let body = serde_json::json!({
            "next_token": "4021",
            "notifications": [
                { "room_id": "!a:x", "read": true,  "ts": 2, "actions": ["notify"], "event": { "event_id": "$new", "type": "m.room.encrypted" } },
                { "room_id": "!a:x", "read": false, "ts": 1, "actions": ["notify"], "event": { "event_id": "$old" } },
                { "room_id": "!b:x", "ts": 1, "event": { "event_id": "$no_flag" } },
                { "room_id": "!c:x", "read": true, "event": {} },
                { "read": true, "event": { "event_id": "$no_room" } }
            ]
        });
        let (page, next) = parse_notifications_page(&body);
        assert_eq!(page, vec![server("!a:x", "$new", true), server("!a:x", "$old", false), server("!b:x", "$no_flag", false)]);
        assert_eq!(next.as_deref(), Some("4021"));
        // Synapse's last page: no entries, and a null token.
        let (page, next) = parse_notifications_page(&serde_json::json!({ "notifications": [], "next_token": null }));
        assert!(page.is_empty() && next.is_none());
    }

    #[test]
    fn only_notifications_the_server_reports_read_are_taken_down() {
        let on_screen = [
            live(id_of("$read"), "!a:x"),
            live(id_of("$unread"), "!a:x"),
            // The server never counted it (a mention it could not see in an
            // encrypted room), so it says nothing about it either way.
            live(id_of("$client_only"), "!a:x"),
            // Read, but the id belongs to an event in another room.
            live(id_of("$elsewhere"), "!b:x"),
        ];
        let reported = [
            server("!a:x", "$unread", false),
            server("!a:x", "$read", true),
            server("!c:x", "$elsewhere", true),
        ];
        assert_eq!(read_on_screen(&on_screen, &reported), vec![id_of("$read")]);
    }

    #[test]
    fn paging_stops_once_every_notification_on_screen_has_turned_up() {
        let on_screen = [live(id_of("$1"), "!a:x"), live(id_of("$2"), "!b:x")];
        assert!(!accounted_for(&on_screen, &[server("!a:x", "$1", true)]));
        assert!(accounted_for(&on_screen, &[server("!a:x", "$1", true), server("!b:x", "$2", false)]));
    }

    #[test]
    fn endpoints_keep_a_homeserver_path_prefix() {
        let url = client_api_url("https://example.org/matrix", "_matrix/client/v3/notifications").expect("valid");
        assert_eq!(url.as_str(), "https://example.org/matrix/_matrix/client/v3/notifications");
        let url = client_api_url("https://example.org", "_matrix/client/v3/notifications").expect("valid");
        assert_eq!(url.as_str(), "https://example.org/_matrix/client/v3/notifications");
    }

    #[tokio::test]
    async fn a_reconcile_with_nothing_on_screen_asks_nobody() {
        // No session exists in this directory, so reaching for the network
        // would surface as a logged failure; the early return means it never
        // gets that far.
        let dir = std::env::temp_dir().join(format!("quark-reconcile-{}", std::process::id()));
        let outcome = reconcile_read_notifications(&dir, &[live(7, "quark-push-service")]).await;
        assert_eq!(outcome, WakeOutcome::nothing());
    }

    #[tokio::test]
    async fn a_reconcile_that_cannot_ask_the_server_dismisses_nothing() {
        let dir = std::env::temp_dir().join(format!("quark-reconcile-nosession-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("temp dir");
        let config = crate::notifications::NotificationConfig {
            push_enabled: true,
            ..Default::default()
        };
        crate::notifications::save_notification_config_to(&dir, &config).expect("config written");

        let wake = PushWake::Clear { room_id: None, unread: Some(0) };
        // No session in `dir`: the request cannot be made, and even a count of
        // zero is then no licence to take anything down.
        let outcome = run_wake(&dir, &wake, &[live(1, "!a:x"), live(2, "!b:x")]).await.expect("not an error");
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(outcome, WakeOutcome::nothing());
    }

    /// The bug this guards. matrix-sdk persists the sync token *before* it
    /// dispatches handlers, so by the time `collect` builds a spec the token
    /// has already moved past that event. A wake that then reports only an
    /// error loses those notifications for good — no later sync will offer
    /// them again, because as far as the homeserver is concerned this device
    /// has already read that far.
    #[test]
    fn a_wake_that_runs_out_of_time_still_posts_what_it_collected() {
        let collected = vec![spec_named("$a"), spec_named("$b")];
        let specs = salvage(WakeSyncEnd::OutOfTime, collected).expect("collected work is not a failure");
        assert_eq!(specs.len(), 2);
        assert_eq!(specs[0].event_id, "$a");
    }

    #[test]
    fn a_sync_that_failed_still_posts_what_it_collected() {
        let specs = salvage(WakeSyncEnd::Failed("Push sync failed: 502".into()), vec![spec_named("$a")])
            .expect("collected work is not a failure");
        assert_eq!(specs.len(), 1);
    }

    /// With nothing collected there is nothing to salvage, and the caller
    /// still needs to hear why the wake came back empty.
    #[test]
    fn a_wake_that_runs_out_of_time_with_nothing_collected_reports_the_timeout() {
        let err = salvage(WakeSyncEnd::OutOfTime, Vec::new()).unwrap_err();
        assert!(err.contains("time budget"), "unexpected error: {err}");
    }

    #[test]
    fn a_sync_that_failed_with_nothing_collected_reports_the_failure() {
        let err = salvage(WakeSyncEnd::Failed("No stored session".into()), Vec::new()).unwrap_err();
        assert_eq!(err, "No stored session");
    }

    #[test]
    fn a_completed_sync_returns_what_it_collected() {
        let specs = salvage(WakeSyncEnd::Completed, vec![spec_named("$a")]).expect("completed");
        assert_eq!(specs.len(), 1);
    }

    #[test]
    fn a_completed_sync_that_found_nothing_is_not_an_error() {
        assert!(salvage(WakeSyncEnd::Completed, Vec::new()).expect("completed").is_empty());
    }

    /// Salvage is still a wake, and a wake posts at most
    /// `MAX_WAKE_NOTIFICATIONS`. A sync cut short after collecting a hundred
    /// events must not empty all of them onto the shade.
    #[test]
    fn salvaged_notifications_are_still_capped() {
        let collected: Vec<_> = (0..MAX_WAKE_NOTIFICATIONS + 5)
            .map(|i| spec_named(&format!("$e{i}")))
            .collect();

        let specs = salvage(WakeSyncEnd::OutOfTime, collected).expect("collected work is not a failure");

        assert_eq!(specs.len(), MAX_WAKE_NOTIFICATIONS);
        assert_eq!(specs.last().unwrap().event_id, format!("$e{}", MAX_WAKE_NOTIFICATIONS + 4));
    }

    /// A push wake's sync advances the stored token like the warm loop's, so
    /// whatever it does not do for a response, nothing ever will. The warm
    /// loop writes back the space-child removals the SDK drops (see
    /// `room_list_watch::removed_space_children`); a wake that skipped that
    /// left the removed room listed in its space.
    #[tokio::test]
    async fn a_push_wake_keeps_a_space_child_removal() {
        use crate::matrix::test_support::{joined_rooms, own_join, space_child, space_create, state_event, TestHomeserver, ME};
        use matrix_sdk::ruma::events::StateEventType;

        let hs = TestHomeserver::new().await;
        let (space, child) = ("!wake-space:example.org", "!wake-child:example.org");
        hs.sync(joined_rooms(&[(space, vec![space_create(), own_join(), space_child(child)])])).await;

        let removal = state_event("m.space.child", child, ME, serde_json::json!({}));
        let _wake = hs.mount_sync(joined_rooms(&[(space, vec![removal])])).await;
        let out = Arc::new(std::sync::Mutex::new(Vec::new()));
        wake_sync(&hs.client, crate::notifications::NotificationConfig::default(), out).await.unwrap();

        let room = hs.client.get_room(&matrix_sdk::ruma::RoomId::parse(space).unwrap()).unwrap();
        let stored = room
            .get_state_event(StateEventType::SpaceChild, child)
            .await
            .unwrap()
            .expect("the child event is stored");
        let matrix_sdk::deserialized_responses::RawAnySyncOrStrippedState::Sync(raw) = stored else {
            panic!("a joined room's state is not stripped");
        };
        let content = raw.get_field::<serde_json::Value>("content").unwrap().unwrap();
        assert_eq!(content, serde_json::json!({}), "the stored child is the removal, not the old live event");
    }

    /// A wake whose Sliding Sync connection the server forgot retries on a new
    /// one, which re-sends recent history. What it re-sends from before the
    /// session last synced was delivered then; only what came after is news.
    /// A Sliding Sync session whose stored position is a minute old, and the
    /// response a new connection gets: one message from before that sync and
    /// one from after: `$before-{tag}` and `$after-{tag}`, unique to the test,
    /// since the notification dedup ring is process-wide.
    async fn a_session_due_a_replay(tag: &str) -> (crate::matrix::test_support::TestHomeserver, serde_json::Value) {
        use crate::matrix::sync::{record_protocol, Protocol, LAST_SYNCED_KEY};
        use crate::matrix::test_support::{own_join, state_event, TestHomeserver};
        use serde_json::json;

        let hs = TestHomeserver::new().await;
        record_protocol(&hs.client, &Protocol::Sliding(matrix_sdk::sliding_sync::Version::Unstable)).await;
        let last_synced = now_ms() - 60_000;
        hs.client
            .state_store()
            .set_custom_value(LAST_SYNCED_KEY, last_synced.to_string().into_bytes())
            .await
            .unwrap();

        let them = "@them:example.org";
        let message = |id: &str, ts: u64| {
            json!({
                "type": "m.room.message", "event_id": id, "sender": them, "origin_server_ts": ts,
                "content": { "msgtype": "m.text", "body": id },
            })
        };
        let room = "!wake-reset:example.org";
        let their_join = state_event("m.room.member", them, them, json!({ "membership": "join" }));
        let replay = json!({
            "pos": "wake-reset-2",
            "lists": { crate::matrix::sync::sliding::LIST_NAME: { "count": 1 } },
            "rooms": { room: {
                "initial": true,
                "required_state": [own_join(), their_join],
                "timeline": [
                    message(&format!("$before-{tag}"), last_synced - 1_000),
                    message(&format!("$after-{tag}"), last_synced + 1_000),
                ],
                "joined_count": 2,
                "invited_count": 0,
            }},
        });
        (hs, replay)
    }

    async fn notified_by_a_wake(hs: &crate::matrix::test_support::TestHomeserver) -> Vec<String> {
        let out = Arc::new(std::sync::Mutex::new(Vec::new()));
        wake_sync(&hs.client, crate::notifications::NotificationConfig::default(), out.clone()).await.unwrap();
        let notified = out.lock().unwrap().iter().map(|spec| spec.event_id.clone()).collect();
        notified
    }

    #[tokio::test]
    async fn a_wake_that_starts_over_notifies_only_what_arrived_since_the_last_sync() {
        use crate::matrix::test_support::SLIDING_SYNC_PATH;
        use serde_json::json;
        use wiremock::matchers::{method, path};
        use wiremock::{Mock, ResponseTemplate};

        let (hs, replay) = a_session_due_a_replay("reset").await;
        Mock::given(method("POST"))
            .and(path(SLIDING_SYNC_PATH))
            .respond_with(ResponseTemplate::new(400).set_body_json(
                json!({ "errcode": "M_UNKNOWN_POS", "error": "Unknown position" }),
            ))
            .up_to_n_times(1)
            .with_priority(1)
            .mount(&hs.server)
            .await;
        let _ss = hs.mount_sliding_sync(replay).await;

        let notified = notified_by_a_wake(&hs).await;

        assert_eq!(hs.sliding_sync_requests().await.len(), 2, "one retry on a new connection");
        assert_eq!(notified, ["$after-reset"]);
    }

    /// The warm loop found the connection forgotten and the app was suspended
    /// before it could open a new one: this wake's connection is the new one,
    /// with no error to say so.
    #[tokio::test]
    async fn a_wake_after_an_unfinished_start_over_notifies_only_what_arrived_since() {
        let (hs, replay) = a_session_due_a_replay("unfinished").await;
        crate::matrix::sync::starting_over(&hs.client).await;
        let _ss = hs.mount_sliding_sync(replay).await;

        let notified = notified_by_a_wake(&hs).await;

        assert_eq!(notified, ["$after-unfinished"]);
        assert_eq!(crate::matrix::sync::unfinished_restart(&hs.client).await, None, "the start-over is done");
    }

    /// A session whose warm loop syncs with Sliding Sync must be woken on the
    /// same connection: a classic `/sync` from the long-stale classic token
    /// would replay everything since the switch.
    #[tokio::test]
    async fn a_push_wake_syncs_with_the_protocol_the_session_recorded() {
        use crate::matrix::sync::{record_protocol, Protocol};
        use crate::matrix::test_support::{own_join, sliding_rooms, TestHomeserver};

        let hs = TestHomeserver::new().await;
        record_protocol(&hs.client, &Protocol::Sliding(matrix_sdk::sliding_sync::Version::Unstable)).await;
        let room = "!wake-sliding:example.org";
        let _ss = hs.mount_sliding_sync(sliding_rooms("wake-ss-1", &[(room, vec![own_join()])], vec![])).await;

        let out = Arc::new(std::sync::Mutex::new(Vec::new()));
        wake_sync(&hs.client, crate::notifications::NotificationConfig::default(), out).await.unwrap();

        assert_eq!(hs.sliding_sync_requests().await.len(), 1);
        assert_eq!(hs.requests_to("/v3/sync").await, 0, "no classic sync");
        assert!(hs.client.get_room(&matrix_sdk::ruma::RoomId::parse(room).unwrap()).is_some());
    }
}
