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
vi.mock("./mobile.js", async (importActual) => ({
  ...(await importActual<typeof import("./mobile.js")>()),
  isMobile: () => false,
  closeDrawer: vi.fn(),
}));

import { startSync, stopSync } from "./sync.js";
import { selectRoom, jumpToMessage, resolveReplyPreview } from "./actions/rooms.js";
import { openThread, closeThread } from "./actions/threads.js";
import { enterHomeView, exitHomeView } from "./actions/home.js";
import { setComponents, _replyPreviewCache } from "./actions/context.js";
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
  ev(id, { msg_type: "m.room.encrypted", body: LOCK, ...over });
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
const homeView = { show: vi.fn(), hide: vi.fn(), setFloaters: vi.fn(), setHandlers: vi.fn(), floaterRoomIds: () => [] };

const open = vi.mocked(ipc.openRoomTimeline);
/** What a message's row says. */
const row = (id: string) =>
  timeline.getElement().querySelector(`[data-message-id="${id}"]`)?.textContent ?? "(no row)";
const threadRow = (id: string) =>
  threadView.getElement().querySelector(`[data-message-id="${id}"]`)?.textContent ?? "(no row)";
const keysFor = (...room_ids: string[]) => handlers.get("quark://sync/room_keys")!({ room_ids });

// The per-room timeline cache outlives a test, so each test gets its own rooms.
let n = 0;
let A = "";
let B = "";

beforeEach(async () => {
  vi.clearAllMocks();
  open.mockReset();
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
  it("decrypt what is on screen", async () => {
    open.mockResolvedValueOnce(page(ev("$1"), utd("$2")));
    await selectRoom(A);
    open.mockResolvedValueOnce(page(ev("$1"), ev("$2")));
    keysFor(A);
    await flush();
    expect(row("$2")).toContain("text of $2");
  });

  it("are not lost when they beat the page they decrypt", async () => {
    // The backend decrypted the page before the keys came, and the page reaches
    // the frontend after the event that announced them.
    const first = deferred<ReturnType<typeof page>>();
    open.mockReturnValueOnce(first.promise);
    const opening = selectRoom(A);
    keysFor(A);
    open.mockResolvedValue(page(ev("$1"), ev("$2")));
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
    keysFor(A);
    open.mockResolvedValue(page(ev("$old"), ev("$1")));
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
    vi.mocked(ipc.getEventContext).mockResolvedValue(context(ev("$far")));

    const jump = jumpToMessage("$far");
    keysFor(A);
    around.resolve(context(utd("$far")));
    await jump;
    await flush();
    expect(row("$far")).toContain("text of $far");
  });

  it("are not undone by an older reload that lands last", async () => {
    open.mockResolvedValueOnce(page(utd("$1"), utd("$2")));
    await selectRoom(A);

    // Two keys, two announcements. The first reload read the page before the
    // second key was in, and is slower to come back.
    const early = deferred<ReturnType<typeof page>>();
    open.mockReturnValueOnce(early.promise);
    open.mockResolvedValue(page(ev("$1"), ev("$2")));
    keysFor(A);
    keysFor(A);
    await flush();
    early.resolve(page(ev("$1"), utd("$2")));
    await flush();

    expect(row("$1")).toContain("text of $1");
    expect(row("$2")).toContain("text of $2");
  });

  it("cost one more fetch, not one each, when they come in a burst", async () => {
    open.mockResolvedValueOnce(page(utd("$1")));
    await selectRoom(A);
    open.mockClear();

    const slow = deferred<ReturnType<typeof page>>();
    open.mockReturnValueOnce(slow.promise);
    open.mockResolvedValue(page(ev("$1")));
    for (let i = 0; i < 20; i++) keysFor(A);
    slow.resolve(page(utd("$1")));
    await flush();

    expect(row("$1")).toContain("text of $1");
    expect(open).toHaveBeenCalledTimes(2);
  });

  it("are used once the connection is back, if the reload failed", async () => {
    open.mockResolvedValueOnce(page(utd("$1")));
    await selectRoom(A);
    vi.useFakeTimers();
    open.mockRejectedValueOnce(new Error("offline"));
    open.mockResolvedValue(page(ev("$1")));
    keysFor(A);
    await flush();
    expect(row("$1")).toContain(LOCK);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(row("$1")).toContain("text of $1");
  });

  it("bring a waiting retry forward", async () => {
    open.mockResolvedValueOnce(page(utd("$1")));
    await selectRoom(A);
    vi.useFakeTimers();
    open.mockRejectedValueOnce(new Error("offline"));
    open.mockResolvedValue(page(ev("$1")));
    keysFor(A);
    await flush();
    keysFor(A); // no time has passed
    await flush();
    expect(row("$1")).toContain("text of $1");
  });

  it("stop being retried once the user has left the room", async () => {
    open.mockResolvedValueOnce(page(utd("$1")));
    await selectRoom(A);
    vi.useFakeTimers();
    open.mockRejectedValueOnce(new Error("offline"));
    keysFor(A);
    await flush();
    open.mockResolvedValue(page(ev("$b")));
    await selectRoom(B);
    open.mockClear();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(open).not.toHaveBeenCalled();
  });

  it("touch nothing when everything is readable", async () => {
    open.mockResolvedValueOnce(page(ev("$1")));
    await selectRoom(A);
    open.mockClear();
    keysFor(A);
    await flush();
    expect(open).not.toHaveBeenCalled();
  });

  it("leave the rows alone when they decrypt nothing on screen", async () => {
    // A key that will never come keeps its placeholder, and every other key of
    // a busy room must not rebuild the timeline because of it.
    open.mockResolvedValueOnce(page(ev("$1"), utd("$lost")));
    await selectRoom(A);
    const setMessages = vi.spyOn(timeline, "setMessages");
    open.mockResolvedValue(page(ev("$1"), utd("$lost")));
    keysFor(A);
    await flush();
    expect(open).toHaveBeenCalledTimes(2); // it did look
    expect(setMessages).not.toHaveBeenCalled();
  });
});

describe("other surfaces showing an undecryptable message", () => {
  it("an open thread decrypts in place", async () => {
    const inThread = (e: TimelineEvent) => ({ ...e, thread_root: "$root" });
    open.mockResolvedValue(page(ev("$root")));
    await selectRoom(A);
    vi.mocked(ipc.getThreadTimeline).mockResolvedValueOnce({
      events: [ev("$root"), inThread(ev("$t1")), inThread(utd("$t2"))], complete: true,
    });
    await openThread("$root");
    expect(threadRow("$t2")).toContain(LOCK);
    const t1 = threadView.getMessageEl("$t1");

    vi.mocked(ipc.getThreadTimeline).mockResolvedValueOnce({
      events: [ev("$root"), inThread(ev("$t1")), inThread(ev("$t2"))], complete: true,
    });
    keysFor(A);
    await flush();

    expect(threadRow("$t2")).toContain("text of $t2");
    expect(threadView.getMessageEl("$t1")).toBe(t1); // the rest was not rebuilt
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
