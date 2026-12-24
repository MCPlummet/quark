// Message timeline

import { createReactionBar, updateReactionBar, type ReactionGroup, type ReactionHoverDetail } from "./Reactions.js";
import { attachLongPress } from "../app/long_press.js";
import { invoke } from "../ipc/invoke.js";
import type { SearchResult } from "../ipc/types.js";
import { appendCaption, buildFileAffordance, renderMessageText } from "./message_body.js";
import { isAnimatedUrl } from "../app/animated_urls.js";
import { hashColor } from "./avatarColors.js";
import { paintUserColor } from "../app/user_colors.js";
import { isMobile } from "../app/mobile.js";
import { withoutCode } from "../app/markdown.js";
import { mountOverlay } from "./overlay.js";
import { ReceiptIndex, readersSignature, type Reader } from "./receipt_placement.js";
import { UserListCard, buildUserAvatar, type UserResolvers } from "./UserListCard.js";

// ── Blob URL management ───────────────────────────────────────────────────────
// Blob URLs are more memory-efficient than data: URIs — the binary data is held
// as typed arrays rather than being embedded inline in the DOM as a base64 string.

const _activeBlobUrls = new Set<string>();

/**
 * Convert a base64+mime media download to a blob object URL.
 * Registers the URL for cleanup when the timeline is re-rendered.
 */
function createBlobUrl(data_base64: string, mime_type: string): string {
  const binary = atob(data_base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const blob = new Blob([bytes], { type: mime_type });
  const url = URL.createObjectURL(blob);
  _activeBlobUrls.add(url);
  return url;
}

/** Revoke all tracked blob URLs and clear the registry. */
function revokeActiveBlobUrls(): void {
  for (const url of _activeBlobUrls) URL.revokeObjectURL(url);
  _activeBlobUrls.clear();
}

/** Remove part of the list from the DOM, along with the blob URLs it showed. */
function dropElement(el: Element): void {
  for (const img of el.querySelectorAll<HTMLImageElement>('img[src^="blob:"]')) {
    if (_activeBlobUrls.delete(img.src)) URL.revokeObjectURL(img.src);
  }
  el.remove();
}

/** A message menu asked for, on the timeline or in a thread panel. */
export interface MessageMenuRequest {
  eventId: string;
  x: number;
  y: number;
  /** Text highlighted inside the message, for the selection rows; "" when none is. */
  selection: string;
  /**
   * What was right-clicked, for rows about the thing under the pointer (a
   * link). Null when the menu came from a button or a long press. The view only
   * reports it; what it means is the menu builder's business (keyboard.ts).
   */
  target: EventTarget | null;
}

/**
 * The document selection, but only when it actually lies inside `el` — a
 * highlight left over in some other message must not put a "selection" group
 * in this message's context menu.
 */
export function selectionWithin(el: HTMLElement | null): string {
  if (!el) return "";
  const sel = window.getSelection?.();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return "";
  if (!el.contains(sel.getRangeAt(0).commonAncestorContainer)) return "";
  return sel.toString();
}

// ── URL linkification ─────────────────────────────────────────────────────────
//
// Both the plain-text linkifier (`appendLinkifiedText`) and the
// `formatted_body` HTML path (`decorateMessageLinks`) live in app/links.ts so
// markdown links and bare URLs render identically, and so activation is
// handled once by the global link guard installed there.

// ── URL preview cards ─────────────────────────────────────────────────────────

/** In-memory cache: url → preview data (null = fetched but no preview available) */
const _urlPreviewCache = new Map<string, { title: string | null; description: string | null; imageUrl: string | null; siteName: string | null } | null>();

/** Longest body whose code is skipped when finding its preview URL (see buildMessageElement). */
const PREVIEW_PARSE_MAX = 8192;

/**
 * Extracts the first http/https URL from a text string.
 * Returns null if none found.
 */
function extractFirstUrl(text: string): string | null {
  const re = /https?:\/\/[^\s<>"')\]]+/g;
  const m = re.exec(text);
  if (!m) return null;
  return m[0].replace(/[.,;:!?]+$/, "");
}

/**
 * Builds a URL preview card element. The image (if present) is loaded async.
 */
function buildUrlPreviewCard(preview: { title: string | null; description: string | null; imageUrl: string | null; siteName: string | null }): HTMLElement {
  const card = document.createElement("div");
  card.className = "message__url-preview";

  if (preview.imageUrl) {
    const imgWrap = document.createElement("div");
    imgWrap.className = "message__url-preview-img-wrap";
    const img = document.createElement("img");
    img.className = "message__url-preview-img";
    img.alt = "";
    img.setAttribute("aria-hidden", "true");
    img.addEventListener("error", () => { imgWrap.style.display = "none"; });
    imgWrap.appendChild(img);
    card.appendChild(imgWrap);

    if (preview.imageUrl.startsWith("mxc://")) {
      // Matrix-proxied image — download via IPC and convert to data URL
      void invoke<{ data_base64: string; mime_type: string }>("download_media", {
        mxcUrl: preview.imageUrl,
        thumbnail: true,
        thumbnailWidth: 80,
        thumbnailHeight: 80,
        encryptionInfo: null,
      }).then((dl) => {
        img.src = createBlobUrl(dl.data_base64, dl.mime_type);
      }).catch(() => { imgWrap.style.display = "none"; });
    } else {
      // Plain https:// URL from direct-fetch fallback — set directly; CSP is null
      img.src = preview.imageUrl;
    }
  }

  const meta = document.createElement("div");
  meta.className = "message__url-preview-meta";

  if (preview.siteName) {
    const site = document.createElement("div");
    site.className = "message__url-preview-site";
    site.textContent = preview.siteName;
    meta.appendChild(site);
  }

  if (preview.title) {
    const title = document.createElement("div");
    title.className = "message__url-preview-title";
    title.textContent = preview.title;
    meta.appendChild(title);
  }

  if (preview.description) {
    const desc = document.createElement("div");
    desc.className = "message__url-preview-desc";
    desc.textContent = preview.description;
    meta.appendChild(desc);
  }

  card.appendChild(meta);
  return card;
}

/**
 * Append a URL preview card to a message container. No scrollTop compensation is
 * needed: the timeline is `flex-direction: column-reverse` (bottom-anchored), so
 * the browser keeps the viewport stationary when a card grows content above the
 * fold — same mechanism that makes prepended history not jump.
 */
function appendCardAboveViewportSafe(card: HTMLElement, container: HTMLElement): void {
  container.appendChild(card);
}

/**
 * Asynchronously fetch a URL preview and append the card to `container`.
 * Uses the module-level cache to avoid duplicate fetches.
 */
function attachUrlPreview(url: string, container: HTMLElement): void {
  if (_urlPreviewCache.has(url)) {
    const cached = _urlPreviewCache.get(url)!;
    if (cached !== null) appendCardAboveViewportSafe(buildUrlPreviewCard(cached), container);
    return;
  }
  void invoke<{ title: string | null; description: string | null; image_url: string | null; site_name: string | null } | null>("get_url_preview", { url })
    .then((preview) => {
      if (!preview) {
        _urlPreviewCache.set(url, null);
        return;
      }
      const data = { title: preview.title, description: preview.description, imageUrl: preview.image_url, siteName: preview.site_name };
      _urlPreviewCache.set(url, data);
      appendCardAboveViewportSafe(buildUrlPreviewCard(data), container);
    })
    .catch((err) => {
      console.warn("[url-preview] failed for", url, err);
      _urlPreviewCache.set(url, null);
    });
}

// ── Avatar generation ─────────────────────────────────────────────────────────

function senderColor(sender: string): string {
  return hashColor(sender);
}

function buildFallbackAvatar(sender: string): HTMLElement {
  const color = senderColor(sender);
  // A display name can be just "@", which leaves nothing after the sigil.
  const initial = (sender.replace(/^@/, "")[0] ?? "@").toUpperCase();
  const el = document.createElement("span");
  el.className = "message-group__avatar-fallback";
  el.textContent = initial;
  // Drawn by CSS from this, so a sender's user color can take its place.
  el.style.setProperty("--hash-color", color);
  el.setAttribute("aria-hidden", "true");
  return el;
}

function buildAvatarElement(sender: string, avatarUrl?: string): HTMLElement {
  if (avatarUrl) {
    const img = document.createElement("img");
    img.className = "message-group__avatar";
    img.src = avatarUrl;
    img.alt = "";
    img.setAttribute("aria-hidden", "true");
    if (isAnimatedUrl(avatarUrl)) img.dataset.gif = "1";
    img.onerror = () => img.replaceWith(buildFallbackAvatar(sender));
    return img;
  }
  return buildFallbackAvatar(sender);
}

export interface ReplyPreviewData {
  /** Matrix event ID of the message being replied to */
  eventId: string;
  senderName: string;
  body: string;
  /**
   * Set while the original is outside the loaded window: `"loading"` until a
   * fetch resolves it, `"unavailable"` if that fetch found nothing to show
   * (redacted, not a message, or unreachable). Absent once resolved.
   */
  state?: "loading" | "unavailable";
}

export interface MessageData {
  id: string;
  senderName: string;
  /** Matrix user ID of the sender — used for avatar lookup; falls back to senderName */
  senderId?: string;
  /** URL for the sender's avatar image (mxc:// resolved to https://) */
  senderAvatarUrl?: string;
  /** If true the sender is the local user */
  isOwn?: boolean;
  /** ISO 8601 timestamp string */
  timestamp: string;
  /** Plain text body */
  body: string;
  /** Optional HTML body (rendered into innerHTML safely via a template) */
  htmlBody?: string;
  /** Message type: "text" | "image" | "video" | "sticker" | "file" | "system" */
  type?: "text" | "image" | "video" | "sticker" | "file" | "system";
  /** URL for image / sticker messages (mxc:// for video) */
  mediaUrl?: string;
  /** Alt text for image / sticker messages; filename for video */
  mediaAlt?: string;
  /** Natural pixel dimensions of the image — used to reserve layout space before src loads */
  mediaWidth?: number;
  mediaHeight?: number;
  /** Media caption (MSC2530) shown beneath the media; absent when the body is just a filename. */
  caption?: string;
  /**
   * The caption's `formatted_body`, when it has one. Rendered in place of the
   * plain caption so an inline custom emoji is an image rather than a literal
   * `:shortcode:` (#84).
   */
  captionHtml?: string;
  /** MIME type for media messages (used for video canPlayType check) */
  mediaMimeType?: string;
  /** JSON-serialized EncryptedFile for E2EE video/audio; absent for plain media */
  mediaEncryptionInfo?: string;
  /** mxc:// URL of the video thumbnail image */
  mediaThumbnailUrl?: string;
  /** JSON-serialized EncryptedFile for E2EE video thumbnail */
  mediaThumbnailEncryptionInfo?: string;
  /** Reply preview */
  replyTo?: ReplyPreviewData;
  /** Reactions */
  reactions?: ReactionGroup[];
  /** If true, this message has thread replies — show a thread indicator */
  isThreadRoot?: boolean;
  /** Number of thread replies (shown in the indicator) */
  threadReplyCount?: number;
  /** The loaded replies `threadReplyCount` already includes, none of which is
   *  counted again when reported live (see `countThreadReply`). */
  threadReplyIds?: readonly string[];
  /** If true, this message has been edited at least once — show the (edited) marker. */
  wasEdited?: boolean;
  /** The original body before any edits were applied. */
  originalBody?: string;
}

function formatTimestamp(isoString: string): string {
  try {
    const date = new Date(isoString);
    const h = date.getHours().toString().padStart(2, "0");
    const m = date.getMinutes().toString().padStart(2, "0");
    return `${h}:${m}`;
  } catch {
    return "";
  }
}

/** Exact send time (HH:MM:SS) — shown in the hover action bar. */
function formatTimestampWithSeconds(isoString: string): string {
  try {
    const date = new Date(isoString);
    const h = date.getHours().toString().padStart(2, "0");
    const m = date.getMinutes().toString().padStart(2, "0");
    const s = date.getSeconds().toString().padStart(2, "0");
    return `${h}:${m}:${s}`;
  } catch {
    return "";
  }
}

/** Full localized date + time, for `title` tooltips on timestamps. */
function formatFullTimestamp(isoString: string): string {
  try {
    return new Date(isoString).toLocaleString();
  } catch {
    return isoString;
  }
}

const TIME_SEPARATOR_GAP_MS = 30 * 60 * 1000; // 30 minutes

interface TimeSeparator {
  type: "time-separator";
  timestamp: string;
}

function formatSeparatorLabel(isoString: string): string {
  try {
    const date = new Date(isoString);
    const now = new Date();
    const h = date.getHours();
    const m = date.getMinutes().toString().padStart(2, "0");
    const ampm = h >= 12 ? "PM" : "AM";
    const hour12 = ((h % 12) || 12).toString();
    const time = `${hour12}:${m} ${ampm}`;

    // Compare local calendar days, not elapsed milliseconds. `getDate() - 1`
    // rolls the month/year over for us and — unlike subtracting 86400000 from
    // midnight — lands on the previous local midnight even on a DST shift day
    // (which is 23 or 25 hours long).
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    const msgDay = new Date(date.getFullYear(), date.getMonth(), date.getDate());

    if (msgDay.getTime() === today.getTime()) return `Today at ${time}`;
    if (msgDay.getTime() === yesterday.getTime()) return `Yesterday at ${time}`;

    const weekday = date.toLocaleDateString(undefined, { weekday: "long" });
    const dateStr = date.toLocaleDateString(undefined, { month: "long", day: "numeric" });
    return `${weekday}, ${dateStr} at ${time}`;
  } catch {
    return "";
  }
}

function buildTimeSeparator(isoString: string): HTMLElement {
  const el = document.createElement("div");
  el.className = "time-separator";
  el.setAttribute("role", "separator");
  // Kept on the node so the label — which is relative to "now" — can be rebuilt
  // when the calendar day rolls over under a long-lived session (#40).
  el.dataset.timestamp = isoString;
  const label = formatSeparatorLabel(isoString);
  el.textContent = label;
  return el;
}

/**
 * Build a click-to-play affordance for video messages.
 * Dispatches `quark:open-video` when activated so actions.ts can decide
 * whether to play inline (GStreamer available) or open externally.
 * If `thumbnailMxcUrl` is provided the thumbnail is loaded async and shown.
 */
export function buildVideoAffordance(
  mxcUrl?: string,
  filename?: string,
  mimeType?: string,
  encryptionInfo?: string,
  thumbnailMxcUrl?: string,
  thumbnailEncryptionInfo?: string,
): HTMLElement {
  const el = document.createElement("div");
  el.className = "message__video-affordance";
  el.setAttribute("role", "button");
  el.setAttribute("tabindex", "0");
  el.title = "Click to play video";

  if (thumbnailMxcUrl) {
    const thumbWrap = document.createElement("div");
    thumbWrap.className = "message__video-affordance-thumb";
    const thumbImg = document.createElement("img");
    thumbImg.className = "message__video-affordance-thumb-img";
    thumbImg.alt = "";
    thumbImg.setAttribute("aria-hidden", "true");
    thumbWrap.appendChild(thumbImg);

    // Overlay play icon on thumbnail
    const overlay = document.createElement("span");
    overlay.className = "message__video-affordance-thumb-overlay";
    overlay.textContent = "▶";
    overlay.setAttribute("aria-hidden", "true");
    thumbWrap.appendChild(overlay);

    el.appendChild(thumbWrap);

    // Load thumbnail async
    void invoke<{ data_base64: string; mime_type: string }>("download_media", {
      mxcUrl: thumbnailMxcUrl,
      thumbnail: true,
      thumbnailWidth: 160,
      thumbnailHeight: 90,
      encryptionInfo: thumbnailEncryptionInfo ?? null,
    }).then((dl) => {
      thumbImg.src = createBlobUrl(dl.data_base64, dl.mime_type);
    }).catch(() => { /* thumbnail failed to load — affordance still works */ });
  } else {
    const icon = document.createElement("span");
    icon.className = "message__video-affordance-icon";
    icon.textContent = "▶";
    icon.setAttribute("aria-hidden", "true");
    el.appendChild(icon);
  }

  const label = document.createElement("span");
  label.className = "message__video-affordance-label";
  label.textContent = filename || "video";
  el.appendChild(label);

  const activate = () => {
    el.dispatchEvent(new CustomEvent("quark:open-video", {
      bubbles: true,
      detail: { mxcUrl, filename, mimeType, encryptionInfo },
    }));
  };
  el.addEventListener("click", activate);
  el.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); activate(); }
  });

  return el;
}

/** Placeholder text for a reply preview whose original isn't loaded yet. */
const REPLY_LOADING_TEXT = "loading original message…";
/** Text for a reply preview whose original could not be fetched. */
const REPLY_UNAVAILABLE_TEXT = "original message unavailable";

/**
 * Swap a message row's video affordance for an inline `<video>` playing `src`.
 * Shared by the timeline and the thread sheet (see `Timeline.showInlineVideo`).
 * Calls `onError` when there is no row or affordance, or when the media fails
 * to decode — the affordance is restored and the caller opens it externally.
 */
export function playVideoInline(
  msgEl: HTMLElement | null,
  src: string,
  onError?: (detail?: string) => void,
): void {
  if (!msgEl) { onError?.(); return; }
  const aff = msgEl.querySelector<HTMLElement>(".message__video-affordance");
  if (!aff) { onError?.(); return; }

  const video = document.createElement("video");
  video.className = "message__video";
  video.controls = true;
  video.autoplay = true;
  video.preload = "metadata";
  // Reuse the affordance's already-loaded thumbnail as the poster so there's
  // no black flash while metadata loads.
  const thumb = aff.querySelector<HTMLImageElement>(".message__video-affordance-thumb-img");
  if (thumb?.src) video.poster = thumb.src;
  video.src = src;

  // A decode/codec failure restores the affordance and lets the caller open
  // the file externally. (A rejected autoplay promise is NOT an error — the
  // controls stay and the user can press play — so we don't fall back on it.)
  video.addEventListener("error", () => {
    const e = video.error;
    const detail = `code=${e?.code ?? "?"} msg="${e?.message ?? ""}" net=${video.networkState} ready=${video.readyState}`;
    video.replaceWith(aff);
    onError?.(detail);
  }, { once: true });

  aff.replaceWith(video);
  video.play?.().catch(() => { /* autoplay blocked by platform policy; user can press play */ });
}

/** Show `senderName` on a built reply banner. A raw user ID displays as its
 *  local part and is kept whole in `data-reply-sender`, so the display name can
 *  replace it once known. */
function setReplySender(reply: HTMLElement, senderName: string): void {
  const isUserId = senderName.startsWith("@");
  const label = reply.querySelector(".reply-preview__sender");
  if (label) label.textContent = isUserId ? senderName.slice(1).split(":")[0] : senderName;
  if (isUserId) reply.dataset.replySender = senderName;
  else delete reply.dataset.replySender;
  const body = reply.querySelector(".reply-preview__body")?.textContent ?? "";
  reply.setAttribute("aria-label", `Reply to ${senderName}: ${body}`);
}

/**
 * Build the banner shown above a reply. Clicking it (or Enter/Space) bubbles
 * `quark:jump-to-message` up to the Timeline.
 *
 * A preview is rendered even when the original is not in the loaded window
 * (`state: "loading"` / `"unavailable"`) — the event ID alone is enough to jump
 * to it. Omitting the banner in that case is what made a reply to an older
 * message look like a plain message (#106).
 */
export function buildReplyPreview(replyTo: ReplyPreviewData): HTMLElement {
  const reply = document.createElement("div");
  reply.className = "reply-preview";
  if (replyTo.state) reply.classList.add(`reply-preview--${replyTo.state}`);
  reply.dataset.replyTo = replyTo.eventId;
  reply.setAttribute("role", "button");
  reply.setAttribute("tabindex", "0");
  const bodyText =
    replyTo.state === "loading" ? REPLY_LOADING_TEXT
    : replyTo.state === "unavailable" ? REPLY_UNAVAILABLE_TEXT
    : replyTo.body;
  reply.setAttribute("aria-label", `Reply: ${bodyText}`);
  reply.title = "Jump to original message";

  // Reply icon — clicking jumps to the original
  const icon = document.createElement("span");
  icon.className = "reply-preview__icon";
  icon.textContent = "↩";
  icon.setAttribute("aria-hidden", "true");
  reply.appendChild(icon);

  if (replyTo.senderName) {
    const sender = document.createElement("span");
    sender.className = "reply-preview__sender";
    reply.appendChild(sender);
  }

  const body = document.createElement("span");
  body.className = "reply-preview__body";
  body.textContent = bodyText;
  reply.appendChild(body);
  if (replyTo.senderName) setReplySender(reply, replyTo.senderName);

  // Click / Enter → bubble a jump event up to the Timeline element
  const jump = () => {
    reply.dispatchEvent(
      new CustomEvent("quark:jump-to-message", {
        bubbles: true,
        detail: { eventId: replyTo.eventId },
      })
    );
  };
  reply.addEventListener("click", jump);
  reply.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); jump(); }
  });
  return reply;
}

/**
 * Build the inner content of a single message (body, media, reactions) —
 * does NOT include the sender/timestamp header (that lives on the group).
 */
/** The "⌥ n replies" button on a thread root's row; opens its thread. */
function buildThreadIndicator(row: HTMLElement, rootId: string, count: number): HTMLButtonElement {
  const indicator = document.createElement("button");
  indicator.className = "message__thread-indicator";
  indicator.setAttribute("tabindex", "0");
  indicator.textContent = count > 0 ? `⌥ ${count} repl${count === 1 ? "y" : "ies"}` : "⌥ thread";
  indicator.title = "Open thread (t)";
  indicator.addEventListener("click", (e) => {
    e.stopPropagation();
    row.dispatchEvent(
      new CustomEvent("quark:open-thread", {
        bubbles: true,
        detail: { eventId: rootId },
      })
    );
  });
  return indicator;
}

function buildMessageElement(msg: MessageData): HTMLElement {
  const row = document.createElement("div");
  row.className = "message";
  row.setAttribute("role", "listitem");
  row.setAttribute("tabindex", "0");
  row.dataset.messageId = msg.id;

  if (msg.type === "system") {
    row.classList.add("message--system");
  }

  // ── Reply preview ──────────────────────────────────────────────────────
  if (msg.replyTo) row.appendChild(buildReplyPreview(msg.replyTo));

  // ── Header (sender + timestamp) — only for ungrouped/system messages ──
  if (msg.type !== "system") {
    const header = document.createElement("div");
    header.className = "message__header";

    const sender = document.createElement("span");
    sender.className = "message__sender" + (msg.isOwn ? " message__sender--own" : "");
    sender.textContent = `<${msg.senderName}>`;
    header.appendChild(sender);

    const ts = document.createElement("span");
    ts.className = "message__timestamp";
    ts.textContent = formatTimestamp(msg.timestamp);
    ts.setAttribute("title", formatFullTimestamp(msg.timestamp));
    header.appendChild(ts);

    row.appendChild(header);
  }

  // ── Body ───────────────────────────────────────────────────────────────
  const type = msg.type ?? "text";

  if (type === "image") {
    row.classList.add("message--image");
    const img = document.createElement("img");
    img.className = "message__image";
    img.src = msg.mediaUrl ?? "";
    img.alt = msg.mediaAlt ?? "image";
    // Setting width/height lets the browser reserve the correct layout space before
    // the image data loads, preventing a scroll jump when content is above the viewport.
    if (msg.mediaWidth && msg.mediaHeight) {
      img.width = msg.mediaWidth;
      img.height = msg.mediaHeight;
    } else {
      // No dimensions in the event (sender omitted info.w/h). Reserve a
      // placeholder box so the image isn't 0px tall before it decodes —
      // otherwise prepended history doesn't grow scrollHeight, the prepend's
      // scroll restore adds nothing, and the near-top prefetch re-fires on a
      // viewport that never moved. updateMessageMedia drops this class and
      // locks the real size once the bitmap loads.
      img.classList.add("message__image--unsized");
    }
    // Mark GIFs so the focus/blur handler can pause/resume animation
    if ((msg.mediaUrl ?? "").match(/\.gif($|\?)/i) || msg.mediaMimeType === "image/gif") {
      img.dataset.gif = "1";
    }
    row.appendChild(img);
    // Render the media caption (MSC2530) beneath the image, when present.
    appendCaption(row, "message__body", msg.caption, msg.captionHtml);
  } else if (type === "video") {
    row.classList.add("message--video");
    const aff = buildVideoAffordance(msg.mediaUrl, msg.mediaAlt, msg.mediaMimeType, msg.mediaEncryptionInfo, msg.mediaThumbnailUrl, msg.mediaThumbnailEncryptionInfo);
    row.appendChild(aff);
    // MSC2530 captions ride on any media type, not only images.
    appendCaption(row, "message__body", msg.caption, msg.captionHtml);
  } else if (type === "sticker") {
    const img = document.createElement("img");
    img.className = "message__sticker";
    img.src = msg.mediaUrl ?? "";
    if (msg.mediaWidth && msg.mediaHeight) {
      img.width = msg.mediaWidth;
      img.height = msg.mediaHeight;
    } else {
      img.classList.add("message__sticker--unsized");
    }
    img.alt = msg.mediaAlt ?? "sticker";
    row.appendChild(img);
  } else if (type === "file") {
    // mediaAlt, not body: on a captioned upload the body is the caption, which
    // would label the row — and name the saved file — with the caption instead
    // of the file. Falls back to the body for uploads that carry no filename,
    // where the body is the filename.
    const aff = buildFileAffordance(msg.mediaUrl, msg.mediaAlt ?? msg.body, msg.mediaMimeType, msg.mediaEncryptionInfo);
    row.appendChild(aff);
    appendCaption(row, "message__body", msg.caption, msg.captionHtml);
  } else {
    // Text / system
    const body = document.createElement("div");
    body.className = "message__body";

    renderMessageText(body, msg.body, msg.htmlBody);

    if (msg.wasEdited) {
      const marker = document.createElement("span");
      marker.className = "message__edited-marker";
      marker.textContent = " (edited)";
      marker.title = "Click to view edit history";
      body.appendChild(marker);
    }

    row.appendChild(body);

    // ── URL preview card ─────────────────────────────────────────────────
    // Only a URL in the prose earns a card — not one in a pasted config or a
    // `code span`, which is there to be read as code. Finding the code means
    // parsing the body, which this does for every message rendered, so only
    // when there is a URL to place, and only up to PREVIEW_PARSE_MAX: past
    // that, a body of 64 KB of newlines cost ~25 ms of parsing, 250 times a
    // render. A longer body is placed as before, code or not.
    const firstUrl = extractFirstUrl(msg.body);
    const previewUrl =
      firstUrl && msg.body.length <= PREVIEW_PARSE_MAX ? extractFirstUrl(withoutCode(msg.body)) : firstUrl;
    if (previewUrl) {
      attachUrlPreview(previewUrl, row);
    }
  }

  // ── Reactions ──────────────────────────────────────────────────────────
  if (msg.reactions && msg.reactions.length > 0) {
    row.appendChild(createReactionBar(msg.reactions));
  }

  // ── Thread indicator ───────────────────────────────────────────────────
  if (msg.isThreadRoot) row.appendChild(buildThreadIndicator(row, msg.id, msg.threadReplyCount ?? 0));

  // ── Hover action bar ───────────────────────────────────────────────────
  if (msg.type !== "system") {
    const actions = document.createElement("div");
    actions.className = "message__actions";
    actions.setAttribute("aria-hidden", "true");

    // Exact send time, revealed with the actions on hover
    const timeEl = document.createElement("span");
    timeEl.className = "message__actions-time";
    timeEl.textContent = formatTimestampWithSeconds(msg.timestamp);
    timeEl.title = formatFullTimestamp(msg.timestamp);
    actions.appendChild(timeEl);

    const reactBtn = document.createElement("button");
    reactBtn.className = "message__action-btn";
    reactBtn.textContent = "😀";
    reactBtn.title = "React (e)";
    reactBtn.setAttribute("tabindex", "-1");
    reactBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      row.dispatchEvent(
        new CustomEvent("quark:msg-react", {
          bubbles: true,
          detail: { eventId: msg.id },
        })
      );
    });

    const replyBtn = document.createElement("button");
    replyBtn.className = "message__action-btn";
    replyBtn.textContent = "↩";
    replyBtn.title = "Reply (r)";
    replyBtn.setAttribute("tabindex", "-1");
    replyBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      row.dispatchEvent(
        new CustomEvent("quark:msg-reply", {
          bubbles: true,
          detail: { eventId: msg.id },
        })
      );
    });

    const threadBtn = document.createElement("button");
    threadBtn.className = "message__action-btn";
    threadBtn.textContent = "⌥";
    threadBtn.title = "Reply in thread (t)";
    threadBtn.setAttribute("tabindex", "-1");
    threadBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      row.dispatchEvent(
        new CustomEvent("quark:open-thread", {
          bubbles: true,
          detail: { eventId: msg.id },
        })
      );
    });

    // The hover bar offers react/reply/thread while the context menu also has
    // copy, raw, edit and delete — so the same message exposed different
    // capabilities depending on how you reached it (#102). Rather than widen
    // the bar (and re-solve "which of these apply to this message"), the last
    // button opens the menu that already answers that.
    const moreBtn = document.createElement("button");
    moreBtn.className = "message__action-btn";
    moreBtn.textContent = "⋯";
    moreBtn.title = "More actions";
    moreBtn.setAttribute("aria-label", "More actions for this message");
    moreBtn.setAttribute("tabindex", "-1");
    moreBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      // Anchored to the button rather than the pointer: it is a click on a
      // known element, not a right-click at an arbitrary point.
      const r = moreBtn.getBoundingClientRect();
      row.dispatchEvent(
        new CustomEvent("quark:msg-menu", {
          bubbles: true,
          detail: { eventId: msg.id, x: r.left, y: r.bottom },
        }),
      );
    });

    actions.appendChild(reactBtn);
    actions.appendChild(replyBtn);
    actions.appendChild(threadBtn);
    actions.appendChild(moreBtn);
    row.appendChild(actions);
  }

  return row;
}

/**
 * Build a grouped wrapper for consecutive messages from the same sender.
 * CSS-bordered box with the sender label positioned as an inline legend
 * on the top border.
 */
function buildMessageGroup(msgs: MessageData[]): HTMLElement {
  const first = msgs[0];
  const group = document.createElement("div");
  group.className = "message-group";

  // ── Inline label (positioned on the top border via CSS) ────────────────
  const label = document.createElement("div");
  label.className = "message-group__header";

  const senderId = first.senderId ?? first.senderName;
  const sender = document.createElement("span");
  sender.className = "message-group__sender" + (first.isOwn ? " message-group__sender--own" : "");
  sender.textContent = first.senderName;
  sender.style.cursor = "pointer";
  sender.title = "View profile";
  sender.addEventListener("click", () => {
    sender.dispatchEvent(
      new CustomEvent("quark:open-profile", { bubbles: true, detail: { userId: senderId } })
    );
  });
  label.appendChild(sender);

  const ts = document.createElement("span");
  ts.className = "message-group__timestamp";
  stampGroup(ts, first.timestamp);
  label.appendChild(ts);

  group.appendChild(label);

  // ── Messages (body only, no per-message header) ────────────────────────
  for (const msg of msgs) {
    const el = buildMessageElement(msg);
    // Hide the per-message header since the group label covers it
    const msgHeader = el.querySelector(".message__header");
    if (msgHeader) (msgHeader as HTMLElement).style.display = "none";
    group.appendChild(el);
  }

  // ── Wrapper: avatar to the left, box to the right ─────────────────────
  const wrapper = document.createElement("div");
  wrapper.className = "message-group-wrapper";
  wrapper.dataset.sender = first.senderId ?? first.senderName;
  // A bare display name isn't a user ID, so there's no color to look up.
  if (first.senderId) paintUserColor(wrapper, first.senderId);

  // Wrap the avatar in a column that stretches to the full group height.
  // This gives position:sticky on the avatar a proper containing block —
  // the sticky zone spans the whole group, not just the 32px avatar height.
  const avatarCol = document.createElement("div");
  avatarCol.className = "message-group__avatar-col";
  const avatar = buildAvatarElement(first.senderName, first.senderAvatarUrl);
  avatar.title = "View profile";
  // Keep listener on the col so it still fires if the img is replaced by
  // the onerror fallback, but only fire when the click is on the avatar
  // element itself (not on the blank column space below it).
  avatarCol.addEventListener("click", (e) => {
    const t = e.target as HTMLElement;
    if (!t.classList.contains("message-group__avatar") &&
        !t.classList.contains("message-group__avatar-fallback")) return;
    avatarCol.dispatchEvent(
      new CustomEvent("quark:open-profile", { bubbles: true, detail: { userId: senderId } })
    );
  });
  avatarCol.appendChild(avatar);
  wrapper.appendChild(avatarCol);
  wrapper.appendChild(group);

  return wrapper;
}

/** Put the time of a group's first message on its label. */
function stampGroup(el: HTMLElement, isoString: string): void {
  el.textContent = formatTimestamp(isoString);
  el.setAttribute("title", formatFullTimestamp(isoString));
}

/** The message rows in one entry of the list: a group's, an ungrouped message
 *  itself, or none for a separator. */
function rowsIn(entry: Element): HTMLElement[] {
  if (entry instanceof HTMLElement && entry.dataset.messageId !== undefined) return [entry];
  return [...entry.querySelectorAll<HTMLElement>("[data-message-id]")];
}

/** Check whether a message can be grouped (non-system text-like message). */
function isGroupable(msg: MessageData): boolean {
  return msg.type !== "system";
}

/**
 * Group consecutive messages from the same sender into arrays.
 * System messages, sender changes, reply messages, and 30-minute time gaps
 * break the group. Time gaps also insert a TimeSeparator into the output.
 */
function groupMessages(msgs: MessageData[]): (MessageData | MessageData[] | TimeSeparator)[] {
  const result: (MessageData | MessageData[] | TimeSeparator)[] = [];
  let currentGroup: MessageData[] = [];
  let prevTimestamp = 0;

  const flushGroup = () => {
    if (currentGroup.length > 0) {
      result.push(currentGroup);
      currentGroup = [];
    }
  };

  for (const msg of msgs) {
    const ts = msg.timestamp ? new Date(msg.timestamp).getTime() : 0;
    const gap = ts - prevTimestamp;
    const bigGap = prevTimestamp > 0 && gap > TIME_SEPARATOR_GAP_MS;

    if (!isGroupable(msg)) {
      flushGroup();
      if (bigGap) result.push({ type: "time-separator", timestamp: msg.timestamp });
      result.push(msg);
    } else if (bigGap) {
      // Time gap — flush, insert separator, start new group
      flushGroup();
      result.push({ type: "time-separator", timestamp: msg.timestamp });
      currentGroup = [msg];
    } else if (
      currentGroup.length > 0 &&
      (currentGroup[0].senderId ?? currentGroup[0].senderName) === (msg.senderId ?? msg.senderName) &&
      !msg.replyTo // replies always start a fresh group
    ) {
      currentGroup.push(msg);
    } else {
      // Different sender or reply message — flush and start new group
      flushGroup();
      currentGroup = [msg];
    }

    if (ts > 0) prevTimestamp = ts;
  }

  flushGroup();
  return result;
}

export class Timeline {
  /** Maximum number of messages rendered into the DOM at once. The buffer
   *  (`_messages`) can hold more — windowing keeps DOM bounded. */
  private static readonly MAX_RENDERED = 250;
  /** How many messages to render or cull when extending/shrinking the window. */
  private static readonly RENDER_CHUNK = 50;
  /** A cull waits for this long without a scroll event… */
  private static readonly CULL_QUIET_MS = 120;
  /** …and then for this many frames without one. */
  private static readonly CULL_QUIET_FRAMES = 4;

  /** Non-scrolling wrapper; `getElement()` returns this. Holds the scroller
   *  (`_el`) plus the viewport-pinned overlays (loading indicator, jump button). */
  private _wrapEl: HTMLElement;
  /** The scroll container (`.timeline`). All scrollTop math operates on this. */
  private _el: HTMLElement;
  private _listEl: HTMLElement;
  private _loadingEl: HTMLElement;
  /** Floating skeleton overlay shown while a room loads; null when not active */
  private _skeletonEl: HTMLElement | null = null;
  /** Keeps the (position:fixed) skeleton aligned to the timeline as it resizes. */
  private _skeletonResizeObserver: ResizeObserver | null = null;
  /** Timestamp when the skeleton was last shown, used to enforce a minimum display time */
  private _skeletonShownAt = 0;
  /** Whether the user has scrolled up away from the bottom */
  private _scrolledUp = false;
  /** Full known buffer of messages for the current room, oldest first.
   *  Only a window — `_messages[_renderStart..._renderEnd]` — is in the DOM.
   *  Extending the rendered window from the buffer is cheap; reaching the
   *  buffer edges fires server-fetch callbacks. */
  private _messages: MessageData[] = [];
  /** Thread replies the roots' counts include, reply ID → root ID: those the
   *  counts were built with (`threadReplyIds`) and those counted since. */
  private _countedThreadReplies = new Map<string, string>();
  /** Inclusive start of the rendered window into `_messages`. */
  private _renderStart = 0;
  /** Exclusive end of the rendered window into `_messages`. */
  private _renderEnd = 0;
  /** Index of the currently selected (highlighted) message in `_messages`, or -1 for none */
  private _selectedIndex = -1;
  /** The last element appended via appendMessageHidden, pending reveal */
  private _lastHiddenEl: HTMLElement | null = null;
  private _onScrollTopCallback: (() => void) | null = null;
  private _onScrollBottomCallback: (() => void) | null = null;
  /** Fired when the user clicks inside the timeline area (used to update activePanel). */
  private _onFocusCallback: (() => void) | null = null;
  /** Fired when an image message is clicked — passes (src, alt). */
  private _onImageClickCallback: ((src: string, alt: string, eventId: string | undefined) => void) | null = null;
  /** Fired when a jump-to-message is requested but the message is not in the current view. */
  private _onJumpToMessageCallback: ((eventId: string) => void) | null = null;
  /** Fired for each reply whose original must be fetched to show its preview. */
  private _onUnresolvedReplyCallback: ((originalEventId: string) => void) | null = null;
  /** Fired when the "jump to latest" button is clicked. */
  private _onJumpToLatestCallback: (() => void) | null = null;
  /** The "jump to latest" button element. */
  private _jumpToLatestBtn!: HTMLButtonElement;
  /** True when the timeline is showing a context window, not the live end. */
  private _inContextView = false;
  private _scrollTopFired = false;
  private _scrollBottomFired = false;
  /** Handle for the cleanup timeout of the scroll animation, so we can cancel it */
  private _scrollAnimCleanupTimer: ReturnType<typeof setTimeout> | null = null;
  /** Debounce handle for the deferred window cull (runs at scroll-settle). */
  private _cullTimer: ReturnType<typeof setTimeout> | null = null;
  /** Handle for the frames counted after `_cullTimer`, before the cull runs. */
  private _cullFrame: number | null = null;
  /** Handle for the next local-midnight re-label of the time separators (#40). */
  private _dayRolloverTimer: ReturnType<typeof setTimeout> | null = null;
  /** Observes the message list while pinned to the live tail so late content
   *  growth (images decoding, custom emoji and stickers resolving, GIFs
   *  resuming on window refocus) re-pins to the bottom in a single coalesced
   *  write. Replaces the per-image load→scrollToBottom handler and the
   *  post-render timer chain. null where ResizeObserver is unavailable (jsdom). */
  private _stickObserver: ResizeObserver | null = null;
  /** Reentrancy guard: true while the stick observer is adjusting scrollTop. */
  private _pinningToBottom = false;
  /** Authoritative "follow the live tail" intent that drives the stick observer.
   *  Distinct from _scrolledUp (which keeps a 40px hysteresis for the
   *  jump-to-latest button): this disengages the instant the user moves up by a
   *  pixel and only re-engages at the very bottom, so content growth can never
   *  trap the user against the tail. */
  private _stickToBottom = true;
  /** Last observed scrollTop, used to detect user scroll direction. */
  private _prevScrollTop = 0;
  /** Number of unread messages at the tail of the current message list. */
  private _unreadCount = 0;
  /** Fired when an "(edited)" marker is clicked — passes (eventId, originalBody). */
  private _onShowRevisionHistoryCallback: ((eventId: string, originalBody: string) => void) | null = null;
  /** Fired when the user right-clicks (or long-presses) a message. */
  private _onContextMenuCallback: ((request: MessageMenuRequest) => void) | null = null;

  // ── Read receipts ──────────────────────────────────────────────────────────
  /** Each user's latest-read position: the receipted event ID and its timestamp
   *  (ms, if known). Held outside the DOM so receipt state survives
   *  windowing/culling and full re-renders. Which message the avatar actually
   *  sits on is decided by `ReceiptIndex` (see receipt_placement.ts). */
  private _receiptByUser = new Map<string, { eventId: string; ts: number | null }>();
  /** Buffer positions placement runs against; synced with `_messages` at the
   *  start of each reconciliation pass. */
  private _receiptIndex = new ReceiptIndex();
  /** Every receipt cluster this timeline has put on screen, and the readers it
   *  shows. Reconciliation diffs the wanted placement against this. A cluster
   *  whose readers haven't changed keeps its node, so its listeners and any
   *  open hover card stay as they are. */
  private _receiptClusters = new Map<HTMLElement, { readers: Reader[]; sig: string }>();
  /** A reconciliation is queued (see `_scheduleReceiptRender`). */
  private _receiptRenderQueued = false;
  /** Resolvers injected from the app layer so the decoration step can render
   *  real avatars/names without Timeline importing app/actions (layering). */
  private _userResolvers: UserResolvers | null = null;
  /** Receipt avatars shown on one message before collapsing the rest into a
   *  single "…" chip (hover the group for the full reader list). */
  private static readonly MAX_RECEIPTS_SHOWN = 2;
  /** Hover card listing a receipt cluster's readers or a reaction chip's
   *  senders. */
  private _userCard = new UserListCard(() => this._userResolvers);

  constructor() {
    // Non-scrolling wrapper. The overlays (loading indicator, jump-to-latest
    // button) MUST live here as siblings of the scroller, not inside it: under
    // `flex-direction: column-reverse` an absolutely positioned descendant of a
    // scroll container scrolls *with the content* (it pins to the content edge,
    // not the viewport). That left the jump-to-latest button stuck at the bottom
    // of the timeline and scrolled out of view. Hosting them in the wrapper pins
    // them to the timeline viewport regardless of scroll position.
    this._wrapEl = document.createElement("div");
    this._wrapEl.className = "timeline-wrap";

    this._el = document.createElement("div");
    this._el.className = "timeline";
    this._wrapEl.appendChild(this._el);

    this._loadingEl = document.createElement("div");
    this._loadingEl.className = "timeline__loading-more";
    this._loadingEl.textContent = "Loading…";
    this._loadingEl.style.display = "none";
    this._wrapEl.appendChild(this._loadingEl);

    // The scroller's only in-flow child — keeps column-reverse anchoring clean.
    this._listEl = document.createElement("div");
    this._listEl.className = "timeline__list";
    this._listEl.setAttribute("role", "list");
    this._listEl.setAttribute("aria-label", "Message timeline");
    this._el.appendChild(this._listEl);

    // "Jump to latest" button — shown when scrolled up or in context view.
    this._jumpToLatestBtn = document.createElement("button");
    this._jumpToLatestBtn.type = "button";
    this._jumpToLatestBtn.className = "timeline__jump-to-latest";
    this._jumpToLatestBtn.textContent = "↓ jump to latest";
    this._jumpToLatestBtn.style.display = "none";
    this._jumpToLatestBtn.addEventListener("click", () => this._onJumpToLatestCallback?.());
    this._wrapEl.appendChild(this._jumpToLatestBtn);

    // Track whether the user has scrolled away from the bottom, and fire
    // pagination callbacks when near either edge. Extending the rendered
    // window from the in-memory buffer happens first — only when the buffer
    // edge is reached does a server fetch get requested.
    this._el.addEventListener("scroll", () => {
      // Still moving: a pending cull waits until the scroll goes quiet.
      if (this._cullPending) this._scheduleCull();
      // An open user-list card is position:fixed, so keep it on its anchor.
      // Not closed on every scroll: the reconcile pass keeps an unchanged
      // cluster (and its card) across appends, and an append can scroll.
      this._userCard.follow(this._el);
      const scrollTop = this._el.scrollTop;
      // column-reverse convention: scrollTop is 0 at the live tail and negative
      // scrolling up toward history. So distance-from-bottom is just -scrollTop,
      // and distance-from-top is scrollHeight - clientHeight + scrollTop.
      const distanceFromBottom = this._distanceFromBottom;
      const distanceFromTop = this._distanceFromTop;

      // Stick-to-bottom intent (drives the stick observer). Check "at the
      // bottom" FIRST: when content shrinks (e.g. a GIF decoding to a shorter
      // box than was reserved) the browser clamps scrollTop and fires a scroll
      // event — that is not a user scroll-up, and while we're still at the bottom
      // we must stay stuck so the observer can re-pin. Only a genuine move up
      // *and away* from the bottom disengages. Re-engaging at <=4px keeps the
      // user from being trapped against the tail by content growth. (Scrolling up
      // makes scrollTop more negative, so `scrollTop < prevScrollTop` = moved up.)
      if (distanceFromBottom <= 4) {
        this._stickToBottom = true;
      } else if (scrollTop < this._prevScrollTop - 1) {
        this._stickToBottom = false;
      }
      this._prevScrollTop = scrollTop;

      this._scrolledUp = distanceFromBottom > 40;
      this._updateJumpToLatestVisibility();

      // Get more ~one viewport before either end of what is rendered. A server
      // fetch is async, so overlapping it with the scrolling still to come hides
      // its latency. Rows already in the buffer are inserted at once, but a fling
      // that has run into the edge by then loses its speed there, and past the
      // bottom edge the insert shows the wrong end of the new rows for a frame.
      // Guarded on !_stickToBottom so a room opened at the tail (where
      // distanceFromTop is ~0 while pinned) doesn't fire a spurious history fetch
      // before the user has scrolled up at all.
      const margin = this._el.clientHeight;
      if (!this._stickToBottom && distanceFromTop < margin && !this._scrollTopFired) {
        this._scrollTopFired = true;
        this._handleScrollNearTop();
      } else if (distanceFromTop >= margin || this._stickToBottom) {
        this._scrollTopFired = false;
      }

      // With nothing buffered below there is only context view's forward fetch,
      // which stays edge-triggered.
      const bottomMargin = this._renderEnd < this._messages.length ? margin : 80;
      if (distanceFromBottom < bottomMargin && !this._scrollBottomFired) {
        this._scrollBottomFired = true;
        this._handleScrollNearBottom();
      } else if (distanceFromBottom >= bottomMargin) {
        this._scrollBottomFired = false;
      }
    });

    // Keep the viewport pinned to the live tail as late content settles. While
    // the stick intent holds (`_stickToBottom`), any growth of the message list
    // — images decoding, custom emoji and stickers resolving, GIFs resuming on
    // window refocus — re-pins to the bottom in a single coalesced write.
    // ResizeObserver fires once per frame after layout, so this replaces both
    // the per-image `load`→scrollToBottom handler (which snapped once per decode,
    // causing visible jitter on room load and refocus) and the 150 ms
    // post-render timer chain in setMessages.
    //
    // It keys on `_stickToBottom`, not `_scrolledUp`: the latter's 40px deadzone
    // would let a content resize re-pin the user while they were nudging up
    // within that band, making it impossible to escape the tail. `_stickToBottom`
    // disengages on any upward movement (see the scroll handler). When the user
    // has scrolled up, `column-reverse` keeps growth above the viewport anchored
    // for free, so no compensation is needed there.
    //
    // Note: under `column-reverse` the browser already holds the bottom on most
    // tail growth, so this observer is mostly a safety net (e.g. a resize that
    // momentarily clamps scrollTop). Re-pinning to the tail is `scrollTop = 0`.
    if (typeof ResizeObserver !== "undefined") {
      this._stickObserver = new ResizeObserver(() => {
        if (!this._stickToBottom || this._pinningToBottom) return;
        // At the tail already, or overscrolled past it (scrollTop > 0) with the
        // rubber-band spring about to bring it back — writing 0 would cut the
        // bounce short.
        if (this._el.scrollTop >= 0) return;
        this._pinningToBottom = true;
        this._el.scrollTop = 0;
        this._prevScrollTop = 0;
        this._pinningToBottom = false;
      });
      this._stickObserver.observe(this._listEl);
    }

    // Reply preview "jump to original" — fired by reply-preview clicks
    this._listEl.addEventListener("quark:jump-to-message", (e: Event) => {
      const { eventId } = (e as CustomEvent<{ eventId: string }>).detail;
      const found = this.scrollToMessage(eventId);
      if (!found) this._onJumpToMessageCallback?.(eventId);
    });

    // Reaction chip hover — list who reacted in the shared user-list card.
    this._listEl.addEventListener("quark:reaction-hover", (e: Event) => {
      const { reaction } = (e as CustomEvent<ReactionHoverDetail>).detail;
      this._userCard.showReaction(e.target as HTMLElement, reaction);
    });
    this._listEl.addEventListener("quark:reaction-unhover", () => this._userCard.hide());
    // A removed chip or cluster never gets mouseleave. The explicit checks in
    // the reaction and receipt passes cover those passes; this covers every
    // other removal (a redaction, a full re-render on room switch), including
    // with read receipts off, when the receipt pass doesn't run. As in
    // ThreadView, the check per batch is a single isConnected.
    if (typeof MutationObserver !== "undefined") {
      new MutationObserver(() => this._userCard.closeIfDetached())
        .observe(this._listEl, { childList: true, subtree: true });
    }

    // Clicking inside the timeline notifies panels.ts so that activePanel is
    // updated to "timeline". This ensures keyboard navigation (j/k) works
    // immediately after a mouse click without needing to press l first.
    // Also sync _selectedIndex so subsequent keyboard actions (r/e/dd) target
    // the clicked message.
    this._el.addEventListener("click", (e) => {
      this._onFocusCallback?.();

      // Image lightbox — intercept clicks on message images
      const target = e.target as HTMLElement;
      if (target instanceof HTMLImageElement && target.classList.contains("message__image")) {
        e.preventDefault();
        e.stopPropagation();
        const eventId = target.closest<HTMLElement>("[data-message-id]")?.dataset.messageId;
        this._onImageClickCallback?.(target.src, target.alt, eventId);
        return;
      }

      // Revision history — clicking "(edited)" marker
      if (target.classList.contains("message__edited-marker")) {
        e.preventDefault();
        e.stopPropagation();
        const msgEl = target.closest<HTMLElement>("[data-message-id]");
        if (msgEl) {
          const eventId = msgEl.dataset.messageId!;
          const msg = this._messages.find((m) => m.id === eventId);
          this._onShowRevisionHistoryCallback?.(eventId, msg?.originalBody ?? msg?.body ?? "");
        }
        return;
      }

      // A reply preview's own click handler has already jumped to (and
      // selected) the original. Selecting the reply here as well would scroll
      // it straight back into view, undoing the jump whenever the two are more
      // than a screen apart (#106).
      if (target.closest(".reply-preview")) return;

      const msgEl = target.closest<HTMLElement>("[data-message-id]");
      if (msgEl) {
        const eventId = msgEl.dataset.messageId;
        const idx = this._messages.findIndex((m) => m.id === eventId);
        if (idx >= 0) this._setSelected(idx);
      }
    });

    // Right-click context menu for messages
    this._el.addEventListener("contextmenu", (e) => {
      const target = e.target as HTMLElement;
      const msgEl = target.closest<HTMLElement>("[data-message-id]");
      if (msgEl?.dataset.messageId) {
        e.preventDefault();
        this._onContextMenuCallback?.({
          eventId: msgEl.dataset.messageId,
          x: e.clientX,
          y: e.clientY,
          selection: selectionWithin(msgEl),
          target: e.target,
        });
      }
    });

    // Long-press → context menu for touch input (mobile). The hover toolbar
    // doesn't reach finger-input users, so a press on a message opens the full
    // action sheet instead. Shared with the room list and space strip, which
    // had no touch path to their menus at all (#99).
    attachLongPress(this._el, {
      ignoreSelector: "a, button, img, .message__link, .message__edited-marker",
      resolve: (target) =>
        target.closest<HTMLElement>("[data-message-id]")?.dataset.messageId ?? null,
      onLongPress: (eventId, x, y) =>
        this._onContextMenuCallback?.({ eventId, x, y, selection: this._selectionInMessage(eventId), target: null }),
    });

    this._scheduleDayRollover();
  }

  /** Rebuild every rendered time separator's label against the current date.
   *  Labels are relative ("Today at 5:03 PM") but are baked in when the node is
   *  built, so without this a session left open past midnight keeps showing
   *  yesterday's separators as "Today" (#40). */
  private _refreshSeparatorLabels(): void {
    for (const sep of Array.from(this._listEl.querySelectorAll<HTMLElement>(".time-separator"))) {
      const ts = sep.dataset.timestamp;
      if (ts) sep.textContent = formatSeparatorLabel(ts);
    }
  }

  /** Arm a one-shot timer for the next local midnight, re-arming after each
   *  fire. One-shot rather than an interval so the wait is always recomputed
   *  from the wall clock — a machine that suspends over midnight fires late and
   *  still re-labels against the day it actually woke up on. */
  private _scheduleDayRollover(): void {
    if (typeof setTimeout === "undefined") return;
    if (this._dayRolloverTimer !== null) clearTimeout(this._dayRolloverTimer);
    const now = new Date();
    const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    // One second past midnight: setTimeout can fire a hair early, and relabelling
    // against the old day would then stick for another 24 hours.
    const delay = nextMidnight.getTime() - now.getTime() + 1000;
    this._dayRolloverTimer = setTimeout(() => {
      this._dayRolloverTimer = null;
      this._refreshSeparatorLabels();
      this._scheduleDayRollover();
    }, delay);
  }

  getElement(): HTMLElement {
    return this._wrapEl;
  }

  /** The scrolling element itself (inside the wrapper). Callers that need to
   *  measure the scrollbar gutter or observe scroll-area size use this. */
  getScrollElement(): HTMLElement {
    return this._el;
  }

  /** The message list inside the scroller — every rendered row's parent (or
   *  grandparent, inside a group). The thread split paints over it. */
  getListElement(): HTMLElement {
    return this._listEl;
  }

  /**
   * Search the messages currently loaded in the timeline (the "instant" search
   * tier). Case-insensitive substring match against the plain-text body. Skips
   * system messages. Returns oldest-first results in a shape shared with the
   * server/cache search tiers.
   */
  searchLoaded(query: string): SearchResult[] {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const out: SearchResult[] = [];
    for (const msg of this._messages) {
      if (msg.type === "system") continue;
      if (!msg.body) continue;
      if (msg.body.toLowerCase().includes(q)) {
        out.push({
          eventId: msg.id,
          sender: msg.senderName || msg.senderId || "",
          timestamp: Date.parse(msg.timestamp) || 0,
          body: msg.body,
        });
      }
    }
    return out;
  }

  /** Epoch-ms timestamp of the newest loaded message, or null if none are
   *  loaded. Used as the anchor (100%-start) for a deep-history search's
   *  time-based progress bar. */
  newestTimestamp(): number | null {
    let newest: number | null = null;
    for (const msg of this._messages) {
      if (!msg.timestamp) continue;
      const ts = Date.parse(msg.timestamp);
      if (Number.isNaN(ts)) continue;
      if (newest === null || ts > newest) newest = ts;
    }
    return newest;
  }

  /** Register a callback fired when the user scrolls near the top and the
   *  in-memory buffer has been exhausted (i.e. server fetch is needed). */
  onScrollToTop(cb: () => void): void {
    this._onScrollTopCallback = cb;
  }

  /** Register a callback fired when the user scrolls near the bottom and the
   *  in-memory buffer has been exhausted (i.e. forward server fetch needed). */
  onScrollToBottom(cb: () => void): void {
    this._onScrollBottomCallback = cb;
  }

  /** Register a callback fired when the user right-clicks (or long-presses) a message. */
  onContextMenu(cb: (request: MessageMenuRequest) => void): void {
    this._onContextMenuCallback = cb;
  }

  /**
   * Open the message context menu programmatically, at the given anchor.
   *
   * The hover bar's ⋯ button routes here so the pointer, right-click and
   * long-press paths all raise one menu built from one place.
   */
  emitContextMenu(eventId: string, x: number, y: number): void {
    this._onContextMenuCallback?.({ eventId, x, y, selection: this._selectionInMessage(eventId), target: null });
  }

  /** Text highlighted inside a timeline message. */
  private _selectionInMessage(eventId: string): string {
    return selectionWithin(this._el.querySelector<HTMLElement>(`[data-message-id="${eventId}"]`));
  }

  /**
   * Register a callback fired when the user clicks inside the timeline.
   * Use this to update activePanel so keyboard nav immediately works.
   */
  onFocus(cb: () => void): void {
    this._onFocusCallback = cb;
  }

  /** Register a callback fired when the user clicks an image message. */
  onImageClick(cb: (src: string, alt: string, eventId: string | undefined) => void): void {
    this._onImageClickCallback = cb;
  }

  /** Register a callback fired when a jump-to-message is requested but the message isn't loaded. */
  onJumpToMessage(cb: (eventId: string) => void): void {
    this._onJumpToMessageCallback = cb;
  }

  /**
   * Register a callback fired once per message entering the buffer whose reply
   * preview is still `"loading"` — its original is outside the loaded window
   * and has to be fetched. The callback resolves it via
   * {@link updateReplyPreview}.
   */
  onUnresolvedReply(cb: (originalEventId: string) => void): void {
    this._onUnresolvedReplyCallback = cb;
  }

  /** Report the loading reply previews among messages entering the buffer.
   *  Every entry point (set/append/prepend) funnels through here, so a reply
   *  can't reach the screen without its original being asked for. */
  private _announceUnresolvedReplies(msgs: readonly MessageData[]): void {
    if (!this._onUnresolvedReplyCallback) return;
    const seen = new Set<string>();
    for (const m of msgs) {
      const r = m.replyTo;
      if (r?.state !== "loading" || seen.has(r.eventId)) continue;
      seen.add(r.eventId);
      this._onUnresolvedReplyCallback(r.eventId);
    }
  }

  /**
   * Replace the reply preview of every message that replies to
   * `originalEventId`. Writes the buffer as well as the DOM, so a message
   * culled from the render window and rebuilt later keeps the resolved preview.
   */
  updateReplyPreview(originalEventId: string, preview: ReplyPreviewData): void {
    for (let i = 0; i < this._messages.length; i++) {
      const m = this._messages[i];
      if (m.replyTo?.eventId !== originalEventId) continue;
      this._messages[i] = { ...m, replyTo: preview };
      const old = this.getMessageElementById(m.id)?.querySelector<HTMLElement>(":scope > .reply-preview");
      old?.replaceWith(buildReplyPreview(preview));
    }
  }

  /**
   * Redraw messages in their places: undecryptable ones whose keys have
   * arrived. The rest of the list, the rendered window, the selection and what
   * the reader is looking at stay as they are; `setMessages` would take someone
   * who has scrolled far up back to the newest messages.
   */
  replaceMessages(msgs: readonly MessageData[]): void {
    const byId = new Map(msgs.map((m) => [m.id, m]));
    const rows: { old: HTMLElement; msg: MessageData }[] = [];
    for (let i = 0; i < this._messages.length; i++) {
      const held = this._messages[i];
      const now = byId.get(held.id);
      if (!now) continue;
      // The reply count is kept live here, not in the event.
      const { isThreadRoot, threadReplyCount, threadReplyIds } = held;
      const msg = (this._messages[i] = { ...now, isThreadRoot, threadReplyCount, threadReplyIds });
      const old = this.getMessageElementById(msg.id);
      if (old) rows.push({ old, msg });
    }
    this._announceUnresolvedReplies(msgs);
    if (rows.length === 0) return;

    // Under `column-reverse` a row that grows below the top of the viewport
    // pushes what is being read upward, so put the first visible message back.
    const pivot = this._scrolledUp ? this._firstVisibleMessage() : null;
    for (const { old, msg } of rows) {
      const el = buildMessageElement(msg);
      const header = el.querySelector<HTMLElement>(".message__header");
      if (header && old.closest(".message-group")) header.style.display = "none";
      if (old.classList.contains("message--selected")) el.classList.add("message--selected");
      old.replaceWith(el);
    }
    const after = pivot && this._viewportTopOf(pivot.id);
    if (pivot && after !== null && after !== pivot.top) {
      this._el.scrollTop += after - pivot.top;
      this._prevScrollTop = this._el.scrollTop;
    }
    this._scheduleReceiptRender();
    this._userCard.closeIfDetached();
  }

  /** Register a callback fired when the "jump to latest" button is clicked. */
  onJumpToLatest(cb: () => void): void {
    this._onJumpToLatestCallback = cb;
  }

  /** Register a callback fired when an "(edited)" marker is clicked. */
  onShowRevisionHistory(cb: (eventId: string, originalBody: string) => void): void {
    this._onShowRevisionHistoryCallback = cb;
  }

  /**
   * Set whether the timeline is in "context view" (showing a window around a
   * jumped-to message rather than the live end). Shows or hides the jump-to-latest button.
   */
  setContextView(inContext: boolean): void {
    this._inContextView = inContext;
    this._updateJumpToLatestVisibility();
  }

  /**
   * True when the rendered content is taller than the viewport by more than
   * `minExtraPx`, i.e. there is room to scroll. Used after a jump to detect the
   * deadlock where a short context window doesn't overflow the viewport — with
   * no overflow no scroll event ever fires, so edge-triggered pagination can
   * never load the surrounding history. The caller paginates until this is true.
   */
  hasScrollableOverflow(minExtraPx = 0): boolean {
    return this._el.scrollHeight - this._el.clientHeight > minExtraPx;
  }

  /** Height of the scroll viewport in px. */
  viewportHeight(): number {
    return this._el.clientHeight;
  }

  /**
   * Set the number of unread messages at the tail of the next `setMessages()` call.
   * A `── NEW ──` separator will be inserted before those messages, and the
   * timeline will scroll to the separator instead of the bottom.
   * Reset to 0 after the separator is consumed.
   */
  setUnreadCount(count: number): void {
    this._unreadCount = count;
  }

  /** Show a "Loading…" indicator above the message list. */
  showLoadingMore(): void {
    this._loadingEl.style.display = "block";
  }

  /** Hide the loading indicator. */
  hideLoadingMore(): void {
    this._loadingEl.style.display = "none";
  }

  /** Align the fixed skeleton overlay to the timeline's current viewport rect. */
  private _positionSkeleton(): void {
    if (!this._skeletonEl) return;
    const rect = this._el.getBoundingClientRect();
    this._skeletonEl.style.top = `${rect.top}px`;
    this._skeletonEl.style.left = `${rect.left}px`;
    this._skeletonEl.style.width = `${rect.width}px`;
    this._skeletonEl.style.height = `${rect.height}px`;
  }

  private _disconnectSkeletonResize(): void {
    if (this._skeletonResizeObserver) {
      this._skeletonResizeObserver.disconnect();
      this._skeletonResizeObserver = null;
    }
  }

  /**
   * Show a floating skeleton overlay while a room's timeline is loading.
   * The overlay sits on top of the existing content so real messages can render
   * beneath it. Call setMessages() to trigger the fade-out, which waits for
   * images to finish loading before dismissing.
   */
  showSkeleton(): void {
    // Dismiss any existing skeleton immediately (rapid room switching)
    if (this._skeletonEl) {
      this._skeletonEl.remove();
      this._skeletonEl = null;
    }
    this._disconnectSkeletonResize();

    this._skeletonShownAt = Date.now();

    // Use position:fixed coordinates matching the timeline's viewport rect so
    // the overlay isn't clipped or scrolled by the timeline's overflow:auto.
    const overlay = document.createElement("div");
    overlay.className = "skeleton-overlay";
    this._skeletonEl = overlay;
    this._positionSkeleton();

    // Keep it aligned as the timeline resizes (window resize, sidebar/panel
    // drag) — fixed px geometry would otherwise go stale.
    this._skeletonResizeObserver = new ResizeObserver(() => this._positionSkeleton());
    this._skeletonResizeObserver.observe(this._el);

    const groups: Array<{ nameWidth: number; lines: number[] }> = [
      { nameWidth: 38, lines: [72, 48] },
      { nameWidth: 52, lines: [88, 35, 61] },
      { nameWidth: 31, lines: [44] },
      { nameWidth: 65, lines: [79, 28] },
      { nameWidth: 43, lines: [91, 56] },
      { nameWidth: 58, lines: [67] },
      { nameWidth: 35, lines: [82, 44, 23] },
    ];

    const fragment = document.createDocumentFragment();
    groups.forEach((group, gi) => {
      const row = document.createElement("div");
      row.className = "skeleton-group";
      row.style.animationDelay = `${gi * 55}ms`;

      const avatar = document.createElement("div");
      avatar.className = "skeleton-group__avatar";
      avatar.style.animationDelay = `${gi * 55}ms`;

      const content = document.createElement("div");
      content.className = "skeleton-group__content";

      const name = document.createElement("div");
      name.className = "skeleton-group__name";
      name.style.width = `${group.nameWidth}%`;
      name.style.animationDelay = `${gi * 55}ms`;
      content.appendChild(name);

      group.lines.forEach((width, li) => {
        const line = document.createElement("div");
        line.className = "skeleton-group__line";
        line.style.width = `${width}%`;
        line.style.animationDelay = `${gi * 55 + li * 30}ms`;
        content.appendChild(line);
      });

      row.appendChild(avatar);
      row.appendChild(content);
      fragment.appendChild(row);
    });

    overlay.appendChild(fragment);
    // Append to body so it isn't clipped by the timeline's overflow or scroll position
    mountOverlay(overlay);
  }

  /**
   * Fade out the skeleton overlay, waiting for any images in the freshly-rendered
   * list to finish loading first. Enforces a minimum skeleton display time so
   * fast loads don't produce a jarring flash.
   */
  private _fadeOutSkeletonAfterImages(): void {
    const skeleton = this._skeletonEl;
    if (!skeleton) return;

    const MIN_MS = 600;

    const doFade = () => {
      // Guard against a new skeleton being shown before this fires
      if (this._skeletonEl !== skeleton) return;
      this._disconnectSkeletonResize();
      skeleton.classList.add("skeleton-overlay--out");
      skeleton.addEventListener("transitionend", () => skeleton.remove(), { once: true });
      this._skeletonEl = null;
    };

    const scheduleWithMinimum = () => {
      const elapsed = Date.now() - this._skeletonShownAt;
      const remaining = Math.max(0, MIN_MS - elapsed);
      setTimeout(doFade, remaining);
    };

    // Collect images that haven't finished loading yet
    const imgs = Array.from(this._listEl.querySelectorAll<HTMLImageElement>("img"));
    const pending = imgs.filter((img) => !img.complete);

    if (pending.length === 0) {
      scheduleWithMinimum();
      return;
    }

    // Wait for all pending images, then enforce the minimum
    let resolved = 0;
    const onSettled = () => {
      resolved++;
      if (resolved >= pending.length) scheduleWithMinimum();
    };
    pending.forEach((img) => {
      img.addEventListener("load", onSettled, { once: true });
      img.addEventListener("error", onSettled, { once: true });
    });

    // Hard timeout: don't hold the skeleton forever if an image stalls
    setTimeout(scheduleWithMinimum, 3000);
  }

  /** Prepend older messages above the current list.
   *
   * No scrollTop compensation: the timeline is `flex-direction: column-reverse`,
   * so the browser anchors the scroll position to the bottom and keeps the
   * visible content stationary when nodes are inserted at the top. This is the
   * whole point of the structural fix — there is no JS scrollTop write here for
   * WebKit's momentum engine to clobber mid-fling. */
  prependMessages(msgs: MessageData[]): void {
    if (msgs.length === 0) return;

    this._messages = [...msgs, ...this._messages];
    this._noteCountedReplies(msgs);
    this._scheduleReceiptRender();
    this._announceUnresolvedReplies(msgs);
    // Shift selection and render-window indices forward so they still point at
    // the same content after prepending.
    if (this._selectedIndex >= 0) {
      this._selectedIndex += msgs.length;
    }
    const atBufferStart = this._renderStart === 0;
    this._renderStart += msgs.length;
    this._renderEnd += msgs.length;
    // The window left the start of the buffer while this page was loading (its
    // top was trimmed, or a jump moved it). Rendered here, the page would sit
    // right above rows it isn't next to; scrolling up reaches it in order.
    if (!atBufferStart) return;

    this._insertOlder(0);

    // Prepending means the user is reading history, not following the tail —
    // disengage stick. scrollTop is unchanged (column-reverse held it), so the
    // derived state below reads the same position the user was already at.
    this._scrolledUp = this._distanceFromBottom > 40;
    this._stickToBottom = false;
    this._prevScrollTop = this._el.scrollTop;

    // Re-arm the near-top trigger so future scrolling / keyboard nav can page
    // again. Keep the latch SET if we're still within one viewport of the top
    // (a page too light to push the viewport past the prefetch band), to stop an
    // immediate duplicate fetch. _renderStart is 0 here (a prepend renders all
    // prepended messages), so the band is one viewport, matching the handler.
    this._scrollTopFired = this._distanceFromTop < this._el.clientHeight;
    // Trim the window back to MAX_RENDERED once the scroll settles — culling the
    // bottom needs a scrollTop write (down direction), which we must not do
    // mid-fling, so it's deferred. See _scheduleCull.
    this._scheduleCull();
  }

  /** Append newer messages below the current list. Used by forward pagination
   *  when the timeline is showing a context window in the middle of history.
   *  Leaves scrollTop alone so the new content appears below the user's
   *  viewport — they keep scrolling down to reach it. */
  appendMessages(msgs: MessageData[]): void {
    if (msgs.length === 0) return;
    const atBufferEnd = this._renderEnd === this._messages.length;
    this._messages = [...this._messages, ...msgs];
    this._noteCountedReplies(msgs);
    this._scheduleReceiptRender();
    this._announceUnresolvedReplies(msgs);
    // As in prependMessages: rows between the window and this page come first.
    if (!atBufferEnd) return;

    const oldScrollHeight = this._el.scrollHeight;
    this._insertNewer(this._messages.length);

    // DOWN direction: content was appended at the bottom. Under `column-reverse`
    // the browser anchors the bottom, so without compensation the viewport would
    // follow the new tail and jump downward by the added height. Subtract the
    // delta from scrollTop (more negative = scrolled up relative to the new
    // bottom) to keep the user's reading position fixed — they scroll into the
    // new content naturally. This is the one compensating write the bottom-anchor
    // trade requires; it only runs in context-view forward pagination, which is
    // rare and not a fast-fling path, so the momentum-clobber risk is minimal.
    this._el.scrollTop -= this._el.scrollHeight - oldScrollHeight;

    // Re-arm the bottom-edge trigger so the next approach can fire.
    this._scrollBottomFired = false;
    this._scrolledUp = this._distanceFromBottom > 40;
    this._stickToBottom = false;
    this._prevScrollTop = this._el.scrollTop;
    this._scheduleCull();
  }

  /** Replace the entire message list.
   *
   * By default (preserveScroll = false) scrolls to the bottom after rendering —
   * used when first loading a room.  Pass preserveScroll = true for async
   * re-renders (e.g. member-data refresh) so that a user who has already
   * scrolled up to read history keeps their position.
   */
  setMessages(msgs: MessageData[], opts?: { preserveScroll?: boolean; skipAutoScroll?: boolean }): void {
    // Cancel any in-progress scroll animation to prevent stuck transforms
    if (this._scrollAnimCleanupTimer !== null) {
      clearTimeout(this._scrollAnimCleanupTimer);
      this._scrollAnimCleanupTimer = null;
      this._listEl.style.transition = "";
      this._listEl.style.transform = "";
    }
    // Cancel a pending deferred cull so it can't fire against the new list.
    this._cancelCull();
    // Reset selection so _selectedIndex can't be out-of-range for the new message list.
    // Without this, navigating after a room switch can get stuck because _selectedIndex
    // still holds an index from the previous room's (longer) message list, making
    // selectNext/selectPrev think the selection is already at the boundary.
    this._selectedIndex = -1;

    const preserveScroll = opts?.preserveScroll ?? false;
    const skipAutoScroll = opts?.skipAutoScroll ?? false;
    // Capture scroll state before re-render so we can restore it
    const wasScrolledUp = this._scrolledUp;
    const savedScrollTop = this._el.scrollTop;

    this._messages = [...msgs];
    // The new list's counts were built from its own events — those replies
    // included. Clearing alone let one of them reported again (our send
    // returning after its echo) count a second time.
    this._countedThreadReplies.clear();
    this._noteCountedReplies(msgs);
    this._announceUnresolvedReplies(msgs);
    // Render only the most recent window. Older messages remain in the buffer
    // and become visible when the user scrolls up.
    this._renderEnd = this._messages.length;
    this._renderStart = Math.max(0, this._renderEnd - Timeline.MAX_RENDERED);
    this._renderAll();

    if (preserveScroll && wasScrolledUp) {
      // Restore the user's reading position. Under `column-reverse` scrollTop is
      // the distance from the live tail, so re-applying the saved value keeps the
      // same distance-from-bottom (the _renderAll teardown above resets it, so we
      // set it back explicitly — this path is a member-data refresh, not a fling,
      // so the write is safe). The browser would have held it for free on an
      // incremental change, but setMessages does a full rebuild.
      this._el.scrollTop = savedScrollTop;
      // Keep the user where they were reading; don't follow the tail.
      this._scrolledUp = true;
      this._stickToBottom = false;
      this._prevScrollTop = this._el.scrollTop;
    } else if (!skipAutoScroll) {
      // Draw the unread separator in-place (if any) but still open at the live
      // tail. Auto-jumping to the separator caused a variable mid-list landing:
      // it was centered in a rAF before media finished decoding, and any image
      // in the band above it that grew afterward shoved it downward by an
      // unpredictable amount. The marker now stays put; the user scrolls up or
      // uses jump-to-latest to reach it.
      if (this._unreadCount > 0 && !preserveScroll) {
        this._insertUnreadSeparator();
        this._unreadCount = 0;
      }
      this._scrolledUp = false;
      this._scrollTopFired = false;
      // Pin to the bottom now for text content, and once more after the next
      // layout. The stick observer keeps us pinned as images, emoji and stickers
      // settle afterwards — no timer guesswork needed.
      this._scrollToBottom();
      requestAnimationFrame(() => this._scrollToBottom());
    } else {
      // skipAutoScroll: caller will handle scrolling (e.g. jumpToMessage)
      this._scrolledUp = true;
      this._stickToBottom = false;
      this._scrollTopFired = false;
    }
    this._updateJumpToLatestVisibility();
    this._fadeOutSkeletonAfterImages();
  }

  /** Append a single message, scrolling to bottom if not scrolled up.
   *  If the rendered window does not currently include the buffer end, the
   *  message is added to the buffer only — the user will see it when they
   *  scroll back to the live tail. */
  appendMessage(msg: MessageData, opts?: { animate?: boolean }): void {
    const wasAtBufferEnd = this._renderEnd === this._messages.length;
    this._messages.push(msg);
    // Before any of the exits below: even a message kept off-screen can move its
    // sender's avatar (sending implies reading).
    this._scheduleReceiptRender();
    this._announceUnresolvedReplies([msg]);
    if (!wasAtBufferEnd) {
      // The DOM window doesn't extend to the live tail — leave DOM untouched.
      // (User has scrolled away into older history; their viewport stays put.)
      return;
    }
    this._renderEnd = this._messages.length;
    const animate = opts?.animate ?? false;
    // Height before the append, so a scrolled-up reader's position can be held
    // (column-reverse anchors the bottom — see _settleTailAppend).
    const oldScrollHeight = this._el.scrollHeight;

    // Check 30-minute time gap from the previous message
    const prevMsg = this._messages[this._messages.length - 2];
    const prevTs = prevMsg?.timestamp ? new Date(prevMsg.timestamp).getTime() : 0;
    const newTs = msg.timestamp ? new Date(msg.timestamp).getTime() : 0;
    const bigGap = prevTs > 0 && newTs - prevTs > TIME_SEPARATOR_GAP_MS;

    if (bigGap) {
      this._listEl.appendChild(buildTimeSeparator(msg.timestamp));
    }

    // Check if this message can be merged into the last group on screen.
    // Never merge across a time gap — same condition as groupMessages().
    if (!bigGap) {
      const lastWrapper = this._listEl.lastElementChild;
      if (
        lastWrapper &&
        lastWrapper.classList.contains("message-group-wrapper") &&
        isGroupable(msg)
      ) {
        // Check sender of the existing group (compare by Matrix user ID, not display name)
        const wrapperSenderId = (lastWrapper as HTMLElement).dataset.sender;
        if (wrapperSenderId === (msg.senderId ?? msg.senderName) && !msg.replyTo) {
          // Append into existing group (replies always start a new group)
          const innerGroup = lastWrapper.querySelector<HTMLElement>(".message-group");
          if (!innerGroup) return;
          const el = buildMessageElement(msg);
          const msgHeader = el.querySelector(".message__header");
          if (msgHeader) (msgHeader as HTMLElement).style.display = "none";
          if (animate) el.classList.add("message--entering");
          innerGroup.appendChild(el);
          this._scheduleCull();
          this._settleTailAppend(oldScrollHeight);
          return;
        }
      }
    }

    // Otherwise, render as a new group or ungrouped element
    if (isGroupable(msg)) {
      const wrapper = buildMessageGroup([msg]);
      if (animate) wrapper.classList.add("message-group-wrapper--entering");
      this._listEl.appendChild(wrapper);
    } else {
      const el = buildMessageElement(msg);
      el.classList.add("message--ungrouped");
      this._listEl.appendChild(el);
    }

    this._scheduleCull();
    this._settleTailAppend(oldScrollHeight);
  }

  /** After appending live content at the tail: pin to the bottom if the user is
   *  following the live tail, otherwise hold their reading position. Under
   *  `flex-direction: column-reverse` the bottom is anchored, so appending below
   *  shifts the viewport toward the new tail — when scrolled up we subtract the
   *  added height to keep the previously-visible content fixed. `animate` uses the
   *  send counter-animation instead of an instant pin. */
  private _settleTailAppend(oldScrollHeight: number, animate = false): void {
    if (this._scrolledUp) {
      this._el.scrollTop -= this._el.scrollHeight - oldScrollHeight;
      this._prevScrollTop = this._el.scrollTop;
    } else if (animate) {
      this._scrollAnimated();
    } else {
      this._scrollToBottom();
    }
  }

  /** Force scroll to the latest message */
  scrollToBottom(): void {
    this._scrollToBottom();
  }

  /** The event ID of the currently selected message, or null. Always the room
   *  timeline's own selection: an open thread is a separate panel with its own
   *  (see ThreadView), so nothing here answers for it. */
  get selectedMessageId(): string | null {
    if (this._selectedIndex < 0 || this._selectedIndex >= this._messages.length) return null;
    return this._messages[this._selectedIndex].id;
  }

  /** Returns the full MessageData of the currently selected timeline message, or null. */
  get selectedMessage(): MessageData | null {
    if (this._selectedIndex < 0 || this._selectedIndex >= this._messages.length) return null;
    return this._messages[this._selectedIndex];
  }

  /**
   * Body text of a message by event ID, reflecting any edits already applied
   * (reads from MessageData rather than the raw timeline event). Null if the
   * message isn't currently loaded.
   */
  getMessageBodyById(eventId: string): string | null {
    return this._messages.find((m) => m.id === eventId)?.body ?? null;
  }

  /**
   * Move selection down. Returns true if the selection moved, false when it was
   * already on the bottom-most message — a boundary the caller uses to hand
   * focus to the compose box, which sits just below the timeline (#15).
   */
  selectNext(): boolean {
    if (this._messages.length === 0) return false;
    if (this._selectedIndex < 0 || this._selectedIndex >= this._messages.length) {
      this._setSelected(this._messages.length - 1);
      return true;
    } else if (this._selectedIndex < this._messages.length - 1) {
      this._setSelected(this._selectedIndex + 1);
      return true;
    }
    return false;
  }

  /**
   * Move selection up. Returns true if the selection moved, false at the first
   * message.
   */
  selectPrev(): boolean {
    if (this._messages.length === 0) return false;
    if (this._selectedIndex < 0 || this._selectedIndex >= this._messages.length) {
      this._setSelected(this._messages.length - 1);
      return true;
    } else if (this._selectedIndex > 0) {
      this._setSelected(this._selectedIndex - 1);
      return true;
    }
    return false;
  }

  /** Jump to the first message. */
  selectFirst(): void {
    if (this._messages.length === 0) return;
    this._setSelected(0);
  }

  /**
   * Jump to the last message and pin to the live tail. Returns true if a
   * message was selected, false when the timeline is empty.
   *
   * This used to divert to the open thread's last reply, and `scrollIntoView`
   * on that reply dragged the room up to wherever the thread was — so
   * jump-to-latest, `G` and leaving the compose box upward all landed on
   * yesterday's thread instead of the newest message (#132).
   */
  selectLast(): boolean {
    if (this._messages.length === 0) return false;
    this._setSelected(this._messages.length - 1);
    this._scrollToBottom();
    return true;
  }

  /** Clear the selection. */
  clearSelection(): void {
    this._setSelected(-1);
  }

  /**
   * Append a message to the timeline but keep it invisible (opacity: 0).
   * Call showLastHiddenMessage() to reveal it with an animation.
   * Used for the send animation: message lands silently, then the flying
   * clone arrives and this method reveals it at that moment.
   */
  appendMessageHidden(msg: MessageData): void {
    const atBufferEnd = this._renderEnd === this._messages.length;
    this._messages.push(msg);
    this._scheduleReceiptRender();
    this._announceUnresolvedReplies([msg]);
    if (!atBufferEnd) {
      // As in appendMessage: the reader is far up in history and stays there, and
      // rendered now the message would follow a hole. Scrolling down reaches it.
      this._lastHiddenEl = null;
      return;
    }
    this._renderEnd = this._messages.length;
    const oldScrollHeight = this._el.scrollHeight;

    // Check 30-minute time gap from the previous message
    const prevMsg = this._messages[this._messages.length - 2];
    const prevTs = prevMsg?.timestamp ? new Date(prevMsg.timestamp).getTime() : 0;
    const newTs = msg.timestamp ? new Date(msg.timestamp).getTime() : 0;
    const bigGap = prevTs > 0 && newTs - prevTs > TIME_SEPARATOR_GAP_MS;

    if (bigGap) {
      this._listEl.appendChild(buildTimeSeparator(msg.timestamp));
    }

    if (!bigGap) {
      const lastWrapper = this._listEl.lastElementChild;
      if (
        lastWrapper &&
        lastWrapper.classList.contains("message-group-wrapper") &&
        isGroupable(msg)
      ) {
        const innerGroup = lastWrapper.querySelector<HTMLElement>(".message-group");
        // Compared by Matrix user ID, like appendMessage and groupMessages: the
        // label shows a per-room name, which `msg.senderName` may not match.
        const groupSender = (lastWrapper as HTMLElement).dataset.sender;
        if (innerGroup && groupSender === (msg.senderId ?? msg.senderName) && !msg.replyTo) {
          const el = buildMessageElement(msg);
          const msgHeader = el.querySelector(".message__header");
          if (msgHeader) (msgHeader as HTMLElement).style.display = "none";
          el.style.opacity = "0";
          innerGroup.appendChild(el);
          this._lastHiddenEl = el;
          this._settleTailAppend(oldScrollHeight, true);
          return;
        }
      }
    }

    if (isGroupable(msg)) {
      const wrapper = buildMessageGroup([msg]);
      wrapper.style.opacity = "0";
      this._listEl.appendChild(wrapper);
      this._lastHiddenEl = wrapper;
      this._settleTailAppend(oldScrollHeight, true);
    } else {
      const el = buildMessageElement(msg);
      el.classList.add("message--ungrouped");
      el.style.opacity = "0";
      this._listEl.appendChild(el);
      this._lastHiddenEl = el;
      this._settleTailAppend(oldScrollHeight, true);
    }
  }

  /**
   * Reveal a hidden message element (appended via appendMessageHidden).
   * Pass the specific element captured at send time to avoid a race where
   * rapid successive sends overwrite the shared _lastHiddenEl slot.
   * For a new group: the box appears instantly and only the header fades in.
   * For a merged message: fades it in.
   */
  showLastHiddenMessage(target?: HTMLElement): void {
    const el = target ?? this._lastHiddenEl;
    if (!el) return;
    if (el === this._lastHiddenEl) this._lastHiddenEl = null;

    if (el.classList.contains("message-group-wrapper")) {
      const header = el.querySelector<HTMLElement>(".message-group__header");
      const avatar = el.querySelector<HTMLElement>(".message-group__avatar, .message-group__avatar-fallback");

      if (header) header.style.opacity = "0";
      if (avatar) avatar.style.opacity = "0";
      el.style.opacity = "";

      requestAnimationFrame(() => {
        if (header) {
          header.style.opacity = "";
          header.classList.add("msg-header--reveal");
        }
        if (avatar) {
          avatar.style.opacity = "";
          avatar.classList.add("msg-header--reveal");
        }
      });
    } else {
      el.style.opacity = "";
    }
  }

  /** Update one sender's display name in place. See {@link updateSenderNames}. */
  updateSenderName(senderId: string, displayName: string): void {
    this.updateSenderNames(new Map([[senderId, displayName]]));
  }

  /**
   * Update display names in place, keyed by Matrix user ID: group labels, and
   * reply previews still showing the raw ID.
   *
   * Writes the buffer as well as the DOM, for the reason `updateSenderAvatar`
   * does: a room renders before its members arrive, so the buffer holds raw IDs
   * and every windowed re-render would bring them back (#167). Takes the whole
   * member list at once so that a big room costs one pass over the messages,
   * not one per member.
   */
  updateSenderNames(names: ReadonlyMap<string, string>): void {
    if (names.size === 0) return;
    for (const m of this._messages) {
      const key = m.senderId ?? m.senderName;
      const name = names.get(key);
      if (name !== undefined && name !== m.senderName) {
        // Without a senderId the old name was the grouping key (and the
        // group's `data-sender`), so keep it as the ID.
        m.senderId = key;
        m.senderName = name;
      }
      const replyName = m.replyTo && names.get(m.replyTo.senderName);
      // Copied, not mutated: the app layer's preview cache shares the object.
      if (m.replyTo && replyName !== undefined) m.replyTo = { ...m.replyTo, senderName: replyName };
    }

    for (const wrapper of this._listEl.querySelectorAll<HTMLElement>(".message-group-wrapper")) {
      const name = names.get(wrapper.dataset.sender ?? "");
      const nameEl = wrapper.querySelector<HTMLElement>(".message-group__sender");
      if (name === undefined || !nameEl || nameEl.textContent === name) continue;
      nameEl.textContent = name;
      // The fallback's letter and color derive from the name.
      const avatar = buildFallbackAvatar(name);
      avatar.title = "View profile";
      wrapper.querySelector(".message-group__avatar-fallback")?.replaceWith(avatar);
    }
    for (const reply of this._listEl.querySelectorAll<HTMLElement>(".reply-preview[data-reply-sender]")) {
      const name = names.get(reply.dataset.replySender!);
      if (name !== undefined) setReplySender(reply, name);
    }
  }

  /**
   * Update the body text of an existing message in place.
   * Used to apply incoming edit events without re-rendering the whole timeline.
   */
  updateMessageBody(eventId: string, newBody: string, newHtmlBody?: string): void {
    const idx = this._messages.findIndex((m) => m.id === eventId);
    if (idx >= 0) {
      this._messages[idx].body = newBody;
      // Assigned unconditionally, `undefined` included: the edit's formatted
      // body is the whole truth about the new content, so an edit that strips
      // all formatting has to clear the stashed HTML too. Skipping the write
      // left the pre-edit markup in the buffer while the DOM below painted the
      // plain text, and the message reverted to its old rendering the next time
      // `setMessages`/`_cullWindow` rebuilt the group from `MessageData`.
      this._messages[idx].htmlBody = newHtmlBody;
    }
    const el = this.getMessageElementById(eventId);
    if (!el) return;
    const bodyEl = el.querySelector<HTMLElement>(".message__body");
    if (!bodyEl) return;
    // Re-render through the same path as the first render: assigning
    // textContent would drop the anchors it produced, leaving an edited
    // message's URLs as dead plain text, and an edit can make a message
    // emoji-only or stop it being one.
    renderMessageText(bodyEl, newBody, newHtmlBody);
    // Mark as edited if not already marked
    if (!el.querySelector(".message__edited-marker")) {
      const marker = document.createElement("span");
      marker.className = "message__edited-marker";
      marker.textContent = " (edited)";
      marker.title = "Click to view edit history";
      bodyEl.appendChild(marker);
    }
  }

  /** Swap a sender's fallback initial for their downloaded avatar.
   *
   *  Writes the URL back into the message buffer as well as the DOM — like
   *  `updateMessageBody` and `updateMessageMedia` do. Patching only the DOM was
   *  #55: `_cullWindow`/`_extendWindowUp` rebuild groups from `MessageData` via
   *  `buildMessageGroup`, so any avatar that arrived *after* its group was
   *  first rendered reverted to the initial-letter fallback on the next
   *  re-render — which the cull schedules ~120ms after a scroll settles, i.e.
   *  exactly when the user pages back through history. */
  updateSenderAvatar(sender: string, dataUrl: string): void {
    // `data-sender` is `senderId ?? senderName` (see buildMessageGroup), so
    // match on the same fallback chain rather than senderId alone.
    for (const m of this._messages) {
      if ((m.senderId ?? m.senderName) === sender) m.senderAvatarUrl = dataUrl;
    }
    const wrappers = this._listEl.querySelectorAll<HTMLElement>(`[data-sender="${CSS.escape(sender)}"]`);
    for (const wrapper of wrappers) {
      const fallback = wrapper.querySelector<HTMLElement>(".message-group__avatar-fallback");
      if (!fallback) continue;
      const img = document.createElement("img");
      img.className = "message-group__avatar";
      img.src = dataUrl;
      img.alt = "";
      img.setAttribute("aria-hidden", "true");
      if (isAnimatedUrl(dataUrl)) img.dataset.gif = "1";
      img.onerror = () => img.replaceWith(buildFallbackAvatar(sender));
      fallback.replaceWith(img);
    }
  }

  /** Returns the DOM element for the given message event ID, or null. */
  getMessageElementById(eventId: string): HTMLElement | null {
    return this._listEl.querySelector<HTMLElement>(`[data-message-id="${eventId}"]`);
  }

  /**
   * Whether a message with this ID is in the buffer — rendered or not. Unlike
   * {@link getMessageElementById}, a row windowed out of the DOM still counts.
   */
  hasMessage(eventId: string): boolean {
    return this._messages.some((m) => m.id === eventId);
  }

  // ── Read receipts ──────────────────────────────────────────────────────────

  /** Inject resolvers for avatar URLs and display names so receipts and the
   *  hover card can render real avatars/names without importing the app layer. */
  setReceiptResolvers(resolvers: UserResolvers): void {
    this._userResolvers = resolvers;
  }

  /** Replace the whole receipt state (initial seed on room open) and redecorate.
   *  Pass an empty list to clear (e.g. when the display setting is off). */
  setReadReceipts(list: { userId: string; eventId: string; ts: number | null }[]): void {
    this._receiptByUser.clear();
    for (const { userId, eventId, ts } of list) this._receiptByUser.set(userId, { eventId, ts });
    this._scheduleReceiptRender();
  }

  /** Apply one live receipt delta, moving the user's avatar if it advanced. */
  setReadReceipt(userId: string, eventId: string, ts: number | null): void {
    const prev = this._receiptByUser.get(userId);
    if (prev && prev.eventId === eventId) return;
    this._receiptByUser.set(userId, { eventId, ts });
    this._scheduleReceiptRender();
  }

  /** Swap in a freshly-downloaded avatar for a user's receipt chips. Mirrors
   *  `updateSenderAvatar`; called when a member's avatar finishes downloading. */
  updateReceiptAvatar(userId: string, dataUrl: string): void {
    const spans = this._listEl.querySelectorAll<HTMLElement>(
      `.read-receipt[data-receipt-user="${CSS.escape(userId)}"]`,
    );
    for (const span of spans) {
      const img = buildUserAvatar(userId, dataUrl);
      const first = span.firstElementChild;
      if (first) first.replaceWith(img);
      else span.appendChild(img);
    }
  }

  /** Queue one receipt reconciliation for the end of the current task.
   *
   *  Call it wherever the message buffer, the rendered window or receipt state
   *  changes, right at the change and before any early return, so that no exit
   *  path can skip it. Calling it is idempotent and the work is deferred, so a
   *  burst of changes in one task (opening a room, confirm → remove, a run of
   *  appends) costs one pass, and that pass sees the finished DOM.
   *
   *  It uses a microtask rather than requestAnimationFrame. Both run before the
   *  next paint, so neither leaves a frame with a stale avatar. A microtask also
   *  runs when the window is hidden, when rAF may be paused, and tests can
   *  flush it by awaiting a microtask. The cost: sync events that arrive as
   *  separate tasks get a pass each instead of one per frame. Reconciliation
   *  keeps those passes cheap: an index sync, a lookup per reader, and DOM
   *  writes only for clusters that changed. */
  private _scheduleReceiptRender(): void {
    if (this._receiptRenderQueued) return;
    // Nothing on screen and nothing to show: the pass would be a no-op.
    if (this._receiptByUser.size === 0 && this._receiptClusters.size === 0) return;
    this._receiptRenderQueued = true;
    queueMicrotask(() => {
      this._receiptRenderQueued = false;
      this._reconcileReceipts();
    });
  }

  /** Bring the receipt clusters on screen in line with receipt state. This
   *  diffs instead of tearing down. A cluster whose readers haven't changed is
   *  left alone, along with its node, its listeners and any open hover card.
   *  One whose readers changed is refilled in place. Only clusters with no
   *  readers left, or whose message is gone, are removed. */
  private _reconcileReceipts(): void {
    const wanted = this._wantedReceiptClusters();

    for (const [container, shown] of this._receiptClusters) {
      const host = container.parentElement;
      const id = host?.dataset.messageId;
      const want = id === undefined ? undefined : wanted.get(id);
      // Its message is gone (redacted, re-rendered, culled) or nobody is left on it.
      if (!want || want.host !== host) {
        container.remove();
        this._receiptClusters.delete(container);
        continue;
      }
      wanted.delete(id!);
      container.dataset.receiptEvent = id; // follows confirmMessage's rename
      const sig = readersSignature(want.readers);
      if (sig === shown.sig) continue;
      shown.readers = want.readers;
      shown.sig = sig;
      this._fillReceiptContainer(container, want.readers);
      // Refresh an open card in place rather than closing it under the pointer.
      if (this._userCard.anchor === container) this._showReceiptTooltip(container, want.readers);
    }

    for (const [id, { host, readers }] of wanted) {
      const container = this._buildReceiptContainer(id, readers);
      this._receiptClusters.set(container, { readers, sig: readersSignature(readers) });
      host.appendChild(container);
    }

    // The hovered cluster was removed, or a re-render took the hovered
    // reaction chip with it.
    this._userCard.closeIfDetached();
  }

  /** Where clusters should be: rendered message ID → its element and readers. */
  private _wantedReceiptClusters(): Map<string, { host: HTMLElement; readers: Reader[] }> {
    const out = new Map<string, { host: HTMLElement; readers: Reader[] }>();
    if (this._receiptByUser.size === 0) return out;
    this._receiptIndex.sync(this._messages);

    // The DOM decides what is rendered (not _renderStart/_renderEnd), so a
    // message whose append bailed before drawing anything is treated as off
    // screen. One walk, not a selector query per candidate. First match wins,
    // same as getMessageElementById.
    const rendered = new Map<string, HTMLElement>();
    for (const el of this._listEl.querySelectorAll<HTMLElement>("[data-message-id]")) {
      const id = el.dataset.messageId;
      if (id !== undefined && !rendered.has(id)) rendered.set(id, el);
    }
    const hostAt = (idx: number): HTMLElement | undefined => {
      const msg = this._messages[idx];
      return msg ? rendered.get(msg.id) : undefined;
    };

    const placed = this._receiptIndex.place(this._receiptByUser, (idx) => hostAt(idx) !== undefined);
    for (const [idx, readers] of placed) {
      out.set(this._messages[idx].id, { host: hostAt(idx)!, readers });
    }
    return out;
  }

  /** Build a cluster for `eventId`. The hover listeners read the cluster's
   *  current readers from `_receiptClusters` when they fire, so a refill never
   *  has to rebind them. */
  private _buildReceiptContainer(eventId: string, readers: Reader[]): HTMLElement {
    const container = document.createElement("div");
    container.className = "read-receipts";
    container.dataset.receiptEvent = eventId;
    // Themed hover card (not the native `title` tooltip) listing every reader.
    container.addEventListener("mouseenter", () => {
      const shown = this._receiptClusters.get(container);
      if (shown) this._showReceiptTooltip(container, shown.readers);
    });
    container.addEventListener("mouseleave", () => this._userCard.hide());
    this._fillReceiptContainer(container, readers);
    return container;
  }

  /** The bottom-right stack: up to MAX_RECEIPTS_SHOWN avatars, then a "…" chip
   *  when more readers exist. Hovering the group lists every reader + time. */
  private _fillReceiptContainer(container: HTMLElement, entries: Reader[]): void {
    container.replaceChildren();
    const shown = entries.slice(0, Timeline.MAX_RECEIPTS_SHOWN);
    for (const { userId } of shown) {
      const span = document.createElement("span");
      span.className = "read-receipt";
      span.dataset.receiptUser = userId;
      span.appendChild(buildUserAvatar(userId, this._userResolvers?.avatarUrl(userId)));
      container.appendChild(span);
    }

    if (entries.length > shown.length) {
      const chip = document.createElement("span");
      chip.className = "read-receipts__overflow";
      chip.textContent = "…";
      container.appendChild(chip);
    }
  }

  /** The reader list for a receipt cluster, each with the time they read. */
  private _showReceiptTooltip(
    anchor: HTMLElement,
    entries: { userId: string; ts: number | null }[],
  ): void {
    const title = entries.length === 1 ? "Read by" : `Read by ${entries.length}`;
    const rows = entries.map(({ userId, ts }) => ({
      userId,
      detail:
        ts == null
          ? undefined
          : new Date(ts).toLocaleString(undefined, {
              month: "short",
              day: "numeric",
              hour: "2-digit",
              minute: "2-digit",
            }),
    }));
    this._userCard.show(anchor, [title], rows);
  }

  /** Returns the `.message__body` element for a message by event ID, or null.
   *  The long-press sheet works from an event ID rather than the selection,
   *  since a press does not move the timeline's selected index. */
  getMessageBodyElementById(eventId: string): HTMLElement | null {
    return this.getMessageElementById(eventId)?.querySelector<HTMLElement>(".message__body") ?? null;
  }

  /** Returns the `.message__body` element for the currently selected message, or null. */
  getSelectedMessageBodyElement(): HTMLElement | null {
    if (this._selectedIndex < 0 || this._selectedIndex >= this._messages.length) return null;
    const msgEl = this._getMessageElement(this._selectedIndex);
    return msgEl?.querySelector<HTMLElement>(".message__body") ?? null;
  }

  /**
   * Swap out the src of an image/sticker message once the mxc:// content
   * has been downloaded and converted to a data URL.
   */
  /** Return all unique mxc:// URLs needed for unresolved inline custom emoji. */
  getPendingInlineEmojiUrls(): string[] {
    const imgs = this._listEl.querySelectorAll<HTMLImageElement>("img[data-mx-emoticon][data-mxc]");
    return [...new Set(Array.from(imgs).map((img) => img.dataset.mxc!))];
  }

  /** Swap in a data: URL for all inline custom emoji with the given mxc URL. */
  resolveInlineEmoji(mxcUrl: string, dataUrl: string): void {
    for (const img of this._listEl.querySelectorAll<HTMLImageElement>(`img[data-mxc]`)) {
      if (img.dataset.mxc === mxcUrl) img.src = dataUrl;
    }
  }

  updateMessageMedia(eventId: string, dataUrl: string): void {
    const idx = this._messages.findIndex((m) => m.id === eventId);
    if (idx >= 0) this._messages[idx].mediaUrl = dataUrl;
    const el = this.getMessageElementById(eventId);
    if (!el) return;
    const img = el.querySelector<HTMLImageElement>(".message__image, .message__sticker");
    if (!img) return;

    // Whether the box already reserves space (width/height attributes set at
    // render time from info.w/h). Captured before swapping src.
    const hasReserved = img.getAttribute("width") && img.getAttribute("height");

    // `settle` locks an unsized image to its decoded natural size and backfills
    // the buffer so windowed re-renders reserve the right height. It no longer
    // touches scrollTop: under `flex-direction: column-reverse` the browser
    // anchors the bottom, so media decoding/growing *above* the fold keeps the
    // read position stable for free (this is what previously caused a one-frame
    // shift each time an image settled — the residual "flicker"). Media is
    // delivered as Blob URLs that decode asynchronously, so settle runs both
    // synchronously (cached blobs) and on the `load` event.
    const settle = (): void => {
      if (!hasReserved && img.naturalWidth && img.naturalHeight) {
        img.width = img.naturalWidth;
        img.height = img.naturalHeight;
        // The explicit dimensions now reserve the box; drop the placeholder
        // min-height so it can't fight the real (often smaller) decoded size.
        img.classList.remove("message__image--unsized", "message__sticker--unsized");
        if (idx >= 0) {
          this._messages[idx].mediaWidth = img.naturalWidth;
          this._messages[idx].mediaHeight = img.naturalHeight;
        }
      }
    };

    img.src = dataUrl;
    settle(); // cached/decoded blobs change size now
    if (!img.complete) img.addEventListener("load", settle, { once: true });
  }

  /**
   * Replace the video affordance for `eventId` with an inline `<video>` player
   * that streams from `src` — a loopback media-server URL backed by a decrypted
   * temp file. WebKit streams it with HTTP Range support, so playback is
   * seekable and never loads the whole file into memory.
   *
   * If the media can't be loaded/decoded, the affordance is restored and
   * `onError` is invoked so the caller can fall back to the external player.
   */
  showInlineVideo(eventId: string, src: string, onError?: (detail?: string) => void): void {
    // Not in this timeline's DOM — fall back to the external player rather
    // than dead-ending. (A thread reply plays in the thread sheet's own row.)
    playVideoInline(this.getMessageElementById(eventId), src, onError);
  }

  /**
   * Remove a message from the timeline by event ID.
   * Used for optimistic redaction — removes from both the DOM and _messages array.
   * If the message was the only one in its group, the whole group wrapper is removed.
   * Adjusts _selectedIndex if needed.
   */
  removeMessage(eventId: string): void {
    const idx = this._messages.findIndex((m) => m.id === eventId);
    if (idx < 0) return;

    const wasSelected = this._selectedIndex === idx;
    const wasInWindow = idx >= this._renderStart && idx < this._renderEnd;

    // Adjust selection index accounting for the removal
    if (this._selectedIndex > idx) {
      this._selectedIndex--;
    } else if (this._selectedIndex === idx) {
      this._selectedIndex = -1;
    }

    // Adjust render window indices for the removal so they keep pointing at
    // the same content.
    if (idx < this._renderStart) {
      this._renderStart--;
      this._renderEnd--;
    } else if (idx < this._renderEnd) {
      this._renderEnd--;
    }

    this._messages.splice(idx, 1);
    // A removed message takes any receipt cluster on it along; this puts those
    // readers back on whatever they resolve to now.
    this._scheduleReceiptRender();

    if (!wasInWindow) {
      // Nothing to update in the DOM.
      if (wasSelected && this._messages.length > 0) {
        this._setSelected(Math.min(idx, this._messages.length - 1));
      }
      return;
    }

    const el = this.getMessageElementById(eventId);
    if (!el) return;

    const group = el.closest<HTMLElement>(".message-group");
    const wrapper = el.closest<HTMLElement>(".message-group-wrapper");

    if (wrapper && group) {
      const remaining = group.querySelectorAll<HTMLElement>("[data-message-id]");
      if (remaining.length <= 1) {
        // Last message in group — remove the whole wrapper
        wrapper.remove();
      } else {
        el.remove();
      }
    } else {
      // Ungrouped (system) message
      el.remove();
    }

    // Remove any time separators that now have no messages following them
    for (const sep of Array.from(this._listEl.querySelectorAll<HTMLElement>(".time-separator"))) {
      const next = sep.nextElementSibling;
      if (!next || next.classList.contains("time-separator")) {
        sep.remove();
      }
    }

    // If the deleted message was selected, move cursor to the next valid message
    if (wasSelected && this._messages.length > 0) {
      this._setSelected(Math.min(idx, this._messages.length - 1));
    }
  }

  /**
   * Promote an optimistic message to its real server-assigned event ID.
   * Call this when the send IPC resolves: updates both the DOM element's
   * data-message-id attribute and the internal _messages array so that
   * reactions, edits, and selection all target the real event ID.
   */
  confirmMessage(optimisticId: string, realEventId: string): void {
    // Race guard: if the homeserver's sync echo for this event arrived before
    // the send IPC resolved, a message keyed by the real event ID is already
    // rendered (the sync dedup checks all miss while the node still carries its
    // optimistic ID). Renaming the optimistic node would then leave two nodes
    // sharing one event ID — a permanent duplicate. Instead, drop the optimistic
    // node and keep the echo (it is the canonical copy, already in state).
    if (this._messages.some((m) => m.id === realEventId)) {
      this.removeMessage(optimisticId);
      return;
    }
    const idx = this._messages.findIndex((m) => m.id === optimisticId);
    if (idx >= 0) {
      this._messages[idx] = { ...this._messages[idx], id: realEventId };
      // Receipts name the real ID, so a reader of this message can only land on
      // it once the rename is in.
      this._scheduleReceiptRender();
    }
    const el = this.getMessageElementById(optimisticId);
    if (el) {
      el.dataset.messageId = realEventId;
    }
  }

  /**
   * Update the reaction bar for a message in-place.
   * If the message has no reaction bar yet, one is created and appended.
   * Passing an empty array removes the bar.
   */
  updateMessageReactions(eventId: string, reactions: ReactionGroup[]): void {
    // Keep internal cache in sync
    const idx = this._messages.findIndex((m) => m.id === eventId);
    if (idx >= 0) {
      this._messages[idx] = { ...this._messages[idx], reactions };
    }

    const el = this.getMessageElementById(eventId);
    if (!el) return;

    const bar = el.querySelector<HTMLElement>(".reaction-bar");
    if (reactions.length === 0) {
      bar?.remove();
    } else if (bar) {
      updateReactionBar(bar, reactions);
    } else {
      el.appendChild(createReactionBar(reactions));
    }
    // Removing or refilling the bar takes a hovered chip with it.
    this._userCard.closeIfDetached();
  }

  /**
  /**
   * Scroll to a message by event ID and briefly highlight it.
   * No-ops silently if the event ID is not in the rendered timeline.
   */
  scrollToMessage(eventId: string): boolean {
    // Look up first in the buffer — extend the rendered window if the message
    // is in `_messages` but outside `[_renderStart, _renderEnd)`.
    const idx = this._messages.findIndex((m) => m.id === eventId);
    if (idx < 0) return false;
    this._ensureInWindow(idx);

    const el = this.getMessageElementById(eventId);
    if (!el) return false;
    el.scrollIntoView({ block: "center" });
    // Synchronously update scroll state from the new scrollTop. WebKit fires the
    // scroll event asynchronously, so if we leave it stale, appendMessage or the
    // stick observer could see the old value and call _scrollToBottom(),
    // overriding the position we just set. A jump targets a specific message,
    // not the tail — disengage stick.
    this._scrolledUp = this._distanceFromBottom > 40;
    this._stickToBottom = false;
    this._prevScrollTop = this._el.scrollTop;
    this._updateJumpToLatestVisibility();
    // Select the message so keyboard navigation (j/k, r, e, etc.) targets it.
    this._setSelected(idx);
    el.classList.remove("message--highlight"); // reset if re-triggered
    // Force reflow so re-adding the class actually restarts the animation
    void el.offsetWidth;
    el.classList.add("message--highlight");
    el.addEventListener("animationend", () => el.classList.remove("message--highlight"), { once: true });
    return true;
  }

  /**
   * Count `replyId` as one more reply in the thread rooted at `rootId` — once:
   * a reply reported again (our own send returning, then its sync echo) is not
   * counted twice. Kept on the root's `MessageData`, not only its row, so a
   * windowed re-render does not put the count back (the #55 class of bug).
   */
  countThreadReply(rootId: string, replyId: string): void {
    if (this._countedThreadReplies.has(replyId)) return;
    const idx = this._messages.findIndex((m) => m.id === rootId);
    if (idx < 0) return;
    this._countedThreadReplies.set(replyId, rootId);
    this._setThreadReplyCount(idx, (this._messages[idx].threadReplyCount ?? 0) + 1);
  }

  /**
   * Take a counted reply back off its root's count — it was redacted. A reply
   * the count does not include (or no longer can find) is left alone.
   */
  uncountThreadReply(replyId: string): void {
    const rootId = this._countedThreadReplies.get(replyId);
    if (rootId === undefined) return;
    this._countedThreadReplies.delete(replyId);
    const idx = this._messages.findIndex((m) => m.id === rootId);
    if (idx < 0) return;
    this._setThreadReplyCount(idx, Math.max(0, (this._messages[idx].threadReplyCount ?? 0) - 1));
  }

  /**
   * The thread rooted at `rootId` has these replies, as just loaded with it —
   * the whole thread, where the room only ever had the replies inside its
   * loaded window — plus any counted while it loaded. None of them is counted
   * again.
   */
  setThreadReplies(rootId: string, replyIds: readonly string[]): void {
    const all = new Set(replyIds);
    for (const [reply, root] of this._countedThreadReplies) if (root === rootId) all.add(reply);
    for (const id of all) this._countedThreadReplies.set(id, rootId);
    const idx = this._messages.findIndex((m) => m.id === rootId);
    if (idx < 0 || (all.size === 0 && !this._messages[idx].isThreadRoot)) return;
    this._setThreadReplyCount(idx, all.size);
  }

  private _noteCountedReplies(msgs: readonly MessageData[]): void {
    for (const m of msgs) for (const id of m.threadReplyIds ?? []) this._countedThreadReplies.set(id, m.id);
  }

  private _setThreadReplyCount(idx: number, count: number): void {
    const msg = (this._messages[idx] = { ...this._messages[idx], isThreadRoot: true, threadReplyCount: count });
    const el = this.getMessageElementById(msg.id);
    if (!el) return;
    const indicator = buildThreadIndicator(el, msg.id, count);
    const existing = el.querySelector(".message__thread-indicator");
    if (existing) existing.replaceWith(indicator);
    else el.insertBefore(indicator, el.querySelector(".message__actions"));
  }

  /** Returns the last message-group-wrapper element, or null. */
  getLastGroupWrapper(): HTMLElement | null {
    const last = this._listEl.lastElementChild;
    return last?.classList.contains("message-group-wrapper") ? (last as HTMLElement) : null;
  }

  /**
   * Returns the element that was most recently appended via appendMessageHidden.
   * For a new group this is the .message-group-wrapper; for a merge it's the
   * .message inside the existing group. Used by the send animation to aim the
   * flying clone at the correct target.
   */
  getLastHiddenEl(): HTMLElement | null {
    return this._lastHiddenEl;
  }

  // ── Private ──────────────────────────────────────────────────────────────

  private _updateJumpToLatestVisibility(): void {
    const visible = this._inContextView || this._scrolledUp;
    this._jumpToLatestBtn.style.display = visible ? "block" : "none";
  }

  private _setSelected(index: number): void {
    // Remove previous highlight
    if (this._selectedIndex >= 0) {
      const prev = this._getMessageElement(this._selectedIndex);
      if (prev) {
        prev.classList.remove("message--selected");
        const prevGroup = prev.closest<HTMLElement>(".message-group");
        if (prevGroup) prevGroup.classList.remove("message-group--selected");
      }
    }

    this._selectedIndex = index;

    if (index < 0) return;

    // Ensure the target index is in the rendered window — extend if needed.
    // This lets keyboard navigation (j/k) cross window boundaries naturally.
    this._ensureInWindow(index);

    const el = this._getMessageElement(index);
    if (el) {
      el.classList.add("message--selected");
      const group = el.closest<HTMLElement>(".message-group");
      if (group) group.classList.add("message-group--selected");
      this._scrollIntoViewWithScrolloff(el);
    }
  }

  /**
   * Scroll the selected message element into view with a "scrolloff" margin,
   * similar to vim's scrolloff option. Ensures the target element has at least
   * SCROLLOFF_PX of padding on the near edge within the scrollable container,
   * so the selected message is never flush against the viewport edge.
   * If the element is already fully within the scrolloff zone, no scroll occurs.
   */
  private _scrollIntoViewWithScrolloff(el: HTMLElement): void {
    const SCROLLOFF_PX = 80; // ~2-3 message rows of padding
    const containerRect = this._el.getBoundingClientRect();
    const elRect = el.getBoundingClientRect();

    const topEdge = elRect.top - containerRect.top;
    const bottomEdge = elRect.bottom - containerRect.top;
    const containerHeight = containerRect.height;

    if (topEdge < SCROLLOFF_PX) {
      // Element is too close to (or above) the top — scroll up
      this._el.scrollTop -= SCROLLOFF_PX - topEdge;
    } else if (bottomEdge > containerHeight - SCROLLOFF_PX) {
      // Element is too close to (or below) the bottom — scroll down
      this._el.scrollTop += bottomEdge - (containerHeight - SCROLLOFF_PX);
    }
    // If already within the scrolloff zone, no adjustment needed
  }

  /** Find the DOM element for a message by its index in _messages. */
  private _getMessageElement(index: number): HTMLElement | null {
    if (index < 0 || index >= this._messages.length) return null;
    const id = this._messages[index].id;
    return this._listEl.querySelector<HTMLElement>(`[data-message-id="${id}"]`);
  }

  /**
   * Insert a `── NEW ──` separator in the DOM before the first unread message.
   * Relies on `_unreadCount` and the rendered `[data-message-id]` elements.
   */
  private _insertUnreadSeparator(): void {
    if (this._unreadCount <= 0 || this._messages.length === 0) return;
    // Remove any stale separator from a previous load
    this._listEl.querySelector(".unread-separator")?.remove();

    const firstUnreadIndex = Math.max(0, this._messages.length - this._unreadCount);
    // If the unread region falls entirely outside the rendered window, extend
    // the window backward so the separator can be anchored to a real DOM node.
    if (firstUnreadIndex < this._renderStart) {
      this._renderStart = Math.max(0, firstUnreadIndex - Timeline.RENDER_CHUNK);
      this._renderAll();
    }
    const firstUnreadMsg = this._messages[firstUnreadIndex];
    if (!firstUnreadMsg) return;

    const msgEl = this._listEl.querySelector<HTMLElement>(
      `[data-message-id="${firstUnreadMsg.id}"]`
    );
    if (!msgEl) return;

    // The message element lives inside a .message-group or .message--ungrouped.
    // Insert the separator before whichever top-level node contains the message.
    let insertBefore: HTMLElement = msgEl;
    while (insertBefore.parentElement && insertBefore.parentElement !== this._listEl) {
      insertBefore = insertBefore.parentElement;
    }

    const sep = document.createElement("div");
    sep.className = "unread-separator";
    sep.setAttribute("role", "separator");
    sep.setAttribute("aria-label", "New messages");
    sep.textContent = "── new messages ──";
    this._listEl.insertBefore(sep, insertBefore);
  }

  private _renderAll(): void {
    revokeActiveBlobUrls();
    this._listEl.innerHTML = "";
    const slice = this._messages.slice(this._renderStart, this._renderEnd);
    const groups = groupMessages(slice);
    const fragment = document.createDocumentFragment();
    for (const entry of groups) {
      if (Array.isArray(entry)) {
        fragment.appendChild(buildMessageGroup(entry));
      } else if ("type" in entry && entry.type === "time-separator") {
        fragment.appendChild(buildTimeSeparator(entry.timestamp));
      } else {
        // Ungrouped (system) message
        const el = buildMessageElement(entry as MessageData);
        el.classList.add("message--ungrouped");
        fragment.appendChild(el);
      }
    }
    this._listEl.appendChild(fragment);

    this._paintSelection();

    // The rebuild above wiped every receipt cluster, and the full-render paths
    // (setMessages, cull, ensureInWindow) all come through here.
    this._scheduleReceiptRender();
  }

  /** Put the selected highlight back on the selected row, if it is rendered. */
  private _paintSelection(): void {
    if (this._selectedIndex < this._renderStart || this._selectedIndex >= this._renderEnd) return;
    const el = this._getMessageElement(this._selectedIndex);
    el?.classList.add("message--selected");
    el?.closest(".message-group")?.classList.add("message-group--selected");
  }

  private _scrollToBottom(): void {
    // column-reverse: the live tail is scrollTop 0.
    this._el.scrollTop = 0;
    this._scrolledUp = false;
    this._stickToBottom = true;
    this._prevScrollTop = 0;
    this._updateJumpToLatestVisibility();
  }

  /** Distance in px from the live tail (bottom). 0 = pinned to the newest message.
   *  Under `flex-direction: column-reverse` scrollTop is 0 at the bottom and goes
   *  negative scrolling up, so distance-from-bottom is simply -scrollTop. */
  private get _distanceFromBottom(): number {
    return -this._el.scrollTop;
  }

  /** Distance in px from the oldest rendered message (top). 0 = at the very top. */
  private get _distanceFromTop(): number {
    return this._el.scrollHeight - this._el.clientHeight + this._el.scrollTop;
  }

  /** Build a DocumentFragment of grouped message DOM for `msgs`. Shared by
   *  prepend/append/extend; grouping is computed over the given slice only, and
   *  `_joinAt` then mends the seam with the rows already on screen. */
  private _buildGroupedFragment(msgs: MessageData[]): DocumentFragment {
    const groups = groupMessages(msgs);
    const fragment = document.createDocumentFragment();
    for (const entry of groups) {
      if (Array.isArray(entry)) {
        fragment.appendChild(buildMessageGroup(entry));
      } else if ("type" in entry && entry.type === "time-separator") {
        fragment.appendChild(buildTimeSeparator(entry.timestamp));
      } else {
        const el = buildMessageElement(entry as MessageData);
        el.classList.add("message--ungrouped");
        fragment.appendChild(el);
      }
    }
    return fragment;
  }

  /** Render the buffer from `newStart` up to the window's top edge, above it. */
  private _insertOlder(newStart: number): void {
    const seam = this._renderStart;
    this._renderStart = newStart;
    const fragment = this._buildGroupedFragment(this._messages.slice(newStart, seam));
    this._listEl.insertBefore(fragment, this._listEl.firstChild);
    this._joinAt(seam, "newer");
    this._paintSelection();
  }

  /** Render the buffer from the window's bottom edge up to `newEnd`, below it. */
  private _insertNewer(newEnd: number): void {
    const seam = this._renderEnd;
    this._renderEnd = newEnd;
    this._listEl.appendChild(this._buildGroupedFragment(this._messages.slice(seam, newEnd)));
    this._joinAt(seam, "older");
    this._paintSelection();
  }

  /** Slices are grouped on their own, so where two meet (just before buffer
   *  index `seam`) do what `groupMessages` does within one: a separator over a
   *  long gap, or a single box for one sender's run. `keep` is the box that was
   *  already on screen; the new rows move into it. */
  private _joinAt(seam: number, keep: "older" | "newer"): void {
    const older = this._messages[seam - 1];
    const newer = this._messages[seam];
    if (!older || !newer) return;
    const olderBox = this.getMessageElementById(older.id)?.closest<HTMLElement>(".message-group");
    const newerRow = this.getMessageElementById(newer.id);
    if (!newerRow) return;
    const entries = groupMessages([older, newer]);
    if (entries.length === 1) {
      const newerBox = newerRow.closest<HTMLElement>(".message-group");
      if (!olderBox || !newerBox || olderBox === newerBox) return;
      if (keep === "older") {
        olderBox.append(...rowsIn(newerBox));
      } else {
        newerRow.before(...rowsIn(olderBox));
        // The label carries the time of the run's first message.
        newerBox.querySelector(".message-group__header")
          ?.replaceWith(olderBox.querySelector(".message-group__header")!);
      }
      (keep === "older" ? newerBox : olderBox).closest(".message-group-wrapper")?.remove();
    } else if (entries.length === 3) {
      const top = newerRow.closest(".message-group-wrapper") ?? newerRow;
      this._listEl.insertBefore(buildTimeSeparator(newer.timestamp), top);
    }
  }

  /** First message element visible from the top of the viewport, with its offset
   *  relative to the scroll container's top edge. Used for cull re-anchoring. */
  private _firstVisibleMessage(): { id: string; top: number } | null {
    const containerTop = this._el.getBoundingClientRect().top;
    const els = this._listEl.querySelectorAll<HTMLElement>("[data-message-id]");
    for (const el of els) {
      const r = el.getBoundingClientRect();
      if (r.bottom > containerTop) {
        return { id: el.dataset.messageId!, top: r.top - containerTop };
      }
    }
    return null;
  }

  /** Current viewport-relative top of a message by id, or null if not rendered. */
  private _viewportTopOf(id: string): number | null {
    const el = this.getMessageElementById(id);
    if (!el) return null;
    return el.getBoundingClientRect().top - this._el.getBoundingClientRect().top;
  }

  // ── Windowed rendering ───────────────────────────────────────────────────

  private _handleScrollNearTop(): void {
    // Rows already fetched come first, enough to fill the margin. Inserting at
    // the top is anchored by `column-reverse` with no scrollTop write, so it stays
    // smooth under a fast fling — no momentum to fight.
    while (this._renderStart > 0) {
      this._extendWindowUp();
      if (this._distanceFromTop >= this._el.clientHeight) {
        // Done, unlike a fetch — and a fling can cross all of it in one event.
        this._scrollTopFired = false;
        return;
      }
    }
    // Reached the oldest rendered message: a real server fetch starts. The
    // prepend that follows inserts at the top and is anchored by `column-reverse`
    // with no scrollTop write — nothing for WebKit's momentum engine to clobber.
    this._onScrollTopCallback?.();
  }

  private _handleScrollNearBottom(): void {
    // As above, but the latch stays set until the reader is seen outside the
    // margin: when a fling has overshot the bottom edge, WebKit shows (and
    // reports) the new tail for a frame before it applies the write in
    // _extendWindowDown, and that must not count as another arrival.
    while (this._renderEnd < this._messages.length) {
      this._extendWindowDown();
      if (this._distanceFromBottom >= this._el.clientHeight) return;
    }
    if (this._inContextView) this._onScrollBottomCallback?.();
  }

  /** Render an additional chunk of older messages from the buffer at the top of
   *  the DOM. Incremental (insertBefore, no teardown) so `column-reverse` anchors
   *  the bottom and the viewport stays put with no scrollTop write — the up
   *  direction is clobber-free. The over-cap trim is deferred to settle. */
  private _extendWindowUp(): void {
    const newStart = Math.max(0, this._renderStart - Timeline.RENDER_CHUNK);
    if (newStart === this._renderStart) return;
    this._insertOlder(newStart);
    // Newly-rendered older messages may be a receipt target.
    this._scheduleReceiptRender();
    this._scheduleCull();
  }

  /** Render an additional chunk of newer messages at the bottom of the DOM. This
   *  is the DOWN direction: under `column-reverse` appending at the bottom would
   *  make the viewport follow the new tail, so we compensate scrollTop by the
   *  added height to keep the reading position fixed. A fling survives it: rows
   *  added below leave the distance from the top alone, which is what WebKit's
   *  deceleration counts from (see _scheduleCull). The over-cap trim is deferred
   *  to settle. */
  private _extendWindowDown(): void {
    const newEnd = Math.min(this._messages.length, this._renderEnd + Timeline.RENDER_CHUNK);
    if (newEnd === this._renderEnd) return;
    const oldH = this._el.scrollHeight;
    this._insertNewer(newEnd);
    this._el.scrollTop -= this._el.scrollHeight - oldH;
    this._prevScrollTop = this._el.scrollTop;
    // Newly-rendered newer messages may be a receipt target. Clusters are
    // position:absolute (out of flow), so placing them can't perturb the
    // scrollTop compensation above.
    this._scheduleReceiptRender();
    this._scheduleCull();
  }

  /** Trim the rendered window back to MAX_RENDERED once the scroll has settled.
   *
   *  Trimming the *bottom* (the end left behind when paging history up) needs a
   *  scrollTop write to stay anchored under `column-reverse`. If WebKit is
   *  decelerating a fling, it applies that write and on the next frame carries on
   *  along its own course, which on iOS is counted from the top of the content.
   *  Removing rows below the reader leaves that course right. Changing the height
   *  above them in the same commit does not: a cull that re-rendered a window
   *  re-centered on the reader threw them up by the height it had added there,
   *  and near enough to the new top to extend, cull and jump again (#167). So:
   *
   *  - _cullWindow only removes rows, and at one end per pass.
   *  - It still waits for the scroll to go quiet, because the write is a frame or
   *    more behind the fling, and media settling above can share its commit.
   *    Until then the window may exceed the cap, which is DOM-size housekeeping,
   *    not correctness.
   *
   *  Quiet is no scroll event for CULL_QUIET_MS and then for CULL_QUIET_FRAMES
   *  frames. The time alone is not enough: scroll events come with frames, and
   *  while the page is busy a fling can cover thousands of pixels without one. */
  private _scheduleCull(): void {
    this._cancelCull();
    this._cullTimer = setTimeout(() => {
      this._cullTimer = null;
      this._cullAfterFrames(Timeline.CULL_QUIET_FRAMES);
    }, Timeline.CULL_QUIET_MS);
  }

  private _cullAfterFrames(frames: number): void {
    // A hidden page draws no frames, and nobody is scrolling it.
    if (frames > 0 && !document.hidden) {
      this._cullFrame = requestAnimationFrame(() => {
        this._cullFrame = null;
        this._cullAfterFrames(frames - 1);
      });
    } else {
      this._cullWindow();
    }
  }

  private get _cullPending(): boolean {
    return this._cullTimer !== null || this._cullFrame !== null;
  }

  private _cancelCull(): void {
    if (this._cullTimer !== null) clearTimeout(this._cullTimer);
    if (this._cullFrame !== null) cancelAnimationFrame(this._cullFrame);
    this._cullTimer = null;
    this._cullFrame = null;
  }

  /** Trim the window toward MAX_RENDERED, keeping it centered on the message at
   *  the top of the viewport. Rows are only ever removed, never re-rendered, and
   *  from one end per pass; the other end follows in the next. See
   *  _scheduleCull for why. */
  private _cullWindow(): void {
    const over = this._renderEnd - this._renderStart - Timeline.MAX_RENDERED;
    if (over <= 0) return;
    // Anchor on the message currently at the top of the viewport so its on-screen
    // position is preserved across the trim.
    const pivot = this._firstVisibleMessage();
    const pivotIdx = pivot ? this._messages.findIndex((m) => m.id === pivot.id) : -1;
    const center = pivotIdx >= 0 ? pivotIdx : this._renderStart;
    const half = Math.floor(Timeline.MAX_RENDERED / 2);

    const below = Math.min(over, this._renderEnd - (center + half));
    if (below > 0) {
      this._trimRows("bottom", below);
      // Re-anchor: the reader is now that much nearer the bottom.
      const after = pivot && this._viewportTopOf(pivot.id);
      if (pivot && after !== null) {
        this._el.scrollTop += after - pivot.top;
        this._prevScrollTop = this._el.scrollTop;
      }
      if (below < over) this._scheduleCull();
    } else {
      // The top needs no scrollTop write: `column-reverse` holds the bottom.
      this._trimRows("top", over);
    }
    // Receipts on a trimmed row move to one still on screen.
    this._scheduleReceiptRender();
  }

  /** Remove the outermost `count` rows at one end of the window, with any box
   *  they empty and any separator left at the edge. */
  private _trimRows(edge: "top" | "bottom", count: number): void {
    const top = edge === "top";
    const dropped = top
      ? this._messages.slice(this._renderStart, this._renderStart + count)
      : this._messages.slice(this._renderEnd - count, this._renderEnd);
    if (top) this._renderStart += count;
    else this._renderEnd -= count;

    const ids = new Set(dropped.map((m) => m.id));
    let entry = top ? this._listEl.firstElementChild : this._listEl.lastElementChild;
    while (entry) {
      const next = top ? entry.nextElementSibling : entry.previousElementSibling;
      const rows = rowsIn(entry);
      const gone = rows.filter((row) => ids.has(row.dataset.messageId!));
      if (gone.length < rows.length) {
        gone.forEach(dropElement);
        const label = entry.querySelector<HTMLElement>(".message-group__timestamp");
        if (top && gone.length > 0 && label) stampGroup(label, this._messages[this._renderStart].timestamp);
        if (!entry.querySelector(".message--selected")) {
          entry.querySelector(".message-group--selected")?.classList.remove("message-group--selected");
        }
        break;
      }
      dropElement(entry);
      entry = next;
    }
  }

  /** Ensure `idx` (a position in the full buffer) is within the rendered window.
   *  If not, set the window to include it (plus a margin), capped at MAX_RENDERED,
   *  and re-render. The caller positions the viewport afterward (scrollIntoView),
   *  so no scroll compensation is done here. Returns true if the window changed. */
  private _ensureInWindow(idx: number): boolean {
    if (idx < 0 || idx >= this._messages.length) return false;
    if (idx >= this._renderStart && idx < this._renderEnd) return false;

    const margin = Timeline.RENDER_CHUNK;
    if (idx < this._renderStart) {
      this._renderStart = Math.max(0, idx - margin);
      this._renderEnd = Math.min(this._messages.length, this._renderStart + Timeline.MAX_RENDERED);
    } else {
      this._renderEnd = Math.min(this._messages.length, idx + 1 + margin);
      this._renderStart = Math.max(0, this._renderEnd - Timeline.MAX_RENDERED);
    }
    this._renderAll();
    return true;
  }

  /**
   * Instant scroll to bottom (so layout is accurate for measurements) with a
   * visual counter-animation that hides the jump. The transform is deferred to
   * the next rAF so that callers can still call getBoundingClientRect() on
   * newly appended elements in the same synchronous execution context and get
   * accurate positions.
   */
  private _scrollAnimated(): void {
    const prevScrollTop = this._el.scrollTop;
    // column-reverse: the live tail is scrollTop 0. `delta` is how far we jumped
    // (prevScrollTop is negative when scrolled up, so 0 - prev > 0).
    this._el.scrollTop = 0;
    this._scrolledUp = false;
    this._stickToBottom = true;
    this._prevScrollTop = 0;
    const delta = -prevScrollTop;
    if (delta <= 0) return;

    // Defer the visual counter-offset so measurements in the current frame are clean
    requestAnimationFrame(() => {
      this._listEl.style.transition = "none";
      this._listEl.style.transform = `translateY(${delta}px)`;
      requestAnimationFrame(() => {
        this._listEl.style.transition = "transform 260ms cubic-bezier(0.25, 0.46, 0.45, 0.94)";
        this._listEl.style.transform = "translateY(0)";
      });
      if (this._scrollAnimCleanupTimer !== null) clearTimeout(this._scrollAnimCleanupTimer);
      this._scrollAnimCleanupTimer = setTimeout(() => {
        this._scrollAnimCleanupTimer = null;
        this._listEl.style.transition = "";
        this._listEl.style.transform = "";
      }, 300);
    });
  }
}
