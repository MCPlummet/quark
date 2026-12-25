# Quark — A CLI-Styled Matrix Client

The authoritative spec and reference for Quark: architecture, UI layout, Matrix
feature support, the vim keybinding config syntax (`quarkrc`), theming (TOML
structure), and config files. Read it before implementing a new feature.

Work — bugs, features, and release QA — is tracked in
[GitHub issues](https://github.com/mcplummet/quark/issues), not in this file.

## Overview

Quark is a keyboard-driven, CLI-aesthetic Matrix client that renders in a GUI window (not a raw terminal) to support inline images, custom emoji, and stickers. It uses vim-style navigation throughout and offers deep theme customization.

---

## Architecture

### Stack: Tauri v2 + matrix-sdk (Rust) + Web Frontend

```
┌─────────────────────────────────────┐
│        Web Frontend (TypeScript)    │
│   Monospace / terminal-styled UI    │
│   Renders HTML, images, emoji       │
├─────────────────────────────────────┤
│          Tauri v2 IPC Bridge        │
├─────────────────────────────────────┤
│         Rust Backend (Core)         │
│   matrix-sdk  ·  Vodozemac E2EE     │
│   Matrix /sync  ·  Media cache      │
└─────────────────────────────────────┘
```

**Why Tauri over Electron?** ~10x smaller binary, ~3-5x less RAM. The Rust backend uses `matrix-sdk` directly — the same SDK powering Element X — giving us best-in-class E2EE and protocol coverage without FFI wrappers.

**Why not a real TUI?** Inline custom emoji (`<img data-mx-emoticon>`) and stickers require rendering images inline with text flow. Terminal image protocols (Sixel/Kitty) can't do this reliably across terminals. The CLI aesthetic is achieved purely through CSS (monospace fonts, dark background, prompt-style input).

### Backend (Rust)

The backend handles all Matrix protocol interaction and exposes commands to the frontend via Tauri's IPC.

**Crates:**
- `matrix-sdk` — client, sync, room operations, E2EE (Vodozemac)
- `matrix-sdk-crypto` — cross-signing, key backup, device verification
- `tauri` — windowing, IPC, system tray, file dialogs
- `serde` / `serde_json` — serialization
- `tokio` — async runtime
- `directories` — XDG-compliant config/data paths

**Responsibilities:**
- Login (OIDC via MAS + legacy password fallback)
- Sync loop, room list management & subscriptions — Sliding Sync (MSC4186) where the homeserver offers it, classic v3 `/sync` otherwise (see *Core Protocol* below)
- Sending/receiving messages, reactions, edits, redactions
- E2EE: device verification (SAS emoji), key backup, cross-signing
- Media download/upload with authenticated media (MSC3916)
- Custom emoji/sticker pack resolution (MSC2545)
- Theme file loading and validation
- Local encrypted database — matrix-sdk SQLite store opened with a keyring-held passphrase; store key + session in the OS keyring (`secrets.rs`)
- HTTPS to the homeserver — matrix-sdk's HTTP client (reqwest 0.13 on rustls) verifies certificates against the OS trust store through rustls-platform-verifier on desktop and iOS. **Android is the exception:** there it trusts Mozilla's root store bundled into the binary (`webpki-root-certs`, `matrix::client::with_bundled_roots`) and nothing else, as matrix-sdk 0.9 did, so a homeserver whose chain ends at a user- or MDM-installed CA is unreachable from Android. The platform verifier works over JNI on Android and panics on its first handshake unless `rustls_platform_verifier::android::init_*` has run with the app's context and the `rustls-platform-verifier-android` AAR's classes are in the APK; Quark has neither, so moving Android onto it means adding both. Every `Client` starts from `matrix::client::client_builder` (the app's, the push wake's, the tests'), so none can miss a setting

### Frontend (TypeScript)

A single-page app styled as a terminal interface. No framework required initially — vanilla TS + a lightweight reactive layer (Preact or Solid) if needed.

**Responsibilities:**
- Rendering the message timeline (text, images, replies, threads, reactions, custom emoji, stickers)
- Vim-mode input handling and command bar
- Emoji/sticker picker (keyboard-navigable)
- Theme application from user config
- Room list, member list, space hierarchy display

### Mobile lifecycle

iOS reclaims memory by killing the WKWebView's *content* process while an app is backgrounded. The app process itself survives, so the app resumes to a live window wrapping a dead page — a blank screen that nothing but a force-quit clears (#39). Tauri ≥ 2.11 implements WebKit's `webViewWebContentProcessDidTerminate:` callback and reloads the webview in response; dropping back to a 2.10.x lock reintroduces the blank screen.

**The app must be on the UIScene lifecycle.** An app linked against the iOS 27 SDK that hasn't adopted scenes is killed by UIKit at launch — `EXC_BREAKPOINT` in `_UIApplicationEvaluateRuntimeIssueForNoSceneLifecycleAdoption`, raised while the first scene is created, before any Rust or JS runs. The check keys on the SDK the app was *built* with, so a build from Xcode 26 still launches on iOS 27 and the same source built with Xcode 27 does not. Quark adopts scenes through tao, not through its own Info.plist: tao ≥ 0.37 (first pulled in by Tauri 2.12) always implements `application:configurationForConnectingSceneSession:options:` on its app delegate and attaches the window to whichever scene connects. On tao 0.35 the delegate only did so when the Info.plist enabled multiple scenes, which ours never has. Both requirements are why `src-tauri/Cargo.toml` floors `tauri` at `2.12` rather than `2`.

Recovery is a full page reload, so it costs the user their scroll position and any unsent draft. The reloaded page re-runs the normal startup path — `restore_session` reads the session back out of the keyring and lands on the room list — and because `start_sync` aborts any running loop before spawning one, a reload can never leave two sync loops polling the homeserver.

### Push notifications

Desktop holds a live sync connection, so it never needs push. Mobile does: iOS
suspends a backgrounded app outright, and on Android the alternative — a
foreground service holding the connection open — costs battery, shows a
permanent shade entry, and loses to Doze and OEM task-killers. Quark shipped
that service as an opt-in "Background sync" until push covered Android, then
removed it (#122): push is the only way a closed app hears about a message on
either mobile platform. A `background_sync` key left in an older
`notifications.toml` is ignored on load. Push inverts
that: the homeserver POSTs to a **push gateway**, the gateway wakes the device
through the platform transport, and the device runs a bounded sync.

Two invariants shape the design.

**Nothing readable leaves the homeserver.** Every pusher registers with
`format: event_id_only` (`push.rs`), so a push carries a room id, an event id
and an unread count — no ciphertext, no sender, no room name. Turning that back
into a notification happens on-device through the existing `notify` pipeline,
which is why `notify::evaluate` is pure and transport-agnostic: the same
function serves the warm sync path and a push-woken one.

**Filtering has to be server-side.** A locally-muted room the homeserver doesn't
know about still wakes the phone for every message, only for the device to
discard it — the exact cost push exists to remove. So muting a room sets the
Matrix push rule (`commands.rs::set_room_mute`), which also syncs the mute to the
user's other clients.

**The push rule is the mute; `mute_rooms` records only the attempts that
failed.** Once the rule exists it empties `push_actions`, and `notify::evaluate`
drops anything the push rules didn't select — so the room is already silenced
without consulting the local list at all. The list earns its place on exactly one
path: `set_room_mute` is best-effort, and if the rule write fails the local entry
is what stops a mute appearing to do nothing on this device.

It holds *only* those failures. A successful mute is not recorded, and a retry
that succeeds clears the earlier failure (`commands::apply_mute_attempt`).
Recording successful mutes too is what stopped the list doing its one job: an
entry could then mean either "the write failed, silence this here" or "this
synced long ago and has since been unmuted from another client", the two are
indistinguishable, and so the two readers chose differently — `should_notify`
honoured every entry while the in-app toast ignored any entry for a room it had
cached. A room muted while the homeserver was unreachable came out silent with
the window unfocused and toasting on every message with it focused. Now an entry
means one thing, both gates honour it unconditionally, and they agree.

That narrow job has three consequences worth stating, because treating the list
as a general-purpose fallback gets each of them wrong:

- **Nothing reconciles the two.** Both are written by the same command and never
  compared afterwards, so a mute set from another client is invisible in the
  list — which is why the ruleset, not the list, is what the UI asks.
- **The list must not be read for display.** It answers "did we try to mute this
  here", not "is this room muted", and those diverge whenever the above happens.
  UI that asks the question must ask the ruleset.
- **A failed rule write cannot stay silent.** `mute_room` / `unmute_room` return
  a `MuteOutcome` (`notifications.rs`) saying whether the rule reached the
  homeserver, and the frontend surfaces the warning. Deliberately not an `Err`:
  the change *did* take effect locally, so failing the whole call would
  misreport it. The two failures carry different messages because they cost
  different things — a failed mute only wastes battery, while a failed unmute
  leaves a rule that keeps the room silent on every client while this one shows
  it as unmuted.

Unmuting must never be the half that fails. A server-side Mute rule empties
`push_actions`, and `notify::evaluate` drops anything the push rules didn't
select — so a rule left behind after the local list says "unmuted" silences the
room permanently while the UI insists otherwise. Unmuting normally needs the
room's shape (encrypted? one-to-one?) to know which default to restore, which a
room not yet synced can't supply; rather than skip the rule, that case clears the
room's user-defined rules outright so the account default applies.

Because these each have an effect outside the config file, **`set_notification_config`
only accepts the fields Settings owns** (`NotificationConfig::with_preferences`):
enabled, preview, sender. Mutes and push have
dedicated commands, and the Settings dialog builds its draft from a config it
cached when it opened — so treating that draft as authoritative would let [save]
silently undo a mute or a push opt-out taken while the dialog was open.

The transports differ, and so does what each costs to run:

| Platform | Transport | Gateway | Infrastructure |
| --- | --- | --- | --- |
| Android | UnifiedPush (ntfy, NextPush, …) | the distributor's own, found by discovery, else `matrix.gateway.unifiedpush.org` | none — the UnifiedPush gateway is a protocol translator holding no secrets, so any client may use it |
| iOS | APNs | self-hosted Sygnal at `push.quark.tel` | required — only the holder of the APNs key for `tel.quark.app` can push to it |

`push_gateway_override` in `notifications.toml` beats discovery
(`push.rs::resolve_gateway`) — the escape hatch for a distributor that
advertises no Matrix gateway. It is deliberately not editable from Settings:
pointing a device at the wrong gateway silently stops push, and nothing in the
UI could explain the failure.

`app_id` is part of the deployment contract, since Sygnal keys its config
literally by that string: `tel.quark.app.android`, and `tel.quark.app.ios.dev` /
`.ios.prod` for the two APNs environments. iOS registrations also carry a
`default_payload` with `mutable-content: 1`, without which iOS never routes the
push through the notification service extension.

Push is opt-in and off by default (`push_enabled` in `notifications.toml`),
toggled in Settings → Notifications. That section appears only where the
platform is capable *and* the build wires a transport up
(`push.rs::supports_push`). Both mobile platforms now satisfy both halves —
Android through UnifiedPush, iOS through APNs — but the claims stay separate
rather than collapsing into one const, because a capable platform whose build
supplies no pushkey would otherwise advertise a toggle that can never leave
"waiting". That is exactly what iOS was between the shared plumbing landing and
the APNs transport landing. The opt-in is enforced inside
`push::register`, not by each transport remembering to check: registration is
what hands a third-party gateway this device's address, so the gate belongs on
the handing over.

**On iOS the opt-in is the master notification switch**, not a second one.
`derivedPushEnabled` (`app/notifications.ts`) sets `push_enabled` from
`enabled` and the OS permission together, on login and on every settings save,
and the Settings toggle there reports rather than sets — a flip would be undone
by the next save. iOS has no other way to hear about a message while the app is
closed: no connection survives backgrounding. A separate opt-in
could therefore only produce the state where notifications are on and nothing
ever arrives. Android keeps its own switch, because push there needs a
third-party UnifiedPush distributor and choosing one is choosing who carries
this device's traffic. The permission is part of the condition for the same reason
registration is gated at all: a pusher for a device that cannot display
anything hands the gateway an address for nothing.

**"Enabled" and "working" are different states**, and everything between them is
software Quark doesn't control — a distributor the user installs, a gateway that
may decline, a homeserver round-trip that may fail. `PushReadiness` names the
five (`off`, `muted_account`, `no_transport`, `waiting`, `ready`) and Settings
reports them separately, because collapsing any two produces the failure push
can least afford: telling someone it works while nothing delivers it.
`no_transport` earns its own state on Android as both the likeliest cause and
the only one the user can fix — without a distributor a closed Android app
hears about nothing.

The push section shows a one-line status for the current state and, beneath
it, a hint only when there is something for the user to do (install a
distributor, or re-enable notifications at the top of the tab); other states
show no hint. Settings copy in general is user guidance, not an explanation of
how a feature works — rationale like what the gateway sees lives here (#113).

**`muted_account` is the rung that is not about this device at all.**
`.m.rule.master` is an account-wide kill switch — one override rule matching
every event and notifying on nothing — which Quark never writes and other
clients expose as "disable all notifications". While it is set the homeserver
notifies for nothing on any client, so every rung below it can be green while
not a single push is sent. That is exactly the failure this ladder exists to
refuse, and it is invisible locally, which is why readiness consults the ruleset
and not just the pusher and the transport. It is read from the SDK's cached
ruleset (`Account::push_rules`, a state-store read of the `m.push_rules`
account-data event, *not* a `GET /_matrix/client/v3/pushrules/`), so status
costs nothing and stays correct as sync carries another client's change in.

It outranks the device-level rungs, because installing a distributor fixes a
chain that will still deliver nothing; it does not outrank `off`, since a user
who never opted into push is not owed an account-wide diagnosis inside the push
section. The mute also empties `push_actions` on the warm sync path, so it
silences a desktop build — which renders no push section at all — just as
completely. Settings therefore reports it twice: as a readiness state inside the
push section, and as a notice at the top of the Notifications tab carrying the
button that clears it (`set_account_mute`, a real homeserver write with no local
cache to fall back on, so a failure is an `Err` and the notice stays). The
button is the point: the rule was written by another client, so without it the
only way out of the state Quark has just diagnosed is to go and find that
client. Note the inversion — the rule being *enabled* means notifications are
*off* — and that absence is not silence: a ruleset with no master rule is not
muted.

Per-room mute rules set on other clients are a narrower case and are handled
separately: `RoomInfo.muted` resolves each room's `RoomNotificationMode` from
the same locally-cached ruleset, so a room muted in Element shows its muted
marker in Quark's room list and the Room Info dialog offers `[unmute]` rather
than `[mute]`. That is a per-room read on the room-list refresh path, and it is
affordable because the ruleset is evaluated in memory — one store read plus an
N-room match, not N round-trips. The local `mute_rooms` list stays as the
offline fallback for a room the client store has not seen.

The ladder asks about a **registered pusher first**, ahead of the transport
probe. `transport_status` cannot distinguish a device with no distributor from
a probe that failed — the Kotlin `status` command catches its own errors and
answers with an empty list — so checking it first let a binder hiccup report a
device that was happily receiving pushes as having nothing installed. A live
pusher is positive evidence the whole chain worked, and no probe result
afterwards is better news than that.

**More than one distributor is a state, not an error.** The connector declines
to guess which installed app should carry this device's push traffic, which is
the right call and, on its own, a dead end: registration fails and readiness
sits at `waiting` with nothing the user can act on. So `PushStatus` carries the
whole `distributors` list, Settings offers it as a choice, and
`select_push_distributor` commits to one. Reporting a stall the user cannot
resolve is the failure this section exists to prevent, and it applies as much
to *too many* transports as to none.

#### Android: the cold path

A push arrives at a process that may have no Tauri in it at all, which is what
makes this more than a second sync trigger.

`PushEventService` (the connector's `PushService`; `MessagingReceiver` is
deprecated in 3.x) receives everything the distributor sends and hands messages
to `PushSyncService`, a `shortService` foreground service — a broadcast receiver
gets about ten seconds, and a cold sync that is killed partway through has spent
the battery without showing the notification it was woken for. When Android
refuses a background foreground-service start, the work runs inline on the still
alive `PushEventService` rather than being dropped. When it refuses *later* —
the start succeeded but `startForeground` did not — the service stops itself
immediately and finishes the push as an ordinary background service. Pressing on
is the one thing it must not do: a service started with `startForegroundService`
that never reaches the foreground is killed outright, so swallowing a recoverable
refusal converts it into a certain kill.

From there it crosses into Rust through `push_jni.rs`, the one place Kotlin
calls Rust without Tauri in between. It owns what Tauri would otherwise have
provided: an async runtime, a panic boundary (unwinding into the JVM is
undefined behaviour), and a logcat sink — the app's `tracing` subscriber writes
to stdout, which Android discards, and is installed by `run()`, which never
executes here. Without that sink a failing push is completely silent.

`push_wake::run_wake` then runs a **bounded sync**, not a fetch of the single
event the push named. The SDK's `Vec<Action>` extractor hands the handler the
homeserver's own push-rule evaluation, so `notify::evaluate` sees inputs
identical to the warm path — same mutes, same highlight decision, no second
decision matrix to drift — and the sync sweeps up everything else that arrived
in the same window. The rendered `NotificationSpec`s serialise back to Kotlin,
where `PushNotifier` posts them; matching the notification plugin's ids,
channels, group keys and *intent extras* is what makes a tap on one route
through the plugin's `actionPerformed` event and MainActivity's cold-start
mirror alike.

**Warm notifications on Android post through `PushNotifier` too**, called
over JNI (`push_jni::post_notifications`) rather than through
tauri-plugin-notification. `MainActivity.onCreate` hands Rust the JVM, the
application context and the `PushNotifier` class once (`nativeInstall`) —
the class resolved on a Java thread, since `FindClass` from a native thread
sees only the system class loader. The plugin could not stay, for two
reasons. Every plugin call dispatches onto the Activity, and wry `expect`s
one: a process that outlived its Activity (kept by the push service, or
just not yet reclaimed) panicked on its first notification, inside the sync
loop that raised it. And its tap intents use `FLAG_CANCEL_CURRENT`, which
kills the old PendingIntent before the replacement row is posted — the room
summary is re-posted under one id per message, so a tap in that window hit a
dead intent and closed the shade on nothing (#87). One notifier also means
one set of request codes, flags and summary rules instead of two that
drifted. Dismissal (`notify::cancel_room`) goes the same way. The plugin
remains only as a fallback for a notifier that failed to install, and for
iOS. The summary alerts with `GROUP_ALERT_CHILDREN` and only once, so its
per-message re-post does not sound on top of the message's own alert.

The foreground-service placeholder ("Checking for new messages") carries a
launch intent: it sits in the shade beside the real row on every push, and
without one a tap on it closed the shade and did nothing.

Several guards matter here, all of them against work this app has previously
overwhelmed its own homeserver with:

- **A warm app wins — while it is actually working.** `push_wake` keeps a
  process-wide flag set by `start_sync`, *and* a clock stamped every time the
  loop completes a sync. Deferring on the flag alone asked the wrong question:
  an Android process kept resident but frozen by Doze still owns a sync task, so
  every push stood down for a loop stalled at the top of its backoff ladder —
  push declining to work in precisely the situation it was added for. A loop
  that has not synced within `WARM_SYNC_LIVENESS_MS` no longer holds push off.
  The progress stamp comes from `sync_with_callback`, because `Client::sync`
  loops internally and returns only on error: its success arm is reached about
  as often as never.

  Even a loop inside that window only *probably* delivers, so an event push
  does not stand down flat: it **hands off** (`WakePlan::HandOff`), waiting up
  to `WARM_HANDOFF` (10 s) for the warm handler to report that it has processed
  that very event id (`note_warm_event`, stamped at the end of
  `events::maybe_notify` for messages and stickers, and by a catch-all
  timeline handler for everything else the push rules fire on — undecryptable
  events, redactions, polls, calls). An invite carries no event id in sync, so
  its push is answered instead by the room showing up as invited in the warm
  client. A loop that stays silent through the handoff is
  restarted, exactly like a stalled one below — never raced. Standing
  down outright lost the event in the commonest Android state of all — a
  resident process the OS has frozen. The clock was stamped just before the
  freeze and read as live; the push service stopped at once, and the process
  was re-frozen before the loop it deferred to had run (#90). The wait is what
  keeps it thawed: the service holds the foreground, which also exempts it from
  Doze's network cut, for as long as the loop needs. Counts-only pushes still
  stand down, since a warm app clears the room from the receipt itself.
- **A stalled loop is restarted, never raced.** An event push that finds the
  loop running but stalled (`WarmSync::Stalled`) does not sync beside it: the
  wake would be handed the app's own `Client`, and two syncs on one client are
  two concurrent E2EE outgoing-request flushes from one device (#52). Instead
  `client::restart_sync` aborts the loop and spawns a fresh one — on Tauri's
  runtime, since the wake's JNI runtime dies when it returns — and the wake
  waits, within its budget, until the warm handlers report the pushed event
  (two completed syncs without it, `RESTART_SYNCS_WITHOUT_EVENT`, end the wait
  early). The first completed sync is not enough: it re-sends the `since`
  token the stalled loop was polling with, and Synapse answers a repeated
  request from its response cache — the stalled loop's long-poll, completed
  while the process was frozen, from before the event existed. Ending the wake
  there stopped the foreground service, Doze cut the network, and the sync that
  carried the event never ran (#123). A loop has one request in flight, so
  there is at most one stale answer, and the sync after it carries the event
  at once if it is coming at all. Without a stale answer, the second sync is a
  30 s long-poll, so an event the timeline never carries holds the wake to its
  budget. Completions are counted from after the restart, so a last sync from
  the stalled loop can't use up the allowance. A restart never revives a loop
  that was stopped: the "is one running?" check, the abort and the spawn all
  happen under the `SyncState` lock logout also takes. Restarting stamps the
  liveness clock, so a burst restarts the loop once. A dismissal push needs no
  sync — at most a reconcile's `/notifications` lookup, below — and leaves a
  stalled loop alone.
- **One syncer per client, structurally.** `JoinHandle::abort` only requests
  cancellation, so "abort the old loop, spawn the new one" used to leave a
  window with both polling. Every syncer — the warm loop for its lifetime, a
  wake for its bounded sync — holds `client::SYNC_TURN`, so a replacement
  begins only once its predecessor has actually been dropped.
- **A burst coalesces.** `WakeGuard` admits one push sync at a time, released on
  `Drop` so a panicking sync reopens it instead of wedging push shut. Reconciles
  (below) queue on their own lock instead, one at a time: each is a few indexed
  lookups, and unlike a sync, one that started before a read cannot answer for
  it.
- **One `Client` per store.** `background_client` reuses the app's client when
  there is one; two `Client`s over one store means two `OlmMachine`s, the
  documented cause of Olm-account corruption. Where no Tauri exists the cold
  client is built once and shared, through a `ClientCell` whose real job is not
  caching but refusing to build twice at once — the wake path holds `WakeGuard`
  but the distributor callbacks (`register_stored_endpoint`, `on_unregistered`)
  hold nothing, and an endpoint re-announced alongside a queued message is an
  ordinary wake-up, not an exotic race. A mutex rather than a `OnceCell`,
  because the slot also has to be *emptied*, and a `OnceCell` in a `static`
  never can be. The client owns I/O registered against the runtime each JNI
  entry point builds and drops per call, so one cached past that point would
  leave the next push driving a dead reactor; and once Tauri starts in the same
  process the app builds its own client over the same store, which is the
  two-`OlmMachine` hazard again. So it is released before a runtime goes, and
  when the app takes over.
- **Collectors come off the client again.** The cold path registers the warm
  path's own event handlers, and both clients it may register them against
  outlive the wake. A leaked handler goes on racing `events::maybe_notify` for
  `claim_notification`, and each race it wins is a notification the user never
  sees — the spec is claimed into a `Vec` nobody reads. Hence drop guards.
- **A cut-short wake still posts what it rendered.** The 20 s `WAKE_BUDGET` and
  a failing sync both used to return an error and drop everything the handlers
  had already collected. That loses those notifications permanently, not
  temporarily: matrix-sdk persists the sync token *before* it dispatches
  handlers, so by the time a spec exists the homeserver already counts this
  device as having read that far, and no later sync offers the event again. The
  collector's output therefore lives in `run_wake`, outside the future
  `timeout` can cancel, and `salvage` posts whatever is in it — still capped —
  whenever the sync ends early with something to show. The error survives only
  when there is nothing to salvage, because "empty because it timed out" and
  "empty because nothing was worth showing" are different bug reports.

**A wake can also subtract.** A counts-only push carries no event, and it is
what a homeserver sends when something was read on another device. When it
names a room, that is answered with a dismissal — `WakeOutcome.dismiss`,
honoured by `PushNotifier.cancelRoom` — without a client, a lease or a byte of
network. The
alternative is notifications the user already dealt with elsewhere sitting in
the shade until they next open the app.

"Read elsewhere" is a claim, though, and `counts.unread` is what backs it. A
counts push whose count went *up* is a badge update, not a room the user has
dealt with, and dismissing on it would clear notifications they have never seen
— so only a count that is absent or zero dismisses (`IgnoreReason::StillUnread`
covers the rest). Absent still dismisses because not every homeserver sends
counts, and silence is not evidence the room is still waiting.

**When the push names no room.** Synapse's read-receipt push carries no room:
`_send_badge` sends `{"id": "", "type": null, "counts": {"unread": N}}`, where
N is the account-wide total, and the UnifiedPush gateway forwards it unchanged.
It says only that something was read somewhere, so it is checked against the
homeserver, event by event (`WakePlan::Reconcile`):

- Kotlin passes the message notifications on screen, each as its id and room
  (`PushNotifier.liveNotifications`), into `nativeHandlePush`. A message
  notification's id is `notify::stable_id` of its event id, so the event
  behind each one can be recognised.
- Rust asks `GET /notifications` for the notifications the homeserver
  generated, newest first, each with a `read` flag: whether the user's read
  receipt in that room has passed the event. It pages 100 at a time until
  every notification on screen has turned up, up to 300.
- The notifications on screen whose event is listed as read are dismissed by
  id (`WakeOutcome.dismiss_ids`, honoured by `PushNotifier.cancelNotifications`,
  which also takes down a room summary left with no messages under it).
  Everything else stays: an event older than the pages read, a failed request,
  or the 20-second budget running out.
- The count is not trusted, even at zero. Synapse computes it in the background
  and sends it unordered against event pushes, and retries a failed push, so a
  zero can land after a newer message was posted.
- No count at all is still ignored (`IgnoreReason::NothingToShow`).

Why `/notifications` and not a filtered `/sync` of the rooms on screen:

- **It answers per event.** In an encrypted room set to mentions-only, the
  server cannot see a mention, so it counts nothing and pushes nothing, while
  Quark, which decrypts, shows it. The room's count is zero, but that event is
  not in `/notifications` at all, so it stays up.
- **It isn't cached.** Synapse caches `/sync` responses for two minutes, keyed
  on the request, and a reconcile's request repeats exactly.
- **It's cheap.** An initial `/sync` does work for every joined room however
  tightly it is filtered; this is an indexed read of the user's push actions.

The request goes straight to the homeserver with the stored session, with no
`Client` and no store, so it can't race the app starting.

One known gap: Synapse decides `read` against one read receipt per room and
does not tell threads apart. If the user has read a thread past a main-timeline
message without reading that message, Synapse can report the message as read,
and it goes. Reading a thread usually means the room was open, so this is rare.

A live app still stands down for these pushes, because its receipt handler
clears rooms itself.

Notification dismissal asks Android for the live set rather than the in-process
registry, which only knows what *this* process posted — after a cold push it is
empty while the shade is not. The room id doubles as the notification group key
(`notify.rs`), which is what makes a dismissal addressable at all.

Gateway discovery probes the endpoint's **origin** (`unifiedpush.rs`): the path
and query identify this device's mailbox, not the server's capabilities. A
refusal (401/403/404/405/406) is trustworthy and falls back to the public
gateway, which is how a plain ntfy.sh user gets working push with no setup. A
5xx or a dead socket is *not* a refusal, and keeps the user's own host — the two
mistakes are not symmetric. Falling back would route their room and event ids
through a third party silently and durably, since the choice is persisted;
keeping their host risks an outage they can see in Settings and fix.

**Already-read is asked of the read markers, and of all four of them.** A wake
syncs a batch, so most of what it sees may already have been read elsewhere;
`already_seen` drops those. The signal has to come from the *private* receipt as
much as the public one: `mark_room_read` sends `m.read` only when the
`send_read_receipts` preference is on, while `m.read.private` always goes out.
Consulting the public receipt alone made the filter a permanent no-op for
everyone who had turned that preference off — silently, because a filter that
never fires is indistinguishable from one with nothing to do. Both receipt types
are read, unthreaded and main, and the newest wins.

#### iOS: the notification service extension

iOS has no cold path in the Android sense, because there is nothing to wake: the
app is suspended or gone, and it does not get to run. What runs instead is a
**notification service extension** (`gen/apple/QuarkNSE`), a second process iOS
launches for each push carrying `mutable-content: 1`, with roughly 30 seconds
and 24 MB to rewrite the notification before it is shown. Without that flag —
emitted in the pusher's `default_payload` by `push::apns_default_payload` — the
extension is never consulted and the user sees the `loc-key` placeholder.

Nothing registers for remote notifications at launch. `main.mm` installs the
delegate callbacks and stops there; asking APNs for a token is a call Rust makes
(`apns::request_device_token`, handed in as a function pointer like the rest of
the ObjC side) once push is actually enabled, so an install that never opts in
never mints a token or hands the gateway an address. The notification
*permission* is likewise the frontend's to request, after login where the prompt
follows something the user just did — the launch-time ask arrived in front of
the login screen and pre-empted it. A token without permission is harmless: it
arrives, and nothing is displayed until they agree.

`is_permission_granted` answers `null` for two unrelated states — never asked
(`PermissionState::Prompt`) and unanswerable (desktop, mock mode, a build
without the plugin) — so `app/notifications.ts` keeps them apart as `prompt` and
`unavailable`. Reading the first as the second means a fresh install is never
prompted and, because push follows the permission on iOS, never registers a
pusher either.

The homeserver POSTs to our own Sygnal at `push.quark.tel`, which signs for APNs;
`apns.rs` is the transport module, and unlike `unifiedpush.rs` it discovers
nothing. The OS is the transport and the only gateway that can sign for
`tel.quark.app` is the one holding the APNs key, so both are constants. The
pushkey is the device token base64-encoded, because Sygnal's
`convert_device_token_to_hex` default makes it base64-*decode* what it is given;
hex registers cleanly and never delivers. `app_id` selects sandbox or production
(`tel.quark.app.ios.dev` / `.prod`) and must agree with the `aps-environment`
entitlement the app was signed with — a mismatch fails silently at APNs,
visible only in Sygnal's logs. So it is not chosen by a second switch that
could disagree: `apns::detect_sandbox` reads the entitlement back out of the
bundle's embedded provisioning profile at runtime, making registration follow
the signature whatever the build flags were (`debug_assertions` was the old
proxy, and a release-profile build signed for development registered `.prod`
against a sandbox token). An absent profile is the App Store's doing and means
production; the simulator, which has tokens but no profile, is pinned sandbox
at compile time; only an unreadable profile falls back to the compile-time
guess.

**Tauri owns the app delegate**, so there is no compile-time place to put the
remote-notification callbacks: `main.mm` adds them at runtime to whichever class
wry instantiated, then re-assigns the delegate to itself so UIKit re-reads which
methods exist. A token that arrives before Tauri's `setup()` has resolved a
config dir is parked in `apns.rs` and drained by `settle_pending_pushers`; APNs
does not re-issue on request, so without that the ordering would leave push dead
until the next launch.

**The extension is Swift only** — no Rust, no matrix-sdk, and so no decryption.
It resolves the room id and event id the pusher sends with one authenticated
`/context` request and renders as a **communication notification**: it donates
an `INSendMessageIntent` and rewrites the content from it, which is the only
API iOS offers for putting a real avatar and a native sender/group header on a
notification. DMs — recognisable as rooms with no `m.room.name` — wear the
sender's avatar and title as just the sender; named rooms wear the room's
avatar, each falling back to the other. This needs the Communication
Notifications entitlement and `NSUserActivityTypes` naming `INSendMessageIntent`
— both on the *app*, not the extension: iOS validates the styled rendering
against the host app's entitlements even though the extension donates the
intent, and a profile for the extension's App ID refuses the key outright. When
any of that is missing, iOS declines the intent and the plain title/body
rendering — the same shape as `notifications::format_notification` — still
stands. With `show_sender` off the intent is skipped outright: it exists
to display exactly what that flag hides. `threadIdentifier` is set to the room
id the moment it is known, before any fetch, so even a notification whose
resolution failed stacks with its room. Encrypted rooms render a fixed string;
decryption needs a crypto store the extension can open, which is a later phase.

**Read-state hygiene reaches pushed notifications.** The receipt handler in
`events.rs` already dismissed a room's notifications on any of the own user's
read receipts, from any device — but on iOS `notify::cancel_room` could only
remove what this process posted through the plugin, and a pushed notification's
identifier is assigned by the system in a process that was never ours. The one
handle the app has on those is the `threadIdentifier` the NSE stamps, so
`main.mm` supplies a cleaner that removes delivered notifications by thread id
and `cancel_room` calls both removals; the two sets are disjoint. Read a room
on the device and its stack clears immediately; read it elsewhere and the stack
clears when the receipt reaches this device's sync — on launch or resume for a
suspended app, unless the gateway runs the counts-push patch below.

**Read elsewhere while locked (#58).** Signal pushes read-syncs as alerts that
wake the extension, and Quark does the same with a Sygnal patch,
`contrib/sygnal/counts-push-as-alert.patch`. It adds a per-app
`counts_push_as_alert: true` option. With it, the counts-only push Synapse sends
when a read receipt moves the badge goes out as a `mutable-content` alert
carrying `unread_count` and the badge, with no sound. Without it, Sygnal sends
`{"aps": {"badge": N}}`, which runs no code. Apps that don't opt in are
unaffected, and so are pushers that aren't `event_id_only`.

That push **names no room**. Synapse's `_send_badge` body is
`{"id": "", "type": null, "counts": {"unread": N}}`, and N is the account-wide
total, so it says only that something was read somewhere. The extension
(`CountsPush`) treats a push with `unread_count` and no `event_id` as a counts
push and checks it with the homeserver, event by event:

- It lists the delivered notifications whose `threadIdentifier` is a room id
  and whose event it can tell: `event_id` in `userInfo` for a pushed one, in
  the notification plugin's `__EXTRA__` for one the app posted.
- It asks `GET /notifications` for the notifications the homeserver generated,
  newest first, each with `read`: whether the user's read receipt in that room
  has passed the event. It pages 100 at a time until every event on screen has
  turned up, up to 300.
- It removes the notifications whose event is listed as read. Everything else
  stays: an event older than the pages read, no credentials, or a failed
  request.
- The count is not trusted, even at zero. Synapse computes it in the background
  and sends it unordered against event pushes, and a failed push is retried, so
  a zero can land after a newer message was shown.

Why `/notifications` and not a filtered `/sync` of the rooms on screen:

- **It answers per event.** In an encrypted room set to mentions-only, the
  server cannot see a mention, so the room's count is zero while the app,
  which decrypts, shows it. That event is not in `/notifications` at all, so it
  stays up.
- **It isn't cached.** Synapse caches `/sync` responses for two minutes, keyed
  on the request, and the request repeats exactly.
- **It's cheap.** An initial `/sync` does work for every joined room however
  tightly it is filtered; this is an indexed read of the user's push actions.

One known gap: Synapse decides `read` against one read receipt per room and
does not tell threads apart. If the user has read a thread past a main-timeline
message without reading that message, Synapse can report the message as read,
and it goes. Reading a thread usually means the room was open, so this is rare.

What it hands back has no title, body or sound, and carries the count as the
badge: this push replaced the badge-only one, which is the only thing that set
the app's badge. iOS displays nothing for it **only** if the extension holds
the `com.apple.developer.usernotifications.filtering` entitlement, which Apple
grants on request, and the push is sent with `apns-push-type: alert`. Signal
and Element X hold it. Quark does not yet, and without it iOS shows the push's
own "Notification" placeholder for every read on another device. So the path
stays dormant until three things are true: the entitlement is granted and in
`QuarkNSE.entitlements`, every iOS install is on 0.25.0 or later (an older
extension shows this push as a stray notification that never clears), and the
gateway runs the patch with the option and `push_type: alert` set (see
`contrib/sygnal/README.md`).

**Taps route through Android's pipeline.** tauri-plugin-notification owns the
`UNUserNotificationCenter` delegate, and its `didReceive` deliberately ignores
push-triggered responses — so `main.mm` hooks that method and takes exactly the
case the plugin declines, the two partitioning on the same trigger check. The
tap is written as the same `PendingNotificationAction` file MainActivity
mirrors on Android, an event nudges a live webview to consume it immediately,
and the boot-time replay covers the cold start — one dispatch path
(`routeNotificationAction`) for both platforms, warm or cold. The extension
stamps `categoryIdentifier = quark_message` on what it renders, which is what
puts the Reply and Mark-as-read actions registered there on a *pushed*
notification; an aps payload names no category, and the app's registration
alone is not enough.

The displaced implementation is parked on the hooked class under a private
selector, not in a global. The delegate property is weak, so more than one
class is reachable over a session — a deallocated plugin manager leaves the
slot empty, the next foreground hooks `main.mm`'s own fallback delegate, and a
later plugin re-registration hooks a third — and a single saved pointer would
have the earlier ones calling a later class's original with a mismatched
`self`. Taking the selector over with `class_addMethod` rather than
`method_setImplementation` matters for the same reason in the other direction:
where the implementation is inherited, replacing it would rewrite the
superclass's method for every subclass of it.

Two things cross into it, and both go through the **app group**
(`group.tel.quark.app`), because an extension cannot read the app's keychain —
the `keyring` crate cannot set a keychain access group. `secrets.rs` writes the
homeserver and access token, marked
`NSFileProtectionCompleteUntilFirstUserAuthentication`: the default class would
make the file unreadable while the device is locked, which is precisely when
pushes arrive, so the bug would pass every hand test. It writes the
`show_body` / `show_sender` flags separately and *unprotected*, because the
failure mode of an unreadable flags file has to be showing less rather than
more. Logout deletes the credentials — a token in a shared container outlives
the session otherwise — and keeps the flags, which are a preference.

The app's own Keychain items (session + store key) need the same treatment for
the same reason. `remote-notification` lets iOS launch the *app* in the
background, and a relaunch after a memory kill does too — on a locked phone,
the webview runs the normal startup restore. The `keyring` crate writes with
the Keychain default, `kSecAttrAccessibleWhenUnlocked`, so that restore got
`errSecInteractionNotAllowed`, came back `Unavailable`, and the user unlocked
their phone to a login screen only a relaunch would clear. Two layers fix it:

- `ios_keychain.rs` writes both items with `kSecAttrAccessibleAfterFirstUnlock`
  (not `…ThisDeviceOnly`, which would drop the login on a backup restore), and
  every successful read migrates an item an older build wrote, with one atomic
  `SecItemUpdate` of its accessibility. Reads and deletes still use `keyring`.
- Before the first unlock after a reboot nothing is readable whatever the
  class, so on iOS `Unavailable` keeps a retry going (`src/app/restore_retry.ts`)
  instead of telling the user to restart. `main.mm` calls
  `quark_protected_data_available` on `UIApplicationProtectedDataDidBecomeAvailable`
  and on becoming active, which emits `quark://protected-data/available`;
  `visibilitychange` to visible is the fallback. Both are subscribed before the
  startup restore runs, so an unlock that lands while it is still in flight (iOS
  can suspend the webview between the failed read and its answer) queues a
  retry instead of being lost. The retry stops on any answer but "still
  locked", or once the user signs in by hand. `Unavailable` never wipes local
  state, so retrying is always safe.
- A manual login runs with the retry held off (`SessionRestore.hold`): an
  attempt already in flight finishes first, and none starts until the login
  settles. Login wipes local state before it saves the new session, so a
  restore beside it could clear the new store, delete the new session as
  `Invalid`, or build a second client over it.
- Only iOS retries. Android's secrets are app-private files that never lock, so
  `Unavailable` there is an I/O failure; a desktop keyring is unlocked by the
  user with no signal to Quark, and on Linux each read of a locked collection
  reopens the unlock prompt. Both keep the "restart Quark" guidance.
- Only a storage failure is `Unavailable`. A value that was read but is
  unusable — not UTF-8, or not a session's JSON (`secrets::ReadError::Corrupt`)
  — is `Invalid`: no retry would read it differently.
- A session and key that read fine but whose SQLite store won't open are
  `StoreUnavailable`, which wipes nothing either (`open_stored_session`). Since
  matrix-sdk 0.20, `ClientBuilder::build` opens the stores and runs their
  schema migrations (0.9 → 0.20 on the first launch after the upgrade), so a
  failed migration, a SQLCipher, lock or I/O error, or a store key that doesn't
  decrypt the store all fail there, and none of them says the data is bad.
  Restoring the session onto the built client is sorted the same way, except
  that a crypto store holding a different user's or device's Olm account
  (`CryptoStoreError::MismatchedAccount`) is `Invalid`: the SDK will never open
  it for this session. The login screen says nothing was deleted and that
  signing in replaces the data; there is no automatic retry, on iOS included.
- The SDK opens its four stores together, so one store failing stops all of
  them. One 0.9 store fails every time: an event cache below version 6 that
  holds an event twice in a room, which 0.9 allowed and 0.20's migration to
  version 5 (a unique index on `events (event_id, room_id)`) rejects.
  `build_client` deletes any event cache below version 6 before the SDK opens
  it (`discard_event_cache_the_upgrade_empties`). That loses nothing the
  upgrade keeps: migrations 6, 10 and 11 drop or empty every table such a
  cache holds, including the media cache 0.9 kept there.

What the extension cannot do is decline to show a notification. The only
mechanism that can suppress a pushed notification is a server-side push rule
that stops the homeserver sending it — which is what room mutes already use, and
why anything meant to silence a room has to reach the ruleset rather than a
local config the extension never reads.

#### The pusher ledger

`push.json` stores the transport address separately from the registered pusher.
`last.pushkey` is what the homeserver was told; `endpoint` is what the platform
handed us. They diverge whenever registration hasn't caught up — an endpoint
rotated while the app wasn't running — and writing the address down on arrival
is what lets registration happen at the next login instead of dying with the
process that heard about it. Switching push **off** forgets the address rather
than waiting to be told: the opt-out ends by removing the saved distributor, so
the `onUnregistered` callback that would have done it has no route home. A stale
endpoint is worse than none — `should_request_endpoint` reads it as "already
have one" and no later login ever asks the transport again.

**A pusher can outlive everything that knows about it.** It is server-side
state created by an access token, and once no local record names it, nothing can
delete it — the homeserver goes on waking a dead endpoint forever. So
`push.json` is not treated as a mirror of the homeserver but as a ledger of what
is owed:

- Registrations are keyed by `(user_id, app_id, pushkey)`. Only the account that
  created a pusher can replace or delete it, and one install can serve several
  accounts offering the *same* transport address — so without the user id a
  re-login or account switch reads its own address as already registered and
  never registers at all.
- An address is written down as a **pending delete before** the round-trip that
  creates it, and promoted to `last` only once the homeserver acknowledges. The
  window where a pusher exists that nothing remembers is what makes one
  undeletable, and a timeout cannot say which side of it we are on. Deleting a
  pusher that was never created is a no-op, so owing the delete is safe both ways.
- Deletes that can't be performed — offline, or push switched off while logged
  out — stay on the pending list rather than being dropped, and are paid off by
  `retry_pending_deletes` at the next login. Dropping them leaves a gateway
  holding a live address for a user who opted out, with nothing in the UI left to
  act on.
- `logout` unregisters *before* revoking the token, since afterwards there is
  nothing to delete with. `clear_session` can't, so it forgets the records
  instead: they went with the token, and keeping them would convince the next
  login it was already registered.
- Writes are atomic (temp file + rename) and an unreadable `push.json` is moved
  to `push.json.corrupt` rather than overwritten — it may be the only surviving
  record of a live pusher.

A distributor re-announcing the endpoint it already gave us is free only when
a pusher points at it (`push::is_registered_at`). The address is stored before
registration is attempted, so a first attempt that failed leaves it stored
and unregistered; treating that re-announcement as "nothing new" left push
dead until the next app launch, which for a user who only meets the app
through its notifications may never come.

Reads never mint state: `get_push_status` uses `load_push_state`, so opening
Settings on desktop doesn't create a `push.json` for a platform that can never
use one.

### Mobile touch behaviour

**Nothing the user composes on pans the viewport.** With the keyboard up, iOS keeps the layout viewport at full height and lets the visual viewport be panned within it, so any drag the page doesn't consume pans the shell — including drags on a compose bar, which has nothing of its own to scroll (#33). `touch-action` handles the leaves it can, but it cannot express the rule for a region: it intersects down the tree, so `none` on `.input-bar` or the compose box would take the text field's own `pan-y` with it. `guardViewportPan` (`src/app/mobile.ts`) is the enforcement — a non-passive `touchmove` listener on a container that swallows every drag except the one element with something of its own to scroll. Two surfaces carry one, because each is a container the other doesn't reach into:

| Surface | Guarded element | Let through |
| --- | --- | --- |
| Main composer | `.input-bar-wrap` (`Input`) | `.input-bar__field` — it scrolls past six lines — and `.attach-tray__items`, the staged-attachments row, which scrolls sideways |
| Autocomplete popover | `.shortcode-preview` (`ShortcodePreview` / `MentionPreview`, mounted on `.content-area`, so outside the wrap) | itself, but only while the list actually overflows |

Adding chrome inside one of those containers needs no new `touch-action` rule. Adding a *new* compose surface does need its own guard. (The thread panel has no compose row of its own — an open thread sends through the main composer — so it needs none.) The guard is attached only while mobile mode is on, so desktop never pays for a blocking touch path, and it stands down while the page is pinch-zoomed, where panning is how the user reaches the rest of the shell.

**Overlays follow the pan.** The shell compensates for the pan with a transform on `#app` (`--viewport-pan`, published by `mobile.ts`). Overlays mount on `<body>` so nothing can clip them, which puts them outside that element — so they mount through `mountOverlay` (`src/ui/overlay.ts`), which tags them with `.quark-overlay` and earns them the same offset. Without it the two shear apart as the pan grows: toasts land off-screen and the emoji picker floats away from the compose bar it is anchored to. The offset uses the individual `translate` property, not `transform`, so it composes with the `translate(-50%, -50%)` that dialogs centre themselves with. The shell and the overlay layer therefore share a coordinate space that client rects do not: an overlay placed off an anchor's `getBoundingClientRect()` must subtract `viewportPan()`, or it lands a pan below its anchor.

**Toasts are one at a time and sit above the compose bar** (#126). A stack of them used to cover the compose field on mobile and, given a burst of messages, the whole window. `showToast` (`src/ui/NotificationToast.ts`) now replaces whatever toast is showing. Incoming-message toasts pass `{ group: "message" }`: they replace one another in place with a running "(+N more)" count, and never displace a status toast (an error, a "saved") — those answer something the user just did, while a message is already carried by the room list's unread badge. Among status toasts, an `info` never displaces a visible error, so a passing notice cannot wipe a failure before it is read. `showToast` returns a dismiss for that toast alone (the save flow uses it to clear its "Saving…" on cancel). The container is parked just above the highest visible `.input-bar-wrap` not drawn over by something else (the mobile drawer) via `--toast-bottom` (recomputed on show and on window/visual-viewport resize, pan subtracted as above); with no compose bar on screen it falls back to the bottom-right inset.

**Pinch-zoom is off, but the layout is still zoom-aware.** The viewport meta (`user-scalable=no`, `maximum-scale=1`) disables page zoom — on iOS the meta is the only mechanism, since WebKit does not let `touch-action` suppress its page-level pinch; a body-level `touch-action: pan-x pan-y` covers engines that do honor it. Zoom can still happen regardless: Android's "force enable zoom" accessibility setting overrides the meta, and a ≤768px desktop window can be trackpad-pinched. A pinch shrinks the visual viewport to roughly `layoutHeight / scale`, which from a height difference alone is indistinguishable from an open keyboard — so `viewportMetrics` takes `visualViewport.scale` and claims neither a keyboard inset nor a pan while zoomed, and the compose guards stand down there too. `ImageLightbox` implements its own pinch-to-zoom for images in JS; the meta does not affect it.

**Long press opens the action sheet, and nothing else.** `attachLongPress` (`src/app/long_press.ts`) is the one gesture helper — the timeline, room list and space strip all attach it at their container. It fires only in mobile mode (a desktop-width touchscreen gets `contextmenu` and the floating menu, never the sheet) and swallows the click the engine synthesises after the press. The engine would otherwise start a native text selection on the same press, so in mobile mode the whole message row is `user-select: none`. Copying a fragment goes through the sheet's **Select text** row instead: it opts that one body back in (`.message__body--selectable`), selects its contents and hands it to the platform's own handles and callout (#100). It deliberately does not reuse the vim `o` text-select path, which sets `contenteditable` and would raise the soft keyboard. The opt-in is revoked on the next press elsewhere.

---

## UI Design

### Interaction parity

Every feature is reachable from the keyboard, from a pointer and by touch. That
is asserted, not aspired to: `src/app/parity.ts` models how each registry action
can be reached and `parity.test.ts` fails a build that leaves one unreachable.
An action that genuinely cannot have a pointer or touch affordance carries a
`parityExempt` reason on its registry entry — navigation, whose pointer
equivalent is clicking the thing itself; the markdown formatting toggles,
which have keyboard chords and the desktop compose menu but no touch path by
the decision recorded in `Input.ts`; and the compose menu's clipboard and draft
rows, which restate what the text field already gives keyboard and touch users.

The model deliberately distinguishes surfaces that exist in only one modality.
The desktop room header is `display: none` on mobile and the timeline's hover
action bar has no hover to respond to, so neither counts as touch reach; the
mobile top bar and its `⋮` menu do not count as pointer reach; the
compose-box menu is desktop-only and does not count as touch reach. The first
four asymmetries are what the v0.20.0 audit found features hiding behind.

Reachability "via the command palette" is tracked separately, because the
palette lists nearly everything and an assertion that accepted it everywhere
would pass vacuously. Actions whose only pointer or touch path is the palette
are pinned as an explicit list, so that set stays a deliberate choice rather
than absorbing every new action nobody got round to giving a home.


### Layout

```
┌────┬───────────┬──────────────────────────────┐
│    │           │ #general · 42 members         │
│ S  │  Rooms    ├──────────────────────────────┤
│ P  │           │                               │
│ A  │  #general │ <alice> hey check this out    │
│ C  │  #dev     │ <alice> :custom_emoji:  ← img │
│ E  │  #random  │ <bob> ┊ replying to alice     │
│ S  │  #off-top │ <bob> ┊ nice!                 │
│    │           │ <carol> [sticker: partyblob]  │
│ 🌐 │  ──────── │ ─── reactions: 🎉 3  :cool: 2 │
│ 🎮 │  DMs      │                               │
│ 🏠 │  @friend  │ :> I love :parti|             │
│    │           │ ┌────────────────┐            │
│    │           │ │ 🎉 :partyblob: │ ← preview  │
│    │           │ │ 🥳 :partytime: │            │
│    │           │ └────────────────┘            │
└────┴───────────┴──────────────────────────────┘
```

All panels, borders, and text use monospace rendering. Colors, borders, and glyph styles are controlled by themes.

### Status line

The foot of the space strip and room list is two rows:

```
┌────┬───────────────────────────┐
│ ⌂  │ ROOMS                   + │
│ ── │ #general                  │
│ W  │ #dev                      │
│ G  │                           │
│ +  │                           │
│ ── │                           │
│ ✉  │                           │
│ #  │                           │
├────┴───────────────────────────┤
│ (C•) Cyrillus       ⇩3   ⌕   ⚙ │
│      set status…               │
└────────────────────────────────┘
```

- **Top left — you.** Your avatar and display name, one button that opens your
  profile (`P`); the dot on the avatar's corner is the connection state (green
  connected, red offline, and the avatar dims).
- **Top right — the app.** Pending **invites** (an inbox tray with a count, lit
  when any are waiting; `:invites`), **search** rooms and commands (the
  palette, `Ctrl+K`), and **settings** (`?`) — 40px square buttons, so they are
  easy targets on desktop too.
- **Below — your presence status**, lined up under your name with the rest of
  the width to itself. Click it, or press `S`, to edit inline; `Enter` saves,
  `Esc` cancels.

These used to stack vertically at the bottom of the space strip, under the
spaces, where a long list pushed them off screen; a single row with the status
between the name and the buttons left the status about a dozen characters. The
strip now holds spaces alone. On desktop the bar is fixed over the two
columns, which reserve `--status-bar-height` of bottom padding for it; on
mobile `App.ts` reparents it to the foot of the room-list drawer, with
finger-sized targets. The old status bar's encryption indicator was dropped:
nothing ever set it, so it always read "not encrypted" (the room header
carries the real one).

### Threads

A thread opens **in the timeline, at its root**: the room parts there — the
messages above slide up, the ones below slide down — and the thread panel
unfolds in the gap, with everything else greyed back:

```
┌────┬───────────┬──────────────────────────────────┐
│░░░░│░░░░░░░░░░░│░ #general ░░░░░░░░░░░░░░░░░░░░░░░│
│░░░░│░░ Rooms ░░│░░ <alice> … (dimmed, frozen) ░░░░│  ← click: close
│░░░░│░░░░░░░░░░░│ ┌ ⌥ Thread  12 replies  Esc [x] ┐│
│░░░░│░░░░░░░░░░░│D│ ▌dave  which bindings…  (root)││
│░░░░│░░░░░░░░░░░│ │ ── 12 replies ──              ││
│░░░░│░░░░░░░░░░░│ │ bob   `t` is hard to discover ││
│░░░░│░░░░░░░░░░░│ │ ↩ bob `t` is hard to discover ││
│░░░░│░░░░░░░░░░░│ │ carol that's what the palette…││
│░░░░│░░░░░░░░░░░│ └───────────────────────────────┘│
│░░░░│░░░░░░░░░░░│░░ <bob> … (dimmed, frozen) ░░░░░░│  ← click: close
│░░░░│░░░░░░░░░░░│ ┊ ⌥ Replying in thread  …     [x]│
│░░░░│░░░░░░░░░░░│ NOR│ reply in thread…            │
└────┴───────────┴──────────────────────────────────┘
```

- **One state.** "Composing into thread X" is `AppState.threadRootEventId` and
  nothing else; every send path (text, attachments, stickers, GIFs) reads it.
  `openThread` / `closeThread` (`src/app/actions/threads.ts`) are its only
  writers and move the panel, the dimmed layout, the active panel and the
  compose banner together. The banner above the composer is derived from
  state in one place (`refreshComposeBanner`, `actions/compose_target.ts`) —
  edit, else reply (in-thread or room), else thread — rather than carrying a
  mode flag of its own; the split between a banner flag, the panel and the
  state is what kept users posting into a thread they thought they had left
  (#131).
- **Closing.** The panel's `[x]`, a click on the dimmed room, the banner's
  `[x]`, `Esc` (the thread panel's `close`), `t` again, Android back,
  switching rooms, opening the drawer on mobile, and **Close thread** in the
  command palette all end the thread completely. With a reply armed *inside*
  the thread, the banner's `[x]` — and `Esc` — first cancel that reply (back
  to "replying in thread"), and a second press closes the thread. In vim mode
  the `Esc` that leaves Insert or Visual inside a thread only changes mode
  (the panel registers `closeFromNormalOnly`; see `escapeRunsPanelClose`):
  opening a thread lands in Insert, so otherwise its
  rows could never be reached, and a reflexive `Esc` mid-reply would retarget
  the draft at the room.
- **Replying.** A reply to one of the thread's messages (its root included) —
  the row's hover `↩`, its long-press sheet, `r` on a selected row — is sent
  into the thread as an MSC3440 threaded reply quoting it. A reply to anything
  outside the thread is a reply in the room, so it **closes the thread first**;
  so does editing a room message. Opening a thread disarms a reply armed in
  the room.
- **Rendering.** The panel shows the root once as its header (the backend
  returns it with the replies; it is not drawn or counted as one) and opens
  scrolled to the newest reply. The header stands in for the root's row, which
  is hidden while the thread is open, so it is drawn from the room's copy of
  the root — its latest edit applied, its reactions as they stand, and edits
  that land while the thread is open. The backend's copy, with no edits applied
  and no reactions, is used only for a root the room has not loaded. It follows new replies only while the reader is
  at the bottom (or the reply is their own). Re-opening the open thread (its
  indicator, `⌥` on the hover bar) keeps the panel as it is rather than
  rebuilding it at the top. Every in-thread reply gets the main timeline's reply
  banner from `m.in_reply_to` with the rich-reply fallback stripped from its
  body, so a reply from a client that still sends the `> <@user>` fallback and
  one that doesn't (MSC2781) look the same; a plain thread message's
  `is_falling_back` pointer is not a reply and gets no banner.
- **Counting.** A root's `⌥ n replies` starts as the server's bundled
  `m.thread` count on the root (`thread_reply_count`) plus the loaded replies
  sent after the latest reply that count includes (`thread_latest_reply_ts`)
  — or, from a server that gives no such timestamp, the higher of the two.
  Taking the higher of them always lost a reply counted live on the next
  re-render. The count then goes up once per reply *by event ID*: a reply
  reported twice — our send returning, then its sync echo — counts once, a
  reply the count was built with is not counted again, and a send that fails
  never counts. A redacted reply comes off it again, and out of the root's
  bundled count when that included it. It is kept on the root's `MessageData`
  (with the reply IDs it includes), so a windowed re-render does not put it
  back. Opening the thread sets it to the
  replies the thread loaded, so the room and the panel agree. The panel's
  header counts replies that have landed; our own still being sent are drawn
  but listed apart ("12 replies · 3 sending"). Those are held outside the
  panel (`_sendingReplies` in `threads.ts`), so a thread closed and reopened
  while they queue behind a rate limit still shows them, and one that lands
  meanwhile appears — its sync echo, being our own, is suppressed.
- **Failed sends.** A reply that fails goes back to its own thread's composer,
  with the message it quoted: at once if the composer is showing that thread
  and is empty, else the next time the thread is opened. It never goes into
  another room's composer, or the room's own once the thread is closed, where
  one Enter would post it in the wrong place.
- **Modal-ish, not a modal.** The panel is not a `DialogBase`: the composer has
  to stay live. It is a panel (`activePanel === "thread"`) with its own
  registered nav — `j`/`k`/`gg`/`G` move within it, `k` from the top of the
  composer lands on its newest reply, `nav-down` past it drops into the
  composer. The dimmed side columns stay clickable: they are navigation, and
  navigating away closes the thread. What sets a panel apart is declared in
  its registration (`PanelNavCallbacks` in `state.ts`), not asked of its
  name at each key: `closeFromNormalOnly`, `composeBelow`, and which message
  actions it supports. Message actions (`r`, `y`, `dd`, reacting) act on the
  active panel's selection when it holds messages, else the timeline's; edit,
  text select and the image viewer need the panel's `selectedMessage`, which
  the thread panel leaves out. Our own reply still being sent is never a
  selection message actions see — it has no event yet.
- **Freezing the room.** `ThreadView` is mounted inside `.timeline-wrap`
  beside the scroller — never inside it. Its backdrop takes pointer, wheel and
  touch over the room, and `.quark-layout--thread-focus .timeline` drops the
  scroller's overflow, so nothing behind the thread can scroll; programmatic
  writes still apply, so new messages keep the room pinned to its tail
  underneath. Keeping the rows out of the scroller matters beyond looks: as an
  inline panel inside the message list, its rows were `[data-message-id]`
  elements the windowed renderer's cull could pivot on, re-centring the window
  on older history and dropping the live tail when a message arrived, and the
  timeline's selection methods diverted to the thread so jump-to-latest
  scrolled the room up to it (#132). `Timeline` now has no thread code at all.
- **The split is paint only.** `TimelineSplit` (`src/ui/thread_split.ts`)
  places the panel over the root's message box — its root row lined up with
  the timeline's when there is room, pushed back inside the region near an
  edge — and moves the room's two halves with `translateY`, written as one
  generated stylesheet keyed on the root's event ID so it holds when the
  windowed renderer rebuilds the list. A transform changes neither layout nor
  scroll position, so the frozen room's window and cull see nothing. A root
  that shares a box with other messages splits the box: each half draws its
  own frame. The panel unfolds from the root's band on open (`clip-path`,
  timed with the halves so the edges stay flush) and folds back into it on
  close; the thread is closed at once, only the fold is left. Once open the
  panel stays put: a message landing underneath moves the halves to stay
  flush with it in the same frame, so nothing on screen shifts, while replies
  arriving grow it and re-part the room with the animation. A root outside the
  rendered window opens from the top edge, the whole room moving down. WebKit
  counts the transformed rows toward the scroller's overflow and nudges a
  `column-reverse` scroller by a rounding pixel as it changes; the split holds
  the room's scroll position against nudges of up to 2px and leaves it exactly
  as it found it.
- **Theming.** The wash is `--thread-focus-dim`, mixed from `--bg` (not black)
  so it greys the room toward the theme's own surface on light and dark themes
  alike; the side columns fade with opacity. Borders and accents use
  `--msg-thread-indicator`.
- **Mobile.** The panel is the width of the root's box and at most all but a
  56px strip of the timeline region (the dimmed room around it — tap to
  close); the hover bar gives way to long press, and the key hint is hidden.

### Spaces (Cinny-Style)

The room list has a two-column layout inspired by Cinny:

**Left strip — Space selector:**
- Narrow vertical strip showing space icons (avatar images or first-letter fallback)
- Room-list **tabs** above and below the spaces — see *Room-list tabs* below.
  By default: Home (`⌂`) and All Rooms (`≡`) above, Direct Messages (`✉`) and
  Group Rooms (`#`) below
- Spaces display their avatar/icon; this is the only place icons appear in the room list
- The space list ends in a `+` that creates a space (see *Creating rooms and spaces*)
- `j/k` (or rebound keys) to navigate spaces, `Enter` to select
- Selecting a space filters the room list to show only that space's children
- Each icon carries an unread badge, drawn in a corner so nothing moves: a dot
  (`roomlist.unread`) when any room its list shows is unread, or instead a
  mention count (`roomlist.mention_badge`, capped at `99+`) when any of them
  mentions you. A space's rooms are the ones its room list shows — its direct
  rooms plus one level of subspace rooms — and Home, Direct Messages and Group
  Rooms use their own filters, so a room counts toward every list it appears in.
  The rules are the room list's: a muted room never lights the dot but its
  mentions still count, and the open room is exempt. The icon's accessible name
  carries the state ("Work, 3 mentions"). Membership is re-read on each
  room-list refresh with the same reads that draw the open space's list
  (`readSpaceListing`): direct rooms at once, subspace rooms when their
  (possibly `/hierarchy`) reads land. Until then a space keeps the rooms it was
  last shown with, so a badge lit by a subspace room never blinks off. Nothing
  below a top-level space's own subspaces is read.
- The strip hides its scrollbar (wheel, touch and `j/k` still scroll it): it is
  barely wider than its items, and a classic scrollbar would clip the icons and
  push the active-space bar off its edge.
- Each space remembers its own last-active chat: switching to a space loads that
  chat into the timeline (or its first room on first visit), so the timeline
  never lingers on a room from the space you just left. Memory is session-only.

**Right column — Room list (text only, no icons):**
- Rooms listed by name in a **fixed, deterministic order** (not sorted by activity):
  - Order follows the `m.space.child` state event `order` field if set
  - Fallback: alphabetical by room name, then room ID
  - The user can **reorder** a room within its section — see below
- No room avatars or icons — text only, matching the CLI aesthetic
- Unread indicators via color (theme-configurable) and optional badge count.
  Two counters, and they are not interchangeable: the SDK's *notification* count
  is every unread message that fired a push rule and drives the unread state,
  while its *highlight* count is mentions only and drives the numeric badge.
  Both room-list paths and the live-sync payload map them through one
  `RoomUnread` conversion (`matrix/rooms.rs`) because reading them the wrong way
  round is invisible in any room where the two happen to be equal. Counts are
  server-authoritative: `quark://sync/unread_count` applies them as they change,
  so a mention lights the badge without waiting for a room-list refresh and a
  read receipt from another device clears it. The open room is exempt — its
  badge is cleared locally on open and its read receipt sent only then, so the
  server's count for it climbs for as long as the user sits reading
- Muted rooms are marked and excluded from unread highlighting. The flag comes
  from the room's `RoomNotificationMode` (server-side push rules), not the local
  `mute_rooms` list, so a mute set in another client shows up here too — see
  *Push notifications*
- Nested spaces shown as indented sections with collapsible headers
- Categories/sections within a space rendered as visual dividers (using `m.space.child` ordering)

This mirrors Cinny's approach: spaces have visual identity through icons, but the channel list itself is clean text in a stable order, so rooms don't jump around based on activity.

**Reading a space.** A joined space's children come from its `m.space.child`
state in the local store (`get_space_children`) — no HTTP, current with sync. A
child event with an empty or missing `via` is a removed child and is skipped.
`/hierarchy` is only the fallback for a space this account has not joined. It
used to serve every read, and the room list reads every space's children on
every refresh: a server round-trip per space per room-list change, which also
lagged a reorder until the server's own view caught up. A child this account
knows nothing about — never joined, so not in the store — is described from the
space's `/hierarchy` instead, which is asked only when the space has such a
child, and cached. Whether it is a space is the part that matters: an unjoined
subspace still gets its section, and that section is where the rooms this
account *did* join inside it are listed. (For a while the store alone answered,
calling every unknown child a room, and those rooms vanished from the parent.)
If the server won't answer, unknown children are listed by ID only.

Removed children used to need help from us. The spec removes a child by
replacing its event with one that has no `via`, and matrix-sdk 0.9 dropped any
state event it could not deserialize — ruma requires `via` — so the SDK never
stored a removal and the old child would have stayed listed forever. Every sync
therefore writes those raw removal events into the store itself, before
signalling the refresh (`room_list_watch::SyncTap::flush` →
`removed_space_children` → `spaces::persist_child_removals`). matrix-sdk 0.20
no longer needs this: it stores state events by type and state key whatever
their content, via-less removals included, so the write now repeats what the
SDK saved. It stays until its removal, tracked in #190. "Every sync" includes a push wake's: it
advances the stored token like the warm loop does, so a response it skipped
would never be seen again — the warm loop resumes after it. And because every store written before this
build already holds children removed while it ran (`/hierarchy` used to hide
them), the first read of each joined space per session checks the stored
children against the space's authoritative `children_state` from one
`/hierarchy` call, and marks the ones the server no longer lists as removed.
One request per space per session, retried after ten minutes if it fails.

**Keeping up with other clients.** The backend emits `quark://sync/rooms` when a
sync response — the warm loop's, or a push wake's while the app is running —
touches the room list (`matrix/room_list_watch.rs`, through a `SyncTap` on the
client for either protocol, see *Core Protocol*): any invite,
leave or knock section; in a joined room, our *own* `m.room.member` or a state
event that changes a row or a space's shape (`m.room.name`, `avatar`,
`canonical_alias`, `topic`, `create`, `encryption`, `tombstone`,
`m.space.child`, `m.space.parent`); `m.direct` / `m.push_rules` /
`tel.quark.room_views` account data; or a room's `m.tag` account data.
Other members' joins and leaves do not count — most state traffic in a busy room
is exactly that. The event is a bare signal; the frontend debounces it (250ms)
into `refreshRooms`, which re-reads rooms, spaces and invites and re-renders
whichever list is showing — **real spaces included**. Before #14 nothing emitted
the event at all, and a refresh only redrew the tabs, so a room joined or
left from another client did not appear until restart. A refresh that finds the
open room gone (left, kicked) clears the timeline; one that finds the selected
space — or tab, deleted on another device — gone returns to the first tab. Refreshes are serialized and coalesced — every
caller's promise settles after a run that *started after its call*, so
`join → refresh → select` never races an older response.

**Reordering.** In a space's list (and in any tab — see below), a room
moves within its section: **Move up / Move down** on its menu (long press on
touch), `K` / `J` in the room list, or drag it with the mouse
(`src/ui/room_list_drag.ts` — pointer events, not HTML5 drag-and-drop, which
Tauri's file-drop handling intercepts; touch keeps vertical drags for
scrolling). Moving between sections (spaces) is not supported. The list
updates at once; `reorder_space_children` then writes the fewest
`m.space.child` events that produce the new order
(`matrix/space_order.rs`): it keeps the longest run of existing `order` strings
already in sequence and fills the gaps with midpoint strings (spec alphabet
`\x20`–`\x7E`, ≤ 50 chars), and an unordered tail already in name order stays
unordered. Moving one room in a space ordered before is one event; a homeserver
rate-limits state events like messages, so renumbering a whole space per move
would take minutes. The trade-off: the rooms left unordered sort by name here,
but by when they were added in clients that follow the spec's tie-break
(Element), so those clients can show that tail differently. The rooms the user
placed are ordered everywhere. Each write rewrites only `order`, keeping `via`,
`suggested` and anything else. Writes not yet echoed by sync are layered over
the store for reads (so a refresh in between doesn't put the room back), and
reorders run one at a time, each computed from the last. A refused write shows
the error and redraws the server's order. Rooms the list doesn't show (unjoined
children, subspaces) keep their slots.

`/hierarchy` answers — for unjoined subspaces, and for describing a joined
space's unknown children — are cached for five minutes, and failures for one
(`HIERARCHY_CACHE`, `matrix/spaces.rs`): the open space is re-read on every
room-list change, and without the cache each such space in it cost a
possibly-federated server request per refresh. Failures count: a subspace this
account left but still knows answers 403 for as long as it stays left.

**Creating rooms and spaces.** The room list header's `+` opens a menu — **New
room**, **New space**, **Browse room directory** — and the space strip's `+`, a
space's menu (**New room in this space**, **New subspace**), a subspace
section's menu, `:createroom [name]` and `:createspace [name]` open the same
dialog: kind, name, topic, address (`#local:server`, optional), parent space,
access, encryption and invites. Defaults are the safe ones: private and
encrypted; a room defaults into the space being viewed, a space to the top
level. With a parent space, access offers **members of <space>** (the
`restricted` join rule) and selects it by default. A public room with no
address takes one suggested from its name, since otherwise it can only be
joined by room ID; public rooms default to unencrypted until the user chooses.
A space is never encrypted. Encryption goes in the creation request's
`initial_state`, so the room is never briefly unencrypted, and so does the new
room's `m.space.parent`. Listing it in the parent (`add_space_child`, appended
after the ordered children) is a separate write: if that fails — no permission
in the space — the room exists and the dialog closes with a warning, while a
failed creation keeps the dialog open with the error inline.

### Room-list tabs

The entries above and below the spaces on the strip are **tabs**: each one is a
filter over the joined rooms, plus how to group and sort what it keeps
(`src/app/room_views.ts`). Four are built in, and the user can add their own.

| Tab | Lists | Default |
| --- | --- | --- |
| Home `⌂` | every DM, plus rooms in no space | above spaces; opens the DM canvas on desktop |
| All Rooms `≡` | every joined room | above spaces |
| Direct Messages `✉` | rooms marked `m.direct` | below spaces |
| Group Rooms `#` | rooms in no space that aren't DMs | below spaces |

All Rooms exists because Home opens the DM canvas on desktop: before it, the
whole list was only on screen at startup, before a space had been picked.

**A tab** has a name and a one- or two-character icon, a place (above or below
the spaces), and:

- **What it keeps.** Direct messages yes/no, and which other rooms: all, those
  in no space, those in chosen top-level spaces (subspace rooms included), or
  none. Then optionally: only rooms with one of these tags, never rooms with
  these tags, unread only (a mention, or unread and not muted), hide muted.
  What counts as a DM is the user's `m.direct`, as everywhere else.
- **How it groups.** No grouping; DMs / rooms; by space (one section per
  top-level space in strip order, a room in two spaces listed in both, then
  "Direct messages" and "Other rooms" for what is in none); or by tag
  (Favourites first, user tags by name, untagged as "Other", Low priority last).
  A section listing a space keeps the space's right-click menu.
- **How it sorts**, within each group: recent activity, unread first (mentions,
  then unread, then the rest, each by activity), name, or **by hand**. Any
  tab reorders exactly like a space — drag, `J` / `K`, or Move up / down on
  the room's menu — within one section at a time, and the first move in a tab
  sorted any other way switches it to by hand, starting from the order it was
  showing (a toast says so). The order is the tab's own: moving a room in a tab grouped by space never writes that
  space's `m.space.child` order. Rooms the tab hasn't placed yet go last, by
  activity. A room the tab hides for now (an unread-only tab) keeps its place.
- **Home only:** whether it opens the DM canvas on desktop or lists like any
  other tab. On mobile Home is always a list.

**A shortcut tab** opens one room or DM instead of listing several — for a room
you want one click away, not inside a space or a list. Only custom tabs can be
one: the editor's **opens** choice is *a list of rooms* or *one room or DM*,
and the second swaps the filter, group and sort rows for a room picker (every
joined room by name, DMs marked) and a **picture** box. Selecting the tab opens
the room and focuses the timeline — on mobile too, closing the drawer — and the
room list shows that room alone, with no sort button. The strip draws the
room's avatar, or for a DM the other person's profile picture (falling back to
the room's avatar), instead of the icon; the icon stays the fallback, and the
picture box turns it off. The picture is looked up when the tab first shows and
again only when the room's avatar changes, not on every message. Badges work as
for any tab: the room's unread dot or mention count. A tab whose room was left
stays on the strip and says so when selected; re-pointing the tab being viewed
opens its new room. Turning a tab into a shortcut starts on the open room, and
a name still at its default (or the old room's) follows the room, its icon the
name's initial. **Add as tab** on a room's right-click menu, or `:pintab
[room-id]` (alias `:tabroom`), makes one in a step, named after the room and
placed above the spaces; a room that already has one gets that tab shown again
instead of a second.

Built-in tabs can be edited, hidden and reset, not deleted. Custom tabs can be
deleted (after a confirmation); their rooms are untouched.

**Where to change them.** `:tabs` (or Settings → General → *room-list tabs*)
opens the tabs dialog: every tab, hidden ones included, with a show/hide box,
↑ / ↓ to reorder within its group, and `+ new`; the selected tab's editor saves
each change as it is made (text fields on Enter or when you leave them, so a
name is one write). A right-click or long press on a tab gives **Edit tab…**,
**Hide tab**, **Move up / down**, **New tab…**, and **Reset tab** or **Delete
tab**. A right-click or long press on the strip's empty space, off every icon,
gives **New tab…**, **Edit tabs…** and **New space** rather than the webview's
own Back / Forward / Reload menu. From the keyboard `:newtab [name]`, `:hidetab`, `:resettab` and
`:deletetab` act on the tab being viewed; Move tab up / down are in the palette.
A hidden tab comes back from `:tabs`. Hiding the tab being viewed moves to the
first visible one.

**The room list header** names what is listed: the tab's name (the startup
list is the first visible tab's), or the space's. For a tab, a sort button
beside the `+` shows its sort (`recent ▾`, `a–z ▾`, …) and opens a menu of
every sort and grouping, the current ones ticked, and **Edit tab…**. A space
has no sort button, because its order is the space's own. `:sort
recent|unread|name|hand` and `:group none|kind|space|tag` do the same from the
keyboard, on the tab being viewed.

**Storage.** One global account-data event, `tel.quark.room_views`, so the
same tabs follow the account to every device:

```json
{
  "version": 1,
  "views": [
    { "id": "__home__", "label": "Home", "icon": "⌂", "position": "top",
      "hidden": false, "canvas": true, "dms": true, "rooms": "unspaced",
      "spaces": [], "tags": [], "exclude_tags": [], "unread_only": false,
      "hide_muted": false, "group_by": "none", "sort": "recent", "order": [] },
    { "id": "__view_k3j9x2ab", "label": "Work", "icon": "W", "rooms": "spaces",
      "spaces": ["!work:example.org"], "group_by": "space", "sort": "manual",
      "order": ["!b:example.org", "!a:example.org"] },
    { "id": "__view_p8d2m1zq", "label": "Alice", "icon": "A",
      "room_id": "!dm:example.org", "avatar": true }
  ]
}
```

The list's order is the strip's order within each place. Built-ins have fixed
IDs (`__home__`, `__all__`, `__dms__`, `__groups__`); custom tabs are
`__view_<random>`. A shortcut tab carries `room_id` and `avatar`, and only a
shortcut writes them; `room_id` is ignored on a built-in and when it isn't a
room ID (`!…`). A build older than shortcut tabs shows one as a tab listing
every room. Every field falls back to its default when missing or
invalid, and a built-in the list doesn't mention — an account that never saved,
or a built-in added by a later build — is inserted at its default place, so it
appears rather than staying invisible.

Because a write replaces the whole event, a build keeps what it can't read and
writes it back unchanged: keys it doesn't know on a tab, entries whose `__…` ID
it doesn't know (a later build's built-in; not shown, and written back after
the tab they followed), and top-level keys besides `version` and `views`.
Entries that aren't objects or have no view ID are dropped. New keys and
entries therefore need no schema change. A change an older build would get
wrong when writing the set back (a new value for an existing key, which it reads
as the default and saves, or a key changing meaning) bumps `version`, and a
build doesn't change a set stored with a higher `version` than it writes: it
shows the tabs and refuses edits with a message to update.
The backend stores the content opaquely (`get_room_views` / `set_room_views`,
`matrix/room_views.rs`); the frontend owns the schema. A change shows at once
and is then written, one write at a time (`src/app/view_store.ts`). Reads come
from the sync store, which hears of a write only when sync echoes it, so until
the echo (or for a minute, if another device wrote over it) a read that doesn't
match the pending write is ignored rather than flicking the strip back. A failed
write puts the previous tabs back and says so.

A write replaces the whole set, so it must start from the account's real one.
The store is wired to the backend from the start, so the room-list load a
restored session makes before the UI is bound still reads the tabs. And once a
session, before its first change, the set is read from the homeserver itself
(`fetch_room_views`; started early when the UI binds), because the sync store
can be behind it, as on a new device before its first sync. If that read fails
the change is refused with an error rather than written over tabs this device
hasn't seen, and the next change tries again. An empty store never replaces a
set already seen in the session: nothing writes "no tabs", so empty only means
the store hasn't heard yet.

**Room tags** (`m.tag` room account data) are what tag filters and grouping
read; `RoomInfo.tags` carries them. Set them with **Favourite / Unfavourite** on
the room's menu, `:tag <name>` / `:untag <name>` (`:fav`, `:unfav`), or the
*Tags* field in Room settings (comma-separated). A bare word is a user tag
(`work` → `u.work`); `favourite` and `low priority` are the spec's
`m.favourite` / `m.lowpriority`, which exclude each other — setting one clears
the other, as in other clients (`set_room_tag`).

### Vim-Style Navigation

**Modes:**
- **Normal** — navigate rooms, scroll messages, select items
- **Insert** — compose messages in the input bar
- **Command** — `:` prefix for client commands
- **Visual** — select text/messages for quoting or copying

**Key bindings (defaults, all rebindable via quarkrc — see below):**

| Context       | Key           | Action                        |
|---------------|---------------|-------------------------------|
| Global        | `i`           | Enter insert mode             |
| Global        | `Esc`         | Return to normal mode         |
| Global        | `:`           | Open command bar              |
| Global        | `Ctrl-k`      | Open the command palette      |
| Global        | `j` / `↓`     | Select next item              |
| Global        | `k` / `↑`     | Select previous item          |
| Global        | `h` / `←`     | Focus the panel to the left   |
| Global        | `l` / `→`     | Focus the panel to the right  |
| Global        | `gg` / `G`    | Jump to first / last item     |
| Global        | `Enter` / `o` | Open the focused item         |
| Global        | `m`           | Toggle the member list        |
| Global        | `P`           | Open your profile             |
| Global        | `I`           | Open room info                |
| Global        | `S`           | Set your presence status      |
| Global        | `?`           | Open settings                 |
| Room list     | `J` / `K`     | Move the room down / up in its space or tab (a tab becomes hand-sorted) |
| Timeline      | `r`           | Reply to selected message     |
| Timeline      | `e`           | React to selected message (opens the emoji picker) |
| Timeline      | `t`           | Reply in thread (again: close)|
| Timeline      | `dd`          | Redact own message            |
| Timeline      | `E` / `c`     | Edit own message              |
| Timeline      | `y`           | Copy selected message         |
| Timeline      | `o`           | Select text within the message|
| Timeline      | `p`           | Paste into the compose box    |
| Timeline      | `>`           | Quote selection into compose  |
| Thread        | `j`/`k`/`G`   | Move within the open thread   |
| Thread        | `r` / `e`     | Reply in thread / react       |
| Thread        | `Esc`         | Cancel an in-thread reply, else close the thread (from Insert: to Normal only) |
| Insert        | `Ctrl-e`      | Open emoji/sticker picker     |
| Insert        | `Ctrl-g`      | Open GIF search               |
| Insert        | `Ctrl-b/i/u`  | Bold / italic / underline     |
| Insert        | `Ctrl-Shift-x`| Strikethrough                 |
| Insert        | `Ctrl-z`      | Undo (see [Compose undo](#compose-undo)) |
| Insert        | `Ctrl-Shift-z` / `Ctrl-y` | Redo              |
| Compose Normal| `u` / `Ctrl-r`| Undo / redo, with a count (the Insert chords work too) |
| Insert        | `Enter`       | Send (see send-key behaviour) |
| Insert        | `:word:`      | Autocomplete :shortcode:      |
| Picker        | `j/k/h/l`     | Navigate grid                 |
| Picker        | `gg` / `G`    | First / last cell             |
| Picker        | `Enter` / `o` | Select emoji/sticker/GIF      |
| Picker        | `Space`       | Select the focused emoji/sticker (a literal, not a keymap action) |
| Picker        | `/`           | Focus the search field        |
| Picker        | `[` / `]`     | Previous / next emoji category|
| Picker        | `Tab`         | Search field → grid; from the grid, next tab (emoji ↔ sticker ↔ GIF) |
| Picker        | `Shift-Enter` | Reactions: react with the typed text as-is |

In the emoji picker's search field only its structural keys act (`Enter`,
`Tab`/`↓`, `Esc`): every other key is typed, so a query can hold the letters
the grid binds. See [Emoji Picker](#emoji-picker).

Modifier chords are ordinary bindings: they resolve atomically rather than
through the multi-key sequence grammar, and `Meta` folds onto `Ctrl` so a macOS
user's Cmd and everyone else's Ctrl are one binding. Only a chord that is
actually bound is claimed, so `Ctrl+C`/`Ctrl+V`/`Ctrl+A` reach the browser
untouched.

A chord is matched on what it means, not how it was typed: modifier case,
modifier order and the key's own case are all folded, so `ctrl-e`, `Ctrl-E` and
`shift-ctrl-x` all bind the chords you would expect. Plain sequences stay
case-sensitive — `G` and `g` are different keys.

**Compose box ↔ timeline:** with a draft in the compose box, `Esc` drops into
Normal-mode editing of the draft (vim motions/operators on the text). The
compose box then behaves like the message just below the timeline — pressing the
up key (`k`) on the draft's first line moves focus up into the timeline, and the
down key (`j`) past the last message drops back into the draft (caret at the
top). `i` resumes editing. A draft deleted by hand still counts while undo can
bring it back: `Esc` stays in the emptied box, where `u` restores it, and `j`
comes back down to it. An empty compose box with nothing to undo (a fresh one,
or one just sent) is left untouched by `Esc` and by `j` at the bottom of the
timeline; press `i` to start composing.

#### Compose undo

The compose box keeps its own undo history (`src/ui/compose_history.ts`, owned
by `Input`): `Ctrl-z` / `Ctrl-Shift-z` / `Ctrl-y` in Insert and compose Normal,
`u` / `Ctrl-r` (with a count) in compose Normal, and `:undo` / `:u`, `:redo` /
`:red`. The chords are the `compose-undo` / `compose-redo` bindings of the
insert context; compose Normal resolves them there too — they belong to the
box, not to the mode — so an `imap` or `iunmap` moves them in both. `u` and
`Ctrl-r` are compose Normal's own vim grammar, like `x` and `d`, not bindings.

The history records every change from the field's `input` event — whoever made
it — plus `setValue`, so vim operators, autocomplete, quoting, the markdown
wrappers and a select-all-delete all undo. Typing undoes a word at a time (whitespace closes a
step; typing and deleting are separate steps, and typing over a selection
starts one; anything else is a step of its own), and the caret lands where the
text changed, never inside a surrogate pair. An IME composition that only
inserts text at the caret, with no whitespace — a dead key, an accent popup, a
word from a phone keyboard — counts as typing, so "café " undoes in one step;
one that rewrites text or commits whitespace is a step of its own.

The browser's own textarea undo is not used: Quark writes `value` directly for
most edits, which that history either never sees or discards, depending on the
engine. The chords are claimed before the webview sees them — in Insert and in
compose Normal alike — and where the platform has an undo command of its own
(macOS Edit menu, iOS shake) it arrives as a `beforeinput` `historyUndo`, which
is cancelled and routed to the same history, so the two can never both apply.
Because no native undo ever runs, the platform's own redo never has anything to
redo; redo is the chords, `:redo` and the compose menu. Android has no platform
undo at all. The only on-screen control is the desktop compose menu's Undo and
Redo rows ([Context menus](#context-menus)); touch has none (the parity
exemption says so).

Sending starts a fresh history (`Input.resetValue`). Starting an edit sets the
draft in the box aside, undo history and all (`Input.setDraftAside`), and gives
the message being edited a history of its own — undo must not step from it back
into the draft and send that as the edit. When the edit ends, sent or cancelled
(a room switch cancels one), the draft comes back with its history
(`Input.restoreDraft`). Switching rooms hands the compose box the room
(`Input.switchContext`), so each room's history comes back with its draft,
provided the draft is unchanged.

### Keybinding Configuration (quarkrc)

Keybindings are configured via `~/.config/quark/quarkrc`, using a vimrc-inspired syntax. This file is sourced on startup and on `:source` command.

```vim
" ~/.config/quark/quarkrc

" Remap navigation to ijkl (scandalous but valid)
nmap i     mode-insert
nmap j     nav-left
nmap k     nav-down
nmap l     nav-up        " yes, really
nmap ;     nav-right

" Context-scoped mappings
tmap k     scroll-down          " timeline: scroll down
tmap l     scroll-up            " timeline: scroll up
rmap k     room-next            " room list: next room
rmap l     room-prev            " room list: prev room
pmap k     nav-down             " picker: move down
pmap l     nav-up               " picker: move up
pmap j     nav-left             " picker: move left
pmap ;     nav-right            " picker: move right
pmap }     picker-next-section  " picker: next emoji category (default ])

" Multi-key sequences
nmap gg    jump-top
nmap G     jump-bottom
nmap dd    redact

" Leader key (default: space)
let mapleader = " "
nmap <leader>e  emoji-picker
nmap <leader>g  gif-search
nmap <leader>s  sticker-picker
nmap <leader>t  thread-open
nmap <leader>v  verify-device

" Unmap a default binding
nunmap gs

" Set options (like :set in vim)
set scrolloff=5               " keep 5 messages visible above/below cursor
set shortcode_preview=true    " show emoji preview while typing :shortcode:
set gif_provider=klipy        " klipy | giphy
set gif_rating=pg             " g | pg | pg-13 | r
set home_dm_limit=12          " chats shown on the Home canvas
set sync_mode=auto            " auto | sliding | classic
```

**Map command syntax:**
- `nmap` — normal mode mapping
- `imap` — insert mode mapping
- `tmap` — timeline-scoped mapping (normal mode, timeline focused)
- `rmap` — room list-scoped mapping (normal mode, room list focused)
- `pmap` — picker-scoped mapping (emoji/sticker/GIF picker). Beyond the
  `nav-*`, `jump-*`, `select` and `close` actions, pickers resolve
  `picker-search` (`/`), `picker-prev-section` (`[`) and `picker-next-section`
  (`]`)
- `cmap` — command mode mapping
- `vmap` — visual mode mapping
- `nunmap`, `iunmap`, etc. — remove a mapping
- `noremap` variants (`nnoremap`, etc.) — non-recursive mappings

Scoped maps (`tmap`, `rmap`, `pmap`) take precedence over global `nmap` when that panel is focused. This allows the same key to do different things depending on context.

**quarkrc also supports:**
- `source <path>` — include another rc file
- `colorscheme <name>` — the theme to start in, unless `config.toml` names one (see [Theme precedence](#theme-precedence))
- `set <option>=<value>` — set config options inline
- `" comments` — lines starting with `"` are ignored
- `autocmd` — hooks for events (e.g., `autocmd RoomEnter * set scrolloff=3`)

**Map-type support.** `nmap` (normal/global), `tmap` (timeline), `rmap` (room
list), `pmap` (pickers and dialogs), `imap` (insert mode) and `vmap` (visual
mode) all resolve. `cmap` does not: the command bar is a text field that owns
its structural keys (Enter, Tab, history) and has no action vocabulary to bind
against, so a `cmap` directive is reported and ignored rather than silently
dropped. `imap` and `vmap` were in that same silently-dropped state until
v0.20.0 — accepted, registered, and never consulted.

### Commands

Commands, keybindings, menu rows and the command palette all read from one
table: `src/app/registry.ts`. Before it, the same action was described in four
places that drifted apart — tab completion, the executor's switch, this
document, and the inline context-menu literals — so `:room-settings` executed
but never completed, and the help dialog advertised commands that did not exist
while omitting fourteen that did. Adding a command to the registry without a
handler is now a compile error, not a silent no-op.

```
:emoji                                         Open the emoji / sticker picker
:gif                                           Open the GIF picker
:stickers                                      Browse sticker packs
:undo / :u                                     Undo the last change to the draft
:redo / :red                                   Redo it
:profile                                       Open your profile
:settings                                      Open settings
:info                                          Open room info (Info tab)
:roomsettings / :room-settings                 Open room settings (Settings tab)
:spacesettings / :space-settings               Open space settings
:pinned                                        Show pinned messages
:search [query]                                Search messages in this room
:directory                                     Browse the public room directory
:invites                                       Show pending room invites
:createroom / :mkroom [name]                   Create a room (opens the dialog)
:createspace / :mkspace [name]                 Create a space (opens the dialog)
:debug [cache|$eventId]                        Open the debug viewer
:inspect / :devtools                          Open the Web Inspector (see Debugging)
:help                                          Show commands and keybindings
:join <room-id|alias>                          Join a room or space
:read [room-id]                                Mark this room as read
:leave [room-id]                               Leave a room
:mute [room-id]                                Silence notifications for this room
:unmute [room-id]                              Restore notifications for this room
:msg <user-id>                                 Open or start a direct message
:converttodm / :convert-to-dm [room-id]        Mark this room as a direct message
:converttoroom / :convert-to-room [room-id]    Unmark this room as a direct message
:topic <text>                                  Set the room topic
:myroomnick / :roomnick [name]                 Set your name in this room (bare: back to global)
:invite <user-id>                              Invite a user to this room
:kick <user-id> [reason]                       Remove a user from this room
:ban <user-id> [reason]                        Ban a user from this room
:unban <user-id>                               Lift a ban on a user
:nick <display-name>                           Set your display name
:verify <user-id>                              Start verification with a user
:cross-sign / :setup-cross-signing [password]  Set up cross-signing
:logout                                        Log out
:theme <name>                                  Switch to a colour theme (built-in name, or a custom theme's file name)
:version                                       Show the running version
:update                                        Check for updates (desktop only)
:upload <path>                                 Upload a file — not yet implemented
:quit / :q                                     Close Quark
```

Arguments follow one grammar: `<required>` and `[optional]`. The command palette
reads it to decide whether a row can run outright or must prefill the command
bar for the user to finish — a palette row cannot supply `@user:server`.

**The command palette** (`Ctrl+K`, the search (magnifier) button on the status line, or a
pull-down from the top of the open drawer on mobile) searches rooms and actions
together. A leading `:` drops the rooms. A row that needs an argument prefills
the command bar; a row whose action is irreversible goes through the same
confirmation the menus use, so fuzzy-matching onto `:leave` cannot leave a room
on one keystroke. It exists because `commandBar.show()`
is reachable only through the `mode-command` action, which requires vim mode —
and vim mode is force-disabled on mobile, so without the palette no `:` command
could be run on a phone at all.

A room's `m.direct` flag is the sole test for whether it appears under the
**Direct Messages** pseudo-space rather than **Group Rooms** — member count does
not override it. Bridged DMs routinely carry a relay bot beside the two humans,
and `:converttodm` exists so the user can declare a room a DM regardless of who
else is in it. The flag is account data, so it needs no power level and works in
rooms you do not moderate.

**Opening a DM with someone** — the `[message]` button in the profile view, and
anything else that reaches `openOrCreateDm` — resolves the existing room from
the account's `m.direct` mapping in the backend (`find_dm_room`, a local store
read; no HTTP). Only when that returns nothing is a room created. The
authoritative lookup matters because the alternative, scanning the cached room
list for small `is_direct` rooms and fetching each one's members to confirm,
misses a DM whose other party has left, one that is still an unaccepted invite,
and one sync has not surfaced yet — and every miss creates a *second* DM with
the same person. The SDK deliberately keeps a departed member in the room's
`dm_targets` for exactly this reason. Where several rooms match, a joined room
beats an invite and the most recently active wins. A failed lookup is reported,
never treated as "no DM exists".

When the resolved room is a pending invite, opening it accepts the invite
first. `get_rooms` enumerates joined rooms alone, so no room-list refresh can
ever surface an invite — without the join, the room opens with no `RoomInfo`
behind it (a raw room ID for a name, no topic, member count or encryption
state) and its timeline is requested for a room the account is not in. The user
asked to message this person and the invite is that same DM, so accepting it is
what the action means.

### Context Menus

Right-click (desktop) or long-press (touch) opens Quark's own menu in place of the browser's. Every menu wears the same chrome, deliberately: a menu must read as **menu chrome**, not as the thing it was summoned from, so it stays squared off and keeps a plain `--border-color` edge rather than the compose box's accent-tinted one.

```
┌──────────────────────────────┐
│ COMPOSE                  esc │  header bar    — --surface-subtle, accent title
├──────────────────────────────┤
│ FORMAT                       │  section strip — --surface-dim, hairline both sides
│ [B][I][U][S][‖][`]           │  chip row      — formatting toggles
│ CLIPBOARD                    │
│ Cut                   Ctrl-x │  item row      — label + shortcut hint
│ Copy                  Ctrl-c │
└──────────────────────────────┘
```

**Contents come from the registry.** Each row is an entry's `menus` facet in `src/app/registry.ts`: label, group, order, and the presentation flags below. `buildMenu` (`src/app/context_menus.ts`) sorts rows by (group, order) and draws a **section header** above each group on surfaces that name their groups (`MENU_SECTIONS`: the message and compose menus), a plain rule between groups elsewhere. Callers pass only behaviour, keyed by action id; an id with no handler is dropped, which is how rows that depend on the target — "Mark as read", the selection rows — come and go. A row can be:

- **greyed rather than omitted** (`whenUnavailable: "disable"`) when its absence would read as a missing feature — Edit and Delete on someone else's message. A caller can also grey a row for the moment (Cut with nothing selected).
- **destructive** (`danger`), drawn in `--accent-error`.
- **a chip** (`chip: "B"`): rows in the same group collect into one row of toggles, and the label becomes the tooltip. Chips leave the menu open — formatting is applied more than once per visit.

Keys: `j`/`k` (or ↑/↓) move between rows, `h`/`l` (or ←/→) move within the chip row, `Enter`/`Space` activates, `Esc` dismisses and returns the caret to wherever it was. Dismissing never runs anything.

**The hint column is the live keymap, and it is live in the menu too.** A row's hint is the action's current binding, so a quarkrc remap shows up in the menu. An open menu holds focus and the app's global keys are suspended while it does, so the menu honours its own hints: right-click a message and press `E` and you get the editor, the same as with the menu closed. Hints are read in keymap syntax — a single character (`E`, `@`, case-sensitive), a chord (`Ctrl-x`, `Ctrl-Shift-v`, folded the way the keymap folds them, Cmd included), or a run of letters (`dd`, which waits for the whole sequence and is abandoned if you navigate instead). Actions the keymap doesn't own — the text field's clipboard keys — carry a fixed `hint` in the registry instead. A hint that names no keystroke (`↗`, the browser) is documentation. A greyed row still claims its key, so `E` on someone else's message does nothing rather than leaking through.

**Compose menu** — right-click inside the compose box. The only place formatting appears: you are editing text you own.

| Group | Entries |
|-------|---------|
| `format` | B / I / U / S / ‖ / ` — one toggle per markdown marker, shown only with a selection. A toggle renders lit when its marker is already applied and strips it on the next press; the `format-*` bindings (`Ctrl-b`/`i`/`u`, `Ctrl-Shift-x`) route through the same toggle. |
| `clipboard` | Cut, Copy (greyed without a selection), Paste. **Paste** does what `Ctrl+V` does — files a file manager copied, then a clipboard image, each staged in the attachment tray, then text. There is no "paste as plain text": the compose markdown has no backslash escapes, so escaped markers would be sent with their backslashes. |
| `selection` | Search web for "…" (your browser — see `[links]` — on DuckDuckGo), Copy as quote (`> `-prefixed, to the clipboard). Shown only with a selection. |
| `insert` | Emoji…, GIF…, Attach file…, Mention… (types `@` and opens the member autocomplete). |
| `draft` | Undo, Redo — the draft's own history ([Compose undo](#compose-undo)), the same as `Ctrl-z` / `Ctrl-Shift-z`; each is greyed when there is nothing to step to. Discard draft — clears the text, staged attachments and a pending reply; one Undo brings the text back. While a message is being edited the row reads **Cancel edit** and does what `Esc` does: the edit is dropped and the draft it set aside comes back, history and all. |

**Message menu** — right-click, long-press, or the hover bar's ⋯. Same shell, no formatting: you are not editing text here.

| Group | Entries |
|-------|---------|
| `link` | Open link (↗, the browser chosen in `[links] browser`), Copy link — shown only when the right-click landed on a link, and listed first because the link is the most specific thing under the pointer |
| `respond` | Reply, React, Reply in thread |
| `clipboard` | Copy message text, Copy as quote, Select text (mobile only) |
| `selection` | Search web for "…", Copy selected text — shown only when text is highlighted **inside that message** |
| `save` | Save to Photos (mobile only), Save as file — image messages only |
| `event` | View raw event, Edit, Delete — Edit and Delete are greyed on someone else's message |

A row in the thread panel opens the same message menu without Reply in thread, Edit and Select text: it is already a thread, threads take no edits, and Select text targets the timeline's DOM. Its selection and link rows work as in the timeline.

The link rows are desktop only: a long press on a link is left to the platform's own link callout, so it never opens the message sheet.

The room-list, space-strip, section and overflow menus use the same shell with a header and plain separators.

On touch the menu redocks as a **bottom sheet**: full-width, docked to the viewport edge, 44px rows, sticky header, shortcut hints hidden. Inside the compose field, touch keeps the platform's native selection callout instead — the OS long-press UI is what users expect there — which is why the compose surface counts as pointer reach but not touch reach in the parity model.

### Room Dialog

One tabbed dialog covers everything about a room: **Info** (read-only facts,
mute, raw state, leave), **Settings** (name, topic, your name in this room,
conversation type, access), **Emoji** (the room's emoji/sticker packs — see
[Pack management](#pack-management)),
**Members** (invite, and kick/ban where your power level permits) and
**Permissions** (power levels). `:info` and `:roomsettings` are two doors into
it; on mobile it shows the tab list first, like the settings dialog.

**Space settings** (`:spacesettings`) is the same dialog for a space — a space
is a room — with the tabs **General** (name, topic, facts), **Children** and
**Emoji**. Both are a `RoomTabsDialog` (`src/ui/room/RoomTabsDialog.ts`) over
their own tab registry (`room/registry.ts`, `space/registry.ts`) using the
`RoomTab` contract; space settings used to keep its own copy with its tabs
hard-coded in three switchyards. In both, as in Settings, `Tab` moves to the
next tab and `Shift+Tab` to the previous one (it used to be a second "next").

It replaces a pair of dialogs that both stated name, topic, members, encryption
and directness while only one could change any of it — and that kept mute, leave
and raw state on the info side alone, which the mobile layout hid entirely.

Moderation controls render against the account's own power level rather than
unconditionally. Matrix requires strictly greater power to kick or ban and never
permits acting on yourself, so a room where everyone sits at the default offers
nothing — a button the homeserver will refuse is worse than no button, because
the user cannot tell a permission problem from a bug.

**Fields save themselves** (`src/ui/settings/commit_field.ts`) in the Settings
tab and in space settings: a text field on Enter or when focus leaves it, a
select as soon as it changes, each with its own status line underneath
(unsaved / saving / saved / the error). Esc in an edited field undoes the edit;
in an unedited one it closes the dialog. There used to be a `[save]` per section
— three in this tab — and Enter did nothing, so a new nickname typed, "saved"
with the nearest button (which belonged to the section above) and closed saved
nothing and said nothing. The Access selects show the room's current join rule
and history visibility (read from its state), where they used to show defaults
and their `[save]` wrote both — so changing one could quietly change the other.
Closing a dialog blurs its focused field first, so a pending edit commits even
where clicking the close button does not take focus (macOS WebKit). The
Permissions tab keeps one `[save]`: power levels are a batch you apply
together.

**Your name in this room** is your own `m.room.member` `displayname`, which
starts as your global name and may differ per room (`:myroomnick` does the
same). Clearing it writes the global name back rather than dropping the field —
a member event with no `displayname` shows as the bare user-ID localpart.

### Invites

Pending invites (rooms in the invited state) are listed by `get_invites` from
the stripped state the inviting server shared — name, topic, avatar, address,
the inviter, and the invite's own `is_direct` flag — with no HTTP. They refresh
with the room list on every `quark://sync/rooms`, into `AppState.invites`, which
drives the status line's count and an open dialog, so an invite answered on
another device disappears here too. One that arrives while the app runs raises
a toast ("Carol invited you to rust-lang", "Dave wants to chat", or "3 new
invites"); the first load after starting is never announced.

The **invites dialog** (status line button, `:invites`, the palette) lists each
with **[accept]** and **[decline]**; `j`/`k` move, `Enter` accepts, `x` declines.
A nameless DM invite is shown as its inviter. Accepting joins (the SDK marks a
DM invite as direct in `m.direct` as it joins), refreshes, and goes there — the
room, or for a space, the space — closing the dialog. Declining leaves the room
and keeps the dialog open on the rest. A failed answer leaves the row usable.

### Settings Dialog

Opened via `:settings` or the settings UI affordance. The dialog has eight tabs, rendered in this order:

| Tab | Contents |
|-----|----------|
| **General** | Theme selector, notification toggles, send-key behaviour, read-receipt toggles, typing-notice toggle, confirm-redact toggle, the browser links open in (desktop) |
| **Account** | Devices & Verification — see below |
| **Media** | Image auto-load, max dimensions, cache-size limit |
| **GIF** | Provider (Klipy / Giphy), API key, content rating |
| **Emoji** | Shortcode autocomplete toggle, minimum-character threshold; your own pack; favorite packs — see [Pack management](#pack-management) |
| **Notifications** | Enable / preview / sender toggles, push controls, test notification |
| **Themes** | Theme picker, custom themes (with the folder's path on desktop), import from a theme link |
| **About** | App version, Quark on GitHub link, Updates section (desktop only — see below) |

The tab strip never scrolls horizontally; long option text is constrained within each tab's panel.

#### Account tab — Devices & Verification

- **Session list** — all devices registered on the account, each showing: display name, last-seen timestamp + IP address, and a trust badge (verified / unverified / unknown).
- **Rename device** — edit the display name of your current device or any other session.
- **Remove session** — delete another device; requires password re-authentication (UIAA).
- **Verify another user** — enter a `@user:server` Matrix ID to initiate SAS emoji verification with that user's device.
- **Reset cross-signing** — regenerates cross-signing keys; requires password re-authentication (UIAA).
- **Key backup status** — read-only line showing whether backup is enabled and whether a backup exists on the server (`Backup: enabled/disabled · on server: yes/no`). Enabling or restoring key backup from the settings UI is not yet supported, and neither is entering a recovery key. A device gets the backup key only from another of the user's sessions, which sends it after a successful self-verification. From then on, a message that arrives through `/sync` and won't decrypt has its room key fetched from the backup (`BackupDownloadStrategy::AfterDecryptionFailure` in `matrix::client::client_builder`). History loaded through `room.messages()` doesn't: that needs Quark to call `Backups::download_room_key` itself.
- **Prompt to verify on startup** — toggle (moved here from General).
- **Log out** — ends the current session and returns to the login screen.

#### About tab

Shows the running app version, a "Quark on GitHub" link (opens like any other link, see `[links]`), and the **Updates** section. The Updates section (release channel dropdown + auto-check toggle) is shown on **desktop only**; it is hidden on mobile, where in-app updates are not supported.

---

## Matrix Feature Support

### Core Protocol
- [x] Login: OIDC (MAS) + legacy password + SSO
- [x] Sync: two protocols, chosen by `[sync] mode` (`auto` | `sliding` | `classic`, default `auto`; also
      Settings → General → Sync and `:set sync_mode=…`). Changing it restarts the sync loop.
  - **Classic** — v3 `/sync` long-poll against a server-side filter (20 timeline events per room), resumed
    from a persisted `since` cursor.
  - **Sliding Sync (MSC4186)** — `auto` uses it when `/versions` advertises `org.matrix.simplified_msc3575`
    (stable flag preferred); `sliding` forces it, on the unstable endpoint if nothing is advertised. If
    `/versions` can't be read at launch, the session keeps the protocol it last used. Until Sliding Sync has
    worked once in a run, a 404/405/`M_UNRECOGNIZED` drops the loop back to classic sync for that run, and so
    (under `auto` only) do three refusals in a row — a 4xx error from the homeserver itself, or a response
    that can't be parsed. 5xx, 429 and a proxy's non-JSON error page are a server that is down or busy, not one
    that lacks Sliding Sync, and only back off.
  - Both protocols sit behind one `SyncSession` (`matrix/sync/`): `open` with a protocol and a purpose (the
    warm loop, which long-polls, or a push wake, which never does), then `next` for each response. The warm
    loop (`sync::run_warm`) and a push wake drive the same session type; backoff, fallback and how often to
    retry are theirs. The warm loop's classic requests are at least a second apart, as the SDK's own sync loop
    had them; it tells the frontend the connection is lost (`quark://sync/connected`) after two failures in a
    row, not one, so a single dropped poll — the first after waking from sleep — shows no toast.
  - The Sliding Sync connection (`matrix/sync/sliding.rs`, ID `quark`) has one list, `all_rooms`: every joined
    and invited room, spaces included, sorted by recency and grown 50 rooms per request until it covers the
    account (growth steps are answered at once; the loop long-polls only after that). Each room carries 20
    timeline events and the state the app reads from the store: name, topic, avatar, canonical alias,
    encryption, create, tombstone, join rules, history visibility, power levels, pinned events, member hints,
    every `m.space.child` / `m.space.parent`, every `im.ponies.room_emotes`, and members **lazily** (`$ME` +
    timeline senders). The member list fetches the rest from `/members` on open; a DM's partner avatar falls
    back to the room's heroes when their member event isn't stored. Extensions: to-device, E2EE, account
    data, receipts, typing.
  - The SDK turns each Sliding Sync response into the same shape as a classic one before running event
    handlers, so `events.rs` and everything downstream is shared. Room-list changes are read from the SDK's
    room-update broadcast plus a global account-data handler (`room_list_watch::SyncTap`), which the SDK feeds
    for both protocols.
  - The position is persisted after every response (`share_pos`), so a relaunch or a push wake resumes the
    connection rather than starting it over. `M_UNKNOWN_POS` (the server forgot the connection) opens a new
    connection, from the list's first batch; the first time at once, then with backoff until a response
    succeeds.
  - **Starting over.** A session that doesn't resume — a forgotten connection, or a protocol switch — re-sends
    each room's latest events. The time of the last successful sync is kept in the store
    (`tel.quark.last_synced_ms`); re-sent events older than that were delivered then, so they don't notify
    (`events::raise_catch_up_floor`, the same gate as the startup catch-up; a push wake applies it to its own
    collector). Newer ones were never delivered and notify as usual. The SDK drops a forgotten connection's
    position at once, so the start-over is also kept in the store (`tel.quark.restart_floor_ms`) until a
    session syncs: a push wake that opens the new connection before the warm loop could still applies the
    floor.
  - The store records which protocol the warm loop last synced with (`tel.quark.sync_protocol`), written after
    a session's first response. A push wake syncs with that protocol — a cold wake has no config or
    `/versions` to decide with, and a classic wake from the classic token a Sliding Sync session left behind
    would replay everything since.
  - Known gap: Synapse's Sliding Sync has no presence, so other users' presence does not update live under
    Sliding Sync.
- [x] E2EE: Megolm via Vodozemac, cross-signing, key backup (SSSS)
- [x] Device verification: SAS emoji (to-device; QR is not built — matrix-sdk's `qrcode` feature is off,
      so requests are accepted advertising `m.sas.v1` only)
  - Each flow is driven by a backend watcher (`matrix/verification.rs`) on the SDK's request/SAS state
    observables; it emits `quark://verification/state` (`VerificationUpdate`: flow ID, role, phase
    requested → ready → started → accepted → keys_exchanged → confirmed → done | cancelled, emoji, cancel
    code/reason) and logs every transition at INFO. The UI (`app/actions/verification.ts`) shows one flow,
    keyed by flow ID, merges updates monotonically, and has no client-side timeout (the SDK's apply:
    10 min per request, 1 min per SAS step).
  - The responder starts SAS right after accepting; the initiator accepts the other side's start
    automatically and only starts SAS itself if none arrived 5 s after the request turned ready.
  - The SDK allows one flow per user and cancels old *and* new when a second appears, so every abandoned
    flow is cancelled for real (request and SAS), a new request first cancels earlier live flows with that
    user, and picking a device that already sent us a request accepts that request instead. A failed
    send (`ready`, SAS start, MAC) cancels the flow too, and so does any accept/confirm the UI reports
    as failed.
  - Closing the dialog (Esc, `[x]`, backdrop, Android back) cancels a live flow with `m.user`. Only
    "They Don't Match" at the emoji step sends `m.mismatched_sas`.
  - `quark://sync/verification_request` fires only for requests the SDK holds in an answerable state.
    A request the SDK dropped because this session didn't have the sender's device keys yet is cancelled
    back to the sender (`tel.quark.unknown_device`) and the keys are re-queried so a retry works; one
    dropped for any other reason is cancelled with `tel.quark.request_dropped`.
  - A request from a *different* user while a flow is live never replaces it (anyone can send one): a
    toast names the requester, and the request opens when the dialog closes, if it is still waiting.
  - An incoming request dismisses the startup "verify this session" prompt and the device picker; the
    prompt is not shown while a flow is live.
- [x] Room and space creation (in a space, with access/encryption), join, leave, invite, kick, ban
  - An invite sends the invite and nothing else. matrix-sdk 0.20 turns room-history sharing on invite
    (MSC4268) on by default; `matrix::client::client_builder` deliberately turns it off, as 0.9 had it.
    With it on, every invite would first download the room's keys from backup, upload them as an encrypted
    bundle and send that to each of the invitee's devices, and any failure along the way cancels the
    invite; joining after an invite would accept such a bundle too.
- [x] Pending invites: list, accept, decline, live count and new-invite toast
- [x] Per-room display name (`:myroomnick`)
- [x] Reordering rooms within a space (`m.space.child` `order`, minimal writes)
- [x] Room directory & federated room search
- [x] In-room message search — header search box (`:search`) with four tiers: loaded window (instant) · local cache (the search index, else every event the matrix-sdk event cache has stored on disk for the room, read straight from the store chunk by chunk, newest first, up to 50 000 events, returning the newest 1 000 matches; that walk also seeds the index, after which the index alone answers for the room until it is cleared or the app restarts — unless the room still holds events that could not be decrypted yet, which the SDK may decrypt in its store later without the index seeing them: then the room is not marked seeded, an undecryptable event arriving over sync unmarks it, and the next zero-hit search walks the cache again; offline; the cache stats in the debug viewer and Settings count every stored chunk too — the per-room stats by the same walk, the all-rooms totals from chunk metadata — #189) · back-to-date · entire history. Server tiers stream results one page at a time (bounded memory) and are cancelable.
- [x] Spaces: hierarchy display, space-scoped room lists, restricted joins
- [x] Room-list tabs: built-in and custom, filtered, grouped and sorted; synced as account data
- [x] Room tags (`m.tag`): favourite, low priority, user tags
- [x] Threads (m.thread relation) — replies carry media and MSC2530 captions,
      converted by the same code path as the main timeline. Replies *inside* a
      thread are sent as MSC3440 threaded replies (`m.thread` carrying a real
      `m.in_reply_to`, `is_falling_back: false`) and rendered with the reply
      banner, fallback stripped. The thread timeline is the root plus its
      `m.thread` relations (`/relations`, paged to the end), in server order,
      undecryptable replies kept as such. It used to be the last 100 room
      events filtered to the thread, which lost every reply further back. The
      root is fetched alongside the first page and each page is decrypted at
      once; a page retries a network failure a few times. If one still fails
      (or the thread runs past 50 pages), the pages already read — the newest
      replies — are shown with a notice above them, and the room keeps its
      count; only a failed first page fails the load (see *Threads* under UI
      Design for the interaction model)
- [x] Rich replies (m.in_reply_to) — every reply gets its banner, even when the
      original is outside the loaded window: the preview is looked up in the
      page, then the whole buffer, then a cache of fetched originals, and
      otherwise drawn as "loading original message…" while `get_event` fetches
      it (at most four at once; "original message unavailable" if it is gone).
      An undecryptable reply keeps its banner, since `m.relates_to` is
      cleartext; a thread's `is_falling_back` pointer is not a reply. Clicking
      the banner jumps to the original — scrolling if loaded, else loading its
      context, else opening its thread if it is a thread reply
- [x] Sending in order — a room's messages (text, thread replies, stickers) go
      out one at a time, in the order they were sent (`src/ipc/send_order.ts`).
      Sent concurrently, they were scrambled by the homeserver's rate limit:
      Synapse allows a burst of ten events and one every few seconds after,
      answering the rest with 429s that matrix-sdk retries each on its own, so
      they landed in whichever order their retries won. Attachments and GIFs
      wait for the sends before them but hold up none after: their slow part is
      the upload (or the GIF's download), and queued like a message one held
      every message typed after it until the upload finished. Reactions are not
      queued — their order carries no meaning
- [x] Reactions (m.annotation) — Unicode + custom emoji. Hovering a chip, in
      the timeline or the thread panel, lists who reacted with that key, in the
      same themed card as the read receipts' reader list (at most 15 names,
      then "and N more"; `src/ui/UserListCard.ts`)
- [x] Message editing & redaction — an edit re-runs the outgoing formatter, so
      `m.new_content` keeps the HTML `formatted_body` and custom emoji survive
      the edit instead of degrading to literal `:shortcode:` text. The edit
      history dialog fetches the `m.replace` relations and decrypts each one,
      as the thread panel does; only a revision whose key we lack shows as
      "unable to decrypt"
- [x] Read receipts (public m.read + private m.read.private) — displayed Element-style as shifting, overlapping avatars at the bottom-right of each other user's last-read message (seeded on room open via `get_room_receipts`, updated live). Settings toggles: "send my read receipts" (private-only when off) and "show others' read receipts".
      Placement (`src/ui/receipt_placement.ts`) goes by timeline order wherever
      it can. Local echoes carry the client clock and federated events can
      arrive stamped earlier than what's already shown, so timestamps aren't
      monotonic. A receipt sits on the event it names. Only a receipt naming an
      event not in the timeline (a reaction, an edit) falls back to time: it
      sits on the latest message stamped at or before the receipt's time, found
      through a timestamp-sorted index that is rebuilt whenever a message
      object changes (a reload replacing an echo's clock with the server's). Sending implies reading:
      homeservers send no receipt with a message, so a reader whose own message
      comes later moves to it. If that message is outside the rendered window,
      the avatar stays on the explicit receipt rather than vanishing. The
      timeline reconciles clusters in one microtask after any change to the
      buffer, the window or receipt state. Unchanged clusters are left in
      place, so a hovered reader list survives incoming messages. An open
      reader list follows its cluster as the timeline scrolls and closes once
      the cluster is out of view.
- [x] Typing indicators (`m.typing`), both ways.
    - **Sending**: Insert-mode edits to the compose box announce typing.
      `app/typing.ts` owns the schedule: an announcement goes out on the
      first keystroke and is renewed every 3 s while keystrokes continue, and
      the keystrokes in between make no call at all. The backend's
      `set_typing` sends exactly what it is asked, each announcement lasting
      4 s on the server (the same timings as matrix-sdk's
      `Room::typing_notice`, which it bypasses: that throttle, started a
      moment after the frontend's, would drop some of the renewals and let
      the announcement lapse mid-sentence). The announcement is withdrawn when
      the message is sent, the box is emptied, Insert mode is left, the room
      changes or an edit starts, unless it has already lapsed. Editing a sent
      message announces nothing. Requests go one at a time, so a stop never
      overtakes the start it withdraws. Settings → General → Typing
      (`general.send_typing_notifications`) turns announcing off, in the
      frontend (no calls) and in the backend (enforced, failing closed if the
      config can't be read). Others' typing is still shown.
    - **Receiving**: the latest list is kept for every room, not just the
      open one, because the server pushes it only when it changes. A room
      opened mid-sentence shows the dots straight away. A room's list is
      dropped when the room leaves the room list (left, kicked or banned),
      since no update will come to correct it. The server's list includes
      the reader; the backend drops them using the session's own user ID.
      The indicator follows the open room, clearing when none is open, and
      names are display names: "A is typing…", "A and B are typing…",
      "A, B and C are typing…", "A, B and N others are typing…".
- [x] Presence (when homeserver enables it; classic sync only — see *Core Protocol*)
- [x] Authenticated media (MSC3916)
- [x] Room summary previews (MSC3266)

### Custom Emoji & Stickers (MSC2545 — im.ponies)

Full compatibility with Cinny, FluffyChat, Nheko, and SchildiChat.

**Pack sources:**
- `im.ponies.room_emotes` — room state events, one pack per state key (`""` is
  the default pack). A room's packs, **and the packs of every joined space
  containing it** (directly or through subspaces, nearest first), are usable in
  it — a space's packs are the space's emoji.
- `im.ponies.user_emotes` — account data: the personal pack (one per account;
  a non-standard `{ packs: {…} }` form is still read, and shown read-only)
- `im.ponies.emote_rooms` — account data: favorite room packs, usable in every room
- Packs distinguish emoji (`usage: ["emoticon"]`) from stickers (`usage:
  ["sticker"]`); an image without `usage` inherits its pack's, a pack without
  one is both

**Which pack wins a shortcode:** `get_emoji_packs` returns packs in the order a
shortcode resolves — the room's own, then its spaces nearest first, then the
personal pack, then favorites (a favorite that is also the room's or a space's
pack is listed there once, marked favorited). The first pack holding a
shortcode wins it: the emoji picker, the reaction picker and `:shortcode`
autocomplete list each shortcode **once**, the winner, so what is picked is what
a typed `:shortcode:` sends; the losing image stays visible in its own pack's
editor. (The sticker tab is not deduplicated — a sticker is sent by its exact
URL.) The shortcode → mxc map the outgoing formatter reads is **per room**
(`_shortcodeToMxcByRoom`), replaced on each load: it used to be app-wide and
never cleared, so a space pack's emoji loaded in one room still became an image
in rooms outside the space. A room whose packs have not loaded yet — a message
sent right after switching to a room not opened before — resolves through
`_shortcodeToMxcEverywhere` instead: only the packs that apply in every room
(the personal pack, then favorites), as the newest load of any room found them.
So the personal pack's `:mine:` never goes out as text, and a room or space
pack still never resolves outside the rooms it applies to.

**Sending custom emoji in messages:**
- User types `:shortcode:` → autocomplete resolves from available packs; the
  emoji picker inserts the same `:shortcode:` text
- Sent as `formatted_body` HTML: `<img data-mx-emoticon height="32" src="mxc://..." alt=":shortcode:" title=":shortcode:" />`
- Plain `body` contains `:shortcode:` as fallback
- Format field: `org.matrix.custom.html`

**Sending stickers:**
- The emoji picker's Stickers tab (compose box only; keyboard-navigable grid) sourced from packs with `usage: ["sticker"]`
- Sent as `m.sticker` event with `url` (mxc://), `body`, and `info` (mimetype, dimensions, thumbnail)
- Rendered in timeline at larger size than emoji, standalone (not inline with text)

**Custom emoji in reactions:**
- Reaction key is the emoji's `mxc://` URL — the convention MSC2545-aware
  clients such as Cinny use
- The chip resolves the image from the shared thumbnail cache; an mxc key whose
  image is not loaded is downloaded for display
- A custom emoji with no `mxc://` source (a pack storing a plain URL) reacts
  with its `:shortcode:` as text

**Custom emoji in replies:**
- Reply preview renders custom emoji images inline
- `<mx-reply>` fallback contains `:shortcode:` text

#### Pack management

Packs are managed in three places, all with one editor (`src/ui/packs/PackEditor.ts`):

| Where | What |
|---|---|
| Settings → Emoji | **Your pack** (the personal pack) and **Favorite packs** (each with where it lives — "not joined" for a room since left, whose pack keeps working from the state the store kept — and `[remove]`) |
| Room dialog → Emoji | The room's packs |
| Space settings → Emoji | The space's packs — usable in every room of the space |

The editor shows a pack's images as a grid; picking one opens its fields:
**shortcode** (rename), **use** (pack default / emoji / sticker / both) and
**description** (alt text), with `[use as pack icon]` and `[delete]`. The header
holds the pack's **name**, `[upload icon]`, its **default use**, **use in every
room (favorite)** for a room/space pack, and `[delete pack]`. `[+ add images]`
takes several files: each is uploaded (unencrypted — other clients fetch pack
images by plain `mxc://` URL), then all go into the pack in one write, each
under a shortcode derived from its filename and unique in the pack; failures
are listed. A room's Emoji tab has a **new pack** field (Enter creates it,
under a state key slugged from the name). Fields save themselves, as elsewhere
in the settings dialogs — except that one: a new pack is a state event every
member sees, so it is created on Enter only, never from a name left in the
field when focus moves or the dialog closes (`commitOnBlur: false`). Once a grid cell has focus, arrows / `hjkl` move and
`x` / `Delete` delete after a confirmation; reaching the grid is by click/tap,
as for every settings field (in-tab keyboard movement is #156).

Without the power level to send `im.ponies.room_emotes` the room's packs are
shown read-only — a control the homeserver would refuse is worse than none —
but can still be favorited, which needs no room power. Deleting a pack writes
`{}` (state can't be removed) and drops it from favorites. The delete has
succeeded once `{}` is written: a favorite that then can't be dropped is logged
and stays listed in Settings → Emoji to remove, rather than failing a delete
that already happened (the tab would keep showing the pack). A favorites entry
that isn't an object of state keys (`"!room": true`, another client's doing)
is read as the room's default pack (`""`) everywhere — listed, shown as
favorited, and removed by `[remove]` — through one helper,
`favorite_state_keys`.

Shortcodes Quark creates or accepts on rename are `[A-Za-z0-9_+-]+`, the
characters the outgoing formatter recognises in `:shortcode:`; packs from other
clients may hold others, which are shown but can't be typed.

**Every edit is its own backend operation** (`src-tauri/src/matrix/packs.rs`,
thirteen commands): read the pack **from the server** (not the local store),
apply that one change to the raw JSON with a pure function, write it back —
under a per-pack lock, so two quick edits can't both start from the state
before either. The pack an edit returns is built before that lock is released,
its favorite flag taken from the store rather than asked for (an edit never
changes it, and the editor keeps its own); the editor draws an edit's answer
only if no later edit's answer has been drawn. An edit used to fetch the
favorites after releasing the lock, so a slow answer could land after the next
edit's and draw the pack as it was between the two — a rename undone on screen. Patching raw JSON keeps every field Quark doesn't model
(`info`, `attribution`, other clients' extensions); the fresh read keeps an
edit from overwriting a change another client, or another room admin, made
while the dialog was open. A room-pack write reaches the store only when sync
echoes it, so the write is remembered for up to two minutes and preferred over
the store until the store agrees (the same remedy as space-child ordering) —
otherwise a second edit right after the first would show the first undone,
and the pickers would lag. After any edit the pickers' cached packs are
dropped (`invalidateCustomEmoji`) and autocomplete reloads.

### GIF Search

Discord-style integrated GIF search, accessible from insert mode or command bar.

**Providers (configurable in quarkrc):**
- Klipy (default) — `set gif_provider=klipy`
- Giphy — `set gif_provider=giphy`
- Content rating filter: `set gif_rating=pg` (g / pg / pg-13 / r)

**UX flow:**
1. User presses `Ctrl-g` (insert mode) or runs `:gif <query>`
2. A search overlay appears with a text input and a grid of GIF thumbnails
3. Thumbnails are animated previews (low-res for performance)
4. Navigate grid with `j/k/h/l`, search with `/`, send with `Enter`
5. `Tab` to load more results, `Esc` to dismiss
6. Selected GIF is uploaded to the homeserver as media and sent as an `m.image` event with `info.mimetype: "image/gif"` — this avoids linking to external URLs that may break or track users

**Backend:**
- Rust backend handles API calls to Klipy/Giphy (API keys stored in config)
- Keys are bring-your-own: set one in Settings → GIF or as `[gif] api_key` in
  config.toml (the default is empty). `search_gifs` trims the key and, if it is
  empty, fails before any network call with "No Klipy API key set. GIF search
  needs your own key: …" (naming the active provider) instead of the
  provider's bare HTTP error — an empty Klipy key otherwise yields a
  `/api/v1//gifs/search` 404.
- Downloads selected GIF, uploads to homeserver via media API
- Caches recent search results and thumbnails locally

### Emoji Picker

One picker serves both places an emoji is chosen: the compose box (`Ctrl-e`,
`:emoji`, the compose bar's emoji button, `:stickers` for its Stickers tab) and
reactions (`e`, the hover bar's and long-press sheet's **React**). There is one
`EmojiPicker` instance; each opener hands it an `EmojiPickerContext`, and that
interface is the complete list of what the two may differ in:

| | Compose box | Reaction |
| --- | --- | --- |
| A pick | inserted at the caret: the glyph, or `:shortcode: ` for a custom emoji (the outgoing formatter turns it into `<img data-mx-emoticon>`) | sent as an `m.annotation`: the glyph, or the custom emoji's `mxc://` URL |
| Tabs | Emoji, Stickers, GIF | Emoji only |
| Free text | — | `Enter` on a query nothing matches, or `Shift-Enter` on any query, reacts with the text as typed (a reaction key may be any string) |
| Desktop placement | docked above the compose bar | beside the message, flipped above it when there is no room below |

Everything else is shared and lives in one place each: the emoji model in
`emoji_catalog.ts`, the panel (search field, category bar, grid) in
`EmojiBrowser.ts`, the keys of every tab in `picker_panel.ts`, and the room's
custom emoji in `actions/custom_emoji.ts`, which `:shortcode` autocomplete
reads too. Custom emoji thumbnails, there and everywhere else they are drawn
(inline in messages, reaction chips), download through one
`resolveEmojiThumbnail`, so a thumbnail two surfaces want at once is fetched
once.

The picker itself is a host for tabs: the Emoji and Stickers tabs are each a
`PickerPanel` (`EmojiBrowser`, `StickerBrowser`), and both route their keys
through `routePanelKey`. The host shows a panel, focuses what it opens on, and
owns the plain `Tab` that moves between them. The two tabs once kept their own
copies of the key handler, and fixes to one did not reach the other.

**Why it is built this way.** The compose and reaction pickers were two
components that had been "unified" more than once by copying logic across, and
drifted apart each time. The compose picker built its entries from the emoji
categories (keywords and aliases included) one category at a time; the reaction
picker built its own list from the autocomplete table — one row per alias, so it
needed a glyph dedupe and never matched an alias or a keyword — with its own
category sets, its own custom-emoji loader keyed differently, and its own
navigation. `emoji_picker.test.ts` and `EmojiPicker.test.ts` now open both
contexts and require the same listing, the same search results and the same
keyboard walk, and pin the context's fields, so a behaviour specific to one
context has to be added to `EmojiPickerContext` on purpose.

**Listing.** The grid scrolls through every section under its own header:
*Common* (👍 👎 ❤️ 😂 🎉 🚀 👀 🤔 💯 ✅ 😮 😢, pinned in that order), then each
custom pack of the room and the account (one section per pack, its first emoji
as the category icon), then the built-in categories in Unicode order. Each glyph
is listed once, compared with variation selectors stripped; the common ones also
appear in their home category. The category bar follows the scroll; a category
button does what `[`/`]` do, jumping to its section and focusing that section's
first emoji, so the next key acts from there. A rebuild (the room's packs
changed) keeps focus on the same emoji in the same section.

**Search.** The query is split on whitespace and every term must match; a
term's leading `:` or `/` and trailing `:` are ignored, so `:joy:` and `joy` are
one search. Emoticons keep theirs: when what the colon wraps cannot begin a
shortcode (`:/`, `:)`, `:-D`) or is a lone capital or digit (`:D`, `:P`, `:3`,
`D:`), the term is kept as typed, matches nothing, and `Enter` reacts with it as
text rather than with whatever emoji starts with `d`. A term matches, best first: the primary shortcode exactly; an alias or
the glyph exactly (variation selectors ignored either side); a CLDR keyword
exactly; the start of a shortcode or alias; anywhere in one; the start of a
keyword. An entry ranks by its worst-matching term, ties in listing order.
Custom emoji match on shortcode (case-insensitively) and the words of their
`body`. `Enter` in the field picks the first result, which is marked while the
field has focus.

**Keys.** The search field owns its typing: only `Enter`, `Tab`/`↓` (into the
grid) and `Esc` (close) act there. In the grid every key resolves through
`keymapManager.resolveKey(key, "picker")`, so `pmap` rebinds it: `nav-*` move
by rows that respect the section headers (up off the first row returns to the
search field), `jump-top`/`jump-bottom`, `select` (`Enter`, `o`),
`picker-search` (`/`), `picker-prev-section`/`picker-next-section` (`[`/`]`) and
`close`. `Space` on a cell picks it, as a literal rather than a keymap action:
the leader is Space by default, and with any `<leader>` mapping the keymap
would read it as the start of a sequence. `Tab` from the grid moves to the next
tab in the compose box and back to the search field for a reaction; `Shift-Tab`
returns to the search field. `Esc` (or `Ctrl-[`) closes the picker from
anywhere in it. Only Ctrl/Cmd chords are ignored as picker keys: a key typed
with AltGr (which Windows reports as Ctrl+Alt) or macOS Option is the character
it produces, so `[`/`]`/`/` work on layouts that need those modifiers to type
them. Keys that belong to an input method's composition (`isComposing`, or
WebKit's keyCode 229) are left to it, so the Enter that commits a conversion
neither picks a result nor sends the half-typed text. The Stickers tab routes
its keys the same way; when the room's stickers arrive while one has focus,
focus stays on that sticker if it is still listed, else moves to the first.

**Opening and mobile.** Both contexts open on the search field, so typing finds
an emoji at once. In mobile mode both open as a bottom sheet with nothing
focused that would raise the soft keyboard — the search field is a tap away —
with larger cells and no key hint.

### Emoji Shortcode Preview

When the user types `:` followed by characters in insert mode, an inline autocomplete popup appears:

```
:> I think this is :aweso|
  ┌──────────────────────────┐
  │ 😎  :awesome:            │  ← Unicode emoji
  │ [img] :awesome_face:     │  ← Custom emoji (shows image)
  │ 🌟  :awesome_star:       │
  └──────────────────────────┘
```

- Each row shows the emoji **image or glyph** alongside the `:shortcode:`
- Custom emoji display their actual `mxc://` image thumbnail (small, inline)
- Unicode emoji display the native glyph
- List updates as user types, fuzzy-matched against all available packs
- `Tab` / arrow keys to select, `Enter` to insert, `Esc` to dismiss
- Triggered after `shortcode_min_chars` characters (default: 2, configurable via `set shortcode_min_chars=2` in quarkrc)
- Sources: Unicode emoji database + `im.ponies.user_emotes` + `im.ponies.room_emotes` from current room

### Links

Every anchor a message can produce — auto-linkified plain text, an `<a>` in a
sanitised `formatted_body`, the same in a thread reply or after an edit — is
styled and activated by one shared path (`src/app/links.ts`), so a markdown link
whose label is not itself a URL looks and behaves like every other link.

On the sending side, the compose box's inline markdown (`src/app/markdown.ts`)
turns `[label](url)` into `<a href>` in the `formatted_body`, leaving the
markdown source in `body` as the plain fallback. Only `http(s)`, `mailto` and
`matrix` targets link; anything else stays literal text. Consecutive lines
starting with `>` become a `<blockquote>`, whose content is parsed like a
message of its own, so `> > a` nests (32 levels at most) and a fence can sit in
a quote; no `<br>` touches the block. Whenever a message has a
`formatted_body`, its newlines go out as `<br>` — except inside a code block
(see Code Blocks) — because other clients render that HTML normally and a bare
newline would collapse to a space.

Activation is a **single capture-phase guard on the document**, not a listener
per anchor. Left click and middle click both open the URL in the browser (the
system default, or the one set in `[links] browser`)
and cancel the in-window navigation; middle-click `mousedown` is cancelled too,
since the engine starts navigating (and autoscroll) before `auxclick` fires.
Modifiers are ignored on purpose: "open in a new tab" means nothing in a
single-window WebView, so every activation lands in the same place. Anchors with
`download`, and any non-http(s) href, are left alone. Only the mobile WebView
gets `target="_blank"` — on desktop it makes wry open the URL itself, which
alongside `openExternalUrl` opened every link twice.

### Code Blocks

**Sending.** In the compose box, a line of three or more backticks or tildes
opens a fenced code block, and a line of at least as many of the same
character closes it, as in CommonMark (`src/app/markdown.ts`). The first word of
the info string becomes `class="language-<word>"` when it fits
`[A-Za-z0-9_+#.-]+`. The block goes out as
`<pre><code class="language-nix">…</code></pre>` with its newlines kept literal,
and `body` keeps the markdown source. Code, whether a fenced block or a
`code span`, is never parsed: `**`, `||` and `:shortcode:` (Unicode or custom)
stay as typed in both bodies, so a Nix lambda `a:b:a+b` doesn't become
`a🅱️a+b`. A fence can sit in a `>` quote. An unclosed fence runs to the end of
its container (the message, or the quote it sits in), except a lone opener
with nothing after it, which stays text. A message that opens with an indented
fence keeps that indent when the compose box trims it, since the indent is
what gets stripped from the block's lines. One blank line between a block and
the text beside it is dropped from the `formatted_body`, because the block's own
edges already break the line; a line of only spaces or tabs counts as blank.

With the caret inside an open top-level fence, a bare Enter inserts a newline
instead of sending (Ctrl/Cmd+Enter still sends). While the caret or the end of
the text is inside one, the shortcode and mention autocompletes stay shut:
each one claims Enter while it is open, and a completion is written at the end
of the text. A URL inside code gets no preview card (in bodies up to 8 KB; past
that the code isn't parsed for it).

**Rendering.** Every surface that renders a `formatted_body` goes through
`renderFormattedBody`, so the timeline, inline threads, captions, edits and the
local echo all highlight each `<pre><code class="language-…">` with
highlight.js (`src/ui/code_highlight.ts`). Only a block that names its language
is highlighted. There is no auto-detection (Element doesn't auto-detect by
default either), because guessing paints prose as code. The grammars are a
curated set of about sixty, and the core and each grammar are lazy chunks
fetched on first use. Fence names resolve through a static alias table (`sh`,
`js`, `toml`, `nixos`, `c++`, …). `shell` goes to bash, which is what GitHub
means by it, rather than to highlight.js's shell-session grammar, which keeps
`console`. highlight.js 11.12.0's nix grammar drops the first letter of an
attribute at column 0 (`inputs = {` came out as a plain `i`), so the loader
patches that rule until upstream fixes it.

Messages written as code before Quark had fence support get the same code
blocks. Message text goes through `renderMessageText` on every surface, the
in-place edit included, and it handles the two shapes those messages took.
(A media caption with no `formatted_body` doesn't go through it, and stays
plain text.)

- **Plain text.** A fenced message whose text matched none of the inline rules
  went out with no `formatted_body`, and bots and bridges still send code that
  way. `renderPlainBody` draws the body's top-level fences as
  `<pre><code class="language-…">`, built with the DOM. Only fences plain text
  means as code count: backticks followed by nothing or one language name, and
  closed. A plain body isn't markdown, so a `~~~ news ~~~` header, an underline
  or a fence line followed by prose stays text, as do its `>` lines and `**`.
  A body with more than 64 fences stays text.
- **Mangled HTML.** The old formatter ran its inline rules over code lines too,
  so code holding `__init__`, `*args`, `a || b` or a backtick went out as HTML,
  with the fence as text between `<br>`s and the code underlined, italicised
  or spoilered. That covers most Python and shell snippets, and other clients
  send fences as text in HTML too (Element with markdown off, bridges). When a
  message's HTML has no `<pre>` but shows a fence line, `repairTextFences` finds
  the fences twice, in the plain body and in the HTML's rendered text (`<br>`
  and block edges as line breaks, and each line of a `<blockquote>` starting
  with `>`, as in the plain body), by the same plain-text rules. If both find
  the same fences in the same order, with the same languages and the same code,
  each stretch of HTML from an opening fence line to its closing one is replaced
  in the DOM by a code block holding the plain body's code, and lifted out of any inline element
  (a spoiler the old formatter opened across a fence) it lands in. The rest of
  the HTML stays as sent: reply quotes, mention pills, emoji and the sender's
  formatting. No markdown is parsed, so the work is linear in the body.
  Anything else is left as sent: fences that don't agree, a fence the HTML
  shows across a block's edge, a block inside a spoiler (lifting it out would
  show what was hidden), or HTML nested more than 32 elements deep. The code is
  compared, whitespace aside, after writing the HTML's formatting back as the
  markdown it came from (`<u>init</u>` as `__init__`, a link as
  `[label](url)`, a custom emoji as its shortcode). Without that check a sender
  could have other clients, which show the HTML, display one command and Quark
  another. The swap (`src/ui/text_fences.ts`) moves and removes nodes directly
  and never makes a DOM Range. WebKit updates every live Range on every removal in the document, so a Range per
  block made one crafted message take minutes there.

Code comes from any room member, and several grammars are quadratic or worse
on adversarial input: 10 000 characters of `$` labelled `java` take ~750 ms, and
csharp is cubic on text that looks like generics. So highlighting runs in a
module Worker (`code_highlight.worker.ts`), one block at a time, against a
1.5 s deadline. A block that misses it is abandoned, the worker is restarted,
and the block stays plain for the session. Blocks still in the document are
served first, and the search for one is bounded, so a backlog left in another
room can't make every reply rescan it. At most 64 blocks in a body are
highlighted. Text is capped at 10 000 characters. Output is capped at twice
the text's length in token nodes (12 000 at most), because grammars that embed
another one (shell-session, an HTML `<script>`) can build HTML that grows with
the square of the text: tens of millions of characters, around a gigabyte of
memory, inside the deadline. A flat cap alone let a message of short blocks
each amplify just under it. HTML is likewise capped at 40× the text (400 000
characters at most). Whatever the worker returns is checked on the main thread before
insertion: token `<span>`s only, over exactly the original text. Where no
worker can run (it fails to load, errors, or can't import its chunks), an
in-thread fallback takes over for the session with tighter limits: 1024
characters, no whitespace or non-whitespace run over 256, and 16 ms of
highlighting per task. Results are cached by content, so a re-rendered body
comes back coloured with no flash.

Code blocks wrap rather than scroll sideways. A scrolling `<pre>` would be one
more native scrollbar for WebKitGTK to paint over dialogs (#32), a sideways
swipe that opens the room drawer on mobile, and a scroller no key reaches.
Token colours come from the theme (see Syntax Colours). In an unrevealed
spoiler, code takes the spoiler's bar instead of its own colours.

The sanitizer (`src-tauri/src/matrix/html.rs`) narrows `<code class>` to its
`language-*` tokens with the same charset, so a remote sender can't put
`hljs-*` or UI classes on code. The spec allows nothing else there anyway.

### Media Handling
- Authenticated media download via `/_matrix/client/v1/media/download/`
- Inline image previews in timeline (configurable max dimensions)
- **Staged attachments & captions (MSC2530):** every attachment — picked via
  the attach button, pasted or dropped; image, video or any other file — waits
  in a tray above the compose bar rather than sending immediately
  (`src/ui/AttachmentTray.ts`, owned by `Input`). Images show as thumbnails,
  everything else as a one-line chip (a glyph, the filename and a human size),
  each with its own `×`. Adding more files appends them, in order. The tray's
  row scrolls sideways rather than wrapping, so a long batch never pushes the
  compose bar off a phone screen, and mobile uses the same tray. Nothing is
  sent until the composer is submitted (Enter, the ➤ button or the tray's
  Send button). Then every staged attachment goes out in order, sequentially,
  as `m.image`, `m.video` or `m.file` by type (`attachmentKind`). Any typed
  text becomes the **first** attachment's caption, whatever its type — MSC2530
  allows a caption on any media message, and `send_file` / `send_video` take
  one just as `send_pasted_image` does. A captioned upload sends
  `body` = caption and `filename` = original name; with no caption, `body` =
  filename and `filename` is omitted. The read path extracts captions from
  `m.image`, `m.video`, `m.file` and `m.audio` alike, and every timeline
  surface draws one beneath the media. It surfaces `filename` alongside the
  caption rather than making `body` serve both: with a caption present `body`
  *is* the caption, so using it as alt text announced a captioned image twice
  (once as alt, once as the caption drawn beneath it) and labelled a captioned
  video with the caption instead of the file it plays. Alt text, the video
  label and the download name all take the filename, falling back to the
  reply-fallback-stripped body for uploads that carry none. The first `Esc`
  (or the tray's Cancel) clears the whole tray (modal-close semantics — mode,
  reply, and edit state untouched). The room, open thread and armed reply are
  read once, at submit, so the whole batch goes where it was sent even if the
  user moves on while it uploads. Every attachment follows the thread; an
  armed reply rides on the first attachment only and clears once that one is
  sent. A failed (or cancelled) attachment does not stop the rest. The failures go back to the
  front of the tray in order, and if the captioned first attachment is among
  them, so is the caption as typed. Committing an inline edit takes precedence
  — the tray stays pending. Staged attachments persist across room switches
  like text drafts and send to the room current at submit. A caption goes
  through the same emoji expansion as a typed message — Unicode shortcodes
  become glyphs in `body`, custom (MSC2545) ones become
  `<img data-mx-emoticon>` in `formatted_body` with the shortcode left in
  `body` as the fallback — and the read path renders `formatted_body` where
  the event carries one.
- **Attachments follow the open thread.** An image, file, video, sticker or GIF
  sent with a thread open carries that thread's relation, exactly as a text
  reply does. A reply armed *inside* a thread produces one threaded reply
  (`m.thread` carrying the replied-to event), not a reply alongside a thread —
  `m.relates_to` holds one relation, so the two cannot both be set. A reply
  armed *outside* the open thread is not carried: opening a thread disarms a
  room reply, replying to a room message closes the thread, and an attachment
  only folds in a reply to the thread's root or to one of its replies (asked of
  the thread itself, which knows the replies loaded with it). Files sent into a thread render in the thread panel as the same
  click-to-open affordance the main timeline gives them. Attachments
  sent into a thread have no optimistic row: they appear once sent, from the
  send's own echo (see *Attachment progress*), which the live render path
  routes into the thread panel with its media just as it would the sync echo. Stickers
  and GIFs sent into a thread still wait for the sync echo. An armed reply is
  consumed by the attachment and cleared, as it is for a text message.
- **One attachment route.** The attach button (which accepts several files),
  a paste and a drop onto the window all hand their files to one routine,
  `attachFiles` (`src/app/actions/media.ts`). It stages every file in the tray,
  in order, and switches to Insert mode for the caption. A file the webview
  could not type (`""` or `application/octet-stream`) is sniffed by its leading
  bytes (PNG, JPEG, GIF, WebP, BMP, TIFF, ICO, AVIF, HEIC). An image in a format
  WebKitGTK does not name therefore still stages and sends as an image instead
  of uploading as a nameless file.
- **Pasting.** Every file on the clipboard pastes into the composer, not just
  images and not just the first. A clipboard file the engine hands back
  untyped keeps its clipboard target's type. Where the webview exposes a pasted
  image only through the async Clipboard API (Linux/WebKitGTK), the default text
  paste has already run by the time the image arrives. The text it inserted is
  taken back out only when it reads as the image's stand-in (a lone URL, path
  or image filename). Prose that merely shares the clipboard with an image
  stays, and becomes the first attachment's caption. The async Clipboard API is spec-limited to
  `image/png`, so it cannot recover other formats. Its `clipboard.read()` must
  be called synchronously from the `paste` listener: WebKit grants the read
  only while the paste is being dispatched, and refuses one issued after an
  `await`. It therefore starts before the copied-files check below, which
  still wins when both find something.
- **Pasting files copied in a file manager.** Copying files in Dolphin or
  Nautilus puts a list of `file://` URIs on the clipboard (`text/uri-list`, and
  `x-special/gnome-copied-files` on GNOME), not the files. WebKitGTK shows the
  page only the list's text, and the page cannot open a path, so the backend
  reads the list off the OS clipboard itself: `read_clipboard_files`
  (`src-tauri/src/clipboard_files.rs`). The command takes no argument. It opens
  only what the OS clipboard lists, so nothing the webview sends can point it
  at a file. On Wayland it reads over the data-control protocol
  (`wl-clipboard-rs`), which needs no keyboard focus. Where the compositor
  lacks that protocol (Mutter), or on X11, it reads the X selection
  (`x11-clipboard`), which XWayland mirrors from the Wayland clipboard. Both
  crates are pure Rust, so the build needs no system library. The list is
  parsed here, not by a clipboard crate: entries end in `\r\n` (RFC 2483, and
  what Qt and GTK write), `#` lines are comments, URIs are percent-decoded, and
  `file://localhost/` is local. A non-`file:` URI (a copy out of `smb://`), a
  file on another host, a folder, an unreadable file, or a file past the 100 MB
  per-paste cap is reported by name and skipped, and the rest still attach. The
  composer asks for the list in three cases:
  - The paste's text is nothing but `file:` URIs. The default paste is
    suppressed, because nobody means to send that as a message. If the OS
    clipboard turns out to hold no file list (a URI copied out of a terminal),
    the text is inserted by hand instead.
  - The text is absolute paths, one per line (Nautilus's plain-text flavour).
    A path copied from a terminal looks the same, so the paste goes ahead and
    is taken back out only if a file list is really there.
  - The engine exposed nothing at all.

  Any other text paste never reaches the backend. Linux only; the command
  returns nothing elsewhere. A page can write a URI list to the clipboard
  itself (a `copy` handler's `setData`), so "only what the clipboard lists"
  would otherwise let script in the webview name the files it reads back. Two
  checks close that, each enough on its own. The read is refused while Quark's
  own process owns the selection (GDK's `selection_owner_get`, which answers on
  both its X11 and Wayland backends). It is also refused when the selection
  carries `org.webkitgtk.WebKit.custom-pasteboard-data`, the type WebKit adds to
  everything a page writes and no file manager offers. The second check still
  holds if a clipboard manager takes over a page's list after Quark lets go of
  it. A refused read behaves like a clipboard with no file list: the text
  pastes as text.
- **Dropping.** Files dropped anywhere on the window attach to the open room.
  The composer shows a dashed accent border while a drag is over the window.
  Tauri keeps OS drops for itself (`dragDropEnabled`, left at its default), so
  the webview never sees an HTML5 `drop` carrying a `File`. `src/app/file_drop.ts`
  listens to the native event instead, which delivers paths, and reads each one
  through `read_dropped_file`. That command reads only the exact paths the
  backend recorded from the window's own `DragDropEvent::Drop`
  (`DroppedFiles` in `src-tauri/src/local_files.rs`), so the set is exactly the
  files the user handed over. The asset-protocol scope is not used for this:
  it also allows `$TEMP/**` for serving media, which would let the page read
  any temp file. A dropped folder, or a path
  that can't be read, is reported and skipped, and the rest of the drop still
  attaches. With no room open, a drop says so and reads nothing. Mobile builds
  get no native drop events.
- **Encrypted attachments.** In an encrypted room the bytes are encrypted
  before upload and the event references them as an `m.file` source carrying the
  key, never a plaintext `mxc://`. The room decides this, not the call site:
  the upload takes the `Room` and asks `latest_encryption_state()` itself, so no send path
  can skip the question, and a room whose state cannot be read is treated as
  encrypted. Applies to images (pasted and picked), files, videos and GIFs.
  Stickers are exempt — they reference media from an existing MSC2545 pack
  rather than uploading anything, so that media is already public.
- **Upload size limit.** A file over the homeserver's upload limit (or its
  reverse proxy's, e.g. nginx `client_max_body_size`, which answers with an
  HTML page) fails with HTTP 413 / `M_TOO_LARGE`. Every upload (attachments,
  GIFs, `upload_media`, avatars) maps that to "File (56.3 MB) is too large for
  your homeserver's upload limit. Try a smaller file, or ask your server admin
  to raise the limit." instead of the SDK's `[413] <non-json-bytes>`
  (`upload_error_message` in `matrix/media.rs`). Quark adds no pre-check of its
  own against `m.upload.size`, but since matrix-sdk 0.20 the SDK makes one before
  every upload (`Client::load_or_fetch_max_upload_size`: one `/media/config`
  request, then cached): a file over the advertised limit fails locally with the
  SDK's `MediaTooLargeToUpload` before any bytes are sent, which gets the same
  message as a 413. `m.upload.size` is optional, and the SDK fails the whole
  upload when it cannot learn it (`FetchMaxUploadSizeFailed`: key omitted, or
  `/media/config` / `/versions` failed), so every upload — plain, encrypted
  (Quark encrypts the attachment itself and uploads the ciphertext), avatars and
  pack images — goes through `upload_bytes`, which asks for the limit first and,
  when it is unknown, sends the upload request directly and lets the server's
  own 413 decide (#191).
- **Attachment progress.** Attaching is several phases the user cannot see —
  reading the picked file's bytes, handing them across IPC, then the upload
  itself — and on Android a multi-megabyte pick spends long enough in the first
  two to look like a hang. An inline row above the compose bar names the file
  and reports each phase, showing a real byte percentage where one exists
  (matrix-sdk's upload progress observable) and an honest indeterminate spinner
  where none does, rather than inventing a number. A failure replaces the
  spinner with the backend's message and stays until dismissed; cancel is
  offered only during the local read, the one phase that can still be abandoned
  without something having already been sent.

  When the row ticks, the attachment is already on screen. `send_pasted_image`,
  `send_file` and `send_video` return the sent event alongside its id
  (`SentMessage.echo`), converted by the same function the sync handler uses,
  and the frontend paints it through the same render path sync events take
  (`actions/live.ts`), which deduplicates the sync echo by event id when it
  follows. Attachments used to wait for that echo alone — the one send path
  with no local echo — so on Android, where picking the file backgrounds the
  app and the sync loop comes back from that mid long-poll or asleep in
  backoff, a sent image could stay missing until the room was reopened (#112).

  Rows are scoped to the room the attachment is going to. The composer is
  shared by every room, so an unscoped row followed the user out — a failed
  upload parked its error in whichever room came next, and a success tick
  landed in the wrong one. Switching away hides the row rather than removing
  it: the upload keeps running, and the row (an unread error included) is still
  there on the way back.

  Only phase changes and terminal states are announced to a screen reader, from
  a dedicated live region beside the stack rather than the stack itself. The
  row's status text is rewritten on every progress tick — up to ~100 times per
  upload — so a live region over the rows read the whole bar out again and
  again instead of the few transitions that carry information. The region sits
  outside the hideable stack because one that is `display: none` while idle
  announces nothing when it returns.
- **Thread media (MSC2530 in threads).** The thread timeline is built by the
  same converter as the main timeline, so a reply carrying an image, video,
  sticker or file arrives with its media fields and caption intact. It was
  previously assembled by a separate hand-rolled converter that hardcoded
  `m.text` and dropped every media field, which is why media in a thread used to
  render as a bare filename line.
- Hovering a message reveals the exact send time (HH:MM:SS) in the action bar;
  its tooltip (and the header timestamps') shows the full localized date
- Inline video playback — `m.video` plays inline and seekable: a loopback HTTP server (Range requests, random path token) on Linux/WebKitGTK and Android, the asset protocol on macOS/Windows/iOS; graceful fallback to the external player on decode failure. Android can't use the asset protocol: its WebView serves only the first range of an intercepted response, so every follow-up range request fails and the player spins until it gives up (#130). Release builds refuse cleartext except to `127.0.0.1` (`res/xml/network_security_config.xml`); debug builds override that to keep `tauri android dev`'s LAN dev server reachable
- Sticker rendering (larger than emoji, centered)
- Image uploads with thumbnail generation
- Blurhash placeholders during loading
- **Animated images pause while the window is hidden or blurred**
  (`app/gif_pause.ts`), for every `img[data-gif="1"]`: a GIF image message, and
  any avatar, emoji or space icon whose blob URL `animated_urls.ts` registered as
  GIF/WebP. A paused image keeps its `src`. It is hidden (`display: none`, which
  stops the engine animating it) behind a `<canvas>` still frame that holds its
  box. On focus it shows again (WebKit carries on from the frame it stopped on,
  Chromium skips to where it would be by now). One still loading at pause time
  pauses once it loads. Pausing by clearing `src` and restoring it is what made
  GIFs play several times too fast (#163): each restore reset WebKit's
  animation, and its stale asynchronous frame decodes then advanced frames on
  top of the animation timer.
- Media cache on disk with configurable size limit
- **Saving media (#124, #125).** The image viewer's toolbar and the message
  menu (right-click / long-press on an image) save the *original* — fetched
  again by its `mxc://` from the raw event (`savableMediaForEvent`), since the
  rendered image is a blob URL — never the displayed copy. Two destinations:
  **Files** is the system save dialog everywhere (`rfd` on desktop, the Storage
  Access Framework create-document picker on Android, the Files export sheet —
  `UIDocumentPickerViewController` with `asCopy` — on iOS); **Photos** exists
  only on iOS and Android (`MediaStore` under `Pictures/Quark`, needing no
  permission but Android 10+; `PHPhotoLibrary` with add-only access on iOS,
  keeping the file byte-for-byte so a GIF stays animated). Desktop shows one
  "save" button, mobile shows "photos" and "files"; `s` in the viewer saves
  through the dialog. File attachments' save affordance uses the same path, so
  it now works on mobile too. A "Saving…" toast covers the download and is
  replaced by the outcome; a cancelled dialog is silent. The backend stages the
  file under its sanitised name (`media_save::export_filename` — the name is the
  sender's, so no directories, `..` or leading dots) in a private temp
  directory that is removed once the native side answers. The type saved as is
  the event's declared `info.mimetype` where it names one
  (`media_save::effective_mime`): the byte sniffer calls any ISO-BMFF file
  `video/mp4`, so a HEIC photo would otherwise be filed as a video. Every native
  save must answer exactly once — a stranded Android picker is released by the
  next save, iOS fails a presentation that UIKit dropped, and the viewer resets
  its buttons whenever it opens another image. On iOS the UIKit and
  Photos work lives in `main.mm`, reached through a function pointer and
  answered through `quark_media_save_finished`, like the other Rust↔ObjC calls.

### User Colors

A user can pick a color that other Quark users see on their messages. It is
published on their public profile as the custom field **`tel.quark.usercolor`**
(Matrix 1.16 extended profiles / MSC4133), a JSON string `"#rrggbb"`; clearing
it deletes the field. Only `#rgb` / `#rrggbb` is accepted, anywhere — a value
that isn't one (a name, alpha, anything with CSS in it) is treated as no color
and never reaches a style, since it comes from someone else's profile.

**What gets colored.** A message group has three parts: the avatar on the left,
the box around the messages, and the name in the box's header. Settings →
General → Appearance → *Show user color via…* turns each on separately
(`config.toml` `[user_colors]`): **Name** (on by default), **Avatar outline**,
**Box border**. All three off disables the feature — no lookups at all, and the
letter avatar keeps its auto-assigned color; while any is on, a letter avatar
takes its sender's color. The thread view has no avatars or per-sender boxes,
so only Name applies there. Colors are applied to what is already on screen;
nothing is added or rearranged to carry them. A selected message keeps the
accent border and name, so the cursor stays visible; hover mixes from the user
color when Box border is on. Member list, room header and receipts are not
colored.

**Whose color.** A sender's color is, in order: this device's local override
(`[user_colors.overrides]`, set from their profile popup), else the color they
published, else none — and none means the theme exactly as before
(`messages.other`, or `messages.own` for yourself). Nobody gets an
auto-assigned color.

**Low contrast.** A color whose WCAG contrast ratio against the theme's
`colors.background` is under 3:1 gets an outline in `colors.foreground`: a
one-pixel text outline on the name (replacing the own-name glow), an extra ring
outside the avatar outline, a ring outside the box border no wider than the
theme's frame (so none with `borders.style = "none"`). A letter avatar, which
takes the color under any treatment, gets a text outline and a one-pixel frame
under any of them. It is re-judged when the theme changes.

**Setting yours.** The profile editor has a color row: a hex field, preset
swatches and the platform color picker where there is one, a clear button, and
a preview of your name in the color against the current theme (with a warning
when it would be outlined). It saves with the editor's other fields. If the
homeserver's `m.profile_fields` capability (or MSC4133's unstable alias) says
the field can't be set, the row is disabled with "Your homeserver doesn't
support custom profile fields."; when it says nothing, saving is tried — stable
path, then the MSC4133 unstable path — and that message is the error if
neither route exists.

**Fetching.** Other users' colors are read from their full profile
(`GET /profile/{userId}`; custom fields ride along on servers that have them),
lazily — only for senders actually rendered, batched per tick — and a sender is
asked about again only when rendered five minutes on with no answer yet, or a
day after their answer, or when you open their profile. The backend allows one request per user in flight and four at a time,
caches every answer (including "no color") for 24 hours in `user_colors.json`
in the app data dir (a stale answer is shown while it's refreshed, and the fresh
one replaces it when it lands — the stale one can't arrive late and overwrite
it), and clears
the cache on logout. A file written for another account is ignored. Before the
session's first lookup it checks that the homeserver has extended profiles —
`/versions` listing v1.16 or later or MSC4133, else a `profile_fields`
capability — and when it clearly doesn't, nothing more is asked that session
(when that can't be told, lookups go ahead). A failed lookup isn't retried for
five minutes, and a 429 (for its `retry_after`) or a 5xx pauses every lookup,
not just that one — the batch's queued lookups aren't sent. An answer that lands
after logout is dropped rather than written into the next account's cache.
Someone's change to their color shows up when you open their profile — they're
asked about again unless their answer is under a minute old (so reopening it
can't flood the server), still subject to a failure's backoff and a server's
pause, and the popup's *their color* updates when the answer lands — or else
once their entry is a day old and they're rendered again; there is no push for
profile fields. With every treatment off, opening a profile asks nothing. Your own color is cached the same way,
and updated the moment you save.

### Not in Scope (v1)
- VoIP / MatrixRTC (group calls) — fundamentally incompatible with CLI aesthetic
- Widgets — no iframe support in terminal-styled UI

---

## Theming

Themes are TOML files in the `themes/` folder of Quark's config directory: `~/.config/quark/themes/` on Linux, `~/Library/Application Support/quark/themes/` on macOS, `%APPDATA%\quark\config\themes\` on Windows (the `directories` crate's config dir for `quark`). The active theme is set in `config.toml` beside it.

On iOS and Android the folder exists too, inside the app sandbox (Tauri's app config dir), where the user can't reach it. Themes get there by [importing a link](#importing-a-theme), which works the same on every platform. Settings → Themes shows the folder's path on desktop, creating the folder if it isn't there yet, and doesn't mention a folder on mobile.

A custom theme is named by its **file name** in that folder, e.g. `nord-tweaked.toml`. That is what Settings writes to `config.toml`'s `theme`, and what `:theme` and `colorscheme` accept (`:theme nord-tweaked` works too, since `.toml` is implied). It is not an absolute path because iOS moves the app container on update, so a stored path would stop resolving.

How a theme name resolves (`loadTheme`, then the backend's `resolve_theme_path`):

| Given | Means |
|---|---|
| a built-in's name (`nord`) | the built-in, even if the folder has a `nord.toml` |
| any other bare name (`nord-tweaked`, `nord.toml`) | that file in the themes folder, `.toml` implied |
| a path with a directory part (`/abs/x.toml`, `themes/x.toml`, `../x.toml`) | that path, as given: absolute, or relative to the working directory as theme paths always were |

Only a bare name is looked up in the folder, so `..` can't climb out of it. Absolute paths still load (older configs stored them), and Settings still marks those as current. A hand-placed file that shares a built-in's name is reachable as `nord.toml`; an imported theme never takes a built-in's name (see [Importing a theme](#importing-a-theme)).

### Theme File Structure

```toml
[meta]
name = "Phosphor"
author = "user"
version = "1.0"

[colors]
background = "#0a0a0a"
foreground = "#b0b0b0"
cursor = "#00ff41"
selection_bg = "#1a3a1a"
selection_fg = "#00ff41"
border = "#333333"

[colors.accent]
primary = "#00ff41"
secondary = "#00aaff"
error = "#ff3333"
warning = "#ffaa00"
success = "#00ff41"
link = "#00aaff"

[colors.messages]
own = "#00ff41"
other = "#b0b0b0"
system = "#555555"
timestamp = "#444444"
mention_bg = "#1a1a00"
mention_fg = "#ffaa00"
reply_border = "#00aaff"       # quote bar on replies
thread_indicator = "#00aaff"

[colors.roomlist]
active_bg = "#1a1a1a"
active_fg = "#00ff41"
unread = "#ffffff"
mention_badge = "#ff3333"
muted = "#444444"

[colors.reactions]
background = "#0a0a0a"
border = "#333333"
own_bg = "#1a3a1a"
count = "#888888"

[colors.syntax]               # code blocks; optional, key by key (see Syntax Colours)
background = "#0c130c"        # code surface, blocks and inline `code`
foreground = "#b0b0b0"        # code text no token claims
border = "#1a3a1a"            # around a block
comment = "#4e8a5c"
keyword = "#00ff41"
string = "#a6ffbc"
number = "#ffaa00"
constant = "#ffaa00"          # true / null / symbols
builtin = "#00c435"
type = "#6dff93"
function = "#d4ffe0"
variable = "#b0b0b0"
attribute = "#6dff93"         # attrs, properties, keys (Nix `inputs = …`)
tag = "#00ff41"               # markup tag names, CSS selectors
operator = "#86c693"
punctuation = "#6f8f76"
escape = "#ffaa00"            # `\n` and friends
meta = "#00aaff"              # preprocessor, decorators, shell prompts
regexp = "#a6ffbc"
section = "#00ff41"           # headings, INI/TOML [tables]
addition = "#00ff41"          # diff +
deletion = "#ff3333"          # diff -

[typography]
font_family = "JetBrains Mono, Fira Code, monospace"
font_size = 14
line_height = 1.5
message_spacing = 4           # px above each message in a group, twice that below

[borders]
style = "rounded"             # single | double | rounded | ascii | none
room_list_width = "25%"

[emoji]
size = 32                     # px, emoji in a message that is only emoji
sticker_max_size = 256        # px, max sticker dimension
reaction_size = 20            # px, emoji in a reaction chip (custom and standard)

[prompt]
normal_indicator = "NOR"      # mode badge label in normal mode
insert_indicator = "INS"
command_indicator = "CMD"
visual_indicator = "VIS"
```

`borders.style` sets the frames — message boxes, the compose box and its mode badge, and the lines between panes. They are CSS borders, so the names map to a line and corners: `rounded` solid with rounded corners, `single` solid and square, `double` a 3px double line, `ascii` dashed, `none` no frame. Other borders (inputs, dialogs, chips) keep the plain theme border.

An emoji-only message — nothing but Unicode and custom emoji, with whitespace between — shows them at `emoji.size`; emoji inside text stay at the text's size. A Unicode emoji counts only if it is drawn as one: emoji presentation by default, or followed by U+FE0F, a skin tone or a ZWJ. Symbols that render as text unless asked otherwise — ©, ®, ™, ‼, ↔, ☺ — do not.

The mode badge is at least 40px wide and grows to fit a longer `prompt.*_indicator` label.

Themes once had `prompt.symbol`, an input prompt glyph the UI no longer draws. The key is retired: theme files that still set it load as before, and it is ignored.


### Syntax Colours

`[colors.syntax]` colours code blocks (see Code Blocks). Its keys are flat on
purpose: highlight.js names scopes with dots (`title.function_`), and a dotted
TOML key would build a nested table the loader never reads. Each key is one CSS
custom property — `background`, `foreground` and `border` become `--code-bg`,
`--code-fg` and `--code-border`, every other key `K` becomes `--syntax-K` — and
`base.css` maps highlight.js scopes onto those:

| Key | highlight.js scopes |
| --- | --- |
| `comment` | `comment`, `quote` |
| `keyword` | `keyword`, `template-tag` |
| `string` | `string`, `code` (markdown) |
| `number` | `number` |
| `constant` | `literal`, `symbol`, `variable.constant`, `formula` |
| `builtin` | `built_in`, `variable.language` (`this`, `self`) |
| `type` | `type`, `title.class` |
| `function` | `title`, `title.function` |
| `variable` | `variable`, `template-variable`, `params` |
| `attribute` | `attr`, `attribute`, `property`, `selector-attr`, `selector-pseudo` |
| `tag` | `name`, `selector-tag`, `selector-id`, `selector-class` |
| `punctuation` | `punctuation`, `tag` (the brackets of a markup tag) |
| `operator` | `operator` |
| `escape` | `char.escape` |
| `meta` | `meta`, `meta.prompt`, `doctag` |
| `regexp` | `regexp`, `link` |
| `section` | `section`, `bullet` |
| `addition` / `deletion` | `addition` / `deletion` (diffs) |

An interpolation (`${…}`, highlight.js `subst`) takes the code foreground, so it
reads as code inside its string. Tokens change colour only, never size, because
a block is coloured after its body has laid out. The one exception is
markdown's emphasis and strong, which are italic and bold: there the style is
the meaning.

Every key is optional. One a theme leaves out falls back to a colour derived
from that theme's own palette in `vars.css` (keyword from `accent.primary`,
string from `accent.success` tinted toward the code foreground, comment a mix
of foreground and code background, `constant` chained to `number`, and so on),
so a theme written before code highlighting existed still gets readable tokens,
light or dark. Unlike palette keys, which keep the previous theme's value when a
theme omits them, omitted syntax keys are cleared on every switch, so one
theme's tuned tokens never land on another theme's background. The default
theme needs one more step: it is never applied at startup, only named, so
`vars.css`'s bare `:root` carries Phosphor's own table, and the derived
defaults apply only once `applyTheme` has run (it marks the root with
`data-theme-applied`).

Every built-in theme ships a full table taken from its scheme's own syntax
palette and contrast-checked against its code background: at least 4.5:1 for
every token, 3:1 for comments and punctuation, 7:1 throughout High Contrast. A
few canonical hexes are shifted in lightness to get there. `share.test.ts`
holds `src/theme/builtins.ts` to the TOML files; `builtins.parity.test.ts`
holds `vars.css` to Phosphor's table and checks it derives every key.

### Built-in Themes
- **Phosphor** — green-on-black CRT terminal
- **Amber** — amber phosphor CRT
- **Dracula** — based on Dracula color scheme
- **Nord** — based on Nord palette
- **Solarized Dark / Light**
- **Catppuccin Mocha / Latte**
- **Gruvbox Dark**
- **High Contrast** — accessibility-focused

### Theme Editor & Sharing

**[quark.tel/theme](https://quark.tel/theme/)** is a web editor for theme files: every field above as a form control, previewed live on the real client (`docs/demo`, embedded same-origin), with a download of the finished `.toml` for the [themes folder](#theming). It can start from any built-in theme, and imports TOML (pasted, picked or dropped) or a theme link.

**Share format.** A theme travels as a *share string*: unpadded base64url (RFC 4648 §5) of a payload whose first byte gives its version.

| Version | First byte | Payload |
|---|---|---|
| 1 (written today) | `0x01` | that byte, then the theme's UTF-8 TOML compressed with raw DEFLATE (RFC 1951) against a preset dictionary |
| 0 (read only) | the TOML's first byte | the theme's UTF-8 TOML as is: links made before compression |

TOML can't begin with a byte below `0x09` (a document starts with whitespace, a newline, `#`, `[` or a key), so those bytes mark versioned payloads and version 0 needs no marker. Bytes `0x00` and `0x02`–`0x08` are reserved; a decoder that meets one says the link needs a newer Quark instead of calling it garbage — provided the string could be one: a single token (line breaks allowed, spaces not) of at least 12 bytes, as the shortest real payload, Phosphor, is 18. Shorter text with such a first byte is a word that happens to be base64 ("Blue" decodes to `0x06`…) and is reported as not a theme. Past the version, reading one is decompress → the ordinary TOML theme parser. A link is the editor URL with the share string as its fragment:

```
https://quark.tel/theme/#Ae3Uyw3DIAwG4JUINshdogv0hI2z_wilUixMQWmlKrdeQ3j4x3yP0…
```

The **dictionary** is Phosphor in canonical TOML, frozen in `src/theme/share_dictionary.ts`. It predates `[colors.syntax]`, so it holds none of that table. A theme without one shares its keys, layout and most values with the dictionary and comes to about 225–290 characters instead of about 1,500, short enough to paste into a message or fit in a small QR code. A syntax table finds nothing in the dictionary to match and compresses only against itself, adding about 200–250 characters: the built-in themes, which all carry one, measure 447–535 (Phosphor 274). The dictionary can never change: a decoder needs the identical bytes, so editing it would break every version-1 link already shared. `share.test.ts` pins it with a link made by an independent encoder (Node's zlib). If schema drift ever makes it compress badly, the fix is a version 2 with its own dictionary, read alongside version 1. Compression uses fflate on both sides, synchronously and in every webview, with no dependence on `CompressionStream`.

Decoders accept a whole link (they use what follows `#`), the standard alphabet, padding and line breaks. They refuse strings over 16 KiB, and stop decompressing past 64 KiB of TOML (the backend's theme-file limit), so a crafted link can't expand into a bomb. The encoder uses fflate's default memory level: raising it only buys a larger hash table (32 MB at `mem: 12`), which a ~1.6 KB theme can't use.

The fragment never reaches a server. The address bar is the editor's state: every edit rewrites it, so reloading or sending the link reproduces the theme.

The editor writes **canonical TOML**: every field — but the `[colors.syntax]` keys a theme leaves unset, and that table whole when it sets none — in the table and key order of the [structure above](#theme-file-structure) and the files in `/themes/`. Unlike the app's lenient custom-theme loader, the output satisfies the strict Rust `Theme` struct and `validate_theme`. Importing a partial or partly invalid theme fills in or replaces those fields from Phosphor and lists each change — except the fields that say whose theme it is: a missing or blank `meta.name` becomes "Untitled theme" (not "Phosphor", which would pass it off as the built-in), and an invalid `author`/`version` is left out. Unset `[colors.syntax]` keys stay unset rather than taking Phosphor's, so they keep deriving from the palette; the form shows them as "(from palette)", and clearing a key unsets it. Integer fields are `u32` in Rust, so values above 4294967295 are rejected.

Implementation: `src/theme/share.ts` holds a schema mirroring the Rust struct, which drives the TOML output, the validation and the share codec. `src/theme/import.ts` turns pasted text (link, share string or TOML) into a complete theme plus its issues; the editor and the app's importer both use it. `themeToCssVars` in `src/theme/loader.ts` is the single field→CSS mapping, used by both `applyTheme` and the preview. The page is `src/theme-editor/`, built into `docs/theme/` by `pnpm build:theme-editor`. That output is committed like `docs/demo`, so rebuild it after changing either directory.

### Importing a theme

Settings → Themes → **Import a theme** takes anything the editor's import takes: a quark.tel/theme link, a bare share string, theme TOML, or a message with a link in it (`here's mine: https://quark.tel/theme/#…`, `<https://…>`, a link followed by a full stop). TOML is tried before a link is looked for, so a theme file that mentions a link in a comment is still read as the file. Enter or **[import]** runs it:

1. The text is read with the editor's importer (`src/theme/import.ts`): decoded if it's a link, parsed, then completed from Phosphor the same way the editor completes an import. Text that isn't a theme is refused with the reason, before anything is written.
2. It's saved as canonical TOML, under a short header, to `<themes folder>/<stem>.toml`. The stem is the first of `<slug>`, `<slug>-2`, `<slug>-3` … (up to 99) that is free or already holds a theme of exactly this `meta.name`, where the slug comes from `meta.name` (`themeSlug`, capped at 64 characters). The slug drops case, punctuation and every non-Latin script — "Ночь" and "夕焼け" both slug to `theme` — so a file that slugs alike but holds a differently named theme is passed over, never replaced. Built-in names (`nord`) and Windows device names (`con`, `nul`, `aux`, `prn`, `com0`–`9`, `lpt0`–`9`) are skipped too, so `:theme <stem>` always reaches an imported theme. The backend (`import_custom_theme`) accepts only slug-shaped names (lowercase ASCII letters, digits, single inner hyphens, not a device name), caps files at 64 KiB, checks that the text parses as TOML, and writes through a temporary file. The importer is loaded on first use (`app/actions/theme_import.ts`), so its TOML parser and DEFLATE codec aren't in the startup bundle.
3. If a theme of the same name is already installed, nothing is written. The button becomes **[replace]** for that same text, and the status line names the installed theme. Editing the text turns it back into **[import]**.
4. Once saved, the theme is applied and stored as `general.theme`, then listed. The status line says how many settings had to be filled in or fixed, and stays up. A listing that fails after the save leaves the theme applied and says so in the list.

The import doesn't fetch anything: the theme is in the link's fragment. Tapping a quark.tel/theme link on a phone still opens the web editor, so the way into the app is copying the link and pasting it here. Making those links open Quark directly would need universal links / app links.

### Theme Hot-Reloading
Themes reload on file save (watched via `notify` crate / filesystem events passed through Tauri). No restart required.

### Theme precedence

Two places name a theme at startup. They are applied in this order, and the later one wins:

1. **`quarkrc`'s `colorscheme <name>`** — the theme to start in.
2. **`config.toml`'s `[general] theme`** — the active theme. This is what Settings → Themes writes, and what `colorscheme` yields to: a theme picked in the UI has to survive a relaunch, and the UI does not edit `quarkrc`.

`colorscheme` therefore applies only while `config.toml` leaves `theme` at its default (`"phosphor"`) — i.e. until the user picks one in Settings. After that the rc directive is ignored, and the reason is logged to the console as `[quarkrc] colorscheme … ignored`.

`:theme <name>` applies a theme for the session only; it does not persist.

One known gap: because `"phosphor"` doubles as "no theme chosen", explicitly picking Phosphor in Settings while `quarkrc` names another theme still loses to the rc file on the next launch. Closing it needs `theme` to gain a real unset state.

`quarkrc`'s `set theme=<name>` is a different thing again — it *writes* `config.toml`, so it re-applies on every launch and does override the Settings picker. Use `colorscheme` unless that is what you want.

---

## Configuration

`~/.config/quark/config.toml`:

```toml
[general]
theme = "phosphor"            # the active theme; outranks quarkrc's `colorscheme`
                              # (see Theme precedence below)
notifications = true
confirm_redact = true
send_typing_notifications = true  # tell rooms when you are typing (m.typing)
send_key_behavior = "auto"    # auto | enter | newline — what the Enter key does
                              #   auto:    send on desktop, newline on mobile
                              #   enter:   always send (Shift+Enter inserts a newline)
                              #   newline: always newline (send via button / Ctrl·Cmd+Enter)
                              # A dedicated send button appears on mobile, or whenever
                              # Enter won't send. Also: `:set send_key_behavior=…` and
                              # Settings → General → Input. Whatever the setting, a
                              # bare Enter inside an open ``` fence inserts a newline
                              # (see Code Blocks).

[sync]
timeline_limit = 50           # initial messages to load per room
mode = "auto"                 # auto | sliding | classic — sync protocol (see Core Protocol)
                              #   auto:    Sliding Sync (MSC4186) if /versions advertises it
                              #   sliding: Sliding Sync even when not advertised
                              #   classic: always the v3 /sync long-poll
                              # Also `:set sync_mode=…` and Settings → General → Sync.

[media]
auto_load_images = true
max_image_width = 600
max_image_height = 400
sticker_max_size = 256
cache_size_mb = 500

[gif]
provider = "klipy"            # klipy | giphy
api_key = ""                  # user provides their own API key
rating = "pg"                 # g | pg | pg-13 | r
cache_results = true

[emoji]
shortcode_autocomplete = true
autocomplete_min_chars = 2    # chars before autocomplete triggers

[home]
dm_limit = 12                 # chats shown on the Home canvas

[cache]
image_memory_mb = 150         # in-memory cap for decoded message images
timeline_rooms = 30           # rooms kept in memory for instant re-open

[updater]
channel = "stable"            # stable | beta — which release channel to follow
auto_check = true             # check for an update shortly after sync starts

[links]
browser = ""                  # command that opens links; "" = the system default.
                              # The URL is appended, or replaces %u (or %U):
                              #   browser = "firefox"
                              #   browser = "open -a 'Google Chrome'"
                              #   browser = "flatpak run org.mozilla.firefox %u"
                              # Run directly, never through a shell; quotes group
                              # words. Never put %u inside an `sh -c` string: the
                              # URL comes from a message, and that shell would run
                              # it. Applies to http(s) links only — mailto: and
                              # magnet: go to the OS handler. Ignored on iOS/Android.
                              # Also: Settings → General → Link, which offers only
                              # the browsers it finds. Quark runs this command, so
                              # the webview can't set any other (`set_link_browser`).
                              # `set browser=…` in quarkrc (single quotes there: a
                              # double one after a space starts a comment) wins over
                              # this for as long as the line is there. Unlike other
                              # `set` options it is never written to this file;
                              # Settings shows it, locked.

[user_colors]                 # see User colors
name = true                   # color the sender's name
avatar = false                # outline the sender's avatar in their color
border = false                # draw the message box border in their color

[user_colors.overrides]       # this device only; beats the color they published
"@alice:example.org" = "#ff4466"   # #rgb or #rrggbb; invalid entries are dropped on load

[debug]
devtools = false              # offer the Web Inspector, in a build that has it (see Debugging)

# Keybindings are configured in ~/.config/quark/quarkrc (see Keybinding Configuration)
# NOT in this file — quarkrc uses vimrc-style syntax for full flexibility
```

---

## Auto-update

Desktop builds update themselves in-app over two release channels:

- **stable** — final tags only (`vX.Y.Z`).
- **beta** — early releases (`vX.Y.Z-beta.N`) *and* every stable release.

A release feeds the channels by tag shape: a final tag (`v1.2.3`) publishes to **both** stable and beta; a pre-release (`v1.2.3-beta.4`) publishes to **beta only**. Each channel is a static manifest served from the project site:

```
https://quark.tel/updates/stable/latest.json
https://quark.tel/updates/beta/latest.json
```

The manifest follows Tauri's static-update schema (`version`, `pub_date`, and a `platforms` map of `{ signature, url }` keyed by target triple). Update payloads are signed with a minisign key; the public key is embedded in the app, so a tampered or unsigned bundle is rejected.

### UX — notify and confirm

Quark never installs silently. When `auto_check` is on, it checks the configured channel a few seconds after sync starts; `:update` runs the same check on demand. If an update is available, a non-modal banner offers **Install & restart** (downloads, installs, and relaunches) or **Later** (dismisses — the same version won't re-nag until you run `:update` again). A failed download leaves the offer in place so it can be retried.

### Configuration

The `[updater]` section (above) holds the prefs; both are also editable live:

- `:set update_channel=stable|beta`
- `:set auto_update=true|false`
- Settings → About → **Updates** (channel dropdown + auto-check toggle; desktop only — hidden on mobile).

### Platform scope

In-app update covers the **AppImage** (Linux x86_64), the **`.app`** (macOS Apple-Silicon / `aarch64` only), and the **NSIS `-setup.exe`** (Windows x86_64). `.deb`/`.rpm`/Flatpak/Android builds update through their own package channels, not this updater. macOS auto-update is best-effort until Apple notarization is configured (Gatekeeper may still warn on a freshly downloaded build).

**Immutable installs** (Flatpak, Snap, Nix) are detected at runtime — `FLATPAK_ID`/`/.flatpak-info`, `SNAP`, an executable under `/nix/store`, the `QUARK_IMMUTABLE_INSTALL=1` env var (set by the Nix wrapper on Linux), or a `.quark-immutable` marker file beside the executable — and the updater disables itself: `update_check` reports "no update", `:update` explains that updates come from the system package manager, and Settings → About swaps the Updates controls for the same hint (the `update_supported` IPC command carries the flag to the frontend). The marker file exists because neither of the other Nix signals survives on macOS: there is no shell wrapper to set the env var for a Finder or Dock launch, and nix-darwin rsyncs the `.app` out of the store into `/Applications/Nix Apps`, so the `/nix/store` path check no longer matches. The darwin build drops the marker into `Quark.app/Contents/MacOS/`.

### F-Droid repository (Android)

Android updates ship through a **self-hosted F-Droid repository** at `https://quark.tel/fdroid/repo` (added in an F-Droid client via that URL plus the repo fingerprint). It is not the official f-droid.org repo — no submission or review is involved.

The repo is assembled on every Pages deploy (`pages.yml`): CI downloads the newest published release's `*-android.apk` from GitHub Releases, then `fdroid update` (config in `fdroid/`) generates and signs the package index into the Pages artifact — no APK or index is ever committed to git. Two signing keys are involved: the APK key (`ANDROID_KEYSTORE_*` secrets, signs the app) and the repo key (`FDROID_KEYSTORE_*` secrets, signs the index; its certificate's SHA-256 is the pinned fingerprint users add). If the F-Droid secrets are absent the site deploys without `/fdroid/repo`. App listing metadata (name, description, license) lives in `fdroid/metadata/tel.quark.app.yml`.

The landing page's download section has an Android card (`#android`) with the ways in: an `fdroid.link` link carrying the repo URL and pinned fingerprint (it opens the F-Droid app where one is installed), the repo page `fdroid update` generates at `/fdroid/repo/` (with its QR code, for adding from a desktop browser), the APK on GitHub Releases, and the URL and fingerprint as text for adding by hand. Its format line says the APK is 64-bit ARM (`arm64-v8a`) only, because `release.yml` builds `--target aarch64` — a 32-bit or x86 device finds no compatible app in the repo — so it changes whenever the build's targets do. On Android the hero's download button points at that card rather than at GitHub Releases; on iOS, which has no public build (GitHub Releases carries none), it reads "No iOS build yet" and jumps to the download section. The fingerprint is hardcoded in `docs/index.html`; it can only change if the repo key is rotated, which the key-custody note in `fdroid/config.yml` rules out.

---

## Debugging

**The debug viewer** (`:debug`, a message's *View raw event*) shows a room's state
events, one event's raw JSON, or the event cache, in every build.

**The Web Inspector** (WebKit's developer tools) depends on the build:

| Build | Inspector | Settings → General → Debug |
| --- | --- | --- |
| Debug (`pnpm tauri dev`) | always on | says so |
| Release with the `devtools` feature, Linux | on while `[debug] devtools` is | a *Developer tools* checkbox |
| Release with the `devtools` feature, macOS / Windows | always on | says so |
| Release (installers, the default Nix package) | none | says how to get one |

`devtools` is a feature of the `quark` crate (it enables Tauri's) and is never
in a shipped installer. The Nix package builds it with `withDevtools = true`
(`quark.override { withDevtools = true; }`). The Linux switch is WebKitGTK's
`enable-developer-extras`, which is what puts *Inspect Element* in the
webview's right-click menu (`src-tauri/src/devtools.rs`). Saving the setting
applies at once, and turning it off closes an open inspector. `:inspect` (or
*[open inspector]* under Debug) opens it on a build that allows it, and
otherwise says why not. `:set devtools=true|false` sets it from `quarkrc`.

Quark's own right-click menus (rooms, tabs, spaces, the strip, messages)
replace the webview's, so *Inspect Element* shows only where Quark has no menu.
Use `:inspect` and the inspector's element picker for the rest.

---

## App Icons

Every icon ships from one hand-edited file: `src-tauri/icons/quarklogo32.png`, the
logo at its native **32×32** grid. The logo is pixel art, so all scaling is done by
**integer** nearest-neighbour steps — a fractional resize smears every block edge.

```bash
./scripts/gen-icons.sh          # regenerate everything, in the required order
```

| Output | Content | Why |
| --- | --- | --- |
| `icons/icon.png` (master, 512px) | 81.25% (13× art) | Padding for desktop, Windows tiles, iOS |
| `icons/android-foreground.png` | 62.5% (10× art) | Fits Android's 66.67% adaptive safe zone |

Padding is set by the two scale factors at the top of `scripts/gen-icons.sh`; the
content fraction is `scale × 32 / 512`. Only integer scales are accepted.

The pipeline exists because `pnpm tauri icon` alone gets three things wrong here:

- It **rewrites `icons/icon.png`** with a bilinear resample of its own input, so the
  master is regenerated afterwards — otherwise every run softens it a little more.
- Because `src-tauri/gen/{android,apple}` exist, it writes the mobile icons
  **straight into the gen trees** and never touches `icons/android/` or `icons/ios/`.
  The gen tree is therefore the source, and `icons/android/` is refreshed *from* it;
  copying the other way overwrites the freshly generated icons with stale ones.
- Its iOS set is white-backed and bilinear, so `scripts/gen-ios-icons.py` replaces it
  last — compositing on black at full resolution before a nearest-neighbour resize,
  and writing RGB with no alpha (the App Store rejects icons with an alpha channel).

`src-tauri/icons/app-icon.json` is the Tauri icon manifest (`default`, `bg_color`,
`android_fg`). Note that its documented `android_fg_scale` key is a **no-op** in the
current CLI — padding the `android_fg` image is what actually works.

`tauri icon` also emits the `.icns` chunks in a nondeterministic order, so the
pipeline canonicalizes them; without that, an unchanged icon shows up as a ~190KB
binary diff on every run. Regenerating with no source change is a no-op.

## Project Structure

```
quark/
├── src-tauri/                # Rust backend
│   ├── src/
│   │   ├── main.rs           # Tauri entry point
│   │   ├── matrix/           # Matrix client logic
│   │   │   ├── client.rs     # Login, sync, session management
│   │   │   ├── rooms.rs      # Room operations
│   │   │   ├── timeline.rs   # Message timeline handling
│   │   │   ├── threads.rs    # Thread support
│   │   │   ├── reactions.rs  # Reactions (Unicode + custom emoji)
│   │   │   ├── emoji.rs      # MSC2545 pack resolution
│   │   │   ├── stickers.rs   # Sticker pack handling & sending
│   │   │   ├── media.rs      # Authenticated media, cache
│   │   │   ├── crypto.rs     # E2EE status, cross-signing, key backup
│   │   │   ├── verification.rs # SAS verification flow lifecycle (watchers, registry)
│   │   │   └── spaces.rs     # Space hierarchy
│   │   ├── gif/              # GIF search integration
│   │   │   ├── mod.rs
│   │   │   ├── giphy.rs      # Giphy API client
│   │   │   └── klipy.rs      # Klipy API client
│   │   ├── config/           # Config & theme loading
│   │   │   ├── mod.rs
│   │   │   ├── theme.rs      # Theme parsing, validation
│   │   │   └── quarkrc.rs    # vimrc-style keybinding parser
│   │   └── commands.rs       # Tauri IPC command handlers
│   ├── Cargo.toml
│   └── tauri.conf.json
├── src/                      # Web frontend
│   ├── index.html
│   ├── main.ts               # Entry point, Tauri IPC bindings
│   ├── ui/
│   │   ├── App.ts            # Root layout (room list + timeline + input)
│   │   ├── ModalManager.ts   # Open-overlay registry (replaces isVisible switchyards)
│   │   ├── DialogBase.ts     # Shared dialog chrome: overlay, header, Esc, form rows
│   │   ├── PickerBase.ts     # Shared picker overlay + keymap-driven SelectionList
│   │   ├── RoomList.ts       # Room list panel
│   │   ├── TabsDialog.ts     # Room-list tabs: show, hide, order, edit
│   │   ├── Timeline.ts       # Message rendering
│   │   ├── MessageRow.ts     # Single message (text, images, emoji)
│   │   ├── ReplyPreview.ts   # Inline reply rendering
│   │   ├── ThreadView.ts     # Thread panel (the open thread, in the timeline)
│   │   ├── thread_split.ts   # Parts the room around the thread panel (paint only)
│   │   ├── Reactions.ts      # Reaction bar
│   │   ├── UserListCard.ts   # Hover card listing readers / who reacted
│   │   ├── Input.ts          # Compose bar with mode indicator
│   │   ├── EmojiPicker.ts    # The emoji picker overlay (compose + reactions; sticker/GIF tabs)
│   │   ├── EmojiBrowser.ts   # Its emoji tab: search, category bar, grid
│   │   ├── StickerBrowser.ts # Its sticker tab: search, grid of the room's packs
│   │   ├── picker_panel.ts   # The tab interface and the one key router both tabs use
│   │   ├── emoji_catalog.ts  # Emoji model: sections, dedupe, search, pick output
│   │   ├── grid_nav.ts       # Up/down in a grid of sections
│   │   ├── StickerPicker.ts  # Re-exports StickerEntry (the tab is StickerBrowser)
│   │   ├── GifPicker.ts      # GIF search overlay
│   │   ├── ShortcodePreview.ts # Inline emoji preview popup
│   │   ├── MemberList.ts     # Room member sidebar
│   │   └── Verification.ts   # SAS verification dialog
│   ├── vim/
│   │   ├── mode.ts           # Mode state machine
│   │   ├── keybindings.ts    # Keymap resolution
│   │   └── commands.ts       # : command parser
│   ├── theme/
│   │   ├── loader.ts         # Apply theme from backend
│   │   └── vars.css          # CSS custom properties
│   └── style/
│       └── base.css          # Monospace terminal base styles
├── scripts/                  # Build-time asset generation
│   ├── gen-icons.sh          # Full icon pipeline (run this)
│   ├── gen-master-icon.py    # 32px art -> padded master
│   ├── gen-ios-icons.py      # iOS set (black-composited, no alpha)
│   ├── canonicalize-icns.py  # Stable .icns chunk order (idempotent regen)
│   ├── pnglib.py             # Dependency-free PNG read/write
│   └── gen-emoji.mjs         # Emoji shortcode data
├── themes/                   # Built-in theme files
│   ├── phosphor.toml
│   ├── amber.toml
│   ├── dracula.toml
│   └── ...
└── README.md
```
