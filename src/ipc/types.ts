// Shared IPC type definitions — mirror the serde-serialized Rust structs.
// Keep field names in snake_case to match Tauri's default serialization.

// ─── Auth ─────────────────────────────────────────────────────────────────────

export interface SessionInfo {
  user_id: string;
  device_id: string;
  access_token: string;
  homeserver_url: string;
}

/** Own user profile — matches matrix::client::OwnProfile */
export interface OwnProfile {
  user_id: string;
  display_name: string | null;
  avatar_url: string | null;
}

// ─── Rooms ────────────────────────────────────────────────────────────────────

/** Serializable room info — matches matrix::rooms::RoomInfo */
export interface RoomInfo {
  room_id: string;
  name: string | null;
  topic: string | null;
  avatar_url: string | null;
  unread_count: number;
  notification_count: number;
  is_direct: boolean;
  is_encrypted: boolean;
  member_count: number;
  /** Timestamp (ms since Unix epoch) of the most recent event. Used for recency sorting. */
  last_activity_ts?: number | null;
  /**
   * Whether the account's push rules mute this room. Server-side state, so it
   * reflects mutes set from other clients — this, not the local `mute_rooms`
   * list, is what the UI should display. Optional so a stale cached payload
   * from an older backend still parses.
   */
  muted?: boolean;
  /**
   * The room's `m.tag` names (`m.favourite`, `m.lowpriority`, `u.*`, …),
   * sorted. Optional so a payload from an older backend still parses.
   */
  tags?: string[];
}

/** Options for creating a room — matches matrix::rooms::CreateRoomOptions */
export interface CreateRoomOptions {
  name?: string | null;
  topic?: string | null;
  /** A bare localpart (`dev`) or a full alias (`#dev:server`). */
  alias?: string | null;
  is_public: boolean;
  is_direct: boolean;
  invite: string[];
  enable_encryption: boolean;
  /** Create a space rather than a room. */
  is_space?: boolean;
  /**
   * The space this room is created in — recorded as the new room's
   * `m.space.parent`. Listing it in the space is the separate `addSpaceChild`.
   */
  parent_space_id?: string | null;
  /** With a parent space and not public: members of that space may join. */
  space_members_can_join?: boolean;
}

/** A pending room invite — matches matrix::invites::InviteInfo. */
export interface InviteInfo {
  room_id: string;
  /** Computed room name, or null when the stripped state gives none. */
  name: string | null;
  topic: string | null;
  avatar_url: string | null;
  canonical_alias: string | null;
  inviter_id: string | null;
  inviter_name: string | null;
  is_direct: boolean;
  is_space: boolean;
  is_encrypted: boolean;
}

// ─── Members ──────────────────────────────────────────────────────────────────

/** Power level categories */
export type MemberPowerLevel = "admin" | "mod" | "member";

/** A single room member — matches matrix::rooms::RoomMember */
export interface RoomMember {
  user_id: string;
  display_name: string | null;
  avatar_url: string | null;
  power_level: MemberPowerLevel;
  presence: "online" | "unavailable" | "offline" | null;
}

/** A single user's latest public read position — matches Rust `ReadReceiptInfo`. */
export interface ReadReceiptInfo {
  user_id: string;
  event_id: string;
  /** When the receipt was sent (ms since epoch), if known. */
  ts: number | null;
}

// ─── Timeline ─────────────────────────────────────────────────────────────────

/** A page of timeline events with a cursor for loading older messages. */
export interface TimelinePage {
  events: TimelineEvent[];
  /** Token to pass as `before` to fetch the previous (older) page. Null at the start of history. */
  prev_batch: string | null;
}

/** A page served from the event cache (cache-backed live path) — matches matrix::timeline::CachedTimelinePage */
export interface CachedTimelinePage {
  events: TimelineEvent[];
  /** True once back-pagination has reached the start of the room's history. */
  reached_start: boolean;
}

/** Events surrounding a specific event — matches matrix::timeline::EventContextPage */
export interface EventContextPage {
  events: TimelineEvent[];
  target_event_id: string;
  /** Token for paginating to older messages from this context window. */
  prev_batch: string | null;
  /** Token for paginating to newer messages. Null when at the live end. */
  next_batch: string | null;
}

/** A page of newer events from forward pagination — matches matrix::timeline::TimelineForwardPage */
export interface TimelineForwardPage {
  events: TimelineEvent[];
  /** Token to pass as `after` to fetch the next (newer) page. Null at the live tail. */
  next_batch: string | null;
}

/** Serializable timeline event — matches matrix::timeline::TimelineEvent */
/**
 * Where a message is going: the thread it belongs to and the event it replies
 * to. Mirrors the backend's `matrix::relations::SendTarget`, which turns the
 * pair into one `m.relates_to` — a threaded reply is a thread relation carrying
 * the replied-to event, not a reply beside it.
 */
export interface MessageTarget {
  /** Event this replies to, if a reply is armed. */
  replyToEventId?: string;
  /** Root of the thread this belongs to, if a thread is open (#78). */
  threadRootEventId?: string;
}

/**
 * What an attachment send returns — matches `timeline::SentMessage`. `echo` is
 * the sent event as its sync echo will carry it, painted straight away (#112);
 * null only if the backend could not build it, in which case sync still will.
 */
export interface SentMessage {
  event_id: string;
  echo: TimelineEvent | null;
}

export interface TimelineEvent {
  event_id: string;
  sender: string;
  body: string;
  formatted_body: string | null;
  timestamp: number;
  msg_type: string;
  is_edit: boolean;
  relates_to_event_id: string | null;
  in_reply_to: string | null;
  thread_root: string | null;
  /** On a thread root: its reply count from the server's bundled `m.thread`
   *  summary, as of when the event was fetched. Absent when the server sent
   *  none — an event that came in by sync before it had replies, say. */
  thread_reply_count?: number | null;
  /** With `thread_reply_count`: when the newest reply it includes was sent. A
   *  loaded reply sent after that is not in the count. */
  thread_latest_reply_ts?: number | null;
  media_url: string | null;
  media_mimetype: string | null;
  media_width: number | null;
  media_height: number | null;
  /** Media caption (MSC2530) for image messages; absent when the body is just a filename. */
  caption?: string | null;
  /**
   * The caption's HTML form, when it has one — where inline custom emoji live.
   * Rendered rather than the plain caption when present, or `:shortcode:` is
   * what the reader sees (#84).
   */
  caption_formatted?: string | null;
  /**
   * The uploaded file's own name; absent when the sender's client set none.
   *
   * The counterpart to `caption`: on a captioned upload `body` holds the caption
   * and this holds the filename, so the UI has a name to label a download with
   * and something other than the caption to hand a screen reader.
   */
  filename?: string | null;
  /** JSON-serialized EncryptedFile for E2EE media; absent for plain media. */
  media_encryption_info?: string | null;
  /** mxc:// URL for the video thumbnail image (from VideoInfo.thumbnail_source). */
  media_thumbnail_url?: string | null;
  /** JSON-serialized EncryptedFile for E2EE video thumbnails. */
  media_thumbnail_encryption_info?: string | null;
  /** On an event that could not be decrypted (`msg_type` is `m.room.encrypted`):
   *  the event as it was received. Pass to `decryptEvents` to try again. */
  encrypted_source?: string | null;
  reactions?: ReactionGroup[];
  /** Frontend-only: set by _applyEdits when this original event has been replaced by at least one edit. */
  was_edited?: boolean;
  /** Frontend-only: the body before any edits were applied (set by _applyEdits). */
  original_body?: string;
}

/** What an event that could not be decrypted turned out to be. */
export interface DecryptedEvent {
  event_id: string;
  /** Null when it is not a message Quark draws (a poll, a call, …). */
  event: TimelineEvent | null;
}

// ─── Search ───────────────────────────────────────────────────────────────────

/** A single message search result, normalized across all search tiers. */
export interface SearchResult {
  eventId: string;
  sender: string;
  /** ms since the UNIX epoch */
  timestamp: number;
  body: string;
}

/** Summary returned by the streaming server-side search command. */
export interface SearchSummary {
  scanned: number;
  matched: number;
  reached_start: boolean;
  canceled: boolean;
}

// ─── URL Preview ──────────────────────────────────────────────────────────────

/** OpenGraph-like metadata returned by get_url_preview — matches commands::UrlPreview */
export interface UrlPreview {
  title: string | null;
  description: string | null;
  /** mxc:// URL for the preview image */
  image_url: string | null;
  site_name: string | null;
}

// ─── Reactions ────────────────────────────────────────────────────────────────

/** Aggregated reaction group — matches matrix::reactions::ReactionGroup */
export interface ReactionGroup {
  key: string;
  count: number;
  senders: string[];
  /** Serialized as "own" by the Rust backend (serde rename). */
  own: boolean;
  own_event_id: string | null;
}

// ─── Emoji ────────────────────────────────────────────────────────────────────

/** A single emoji entry — matches matrix::emoji::EmojiEntry */
export interface EmojiEntry {
  shortcode: string;
  url: string;
  body: string | null;
  /** Usage tags: ["emoticon"], ["sticker"], or both */
  usage: string[];
}

/** An emoji/sticker pack — matches matrix::emoji::EmojiPack */
export interface EmojiPack {
  pack_id: string;
  display_name: string | null;
  avatar_url: string | null;
  /** "room" | "user" */
  source: string;
  room_id: string | null;
  emojis: EmojiEntry[];
  /** The pack's state key, for a room or space pack. */
  state_key?: string | null;
  /** Listed in the user's favorites (im.ponies.emote_rooms). */
  favorited?: boolean;
  /**
   * Why the pack is offered here (#12). Packs arrive in the order a shortcode
   * resolves — room, space, user, favorite — so the first pack holding a
   * shortcode wins it.
   */
  scope?: "room" | "space" | "user" | "favorite";
}

// ─── Pack management (#12) — matches matrix::packs ───────────────────────────

export type PackUsage = "emoticon" | "sticker";

/** Where a pack lives. A space is a room, so space packs are `room` too. */
export type PackLocation = { kind: "user" } | { kind: "room"; room_id: string; state_key: string };

export interface EditableImage {
  shortcode: string;
  url: string;
  body: string | null;
  /** The image's own usage; null inherits the pack's. */
  usage: PackUsage[] | null;
}

export interface EditablePack {
  room_id: string | null;
  state_key: string | null;
  display_name: string | null;
  avatar_url: string | null;
  /** The pack's own usage; null means both. */
  usage: PackUsage[] | null;
  /** Sorted by shortcode. */
  images: EditableImage[];
  favorited: boolean;
  /** Not editable here (set for the legacy images shown apart). */
  read_only: boolean;
  /**
   * The personal pack only: images in the non-standard `{ packs: {…} }` form,
   * shown read-only and never written (edits go to the standard pack).
   */
  legacy_images?: EditableImage[];
}

export interface RoomPacks {
  can_edit: boolean;
  packs: EditablePack[];
}

export interface FavoritePack {
  room_id: string;
  state_key: string;
  room_name: string | null;
  joined: boolean;
  display_name: string | null;
  avatar_url: string | null;
  image_count: number;
}

/** An uploaded image to add to a pack. */
export interface NewPackImage {
  url: string;
  body: string | null;
  info: { w?: number; h?: number; mimetype: string; size: number } | null;
  /** The shortcode is derived from it. */
  filename: string;
}

/** Pack metadata changes: an omitted field is untouched, an empty one removed. */
export interface MetaPatch {
  display_name?: string;
  avatar_url?: string;
  usage?: PackUsage[];
}

export interface AddImagesResult {
  pack: EditablePack;
  /** The shortcode each image got, in the order given. */
  added: string[];
}

// ─── Media ────────────────────────────────────────────────────────────────────

/** Result of a media download — matches matrix::media::MediaDownload */
export interface MediaDownload {
  data_base64: string;
  mime_type: string;
  filename: string | null;
}

/** Files a file manager copied to the OS clipboard — matches clipboard_files::ClipboardFiles */
export interface ClipboardFiles {
  files: MediaDownload[];
  /** One readable reason per listed entry that could not be read. */
  errors: string[];
}

// ─── Devices / Sessions ───────────────────────────────────────────────────────

/** A user session/device with merged trust status — matches matrix::devices::SessionInfo */
export interface DeviceSessionInfo {
  device_id: string;
  display_name: string | null;
  last_seen_ts: number | null;
  last_seen_ip: string | null;
  is_current: boolean;
  is_verified: boolean;
  is_cross_signed: boolean;
  trust_level: string;
}

// ─── Crypto ───────────────────────────────────────────────────────────────────

/** Verification status for a device — matches matrix::crypto::VerificationStatus */
export interface VerificationStatus {
  user_id: string;
  device_id: string;
  /** Human-readable device name (set at login), or null if none was set. */
  display_name: string | null;
  is_verified: boolean;
  is_cross_signed: boolean;
  trust_level: string;
}

/**
 * Cross-signing key status — matches matrix::crypto::CrossSigningInfo.
 * `is_complete` is true when all three keys (master, self-signing, user-signing)
 * are present locally.
 */
export interface CrossSigningInfo {
  has_master: boolean;
  has_self_signing: boolean;
  has_user_signing: boolean;
  is_complete: boolean;
}

/**
 * Key backup status — matches matrix::crypto::KeyBackupStatus.
 */
export interface KeyBackupStatus {
  enabled: boolean;
  exists_on_server: boolean;
}

/**
 * SAS emoji verification info — matches matrix::verification::SasInfo.
 * `emoji` is a list of [symbol, description] pairs (up to 7).
 * Legacy polling API; the UI is driven by `VerificationUpdate` events.
 */
export interface SasInfo {
  flow_id: string;
  other_user_id: string;
  other_device_id: string;
  /** Each element is [emoji_symbol, description], e.g. ["🐶", "Dog"] */
  emoji: [string, string][];
  /** Three-digit decimal alternative to emoji, or null */
  decimals: [number, number, number] | null;
}

/**
 * Where a verification flow is — matches matrix::verification::Phase. Ordered:
 * a flow only moves forward; `done` and `cancelled` are terminal.
 */
export type VerificationPhase =
  | "requested"      // request sent/received, not yet accepted
  | "ready"          // accepted, SAS not started yet
  | "started"        // SAS start sent or received
  | "accepted"       // SAS start accepted, keys being exchanged
  | "keys_exchanged" // emoji available — user compares
  | "confirmed"      // we confirmed; waiting for the other side
  | "done"
  | "cancelled";

/**
 * One snapshot of a verification flow — matches
 * matrix::verification::VerificationUpdate. Pushed on
 * `quark://verification/state` and returned by `get_verification_state`.
 */
export interface VerificationUpdate {
  flow_id: string;
  /** The other party (our own user ID for self-verification). */
  user_id: string;
  other_device_id: string | null;
  /** true: we sent the request (initiator); false: we received it. */
  we_started: boolean;
  phase: VerificationPhase;
  /** [symbol, description] × 7 once keys are exchanged, else empty. */
  emoji: [string, string][];
  decimals: [number, number, number] | null;
  /** e.g. "m.user", "m.timeout", "m.mismatched_sas", "tel.quark.unknown_device". */
  cancel_code: string | null;
  cancel_reason: string | null;
  cancelled_by_us: boolean | null;
}

/**
 * An incoming, still-answerable verification request — matches
 * events::SyncVerificationRequest (`quark://sync/verification_request`).
 */
export interface IncomingVerificationRequest {
  user_id: string;
  device_id: string;
  device_name?: string | null;
  flow_id: string;
}

// ─── Spaces ───────────────────────────────────────────────────────────────────

/** A child room/space — matches matrix::spaces::SpaceChild */
export interface SpaceChild {
  room_id: string;
  name: string | null;
  topic: string | null;
  avatar_url: string | null;
  is_space: boolean;
  member_count: number | null;
  order: string | null;
  canonical_alias: string | null;
}

// ─── Threads ──────────────────────────────────────────────────────────────────

/** A thread root message — matches matrix::threads::ThreadRoot */
/** A thread as loaded for the panel: the root (when it could be read), then
 *  its replies oldest first. `complete` is false when not all of it could be
 *  read, and the replies are then the newest ones. */
export interface ThreadTimeline {
  events: TimelineEvent[];
  complete: boolean;
}

export interface ThreadRoot {
  event_id: string;
  sender: string;
  body: string;
  timestamp: number;
  reply_count: number;
  latest_reply_timestamp: number | null;
}

// ─── GIF ──────────────────────────────────────────────────────────────────────

/** A GIF result — matches gif::GifResult */
export interface GifResult {
  id: string;
  title: string;
  url: string;
  preview_url: string;
  width: number;
  height: number;
}

// ─── Pinned Messages ──────────────────────────────────────────────────────────

/** A pinned event — matches matrix::rooms::PinnedEventInfo */
export interface PinnedEventInfo {
  event_id: string;
  sender: string;
  body: string;
  formatted_body: string | null;
  timestamp: number;
  /** True when the pinned event couldn't be decrypted; `body` holds the
   *  "🔒 unable to decrypt" placeholder and the row is dimmed. */
  encrypted: boolean;
}

// ─── Home view ────────────────────────────────────────────────────────────────

/** Per-DM payload for the Home view — matches matrix::rooms::HomeDmInfo */
export interface HomeDmInfo {
  room_id: string;
  name: string | null;
  /** The DM partner's user ID (from m.direct), when known. */
  dm_user_id: string | null;
  /** Partner avatar (preferred) or room avatar, as an mxc:// URL. */
  avatar_url: string | null;
  last_activity_ts: number | null;
  last_sender: string | null;
  /** Single-line plain-text snippet; null for UTD events. */
  last_body: string | null;
  last_msg_type: string | null;
  last_is_utd: boolean;
  unread_count: number;
}

// ─── Room Directory ───────────────────────────────────────────────────────────

/** A public room from the room directory — matches matrix::rooms::PublicRoomInfo */
export interface PublicRoomInfo {
  room_id: string;
  name: string | null;
  topic: string | null;
  alias: string | null;
  avatar_url: string | null;
  member_count: number | null;
}

// ─── Room Settings ────────────────────────────────────────────────────────────

/** Power levels for a room — matches matrix::rooms::PowerLevels */
export interface PowerLevels {
  ban: number;
  kick: number;
  invite: number;
  redact: number;
  state_default: number;
  events_default: number;
  users_default: number;
  /** event type string → required power level */
  events: Record<string, number>;
  /** user_id → power level override */
  users: Record<string, number>;
}

// ─── Debug Viewer ─────────────────────────────────────────────────────────────

/** A single raw state event — matches matrix::rooms::RawStateEvent */
export interface RawStateEvent {
  event_type: string;
  state_key: string;
  sender: string;
  content_json: string;
  event_id: string | null;
  origin_server_ts: number | null;
}

// ─── Config ───────────────────────────────────────────────────────────────────

/**
 * A parsed key mapping — matches config::quarkrc::Mapping.
 * map_type is serialized as lowercase via serde rename_all.
 */
export interface Mapping {
  map_type: MapType;
  noremap: boolean;
  key: string;
  action: string;
}

export type MapType =
  | "normal"
  | "insert"
  | "timeline"
  | "roomlist"
  | "picker"
  | "command"
  | "visual";

export interface Unmap {
  map_type: MapType;
  key: string;
}

export type OptionValue =
  | boolean
  | number
  | string;

export interface SetOption {
  name: string;
  value: OptionValue;
}

export interface LetBinding {
  name: string;
  value: string;
}

export interface SourceDirective {
  path: string;
}

export interface ColorschemeDiretive {
  name: string;
}

/** A parsed directive line — matches config::quarkrc::RcDirective (tagged union) */
export type RcDirective =
  | { type: "map"; map_type: MapType; noremap: boolean; key: string; action: string }
  | { type: "unmap"; map_type: MapType; key: string }
  | { type: "set"; name: string; value: OptionValue }
  | { type: "let"; name: string; value: string }
  | { type: "source"; path: string }
  | { type: "colorscheme"; name: string }
  | { type: "comment"; content: string };

export interface ParseError {
  line_number: number;
  line: string;
  message: string;
}

/** Parsed quarkrc file — matches config::quarkrc::ParsedRc */
export interface ParsedRc {
  directives: RcDirective[];
  errors: ParseError[];
}
