import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Timeline, type MessageData } from "./Timeline.js";

// Regression cover for #167 — display names revert to raw user IDs on scroll.
//
// A room renders before its members arrive, so its messages are buffered with
// `@user:server` as the name. The names used to be patched into the DOM only,
// and every windowed re-render brought the raw IDs back from the buffer.

const NAMES = new Map([["@alice:x", "Alice A"], ["@bob:x", "Bob B"]]);

function makeMsg(over: Partial<MessageData> = {}): MessageData {
  return {
    id: "e1",
    senderId: "@alice:x",
    senderName: "@alice:x",
    timestamp: "2024-01-01T12:00:00Z",
    body: "hello",
    ...over,
  };
}

/** Raw-ID messages from alternating senders, each of Alice's replying to Bob.
 *  400 of them exceed the render window (MAX_RENDERED, 250). */
function manyMsgs(n: number): MessageData[] {
  return Array.from({ length: n }, (_, i) => {
    const sender = i % 2 === 0 ? "@alice:x" : "@bob:x";
    return makeMsg({
      id: `e${i}`,
      senderId: sender,
      senderName: sender,
      timestamp: new Date(Date.UTC(2024, 0, 2, 12, 0, i)).toISOString(),
      replyTo: i % 2 === 0 ? { eventId: "p", senderName: "@bob:x", body: "parent" } : undefined,
    });
  });
}

describe("Timeline sender names (#167)", () => {
  let timeline: Timeline;
  const texts = (sel: string) =>
    [...timeline.getElement().querySelectorAll(sel)].map((e) => e.textContent);
  const groupNames = () => texts(".message-group__sender");
  const replyNames = () => texts(".reply-preview__sender");
  const expectResolved = () => {
    expect(new Set(groupNames())).toEqual(new Set(["Alice A", "Bob B"]));
    expect(new Set(replyNames())).toEqual(new Set(["Bob B"]));
  };

  beforeEach(() => {
    vi.useFakeTimers();
    timeline = new Timeline();
    document.body.appendChild(timeline.getElement());
  });

  afterEach(() => {
    timeline.getElement().remove();
    vi.useRealTimers();
  });

  it("keeps names through the cull that a history prepend schedules", () => {
    // Rendered from its start, as it is whenever a page of history arrives.
    timeline.setMessages(manyMsgs(250));
    timeline.updateSenderNames(NAMES);
    expectResolved();

    timeline.prependMessages([
      makeMsg({ id: "older", senderName: "Alice A", timestamp: "2024-01-01T11:00:00Z" }),
    ]);
    vi.advanceTimersByTime(200);

    expectResolved();
  });

  it("names messages outside the rendered window when they are scrolled in", () => {
    timeline.setMessages(manyMsgs(400));
    timeline.updateSenderNames(NAMES);
    expect(timeline.getMessageElementById("e0")).toBeNull();

    timeline.scrollToMessage("e0");

    expect(timeline.getMessageElementById("e0")).not.toBeNull();
    expectResolved();
  });

  it("names a single sender and leaves the others alone", () => {
    timeline.setMessages(manyMsgs(2));
    timeline.updateSenderName("@alice:x", "Alice A");
    expect(groupNames()).toEqual(["Alice A", "@bob:x"]);
    expect(replyNames()).toEqual(["bob"]);
  });

  it("matches a reply preview by full user ID, without touching the shared object", () => {
    const shared = { eventId: "p", senderName: "@bob:x", body: "parent" };
    timeline.setMessages([
      makeMsg({ id: "a", replyTo: shared }),
      makeMsg({ id: "b", replyTo: { ...shared, senderName: "@bob:other" } }),
      makeMsg({ id: "c", replyTo: { ...shared, senderName: "bob" } }),
    ]);
    timeline.updateSenderNames(NAMES);

    expect(replyNames()).toEqual(["Bob B", "bob", "bob"]);
    expect(timeline.getElement().querySelector(".reply-preview")?.getAttribute("aria-label"))
      .toBe("Reply to Bob B: parent");
    expect(shared.senderName).toBe("@bob:x");
  });

  it("gives the fallback avatar the look a re-render would", () => {
    const avatar = (t: Timeline) =>
      t.getElement().querySelector(".message-group__avatar-fallback")!;
    timeline.setMessages([makeMsg()]);
    timeline.updateSenderNames(NAMES);
    const fresh = new Timeline();
    fresh.setMessages([makeMsg({ senderName: "Alice A" })]);
    expect(avatar(timeline).isEqualNode(avatar(fresh))).toBe(true);
  });

  it("accepts a display name that is only an @", () => {
    timeline.setMessages([makeMsg()]);
    timeline.updateSenderNames(new Map([["@alice:x", "@"]]));
    expect(groupNames()).toEqual(["@"]);
    expect(texts(".message-group__avatar-fallback")).toEqual(["@"]);
  });

  it("keeps grouping by user ID when a message carries no senderId", () => {
    timeline.setMessages([makeMsg({ senderId: undefined })]);
    timeline.updateSenderNames(NAMES);
    expect(groupNames()).toEqual(["Alice A"]);
    // Same sender, live and optimistic: both join the renamed group.
    timeline.appendMessage(makeMsg({ id: "e2", senderName: "Alice A" }));
    timeline.appendMessageHidden(makeMsg({ id: "e3", senderName: "Global Alice" }));
    expect(groupNames()).toEqual(["Alice A"]);
    expect(timeline.searchLoaded("hello")[0].sender).toBe("Alice A");
  });
});
