import Intents
import UserNotifications

/// Turns a metadata push into something worth reading.
///
/// The pusher registers `format: event_id_only`, so all that arrives is a room
/// id and an event id — deliberately, since anything more would mean message
/// content passing through our gateway. Resolving it costs one authenticated
/// request against the homeserver.
///
/// No decryption happens here: encrypted rooms render a fixed string until the
/// Rust NSE crate lands. Everything is best-effort — any failure delivers the
/// push unmodified (the `loc-key` placeholder) rather than nothing at all.
final class NotificationService: UNNotificationServiceExtension {
    private var delivery: Delivery?

    override func didReceive(
        _ request: UNNotificationRequest,
        withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void
    ) {
        // A counts push says the user read something elsewhere. It's handled
        // before anything else and is never shown, so every path through it,
        // the timeout included, hands back the empty content.
        if let totalUnread = CountsPush.totalUnread(of: request.content) {
            let silent = UNNotificationContent()
            let delivery = Delivery(handler: contentHandler, fallback: silent)
            self.delivery = delivery
            Task {
                await CountsPush.clearRead(totalUnread: totalUnread, shared: SharedState.load())
                delivery.send(silent)
            }
            return
        }

        let content = (request.content.mutableCopy() as? UNMutableNotificationContent)
            ?? UNMutableNotificationContent()

        let roomId = request.content.userInfo["room_id"] as? String

        // Group by room on every path, including the ones below that bail out:
        // a notification that could not be resolved still belongs to its room's
        // stack, not loose at the top of the list.
        if let roomId {
            content.threadIdentifier = roomId
            // Reply and Mark as read only appear on a notification that names
            // the category they were registered under (`initNotificationRouting`
            // registers `quark_message` on iOS as well as Android). A pushed
            // notification carries whatever the aps payload set, which is
            // nothing — so without this the handlers are unreachable on exactly
            // the notifications an iOS user sees most.
            content.categoryIdentifier = "quark_message"
        }

        // The fallback is a snapshot, not `content` itself. `render` writes
        // title and body into that object one at a time, from a task this
        // thread never joins, so for most of the extension's life it holds a
        // resolved sender over the original loc-key body — precisely the
        // half-filled notification the fallback exists to prevent — and handing
        // it to iOS while the task goes on writing is an unsynchronised read of
        // a class that promises no thread safety. Copied here, before anything
        // asynchronous starts, it cannot change afterwards.
        let delivery = Delivery(
            handler: contentHandler,
            fallback: (content.copy() as? UNNotificationContent) ?? request.content
        )
        self.delivery = delivery

        guard
            let roomId,
            let eventId = request.content.userInfo["event_id"] as? String,
            let shared = SharedState.load()
        else {
            return delivery.send(content)
        }

        Task {
            guard let event = try? await shared.context(roomId: roomId, eventId: eventId) else {
                return delivery.send(content)
            }
            delivery.send(await event.render(into: content, roomId: roomId, preferences: shared))
        }
    }

    /// About 30s of wall clock, then iOS delivers whatever was last set. Hand
    /// back the unmodified content rather than a half-filled one.
    override func serviceExtensionTimeWillExpire() {
        delivery?.expire()
    }
}

// ─── Delivering exactly once ─────────────────────────────────────────────────

/// The content handler must be called once and only once, and two things race
/// to call it: the fetch finishing, and iOS running out of patience. Calling it
/// twice is undefined; never calling it drops the notification.
private final class Delivery {
    private let handler: (UNNotificationContent) -> Void
    /// Must be an object nothing else is still writing to — the point of it is
    /// to be deliverable at any instant, including mid-render.
    private let fallback: UNNotificationContent
    private let lock = NSLock()
    private var sent = false

    init(handler: @escaping (UNNotificationContent) -> Void, fallback: UNNotificationContent) {
        self.handler = handler
        self.fallback = fallback
    }

    func send(_ content: UNNotificationContent) {
        lock.lock()
        let alreadySent = sent
        sent = true
        lock.unlock()
        if !alreadySent {
            handler(content)
        }
    }

    func expire() {
        send(fallback)
    }
}

// ─── Read elsewhere: counts pushes (#58) ─────────────────────────────────────

/// Clears pushed notifications for rooms the user has read on another device,
/// while this one sits locked and nothing of the app's is running.
///
/// Synapse sends a counts-only push when a read receipt changes the badge.
/// Vanilla Sygnal forwards that as `{"aps": {"badge": N}}`, a badge-only push
/// that runs no code. Our patched Sygnal (`contrib/sygnal/counts-push-as-alert.patch`)
/// sends it as a `mutable-content` alert carrying `unread_count` and no
/// `event_id`, which wakes this extension.
///
/// That push names **no room**. Synapse's `_send_badge` sends
/// `{"id": "", "type": null, "counts": {"unread": N}}`, and N is the total for
/// the whole account. So:
///
/// - **Total zero**: everything is read, so every room's notifications go,
///   with no network and no credentials.
/// - **Total above zero**: one filtered `/sync`, limited to the rooms that
///   still have notifications on screen, reads each room's own count, and the
///   rooms at zero are cleared.
///
/// The content handed back is empty, and iOS doesn't display a notification
/// with empty content. Apple doesn't document that behaviour; Signal relies on
/// the same thing. Re-test it on every major iOS release. If it ever changes,
/// each read on another device will show a blank notification.
private enum CountsPush {
    /// The account-wide unread count, if this is a counts push, or nil for an
    /// event push. An event push always carries `event_id` (Sygnal only takes
    /// the event-id-only path when there is one), so a missing `event_id` plus
    /// a count is unambiguous.
    static func totalUnread(of content: UNNotificationContent) -> Int? {
        let info = content.userInfo
        guard info["event_id"] == nil else { return nil }
        return (info["unread_count"] as? NSNumber)?.intValue
    }

    static func clearRead(totalUnread: Int, shared: SharedState?) async {
        let center = UNUserNotificationCenter.current()
        let delivered = await center.deliveredNotifications()

        // Only room notifications. Anything else the app posted locally is not
        // what a read receipt speaks for.
        var byRoom: [String: [String]] = [:]
        for notification in delivered {
            let room = notification.request.content.threadIdentifier
            guard room.hasPrefix("!") else { continue }
            byRoom[room, default: []].append(notification.request.identifier)
        }
        guard !byRoom.isEmpty else { return }

        let readRooms: Set<String>
        if totalUnread <= 0 {
            readRooms = Set(byRoom.keys)
        } else {
            // No credentials (logged out, or a device not yet unlocked since
            // boot) or a failed request means nothing gets cleared. Leaving a
            // stale notification up is better than removing one the user has
            // not seen.
            guard
                let shared,
                let counts = try? await shared.notificationCounts(rooms: Array(byRoom.keys))
            else { return }
            readRooms = Set(counts.filter { $0.value == 0 }.keys)
        }

        let ids = readRooms.flatMap { byRoom[$0] ?? [] }
        if !ids.isEmpty {
            center.removeDeliveredNotifications(withIdentifiers: ids)
        }
    }
}

// ─── What the app left in the shared container ───────────────────────────────

/// The app group is the only channel between the app and this process: an
/// extension cannot read the app's keychain, and the config directory is not
/// shared. `secrets.rs` writes both files.
private struct SharedState {
    let homeserver: String
    let accessToken: String
    let showBody: Bool
    let showSender: Bool

    private static let appGroup = "group.tel.quark.app"

    private struct Credentials: Decodable {
        let homeserver_url: String
        let access_token: String
    }

    private struct Display: Decodable {
        let show_body: Bool
        let show_sender: Bool
    }

    static func load() -> SharedState? {
        guard
            let dir = FileManager.default
                .containerURL(forSecurityApplicationGroupIdentifier: appGroup)
        else { return nil }

        // No credentials means logged out, or a file the device is too locked to
        // read. Either way there is nothing to fetch with.
        guard
            let data = try? Data(contentsOf: dir.appendingPathComponent("nse-credentials.json")),
            let credentials = try? JSONDecoder().decode(Credentials.self, from: data)
        else { return nil }

        // Missing display preferences fall back to showing everything, matching
        // `NotificationConfig::default`. This file is written unprotected so
        // that a locked device cannot silently turn "hide previews" back on.
        let display = (try? Data(contentsOf: dir.appendingPathComponent("nse-display.json")))
            .flatMap { try? JSONDecoder().decode(Display.self, from: $0) }

        return SharedState(
            homeserver: credentials.homeserver_url,
            accessToken: credentials.access_token,
            showBody: display?.show_body ?? true,
            showSender: display?.show_sender ?? true
        )
    }
}

// ─── Resolving the event ─────────────────────────────────────────────────────

/// What one `/context` request yields: the event itself plus enough room state
/// to name the room and its sender — and their avatars — without a second
/// round trip.
private struct ResolvedEvent {
    let type: String
    let sender: String
    let body: String?
    let roomName: String?
    let senderName: String?
    let roomAvatarMxc: String?
    let senderAvatarMxc: String?

    var isEncrypted: Bool { type == "m.room.encrypted" }
}

extension SharedState {
    /// One authenticated GET. `limit=0` asks for no surrounding messages — the
    /// event and the room state are all this needs — and the lazy-loading filter
    /// keeps the state from carrying every member of a large room, which would
    /// be the bulk of the response and most of the 24 MB an extension gets.
    func context(roomId: String, eventId: String) async throws -> ResolvedEvent? {
        if let event = try await requestContext(roomId: roomId, eventId: eventId, lazyLoad: true) {
            return event
        }
        // A homeserver that rejects the filter is worth one retry without it;
        // the alternative is every notification on that server staying generic.
        return try await requestContext(roomId: roomId, eventId: eventId, lazyLoad: false)
    }

    private func requestContext(
        roomId: String,
        eventId: String,
        lazyLoad: Bool
    ) async throws -> ResolvedEvent? {
        // Room and event ids contain `!`, `$` and `:`. Encoding everything but
        // the alphanumerics is over-broad and always correct; an unencoded room
        // id produces a 404 that reads like a permissions problem.
        let escape = { (s: String) in
            s.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? s
        }
        var path = "\(base)/_matrix/client/v3/rooms/\(escape(roomId))/context/\(escape(eventId))?limit=0"
        if lazyLoad {
            path += "&filter=\(escape("{\"lazy_load_members\":true}"))"
        }
        guard let url = URL(string: path) else { return nil }

        var request = URLRequest(url: url)
        request.setValue("Bearer \(accessToken)", forHTTPHeaderField: "Authorization")
        // Well inside the extension's budget, leaving room to fall back.
        request.timeoutInterval = 10

        let (data, response) = try await URLSession.shared.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { return nil }
        return Self.parse(data)
    }

    /// Each room's own notification count, for just the rooms named.
    ///
    /// It's an initial `/sync` reduced to almost nothing. The room filter keeps
    /// it to the rooms still on screen, and everything but the counts is
    /// filtered out: no state, ephemeral events, account data or presence, and
    /// a one-event timeline. (A zero limit is not accepted by every server.)
    /// `set_presence=offline` matters: without it, a locked phone in a pocket
    /// would mark the user online every time they read something elsewhere.
    ///
    /// A room that is missing from `join` (left, or the server dropped it) is
    /// absent from the result, so it is not cleared.
    func notificationCounts(rooms: [String]) async throws -> [String: Int]? {
        let none: [String: Any] = ["types": [String]()]
        let filter: [String: Any] = [
            "presence": none,
            "account_data": none,
            "room": [
                "rooms": rooms,
                "timeline": ["limit": 1],
                "state": ["types": [String](), "lazy_load_members": true],
                "ephemeral": none,
                "account_data": none,
            ] as [String: Any],
        ]
        guard
            let filterData = try? JSONSerialization.data(withJSONObject: filter),
            let filterJSON = String(data: filterData, encoding: .utf8),
            let encoded = filterJSON.addingPercentEncoding(withAllowedCharacters: .alphanumerics),
            let url = URL(string: "\(base)/_matrix/client/v3/sync?timeout=0&set_presence=offline&filter=\(encoded)")
        else { return nil }

        var request = URLRequest(url: url)
        request.setValue("Bearer \(accessToken)", forHTTPHeaderField: "Authorization")
        request.timeoutInterval = 20

        let (data, response) = try await URLSession.shared.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { return nil }
        return Self.parseCounts(data)
    }

    private static func parseCounts(_ data: Data) -> [String: Int]? {
        guard
            let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
            let rooms = root["rooms"] as? [String: Any]
        else { return nil }
        let joined = rooms["join"] as? [String: Any] ?? [:]
        var counts: [String: Int] = [:]
        for (roomId, value) in joined {
            guard
                let room = value as? [String: Any],
                let unread = room["unread_notifications"] as? [String: Any],
                let count = (unread["notification_count"] as? NSNumber)?.intValue
            else { continue }
            counts[roomId] = count
        }
        return counts
    }

    private var base: String {
        homeserver.hasSuffix("/") ? String(homeserver.dropLast()) : homeserver
    }

    private static func parse(_ data: Data) -> ResolvedEvent? {
        guard
            let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
            let event = root["event"] as? [String: Any],
            let type = event["type"] as? String,
            let sender = event["sender"] as? String
        else { return nil }

        let content = event["content"] as? [String: Any]
        let state = root["state"] as? [[String: Any]] ?? []

        var roomName: String?
        var roomAvatar: String?
        var senderName: String?
        var senderAvatar: String?
        for stateEvent in state {
            let stateContent = stateEvent["content"] as? [String: Any]
            switch stateEvent["type"] as? String {
            case "m.room.name":
                roomName = stateContent?["name"] as? String
            case "m.room.avatar":
                roomAvatar = stateContent?["url"] as? String
            case "m.room.member" where stateEvent["state_key"] as? String == sender:
                senderName = stateContent?["displayname"] as? String
                senderAvatar = stateContent?["avatar_url"] as? String
            default:
                break
            }
        }

        return ResolvedEvent(
            type: type,
            sender: sender,
            body: content?["body"] as? String,
            roomName: roomName?.isEmpty == false ? roomName : nil,
            senderName: senderName?.isEmpty == false ? senderName : nil,
            roomAvatarMxc: roomAvatar,
            senderAvatarMxc: senderAvatar
        )
    }

    /// Fetch an avatar thumbnail, or nil — a notification without an avatar
    /// beats one that never arrives because a media fetch hung.
    ///
    /// The authenticated media endpoint is Matrix 1.11; the unauthenticated v3
    /// path is the fallback for older homeservers.
    func thumbnail(mxc: String?) async -> INImage? {
        guard let mxc, mxc.hasPrefix("mxc://") else { return nil }
        let parts = mxc.dropFirst("mxc://".count).split(separator: "/", maxSplits: 1)
        guard parts.count == 2 else { return nil }
        let escape = { (s: Substring) in
            String(s).addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? String(s)
        }
        let suffix = "thumbnail/\(escape(parts[0]))/\(escape(parts[1]))?width=192&height=192&method=crop"

        for path in [
            "\(base)/_matrix/client/v1/media/\(suffix)",
            "\(base)/_matrix/media/v3/\(suffix)",
        ] {
            guard let url = URL(string: path) else { continue }
            var request = URLRequest(url: url)
            request.setValue("Bearer \(accessToken)", forHTTPHeaderField: "Authorization")
            request.timeoutInterval = 5
            guard
                let (data, response) = try? await URLSession.shared.data(for: request),
                (response as? HTTPURLResponse)?.statusCode == 200,
                !data.isEmpty
            else { continue }
            return INImage(imageData: data)
        }
        return nil
    }
}

// ─── Rendering ───────────────────────────────────────────────────────────────

private extension ResolvedEvent {
    /// Render as a communication notification — the API that gets a sender
    /// avatar and a native "sender, in group" header, the way Messages does.
    ///
    /// Falls back to plain title/body text mirroring
    /// `notifications::format_notification`, so the two paths always agree on
    /// the privacy flags: with `show_sender` off nothing identifying is shown,
    /// which also rules the intent out entirely — it exists to display exactly
    /// what that flag hides.
    func render(
        into content: UNMutableNotificationContent,
        roomId: String,
        preferences: SharedState
    ) async -> UNNotificationContent {
        let senderDisplay = senderName ?? sender

        // A DM has no m.room.name, and naming it by its room id helps nobody:
        // the sender *is* the conversation.
        content.title = preferences.showSender
            ? roomName.map { "\(senderDisplay) in \($0)" } ?? senderDisplay
            : "New Message"
        content.body = renderedBody(showBody: preferences.showBody)
        content.threadIdentifier = roomId

        guard preferences.showSender else { return content }
        return await communicationStyled(
            content, roomId: roomId, senderDisplay: senderDisplay, preferences: preferences
        )
    }

    private func communicationStyled(
        _ content: UNMutableNotificationContent,
        roomId: String,
        senderDisplay: String,
        preferences: SharedState
    ) async -> UNNotificationContent {
        // DMs wear the sender's face; named rooms wear the room's. Either way
        // the other is the fallback — a wrong avatar beats a grey monogram.
        let avatarMxc = roomName == nil
            ? (senderAvatarMxc ?? roomAvatarMxc)
            : (roomAvatarMxc ?? senderAvatarMxc)
        let avatar = await preferences.thumbnail(mxc: avatarMxc)

        let senderPerson = INPerson(
            personHandle: INPersonHandle(value: sender, type: .unknown),
            nameComponents: nil,
            displayName: senderDisplay,
            image: roomName == nil ? avatar : nil,
            contactIdentifier: nil,
            customIdentifier: sender
        )
        // The recipient is this device's user. iOS only renders the group name
        // when the intent actually describes a group — a sender alone reads as
        // a DM regardless of speakableGroupName.
        let me = INPerson(
            personHandle: INPersonHandle(value: "self", type: .unknown),
            nameComponents: nil,
            displayName: nil,
            image: nil,
            contactIdentifier: nil,
            customIdentifier: nil,
            isMe: true
        )

        let intent = INSendMessageIntent(
            recipients: [me],
            outgoingMessageType: .outgoingMessageText,
            content: content.body,
            speakableGroupName: roomName.map { INSpeakableString(spokenPhrase: $0) },
            conversationIdentifier: roomId,
            serviceName: nil,
            sender: senderPerson,
            attachments: nil
        )
        if roomName != nil, let avatar {
            intent.setImage(avatar, forParameterNamed: \.speakableGroupName)
        }

        let interaction = INInteraction(intent: intent, response: nil)
        interaction.direction = .incoming
        try? await interaction.donate()

        // `updating(from:)` re-titles from the intent (sender name, group
        // name) and attaches the avatar. If iOS declines — the communication
        // entitlement missing is the usual cause — the plain rendering above
        // already says everything but the picture.
        return (try? content.updating(from: intent)) ?? content
    }

    private func renderedBody(showBody: Bool) -> String {
        guard showBody else { return "You have a new message" }
        if isEncrypted {
            // Phase 4 gives the extension a crypto store to open. Until then
            // this is the honest answer, not a failure.
            return "Encrypted message"
        }
        if let body = body, !body.isEmpty {
            // Lock-screen notifications are one line; a pasted stack trace
            // should not push the room name off the top of it.
            return body.replacingOccurrences(of: "\n", with: " ")
        }
        switch type {
        case "m.sticker":
            return "Sent a sticker"
        case "m.room.member":
            return "Invited you"
        default:
            return "You have a new message"
        }
    }
}
