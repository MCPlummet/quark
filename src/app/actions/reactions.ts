// Reaction actions: sending reactions, applying incoming reactions, and the
// reaction-chip event handler. The picker a reaction is chosen in is the emoji
// picker, opened by openReactionPicker in ./emoji_picker.ts.

import { AppState } from "../state.js";

import { sendReaction as ipcSendReaction } from "../../ipc/index.js";

import { showError } from "../../ui/NotificationToast.js";

import {
  getComponents,
  _seenReactionEventIds,
  _toReactionChips,
  _emojiImageCache,
  resolveEmojiThumbnail,
} from "./context.js";

/**
 * Redraw `eventId`'s reaction chips from the current timeline state, in the
 * timeline and the thread panel. Used once a custom emoji's image arrives.
 */
function _refreshReactionChips(eventId: string): void {
  const event = AppState.get("currentTimeline").find((e) => e.event_id === eventId);
  if (!event) return;
  const groups = _toReactionChips(event.reactions ?? []);
  const { timeline, threadView } = getComponents();
  timeline.updateMessageReactions(eventId, groups);
  threadView?.updateMessageReactions(eventId, groups);
}

/**
 * A reaction keyed by a custom emoji (an mxc:// URI) whose image is not yet
 * downloaded renders as the bare key. Fetch it, then redraw the chips of
 * `eventId` so the image replaces the URI (#197). The room-load path does this
 * for every loaded reaction (`_downloadReactionEmoji`); live reactions arrive
 * one at a time and need it too.
 */
function _ensureReactionImage(eventId: string, key: string): void {
  if (!key.startsWith("mxc://") || _emojiImageCache.has(key)) return;
  void resolveEmojiThumbnail(key).then((dataUrl) => {
    if (dataUrl) _refreshReactionChips(eventId);
  });
}

/**
 * Send a reaction to an event. Optimistically updates the reaction bar so the
 * user gets immediate feedback before the server round-trip completes.
 */
export async function sendReaction(eventId: string, key: string): Promise<void> {
  const roomId = AppState.get("currentRoomId");
  if (!roomId) return;

  // Optimistic UI update ─────────────────────────────────────────────────────
  const { timeline } = getComponents();
  const events = AppState.get("currentTimeline");
  const targetEvent = events.find((e) => e.event_id === eventId);

  if (targetEvent) {
    const current = targetEvent.reactions ?? [];
    const existing = current.find((r) => r.key === key);
    // Kept in step with `count` so the chip's hover card lists the right people.
    const me = AppState.get("ownUserId");

    let updated: typeof current;
    if (existing?.own) {
      // Toggle off — remove this user's reaction
      updated = current
        .map((r) => r.key === key
          ? { ...r, count: r.count - 1, senders: r.senders.filter((s) => s !== me), own: false, own_event_id: null }
          : r)
        .filter((r) => r.count > 0);
    } else if (existing) {
      // Increment existing group
      updated = current.map((r) => r.key === key
        ? { ...r, count: r.count + 1, senders: me ? [...r.senders, me] : r.senders, own: true }
        : r);
    } else {
      // Brand new reaction
      updated = [...current, { key, count: 1, senders: me ? [me] : [], own: true, own_event_id: null }];
    }

    AppState.set(
      "currentTimeline",
      events.map((e) => (e.event_id === eventId ? { ...e, reactions: updated } : e))
    );

    const groups = _toReactionChips(updated);
    timeline.updateMessageReactions(eventId, groups);
    // …and in the thread panel, if the message is one of its rows.
    getComponents().threadView?.updateMessageReactions(eventId, groups);
    _ensureReactionImage(eventId, key);
  }

  try {
    const reactionEventId = await ipcSendReaction(roomId, eventId, key);
    // Pre-register so the sync echo of our own reaction is not double-counted.
    _seenReactionEventIds.add(reactionEventId);
  } catch (err) {
    showError(`Failed to react: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Apply an incoming reaction from another user (received via sync event).
 * Deduplicates by reaction_event_id so own-reaction echoes are not double-counted.
 */
export function applyIncomingReaction(
  targetEventId: string,
  sender: string,
  key: string,
  reactionEventId: string,
): void {
  if (_seenReactionEventIds.has(reactionEventId)) return;
  _seenReactionEventIds.add(reactionEventId);

  const { timeline } = getComponents();
  const events = AppState.get("currentTimeline");
  const targetEvent = events.find((e) => e.event_id === targetEventId);
  if (!targetEvent) return;

  const current = targetEvent.reactions ?? [];
  const existing = current.find((r) => r.key === key);
  let updated: typeof current;
  if (existing) {
    updated = current.map((r) => r.key === key ? { ...r, count: r.count + 1, senders: [...r.senders, sender] } : r);
  } else {
    updated = [...current, { key, count: 1, senders: [sender], own: false, own_event_id: null }];
  }

  AppState.set(
    "currentTimeline",
    events.map((e) => (e.event_id === targetEventId ? { ...e, reactions: updated } : e))
  );

  const groups = _toReactionChips(updated);
  timeline.updateMessageReactions(targetEventId, groups);
  getComponents().threadView?.updateMessageReactions(targetEventId, groups);
  _ensureReactionImage(targetEventId, key);
}

/**
 * Wire the global chip-react event (bubbles up from reaction chips in the timeline).
 * Must be called once after components are set.
 */
export function setupReactionChipHandler(): void {
  document.addEventListener("quark:chip-react" as keyof DocumentEventMap, (e: Event) => {
    const customEv = e as CustomEvent<{ key: string }>;
    const target = e.target as HTMLElement | null;
    const msgEl = target?.closest<HTMLElement>("[data-message-id]");
    if (msgEl?.dataset.messageId) {
      void sendReaction(msgEl.dataset.messageId, customEv.detail.key);
    }
  });
}
