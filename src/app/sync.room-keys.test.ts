import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// #203: messages stayed "🔒 unable to decrypt" after their room keys arrived,
// until Quark was restarted.
//
// Driven end to end: the real `quark://sync/room_keys` listener, the real
// actions and the real Timeline / ThreadView, with only IPC faked. What each
// test asserts is what the user reads on screen, because the bug was exactly
// that: state held the decrypted message while the row still showed the lock.

type Handler = (payload: unknown) => void;
const handlers = new Map<string, Handler>();
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (event: string, cb: (e: { payload: unknown }) => void) => {
    handlers.set(event, (payload) => cb({ payload }));
    return () => {};
  }),
}));

vi.mock("../ipc/index.js", async (importActual) => ({
  ...(await importActual<typeof import("../ipc/index.js")>()),
  markRoomRead: vi.fn(async () => undefined),
  openRoomTimeline: vi.fn(),
  loadOlderTimeline: vi.fn(),
  getEventContext: vi.fn(),
  paginateForward: vi.fn(),
  getEvent: vi.fn(async () => null),
  decryptEvents: vi.fn(),
  getThreadTimeline: vi.fn(),
  getHomeData: vi.fn(async () => []),
  getRoomMembers: vi.fn(async () => []),
  getRoomReceipts: vi.fn(async () => []),
  getRooms: vi.fn(async () => []),
  getUserSpaces: vi.fn(async () => []),
  getSpaceChildren: vi.fn(async () => []),
  getInvites: vi.fn(async () => []),
  getOwnProfile: vi.fn(async () => { throw new Error("not faked"); }),
  getAppConfig: vi.fn(async () => { throw new Error("not faked"); }), // → defaults
}));
vi.mock("../ui/NotificationToast.js", () => ({ showError: vi.fn(), showSuccess: vi.fn(), showToast: vi.fn() }));
vi.mock("./notifications.js", async (importActual) => ({
  ...(await importActual<typeof import("./notifications.js")>()),
  handleIncomingMessage: vi.fn(),
}));
vi.mock("./mobile.js", async (importActual) => ({
  ...(await importActual<typeof import("./mobile.js")>()),
  isMobile: () => false,
  closeDrawer: vi.fn(),
}));

import { startSync, stopSync } from "./sync.js";
import { selectRoom, jumpToMessage, resolveReplyPreview } from "./actions/rooms.js";
import { openThread, closeThread } from "./actions/threads.js";
import { enterHomeView, exitHomeView } from "./actions/home.js";
import { setComponents, timelineEventToMessage, _ownSentEventIds, _replyPreviewCache } from "./actions/context.js";
import { handleIncomingMessage } from "./notifications.js";
import { AppState } from "./state.js";
import { Timeline } from "../ui/Timeline.js";
import { ThreadView } from "../ui/ThreadView.js";
import * as ipc from "../ipc/index.js";
import type { AppComponents } from "../ui/App.js";
import type { HomeDmInfo, RoomInfo, TimelineEvent } from "../ipc/types.js";

// jsdom has none; the timeline's skeleton and the thread panel observe themselves.
vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });

const LOCK = "🔒 unable to decrypt";

function ev(id: string, over: Partial<TimelineEvent> = {}): TimelineEvent {
  return {
    event_id: id, sender: "@alice:x", body: `text of ${id}`, formatted_body: null,
    timestamp: 1_700_000_000_000, msg_type: "m.text", is_edit: false,
    relates_to_event_id: null, in_reply_to: null, thread_root: null,
    media_url: null, media_mimetype: null, media_width: null, media_height: null,
    ...over,
  };
}
const utd = (id: string, over: Partial<TimelineEvent> = {}) =>
  ev(id, { msg_type: "m.room.encrypted", body: LOCK, encrypted_source: id, ...over });
const page = (...events: TimelineEvent[]) => ({ events, reached_start: true });

/** A promise the test settles. */
function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void } {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };

let timeline: Timeline;
let threadView: ThreadView;
const homeView = {
  show: vi.fn(), hide: vi.fn(), setFloaters: vi.fn(), setHandlers: vi.fn(),
  floaterRoomIds: vi.fn((): string[] => []), updateBubble: vi.fn(),
};

const open = vi.mocked(ipc.openRoomTimeline);
/** What a message's row says. */
const row = (id: string) =>
  timeline.getElement().querySelector(`[data-message-id="${id}"]`)?.textContent ?? "(no row)";
const threadRow = (id: string) =>
  threadView.getElement().querySelector(`[data-message-id="${id}"]`)?.textContent ?? "(no row)";
const keysFor = (...room_ids: string[]) => handlers.get("quark://sync/room_keys")!({ room_ids });
const live = (event: TimelineEvent, room_id = A) => handlers.get("quark://sync/message")!({ room_id, event });

const decrypt = vi.mocked(ipc.decryptEvents);
/** The key store: what each event says, for those whose key is here. */
const readable = new Map<string, TimelineEvent | null>();
/** The keys of these messages arrive, and are announced. */
function keysArriveFor(...events: TimelineEvent[]): void {
  for (const e of events) readable.set(e.event_id, e);
  keysFor(A);
}

// The per-room timeline cache outlives a test, so each test gets its own rooms.
let n = 0;
let A = "";
let B = "";

beforeEach(async () => {
  vi.clearAllMocks();
  open.mockReset();
  readable.clear();
  decrypt.mockReset();
  decrypt.mockImplementation(async (_room, sources) =>
    sources.filter((id) => readable.has(id)).map((id) => ({ event_id: id, event: readable.get(id)! })));
  _ownSentEventIds.clear();
  n++;
  A = `!a${n}:x`;
  B = `!b${n}:x`;
  _replyPreviewCache.clear();
  timeline = new Timeline();
  threadView = new ThreadView();
  timeline.getElement().appendChild(threadView.getElement());
  document.body.replaceChildren(timeline.getElement());
  // Keys also refresh the room list, which closes a room it no longer finds.
  vi.mocked(ipc.getRooms).mockResolvedValue([A, B].map((room_id) => ({
    room_id, name: room_id, topic: null, avatar_url: null, unread_count: 0, notification_count: 0,
    is_direct: false, is_encrypted: true, member_count: 2,
  } as unknown as RoomInfo)));
  const stub = () => new Proxy({}, { get: () => vi.fn() });
  const typingIndicator = document.createElement("div");
  const txt = document.createElement("span");
  txt.className = "typing-indicator__text";
  typingIndicator.appendChild(txt);
  const components = {
    timeline, threadView, homeView, typingIndicator, mainLayout: document.createElement("div"),
    roomList: stub(), roomHeader: stub(), memberList: stub(), statusBar: stub(), mobileTopBar: stub(),
    input: stub(), spaceStrip: stub(), replyPreview: stub(),
    pinnedMessagesDialog: { isVisible: () => false, show: vi.fn() },
  } as unknown as AppComponents;
  setComponents(components);
  timeline.onUnresolvedReply(resolveReplyPreview);
  AppState.patch({
    roomListCache: [], currentRoomId: null, currentTimeline: [], threadRootEventId: null, homeViewActive: false,
  });
  await startSync(components);
});
afterEach(() => {
  homeView.floaterRoomIds.mockReturnValue([]);
  stopSync();
  if (AppState.get("threadRootEventId")) closeThread();
  exitHomeView();
  vi.useRealTimers();
});

describe("a room whose keys arrived while another was open (#203)", () => {
  it("shows the message on the next visit", async () => {
    open.mockResolvedValueOnce(page(ev("$1"), utd("$2")));
    await selectRoom(A);
    expect(row("$2")).toContain(LOCK);

    open.mockResolvedValueOnce(page(ev("$b")));
    await selectRoom(B);
    keysFor(A); // not the open room

    // Same events as were painted from the cache; only one is readable now.
    const setMessages = vi.spyOn(timeline, "setMessages");
    open.mockResolvedValueOnce(page(ev("$1"), ev("$2")));
    await selectRoom(A);

    expect(row("$2")).toContain("text of $2");
    expect(row("$2")).not.toContain(LOCK);
    // …without moving a reader who scrolled up while the page was loading.
    expect(setMessages).toHaveBeenLastCalledWith(expect.anything(), { preserveScroll: true });
  });

  it("does not rebuild an unchanged room, undecryptable events or not", async () => {
    open.mockResolvedValueOnce(page(ev("$1"), utd("$2")));
    await selectRoom(A);
    open.mockResolvedValueOnce(page(ev("$b")));
    await selectRoom(B);

    const setMessages = vi.spyOn(timeline, "setMessages");
    open.mockResolvedValueOnce(page(ev("$1"), utd("$2")));
    await selectRoom(A);
    expect(setMessages).toHaveBeenCalledTimes(1); // the instant paint alone
  });
});

describe("keys that arrive for the open room", () => {
  it("decrypt what is on screen, without reading the room again", async () => {
    open.mockResolvedValueOnce(page(ev("$1"), utd("$2")));
    await selectRoom(A);
    open.mockClear();
    keysArriveFor(ev("$2"));
    await flush();
    expect(row("$2")).toContain("text of $2");
    expect(open).not.toHaveBeenCalled();
  });

  it("leave a reader of older history where they are", async () => {
    let scrolledToTop!: () => void;
    vi.spyOn(timeline, "onScrollToTop").mockImplementation((cb) => { scrolledToTop = cb; });
    open.mockResolvedValueOnce({ events: [ev("$new"), utd("$late")], reached_start: false });
    await selectRoom(A);
    const older = Array.from({ length: 600 }, (_, i) => (i === 12 ? utd("$old12") : ev(`$old${i}`)));
    vi.mocked(ipc.loadOlderTimeline).mockResolvedValueOnce(page(...older));
    scrolledToTop();
    await flush();
    timeline.scrollToMessage("$old10"); // far outside the newest messages

    const neighbour = timeline.getMessageElementById("$old11");
    keysArriveFor(ev("$old12"), ev("$late"));
    await flush();

    expect(row("$old12")).toContain("text of $old12");
    expect(timeline.getMessageElementById("$old11")).toBe(neighbour); // nothing else was rebuilt
    expect(AppState.get("currentTimeline")).toHaveLength(602);
    // $late is not rendered, but it is readable once it is.
    timeline.scrollToMessage("$late");
    expect(row("$late")).toContain("text of $late");
  });

  it("are not lost when they beat the page they decrypt", async () => {
    // The backend decrypted the page before the keys came, and the page reaches
    // the frontend after the event that announced them.
    const first = deferred<ReturnType<typeof page>>();
    open.mockReturnValueOnce(first.promise);
    const opening = selectRoom(A);
    keysArriveFor(ev("$2"));
    first.resolve(page(ev("$1"), utd("$2")));
    await opening;
    await flush();
    expect(row("$2")).toContain("text of $2");
  });

  it("are not lost when they beat a page of older history", async () => {
    let scrolledToTop!: () => void;
    vi.spyOn(timeline, "onScrollToTop").mockImplementation((cb) => { scrolledToTop = cb; });
    open.mockResolvedValueOnce({ events: [ev("$1")], reached_start: false });
    await selectRoom(A);

    const older = deferred<ReturnType<typeof page>>();
    vi.mocked(ipc.loadOlderTimeline).mockReturnValueOnce(older.promise);
    scrolledToTop();
    keysArriveFor(ev("$old"));
    older.resolve(page(utd("$old")));
    await flush();
    expect(row("$old")).toContain("text of $old");
  });

  it("are not lost when they beat the page around a jumped-to message", async () => {
    open.mockResolvedValueOnce(page(ev("$1")));
    await selectRoom(A);
    const context = (...events: TimelineEvent[]) =>
      ({ events, target_event_id: "$far", prev_batch: null, next_batch: "later" });
    vi.mocked(ipc.paginateForward).mockResolvedValue({ events: [], next_batch: "later" });
    const around = deferred<ReturnType<typeof context>>();
    vi.mocked(ipc.getEventContext).mockReturnValueOnce(around.promise);

    const jump = jumpToMessage("$far");
    keysArriveFor(ev("$far"));
    around.resolve(context(utd("$far")));
    await jump;
    await flush();
    expect(row("$far")).toContain("text of $far");
  });

  it("cost one more pass, not one each, when they come in a burst", async () => {
    open.mockResolvedValueOnce(page(utd("$1"), utd("$2")));
    await selectRoom(A);
    const slow = deferred<{ event_id: string; event: TimelineEvent }[]>();
    decrypt.mockReturnValueOnce(slow.promise);
    keysFor(A);
    for (let i = 0; i < 20; i++) keysArriveFor(ev("$2"));
    slow.resolve([{ event_id: "$1", event: ev("$1") }]);
    await flush();

    expect(row("$1")).toContain("text of $1");
    expect(row("$2")).toContain("text of $2");
    expect(decrypt).toHaveBeenCalledTimes(2);
  });

  it("touch nothing when everything is readable", async () => {
    open.mockResolvedValueOnce(page(ev("$1")));
    await selectRoom(A);
    keysFor(A);
    await flush();
    expect(decrypt).not.toHaveBeenCalled();
  });

  it("leave the rows alone when they decrypt nothing on screen", async () => {
    open.mockResolvedValueOnce(page(ev("$1"), utd("$lost")));
    await selectRoom(A);
    const lost = timeline.getMessageElementById("$lost");
    keysFor(A);
    await flush();
    expect(decrypt).toHaveBeenCalledTimes(1); // it did look
    expect(timeline.getMessageElementById("$lost")).toBe(lost);
  });

  it("show a failed attempt again with the next keys", async () => {
    open.mockResolvedValueOnce(page(utd("$1")));
    await selectRoom(A);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    decrypt.mockRejectedValueOnce(new Error("store is locked"));
    keysArriveFor(ev("$1"));
    await flush();
    expect(row("$1")).toContain(LOCK);
    keysFor(A);
    await flush();
    expect(row("$1")).toContain("text of $1");
    warn.mockRestore();
  });

  it("keep the reactions a message got while it was unreadable", async () => {
    const reactions = [{ key: "👍", count: 1, senders: ["@bob:x"], own: false, own_event_id: null }];
    open.mockResolvedValueOnce(page(utd("$1", { reactions })));
    await selectRoom(A);
    keysArriveFor(ev("$1"));
    await flush();
    expect(row("$1")).toContain("text of $1");
    expect(row("$1")).toContain("👍");
  });

  it("turn an edit into the text of the message it edits", async () => {
    open.mockResolvedValueOnce(page(ev("$1"), utd("$edit"), ev("$reply", { in_reply_to: "$1" })));
    await selectRoom(A);
    keysArriveFor(ev("$edit", { is_edit: true, relates_to_event_id: "$1", body: "new wording" }));
    await flush();
    expect(row("$edit")).toBe("(no row)");
    expect(row("$1")).toContain("new wording");
    expect(row("$reply")).toContain("new wording"); // its banner
  });

  it("drop the row of something that is not a message", async () => {
    open.mockResolvedValueOnce(page(ev("$1"), utd("$poll")));
    await selectRoom(A);
    readable.set("$poll", null);
    keysFor(A);
    await flush();
    expect(row("$poll")).toBe("(no row)");
    expect(AppState.get("currentTimeline").map((e) => e.event_id)).toEqual(["$1"]);
  });

  it("leave a message of ours that is still being sent on screen (#143)", async () => {
    // The send itself shares a new session's key, so keys arrive in the middle.
    open.mockResolvedValueOnce(page(utd("$1")));
    await selectRoom(A);
    timeline.appendMessage(timelineEventToMessage(ev("optimistic-1")));
    keysArriveFor(ev("$1"));
    await flush();
    expect(timeline.hasMessage("optimistic-1")).toBe(true);

    timeline.confirmMessage("optimistic-1", "$mine");
    _ownSentEventIds.add("$mine");
    live(ev("$mine"));
    expect(timeline.getElement().querySelectorAll('[data-message-id="$mine"]')).toHaveLength(1);
  });

  it("are remembered for the next visit", async () => {
    open.mockResolvedValueOnce(page(utd("$1")));
    await selectRoom(A);
    keysArriveFor(ev("$1"));
    await flush();
    open.mockResolvedValueOnce(page(ev("$b")));
    await selectRoom(B);

    open.mockReturnValueOnce(new Promise(() => {})); // the page never comes
    void selectRoom(A);
    expect(row("$1")).toContain("text of $1");
  });
});

describe("a message that arrives before its key", () => {
  it("is shown at once in the open room, and decrypts in place", async () => {
    open.mockResolvedValueOnce(page(ev("$1")));
    await selectRoom(A);
    live(utd("$2"));
    expect(row("$2")).toContain(LOCK);
    keysArriveFor(ev("$2"));
    await flush();
    expect(row("$2")).toContain("text of $2");
  });

  it("decrypts even if its key was announced first", async () => {
    open.mockResolvedValueOnce(page(ev("$1")));
    await selectRoom(A);
    keysArriveFor(ev("$2")); // nothing on screen to decrypt yet
    live(utd("$2"));
    await flush();
    expect(row("$2")).toContain("text of $2");
  });

  it("is shown in its thread when that is open", async () => {
    open.mockResolvedValueOnce(page(ev("$root")));
    await selectRoom(A);
    vi.mocked(ipc.getThreadTimeline).mockResolvedValueOnce({ events: [ev("$root")], complete: true });
    await openThread("$root");
    live(utd("$t1", { thread_root: "$root" }));
    expect(threadRow("$t1")).toContain(LOCK);
    keysArriveFor(ev("$t1", { thread_root: "$root" }));
    await flush();
    expect(threadRow("$t1")).toContain("text of $t1");
    expect(timeline.hasMessage("$t1")).toBe(false);
  });

  it("marks another room unread, without a toast", async () => {
    open.mockResolvedValueOnce(page(ev("$1")));
    await selectRoom(A);
    AppState.set("roomListCache", [{ room_id: B, unread_count: 0, notification_count: 0 } as unknown as RoomInfo]);
    live(utd("$b1"), B);
    expect(AppState.get("roomListCache")[0].unread_count).toBe(1);
    expect(handleIncomingMessage).not.toHaveBeenCalled();
    live(ev("$b2"), B);
    expect(handleIncomingMessage).toHaveBeenCalledTimes(1);
  });

  it("has the Home canvas reload when its key comes", async () => {
    vi.useFakeTimers();
    homeView.floaterRoomIds.mockReturnValue([A]);
    vi.mocked(ipc.getHomeData).mockResolvedValue([]);
    await enterHomeView();
    await flush();
    vi.mocked(ipc.getHomeData).mockClear();
    live(utd("$1"));
    keysFor(A);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(ipc.getHomeData).toHaveBeenCalledTimes(1);
  });
});

describe("other surfaces showing an undecryptable message", () => {
  it("an open thread decrypts in place", async () => {
    const inThread = (e: TimelineEvent) => ({ ...e, thread_root: "$root" });
    open.mockResolvedValue(page(ev("$root")));
    await selectRoom(A);
    vi.mocked(ipc.getThreadTimeline).mockResolvedValueOnce({
      events: [
        ev("$root"), inThread(ev("$t1")), inThread(utd("$t2")), inThread(ev("$t3", { in_reply_to: "$t2" })),
      ],
      complete: true,
    });
    await openThread("$root");
    expect(threadRow("$t2")).toContain(LOCK);
    const t1 = threadView.getMessageEl("$t1");

    keysArriveFor(inThread(ev("$t2")));
    await flush();

    expect(threadRow("$t2")).toContain("text of $t2");
    expect(threadRow("$t3")).toContain("text of $t2"); // quoted in its banner
    expect(threadView.getMessageEl("$t1")).toBe(t1); // the rest was not rebuilt
  });

  it("an open thread shows an edit of one of its messages that can be read now", async () => {
    open.mockResolvedValue(page(ev("$root"), utd("$edit")));
    await selectRoom(A);
    vi.mocked(ipc.getThreadTimeline).mockResolvedValueOnce({
      events: [ev("$root"), ev("$t1", { thread_root: "$root" })], complete: true,
    });
    await openThread("$root");
    keysArriveFor(ev("$edit", { is_edit: true, relates_to_event_id: "$t1", body: "new wording" }));
    await flush();
    expect(threadRow("$t1")).toContain("new wording");
  });

  it("a thread's header is not left undecryptable by the room's older copy", async () => {
    open.mockResolvedValue(page(utd("$root")));
    await selectRoom(A);
    vi.mocked(ipc.getThreadTimeline).mockResolvedValueOnce({ events: [ev("$root")], complete: true });
    await openThread("$root");
    expect(threadRow("$root")).toContain("text of $root");
  });

  it("a reply banner quotes an original that was undecryptable", async () => {
    vi.mocked(ipc.getEvent).mockResolvedValueOnce(utd("$old"));
    open.mockResolvedValue(page(ev("$1", { in_reply_to: "$old" })));
    await selectRoom(A);
    await flush();
    expect(row("$1")).toContain(LOCK);

    vi.mocked(ipc.getEvent).mockResolvedValueOnce(ev("$old"));
    keysFor(A);
    await flush();
    expect(row("$1")).toContain("text of $old");
  });

  it("the Home canvas reloads for a DM it shows as encrypted, and only then", async () => {
    vi.useFakeTimers();
    const dm = (room_id: string, last_is_utd: boolean): HomeDmInfo => ({
      room_id, name: "Alice", dm_user_id: null, avatar_url: null, last_activity_ts: 1, last_sender: "@alice:x",
      last_body: last_is_utd ? null : "hey", last_msg_type: last_is_utd ? "m.room.encrypted" : "m.text",
      last_is_utd, unread_count: 0,
    });
    vi.mocked(ipc.getHomeData).mockResolvedValue([dm(A, true), dm(B, false)]);
    await enterHomeView();
    await flush();
    vi.mocked(ipc.getHomeData).mockClear();

    keysFor(B);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(ipc.getHomeData).not.toHaveBeenCalled();

    vi.mocked(ipc.getHomeData).mockResolvedValue([dm(A, false), dm(B, false)]);
    keysFor(A);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(ipc.getHomeData).toHaveBeenCalledTimes(1);
    const floaters = homeView.setFloaters.mock.lastCall![0] as { roomId: string; snippet: string }[];
    expect(floaters.find((f) => f.roomId === A)!.snippet).toBe("hey");
  });
});
