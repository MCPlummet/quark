import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Timeline, type MessageData } from "./Timeline.js";
import { hashColor } from "./avatarColors.js";
import { initUserColors, receiveUserColor, resetUserColors } from "../app/user_colors.js";
import { DEFAULT_APP_CONFIG } from "../ipc/app_config.js";

// Regression cover for #55 — "Profile pictures disappear when loading older
// messages".
//
// Avatars arrive asynchronously: a group first renders with the initial-letter
// fallback and `updateSenderAvatar` swaps in the image once the download lands.
// That swap used to patch only the DOM, while every windowed re-render rebuilds
// groups from the `MessageData` buffer via `buildMessageGroup`. The buffer still
// said "no avatar", so the picture reverted to a letter. The re-render that bit
// was `_cullWindow`, scheduled by `prependMessages` itself — exactly when the user
// pages back through history, which is what the report describes. The cull only
// removes rows since #167; rows still come back from the buffer when the window
// moves, on a jump or a scroll.

function makeMsg(over: Partial<MessageData> = {}): MessageData {
  return {
    id: "e1",
    senderId: "@alice:x",
    senderName: "Alice",
    timestamp: "2024-01-01T12:00:00Z",
    body: "hello",
    ...over,
  };
}

/** A buffer large enough that a prepend pushes the render window over
 *  MAX_RENDERED (250) and a real cull is required. Senders alternate so
 *  consecutive-message grouping can't collapse them into one group. */
function manyMsgs(n: number): MessageData[] {
  return Array.from({ length: n }, (_, i) =>
    makeMsg({
      id: `e${i}`,
      senderId: i % 2 === 0 ? "@alice:x" : "@bob:x",
      senderName: i % 2 === 0 ? "Alice" : "Bob",
      timestamp: new Date(Date.UTC(2024, 0, 2, 12, 0, i)).toISOString(),
    }),
  );
}

const AVATAR = "data:image/png;base64,iVBORw0KGgo=";

function avatarSrcs(t: Timeline): string[] {
  return [...t.getElement().querySelectorAll<HTMLImageElement>("img.message-group__avatar")]
    .map((i) => i.getAttribute("src") ?? "");
}
function fallbackCount(t: Timeline): number {
  return t.getElement().querySelectorAll(".message-group__avatar-fallback").length;
}

describe("Timeline sender avatars (#55)", () => {
  let timeline: Timeline;

  beforeEach(() => {
    timeline = new Timeline();
    document.body.appendChild(timeline.getElement());
  });

  afterEach(() => {
    timeline.getElement().remove();
    vi.useRealTimers();
  });

  it("swaps the fallback initial for the downloaded avatar", () => {
    timeline.setMessages([makeMsg()]);
    expect(fallbackCount(timeline)).toBe(1);

    timeline.updateSenderAvatar("@alice:x", AVATAR);

    expect(fallbackCount(timeline)).toBe(0);
    expect(avatarSrcs(timeline)).toEqual([AVATAR]);
  });

  it("keeps avatars through the cull that a history prepend schedules", () => {
    vi.useFakeTimers();
    timeline.setMessages(manyMsgs(250));
    timeline.updateSenderAvatar("@alice:x", AVATAR);
    const before = avatarSrcs(timeline).length;
    expect(before).toBeGreaterThan(0);

    // Paging back one page pushes the window over MAX_RENDERED and arms the
    // debounced cull.
    timeline.prependMessages([
      makeMsg({ id: "older", timestamp: "2024-01-01T11:00:00Z" }),
    ]);
    vi.advanceTimersByTime(200);

    // Before the fix every one of these was back to an initial letter.
    const after = avatarSrcs(timeline);
    expect(after.length).toBeGreaterThan(0);
    expect(after.every((src) => src === AVATAR)).toBe(true);
    // Bob never had an avatar downloaded, so his groups legitimately keep the
    // fallback — the fix must not paint Alice's picture onto everyone.
    expect(fallbackCount(timeline)).toBeGreaterThan(0);
  });

  it("keeps avatars when a jump re-renders the window from the buffer", () => {
    timeline.setMessages(manyMsgs(400));
    timeline.updateSenderAvatar("@alice:x", AVATAR);
    timeline.scrollToMessage("e0");
    expect(timeline.getMessageElementById("e0")).not.toBeNull();
    expect(avatarSrcs(timeline).length).toBeGreaterThan(0);
    expect(avatarSrcs(timeline).every((src) => src === AVATAR)).toBe(true);
  });

  it("only writes the avatar back onto that sender's messages", () => {
    timeline.setMessages(manyMsgs(10));
    timeline.updateSenderAvatar("@alice:x", AVATAR);

    const groups = [...timeline.getElement().querySelectorAll<HTMLElement>(".message-group-wrapper")];
    for (const g of groups) {
      const isAlice = g.dataset.sender === "@alice:x";
      const hasImg = !!g.querySelector("img.message-group__avatar");
      expect(hasImg).toBe(isAlice);
    }
  });

  it("keeps the avatar on older messages prepended after the download", () => {
    vi.useFakeTimers();
    timeline.setMessages([makeMsg({ id: "new" })]);
    timeline.updateSenderAvatar("@alice:x", AVATAR);

    // A page of history for the same sender arrives with no avatar resolved;
    // the app layer re-runs ensureSenderAvatarDownloaded, which is already
    // cached and calls straight back into updateSenderAvatar.
    timeline.prependMessages([makeMsg({ id: "old", timestamp: "2024-01-01T11:00:00Z" })]);
    timeline.updateSenderAvatar("@alice:x", AVATAR);
    vi.advanceTimersByTime(200);

    expect(fallbackCount(timeline)).toBe(0);
    expect(avatarSrcs(timeline).every((src) => src === AVATAR)).toBe(true);
  });

  it("matches on senderName when a message carries no senderId", () => {
    // buildMessageGroup writes `data-sender = senderId ?? senderName`, so the
    // buffer write-back has to use the same fallback chain.
    timeline.setMessages([makeMsg({ senderId: undefined })]);
    timeline.updateSenderAvatar("Alice", AVATAR);

    expect(fallbackCount(timeline)).toBe(0);
    expect(avatarSrcs(timeline)).toEqual([AVATAR]);
  });
});

describe("Timeline user colors (#45)", () => {
  let timeline: Timeline;
  const wrapperOf = (sender: string) =>
    timeline.getElement().querySelector<HTMLElement>(
      `.message-group-wrapper[data-sender="${CSS.escape(sender)}"]`,
    );

  beforeEach(() => {
    resetUserColors();
    initUserColors({
      config: structuredClone(DEFAULT_APP_CONFIG.user_colors),
      request: vi.fn().mockResolvedValue({}),
    });
    timeline = new Timeline();
    document.body.appendChild(timeline.getElement());
  });

  afterEach(() => {
    timeline.getElement().remove();
    resetUserColors();
  });

  it("paints a group with its sender's color", () => {
    receiveUserColor("@alice:x", "#ff4466");
    timeline.setMessages([makeMsg()]);
    const w = wrapperOf("@alice:x");
    expect(w?.hasAttribute("data-user-color")).toBe(true);
    expect(w?.style.getPropertyValue("--user-color")).toBe("#ff4466");
  });

  it("repaints already-rendered groups when a color arrives later", () => {
    timeline.setMessages([makeMsg()]);
    expect(wrapperOf("@alice:x")?.hasAttribute("data-user-color")).toBe(false);
    receiveUserColor("@alice:x", "#00aaff");
    expect(wrapperOf("@alice:x")?.style.getPropertyValue("--user-color")).toBe("#00aaff");
  });

  it("leaves groups without a color unpainted", () => {
    receiveUserColor("@alice:x", null);
    timeline.setMessages([makeMsg()]);
    const w = wrapperOf("@alice:x");
    expect(w?.hasAttribute("data-user-color")).toBe(false);
    expect(w?.style.getPropertyValue("--user-color")).toBe("");
  });

  it("letter avatar carries its hash color as a custom property", () => {
    timeline.setMessages([makeMsg()]);
    const fallback = timeline.getElement().querySelector<HTMLElement>(".message-group__avatar-fallback");
    expect(fallback?.style.getPropertyValue("--hash-color")).toBe(hashColor("Alice"));
    expect(fallback?.style.color).toBe("");
  });
});

