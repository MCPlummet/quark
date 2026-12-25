// Action dispatcher — connects IPC calls to UI state updates.
//
// This file was historically a 3000-line god-module containing all 61 action
// functions plus their shared module state and helpers. It has been split into
// domain-scoped modules under `actions/` (see `actions/context.ts` for the
// shared state/helpers that every domain module reads from).
//
// This file is now a barrel: it re-exports every name that was previously
// exported here, with identical signatures, so existing importers (keyboard.ts,
// sync.ts, back.ts, ui/ components, …) need no changes. Add new action
// functions to the appropriate domain module and re-export them below.

// Shared context: components ref, dedupe set, pagination view flag, and a few
// timeline/avatar helpers that are also part of the public action surface.
export {
  setComponents,
  consumeOwnSentEvent,
  isInContextView,
  resolveDisplayName,
  stripReplyFallback,
  downloadSyncMessageImage,
  resolveSenderAvatarUrl,
  ensureSenderAvatarDownloaded,
  resolveInlineEmojiForTimeline,
  timelineEventToMessage,
  timelineEventToThreadMessage,
} from "./actions/context.js";

// Live events: one render path for the sync listener and this device's own
// attachment sends (#112).
export { recordLiveEvent, renderLiveEvent, showSentEvent } from "./actions/live.js";

// Session lifecycle.
export { login, attemptSessionRestore, logout, maybePromptSessionVerification } from "./actions/session.js";

// Home view (floating-DM canvas).
export {
  enterHomeView,
  exitHomeView,
  isHomeViewActive,
  homeViewHandleMessage,
  homeViewHandlePresence,
} from "./actions/home.js";

// Room & space navigation, pagination, joins, DMs, member loading.
export {
  selectRoom,
  markRoomAsRead,
  jumpToMessage,
  resolveReplyPreview,
  jumpToLatest,
  appendRoomTimelineCache,
  applyCacheConfig,
  selectSpace,
  joinRoom,
  leaveRoomWithFeedback,
  confirmAndLeaveRoom,
  setRoomMuted,
  refreshRooms,
  bumpRoomActivity,
  applyLocalRoomMeta,
  setRoomDirectness,
  convertRoomDirectness,
  openOrCreateDm,
  loadRoomMembers,
  applyReadReceiptVisibility,
  setOwnRoomNickname,
} from "./actions/rooms.js";

// Room keys: decrypting what is on screen again.
export { handleRoomKeysReceived } from "./actions/room_keys.js";

// Message composition & lifecycle.
export {
  sendMessage,
  startReply,
  cancelReply,
  startEdit,
  cancelEdit,
  finishEdit,
  dismissComposeBanner,
  editMessage,
  applyIncomingRedaction,
  redactMessage,
} from "./actions/messages.js";

// Threads.
export { openThread, closeThread } from "./actions/threads.js";

// Reactions.
export {
  sendReaction,
  applyIncomingReaction,
  setupReactionChipHandler,
} from "./actions/reactions.js";

// Profiles.
export {
  openProfileForUser,
  openProfileDialog,
  openOwnProfile,
  openProfileEdit,
} from "./actions/profile.js";

// Dialog/overlay openers.
export {
  openSettings,
  openRoomInfo,
  openPinnedMessages,
  openSearch,
  openRoomDirectory,
  openRoomSettings,
  openSpaceSettings,
  openDebugViewer,
  openDebugViewerForEvent,
  openInspector,
} from "./actions/dialogs.js";

// The emoji picker (compose and reaction contexts) and the GIF picker.
export { openEmojiPicker, openStickerPicker, openReactionPicker } from "./actions/emoji_picker.js";
export { openGifPicker } from "./actions/gif.js";

// Media paste/pick, message hover-action handlers.
export { sendStagedAttachments, attachFiles, readCopiedFiles, setupMessageActionHandlers } from "./actions/media.js";

// `:` command executor.
export { executeCommand } from "./actions/commands.js";

// E2EE: verification & cross-signing.
export {
  startVerification,
  handleIncomingVerificationRequest,
  handleVerificationUpdate,
  handleOwnTrustChanged,
  catchUpPendingVerificationRequests,
} from "./actions/verification.js";
export { setupCrossSigning } from "./actions/crypto.js";

// Theme loading.
export { loadTheme, loadThemeFromConfig, configThemeOverridesRc, DEFAULT_THEME, importThemeText } from "./actions/theme.js";
export type { ThemeImportResult } from "./actions/theme.js";

// Member list.
export { toggleMemberList } from "./actions/members.js";

// Status bar.
export { setupStatusBar, editStatus } from "./actions/status.js";

// Invites.
export { openInvites, acceptInvite, declineInvite, refreshInvites } from "./actions/invites.js";

// Creating rooms and spaces; reordering a space's rooms.
export {
  openCreateRoom,
  createRoomFromForm,
  applySpaceOrder,
  moveRoomInSpace,
  applySectionOrder,
  canMoveRoom,
  roomForReorder,
} from "./actions/space_edit.js";

// Room-list tabs and room tags.
export {
  bindRoomViews,
  openTabEditor,
  createTab,
  hideTab,
  deleteTab,
  applyViewOrder,
  setTag,
  roomTags,
  knownTags,
} from "./actions/views.js";
