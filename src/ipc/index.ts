// Main IPC module — re-exports everything from all IPC submodules.

// ─── Shared types ─────────────────────────────────────────────────────────────
export type {
  SessionInfo,
  DeviceSessionInfo,
  OwnProfile,
  RoomInfo,
  CreateRoomOptions,
  RoomMember,
  TimelineEvent,
  ReactionGroup,
  EmojiEntry,
  EmojiPack,
  PackUsage,
  PackLocation,
  EditableImage,
  EditablePack,
  RoomPacks,
  FavoritePack,
  NewPackImage,
  MetaPatch,
  AddImagesResult,
  MediaDownload,
  VerificationStatus,
  CrossSigningInfo,
  KeyBackupStatus,
  SasInfo,
  VerificationPhase,
  VerificationUpdate,
  IncomingVerificationRequest,
  SpaceChild,
  ThreadRoot,
  GifResult,
  Mapping,
  MapType,
  Unmap,
  OptionValue,
  SetOption,
  LetBinding,
  SourceDirective,
  ColorschemeDiretive,
  RcDirective,
  ParseError,
  ParsedRc,
  PinnedEventInfo,
  PublicRoomInfo,
  PowerLevels,
  RawStateEvent,
  SearchResult,
  SearchSummary,
  InviteInfo,
} from "./types.js";

// ─── Client (auth) ────────────────────────────────────────────────────────────
export { login, restoreSession, clearStoredSession, logout, getOwnProfile, setPresenceStatus, getPresenceStatus, setDisplayName, setAvatar } from "./client.js";
export type { PresenceInfo, RestoreOutcome } from "./client.js";

// ─── Rooms ────────────────────────────────────────────────────────────────────
export { getRooms, getRoomViews, fetchRoomViews, setRoomViews, setRoomTag, getHomeData, joinRoom, leaveRoom, createRoom, getInvites, acceptInvite, declineInvite, getRoomNickname, setRoomNickname, getRoomMembers, findDmRoom, markRoomRead, setTyping, getRoomReceipts, getPinnedEvents, searchRoomDirectory, inviteUser, kickUser, banUser, unbanUser, searchRoomCache, searchRoomMessages, cancelRoomSearch, listenSearchEvents, EVENT_SEARCH_HIT, EVENT_SEARCH_PROGRESS } from "./rooms.js";
export type { SearchHitPayload, SearchProgressPayload } from "./rooms.js";

// ─── Timeline ─────────────────────────────────────────────────────────────────
export {
  getTimeline,
  getEventContext,
  getEvent,
  decryptEvents,
  paginateForward,
  openRoomTimeline,
  loadOlderTimeline,
  sendMessage,
  editMessage,
  redactMessage,
} from "./timeline.js";
export type { CachedTimelinePage } from "./timeline.js";

// ─── Reactions ────────────────────────────────────────────────────────────────
export { sendReaction, getReactions } from "./reactions.js";

// ─── Emoji / Stickers ─────────────────────────────────────────────────────────
export {
  getEmojiPacks,
  getStickerPacks,
  getUserEmoji,
  getRoomEmoji,
  sendSticker,
} from "./emoji.js";

// ─── Pack management (#12) ────────────────────────────────────────────────────
export {
  getUserPack,
  getRoomPacks,
  getFavoritePacks,
  uploadPackMedia,
  addPackImages,
  renamePackImage,
  setPackImageUsage,
  setPackImageBody,
  removePackImage,
  setPackMeta,
  createRoomPack,
  deleteRoomPack,
  setPackFavorite,
} from "./packs.js";

// ─── Media ────────────────────────────────────────────────────────────────────
export type { MessageTarget } from "./types.js";
export type { AttachmentSend } from "./media.js";
export { downloadMedia, getThumbnail, uploadMedia, sendPastedImage, sendFile, sendVideo, readDroppedFile, readClipboardFiles, saveMediaToTemp, serveMedia, saveMediaWithDialog, saveMediaToPhotos, getPlatform, openMediaExternally, getCacheStats, clearMediaCache, setCacheSizeLimit, getEventCacheSize, clearEventCache, getUrlPreview } from "./media.js";
export type { CacheStats, UrlPreview } from "./media.js";

// ─── Notifications ────────────────────────────────────────────────────────────
export {
  getNotificationConfig,
  setNotificationConfig,
  muteRoomIpc,
  unmuteRoomIpc,
  testNotification,
  initNotificationChannels,
  clearRoomNotificationsIpc,
  takePendingNotificationAction,
  getPushStatus,
  setPushEnabled,
  selectPushDistributor,
  getAccountMute,
  setAccountMute,
} from "./notifications.js";
export type {
  NotificationConfig,
  PushStatus,
  PlatformTransport,
  PendingNotificationAction,
} from "./notifications.js";

// ─── Crypto ───────────────────────────────────────────────────────────────────
export {
  getVerificationStatus,
  getCrossSigningStatus,
  bootstrapCrossSigning,
  resetCrossSigning,
  getKeyBackupStatus,
  getUserDevices,
  startSasVerification,
  acceptVerificationRequest,
  acceptSasVerification,
  confirmSasVerification,
  cancelSasVerification,
  getSasInfo,
  getVerificationState,
  pendingVerificationRequests,
  verificationPromptTarget,
  logVerificationPromptChoice,
} from "./crypto.js";

// ─── Spaces ───────────────────────────────────────────────────────────────────
export {
  getSpaceHierarchy,
  getSpaceChildren,
  reorderSpaceChildren,
  addSpaceChild,
  getSpaceRooms,
  getSubSpaces,
  getUserSpaces,
} from "./spaces.js";

// ─── Threads ──────────────────────────────────────────────────────────────────
export { getThreadRoots, getThreadTimeline, sendThreadReplyIpc } from "./threads.js";

// ─── GIF ──────────────────────────────────────────────────────────────────────
export { searchGifs, sendGif } from "./gif.js";
export type { GifProvider } from "./gif.js";

// ─── Room Settings ────────────────────────────────────────────────────────────
export {
  getPowerLevels,
  setPowerLevels,
  setRoomName,
  setRoomTopic,
  setRoomJoinRule,
  setRoomHistoryVisibility,
  setRoomDirect,
  getRoomStateEvents,
  getRawEvent,
} from "./room_settings.js";

// ─── Config ───────────────────────────────────────────────────────────────────
export { loadTheme, listCustomThemes, importCustomTheme, customThemesDir, parseQuarkrc } from "./config.js";
export type { CustomThemeEntry, ImportThemeOutcome } from "./config.js";
export { getAppConfig, setAppConfig, DEFAULT_APP_CONFIG } from "./app_config.js";
export type { AppConfig, GeneralConfig, SyncConfig, MediaConfig, GifConfig, GifRating, EmojiConfig, CacheConfig, UpdaterConfig, UserColorsConfig } from "./app_config.js";
export { setUserColorOverride, getOwnUserColor, setOwnUserColor, requestUserColors, listenUserColors, EVENT_USER_COLOR } from "./user_colors.js";
export type { OwnUserColor, UserColorUpdate } from "./user_colors.js";

// ─── Devices / Sessions ───────────────────────────────────────────────────────
export { listSessions, renameDevice, deleteDevices } from "./devices.js";

// ─── Updates ──────────────────────────────────────────────────────────────────
export { updateCheck, updateInstall, updateSupported } from "./updater.js";
export type { UpdateChannel, UpdateInfo, UpdateProgress } from "./updater.js";
