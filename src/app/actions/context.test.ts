import { describe, it, expect, beforeEach } from "vitest";
import {
  _applyEdits,
  stripReplyFallback,
  _buildThreadRootCounts,
  _resolveReactionImage,
  roomInfoToEntry,
  _buildFormattedBodyWithEmoji,
  replaceUnicodeEmojiShortcodes,
  prepareOutgoingBody,
  consumeOwnSentEvent,
  resolveDisplayName,
  timelineEventToMessage,
  timelineEventToThreadMessage,
  _messageMediaCache,
  _emojiImageCache,
  _shortcodeToMxcByRoom,
  _shortcodeToMxcEverywhere,
  _memberDisplayName,
  _dmUserByRoom,
  _ownSentEventIds,
  _replyPreviewCache,
} from "./context.js";
import { AppState } from "../state.js";
import type { TimelineEvent, RoomInfo } from "../../ipc/types.js";

// The pure converters/reconcilers that turn IPC payloads into UI state. These
// encode the trickiest, most drift-prone logic in the actions layer (edit
// reconciliation, reply-fallback stripping, custom-emoji HTML building) and had
// zero coverage. The shared module-level caches are cleared before each test.

function makeEvent(over: Partial<TimelineEvent> = {}): TimelineEvent {
  return {
    event_id: "$e",
    sender: "@bob:x",
    body: "hi",
    formatted_body: null,
    timestamp: 1000,
    msg_type: "m.text",
    is_edit: false,
    relates_to_event_id: null,
    in_reply_to: null,
    thread_root: null,
    media_url: null,
    media_mimetype: null,
    media_width: null,
    media_height: null,
    ...over,
  };
}

function makeRoom(over: Partial<RoomInfo> = {}): RoomInfo {
  return {
    room_id: "!r:x",
    name: "Room",
    topic: null,
    avatar_url: null,
    unread_count: 0,
    notification_count: 0,
    is_direct: false,
    is_encrypted: false,
    member_count: 2,
    muted: false,
    ...over,
  };
}

beforeEach(() => {
  for (const m of [_emojiImageCache, _shortcodeToMxcByRoom, _shortcodeToMxcEverywhere, _memberDisplayName, _dmUserByRoom, _replyPreviewCache]) m.clear();
  _ownSentEventIds.clear();
  AppState.patch({ ownUserId: null });
});

describe("_applyEdits", () => {
  it("returns the original events unchanged when there are no edits", () => {
    const events = [makeEvent({ event_id: "$1" }), makeEvent({ event_id: "$2" })];
    expect(_applyEdits(events)).toEqual(events);
  });

  it("applies an edit to its original, drops the edit, and records the original body", () => {
    const original = makeEvent({ event_id: "$1", body: "old" });
    const edit = makeEvent({
      event_id: "$2",
      body: "new",
      is_edit: true,
      relates_to_event_id: "$1",
      timestamp: 2000,
    });
    const out = _applyEdits([original, edit]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      event_id: "$1",
      body: "new",
      was_edited: true,
      original_body: "old",
    });
  });

  it("keeps the latest edit by timestamp when several edits target one event", () => {
    const original = makeEvent({ event_id: "$1", body: "v0" });
    const e1 = makeEvent({ event_id: "$2", body: "v1", is_edit: true, relates_to_event_id: "$1", timestamp: 2000 });
    const e2 = makeEvent({ event_id: "$3", body: "v2", is_edit: true, relates_to_event_id: "$1", timestamp: 3000 });
    // Pass them out of order to prove it's timestamp-based, not positional.
    const out = _applyEdits([original, e2, e1]);
    expect(out[0].body).toBe("v2");
  });

  it("ignores an edit whose target is not present", () => {
    const edit = makeEvent({ event_id: "$2", is_edit: true, relates_to_event_id: "$missing", timestamp: 2000 });
    expect(_applyEdits([edit])).toEqual([]);
  });
});

describe("stripReplyFallback", () => {
  it("removes the > quoted block up to the first blank line", () => {
    const { body } = stripReplyFallback("> Alice said\n> something\n\nmy reply");
    expect(body).toBe("my reply");
  });

  it("leaves the body untouched when the prefix is not all quote lines", () => {
    const input = "not a quote\n\nmore text";
    expect(stripReplyFallback(input).body).toBe(input);
  });

  it("leaves a body without a blank-line separator untouched", () => {
    expect(stripReplyFallback("> only a quote").body).toBe("> only a quote");
  });

  it("strips a leading <mx-reply> block from the HTML body", () => {
    const html = "<mx-reply><blockquote>quoted</blockquote></mx-reply>actual <b>reply</b>";
    expect(stripReplyFallback("x", html).htmlBody).toBe("actual <b>reply</b>");
  });
});

describe("_buildThreadRootCounts", () => {
  const counts = (events: TimelineEvent[]) =>
    new Map([..._buildThreadRootCounts(events)].map(([root, t]) => [root, t.count]));

  it("counts replies per thread root and ignores non-threaded events", () => {
    const tallies = _buildThreadRootCounts([
      makeEvent({ event_id: "$1", thread_root: "$root" }),
      makeEvent({ event_id: "$2", thread_root: "$root" }),
      makeEvent({ event_id: "$3", thread_root: "$other" }),
      makeEvent({ event_id: "$4" }),
    ]);
    expect(tallies.get("$root")).toEqual({ count: 2, replyIds: ["$1", "$2"] });
    expect(tallies.get("$other")).toEqual({ count: 1, replyIds: ["$3"] });
    expect(tallies.has("$4")).toBe(false);
  });

  // The loaded events hold only the replies inside the window; the server's
  // bundled summary counts every reply up to its latest one. A loaded reply
  // sent after that is not in it — taking the higher of the two lost it.
  it("adds the loaded replies sent after the server's count to it", () => {
    expect(counts([
      makeEvent({ event_id: "$root", thread_reply_count: 12, thread_latest_reply_ts: 1_000 }),
      makeEvent({ event_id: "$counted", thread_root: "$root", timestamp: 1_000 }),
      makeEvent({ event_id: "$live", thread_root: "$root", timestamp: 2_000 }),
    ]).get("$root")).toBe(13);
  });

  it("lists the loaded replies a count includes, the server's or not", () => {
    expect(_buildThreadRootCounts([
      makeEvent({ event_id: "$root", thread_reply_count: 12, thread_latest_reply_ts: 1_000 }),
      makeEvent({ event_id: "$counted", thread_root: "$root", timestamp: 1_000 }),
      makeEvent({ event_id: "$live", thread_root: "$root", timestamp: 2_000 }),
    ]).get("$root")!.replyIds).toEqual(["$counted", "$live"]);
  });

  it("counts a reply loaded twice once", () => {
    expect(counts([
      makeEvent({ event_id: "$1", thread_root: "$root" }),
      makeEvent({ event_id: "$1", thread_root: "$root" }),
    ]).get("$root")).toBe(1);
  });

  // No timestamp to tell which replies the server's count includes.
  it("without the count's timestamp, takes the higher of it and the loaded replies", () => {
    const tallies = counts([
      makeEvent({ event_id: "$root", thread_reply_count: 40 }),
      makeEvent({ event_id: "$1", thread_root: "$root" }),
      makeEvent({ event_id: "$old", thread_reply_count: 3 }),
      makeEvent({ event_id: "$stale", thread_reply_count: 1 }),
      makeEvent({ event_id: "$2", thread_root: "$stale" }),
      makeEvent({ event_id: "$3", thread_root: "$stale" }),
    ]);
    expect(tallies.get("$root")).toBe(40);
    expect(tallies.get("$old")).toBe(3);
    expect(tallies.get("$stale")).toBe(2);
  });
});

describe("_resolveReactionImage", () => {
  it("returns a cached data URL for an mxc:// key", () => {
    _emojiImageCache.set("mxc://x/y", "data:image/png;base64,AAA");
    expect(_resolveReactionImage("mxc://x/y")).toBe("data:image/png;base64,AAA");
  });

  it("returns undefined for a plain unicode key", () => {
    expect(_resolveReactionImage("👍")).toBeUndefined();
  });

  it("returns undefined for an mxc key that isn't cached yet", () => {
    expect(_resolveReactionImage("mxc://not/cached")).toBeUndefined();
  });
});

describe("roomInfoToEntry", () => {
  it("falls back to the room ID when name is null and maps unread/mention counts", () => {
    const entry = roomInfoToEntry(makeRoom({ name: null, unread_count: 3, notification_count: 1 }));
    expect(entry.name).toBe("!r:x");
    expect(entry.unreadCount).toBe(3);
    expect(entry.mentionCount).toBe(1);
    expect(entry.dmUserId).toBeUndefined();
    expect(entry.presence).toBeUndefined();
  });

  it("resolves DM presence from the cache, defaulting to offline", () => {
    _dmUserByRoom.set("!dm:x", "@carol:x");
    AppState.cacheUserPresence("@carol:x", "online");
    const online = roomInfoToEntry(makeRoom({ room_id: "!dm:x", is_direct: true }));
    expect(online.dmUserId).toBe("@carol:x");
    expect(online.presence).toBe("online");

    _dmUserByRoom.set("!dm2:x", "@dave:x"); // no cached presence
    const offline = roomInfoToEntry(makeRoom({ room_id: "!dm2:x", is_direct: true }));
    expect(offline.presence).toBe("offline");
  });

  // The mute flag drives the room-list indicator and the unread-highlight
  // suppression, and it comes from the backend's push-rule lookup — it used to
  // be hardcoded false, so nothing muted ever showed as muted.
  it("carries the room's muted flag through to the entry", () => {
    expect(roomInfoToEntry(makeRoom({ muted: true })).muted).toBe(true);
    expect(roomInfoToEntry(makeRoom({ muted: false })).muted).toBe(false);
  });

  it("treats a payload without the muted field as unmuted", () => {
    const room = makeRoom();
    delete (room as Partial<RoomInfo>).muted;
    expect(roomInfoToEntry(room).muted).toBe(false);
  });
});

/** Make a custom shortcode resolvable in room "!r", as its packs loading would. */
function seedShortcode(shortcode: string, mxc: string): void {
  const map = _shortcodeToMxcByRoom.get("!r") ?? new Map<string, string>();
  map.set(shortcode, mxc);
  _shortcodeToMxcByRoom.set("!r", map);
}

describe("_buildFormattedBodyWithEmoji", () => {
  beforeEach(() => {
    _shortcodeToMxcByRoom.clear();
    _shortcodeToMxcEverywhere.clear();
  });

  // #12: a shortcode belongs to the rooms whose packs hold it. The map used to
  // be app-wide and never cleared, so a space pack's emoji loaded in one room
  // turned into an image in rooms outside the space.
  it("does not resolve a shortcode loaded for another room", () => {
    seedShortcode("party", "mxc://emoji/party");
    expect(_buildFormattedBodyWithEmoji("yay :party:", "!other")).toBeUndefined();
  });

  // Review fix: a room not loaded yet still resolves the packs that apply in
  // every room (personal, favorites); a loaded room's own map decides alone.
  it("resolves the everywhere packs in a room whose packs have not loaded", () => {
    _shortcodeToMxcEverywhere.set("mine", "mxc://emoji/mine");
    expect(_buildFormattedBodyWithEmoji(":mine:", "!fresh")).toContain('src="mxc://emoji/mine"');
    seedShortcode("party", "mxc://emoji/party");
    expect(_buildFormattedBodyWithEmoji(":mine:", "!r")).toBeUndefined();
  });

  it("returns undefined when no known custom shortcode is present", () => {
    expect(_buildFormattedBodyWithEmoji("just text :unknown:", "!r")).toBeUndefined();
  });

  it("replaces a known shortcode with an mx-emoticon img and keeps surrounding text", () => {
    seedShortcode("party", "mxc://emoji/party");
    const html = _buildFormattedBodyWithEmoji("yay :party: time", "!r");
    expect(html).toBe(
      'yay <img data-mx-emoticon height="32" src="mxc://emoji/party" alt=":party:" title=":party:"> time',
    );
  });

  it("HTML-escapes the plain-text segments around the emoji", () => {
    seedShortcode("ok", "mxc://emoji/ok");
    const html = _buildFormattedBodyWithEmoji("a < b & c :ok:", "!r");
    expect(html).toContain("a &lt; b &amp; c ");
    expect(html).toContain("data-mx-emoticon");
  });

  it("leaves unknown shortcodes as escaped literal text", () => {
    seedShortcode("known", "mxc://emoji/known");
    const html = _buildFormattedBodyWithEmoji(":unknown: :known:", "!r");
    expect(html).toContain(":unknown:");
    expect(html).toContain("data-mx-emoticon");
  });
});

describe("replaceUnicodeEmojiShortcodes", () => {
  it("replaces a built-in Unicode shortcode with its glyph", () => {
    expect(replaceUnicodeEmojiShortcodes("hi :grinning:!", "!r")).toBe("hi 😀!");
  });

  it("replaces multiple shortcodes in one string", () => {
    expect(replaceUnicodeEmojiShortcodes(":grinning: :grinning:", "!r")).toBe("😀 😀");
  });

  it("leaves unknown shortcodes untouched", () => {
    expect(replaceUnicodeEmojiShortcodes("nope :definitely_not_real_xyz:", "!r")).toBe(
      "nope :definitely_not_real_xyz:",
    );
  });

  it("leaves custom-emoji shortcodes untouched (resolved separately as images)", () => {
    // A custom shortcode is, by construction, not in the built-in Unicode table.
    seedShortcode("mycustompog", "mxc://emoji/pog");
    expect(replaceUnicodeEmojiShortcodes("gg :mycustompog:", "!r")).toBe("gg :mycustompog:");
  });
});

describe("prepareOutgoingBody", () => {
  it("converts a Unicode shortcode to a glyph in the plain body, no formatted body", () => {
    expect(prepareOutgoingBody("hi :grinning:", "!r")).toEqual({
      body: "hi 😀",
      formattedBody: undefined,
    });
  });

  it("keeps a custom shortcode in the plain body and resolves it to an image in the formatted body", () => {
    seedShortcode("party", "mxc://emoji/party");
    const { body, formattedBody } = prepareOutgoingBody("yay :party:", "!r");
    expect(body).toBe("yay :party:");
    expect(formattedBody).toBe(
      'yay <img data-mx-emoticon height="32" src="mxc://emoji/party" alt=":party:" title=":party:">',
    );
  });

  it("handles Unicode and custom emoji together", () => {
    seedShortcode("party", "mxc://emoji/party");
    const { body, formattedBody } = prepareOutgoingBody(":grinning: :party:", "!r");
    expect(body).toBe("😀 :party:");
    expect(formattedBody).toBe(
      '😀 <img data-mx-emoticon height="32" src="mxc://emoji/party" alt=":party:" title=":party:">',
    );
  });

  it("preserves inline markdown alongside a Unicode glyph", () => {
    const { body, formattedBody } = prepareOutgoingBody("**bold** :grinning:", "!r");
    expect(body).toBe("**bold** 😀");
    expect(formattedBody).toBe("<strong>bold</strong> 😀");
  });

  // `:b:` and `:100:` are built-in shortcodes, so a Nix lambda `a:b:c` used to go
  // out as `a🅱️c` — in the plain body and the formatted one alike.
  it("leaves shortcodes in a fenced code block literal in both bodies", () => {
    const raw = "```nix\nf = a:b:c; # :100:\n```\n:100:";
    const { body, formattedBody } = prepareOutgoingBody(raw, "!r");
    expect(body).toBe("```nix\nf = a:b:c; # :100:\n```\n💯");
    expect(formattedBody).toBe('<pre><code class="language-nix">f = a:b:c; # :100:</code></pre>💯');
  });

  it("leaves shortcodes in a code span literal in both bodies", () => {
    const { body, formattedBody } = prepareOutgoingBody("`a:b:c` :100:", "!r");
    expect(body).toBe("`a:b:c` 💯");
    expect(formattedBody).toBe("<code>a:b:c</code> 💯");
  });

  it("leaves a custom shortcode inside code as text, not an image", () => {
    seedShortcode("party", "mxc://emoji/party");
    const { body, formattedBody } = prepareOutgoingBody("```\n:party:\n```", "!r");
    expect(body).toBe("```\n:party:\n```");
    expect(formattedBody).toBe("<pre><code>:party:</code></pre>");
  });
});

describe("consumeOwnSentEvent", () => {
  it("returns true and removes the id on first call, false afterwards", () => {
    _ownSentEventIds.add("$mine");
    expect(consumeOwnSentEvent("$mine")).toBe(true);
    expect(consumeOwnSentEvent("$mine")).toBe(false);
    expect(consumeOwnSentEvent("$never")).toBe(false);
  });
});

describe("resolveDisplayName", () => {
  it("uses the cached display name, falling back to the raw user ID", () => {
    _memberDisplayName.set("@bob:x", "Bob");
    expect(resolveDisplayName("@bob:x")).toBe("Bob");
    expect(resolveDisplayName("@nobody:x")).toBe("@nobody:x");
  });
});

describe("timelineEventToMessage", () => {
  it("maps msg_type to the UI message type", () => {
    expect(timelineEventToMessage(makeEvent({ msg_type: "m.image" })).type).toBe("image");
    expect(timelineEventToMessage(makeEvent({ msg_type: "m.sticker" })).type).toBe("sticker");
    expect(timelineEventToMessage(makeEvent({ msg_type: "m.file" })).type).toBe("file");
    expect(timelineEventToMessage(makeEvent({ msg_type: "m.text" })).type).toBe("text");
    expect(timelineEventToMessage(makeEvent({ msg_type: "m.notice" })).type).toBe("text");
  });

  it("flags own messages by comparing against AppState.ownUserId", () => {
    AppState.patch({ ownUserId: "@me:x" });
    expect(timelineEventToMessage(makeEvent({ sender: "@me:x" })).isOwn).toBe(true);
    expect(timelineEventToMessage(makeEvent({ sender: "@other:x" })).isOwn).toBe(false);
  });

  it("maps the image caption when present and leaves it undefined otherwise", () => {
    expect(
      timelineEventToMessage(makeEvent({ msg_type: "m.image", caption: "a wild sunset" })).caption,
    ).toBe("a wild sunset");
    expect(timelineEventToMessage(makeEvent({ msg_type: "m.image" })).caption).toBeUndefined();
  });

  it("resolves the sender name from the member cache", () => {
    _memberDisplayName.set("@bob:x", "Bob");
    expect(timelineEventToMessage(makeEvent({ sender: "@bob:x" })).senderName).toBe("Bob");
  });

  // `mediaAlt` is read out by screen readers and used as the video label and
  // the download name, so it must not carry the quoted message a rich-reply
  // fallback prepends to the body. Every other body-derived field on the same
  // object is built from the stripped text.
  it("keeps the reply fallback out of mediaAlt on an uncaptioned image", () => {
    const img = makeEvent({
      event_id: "$img",
      msg_type: "m.image",
      body: "> <@alice:example.com> original text\n\ncat.png",
      media_url: "mxc://example.com/abc",
      in_reply_to: "$parent",
    });

    const msg = timelineEventToMessage(img, [img]);

    expect(msg.mediaAlt).toBe("cat.png");
  });

  it("prefers the sender's filename over the body for mediaAlt", () => {
    const img = makeEvent({
      event_id: "$img",
      msg_type: "m.image",
      body: "look at this cat",
      filename: "cat.png",
      caption: "look at this cat",
      media_url: "mxc://example.com/abc",
    });

    const msg = timelineEventToMessage(img, [img]);

    expect(msg.mediaAlt).toBe("cat.png");
    expect(msg.caption).toBe("look at this cat");
  });

  it("builds a reply preview from the referenced parent and strips the fallback", () => {
    const parent = makeEvent({ event_id: "$parent", sender: "@alice:x", body: "the original" });
    _memberDisplayName.set("@alice:x", "Alice");
    const reply = makeEvent({
      event_id: "$reply",
      in_reply_to: "$parent",
      body: "> Alice said\n> the original\n\nmy answer",
    });
    const msg = timelineEventToMessage(reply, [parent, reply]);
    expect(msg.body).toBe("my answer");
    expect(msg.replyTo).toEqual({
      eventId: "$parent",
      senderName: "Alice",
      body: "the original",
    });
  });

  it("strips the parent's own reply fallback in a reply-to-reply preview", () => {
    // A ← B ← C: C's preview must show B's words, not A's quoted text.
    const a = makeEvent({ event_id: "$a", sender: "@alice:x", body: "first message" });
    const b = makeEvent({
      event_id: "$b",
      sender: "@bob:x",
      in_reply_to: "$a",
      body: "> <@alice:x> first message\n\nsecond message",
    });
    _memberDisplayName.set("@bob:x", "Bob");
    const c = makeEvent({
      event_id: "$c",
      in_reply_to: "$b",
      body: "> <@bob:x> second message\n\nthird message",
    });
    const msg = timelineEventToMessage(c, [a, b, c]);
    expect(msg.replyTo).toEqual({
      eventId: "$b",
      senderName: "Bob",
      body: "second message",
    });
  });

  // #106: a reply whose original was not in the mapped list rendered with no
  // banner at all — the "replied-to message is old" symptom.
  it("still gives a reply a (loading) preview when its original is not loaded", () => {
    const reply = makeEvent({ event_id: "$reply", in_reply_to: "$old" });
    expect(timelineEventToMessage(reply, [reply]).replyTo).toEqual({
      eventId: "$old",
      senderName: "",
      body: "",
      state: "loading",
    });
  });

  it("finds the original in the loaded buffer when the page lacks it", () => {
    // Forward pagination maps one page at a time; the original of a reply at
    // the page's edge sits in the part of the buffer already loaded.
    const parent = makeEvent({ event_id: "$parent", sender: "@alice:x", body: "earlier" });
    const reply = makeEvent({ event_id: "$reply", in_reply_to: "$parent" });
    AppState.set("currentTimeline", [parent, reply]);
    try {
      expect(timelineEventToMessage(reply, [reply]).replyTo?.body).toBe("earlier");
    } finally {
      AppState.set("currentTimeline", []);
    }
  });

  it("uses a previously fetched original", () => {
    _replyPreviewCache.set("$fetched", { eventId: "$fetched", senderName: "Alice", body: "from the server" });
    const reply = makeEvent({ event_id: "$reply", in_reply_to: "$fetched" });
    expect(timelineEventToMessage(reply, [reply]).replyTo?.body).toBe("from the server");
  });

  it("resolves the name on an original fetched before the members arrived (#167)", () => {
    const cached = { eventId: "$fetched", senderName: "@alice:x", body: "from the server" };
    _replyPreviewCache.set("$fetched", cached);
    const reply = makeEvent({ event_id: "$reply", in_reply_to: "$fetched" });
    expect(timelineEventToMessage(reply, [reply]).replyTo?.senderName).toBe("@alice:x");
    _memberDisplayName.set("@alice:x", "Alice");
    expect(timelineEventToMessage(reply, [reply]).replyTo?.senderName).toBe("Alice");
  });

  it("quotes the edited text of an edited original", () => {
    const parent = makeEvent({ event_id: "$parent", body: "tpyo" });
    const edit = makeEvent({
      event_id: "$edit", body: "typo", is_edit: true, relates_to_event_id: "$parent", timestamp: 2000,
    });
    const reply = makeEvent({ event_id: "$reply", in_reply_to: "$parent", timestamp: 3000 });
    expect(timelineEventToMessage(reply, [parent, edit, reply]).replyTo?.body).toBe("typo");
  });

  it("maps reactions through to the UI shape", () => {
    const e = makeEvent({
      reactions: [{ key: "👍", count: 2, own: true, senders: ["@bob:x", "@me:x"], own_event_id: "$react" }],
    });
    expect(timelineEventToMessage(e).reactions).toEqual([
      { key: "👍", count: 2, own: true, senders: ["@bob:x", "@me:x"], imageUrl: undefined },
    ]);
  });
});

// ── Thread message mapper (#42) ────────────────────────────────────────────
//
// Thread replies used to lose everything but their plain body: the Rust
// `get_thread_timeline` hand-rolled a converter that hardcoded `m.text` and
// dropped media, and the frontend mapper had no `caption` field. #41 fixed the
// main-timeline live-tail path; this covers the thread path.
describe("timelineEventToThreadMessage", () => {
  beforeEach(() => {
    AppState.set("ownUserId", "@me:x");
  });

  it("carries the MSC2530 caption through", () => {
    const msg = timelineEventToThreadMessage(
      makeEvent({
        msg_type: "m.image",
        body: "look at this cat",
        caption: "look at this cat",
        media_url: "mxc://x/cat",
      }),
    );
    expect(msg.type).toBe("image");
    expect(msg.caption).toBe("look at this cat");
  });

  it("leaves caption undefined for an uncaptioned image", () => {
    const msg = timelineEventToThreadMessage(
      makeEvent({ msg_type: "m.image", body: "cat.png", media_url: "mxc://x/cat" }),
    );
    expect(msg.type).toBe("image");
    expect(msg.caption).toBeUndefined();
  });

  it("prefers a cached blob URL over the raw mxc:// so a revisit paints instantly", () => {
    _messageMediaCache.set("mxc://x/cached-cat", "blob:cached", 10);
    const msg = timelineEventToThreadMessage(
      makeEvent({ msg_type: "m.image", body: "cat.png", media_url: "mxc://x/cached-cat" }),
    );
    expect(msg.mediaUrl).toBe("blob:cached");
  });

  it("passes the raw mxc:// through when nothing is cached yet", () => {
    const msg = timelineEventToThreadMessage(
      makeEvent({ msg_type: "m.image", body: "cat.png", media_url: "mxc://x/uncached-cat" }),
    );
    expect(msg.mediaUrl).toBe("mxc://x/uncached-cat");
  });

  it("marks own messages and keeps plain text captionless", () => {
    const msg = timelineEventToThreadMessage(makeEvent({ sender: "@me:x", body: "hi" }));
    expect(msg.isOwn).toBe(true);
    expect(msg.type).toBe("text");
    expect(msg.caption).toBeUndefined();
  });
});
