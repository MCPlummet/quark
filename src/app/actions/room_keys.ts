// Room keys arrived: decrypt what is on screen again.

import { AppState } from "../state.js";
import { noteRoomKeys } from "../room_keys.js";
import { refreshPinnedMessagesIfOpen } from "./dialogs.js";
import { homeViewHandleRoomKeys } from "./home.js";
import { refreshReplyPreviewsForKeys, refreshTimelineForKeys } from "./rooms.js";
import { refreshOpenThreadForKeys } from "./threads.js";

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
  void refreshTimelineForKeys();
  refreshReplyPreviewsForKeys();
  void refreshOpenThreadForKeys();
  void refreshPinnedMessagesIfOpen();
}
