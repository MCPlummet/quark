// Shared context for the action modules.
//
// `actions.ts` was historically a single god-module: a flat bag of exported
// action functions plus the module-level state and helpers they all shared.
// When that file was split into domain-scoped modules under `actions/`, the
// shared bits had to live in exactly ONE place so every domain module reads
// and writes the same state. That place is this file.
//
// Note on mutable scalars: ES module bindings are read-only for importers, so
// a plain exported `let` cannot be reassigned from another module. The
// pagination flags and a couple of picker flags are therefore stored on a
// single mutable `paginationState` / accessor object (or via getter/setter
// functions) so cross-module writes are visible everywhere. Shared `const`
// collections (Maps/Sets) are exported directly because they are only ever
// mutated in place, never reassigned.

import { AppState } from "../state.js";
import { registerAnimatedUrl } from "../animated_urls.js";
import { markdownToHtml, mapProse } from "../markdown.js";
import { BUILTIN_EMOJI } from "../../data/unicode-emoji.js";

import {
  getThumbnail,
  downloadMedia,
  getPresenceStatus as ipcGetPresenceStatus,
} from "../../ipc/index.js";

import type { AppComponents } from "../../ui/App.js";
import type { RoomInfo, TimelineEvent, RoomMember, ReactionGroup as IpcReactionGroup } from "../../ipc/types.js";
import type { ReactionGroup } from "../../ui/Reactions.js";
import type { RoomEntry } from "../../ui/RoomList.js";
import type { MessageData, ReplyPreviewData } from "../../ui/Timeline.js";
import type { ThreadMessageData } from "../../ui/ThreadView.js";
import type { MemberEntry } from "../../ui/MemberList.js";

// ── Constants ────────────────────────────────────────────────────────────────
export const THUMBNAIL_SIZE = 64;

// ── Module-level components reference ────────────────────────────────────────

let _components: AppComponents | null = null;

export function setComponents(components: AppComponents): void {
  _components = components;
  // Give the timeline and thread panel the resolvers they need to render real
  // avatars/display names on read-receipt chips and hover cards without
  // importing the app layer (keeps the UI → app dependency one-directional).
  // Optional-chained so partial test mocks don't need to stub them.
  const userResolvers = { avatarUrl: resolveSenderAvatarUrl, displayName: resolveDisplayName };
  components.timeline?.setReceiptResolvers?.(userResolvers);
  components.threadView?.setUserResolvers?.(userResolvers);
}

export function getComponents(): AppComponents {
  if (!_components) throw new Error("Actions: components not set");
  return _components;
}

// ── Own-sent event deduplication ─────────────────────────────────────────────

/**
 * Event IDs of messages sent by this client that are awaiting their sync echo.
 * The sync handler checks this set and skips appending the echo to avoid
 * showing a duplicate alongside the already-visible optimistic message.
 */
export const _ownSentEventIds = new Set<string>();

/**
 * Consume an event ID from the own-sent set.
 * Returns true (and removes the ID) if this event was sent by us,
 * false otherwise.
 */
export function consumeOwnSentEvent(eventId: string): boolean {
  return _ownSentEventIds.delete(eventId);
}

// ── Pagination state ──────────────────────────────────────────────────────────

/**
 * Mutable pagination state shared between the timeline-navigation actions
 * (selectRoom / jumpToMessage / jumpToLatest and the load-more handlers).
 * Held on a single object so reassignments are visible across modules.
 */
export const paginationState = {
  /** Pagination token for loading older messages in context view; null at the
   *  start of history. Unused by the live timeline (cache-backed) path, which
   *  tracks `reachedStart` instead. */
  prevBatch: null as string | null,
  /** Pagination token for loading newer messages; only set when in context view. */
  nextBatch: null as string | null,
  /** Live (cache-backed) path: true once back-pagination has reached the start
   *  of the room's history. Replaces the `prevBatch === null` signal there. */
  reachedStart: false,
  /** Event ID the context window is centered on (the jumped-to message). Set
   *  when entering context view; used to re-fetch the same window when room
   *  keys arrive so undecryptable events in it can re-decrypt. Null when live. */
  contextFocusEventId: null as string | null,
  /** Prevents concurrent backward "load more" fetches. */
  paginationLoading: false,
  /** Prevents concurrent forward "load more" fetches. */
  paginationLoadingForward: false,
};

// ── Context view ──────────────────────────────────────────────────────────────
//
// Deliberately NOT a field on paginationState.
//
// The timeline keeps its own copy of this flag (it gates the jump-to-latest
// button and the forward-pagination trigger), so the two have to move together.
// While it was a plain mutable field, four places reset it and one of them —
// selectRoom — forgot the matching timeline.setContextView(false). A room
// switch after any jump-to-message therefore left the timeline believing it was
// still in a context window: the jump-to-latest button was pinned on and could
// not be dismissed (clicking it recomputed `_inContextView || _scrolledUp` to
// true), and scrolling to the bottom fired forward-pagination fetches for a
// room that had never been in context view.
//
// So the field is gone. The only way to change this state is setContextView
// below, which drives both — and `paginationState.inContextView = x` is now a
// compile error rather than a half-update.

let _inContextView = false;

/** True when the timeline is showing a window in the middle of history rather
 *  than at the live tail. Used by the sync handler to suppress appending new
 *  live messages while the user is reading older context — the user would
 *  otherwise see incorrectly-ordered messages between the context window and
 *  the live tail. The skipped messages will arrive when the user paginates
 *  forward to them or clicks "jump to latest". */
export function isInContextView(): boolean {
  return _inContextView;
}

/**
 * Enter or leave context view, updating the timeline with it.
 *
 * The timeline is optional-chained and the call is guarded: this runs during
 * selectRoom, which a test may reach with a partial component mock, and losing
 * the flag update because the UI is absent would be worse than skipping the
 * UI update.
 */
export function setContextView(inContext: boolean): void {
  _inContextView = inContext;
  if (!_components) return;
  _components.timeline?.setContextView?.(inContext);
}

// ── Member caches ─────────────────────────────────────────────────────────────

/** userId → display name, populated when room members are fetched */
export const _memberDisplayName = new Map<string, string>();
/** userId → mxc:// URL, populated when room members are fetched */
export const _memberAvatarMxc = new Map<string, string>();
/** mxc:// URL → blob: URL, populated as thumbnails are downloaded */
export const _avatarDataUrl = new Map<string, string>();
/**
 * LRU cache of decoded message images/stickers (mxc:// → blob: URL), so
 * revisiting a room shows already-fetched media instantly instead of
 * re-downloading + decoding (~1s round-trip) on every open. Bounded by a byte
 * budget (configurable; default 150 MB): once exceeded, the least-recently-used
 * blobs are evicted and their object URLs revoked to actually free memory.
 *
 * Note: an evicted image that's still off-screen in the *current* room would
 * show broken until the room is re-opened (re-open re-downloads on a cache
 * miss). The default budget is high enough that this is rare; switching rooms
 * always self-heals because the open path re-fetches misses.
 */
class MediaBlobCache {
  private map = new Map<string, { url: string; size: number }>();
  private totalBytes = 0;
  private maxBytes = 150 * 1024 * 1024;

  /** Set the byte budget (MB). Evicts immediately if now over. */
  setMaxMb(mb: number): void {
    this.maxBytes = Math.max(0, mb) * 1024 * 1024;
    this._evict();
  }

  has(key: string): boolean {
    return this.map.has(key);
  }

  /** Get the blob URL, marking it most-recently-used. */
  get(key: string): string | undefined {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    this.map.delete(key);
    this.map.set(key, entry); // re-insert → newest in iteration order
    return entry.url;
  }

  /** Insert/replace a blob URL with its decoded byte size; evicts as needed. */
  set(key: string, url: string, size: number): void {
    const existing = this.map.get(key);
    if (existing) {
      this.totalBytes -= existing.size;
      if (existing.url !== url) URL.revokeObjectURL(existing.url);
      this.map.delete(key);
    }
    this.map.set(key, { url, size });
    this.totalBytes += size;
    this._evict();
  }

  private _evict(): void {
    // Keep at least one entry so a single oversized image still displays.
    while (this.totalBytes > this.maxBytes && this.map.size > 1) {
      const oldest = this.map.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      const entry = this.map.get(oldest)!;
      this.map.delete(oldest);
      this.totalBytes -= entry.size;
      URL.revokeObjectURL(entry.url);
    }
  }
}
export const _messageMediaCache = new MediaBlobCache();

/** Apply the configured in-memory image cache budget (MB). */
export function setMediaCacheLimit(mb: number): void {
  _messageMediaCache.setMaxMb(mb);
}
/** roomId → resolved blob: URL for the room avatar */
export const _roomAvatarDataUrl = new Map<string, string>();
/** userId → known DM room ID, populated when a DM room is entered */
export const _dmRoomByUser = new Map<string, string>();
/** roomId → DM partner userId, reverse of _dmRoomByUser */
export const _dmUserByRoom = new Map<string, string>();
/** spaceId → the room last opened while that space was active, so switching
 *  away and back restores the space's own chat instead of leaving a foreign
 *  room in the timeline (#11). Session-only — not persisted across restarts. */
export const _lastRoomBySpace = new Map<string, string>();

// ── Emoji / reaction caches ────────────────────────────────────────────────────

/** Cache: mxc:// URL → data: URL for custom emoji rendered in reaction chips */
export const _emojiImageCache = new Map<string, string>();

/** Emoji thumbnail downloads in flight, so concurrent requests fetch each once. */
const _emojiThumbnailsInFlight = new Map<string, Promise<string | null>>();

/**
 * A custom emoji's thumbnail as a data: URL: from the cache, or downloaded
 * once however many surfaces ask while it is in flight — inline emoji in the
 * timeline and thread, reaction chips, the emoji picker and the `:shortcode`
 * preview all draw the same mxc at the same size. Null if the download fails.
 */
export function resolveEmojiThumbnail(mxc: string): Promise<string | null> {
  const cached = _emojiImageCache.get(mxc);
  if (cached) return Promise.resolve(cached);
  let pending = _emojiThumbnailsInFlight.get(mxc);
  if (!pending) {
    pending = getThumbnail(mxc, THUMBNAIL_SIZE, THUMBNAIL_SIZE)
      .then((dl) => {
        const dataUrl = `data:${dl.mime_type};base64,${dl.data_base64}`;
        _emojiImageCache.set(mxc, dataUrl);
        return dataUrl;
      })
      .catch(() => null)
      .finally(() => _emojiThumbnailsInFlight.delete(mxc));
    _emojiThumbnailsInFlight.set(mxc, pending);
  }
  return pending;
}

/** Test seam: forget emoji thumbnail downloads still in flight. */
export function _resetEmojiThumbnailsInFlight(): void {
  _emojiThumbnailsInFlight.clear();
}

/** Seen reaction event IDs — prevents double-counting sync echoes of own reactions. */
export const _seenReactionEventIds = new Set<string>();

/**
 * Shortcode → mxc:// URL of the custom emoji usable in each room, by room ID
 * ("" for no room). Used to build formatted bodies with data-mx-emoticon when
 * sending. Each room's map is the room's packs as last loaded (custom_emoji.ts
 * replaces it wholesale; first pack wins a shared shortcode), so a shortcode
 * only resolves where its pack applies. It used to be one app-wide map that
 * was never cleared: a space pack's emoji loaded in one room still turned into
 * an image in rooms outside the space (#12).
 */
export const _shortcodeToMxcByRoom = new Map<string, Map<string, string>>();

/**
 * Shortcode → mxc:// URL of the packs that apply in every room — the personal
 * pack and favorites — as the latest load of any room found them (first pack
 * wins). A room whose own packs have not loaded yet resolves through this, so
 * `:blob:` from the personal pack, sent right after switching to a room not
 * opened before, still goes out as an image. Room and space packs are never in
 * it: they resolve only once the room's own map says they apply there.
 */
export const _shortcodeToMxcEverywhere = new Map<string, string>();

/** The mxc:// URL a custom `:shortcode:` resolves to in a room, if any. */
export function customEmojiMxc(roomId: string | null, shortcode: string): string | undefined {
  const room = _shortcodeToMxcByRoom.get(roomId ?? "");
  return room ? room.get(shortcode) : _shortcodeToMxcEverywhere.get(shortcode);
}

// ── Shared low-level helpers ───────────────────────────────────────────────────

/**
 * Convert a downloaded media blob to a Blob URL.
 * Blob URLs avoid synchronous base64 decoding when assigned to img.src,
 * which can take ~5ms per image in WebKitGTK.
 */
export function _mediaToBlobUrl(mimeType: string, base64: string): string {
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  const blob = new Blob([bytes], { type: mimeType });
  const url = URL.createObjectURL(blob);
  if (mimeType === "image/gif" || mimeType === "image/webp") {
    registerAnimatedUrl(url);
  }
  return url;
}

/** Resolve a user ID to its display name, falling back to the raw ID. */
export function resolveDisplayName(userId: string): string {
  return _memberDisplayName.get(userId) ?? userId;
}

/**
 * Strip the Matrix reply fallback content from a message body.
 * Per spec, reply messages include a quoted fallback for clients that don't
 * support m.in_reply_to — modern clients should remove it before displaying.
 *
 * - formatted_body: `<mx-reply><blockquote>…</blockquote></mx-reply>` prefix
 * - body: `> quoted line\n` block followed by a blank line
 */
export function stripReplyFallback(body: string, htmlBody?: string): { body: string; htmlBody?: string } {
  let strippedBody = body;
  let strippedHtml = htmlBody;

  // Strip > quoted fallback lines from plain body (everything up to first blank line)
  const blankLineIdx = body.indexOf("\n\n");
  if (blankLineIdx !== -1) {
    const prefix = body.slice(0, blankLineIdx);
    if (prefix.split("\n").every((line) => line.startsWith("> "))) {
      strippedBody = body.slice(blankLineIdx + 2);
    }
  }

  // Strip <mx-reply>...</mx-reply> from HTML body
  if (htmlBody) {
    strippedHtml = htmlBody.replace(/^<mx-reply>[\s\S]*?<\/mx-reply>/, "").trimStart();
  }

  return { body: strippedBody, htmlBody: strippedHtml };
}

/** Convert IPC RoomInfo → RoomList RoomEntry */
export function roomInfoToEntry(r: RoomInfo): RoomEntry {
  const dmUserId = r.is_direct ? (_dmUserByRoom.get(r.room_id) ?? undefined) : undefined;
  const rawPresence = dmUserId ? AppState.getUserPresence(dmUserId) : null;
  const presence = (rawPresence === "online" || rawPresence === "unavailable")
    ? rawPresence
    : (dmUserId ? "offline" as const : undefined);
  return {
    id: r.room_id,
    name: r.name ?? r.room_id,
    unreadCount: r.unread_count,
    mentionCount: r.notification_count,
    // Push-rule state from the backend. Older payloads (or a cache written
    // before the field existed) omit it, which reads as unmuted.
    muted: r.muted ?? false,
    dmUserId,
    presence,
  };
}

/**
 * Apply edit events to their originals and return only non-edit events.
 * For each m.replace event the latest edit (by timestamp) wins.
 * The returned array can be passed directly to timelineEventToMessage.
 */
export function _applyEdits(events: TimelineEvent[]): TimelineEvent[] {
  // Collect latest edit per original event ID
  const latestEdit = new Map<string, TimelineEvent>();
  for (const e of events) {
    if (e.is_edit && e.relates_to_event_id) {
      const existing = latestEdit.get(e.relates_to_event_id);
      if (!existing || e.timestamp > existing.timestamp) {
        latestEdit.set(e.relates_to_event_id, e);
      }
    }
  }
  if (latestEdit.size === 0) return events.filter((e) => !e.is_edit);

  return events
    .filter((e) => !e.is_edit)
    .map((e) => {
      const edit = latestEdit.get(e.event_id);
      if (!edit) return e;
      return { ...e, body: edit.body, formatted_body: edit.formatted_body, was_edited: true, original_body: e.body };
    });
}

/** A thread root's reply count, and the loaded replies that count includes. */
export interface ThreadTally {
  count: number;
  replyIds: string[];
}

/**
 * Build a map of thread root event IDs → reply count from the loaded events.
 *
 * Counting the loaded replies alone undercounts any thread that reaches past
 * them. The server's bundled count on the root covers those, as of the latest
 * reply it includes (`thread_latest_reply_ts`); loaded replies sent after that
 * are added to it. Taking the higher of the two instead, as this used to, lost
 * a reply counted live the next time the room was re-rendered — the bundled
 * count, older than the reply, won. Without a timestamp the higher still wins.
 */
export function _buildThreadRootCounts(events: readonly TimelineEvent[]): Map<string, ThreadTally> {
  const replies = new Map<string, Map<string, TimelineEvent>>();
  for (const e of events) {
    if (!e.thread_root) continue;
    let byId = replies.get(e.thread_root);
    if (!byId) replies.set(e.thread_root, (byId = new Map()));
    byId.set(e.event_id, e);
  }
  const tallies = new Map<string, ThreadTally>();
  for (const [root, byId] of replies) tallies.set(root, { count: byId.size, replyIds: [...byId.keys()] });
  for (const e of events) {
    if (!e.thread_reply_count) continue;
    const loaded = [...(replies.get(e.event_id)?.values() ?? [])];
    const since = e.thread_latest_reply_ts;
    const count = since == null
      ? Math.max(loaded.length, e.thread_reply_count)
      : e.thread_reply_count + loaded.filter((r) => r.timestamp > since).length;
    tallies.set(e.event_id, { count, replyIds: loaded.map((r) => r.event_id) });
  }
  return tallies;
}

/**
 * Return a cached data-URL for a reaction key that is an mxc:// URI,
 * or undefined for plain Unicode emoji.
 */
export function _resolveReactionImage(key: string): string | undefined {
  if (!key.startsWith("mxc://")) return undefined;
  return _emojiImageCache.get(key);
}

/** Map IPC reaction groups to reaction-bar chips, with any custom emoji image
 *  already downloaded. */
export function _toReactionChips(reactions: IpcReactionGroup[]): ReactionGroup[] {
  return reactions.map((r) => ({
    key: r.key,
    count: r.count,
    own: r.own,
    senders: r.senders,
    imageUrl: _resolveReactionImage(r.key),
  }));
}

// ── Reply previews ───────────────────────────────────────────────────────────

/**
 * Previews of reply originals fetched from the server because they were not in
 * the loaded window, by event ID. Event IDs are globally unique, so this is not
 * partitioned by room. Undecryptable originals are never cached — their
 * preview must refresh once keys arrive.
 */
export const _replyPreviewCache = new Map<string, ReplyPreviewData>();

/**
 * Build the reply banner for `parent`. When `edits` (the list `parent` came
 * from) holds a replacement for it, the latest edit's text wins, so the banner
 * quotes what the timeline shows rather than the pre-edit words.
 */
export function replyPreviewFromEvent(parent: TimelineEvent, edits?: readonly TimelineEvent[]): ReplyPreviewData {
  let latestEdit: TimelineEvent | undefined;
  for (const ev of edits ?? []) {
    if (ev.is_edit && ev.relates_to_event_id === parent.event_id
        && (!latestEdit || ev.timestamp > latestEdit.timestamp)) {
      latestEdit = ev;
    }
  }
  // An edit's m.new_content carries no reply fallback. The original does if it
  // is itself a reply — its body starts with the quote of *its* parent, so
  // strip it and show the parent's own words, not its grandparent's.
  const body = latestEdit
    ? latestEdit.body
    : parent.in_reply_to
      ? stripReplyFallback(parent.body, parent.formatted_body ?? undefined).body
      : parent.body;
  return {
    eventId: parent.event_id,
    senderName: resolveDisplayName(parent.sender),
    body: body.slice(0, 80),
  };
}

/**
 * The reply banner for a message replying to `parentId`: built from the first
 * list that holds the original, else a previously fetched preview, else a
 * `"loading"` placeholder that the Timeline reports so the original gets
 * fetched (`resolveReplyPreview`).
 *
 * Never `undefined`. Returning nothing when the original was not loaded is
 * what made a reply to an older message render as a plain message (#106) —
 * the event ID alone is enough to draw the banner and to jump.
 */
export function replyPreviewFor(
  parentId: string,
  ...lists: (readonly TimelineEvent[] | undefined)[]
): ReplyPreviewData {
  for (const list of lists) {
    const parent = list?.find((ev) => ev.event_id === parentId && !ev.is_edit);
    if (parent) return replyPreviewFromEvent(parent, list);
  }
  const cached = _replyPreviewCache.get(parentId);
  if (!cached) return { eventId: parentId, senderName: "", body: "", state: "loading" };
  // Fetched before the room's members arrived, it still holds the raw user ID.
  return { ...cached, senderName: resolveDisplayName(cached.senderName) };
}

/** Map a Matrix `msgtype` to the renderer's message kind. */
function _messageTypeOf(e: TimelineEvent): "text" | "image" | "sticker" | "video" | "file" {
  if (e.msg_type === "m.image") return "image";
  if (e.msg_type === "m.sticker") return "sticker";
  if (e.msg_type === "m.video") return "video";
  if (e.msg_type === "m.file") return "file";
  return "text";
}

/**
 * Convert IPC TimelineEvent → Timeline MessageData.
 *
 * THE single TimelineEvent → MessageData mapper: the room-load path, the
 * pagination paths and the live sync tail (`app/sync.ts`) all go through here.
 * Keeping one mapper is the invariant that matters — a private near-copy in the
 * sync handler is what made captions (#41) appear only after a room reload, and
 * would have done the same for every field added since.
 */
export function timelineEventToMessage(e: TimelineEvent, allEvents?: TimelineEvent[], threadRootCounts?: Map<string, ThreadTally>): MessageData {
  const msgType = _messageTypeOf(e);

  // Looked up in the page being mapped *and* the whole loaded buffer: a page
  // from forward/backward pagination rarely contains the original of a reply
  // that sits near its edge, and looking in the page alone dropped the banner.
  // Always a preview when the event is a reply — see `replyPreviewFor`.
  const replyTo: ReplyPreviewData | undefined = e.in_reply_to
    ? replyPreviewFor(e.in_reply_to, allEvents, AppState.get("currentTimeline"))
    : undefined;

  // Resolve avatar: prefer cached data URL, then mock-injected URL (dev mode)
  const mxcUrl = _memberAvatarMxc.get(e.sender);
  const senderAvatarUrl =
    (mxcUrl && _avatarDataUrl.get(mxcUrl)) ??
    ((e as unknown as Record<string, unknown>)["_mock_avatar_url"] as string | undefined);

  const ownUserId = AppState.get("ownUserId");

  // Strip Matrix reply fallback content so the quoted original doesn't render twice
  const { body: displayBody, htmlBody: displayHtml } = e.in_reply_to
    ? stripReplyFallback(e.body, e.formatted_body ?? undefined)
    : { body: e.body, htmlBody: e.formatted_body ?? undefined };

  // Prefer an already-fetched blob URL so cached images paint instantly on a
  // revisit; otherwise pass the raw mxc:// and let _downloadMessageImages swap.
  const mediaUrl =
    (e.media_url ? _messageMediaCache.get(e.media_url) : undefined) ?? e.media_url ?? undefined;

  return {
    id: e.event_id,
    senderId: e.sender,
    senderName: resolveDisplayName(e.sender),
    senderAvatarUrl,
    isOwn: ownUserId ? e.sender === ownUserId : false,
    timestamp: new Date(e.timestamp).toISOString(),
    body: displayBody,
    htmlBody: displayHtml,
    type: msgType,
    mediaUrl,
    // The file's name, which is what alt text, a video's label and a download
    // name all actually want. `body` is only the filename on an uncaptioned
    // upload; with a caption it *is* the caption, so using it here announced a
    // captioned image as its caption — twice, since the caption is also drawn
    // beneath it — and labelled a captioned video with the caption rather than
    // the file it plays. Falls back to the stripped body, not the raw one, so a
    // rich-reply quote in the body does not become the alt text (#48).
    mediaAlt: e.filename ?? displayBody,
    mediaMimeType: e.media_mimetype ?? undefined,
    mediaWidth: e.media_width ?? undefined,
    mediaHeight: e.media_height ?? undefined,
    caption: e.caption ?? undefined,
    captionHtml: e.caption_formatted ?? undefined,
    mediaEncryptionInfo: e.media_encryption_info ?? undefined,
    mediaThumbnailUrl: e.media_thumbnail_url ?? undefined,
    mediaThumbnailEncryptionInfo: e.media_thumbnail_encryption_info ?? undefined,
    reactions: e.reactions ? _toReactionChips(e.reactions) : undefined,
    replyTo,
    isThreadRoot: threadRootCounts ? threadRootCounts.has(e.event_id) : undefined,
    threadReplyCount: threadRootCounts?.get(e.event_id)?.count,
    threadReplyIds: threadRootCounts?.get(e.event_id)?.replyIds,
    wasEdited: e.was_edited,
    originalBody: e.original_body,
  };
}

/**
 * Convert IPC TimelineEvent → ThreadMessageData for the thread sheet.
 *
 * The thread panel's counterpart to {@link timelineEventToMessage}, shared by
 * the thread-open path (`actions/threads.ts`) and the live sync tail so a reply
 * arriving into an open thread renders exactly like one loaded with the thread.
 *
 * A reply *inside* the thread (`m.in_reply_to` with `is_falling_back` unset —
 * the backend reports the fallback pointer as no reply at all) gets the same
 * banner the main timeline draws, looked up in `lookups` (the thread's own
 * events, then the room buffer), and its body has the rich-reply fallback
 * stripped. The panel used to do neither: it printed the raw body, so a reply
 * from a client that still sends the `> <@user> quote` fallback showed the
 * quoted text while one from a client that doesn't (MSC2781, and Quark itself)
 * showed nothing — two replies in one thread, drawn two different ways (#131).
 *
 * Carries the MSC2530 caption through like {@link timelineEventToMessage} does
 * (#42), including its formatted form — which is where an inline custom emoji
 * lives, so a caption that has one renders as an image rather than a literal
 * `:shortcode:` (#84). `mediaAlt` is the file's own name where the sender
 * supplied one, so a captioned upload is not announced as its caption twice
 * over — the dedicated `caption` field is what the renderer draws beneath the
 * media.
 */
export function timelineEventToThreadMessage(
  e: TimelineEvent,
  ...lookups: (readonly TimelineEvent[] | undefined)[]
): ThreadMessageData {
  const ownUserId = AppState.get("ownUserId");
  const { body, htmlBody } = e.in_reply_to
    ? stripReplyFallback(e.body, e.formatted_body ?? undefined)
    : { body: e.body, htmlBody: e.formatted_body ?? undefined };
  // Prefer an already-fetched blob URL so revisiting a thread paints cached
  // media instantly, exactly as the main-timeline mapper does; otherwise pass
  // the raw mxc:// through for _downloadMessageImages to swap.
  const mediaUrl =
    (e.media_url ? _messageMediaCache.get(e.media_url) : undefined) ?? e.media_url ?? undefined;
  return {
    id: e.event_id,
    senderId: e.sender,
    senderName: resolveDisplayName(e.sender),
    isOwn: ownUserId ? e.sender === ownUserId : false,
    timestamp: new Date(e.timestamp).toISOString(),
    body,
    htmlBody,
    type: _messageTypeOf(e),
    mediaUrl,
    mediaAlt: e.filename ?? body,
    caption: e.caption ?? undefined,
    captionHtml: e.caption_formatted ?? undefined,
    mediaMimeType: e.media_mimetype ?? undefined,
    mediaEncryptionInfo: e.media_encryption_info ?? undefined,
    mediaThumbnailUrl: e.media_thumbnail_url ?? undefined,
    mediaThumbnailEncryptionInfo: e.media_thumbnail_encryption_info ?? undefined,
    reactions: e.reactions ? _toReactionChips(e.reactions) : undefined,
    replyTo: e.in_reply_to ? replyPreviewFor(e.in_reply_to, ...lookups) : undefined,
  };
}

/** Convert IPC RoomMember → MemberList MemberEntry */
export function roomMemberToEntry(m: RoomMember): MemberEntry {
  // Use the already-resolved blob URL if available; mxc:// URLs can't be
  // loaded by the browser directly, so fall back to undefined (shows initial).
  const resolvedAvatar = m.avatar_url ? _avatarDataUrl.get(m.avatar_url) : undefined;
  // Prefer the live-cached presence state from sync events over the initial
  // member fetch (which always returns null from the backend).
  const cachedPresence = AppState.getUserPresence(m.user_id);
  const presence = (m.presence ?? cachedPresence ?? "offline") as "online" | "unavailable" | "offline";
  return {
    id: m.user_id,
    name: m.display_name ?? m.user_id,
    userId: m.user_id,
    powerLevel: m.power_level,
    presence,
    avatarUrl: resolvedAvatar,
  };
}

/**
 * Build the HTML `formatted_body` for a compose-box message: markdown
 * (bold/italic/underline/strikethrough/spoiler/code spans, quotes, fenced code
 * blocks; see {@link markdownToHtml}) plus custom-emoji shortcodes outside code
 * resolved to `<img data-mx-emoticon>` tags (MSC2545).
 *
 * Returns `undefined` if the body has no formatting and no resolvable custom
 * emoji, so the message is sent as plain text only.
 */
export function _buildFormattedBodyWithEmoji(body: string, roomId: string | null): string | undefined {
  return markdownToHtml(body, { resolveEmoji: (shortcode) => customEmojiMxc(roomId, shortcode) });
}

/** Lazily-built map of built-in Unicode emoji shortcode (and aliases) → glyph. */
let _shortcodeToGlyph: Map<string, string> | null = null;
function shortcodeToGlyph(): Map<string, string> {
  if (!_shortcodeToGlyph) {
    _shortcodeToGlyph = new Map();
    // BUILTIN_EMOJI carries the Unicode glyph in `key`; custom emoji never appear
    // in it. The primary shortcode is listed before its aliases, so a plain set
    // (first-wins not required — all entries for a shortcode map to one glyph).
    for (const e of BUILTIN_EMOJI) _shortcodeToGlyph.set(e.shortcode, e.key);
  }
  return _shortcodeToGlyph;
}

const SHORTCODE_RE = /:([a-zA-Z0-9_+-]+):/g;

/**
 * Replace built-in Unicode emoji shortcodes (e.g. `:smile:`) with their glyph.
 * Unknown shortcodes are left untouched. Custom (MSC2545) shortcodes take
 * precedence over a colliding built-in name — they're left in place here and
 * resolved separately into `<img data-mx-emoticon>` in the formatted body, so a
 * room's custom `:party:` wins over the Unicode 🎉.
 */
export function replaceUnicodeEmojiShortcodes(text: string, roomId: string | null): string {
  return text.replace(SHORTCODE_RE, (full, shortcode: string) => {
    if (customEmojiMxc(roomId, shortcode)) return full; // custom emoji wins
    return shortcodeToGlyph().get(shortcode) ?? full;
  });
}

/**
 * Prepare a compose-box string for sending: Unicode emoji shortcodes become
 * glyphs in the plain body, and the formatted body resolves custom-emoji
 * shortcodes to `<img data-mx-emoticon>` (plus markdown). `formattedBody`
 * is `undefined` when the result has no formatting and no custom emoji.
 *
 * Neither kind of shortcode is touched inside code: `a:b:a+b` is a Nix lambda,
 * not `a` + 🅱️ + `a+b`. The plain body goes through {@link mapProse}, which
 * splits prose from code exactly as markdownToHtml does, so the two bodies
 * agree on what is code — and an edit doesn't bake a glyph into it.
 */
export function prepareOutgoingBody(
  raw: string,
  roomId: string | null,
): { body: string; formattedBody: string | undefined } {
  const body = mapProse(raw, (prose) => replaceUnicodeEmojiShortcodes(prose, roomId));
  return { body, formattedBody: _buildFormattedBodyWithEmoji(body, roomId) };
}

/**
 * Resolve a user's presence status — cached if known, otherwise fetched
 * actively from the homeserver. Sync-driven presence events arrive
 * opportunistically, so on cold start or for users who haven't recently
 * changed presence the cache may be empty; this fills that gap.
 */
export async function resolveUserStatus(userId: string): Promise<string | null> {
  const cached = AppState.getUserStatus(userId);
  if (cached !== null) return cached;
  try {
    const info = await ipcGetPresenceStatus(userId);
    const status = info.status_msg ?? null;
    AppState.cacheUserStatus(userId, status);
    if (info.presence) AppState.cacheUserPresence(userId, info.presence);
    return status;
  } catch {
    return null;
  }
}

// ── Shared media/avatar/emoji download helpers ─────────────────────────────────

/**
 * Redraw `eventId`'s reaction chips from the *current* timeline state, in the
 * timeline and the thread panel. Used once a custom emoji's image arrives:
 * reading state now rather than a snapshot from when the download started
 * keeps reactions that arrived meanwhile (#197). A no-op once the event has
 * left the timeline (another room opened).
 */
export function _refreshReactionChips(eventId: string): void {
  const event = AppState.get("currentTimeline").find((e) => e.event_id === eventId);
  if (!event) return;
  const groups = _toReactionChips(event.reactions ?? []);
  const { timeline, threadView } = getComponents();
  timeline.updateMessageReactions(eventId, groups);
  threadView?.updateMessageReactions(eventId, groups);
}

/**
 * Scan all events for reactions whose key is an mxc:// custom emoji URL,
 * download each (using the shared media cache), and redraw the chips of every
 * message carrying it once the image arrives.
 */
export async function _downloadReactionEmoji(events: TimelineEvent[]): Promise<void> {
  // Gather unique mxc:// keys across all events
  const mxcKeys = new Set<string>();
  for (const e of events) {
    for (const r of e.reactions ?? []) {
      if (r.key.startsWith("mxc://") && !_emojiImageCache.has(r.key)) {
        mxcKeys.add(r.key);
      }
    }
  }

  for (const mxc of mxcKeys) {
    void resolveEmojiThumbnail(mxc).then((dataUrl) => {
      if (!dataUrl) return; // non-critical
      for (const e of events) {
        if ((e.reactions ?? []).some((r) => r.key === mxc)) _refreshReactionChips(e.event_id);
      }
    });
  }
}

/** Download mxc:// image/sticker content and swap in data URLs once ready.
 * Video and audio are intentionally excluded — they are loaded on demand
 * via the `quark:open-video` event to avoid crashing WebKit on systems
 * without GStreamer. */
export function _downloadMessageImages(events: TimelineEvent[], timeline: { updateMessageMedia(id: string, dataUrl: string): void }): void {
  for (const e of events) {
    if (!e.media_url || !e.media_url.startsWith("mxc://")) continue;
    // Skip video/audio — handled lazily on click
    if (e.msg_type === "m.video" || e.msg_type === "m.audio") continue;
    const eventId = e.event_id;
    const mxc = e.media_url;
    // Already fetched this session → apply the cached blob URL synchronously
    // (no IPC, no decode), so revisiting a room shows images immediately.
    const cached = _messageMediaCache.get(mxc);
    if (cached) {
      timeline.updateMessageMedia(eventId, cached);
      continue;
    }
    downloadMedia(mxc, e.media_encryption_info).then((dl) => {
      const url = _mediaToBlobUrl(dl.mime_type, dl.data_base64);
      // Decoded byte size ≈ 3/4 of the base64 length (ignoring padding).
      const size = Math.floor((dl.data_base64.length * 3) / 4);
      _messageMediaCache.set(mxc, url, size);
      timeline.updateMessageMedia(eventId, url);
    }).catch((err) => {
      console.error(`[media] failed to download ${mxc}:`, err);
    });
  }
}

/** Download media for a single sync-pushed message and update the timeline. */
export function downloadSyncMessageImage(event: TimelineEvent, timeline: { updateMessageMedia(id: string, dataUrl: string): void }): void {
  _downloadMessageImages([event], timeline);
}

/** Return the cached avatar data URL for a sender, if already downloaded. */
export function resolveSenderAvatarUrl(senderId: string): string | undefined {
  const mxcUrl = _memberAvatarMxc.get(senderId);
  return mxcUrl ? _avatarDataUrl.get(mxcUrl) : undefined;
}

/**
 * Ensure a sender's avatar is downloaded and reflected in the timeline.
 * If the data URL is already cached, updates immediately; otherwise triggers
 * an async download. No-op if the sender has no known avatar mxc URL.
 */
export function ensureSenderAvatarDownloaded(senderId: string, timeline: import("../../ui/Timeline.js").Timeline): void {
  const mxcUrl = _memberAvatarMxc.get(senderId);
  if (!mxcUrl) return;
  if (_avatarDataUrl.has(mxcUrl)) {
    timeline.updateSenderAvatar(senderId, _avatarDataUrl.get(mxcUrl)!);
    timeline.updateReceiptAvatar(senderId, _avatarDataUrl.get(mxcUrl)!);
    return;
  }
  downloadMedia(mxcUrl).then((dl) => {
    const url = _mediaToBlobUrl(dl.mime_type, dl.data_base64);
    _avatarDataUrl.set(mxcUrl, url);
    timeline.updateSenderAvatar(senderId, url);
    timeline.updateReceiptAvatar(senderId, url);
  }).catch(() => { /* non-critical */ });
}

/** Public alias used by sync.ts after appending a new message. */
export function resolveInlineEmojiForTimeline(timeline: InlineEmojiHost): void {
  _downloadInlineEmoji(timeline);
}

/** A surface that renders inline custom emoji with their mxc:// stashed in
 *  `data-mxc` until resolved — the timeline, and the thread sheet. */
export interface InlineEmojiHost {
  getPendingInlineEmojiUrls(): string[];
  resolveInlineEmoji(mxcUrl: string, dataUrl: string): void;
}

/** Resolve mxc:// URLs for inline custom emoji (data-mx-emoticon imgs) in the timeline. */
export function _downloadInlineEmoji(timeline: InlineEmojiHost): void {
  const urls = timeline.getPendingInlineEmojiUrls();
  for (const mxc of urls) {
    if (_emojiImageCache.has(mxc)) {
      timeline.resolveInlineEmoji(mxc, _emojiImageCache.get(mxc)!);
      continue;
    }
    void resolveEmojiThumbnail(mxc).then((dataUrl) => {
      if (dataUrl) timeline.resolveInlineEmoji(mxc, dataUrl);
    });
  }
}

/** Download uncached avatars and update the timeline when each arrives.
 * Full media (not thumbnail) is used so that animated GIF/WEBP avatars
 * are not transcoded to static images by the homeserver thumbnail endpoint.
 */
export function _downloadMemberAvatars(members: RoomMember[], timeline: import("../../ui/Timeline.js").Timeline): void {
  const { memberList } = getComponents();
  for (const m of members) {
    if (!m.avatar_url) continue;
    const mxc = m.avatar_url;
    if (_avatarDataUrl.has(mxc)) {
      timeline.updateSenderAvatar(m.user_id, _avatarDataUrl.get(mxc)!);
      timeline.updateReceiptAvatar(m.user_id, _avatarDataUrl.get(mxc)!);
      memberList.updateMemberAvatar(m.user_id, _avatarDataUrl.get(mxc)!);
      continue;
    }
    downloadMedia(mxc).then((dl) => {
      const url = _mediaToBlobUrl(dl.mime_type, dl.data_base64);
      _avatarDataUrl.set(mxc, url);
      timeline.updateSenderAvatar(m.user_id, url);
      timeline.updateReceiptAvatar(m.user_id, url);
      memberList.updateMemberAvatar(m.user_id, url);
    }).catch(() => { /* non-critical */ });
  }
}
