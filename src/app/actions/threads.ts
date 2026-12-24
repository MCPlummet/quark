// Thread actions: opening and closing the thread panel, and sending into it.
//
// "Composing into thread X" is exactly one fact: `AppState.threadRootEventId`.
// Every send path reads it; `openThread` and `closeThread` are the only writers
// and they move the panel, the dimmed layout, the active panel and the compose
// banner with it. There is no second flag on the banner or the timeline to fall
// out of step — the split that left #131's reporter posting into a thread they
// believed they had left.

import { AppState } from "../state.js";
import { isMobile, closeDrawer } from "../mobile.js";

import { getEvent, getThreadTimeline, sendThreadReplyIpc } from "../../ipc/index.js";
import type { ThreadTimeline, TimelineEvent } from "../../ipc/types.js";
import type { ThreadMessageData, ThreadRootData } from "../../ui/ThreadView.js";

import { showError } from "../../ui/NotificationToast.js";

import {
  getComponents,
  _ownSentEventIds,
  prepareOutgoingBody,
  replyPreviewFor,
  stripReplyFallback,
  timelineEventToThreadMessage,
  _applyEdits,
  _downloadMessageImages,
  _downloadInlineEmoji,
} from "./context.js";
import { armReply, armedReply, disarmReply, refreshComposeBanner, setThreadSnippet } from "./compose_target.js";
import { isUndecryptable, nothingDecrypted, roomKeysMark, roomKeysSince } from "../room_keys.js";
import type { ReplyPreviewData } from "../../ui/ReplyPreview.js";

/** Class on `.quark-layout` while a thread is open: dims everything but the
 *  thread panel and the compose box, and freezes the room timeline. */
export const THREAD_FOCUS_CLASS = "quark-layout--thread-focus";

/**
 * The open thread's events (root first) as fetched with it, plus our own
 * replies once their send has returned. Thread replies never enter
 * `currentTimeline` when loaded with the thread, so reply and lookup paths
 * search here as well — otherwise replying to an older thread message found
 * nothing and silently did nothing.
 */
let _threadEvents: TimelineEvent[] = [];

/**
 * Our own thread replies still being sent, by provisional row ID. Kept here
 * because the panel forgets its rows when it closes: behind a homeserver rate
 * limit a send can take seconds, and a thread closed and reopened meanwhile
 * lost the reply — its row went with the panel, and its sync echo, being our
 * own, is suppressed.
 */
const _sendingReplies = new Map<string, { rootId: string; msg: ThreadMessageData }>();
/** Keeps provisional IDs apart when two sends share a millisecond. */
let _sendSeq = 0;

/**
 * Thread replies that failed to send, by thread root, until that thread's
 * composer can take them back. A failure can come long after the send, behind
 * a rate limit; putting the text into whatever composer was current by then
 * put it in another room's, or the room's own once the thread was closed — one
 * Enter from posting it there, with no thread banner to say otherwise.
 */
const _unsentReplies = new Map<string, { bodies: string[]; quote: ReplyPreviewData | null }>();

/** The open thread's own events, root first. Empty when no thread is open. */
export function openThreadEvents(): readonly TimelineEvent[] {
  return _threadEvents;
}

/** An event the client has loaded — in the room buffer or the open thread. */
export function findLoadedEvent(eventId: string): TimelineEvent | undefined {
  return (
    AppState.get("currentTimeline").find((e) => e.event_id === eventId && !e.is_edit) ??
    _threadEvents.find((e) => e.event_id === eventId)
  );
}

/**
 * Whether `eventId` belongs to the open thread: its root, or one of its
 * replies (loaded with it, arrived live, or just sent from here). False when no
 * thread is open.
 */
export function isInOpenThread(eventId: string): boolean {
  const root = AppState.get("threadRootEventId");
  if (!root) return false;
  if (eventId === root) return true;
  if (_threadEvents.some((e) => e.event_id === eventId)) return true;
  if (AppState.get("currentTimeline").some((e) => e.event_id === eventId && e.thread_root === root)) return true;
  // Rows only the panel knows about: our own reply between send and confirm.
  return getComponents().threadView?.hasMessage(eventId) ?? false;
}

/**
 * The room's copy of an event, as the room draws it: its latest edit applied
 * (edits sit in the buffer as events of their own) and the reactions it has
 * gathered live. Undefined when the room has not loaded it.
 */
function roomCopy(eventId: string): TimelineEvent | undefined {
  const own = AppState.get("currentTimeline").filter(
    (e) => e.event_id === eventId || (e.is_edit && e.relates_to_event_id === eventId),
  );
  return _applyEdits(own).find((e) => e.event_id === eventId);
}

function rootSnippet(e: TimelineEvent | undefined): string {
  if (!e) return "";
  const body = e.in_reply_to ? stripReplyFallback(e.body, e.formatted_body ?? undefined).body : e.body;
  return body.slice(0, 80);
}

function rootData(rootId: string, e: TimelineEvent | undefined): ThreadRootData {
  if (e) return timelineEventToThreadMessage(e, AppState.get("currentTimeline"));
  // Opened from outside the loaded window (a notification, a search hit): the
  // root arrives with the thread.
  return { id: rootId, senderName: "", timestamp: "", body: "loading…" };
}

/** Dim the rest of the layout and route keys to the thread — or undo both. */
function setThreadFocus(on: boolean): void {
  const { mainLayout } = getComponents();
  mainLayout?.classList.toggle(THREAD_FOCUS_CLASS, on);
  if (on) AppState.set("activePanel", "thread");
  else if (AppState.get("activePanel") === "thread") AppState.set("activePanel", "timeline");
}

/**
 * Open the thread rooted at `eventId`. Opening the thread that is already open
 * only brings it forward — rebuilding it threw away the reader's place and
 * snapped a long thread back to its top (#131). `focusEventId` scrolls to (and
 * flashes) one of its replies once loaded.
 */
export async function openThread(eventId: string, opts: { focusEventId?: string } = {}): Promise<void> {
  const roomId = AppState.get("currentRoomId");
  if (!roomId) return;
  const { timeline, threadView } = getComponents();

  if (AppState.get("threadRootEventId") === eventId && threadView.rootId === eventId) {
    AppState.set("activePanel", "thread");
    if (opts.focusEventId) threadView.scrollToMessage(opts.focusEventId);
    return;
  }
  // Switching threads: leave the old one completely first.
  if (AppState.get("threadRootEventId")) closeThread();

  // Mobile is one-overlay-at-a-time: opening a thread pulls focus away from
  // the drawer.
  if (isMobile()) closeDrawer();

  // A reply armed on the main timeline is a reply in the room, not in this
  // thread. Sending it into the thread would quote an event the thread does not
  // contain, so drop it — the banner is about to say "thread", not "reply".
  disarmReply();

  // The header stands in for the root's row in the room, so it is drawn from
  // the room's copy of the root.
  const rootEvent = roomCopy(eventId);
  _threadEvents = rootEvent ? [rootEvent] : [];
  setThreadSnippet(rootSnippet(rootEvent));
  AppState.set("threadRootEventId", eventId);
  threadView.open(rootData(eventId, rootEvent));
  setThreadFocus(true);
  refreshComposeBanner();
  restoreUnsentReply(eventId);

  const keysMark = roomKeysMark();
  let loaded: ThreadTimeline;
  try {
    loaded = await getThreadTimeline(roomId, eventId);
  } catch (err) {
    // Leave the thread entirely. Keeping `threadRootEventId` set with nothing
    // on screen is how a failed load used to swallow every later message.
    if (AppState.get("threadRootEventId") === eventId) closeThread();
    showError(`Failed to load thread: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  // Closed, switched or the room changed while loading.
  if (AppState.get("threadRootEventId") !== eventId || AppState.get("currentRoomId") !== roomId) return;
  const { events, complete } = loaded;

  // The backend returns the root along with its replies; it is the panel's
  // header, not one of the replies (it used to be drawn twice and counted).
  // The room's copy stays the header when there is one: the backend's has no
  // edits applied and no reactions, and swapping it in put an edited root back
  // to its first wording.
  // Unless the room's could not be decrypted when it was loaded.
  const loadedRoot = events.find((e) => e.event_id === eventId);
  let root = rootEvent && !(loadedRoot && isUndecryptable(rootEvent)) ? rootEvent : loadedRoot;
  const replies = events.filter((e) => e.event_id !== eventId && !e.is_edit);
  if (!root) {
    // The backend could not read it with the replies: try once more alone.
    root = (await getEvent(roomId, eventId).catch(() => null)) ?? undefined;
    if (AppState.get("threadRootEventId") !== eventId) return;
  }
  _threadEvents = root ? [root, ...replies] : [...replies];

  if (root && root !== rootEvent) {
    setThreadSnippet(rootSnippet(root));
    threadView.updateRoot(timelineEventToThreadMessage(root, _threadEvents, AppState.get("currentTimeline")));
    refreshComposeBanner();
  }
  threadView.setReplies(
    replies.map((e) => timelineEventToThreadMessage(e, _threadEvents, AppState.get("currentTimeline"))),
    { olderMissing: !complete },
  );
  // Ours still on their way, after the ones that have landed.
  for (const sending of _sendingReplies.values()) {
    if (sending.rootId === eventId) threadView.appendReply(sending.msg);
  }
  // The whole thread is here now; the room only ever counted the replies in
  // its loaded window. Not so when only its newest replies could be read: the
  // room's count, from the server's summary, is then the better number.
  if (complete) timeline.setThreadReplies(eventId, replies.map((e) => e.event_id));
  _downloadMessageImages(events, {
    updateMessageMedia: (id: string, url: string) => threadView.updateMessageMedia(id, url),
  });
  // Custom emoji render with their mxc:// parked in data-mxc until resolved.
  _downloadInlineEmoji(threadView);
  if (opts.focusEventId) threadView.scrollToMessage(opts.focusEventId);
  if (roomKeysSince(keysMark, roomId)) void refreshOpenThreadForKeys();
}

/** The thread root a key refresh is running for, or null. */
let _keyRefreshFor: string | null = null;

/**
 * Read the open thread again after its room received keys, and redraw in place
 * the messages they decrypted. The panel holds its own copy of the thread, and
 * opening a thread that is already open does not load it again, so without this
 * a reply stayed undecryptable until the thread was closed (#203).
 */
export async function refreshOpenThreadForKeys(): Promise<void> {
  const roomId = AppState.get("currentRoomId");
  const rootId = AppState.get("threadRootEventId");
  if (!roomId || !rootId || _keyRefreshFor === rootId) return;
  const stillOpen = () => AppState.get("threadRootEventId") === rootId && AppState.get("currentRoomId") === roomId;

  _keyRefreshFor = rootId;
  try {
    let keysMark: number;
    do {
      if (!_threadEvents.some(isUndecryptable)) return;
      keysMark = roomKeysMark();
      const { events } = await getThreadTimeline(roomId, rootId);
      if (!stillOpen()) return;
      _applyDecryptedToThread(events);
    } while (roomKeysSince(keysMark, roomId));
  } catch {
    // Non-fatal: the panel keeps what it shows, and the next keys try again.
    // (The backend has already retried a network failure a few times.)
  } finally {
    if (_keyRefreshFor === rootId) _keyRefreshFor = null;
  }
}

/** Put the events of `fetched` that the open thread holds undecryptable, and
 *  that are readable now, in their place. */
function _applyDecryptedToThread(fetched: readonly TimelineEvent[]): void {
  if (nothingDecrypted(_threadEvents, fetched)) return;
  const { threadView } = getComponents();
  const readable = new Map(fetched.filter((e) => !isUndecryptable(e)).map((e) => [e.event_id, e]));
  const decrypted: TimelineEvent[] = [];
  const edits: TimelineEvent[] = [];
  _threadEvents = _threadEvents.flatMap((held) => {
    const now = isUndecryptable(held) ? readable.get(held.event_id) : undefined;
    if (!now) return [held];
    // An edit looks like a message until it is decrypted; then it has no row.
    (now.is_edit ? edits : decrypted).push(now);
    return now.is_edit ? [] : [now];
  });

  for (const e of edits) {
    threadView.removeMessage(e.event_id);
    if (e.relates_to_event_id) applyEditToOpenThread(e.relates_to_event_id, e.body, e.formatted_body ?? undefined);
  }
  for (const e of decrypted) {
    threadView.replaceMessage(timelineEventToThreadMessage(e, _threadEvents, AppState.get("currentTimeline")));
    if (e.event_id === AppState.get("threadRootEventId")) {
      setThreadSnippet(rootSnippet(e));
      refreshComposeBanner();
    }
  }
  _downloadMessageImages(decrypted, {
    updateMessageMedia: (id: string, url: string) => threadView.updateMessageMedia(id, url),
  });
  _downloadInlineEmoji(threadView);
}

/**
 * Close the open thread, completely: the panel, the dimmed layout, the banner,
 * the routing of sends — and a reply armed inside it. Every close affordance
 * (the panel's [x], the backdrop, the banner's [x], Esc, `t`, Android back,
 * switching rooms, replying to a message outside the thread) lands here.
 */
export function closeThread(): void {
  const { threadView } = getComponents();
  const replyTo = AppState.get("replyToEventId");
  if (replyTo && isInOpenThread(replyTo)) disarmReply();
  AppState.set("threadRootEventId", null);
  _threadEvents = [];
  threadView.close();
  setThreadFocus(false);
  refreshComposeBanner();
}

/**
 * Show an edit in the open thread, when it edits one of the thread's messages.
 * The root's row in the room is hidden behind the panel's header while the
 * thread is open, so an edit that reached only that row went unseen.
 */
export function applyEditToOpenThread(eventId: string, body: string, htmlBody?: string): void {
  const { threadView } = getComponents();
  if (!threadView?.hasMessage(eventId)) return;
  threadView.updateMessageBody(eventId, body, htmlBody);
  _threadEvents = _threadEvents.map((e) =>
    e.event_id === eventId ? { ...e, body, formatted_body: htmlBody ?? null, was_edited: true } : e,
  );
  if (eventId === AppState.get("threadRootEventId")) {
    setThreadSnippet(body.slice(0, 80));
    refreshComposeBanner();
  }
}

/**
 * Send a message into the open thread — as a reply to `replyToEventId` when one
 * of the thread's messages is quoted, else as a plain thread message. Uses a
 * text-clone fly animation from the compose field to the new row.
 */
export async function sendThreadReply(
  body: string,
  threadRootId: string,
  roomId: string,
  replyToEventId?: string,
): Promise<void> {
  const { timeline, threadView, input } = getComponents();
  const ownUserId = AppState.get("ownUserId");
  const ownName = AppState.get("ownDisplayName") ?? ownUserId ?? "me";

  // Resolve emoji before composing the optimistic reply (see sendMessage): Unicode
  // shortcodes become glyphs in the plain body, custom emoji become inline images
  // in the formatted body.
  const prepared = prepareOutgoingBody(body, roomId);
  body = prepared.body;

  const optimisticId = `local-thread-${Date.now()}-${++_sendSeq}`;
  const optimistic: ThreadMessageData = {
    id: optimisticId,
    senderName: ownName,
    senderId: ownUserId ?? undefined,
    isOwn: true,
    timestamp: new Date().toISOString(),
    body,
    htmlBody: prepared.formattedBody,
    replyTo: replyToEventId
      ? replyPreviewFor(replyToEventId, _threadEvents, AppState.get("currentTimeline"))
      : undefined,
    pending: true,
  };
  threadView.appendReply(optimistic);
  // renderFormattedBody parks a custom emoji's mxc:// src on data-mxc; resolve
  // it now that the reply is in the sheet, as sendMessage does for the room.
  if (prepared.formattedBody) _downloadInlineEmoji(threadView);
  _sendingReplies.set(optimisticId, { rootId: threadRootId, msg: optimistic });
  // The quoted message is consumed by this send, as a main-timeline reply is —
  // unless the send fails, when the quote goes back with the text.
  const armed = armedReply();
  const quote: ReplyPreviewData | null = !replyToEventId
    ? null
    : armed?.eventId === replyToEventId
      ? armed
      : { eventId: replyToEventId, senderName: "", snippet: "" };
  if (replyToEventId) disarmReply();

  const fieldEl = input.getFieldElement();
  const fieldRect = fieldEl.getBoundingClientRect();
  const fieldStyle = getComputedStyle(fieldEl);
  const targetRect = threadView.getMessageEl(optimisticId)?.getBoundingClientRect() ?? null;

  input.resetValue("");

  // Fly a text clone from the compose field to the new row in the panel.
  const textClone = document.createElement("div");
  textClone.textContent = body;
  Object.assign(textClone.style, {
    position: "fixed",
    left: `${fieldRect.left + parseFloat(fieldStyle.paddingLeft)}px`,
    top: `${fieldRect.top + parseFloat(fieldStyle.paddingTop)}px`,
    maxWidth: `${fieldRect.width - parseFloat(fieldStyle.paddingLeft) - parseFloat(fieldStyle.paddingRight)}px`,
    fontFamily: fieldStyle.fontFamily,
    fontSize: fieldStyle.fontSize,
    lineHeight: fieldStyle.lineHeight,
    color: "var(--msg-thread-indicator)",
    padding: "0",
    margin: "0",
    zIndex: "500",
    pointerEvents: "none",
    background: "transparent",
    whiteSpace: "pre-wrap",
    overflow: "hidden",
    opacity: "0.9",
  });
  document.body.appendChild(textClone);

  if (targetRect && typeof textClone.animate === "function") {
    const dx = targetRect.left - fieldRect.left - parseFloat(fieldStyle.paddingLeft);
    const dy = targetRect.top - fieldRect.top - parseFloat(fieldStyle.paddingTop);
    const anim = textClone.animate(
      [
        { transform: "translate(0,0)", opacity: "0.9" },
        { transform: `translate(${dx}px,${dy}px)`, opacity: "0" },
      ],
      { duration: 240, easing: "cubic-bezier(0.25, 0.46, 0.45, 0.94)", fill: "forwards" },
    );
    void anim.finished.then(() => textClone.remove());
  } else {
    textClone.remove();
  }

  input.animateSent?.();

  try {
    const eventId = await sendThreadReplyIpc(roomId, threadRootId, body, prepared.formattedBody, replyToEventId);
    _ownSentEventIds.add(eventId);
    _sendingReplies.delete(optimisticId);
    // Counted now it exists, and by ID: its sync echo may already have
    // counted it. Counting it on send as well went up by two whenever the
    // echo beat the send back, and never came down for a send that failed.
    timeline.countThreadReply(threadRootId, eventId);
    const showing = AppState.get("threadRootEventId") === threadRootId;
    if (threadView.hasMessage(optimisticId)) threadView.confirmMessage(optimisticId, eventId);
    // Its row went with a panel closed since; the thread is open again.
    else if (showing) threadView.appendReply({ ...optimistic, id: eventId, pending: false });
    // Make our own reply findable (to quote it, react to it) before its sync
    // echo — which is suppressed — would have put it anywhere.
    if (showing && ownUserId) {
      _threadEvents.push({
        event_id: eventId,
        sender: ownUserId,
        body,
        formatted_body: prepared.formattedBody ?? null,
        timestamp: Date.now(),
        msg_type: "m.text",
        is_edit: false,
        relates_to_event_id: null,
        in_reply_to: replyToEventId ?? null,
        thread_root: threadRootId,
        media_url: null,
        media_mimetype: null,
        media_width: null,
        media_height: null,
      });
    }
  } catch (err) {
    _sendingReplies.delete(optimisticId);
    threadView.removeMessage(optimisticId);
    // Hand the text back rather than lose it — to its own thread's composer.
    holdUnsentReply(threadRootId, body, quote);
    const back = restoreUnsentReply(threadRootId);
    const reason = err instanceof Error ? err.message : String(err);
    showError(
      back
        ? `Failed to send thread reply: ${reason}`
        : `Failed to send thread reply: ${reason}. It will be back in the composer when you open the thread.`,
    );
  }
}

function holdUnsentReply(rootId: string, body: string, quote: ReplyPreviewData | null): void {
  const held = _unsentReplies.get(rootId);
  if (!held) {
    _unsentReplies.set(rootId, { bodies: [body], quote });
    return;
  }
  held.bodies.push(body);
  // Several replies come back as one draft; no one quote fits them all.
  held.quote = null;
}

/**
 * Put the thread's failed replies back in the composer, if the composer is
 * showing that thread and holds nothing else — anything typed since is not
 * overwritten. Returns whether it did; otherwise they wait for the next time
 * the thread is opened.
 */
function restoreUnsentReply(rootId: string): boolean {
  const held = _unsentReplies.get(rootId);
  const { input } = getComponents();
  if (!held || AppState.get("threadRootEventId") !== rootId) return false;
  if (input.getValue().trim().length > 0) return false;
  _unsentReplies.delete(rootId);
  input.setValue(held.bodies.join("\n"));
  if (held.quote && !AppState.get("replyToEventId") && !AppState.get("editingEventId")) armReply(held.quote);
  return true;
}
