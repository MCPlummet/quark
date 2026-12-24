// Room & space navigation actions: selecting rooms/spaces, pagination,
// jumping to messages, joining rooms, DM resolution, and the room list refresh.

import { AppState } from "../state.js";
import { isMobile, closeDrawer } from "../mobile.js";

import {
  getRoomMembers,
  findDmRoom,
  getRoomReceipts,
  getTimeline,
  getSpaceChildren,
  getUserSpaces,
  getRooms,
  setRoomNickname as ipcSetRoomNickname,
  joinRoom as ipcJoinRoom,
  leaveRoom as ipcLeaveRoom,
  createRoom,
  markRoomRead,
  getEventContext,
  getEvent,
  paginateForward,
  openRoomTimeline,
  loadOlderTimeline,
  downloadMedia,
  setRoomDirect as ipcSetRoomDirect,
} from "../../ipc/index.js";

import { buildViewSections, isViewId, viewOrderKey, type RoomView } from "../room_views.js";
import { defaultViewId, getView, loadViews, viewContext } from "../view_store.js";
import { buildSpaceMembership, publishSpaceMembers, readSpaceListing } from "../space_badges.js";
import { clearRoomNotificationsIpc } from "../../ipc/notifications.js";
import { muteRoom, unmuteRoom } from "../notifications.js";
import { enterHomeView, exitHomeView } from "./home.js";
import { refreshTypingIndicator } from "../typing.js";
import { isUndecryptable, nothingDecrypted, roomKeysMark, roomKeysSince } from "../room_keys.js";

import type { RoomMember, SpaceChild, TimelineEvent, EventContextPage } from "../../ipc/types.js";
import type { AppConfig } from "../../ipc/app_config.js";
import type { RoomSection } from "../../ui/RoomList.js";
import type { SpaceItem } from "../../ui/SpaceStrip.js";

import { showError, showSuccess } from "../../ui/NotificationToast.js";
import { askConfirm } from "../../ui/ConfirmDialog.js";

import {
  getComponents,
  paginationState,
  _memberDisplayName,
  _memberAvatarMxc,
  _avatarDataUrl,
  _roomAvatarDataUrl,
  _dmRoomByUser,
  _dmUserByRoom,
  _lastRoomBySpace,
  _mediaToBlobUrl,
  roomInfoToEntry,
  roomMemberToEntry,
  _applyEdits,
  _buildThreadRootCounts,
  timelineEventToMessage,
  replyPreviewFor,
  replyPreviewFromEvent,
  _replyPreviewCache,
  _downloadReactionEmoji,
  _downloadMessageImages,
  _downloadInlineEmoji,
  _downloadMemberAvatars,
  ensureSenderAvatarDownloaded,
  isInContextView,
  setContextView,
  setMediaCacheLimit,
} from "./context.js";
import { closeThread, openThread, openThreadEvents } from "./threads.js";
import { refreshInvites } from "./invites.js";
import { cancelReply, cancelEdit } from "./messages.js";
import { openRoomSettings } from "./dialogs.js";
import { openProfileForUser } from "./profile.js";

// ── Per-room timeline cache ─────────────────────────────────────────────────
// A `room.messages()` round-trip costs ~2s every open (homeserver latency), so
// re-opening a room you've already viewed this session would otherwise re-stare
// at a skeleton for 2s. We keep the last-rendered tail per room and paint it
// instantly on revisit, then refresh from the server in the background and
// reconcile only if the head changed (no flicker on an unchanged room). Sync
// keeps already-cached rooms' tails warm so the paint isn't stale.
interface CachedRoomTimeline {
  events: TimelineEvent[];
  reachedStart: boolean;
  // Per-room member snapshot, kept so a cached revisit can repopulate the global
  // _memberDisplayName / _memberAvatarMxc maps *before* the instant paint —
  // otherwise senders flash their raw user ID until the member list re-fetches.
  memberNames?: Map<string, string>;   // userId → display name
  memberAvatars?: Map<string, string>; // userId → mxc:// URL
}
// Insertion order doubles as LRU recency: every open re-`set`s the room, moving
// it to newest; eviction drops the oldest (least-recently-opened) entries.
const _roomTimelineCache = new Map<string, CachedRoomTimeline>();
/**
 * Bumped by every selectRoom call. A call whose timeline fetch returns after a
 * newer one started is stale and must not apply its page (#140). Comparing
 * room IDs alone can't tell A → B → A's two opens of A apart, so a slow first
 * fetch could land on top of the second's.
 */
let _selectRoomSeq = 0;
/** The latest open is still waiting for its page. */
let _openPending = false;
/** Max events retained per room (cap memory; the live tail is what matters). */
const ROOM_TIMELINE_CACHE_CAP = 200;
/** Events fetched for the first paint. Smaller = faster first-ever open. */
const ROOM_OPEN_LIMIT = 50;
/** Max rooms whose tail is kept cached (LRU). Configurable via [cache].timeline_rooms. */
let _roomCacheMaxRooms = 30;

/** Update the cached-room limit (from config) and evict down to it immediately. */
export function setRoomCacheLimit(rooms: number): void {
  _roomCacheMaxRooms = Math.max(1, rooms);
  _evictRoomCache();
}

/** Push the `[cache]` config values into the live in-memory caches (the room
 *  timeline cache here + the message-image cache in context). Called at startup
 *  and after the user changes the limits in Settings. */
export function applyCacheConfig(config: AppConfig): void {
  setRoomCacheLimit(config.cache.timeline_rooms);
  setMediaCacheLimit(config.cache.image_memory_mb);
}

/** Store/refresh a room's cached tail (marks it most-recently-used) + evict. */
function _putRoomTimeline(roomId: string, events: TimelineEvent[], reachedStart: boolean): void {
  const prev = _roomTimelineCache.get(roomId); // carry the member snapshot forward
  _roomTimelineCache.delete(roomId); // re-insert so it lands as newest
  _roomTimelineCache.set(roomId, {
    events: events.slice(-ROOM_TIMELINE_CACHE_CAP),
    reachedStart,
    memberNames: prev?.memberNames,
    memberAvatars: prev?.memberAvatars,
  });
  _evictRoomCache();
}

/** Store/refresh a room's member display-name + avatar snapshot on its cache
 *  entry (no-op if the room isn't cached). Keeps the snapshot used by the
 *  instant paint current with the latest member fetch. */
function _putRoomMembers(roomId: string, members: RoomMember[]): void {
  const entry = _roomTimelineCache.get(roomId);
  if (!entry) return;
  const names = new Map<string, string>();
  const avatars = new Map<string, string>();
  for (const m of members) {
    if (m.display_name) names.set(m.user_id, m.display_name);
    if (m.avatar_url) avatars.set(m.user_id, m.avatar_url);
  }
  entry.memberNames = names;
  entry.memberAvatars = avatars;
}

function _evictRoomCache(): void {
  while (_roomTimelineCache.size > _roomCacheMaxRooms) {
    const oldest = _roomTimelineCache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    _roomTimelineCache.delete(oldest);
  }
}

/** True if two event lists share the same newest event and length — i.e. the
 *  background refresh found no new event. Not that a re-render would change
 *  nothing: an event painted undecryptable may have been decrypted since
 *  (`nothingDecrypted`). */
function _sameTimelineHead(a: TimelineEvent[], b: TimelineEvent[]): boolean {
  if (a.length !== b.length) return false;
  if (a.length === 0) return true;
  return a[a.length - 1].event_id === b[b.length - 1].event_id;
}

/** Append a live event to a room's cached tail (only for rooms already cached,
 *  i.e. visited this session). Keeps revisits instant *and* current. Called
 *  from the sync message handler for every room. */
export function appendRoomTimelineCache(roomId: string, event: TimelineEvent): void {
  const entry = _roomTimelineCache.get(roomId);
  if (!entry) return;
  if (entry.events.some((e) => e.event_id === event.event_id)) return;
  entry.events.push(event);
  if (entry.events.length > ROOM_TIMELINE_CACHE_CAP) {
    entry.events.splice(0, entry.events.length - ROOM_TIMELINE_CACHE_CAP);
  }
}

/** Unsent compose text per room, restored when the room is reopened (#34). */
export const _composeDrafts = new Map<string, string>();

/**
 * Stash the outgoing room's compose text and restore the incoming room's
 * draft. An in-progress edit is cancelled rather than saved — its text is
 * another room's message body, not a draft. Rooms whose box was emptied lose
 * their stored draft so reopening them shows a clean box. (#34)
 */
export function swapComposeDraft(prevRoom: string | null, nextRoom: string): void {
  const { input } = getComponents();
  cancelEdit(); // no-op unless an edit is in progress
  if (prevRoom) {
    const text = input.getValue();
    if (text) _composeDrafts.set(prevRoom, text);
    else _composeDrafts.delete(prevRoom);
  }
  // The room's undo history (#117) comes back with its draft.
  input.switchContext(nextRoom, _composeDrafts.get(nextRoom) ?? "");
}

/**
 * Select a room: fetch timeline, update header, mark read.
 */
/**
 * Send the read markers for a room: the receipt other devices see, and the
 * local notification dismissal they do not.
 *
 * Split out of selectRoom so "Mark as read" can be a real action. The room-list
 * menu item used to call selectRoom, which meant it *opened* the room — a no-op
 * if it was already open, and never what the label promised (#102).
 */
export function sendReadMarkers(roomId: string): void {
  void markRoomRead(roomId).catch(() => {/* non-fatal: badge already cleared locally */});
  // Dismiss this room's OS notifications immediately; the read-receipt echo
  // from markRoomRead covers other devices, this covers the local one.
  void clearRoomNotificationsIpc(roomId).catch(() => {/* non-fatal */});
}

/**
 * Mark a room read without opening it.
 *
 * Clears the badge in the cache and in the list (updateRoomBadge, not setRooms,
 * so the active space filter survives) and sends the markers.
 */
export function markRoomAsRead(roomId: string): void {
  const { roomList } = getComponents();
  AppState.set(
    "roomListCache",
    AppState.get("roomListCache").map((r) =>
      r.room_id === roomId ? { ...r, unread_count: 0, notification_count: 0 } : r,
    ),
  );
  roomList.updateRoomBadge(roomId, 0, 0);
  sendReadMarkers(roomId);
}

export async function selectRoom(
  roomId: string,
  opts: { keepPanelFocus?: boolean } = {},
): Promise<void> {
  const seq = ++_selectRoomSeq;
  // Whether this is still the open the user is looking at: no newer selectRoom
  // has started, and the room has not been closed since.
  const isLatest = () => seq === _selectRoomSeq && AppState.get("currentRoomId") === roomId;
  const { roomList, roomHeader, timeline, memberList, statusBar } = getComponents();
  const prevRoom = AppState.get("currentRoomId");

  // Opening any room dismisses the Home canvas — selectRoom is reachable
  // while it's up via the quick-nav palette and notification taps.
  exitHomeView();

  AppState.set("currentRoomId", roomId);
  // Swap compose drafts before anything else touches the box, so the outgoing
  // room's text is stashed and the incoming room's draft appears at once (#34).
  if (prevRoom !== roomId) swapComposeDraft(prevRoom, roomId);
  // …and scope the attachment rows the same way. The composer is shared, so
  // without this a failed upload in the room being left parks its error row in
  // whatever room the user lands in next.
  getComponents().input.setAttachmentRoom(roomId);
  // Remember this room as the active space's chat so switching away and back
  // restores it instead of leaving a foreign room in the timeline (#11).
  const activeSpace = AppState.get("currentSpaceId");
  if (activeSpace) _lastRoomBySpace.set(activeSpace, roomId);
  // Skip the focus shift when a space switch is loading this room into the
  // timeline in the background — focus must stay on the room list there. (#11)
  if (!opts.keepPanelFocus) AppState.set("activePanel", "timeline");
  // On mobile, picking a room dismisses the room-list drawer — including when the
  // tapped room is already the active one. AppState.set skips no-op changes, so the
  // currentRoomId listener in App.ts that normally closes the drawer won't fire for
  // a re-tap of the current room; closing here covers that case. (#49)
  if (isMobile()) closeDrawer();
  if (AppState.get("threadRootEventId")) closeThread();
  _undecryptableOriginals.clear();
  // Clear per-room display name cache so stale names from the previous room
  // don't appear in reply previews before the new room's member list loads.
  _memberDisplayName.clear();
  paginationState.prevBatch = null;
  paginationState.nextBatch = null;
  paginationState.reachedStart = false;
  setContextView(false);
  paginationState.contextFocusEventId = null;
  paginationState.paginationLoading = false;
  paginationState.paginationLoadingForward = false;
  // Drop the previous room's read receipts so they can't bleed onto the new
  // room (incl. the instant cache paint below). Re-seeded after the fetch.
  timeline.setReadReceipts([]);
  roomList.setActiveRoom(roomId);

  // Show skeleton immediately before the async IPC fetch so the timeline doesn't
  // appear blank while waiting for message data — but skip it when we can paint
  // instantly from the per-room cache below (revisit), to avoid a skeleton flash.
  if (!_roomTimelineCache.has(roomId)) timeline.showSkeleton();

  // Clear unread badge optimistically in local cache, then send read receipt.
  // Use updateRoomBadge (not setRooms) so the current space filter is preserved.
  const cached = AppState.get("roomListCache");
  if (cached.some((r) => r.room_id === roomId && (r.unread_count > 0 || r.notification_count > 0))) {
    AppState.set(
      "roomListCache",
      cached.map((r) =>
        r.room_id === roomId ? { ...r, unread_count: 0, notification_count: 0 } : r
      )
    );
    roomList.updateRoomBadge(roomId, 0, 0);
  }
  sendReadMarkers(roomId);

  // Find room info in cache (re-read after potential update above)
  const updatedCache = AppState.get("roomListCache");
  const roomInfo = updatedCache.find((r) => r.room_id === roomId);
  const roomName = roomInfo?.name ?? roomId;

  // Pass a cached room avatar URL if one has already been resolved
  const cachedRoomAvatar = roomInfo?.room_id
    ? _roomAvatarDataUrl.get(roomInfo.room_id)
    : undefined;

  // Default: clicking the room avatar opens room settings (DM rooms override below)
  roomHeader.setAvatarClickHandler(() => void openRoomSettings(), "Room settings (:roomsettings)");
  roomHeader.setRoom(
    roomName,
    roomInfo?.topic ?? undefined,
    roomInfo?.member_count,
    roomInfo?.is_encrypted,
    cachedRoomAvatar
  );
  // The mobile top bar mirrors the room avatar — tap opens settings.
  getComponents().mobileTopBar.setRoom(roomName, cachedRoomAvatar);
  // Resolve the room avatar in the background if not already cached
  if (roomInfo?.avatar_url && roomInfo.room_id && !_roomAvatarDataUrl.has(roomInfo.room_id)) {
    const mxcUrl = roomInfo.avatar_url;
    const targetRoomId = roomInfo.room_id;
    void downloadMedia(mxcUrl).then((dl) => {
      const blobUrl = _mediaToBlobUrl(dl.mime_type, dl.data_base64);
      _roomAvatarDataUrl.set(targetRoomId, blobUrl);
      // Only update the header if the user is still looking at this room
      if (AppState.get("currentRoomId") === targetRoomId) {
        getComponents().roomHeader.setAvatarUrl(blobUrl);
        getComponents().mobileTopBar.setRoom(roomName, blobUrl);
      }
    }).catch(() => { /* non-fatal: fallback letter stays */ });
  }

  // Renders an event list into the timeline (thread replies excluded; edits
  // applied). Shared by the instant cache paint and the authoritative refresh.
  const renderEvents = (events: TimelineEvent[], renderOpts?: { preserveScroll: boolean }) => {
    const threadRootCounts = _buildThreadRootCounts(events);
    const mainEvents = _applyEdits(events).filter((e) => !e.thread_root);
    const messages = mainEvents.map((e) => timelineEventToMessage(e, events, threadRootCounts));
    timeline.setMessages(messages, renderOpts);
  };
  const registerScrollCallbacks = () => {
    // The top callback fires only when the in-memory buffer is exhausted; the
    // bottom callback fires only while in context view (forward fetches).
    timeline.onScrollToTop(() => void loadMoreMessages());
    timeline.onScrollToBottom(() => void loadMoreMessagesForward());
  };

  // Instant paint from the per-room cache (revisit) — no waiting on the network.
  const cachedTimeline = _roomTimelineCache.get(roomId);
  if (cachedTimeline) {
    // Restore this room's member snapshot into the (just-cleared) global maps so
    // the instant paint resolves real display names/avatars instead of raw IDs.
    if (cachedTimeline.memberNames) {
      for (const [id, name] of cachedTimeline.memberNames) _memberDisplayName.set(id, name);
    }
    if (cachedTimeline.memberAvatars) {
      for (const [id, mxc] of cachedTimeline.memberAvatars) _memberAvatarMxc.set(id, mxc);
    }
    paginationState.reachedStart = cachedTimeline.reachedStart;
    // Copy, don't alias: the live sync handler mutates the cache entry's events
    // array in place (appendRoomTimelineCache → push). If currentTimeline were the
    // same array object, that push would land in currentTimeline *before* the
    // handler's dedup check reads it, so a message arriving in the brief window
    // between this instant paint and the authoritative fetch would be seen as
    // "already in state" and silently dropped from the render (only reappearing on
    // re-entry). A distinct array keeps the dedup accurate.
    AppState.set("currentTimeline", [...cachedTimeline.events]);
    renderEvents(cachedTimeline.events);
    registerScrollCallbacks();
    // Start media/emoji loads from the cached events *now* (not after the
    // background fetch ~2s later). Cached media applies synchronously; the rest
    // streams in. Without this, revisited rooms showed text instantly but images
    // lagged a second behind.
    _downloadMessageImages(cachedTimeline.events, timeline);
    void _downloadReactionEmoji(cachedTimeline.events);
    _downloadInlineEmoji(timeline);
  }
  // The indicator was painted for the incoming room when currentRoomId changed,
  // while the outgoing room's names were still loaded; repaint with this room's
  // (restored from cache on a revisit; raw IDs until members load otherwise).
  refreshTypingIndicator();

  // Room keys that arrive from here on may have missed the page below.
  const keysMark = roomKeysMark();
  _openPending = true;
  const settleOpen = () => {
    if (!isLatest() || !_openPending) return;
    _openPending = false;
    if (roomKeysSince(keysMark, roomId)) void refreshTimelineForKeys();
  };

  try {
    // Authoritative fetch — runs even when we painted from cache, to reconcile
    // anything that changed while we were away. Members come in parallel; we
    // don't block the render on them (cached display names are used).
    const timelinePromise = openRoomTimeline(roomId, ROOM_OPEN_LIMIT);
    const membersPromise = getRoomMembers(roomId).catch(() => [] as RoomMember[]);
    // Seed read receipts (other members' last-read positions) in parallel.
    // Skipped entirely when the display setting is off.
    const receiptsPromise = AppState.get("showReadReceipts")
      ? getRoomReceipts(roomId).catch(() => [])
      : Promise.resolve([]);

    const page = await timelinePromise;
    const { events, reached_start } = page;
    // A newer open started while this fetch was in flight (B then quickly
    // back to A, or A → B → A), or the room was closed. Applying this page
    // would clobber the newer open's timeline and pagination state. (#140)
    if (!isLatest()) {
      // Keep a first-visit room warm for its next open. Never overwrite an
      // existing entry: it is a newer open's page, or the live tail has been
      // appending to it since this page was read.
      if (!_roomTimelineCache.has(roomId)) _putRoomTimeline(roomId, events, reached_start);
      return;
    }
    paginationState.reachedStart = reached_start;

    AppState.set("currentTimeline", events);
    _putRoomTimeline(roomId, events, reached_start);

    // Re-render only if the fresh fetch differs from what we painted (or we had
    // nothing cached) — an unchanged revisit keeps its scroll position, no flash.
    if (cachedTimeline && _sameTimelineHead(cachedTimeline.events, events)) {
      // The same events, but the cache may have painted one as undecryptable
      // whose key arrived while another room was open. Nothing draws it again
      // otherwise: `currentTimeline` now holds it decrypted, so later keys find
      // nothing to do (#203).
      if (!nothingDecrypted(cachedTimeline.events, events)) renderEvents(events, { preserveScroll: true });
    } else {
      // Pass unread count so the timeline can insert a "── new messages ──" separator
      if (roomInfo && roomInfo.unread_count > 0) {
        timeline.setUnreadCount(roomInfo.unread_count);
      }
      renderEvents(events);
    }
    if (!cachedTimeline) {
      // Register pagination callbacks (re-registers on each room change).
      registerScrollCallbacks();
    }

    // Kick off media/emoji downloads now — these depend only on the timeline
    // events (already fetched) and the rendered DOM, not on member data. Starting
    // them here lets images load in parallel with the member round-trip below
    // instead of waiting for it.
    _downloadMessageImages(events, timeline);
    void _downloadReactionEmoji(events);
    _downloadInlineEmoji(timeline);
    settleOpen();

    // Members arrive asynchronously — update display names and avatars when ready
    const members = await membersPromise;
    for (const m of members) {
      if (m.display_name) _memberDisplayName.set(m.user_id, m.display_name);
      if (m.avatar_url) _memberAvatarMxc.set(m.user_id, m.avatar_url);
    }
    // Refresh this room's snapshot so the next cached revisit paints correct names.
    _putRoomMembers(roomId, members);

    // Update display names in place now that member data is available.
    // Avoids a full DOM rebuild — use targeted text swaps instead of setMessages.
    if (AppState.get("currentRoomId") === roomId) {
      // Accurate member count now available — update header in-place
      roomHeader.setMemberCount(members.length);
      for (const m of members) {
        if (m.display_name) {
          timeline.updateSenderName(m.user_id, m.display_name);
        }
      }
      refreshTypingIndicator();

      // Populate the member list sidebar
      memberList.setMembers(members.map(roomMemberToEntry));

      // For DMs with no room avatar, use the other party's profile picture
      if (roomInfo?.is_direct && !roomInfo.avatar_url) {
        const ownUserId = AppState.get("ownUserId");
        const dmPartner = members.find((m) => m.user_id !== ownUserId);
        if (dmPartner) {
          const dmPartnerId = dmPartner.user_id;
          _dmRoomByUser.set(dmPartnerId, roomId);
          _dmUserByRoom.set(roomId, dmPartnerId);
          roomHeader.setAvatarClickHandler(() => void openProfileForUser(dmPartnerId));
          if (dmPartner.avatar_url) {
            const mxc = dmPartner.avatar_url;
            if (_roomAvatarDataUrl.has(roomId)) {
              roomHeader.setAvatarUrl(_roomAvatarDataUrl.get(roomId)!);
            } else {
              void downloadMedia(mxc).then((dl) => {
                const blobUrl = _mediaToBlobUrl(dl.mime_type, dl.data_base64);
                _roomAvatarDataUrl.set(roomId, blobUrl);
                if (AppState.get("currentRoomId") === roomId) {
                  roomHeader.setAvatarUrl(blobUrl);
                }
              }).catch(() => { /* non-fatal */ });
            }
          }
        }
      }

      // Download uncached avatar thumbnails in the background. This depends on
      // member data, so it stays here; the media/emoji downloads were already
      // started above in parallel with the member fetch.
      _downloadMemberAvatars(members, timeline);

      // Seed read-receipt avatars now that member avatars/names are populated, so
      // the chips resolve to real images/names on first paint. Decoration only
      // touches messages currently in the rendered window; off-window receipts
      // reappear when the user scrolls back over them.
      const receipts = await receiptsPromise;
      if (AppState.get("currentRoomId") === roomId && AppState.get("showReadReceipts")) {
        timeline.setReadReceipts(receipts.map((r) => ({ userId: r.user_id, eventId: r.event_id, ts: r.ts })));
        for (const r of receipts) ensureSenderAvatarDownloaded(r.user_id, timeline);
      }
    }
  } catch (err) {
    if (isLatest()) {
      showError(`Failed to load timeline: ${err instanceof Error ? err.message : String(err)}`);
    }
    settleOpen();
  }

  // Cancel any active reply if we changed rooms
  if (prevRoom !== roomId) {
    cancelReply();
  }
}

/**
 * Apply the current `showReadReceipts` setting to the open room. Called when the
 * Settings toggle changes at runtime: clears the avatars when turned off, or
 * fetches and seeds them when turned on (the next room open would otherwise be
 * the first chance for the change to take effect).
 */
export async function applyReadReceiptVisibility(): Promise<void> {
  const { timeline } = getComponents();
  if (!AppState.get("showReadReceipts")) {
    timeline.setReadReceipts([]);
    return;
  }
  const roomId = AppState.get("currentRoomId");
  if (!roomId) return;
  try {
    const receipts = await getRoomReceipts(roomId);
    // Guard against a room switch or a re-toggle while the fetch was in flight.
    if (AppState.get("currentRoomId") !== roomId || !AppState.get("showReadReceipts")) return;
    timeline.setReadReceipts(receipts.map((r) => ({ userId: r.user_id, eventId: r.event_id, ts: r.ts })));
    for (const r of receipts) ensureSenderAvatarDownloaded(r.user_id, timeline);
  } catch { /* non-fatal */ }
}

/**
 * Load the next page of older messages for the current room and prepend them.
 * Called automatically when the user scrolls to the top of the timeline.
 *
 * If a fetched page contains no displayable messages (e.g. all reactions/state
 * events were filtered out) but history remains, we keep fetching until we
 * either find displayable messages or exhaust the history. This prevents the
 * loading spinner from disappearing with no result while `_scrollTopFired`
 * blocks re-triggering.
 */
async function loadMoreMessages(): Promise<void> {
  if (paginationState.paginationLoading) return;
  const roomId = AppState.get("currentRoomId");
  if (!roomId) return;

  // Two backward paths: context view (a window around a jumped-to message) uses
  // the raw `getTimeline`/`prevBatch` token path; the live timeline uses the
  // cache-backed `loadOlderTimeline`/`reachedStart` path. They're mutually
  // exclusive — `inContextView` is fixed for the duration of this load.
  const inCtx = isInContextView();
  if (inCtx) {
    if (!paginationState.prevBatch) return;
  } else if (paginationState.reachedStart) {
    return;
  }

  const { timeline } = getComponents();
  paginationState.paginationLoading = true;
  timeline.showLoadingMore();

  const keysMark = roomKeysMark();
  let lockedPage = false; // the page holds undecryptable events

  // True once the relevant path has reached the start of history.
  const atStart = () => (inCtx ? !paginationState.prevBatch : paginationState.reachedStart);

  try {
    // Loop to skip over pages whose events are all non-displayable (reactions,
    // state events, etc. that get filtered by the Rust backend). Cap iterations
    // to avoid a runaway loop on pathological room histories.
    const MAX_EMPTY_PAGES = 10;
    let emptyPages = 0;

    while (roomId === AppState.get("currentRoomId")) {
      if (atStart()) break;

      let events;
      if (inCtx) {
        const page = await getTimeline(roomId, { limit: 50, before: paginationState.prevBatch! });
        paginationState.prevBatch = page.prev_batch;
        events = page.events;
      } else {
        const page = await loadOlderTimeline(roomId, 300);
        paginationState.reachedStart = page.reached_start;
        events = page.events;
      }

      if (events.length === 0) {
        emptyPages++;
        if (atStart() || emptyPages >= MAX_EMPTY_PAGES) break;
        // History remains but page was all filtered events — keep going
        continue;
      }

      lockedPage = events.some(isUndecryptable);
      const existingEvents = AppState.get("currentTimeline");
      AppState.set("currentTimeline", [...events, ...existingEvents]);

      // Over everything loaded: a root in this older page has its replies in
      // the newer events already loaded, which counting the page alone missed.
      const threadRootCounts = _buildThreadRootCounts(AppState.get("currentTimeline"));
      const mainEvents = _applyEdits(events).filter((e) => !e.thread_root);
      const messages = mainEvents.map((e) => timelineEventToMessage(e, events, threadRootCounts));
      timeline.prependMessages(messages);

      _downloadMessageImages(events, timeline);
      _downloadInlineEmoji(timeline);
      void _downloadReactionEmoji(events);
      // Download avatars for senders not yet cached (e.g., older messages
      // from users whose avatars weren't in the initial timeline page).
      const seenSenders = new Set<string>();
      for (const e of events) {
        if (!seenSenders.has(e.sender)) {
          seenSenders.add(e.sender);
          ensureSenderAvatarDownloaded(e.sender, timeline);
        }
      }
      break;
    }
  } catch (err) {
    showError(`Failed to load more messages: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    paginationState.paginationLoading = false;
    timeline.hideLoadingMore();
  }
  if (lockedPage && roomKeysSince(keysMark, roomId)) void refreshTimelineForKeys();
}

/**
 * Load the next page of newer messages for the current room and append them.
 * Only meaningful in context view (when the timeline is showing a window in
 * the middle of history rather than the live tail). When the forward fetch
 * returns no `next_batch`, the live tail has been reached and we exit context
 * view so subsequent sync messages append normally.
 */
async function loadMoreMessagesForward(): Promise<void> {
  if (paginationState.paginationLoadingForward || !isInContextView() || !paginationState.nextBatch) return;
  const roomId = AppState.get("currentRoomId");
  if (!roomId) return;

  const { timeline } = getComponents();
  const keysMark = roomKeysMark();
  let lockedPage = false; // the page holds undecryptable events
  paginationState.paginationLoadingForward = true;
  timeline.showLoadingMore();

  try {
    const MAX_EMPTY_PAGES = 10;
    let emptyPages = 0;

    while (paginationState.nextBatch && roomId === AppState.get("currentRoomId")) {
      const page = await paginateForward(roomId, paginationState.nextBatch, 50);
      paginationState.nextBatch = page.next_batch;

      if (page.events.length === 0) {
        emptyPages++;
        if (!paginationState.nextBatch || emptyPages >= MAX_EMPTY_PAGES) break;
        continue;
      }

      lockedPage = page.events.some(isUndecryptable);
      const existingEvents = AppState.get("currentTimeline");
      AppState.set("currentTimeline", [...existingEvents, ...page.events]);

      const threadRootCounts = _buildThreadRootCounts(AppState.get("currentTimeline"));
      const mainEvents = _applyEdits(page.events).filter((e) => !e.thread_root);
      const messages = mainEvents.map((e) => timelineEventToMessage(e, page.events, threadRootCounts));
      timeline.appendMessages(messages);

      _downloadMessageImages(page.events, timeline);
      _downloadInlineEmoji(timeline);
      void _downloadReactionEmoji(page.events);
      const seenSenders = new Set<string>();
      for (const e of page.events) {
        if (!seenSenders.has(e.sender)) {
          seenSenders.add(e.sender);
          ensureSenderAvatarDownloaded(e.sender, timeline);
        }
      }
      break;
    }

    // Reaching `next_batch === null` means the live tail has been reached.
    // Drop out of context view so future sync messages append at the bottom.
    if (paginationState.nextBatch === null) {
      setContextView(false);
    }
  } catch (err) {
    showError(`Failed to load more messages: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    paginationState.paginationLoadingForward = false;
    timeline.hideLoadingMore();
  }
  if (lockedPage && roomKeysSince(keysMark, roomId)) void refreshTimelineForKeys();
}

/**
 * Jump to a specific message by event ID.
 * If already rendered, scrolls to it. Otherwise fetches surrounding context from
 * the server and rebuilds the timeline centered on the target message.
 */
export async function jumpToMessage(eventId: string): Promise<void> {
  const { timeline } = getComponents();
  const roomId = AppState.get("currentRoomId");
  if (!roomId) return;

  // Fast path — message is already rendered
  if (timeline.scrollToMessage(eventId)) return;

  // A thread reply never renders in the main timeline, so no amount of context
  // loading will put it on screen — open its thread instead. Checked against
  // the loaded buffer first, then against the fetched context below.
  const loaded = AppState.get("currentTimeline").find((e) => e.event_id === eventId);
  if (loaded?.thread_root) {
    await openThread(loaded.thread_root, { focusEventId: eventId });
    return;
  }

  // Fetch context around the target event and rebuild the timeline
  const keysMark = roomKeysMark();
  try {
    const ctx = await getEventContext(roomId, eventId, 25);
    if (roomId !== AppState.get("currentRoomId")) return;
    const target = ctx.events.find((e) => e.event_id === eventId);
    if (target?.thread_root) {
      await openThread(target.thread_root, { focusEventId: eventId });
      return;
    }
    if (!target) {
      // The server knows the event but it isn't a message we render (redacted,
      // a state event, …). Rebuilding the timeline around it would move the
      // user somewhere with nothing highlighted; say so and stay put.
      showError("The original message is no longer available");
      return;
    }
    paginationState.contextFocusEventId = eventId;
    _renderContextPage(ctx, eventId, { scrollToFocus: true });
    if (roomKeysSince(keysMark, roomId)) void refreshTimelineForKeys();
  } catch (err) {
    showError(`Failed to load message: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Originals currently being fetched, so a burst of replies to the same
 *  message costs one request. */
const _replyFetchesInFlight = new Set<string>();
/** Originals waiting for a fetch slot. */
const _replyFetchQueue: { roomId: string; eventId: string }[] = [];
/** Concurrent single-event fetches — a room full of replies to old messages
 *  must not fire dozens of requests at the homeserver at once. */
const MAX_REPLY_FETCHES = 4;
let _replyFetchesActive = 0;
/** Originals outside the loaded window whose banner says "unable to decrypt",
 *  in the open room. Nothing else on screen need be undecryptable, so the
 *  reload for new keys does not cover them. */
const _undecryptableOriginals = new Set<string>();

/**
 * Resolve the `"loading"` reply preview of every message replying to
 * `eventId`, whose original is outside the loaded window (#106). Wired to
 * `Timeline.onUnresolvedReply`.
 *
 * Checks the loaded buffer first — the original may have arrived with an older
 * page since the preview was drawn — then fetches the single event.
 */
export function resolveReplyPreview(eventId: string): void {
  const roomId = AppState.get("currentRoomId");
  if (!roomId) return;
  const { timeline, threadView } = getComponents();

  const local = replyPreviewFor(eventId, AppState.get("currentTimeline"), openThreadEvents());
  if (local.state !== "loading") {
    timeline.updateReplyPreview(eventId, local);
    threadView?.updateReplyPreview(eventId, local);
    return;
  }
  if (_replyFetchesInFlight.has(eventId)) return;
  _replyFetchesInFlight.add(eventId);
  _replyFetchQueue.push({ roomId, eventId });
  _pumpReplyFetches();
}

function _pumpReplyFetches(): void {
  while (_replyFetchesActive < MAX_REPLY_FETCHES && _replyFetchQueue.length > 0) {
    const job = _replyFetchQueue.shift()!;
    _replyFetchesActive++;
    void _fetchReplyPreview(job.roomId, job.eventId).finally(() => {
      _replyFetchesActive--;
      _replyFetchesInFlight.delete(job.eventId);
      _pumpReplyFetches();
    });
  }
}

/** Fetch again the originals whose banner shows them as undecryptable, now that
 *  the open room has received keys. */
export function refreshReplyPreviewsForKeys(): void {
  const roomId = AppState.get("currentRoomId");
  if (!roomId) return;
  for (const eventId of _undecryptableOriginals) {
    if (_replyFetchesInFlight.has(eventId)) continue;
    _replyFetchesInFlight.add(eventId);
    _replyFetchQueue.push({ roomId, eventId });
  }
  _pumpReplyFetches();
}

async function _fetchReplyPreview(roomId: string, eventId: string): Promise<void> {
  const unavailable = { eventId, senderName: "", body: "", state: "unavailable" as const };
  _undecryptableOriginals.delete(eventId);
  let preview;
  try {
    let ev;
    let keysMark;
    do {
      keysMark = roomKeysMark();
      ev = await getEvent(roomId, eventId);
      // Again if keys came while it was on its way: they may be its own.
    } while (ev && isUndecryptable(ev) && roomKeysSince(keysMark, roomId));
    preview = ev ? replyPreviewFromEvent(ev) : unavailable;
    // An undecryptable original must re-resolve once keys arrive; everything
    // else (including "not a message") is stable enough to remember.
    if (!ev || !isUndecryptable(ev)) _replyPreviewCache.set(eventId, preview);
    else if (AppState.get("currentRoomId") === roomId) _undecryptableOriginals.add(eventId);
  } catch {
    // Transient (offline, rate-limited) or permanent (no access) — either way
    // there is nothing to show now. Not cached, so a later render retries.
    preview = unavailable;
  }
  // Event IDs are unique across rooms, so a room switch in the meantime just
  // means nothing in the timeline matches.
  getComponents().timeline.updateReplyPreview(eventId, preview);
  getComponents().threadView?.updateReplyPreview(eventId, preview);
}

/**
 * Render an event-context page into the timeline and set the matching
 * pagination state. Shared by `jumpToMessage` (initial jump) and
 * `reloadCurrentRoomTimeline` (re-fetch when keys arrive).
 *
 * - `scrollToFocus`: scroll to the focused event after render (initial jump).
 *   When false, scroll position is preserved (silent refresh in place).
 */
function _renderContextPage(
  ctx: EventContextPage,
  focusEventId: string,
  opts: { scrollToFocus: boolean },
): void {
  const { timeline } = getComponents();

  paginationState.prevBatch = ctx.prev_batch;
  paginationState.nextBatch = ctx.next_batch;
  setContextView(ctx.next_batch !== null);

  AppState.set("currentTimeline", ctx.events);
  const threadRootCounts = _buildThreadRootCounts(ctx.events);
  const mainEvents = _applyEdits(ctx.events).filter((e) => !e.thread_root);
  const messages = mainEvents.map((e) => timelineEventToMessage(e, ctx.events, threadRootCounts));
  if (opts.scrollToFocus) {
    // skipAutoScroll prevents setMessages from scheduling _scrollToBottom calls
    // that would override the scrollToMessage that follows.
    timeline.setMessages(messages, { skipAutoScroll: true });
    requestAnimationFrame(() => {
      timeline.scrollToMessage(focusEventId);
    });
  } else {
    timeline.setMessages(messages, { preserveScroll: true });
  }

  _downloadMessageImages(ctx.events, timeline);
  _downloadInlineEmoji(timeline);
  void _downloadReactionEmoji(ctx.events);
  const seenSenders = new Set<string>();
  for (const e of ctx.events) {
    if (!seenSenders.has(e.sender)) {
      seenSenders.add(e.sender);
      ensureSenderAvatarDownloaded(e.sender, timeline);
    }
  }

  // A context window is only ~25 events; if it doesn't fill the viewport there
  // is nothing to scroll, so the edge-triggered pagination can never fire and
  // the user is stuck. Proactively page outward until the viewport overflows.
  void _fillContextViewport();
}

/**
 * Paginate the context window outward (newer, then older) until the rendered
 * content overflows the viewport with a comfortable buffer, or history is
 * exhausted in both directions. Breaks the "can't scroll, so nothing loads,
 * so can't scroll" deadlock after a jump. Idempotent and self-guarding: the
 * underlying load functions no-op when already loading or at a boundary.
 */
async function _fillContextViewport(): Promise<void> {
  const { timeline } = getComponents();
  const roomId = AppState.get("currentRoomId");
  // One viewport of extra scroll room above + below the focus is plenty, and
  // the eager prefetch margins take over from there as the user scrolls.
  const targetExtra = () => timeline.viewportHeight();
  const MAX_FILL_PASSES = 8;

  for (let pass = 0; pass < MAX_FILL_PASSES; pass++) {
    if (roomId !== AppState.get("currentRoomId")) return;
    if (timeline.hasScrollableOverflow(targetExtra())) return;

    const before = AppState.get("currentTimeline").length;
    // Forward first so a jump near the live tail becomes scrollable downward,
    // then backward for older history. Each call loads roughly one page.
    await loadMoreMessagesForward();
    if (timeline.hasScrollableOverflow(targetExtra())) return;
    await loadMoreMessages();

    // Neither direction grew the buffer → history exhausted both ways.
    if (AppState.get("currentTimeline").length === before) return;
  }
}

/**
 * Jump back to the live end of the timeline (latest messages).
 * Called when the user presses the "jump to latest" button or G in context view.
 */
export async function jumpToLatest(): Promise<void> {
  const { timeline } = getComponents();
  const roomId = AppState.get("currentRoomId");
  if (!roomId) return;

  if (!isInContextView()) {
    // Not in context view — just scroll to the bottom of what's loaded
    timeline.selectLast();
    return;
  }

  const keysMark = roomKeysMark();
  try {
    // Leaving context view → return to the live timeline.
    const page = await openRoomTimeline(roomId, ROOM_OPEN_LIMIT);
    paginationState.prevBatch = null;
    paginationState.nextBatch = null;
    paginationState.reachedStart = page.reached_start;
    setContextView(false);
    paginationState.contextFocusEventId = null;

    AppState.set("currentTimeline", page.events);
    _putRoomTimeline(roomId, page.events, page.reached_start);
    const threadRootCounts = _buildThreadRootCounts(page.events);
    const mainEvents = _applyEdits(page.events).filter((e) => !e.thread_root);
    const messages = mainEvents.map((e) => timelineEventToMessage(e, page.events, threadRootCounts));
    timeline.setMessages(messages);
    timeline.selectLast();
    if (roomKeysSince(keysMark, roomId)) void refreshTimelineForKeys();

    _downloadMessageImages(page.events, timeline);
    _downloadInlineEmoji(timeline);
    void _downloadReactionEmoji(page.events);
  } catch (err) {
    showError(`Failed to load latest messages: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * `fetched` plus the live tail that arrived while it was being fetched: the
 * held events after the last one already held when the fetch started
 * (`heldBefore`), less any the page has.
 *
 * Live events append to `currentTimeline` and older history prepends, so the
 * position tells them apart, not timestamps. A federated event's clock can run
 * behind the page and still be new, and the page keeps its own order. An event
 * that was held before and is missing from the page (redacted server-side, say)
 * is not brought back.
 */
function _mergeLiveTail(
  fetched: TimelineEvent[],
  held: readonly TimelineEvent[],
  heldBefore: ReadonlySet<string>,
): TimelineEvent[] {
  let start = held.length;
  while (start > 0 && !heldBefore.has(held[start - 1].event_id)) start--;
  // Nothing held before is still held: the list was replaced meanwhile, so
  // there is no tail to tell apart from it.
  if (start === 0) return fetched;
  const inPage = new Set(fetched.map((e) => e.event_id));
  const tail = held.slice(start).filter((e) => !inPage.has(e.event_id));
  return tail.length === 0 ? fetched : [...fetched, ...tail];
}

/** True if both lists hold the same events in the same order. */
function _sameEvents(a: readonly TimelineEvent[], b: readonly TimelineEvent[]): boolean {
  return a.length === b.length && a.every((e, i) => e.event_id === b[i].event_id);
}

/** Waits before a key reload whose fetch failed is tried again. The SDK does
 *  not retry a request the network failed, and the keys are announced once. */
const KEY_RELOAD_RETRY_MS = [2_000, 10_000, 30_000, 120_000];
/** The open (`_selectRoomSeq`) a key reload is running for, or null. */
let _keyReloadFor: number | null = null;
/** Cuts short the wait before the running key reload's next attempt. */
let _retryKeyReloadNow: (() => void) | null = null;

/**
 * Bring the open room up to date with room keys that just arrived.
 *
 * One reload at a time: keys come in bursts, and of two overlapping reloads the
 * one that read its page first could land last and put placeholders back that
 * the other had replaced. Keys that arrive while a reload is running make it
 * run once more after it. A failed fetch is tried again a few times while the
 * room stays open. (#203)
 */
export async function refreshTimelineForKeys(): Promise<void> {
  const roomId = AppState.get("currentRoomId");
  // A room still waiting for its page checks for keys once the page is in.
  if (!roomId || _openPending) return;
  const open = _selectRoomSeq;
  if (_keyReloadFor === open) {
    _retryKeyReloadNow?.(); // keys came in, so the connection is up
    return;
  }
  const stillOpen = () => open === _selectRoomSeq && AppState.get("currentRoomId") === roomId;

  _keyReloadFor = open;
  try {
    let failures = 0;
    while (stillOpen()) {
      const mark = roomKeysMark();
      if (await reloadCurrentRoomTimeline()) {
        if (!roomKeysSince(mark, roomId)) return;
        failures = 0;
        continue;
      }
      const delay = KEY_RELOAD_RETRY_MS[failures++];
      if (delay === undefined) return;
      let wake!: () => void;
      const woken = new Promise<void>((resolve) => { wake = resolve; });
      const timer = setTimeout(wake, delay);
      _retryKeyReloadNow = wake;
      await woken;
      clearTimeout(timer);
      if (_retryKeyReloadNow === wake) _retryKeyReloadNow = null;
    }
  } finally {
    if (_keyReloadFor === open) _keyReloadFor = null;
  }
}

/**
 * Re-load the current room's timeline and re-render in place (preserving
 * scroll). Called when new room keys arrive (post-verification / key-backup
 * restore) so stale "🔒 unable to decrypt" placeholders refresh to plaintext —
 * the backend re-decrypts with the now-available keys on (re-)fetch.
 *
 * In context view the window was fetched via `room.event_with_context()` using
 * only the keys available at jump time; if that was before keys arrived, every
 * event is stuck on the UTD placeholder. So re-fetch the same context window
 * (centered on `contextFocusEventId`) and re-render preserving scroll, rather
 * than reloading the live tail (which would yank the user out of the window).
 *
 * Guarded on the currently-rendered timeline actually containing an
 * undecryptable event: room keys arrive frequently in a busy E2EE room, and an
 * unconditional rebuild on every receipt would repeatedly reset the user's
 * scroll position (and discard in-context pagination) — felt as the scroll
 * "locking up". A reload only changes anything when something is still UTD, and
 * the rows are left alone when what it fetched decrypts none of them either: a
 * key that never comes would otherwise have every other key rebuild the room.
 *
 * Returns false if the fetch failed, with the current render left in place.
 */
export async function reloadCurrentRoomTimeline(): Promise<boolean> {
  const roomId = AppState.get("currentRoomId");
  if (!roomId) return true;
  const open = _selectRoomSeq;
  // A room switch, or the same room opened again, during an await below: what
  // was fetched is older than that open's own page.
  const replaced = () => open !== _selectRoomSeq || roomId !== AppState.get("currentRoomId");

  // Nothing undecryptable on screen → a rebuild would be pure churn. Skip it.
  const currentEvents = AppState.get("currentTimeline");
  if (!currentEvents.some(isUndecryptable)) return true;

  if (isInContextView()) {
    const focusEventId = paginationState.contextFocusEventId;
    if (!focusEventId) return true;
    let ctx;
    try {
      ctx = await getEventContext(roomId, focusEventId, 25);
    } catch {
      return false;
    }
    if (replaced() || nothingDecrypted(AppState.get("currentTimeline"), ctx.events)) return true;
    _renderContextPage(ctx, focusEventId, { scrollToFocus: false });
    return true;
  }

  const { timeline } = getComponents();
  // Whatever is held after these when the fetch returns arrived live meanwhile.
  const heldBefore = new Set(currentEvents.map((e) => e.event_id));
  let page;
  try {
    page = await openRoomTimeline(roomId, ROOM_OPEN_LIMIT);
  } catch {
    return false;
  }
  if (replaced()) return true;

  const { reached_start } = page;
  // Events that landed (live sync echo / own just-sent message) while the fetch
  // was in flight may be missing from the fetched page, which was read before
  // them. Rebuilding from the page alone would erase them from view until the
  // next reload (#143), so carry them over after it.
  const held = AppState.get("currentTimeline");
  const events = _mergeLiveTail(page.events, held, heldBefore);
  paginationState.reachedStart = reached_start;
  // Older history loaded on top of the page makes the lists differ, and then
  // the rebuild has to happen: the fetch reset the backend's pagination to the
  // page's end, so what is held must end there too.
  if (_sameEvents(held, events) && nothingDecrypted(held, events)) return true;
  AppState.set("currentTimeline", events);
  _putRoomTimeline(roomId, events, reached_start);

  const threadRootCounts = _buildThreadRootCounts(events);
  const mainEvents = _applyEdits(events).filter((e) => !e.thread_root);
  const messages = mainEvents.map((e) => timelineEventToMessage(e, events, threadRootCounts));
  timeline.setMessages(messages, { preserveScroll: true });

  _downloadMessageImages(events, timeline);
  _downloadInlineEmoji(timeline);
  void _downloadReactionEmoji(events);
  return true;
}

/**
 * Decide which room a space switch should load into the timeline. Restores the
 * space's remembered last-active chat when it's still listed; otherwise opens
 * the first room, or null for an empty space. (#11)
 */
export function pickSpaceTargetRoom(
  orderedRoomIds: string[],
  rememberedRoomId: string | undefined
): string | null {
  if (rememberedRoomId && orderedRoomIds.includes(rememberedRoomId)) {
    return rememberedRoomId;
  }
  return orderedRoomIds[0] ?? null;
}

/**
 * Select a space: fetch children, filter room list, and load the space's chat.
 *
 * Pass `skipRoomRestore` when the caller will open a specific room itself
 * (e.g. tapping a DM in the Home canvas), so we don't redundantly load — and
 * mark read — a different room first. (#11)
 */
export async function selectSpace(
  spaceId: string,
  opts: { skipRoomRestore?: boolean } = {},
): Promise<void> {
  const { spaceStrip, roomList } = getComponents();
  AppState.set("currentSpaceId", spaceId);
  spaceStrip.setActiveSpace(spaceId);

  // Home is the floating-DM canvas on desktop unless the user made it a list;
  // every other selection (and Home on mobile, where the drawer flow stays)
  // renders the room list.
  if (getView(spaceId)?.canvas && !isMobile()) {
    await enterHomeView();
    return;
  }
  exitHomeView();

  // Room IDs shown for this space, in display order — used to restore the
  // space's last-active chat (or open its first room) into the timeline (#11).
  let orderedIds: string[];
  try {
    orderedIds = await renderSpaceView(spaceId);
  } catch (err) {
    showError(`Failed to load space: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }

  // A shortcut tab is a jump to its room, so it opens it — on mobile too,
  // closing the drawer — and focuses the timeline rather than the list.
  const shortcut = getView(spaceId)?.roomId;
  if (shortcut) {
    if (opts.skipRoomRestore) return;
    if (orderedIds.includes(shortcut)) {
      await selectRoom(shortcut);
    } else {
      clearActiveRoom();
      showError(`You're not in ${getView(spaceId)?.label ?? "that room"} any more — point the tab at another room in :tabs`);
    }
    return;
  }

  // Selecting a space is a "browse rooms" action: focus the room list, then load
  // the space's own chat into the timeline WITHOUT stealing that focus, so it
  // never lingers on a room from the space we just left. (#11)
  //
  // Desktop only: on mobile the space strip and room list share one drawer with
  // a tap-and-go flow (selecting a *room* closes the drawer), so auto-opening a
  // room here would slam the drawer shut mid-browse. Mobile keeps tap-and-go.
  AppState.focusPanel("roomlist");
  if (!opts.skipRoomRestore && !isMobile()) {
    await restoreSpaceRoom(spaceId, orderedIds);
  }
}

/**
 * Fill the room list for `spaceId` from the cached room list, in that space's
 * order, and return the listed room IDs.
 *
 * A tab (`room_views.ts`) filters, groups and sorts the cache. A real space lists its
 * joined children in `m.space.child` order; with subspaces, its own rooms come
 * first, unlabelled, then one labelled section per subspace. Every section
 * carries the space it lists (`RoomSection.spaceId`), which is what lets a
 * room be reordered within it.
 *
 * Used both by `selectSpace` and by `refreshRooms`, so a room joined, left or
 * moved while a space is open shows up in that space without re-selecting it.
 */
export async function renderSpaceView(
  spaceId: string,
  getChildren: (spaceId: string) => Promise<SpaceChild[]> = getSpaceChildren,
): Promise<string[]> {
  const { roomList } = getComponents();
  if (isViewId(spaceId)) {
    // A tab deleted (here or on another device) while selected lists as the
    // default tab until the refresh that noticed moves the selection.
    const view = getView(spaceId) ?? getView(defaultViewId());
    return view ? renderView(view) : [];
  }

  // The backend already sorts by m.space.child order field (then by name).
  // `readSpaceListing` is also what the space's badge counts.
  const { children, subspaces } = await readSpaceListing(spaceId, getChildren);
  const cacheById = new Map(AppState.get("roomListCache").map((r) => [r.room_id, r]));
  const entriesFor = (list: SpaceChild[]) =>
    list.flatMap((c) => {
      const r = cacheById.get(c.room_id);
      return r && !c.is_space ? [roomInfoToEntry(r)] : [];
    });

  const sections: RoomSection[] = [];
  const topEntries = entriesFor(children);
  if (topEntries.length > 0 || subspaces.length === 0) {
    sections.push({ label: "", rooms: topEntries, spaceId });
  }
  // Each subspace becomes a labelled category, in the parent's order; one
  // that cannot be read is skipped.
  for (const sub of subspaces) {
    sections.push({ label: sub.space.name ?? sub.space.room_id, rooms: entriesFor(sub.children), spaceId: sub.space.room_id });
  }

  // A refresh can land after the user has moved on to another space.
  if (AppState.get("currentSpaceId") !== spaceId) return sections.flatMap((s) => s.rooms.map((e) => e.id));

  roomList.setSections(sections);
  return sections.flatMap((s) => s.rooms.map((e) => e.id));
}

/**
 * Draw a tab's rooms into the room list and return the listed room IDs.
 *
 * Every section can be reordered, keyed so a drop writes this tab's own order
 * (`applyViewOrder`) — the first move in a tab sorted any other way turns it
 * into a hand-sorted one. A section listing a space keeps that space for its
 * label's menu, but its key is the tab's, so a drag there never rewrites the
 * space's `m.space.child` order.
 */
function renderView(view: RoomView): string[] {
  const { roomList } = getComponents();
  const sections = buildViewSections(view, AppState.get("roomListCache"), viewContext());
  roomList.setSections(sections.map((s): RoomSection => ({
    label: s.label,
    rooms: s.rooms.map(roomInfoToEntry),
    ...(s.spaceId ? { spaceId: s.spaceId } : {}),
    orderKey: viewOrderKey(view.id, s.key),
  })));
  return [...new Set(sections.flatMap((s) => s.rooms.map((r) => r.room_id)))];
}

/**
 * Re-render whichever room list is showing, keeping scroll position and — only
 * if it was already inside the list — keyboard focus.
 */
async function rerenderCurrentView(
  getChildren?: (spaceId: string) => Promise<SpaceChild[]>,
): Promise<void> {
  if (AppState.get("homeViewActive")) return; // the Home canvas refreshes itself
  const { roomList } = getComponents();
  const spaceId = AppState.get("currentSpaceId") ?? defaultViewId();
  const focusedId = roomList.getFocusedRoomId();
  const scrollEl = roomList.getScrollElement();
  const scrollTop = scrollEl.scrollTop;
  try {
    await renderSpaceView(spaceId, getChildren);
  } catch (err) {
    console.warn(`Failed to refresh space ${spaceId}:`, err);
    return;
  }
  scrollEl.scrollTop = scrollTop;
  if (focusedId) roomList.focusRoom(focusedId);
}

/**
 * After a space switch, load that space's remembered chat (or its first room)
 * into the timeline, or clear the timeline when the space has no rooms. (#11)
 */
async function restoreSpaceRoom(spaceId: string, orderedRoomIds: string[]): Promise<void> {
  const target = pickSpaceTargetRoom(orderedRoomIds, _lastRoomBySpace.get(spaceId));
  if (!target) {
    clearActiveRoom();
    return;
  }
  // Already showing the target (e.g. re-selecting the current space) — nothing to do.
  if (target !== AppState.get("currentRoomId")) {
    await selectRoom(target, { keepPanelFocus: true });
  }
}

/**
 * Reset the timeline (and header) to a no-room state so a previously open room
 * can't linger after it's no longer reachable (e.g. an empty space). (#11)
 */
function clearActiveRoom(): void {
  if (AppState.get("currentRoomId") === null) return;
  AppState.set("currentRoomId", null);
  AppState.set("currentTimeline", []);
  const { timeline, roomHeader, input } = getComponents();
  input.setAttachmentRoom(null);
  timeline.setMessages([]);
  roomHeader.setRoom(""); // blank default state — same as the header's initial render
}

/**
 * Navigate to an existing DM room with `userId`, or create one if none exists.
 *
 * The "does a DM already exist" question is answered by the backend from the
 * account's `m.direct` mapping, not by scanning the cached room list. The old
 * scan (#68) walked `roomListCache` for `is_direct` rooms under a member-count
 * bound and fetched each one's members over IPC to confirm, which missed a DM
 * whose other party had left, one that was still an unaccepted invite, and one
 * that simply hadn't reached the cache yet — and every miss silently created a
 * *second* DM room with the same person.
 */
export async function openOrCreateDm(userId: string): Promise<void> {
  // Fast path: use cached room ID from a previously visited DM
  const cachedRoomId = _dmRoomByUser.get(userId);
  if (cachedRoomId) {
    await selectRoom(cachedRoomId);
    return;
  }

  // Authoritative lookup against m.direct (a local store read in Rust). Scoped
  // tightly to the lookup itself: a failure here must not fall through to
  // createRoom (that is the duplicate-room bug), but nor should a later
  // navigation error be reported as if the lookup had failed.
  let existing: string | null;
  try {
    existing = await findDmRoom(userId);
  } catch (err) {
    showError(`Failed to look up DM: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }

  if (existing) {
    _dmRoomByUser.set(userId, existing);
    _dmUserByRoom.set(existing, userId);
    // A DM that m.direct knows about but the room list doesn't (an unaccepted
    // invite, or one sync hasn't surfaced yet) needs a refresh first, or
    // selectRoom opens a room with no cache entry behind it.
    const inRoomList = () => AppState.get("roomListCache").some((r) => r.room_id === existing);
    if (!inRoomList()) {
      try {
        await refreshRooms();
        // Still absent: `get_rooms` enumerates `joined_rooms()` alone, so no
        // refresh can ever surface the pending invite `find_dm_room`
        // deliberately ranks as a candidate. Accept it — the user asked to
        // message this person, and a room you haven't joined has no timeline to
        // read. Otherwise selectRoom ran with no RoomInfo behind it at all: a
        // raw "!id:server" for the room name, no topic/member count/encryption,
        // and a getTimeline against a room this account isn't in.
        if (!inRoomList()) {
          await ipcJoinRoom(existing);
          await refreshRooms();
        }
      } catch (err) {
        showError(`Failed to open DM: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
    }
    await selectRoom(existing);
    return;
  }

  // No existing DM found — create one
  try {
    const roomId = await createRoom({
      name: null,
      topic: null,
      alias: null,
      is_public: false,
      is_direct: true,
      invite: [userId],
      enable_encryption: true,
    });
    _dmRoomByUser.set(userId, roomId);
    _dmUserByRoom.set(roomId, userId);
    await refreshRooms();
    await selectRoom(roomId);
  } catch (err) {
    showError(`Failed to open DM: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Join a room by ID or alias, refresh the room list, and navigate to it.
 * Convenience wrapper for use in UI components.
 */
export async function joinRoom(roomIdOrAlias: string): Promise<void> {
  const roomId = await ipcJoinRoom(roomIdOrAlias);
  showSuccess(`Joined ${roomId}`);
  await refreshRooms();
  await selectRoom(roomId);
}

/**
 * Leave a room with user feedback: on success clear the active room and
 * refresh the room list; on failure surface an error toast. Shared by the
 * `:leave` command and the Room Info leave flow.
 */
export async function leaveRoomWithFeedback(roomId: string): Promise<void> {
  try {
    await ipcLeaveRoom(roomId);
    showSuccess("Left room");
    AppState.set("currentRoomId", null);
    await refreshRooms();
  } catch (err) {
    showError(`Failed to leave: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Confirm-then-leave flow for the current room (Room Info's [leave room]
 * button, `leave-room-confirm` action).
 */
export async function confirmAndLeaveRoom(): Promise<void> {
  const roomId = AppState.get("currentRoomId");
  if (!roomId) {
    showError("No room to leave");
    return;
  }
  const confirmed = await askConfirm({
    title: "Leave room?",
    message: "You will no longer receive messages from this room. Rejoining an invite-only room requires a new invite.",
    confirmLabel: "Leave",
    danger: true,
  });
  if (!confirmed) return;
  await leaveRoomWithFeedback(roomId);
}

/**
 * Optimistically reflect a room name/topic edit (from Room settings) in the
 * local cache — and, when it's the current room, the header — so the change is
 * visible immediately instead of waiting for the next sync round-trip. The
 * authoritative value still arrives via `refreshRooms()` on the next
 * `quark://sync/rooms` event.
 */
export function applyLocalRoomMeta(
  roomId: string,
  meta: { name?: string; topic?: string },
): void {
  const cache = AppState.get("roomListCache");
  const updated = cache.map((r) =>
    r.room_id === roomId
      ? {
          ...r,
          ...(meta.name !== undefined ? { name: meta.name } : {}),
          ...(meta.topic !== undefined ? { topic: meta.topic } : {}),
        }
      : r,
  );
  AppState.set("roomListCache", updated);

  if (roomId === AppState.get("currentRoomId")) {
    const entry = updated.find((r) => r.room_id === roomId);
    if (entry) {
      // setRoom leaves member count / encryption / avatar untouched when those
      // args are omitted.
      getComponents().roomHeader.setRoom(entry.name ?? roomId, entry.topic ?? undefined);
    }
  }
}

/**
 * Convert a room to a DM (or back to a regular room) by flipping its `m.direct`
 * account-data entry.
 *
 * The homeserver echoes the new account data back through sync, but the local
 * store keeps the old value until then — so the cached flag is flipped here and
 * the sidebar re-sorted, which is what moves the room between the DMs and Group
 * Rooms pseudo-spaces right away. `refreshRooms()` reconciles on the next sync.
 *
 * Returns the flag that was applied so callers can update their own UI.
 */
export async function setRoomDirectness(roomId: string, isDirect: boolean): Promise<boolean> {
  await ipcSetRoomDirect(roomId, isDirect);

  AppState.set(
    "roomListCache",
    AppState.get("roomListCache").map((r) =>
      r.room_id === roomId ? { ...r, is_direct: isDirect } : r,
    ),
  );
  rerenderViewList();

  return isDirect;
}

/**
 * `:converttodm` / `:converttoroom` — convert the current (or named) room and
 * report the outcome as a toast.
 */
export async function convertRoomDirectness(roomId: string, isDirect: boolean): Promise<void> {
  const verb = isDirect ? "DM" : "room";
  try {
    await setRoomDirectness(roomId, isDirect);
    showSuccess(`Converted to ${verb}`);
  } catch (err) {
    showError(`Failed to convert to ${verb}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Mute or unmute a room, and reflect the result everywhere the user can see it.
 *
 * Every surface offering muting needs the same four steps — write the rule, and
 * only if the account's ruleset actually changed, patch the cached RoomInfo,
 * repaint the room-list row, and say so. The surfaces that existed had each
 * implemented a different subset: the `:mute` command and the room dialog's
 * Info tab patched the cache, while the room-list context menu and the mobile
 * overflow menu called muteRoom and dropped the outcome on the floor — so the
 * row they had just muted kept its unmuted styling, went on counting unread the
 * loud way, and went on offering "Mute" until the next room-list refresh.
 *
 * Returns the muted state now in effect, which is the state it started in when
 * the homeserver did not take the rule. That case is not an error and not
 * silent: muteRoom/unmuteRoom raise the backend's own warning for it, and
 * patching anything on the strength of a write the server refused is what #82
 * was.
 */
export async function setRoomMuted(roomId: string, muted: boolean): Promise<boolean> {
  const outcome = muted ? await muteRoom(roomId) : await unmuteRoom(roomId);
  if (!outcome.synced) return !muted;

  AppState.set(
    "roomListCache",
    AppState.get("roomListCache").map((r) =>
      r.room_id === roomId ? { ...r, muted } : r,
    ),
  );
  getComponents().roomList.updateRoomMuted(roomId, muted);
  showSuccess(muted ? "Room muted" : "Room unmuted");
  return muted;
}

// ── Live recency re-sort ─────────────────────────────────────────────────────

let _resortTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Bump a room's last-activity timestamp in the local cache from a live sync
 * event, and schedule a re-render of the visible list when it's a tab, whose
 * order may depend on activity. Real spaces keep their fixed m.space.child
 * order and are never re-sorted. Debounced so a burst of messages coalesces
 * into one re-render.
 */
export function bumpRoomActivity(roomId: string, ts: number): void {
  const cache = AppState.get("roomListCache");
  const entry = cache.find((r) => r.room_id === roomId);
  if (!entry) return;
  if (ts <= (entry.last_activity_ts ?? 0)) return;

  AppState.set(
    "roomListCache",
    cache.map((r) => (r.room_id === roomId ? { ...r, last_activity_ts: ts } : r)),
  );

  if (!currentView()) return;
  if (_resortTimer) clearTimeout(_resortTimer);
  _resortTimer = setTimeout(() => {
    _resortTimer = null;
    rerenderViewList();
  }, 250);
}

/** The tab being viewed, if a tab rather than a space is selected. */
function currentView(): RoomView | undefined {
  return getView(AppState.get("currentSpaceId") ?? defaultViewId());
}

/**
 * Re-apply the current tab's filter, grouping and sort to the visible room
 * list, preserving scroll position and keyboard focus (focus is only restored
 * when it was already inside the list, so it's never stolen from the compose
 * box or timeline).
 */
export function rerenderViewList(): void {
  const { roomList } = getComponents();
  // The Home canvas hides the room list and runs its own live updates.
  if (AppState.get("homeViewActive")) return;
  const view = currentView();
  if (!view) return;

  const focusedId = roomList.getFocusedRoomId();
  const scrollEl = roomList.getScrollElement();
  const scrollTop = scrollEl.scrollTop;
  renderView(view);
  scrollEl.scrollTop = scrollTop;
  if (focusedId) roomList.focusRoom(focusedId);
}

// ── Room list refresh ────────────────────────────────────────────────────────
//
// Refreshes are serialized and coalesced: one runs at a time, and any number
// requested while it runs collapse into a single follow-up. Every caller gets a
// promise that settles once a refresh *started after its call* has finished,
// which is what `joinRoom → refreshRooms → selectRoom` needs — overlapping runs
// used to let an older, slower response overwrite a newer one.

let _refreshRunning: Promise<void> | null = null;
let _refreshQueued: Promise<void> | null = null;

/**
 * Refresh the room list, spaces and invites from the backend, and re-render
 * the visible list.
 */
export function refreshRooms(): Promise<void> {
  if (_refreshQueued) return _refreshQueued;
  if (_refreshRunning) {
    _refreshQueued = _refreshRunning.then(() => {
      _refreshQueued = null;
      return _startRefresh();
    });
    return _refreshQueued;
  }
  return _startRefresh();
}

function _startRefresh(): Promise<void> {
  const run = _doRefreshRooms().finally(() => {
    if (_refreshRunning === run) _refreshRunning = null;
  });
  _refreshRunning = run;
  return run;
}

async function _doRefreshRooms(): Promise<void> {
  const { spaceStrip } = getComponents();

  try {
    const [rooms, userSpaces] = await Promise.all([
      getRooms(),
      getUserSpaces().catch(() => [] as Awaited<ReturnType<typeof getUserSpaces>>),
      refreshInvites(),
      loadViews(),
    ]);
    AppState.set("roomListCache", rooms);

    // Build the set of rooms/subspaces that belong to any space (hidden from
    // the home list), collect subspace IDs so they can be excluded from the
    // sidebar strip, and record which rooms each space's list shows for its
    // badge. A space whose children fail to load is skipped — worst case the
    // home view shows extra rooms.
    const membership = await buildSpaceMembership(
      userSpaces.map((s) => s.room_id),
      getSpaceChildren,
    );
    const subspaceIdSet = membership.subspaceIds;
    AppState.set("spaceRoomIds", [...membership.spaceRoomIds]);

    // Populate space strip — exclude subspaces (they appear nested inside their parent space)
    const topLevelSpaces = userSpaces.filter((s) => !subspaceIdSet.has(s.room_id));
    // Direct rooms now, subspace rooms when their (possibly network) reads
    // land — the strip and room list don't wait on them.
    publishSpaceMembers(membership, topLevelSpaces.map((s) => s.room_id));
    const spaceItems: SpaceItem[] = topLevelSpaces.map((s) => ({
      id: s.room_id,
      name: s.name ?? s.room_id,
    }));
    AppState.set("topLevelSpaces", spaceItems.map((s) => ({ id: s.id, name: s.name })));
    spaceStrip.setSpaces(spaceItems);

    // Resolve space avatar mxc:// URLs in the background. The strip keeps the
    // ones it has already resolved across re-renders, so a refresh only fetches
    // what is genuinely new rather than re-downloading every avatar per sync.
    for (const s of topLevelSpaces) {
      if (s.avatar_url?.startsWith("mxc://") && !spaceStrip.hasResolvedAvatar(s.room_id)) {
        const mxcUrl = s.avatar_url;
        const roomId = s.room_id;
        // Use full media (not thumbnail) so animated GIF/WEBP space avatars are preserved.
        downloadMedia(mxcUrl)
          .then((dl) => {
            const dataUrl = `data:${dl.mime_type};base64,${dl.data_base64}`;
            spaceStrip.updateSpaceAvatar(roomId, dataUrl);
          })
          .catch((err) => {
            // Non-fatal — the space keeps its letter fallback. Logged rather
            // than swallowed: a silent catch here hid a space-icon bug for
            // several releases.
            console.warn(`Failed to resolve avatar for space ${roomId}:`, err);
          });
      }
    }

    // A space that is gone (left from another client) can't stay selected, nor
    // can a tab deleted on another device. "Gone" means not joined at all: a
    // space created or accepted a moment ago is joined before sync has
    // delivered its m.room.create, so it is missing from `userSpaces` (which
    // needs the room type) but not from `rooms`.
    const spaceId = AppState.get("currentSpaceId");
    const gone = spaceId && (isViewId(spaceId)
      ? !getView(spaceId)
      : !userSpaces.some((s) => s.room_id === spaceId) && !rooms.some((r) => r.room_id === spaceId));
    if (gone) {
      await selectSpace(defaultViewId(), { skipRoomRestore: true });
    }

    // Likewise the open room: left, kicked or banned elsewhere.
    const roomId = AppState.get("currentRoomId");
    if (roomId && !rooms.some((r) => r.room_id === roomId)) {
      clearActiveRoom();
    }

    // Re-render the visible list — real spaces included, so a room joined or
    // moved while a space is open appears without re-selecting the space.
    await rerenderCurrentView(membership.childrenOf);
  } catch (err) {
    showError(`Failed to load rooms: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Refresh the member list for the current room (e.g. after a sync event),
 * including the sender names already drawn in its timeline.
 */
export async function loadRoomMembers(roomId: string): Promise<void> {
  const { memberList, timeline } = getComponents();
  try {
    const members = await getRoomMembers(roomId);
    if (AppState.get("currentRoomId") !== roomId) {
      _putRoomMembers(roomId, members);
      return;
    }
    for (const m of members) {
      if (m.display_name) {
        _memberDisplayName.set(m.user_id, m.display_name);
        timeline.updateSenderName(m.user_id, m.display_name);
      }
      if (m.avatar_url) _memberAvatarMxc.set(m.user_id, m.avatar_url);
    }
    _putRoomMembers(roomId, members);
    memberList.setMembers(members.map(roomMemberToEntry));
    _downloadMemberAvatars(members, timeline);
  } catch {
    // Non-critical — member list may just stay empty
  }
}

/** How long to give sync to deliver our own member event before re-reading. */
const NICKNAME_ECHO_MS = 2500;

/**
 * Set this account's display name in one room (`null` = back to the global
 * name), shared by `:myroomnick` and the room dialog's field.
 *
 * Names in the timeline and member list come from the room's member list,
 * which nothing re-reads when our own member event changes — so a nickname
 * that saved fine still looked like it had done nothing until the room was
 * reopened. The open room's view is updated straight away, then re-read once
 * the server's copy has had time to arrive. Throws on failure.
 */
export async function setOwnRoomNickname(roomId: string, nickname: string | null): Promise<void> {
  const nick = nickname?.trim() || null;
  await ipcSetRoomNickname(roomId, nick);

  const ownUserId = AppState.get("ownUserId");
  if (!ownUserId || AppState.get("currentRoomId") !== roomId) return;
  const shown = nick ?? AppState.get("ownDisplayName") ?? ownUserId;
  _memberDisplayName.set(ownUserId, shown);
  getComponents().timeline.updateSenderName(ownUserId, shown);
  setTimeout(() => void loadRoomMembers(roomId), NICKNAME_ECHO_MS);
}
