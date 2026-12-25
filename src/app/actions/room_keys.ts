// Room keys arrived: decrypt what is on screen again.

import { AppState } from "../state.js";
import { decryptEvents } from "../../ipc/index.js";
import { isUndecryptable, noteRoomKeys, withDecrypted, type Decrypted } from "../room_keys.js";
import {
  getComponents,
  replyPreviewFor,
  timelineEventToMessage,
  _applyEdits,
  _downloadInlineEmoji,
  _downloadMessageImages,
} from "./context.js";
import { refreshPinnedMessagesIfOpen } from "./dialogs.js";
import { homeViewHandleRoomKeys } from "./home.js";
import { refreshReplyPreviewsForKeys, updateRoomTimelineCache } from "./rooms.js";
import { applyDecryptedToThread, openThreadEvents } from "./threads.js";

/**
 * Handle `quark://sync/room_keys` for `roomIds`.
 *
 * Every surface that keeps its own copy of a message has to be listed here.
 * Keys are announced once, so one that misses them shows "🔒 unable to decrypt"
 * for as long as it stays up (#203). Each checks first that it is showing
 * something undecryptable: keys arrive often in a busy room, and most of them
 * change nothing on screen.
 */
export function handleRoomKeysReceived(roomIds: readonly string[]): void {
  noteRoomKeys(roomIds);
  homeViewHandleRoomKeys(roomIds);

  const currentRoom = AppState.get("currentRoomId");
  if (!currentRoom || !roomIds.includes(currentRoom)) return;
  void decryptShownEvents();
  refreshReplyPreviewsForKeys();
  void refreshPinnedMessagesIfOpen();
}

let _decrypting = false;
/** Asked for since the running pass collected its events. */
let _decryptAgain = false;

/**
 * Try again to decrypt what the open room and its open thread hold
 * undecryptable, and redraw in place the messages that can be read now.
 *
 * Works from the ciphertext the events carry rather than by reading a page
 * again. A fresh page is only the newest messages: rendering it threw away the
 * older history a reader had scrolled into, and their place in it (#203).
 *
 * One pass at a time. Keys come in bursts, and calls made during a pass share
 * the one that follows it.
 */
export async function decryptShownEvents(): Promise<void> {
  _decryptAgain = true;
  if (_decrypting) return;
  _decrypting = true;
  try {
    while (_decryptAgain) {
      _decryptAgain = false;
      await _decryptPass();
    }
  } finally {
    _decrypting = false;
  }
}

async function _decryptPass(): Promise<void> {
  const roomId = AppState.get("currentRoomId");
  if (!roomId) return;
  const sources = new Map<string, string>();
  for (const e of [...AppState.get("currentTimeline"), ...openThreadEvents()]) {
    if (isUndecryptable(e) && e.encrypted_source) sources.set(e.event_id, e.encrypted_source);
  }
  if (sources.size === 0) return;

  let decrypted: Decrypted;
  try {
    decrypted = new Map((await decryptEvents(roomId, [...sources.values()])).map((d) => [d.event_id, d.event]));
  } catch (err) {
    // The key store could not be read. The next keys try again.
    console.warn("Decrypting shown messages again failed:", err);
    return;
  }
  if (decrypted.size === 0) return;
  updateRoomTimelineCache(roomId, decrypted);
  // Event IDs are unique across rooms, so if the user has left the room nothing
  // below matches.
  _applyDecryptedToTimeline(decrypted);
  applyDecryptedToThread(decrypted);
}

function _applyDecryptedToTimeline(decrypted: Decrypted): void {
  const { timeline, threadView } = getComponents();
  const found = AppState.get("currentTimeline").filter((e) => isUndecryptable(e) && decrypted.has(e.event_id));
  if (found.length === 0) return;
  const events = withDecrypted(AppState.get("currentTimeline"), decrypted);
  AppState.set("currentTimeline", events);

  const changed = new Set<string>();
  for (const { event_id } of found) {
    const now = decrypted.get(event_id);
    if (now && !now.is_edit) {
      changed.add(event_id);
      continue;
    }
    // An edit looks like a message until it is decrypted; then it has no row,
    // and the message it edits is the one to redraw.
    timeline.removeMessage(event_id);
    if (now?.relates_to_event_id) changed.add(now.relates_to_event_id);
  }

  const readable = _applyEdits(events).filter((e) => changed.has(e.event_id));
  const rows = readable.filter((e) => !e.thread_root);
  timeline.replaceMessages(rows.map((e) => timelineEventToMessage(e, events)));
  for (const e of readable) {
    const preview = replyPreviewFor(e.event_id, events);
    timeline.updateReplyPreview(e.event_id, preview);
    threadView?.updateReplyPreview(e.event_id, preview);
  }
  _downloadMessageImages(rows, timeline);
  _downloadInlineEmoji(timeline);
}
