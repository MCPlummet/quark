// @vitest-environment jsdom
//
// The rendered window: when it grows, when it is trimmed, and what a trim may
// touch (#167). Trimming used to re-render a window re-centered on the reader;
// done while WebKit was decelerating a fling, that threw them up by several
// screens, repeatedly. It ran mid-fling because nothing tied it to scrolling.
//
// jsdom has no layout, so these tests supply the one a column-reverse scroller
// has: rows ROW px tall, scrollTop 0 at the tail and negative above it.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Timeline, type MessageData } from "./Timeline";
// Vite's `?raw` loader; `src/vite-env.d.ts` types it.
import BASE_CSS from "../style/base.css?raw";

const ROW = 20;
const VIEWPORT = 400;
const CAP = 250;

/** Messages `from`…`to - 1`, a minute apart, from alternating senders. */
function msgs(from: number, to: number, over: (i: number) => Partial<MessageData> = () => ({})): MessageData[] {
  return Array.from({ length: to - from }, (_, k) => {
    const i = from + k;
    return {
      id: `m${i}`,
      senderId: i % 2 === 0 ? "@alice:x" : "@bob:x",
      senderName: i % 2 === 0 ? "Alice" : "Bob",
      timestamp: new Date(Date.UTC(2024, 0, 2) + i * 60_000).toISOString(),
      body: `message ${i}`,
      ...over(i),
    };
  });
}

describe("Timeline rendered window (#167)", () => {
  let timeline: Timeline;
  let scroller: HTMLElement;
  let scrollTop: number;
  let scrollTopWrites: number;

  const rows = () => [...scroller.querySelectorAll<HTMLElement>("[data-message-id]")];
  const ids = () => rows().map((r) => Number(r.dataset.messageId!.slice(1)));
  const range = () => {
    const all = ids();
    // Whatever is rendered is one unbroken run of the buffer.
    expect(all).toEqual(Array.from({ length: all.length }, (_, i) => all[0] + i));
    return [all[0], all[all.length - 1] + 1];
  };
  // Positions come from the numbers of the first and last row, read again only
  // after the list changed: a cull measures every row above the reader. `range`
  // holds the run between them to be unbroken.
  const num = (row: Element) => Number((row as HTMLElement).dataset.messageId!.slice(1));
  let changes: MutationObserver;
  let changed = true;
  let edges = { first: 0, count: 0 };
  const layout = () => {
    if (changes.takeRecords().length > 0 || changed) {
      changed = false;
      const all = rows();
      edges = { first: all.length ? num(all[0]) : 0, count: all.length ? num(all[all.length - 1]) - num(all[0]) + 1 : 0 };
    }
    return edges;
  };
  const first = () => layout().first;
  const height = () => layout().count * ROW;
  const rowTop = (row: Element) => (num(row) - first()) * ROW - (height() - VIEWPORT + scrollTop);
  /** Scroll so message `i` is the first visible one, as the user would. */
  const scrollTo = (i: number) => {
    scrollTop = (i - first()) * ROW - (height() - VIEWPORT);
    scroller.dispatchEvent(new Event("scroll"));
  };
  const firstVisible = () => ids()[rows().findIndex((r) => rowTop(r) + ROW > 0)];
  const settle = () => vi.advanceTimersByTime(1000);

  beforeEach(() => {
    vi.useFakeTimers();
    timeline = new Timeline();
    document.body.appendChild(timeline.getElement());
    scroller = timeline.getElement().querySelector<HTMLElement>(".timeline")!;
    changed = true;
    changes = new MutationObserver(() => { changed = true; });
    changes.observe(scroller, { childList: true, subtree: true });
    scrollTop = 0;
    scrollTopWrites = 0;
    Object.defineProperties(scroller, {
      clientHeight: { get: () => VIEWPORT },
      scrollHeight: { get: height },
      scrollTop: {
        get: () => scrollTop,
        set: (v: number) => {
          scrollTopWrites++;
          scrollTop = v;
        },
      },
    });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const top = this.dataset.messageId === undefined ? 0 : rowTop(this);
      return { top, bottom: top + ROW, left: 0, right: 0, x: 0, y: top, width: 0, height: ROW } as DOMRect;
    });
  });

  afterEach(() => {
    changes.disconnect();
    timeline.getElement().remove();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  /** A room of m600–m649, read near its top, with a page (m300–m599) just in. */
  function openAndPageBack(): void {
    timeline.setMessages(msgs(600, 650));
    settle();
    scrollTo(605);
    timeline.prependMessages(msgs(300, 600));
    expect(range()).toEqual([300, 650]);
  }

  describe("when it is trimmed", () => {
    it("waits for as long as the scroll keeps moving", () => {
      openAndPageBack();
      for (let i = 604; i > 560; i--) {
        vi.advanceTimersByTime(100);
        scrollTo(i);
      }
      expect(rows()).toHaveLength(350);
      settle();
      expect(rows()).toHaveLength(CAP);
    });

    it("does not take a busy page for a quiet scroll", () => {
      // No frame is drawn, so no scroll event can arrive, however long it takes.
      const frames: FrameRequestCallback[] = [];
      vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
      vi.stubGlobal("cancelAnimationFrame", (id: number) => { frames[id - 1] = () => {}; });
      openAndPageBack();
      frames.length = 0;
      vi.advanceTimersByTime(5000);
      expect(rows()).toHaveLength(350);

      // The first frame brings the scroll event that was held up.
      scrollTo(590);
      frames.splice(0).forEach((cb) => cb(0));
      expect(rows()).toHaveLength(350);

      for (let i = 0; i < 40; i++) {
        vi.advanceTimersByTime(100);
        frames.splice(0).forEach((cb) => cb(0));
      }
      expect(rows()).toHaveLength(CAP);
      vi.unstubAllGlobals();
    });

    it("trims a hidden page, which draws no frames", () => {
      vi.stubGlobal("requestAnimationFrame", () => 1);
      const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
      timeline.setMessages(msgs(0, 250));
      timeline.appendMessage(msgs(250, 251)[0]);
      vi.advanceTimersByTime(200);
      expect(range()).toEqual([1, 251]);
      hidden.mockRestore();
      vi.unstubAllGlobals();
    });
  });

  describe("what a trim touches", () => {
    it("only removes rows, from one end at a time", () => {
      openAndPageBack();
      scrollTo(450);
      const before = rows();
      // The end behind the reader first…
      vi.advanceTimersByTime(200);
      expect(range()).toEqual([300, 575]);
      // …then the far end, in a pass of its own.
      settle();
      expect(range()).toEqual([325, 575]);
      // Every row left is the element that was already there.
      expect(rows()).toEqual(before.slice(25, 275));
    });

    it("never renders older rows above the reader", () => {
      timeline.setMessages(msgs(0, 1000));
      settle();
      scrollTo(752); // near the top of m750–m999: a chunk is added above
      expect(range()).toEqual([700, 1000]);
      settle();
      // Re-centering on m752 would have started the window at m627.
      expect(range()).toEqual([700, 950]);
    });

    it("keeps the reader's place, and writes scrollTop only for the bottom", () => {
      openAndPageBack();
      scrollTo(450);
      const top = rowTop(timeline.getMessageElementById("m450")!);
      scrollTopWrites = 0;
      vi.advanceTimersByTime(200);
      expect(scrollTopWrites).toBe(1);
      settle();
      expect(scrollTopWrites).toBe(1);
      expect(firstVisible()).toBe(450);
      expect(rowTop(timeline.getMessageElementById("m450")!)).toBe(top);
    });

    it("trims inside a long run from one sender, and dates it by the row now first", () => {
      timeline.setMessages(msgs(0, 260, () => ({ senderId: "@bot:x", senderName: "Bot" })));
      timeline.appendMessage(msgs(260, 261, () => ({ senderId: "@bot:x", senderName: "Bot" }))[0]);
      settle();
      expect(range()).toEqual([11, 261]);
      const title = scroller.querySelector(".message-group__timestamp")!.getAttribute("title");
      expect(title).toBe(new Date(Date.UTC(2024, 0, 2) + 11 * 60_000).toLocaleString());
    });

    it("takes the selection border off a group whose selected row it removed", () => {
      const bot = () => ({ senderId: "@bot:x", senderName: "Bot" });
      timeline.setMessages(msgs(0, 250, bot));
      timeline.scrollToMessage("m0");
      expect(scroller.querySelector(".message-group--selected")).not.toBeNull();
      scrollTop = 0;
      timeline.appendMessage(msgs(250, 251, bot)[0]);
      settle();
      expect(range()).toEqual([1, 251]);
      expect(scroller.querySelector(".message-group--selected")).toBeNull();
    });

    it("leaves no separator at the edge it trimmed", () => {
      // An hour before every tenth message.
      const hour = (i: number) => ({
        timestamp: new Date(Date.UTC(2024, 0, 2) + (i + 60 * Math.floor(i / 10)) * 60_000).toISOString(),
      });
      timeline.setMessages(msgs(0, 250, hour));
      expect(scroller.querySelectorAll(".time-separator")).toHaveLength(24);
      for (const m of msgs(250, 260, hour)) timeline.appendMessage(m);
      settle();
      expect(range()).toEqual([10, 260]);
      const list = scroller.querySelector(".timeline__list")!;
      expect(list.firstElementChild!.classList.contains("message-group-wrapper")).toBe(true);
      expect(scroller.querySelectorAll(".time-separator")).toHaveLength(24);
    });
  });

  describe("what it renders next to what", () => {
    it("keeps a page out of the DOM when the window has left the buffer's start", () => {
      openAndPageBack();
      settle();
      scrollTo(ids()[0] + 100);
      settle();
      const before = range();
      expect(before[0]).toBeGreaterThan(300);
      // A fetch begun at the old edge resolves now.
      timeline.prependMessages(msgs(0, 300));
      expect(range()).toEqual(before);
      // Scrolling up gets to it in order.
      while (ids()[0] > 0) {
        const edge = ids()[0];
        scrollTo(edge + 30);
        scrollTo(edge + 1);
        expect(range()[0]).toBeLessThan(edge);
      }
      expect(range()[0]).toBe(0);
    });

    it("keeps a newer page out of the DOM when the window has left the buffer's end", () => {
      openAndPageBack();
      scrollTo(320);
      settle();
      const before = range();
      expect(before[1]).toBeLessThan(650);
      timeline.appendMessages(msgs(650, 700));
      expect(range()).toEqual(before);
    });

    it("leaves no hole before a message sent from far up in history", () => {
      openAndPageBack();
      scrollTo(320);
      settle();
      const before = range();
      expect(before[1]).toBeLessThan(650);
      timeline.appendMessageHidden(msgs(650, 651)[0]);
      expect(timeline.getLastHiddenEl()).toBeNull();
      expect(range()).toEqual(before);
      for (let end = before[1]; end < 651; end = range()[1]) {
        scrollTo(end - 60);
        scrollTo(end - 21);
      }
    });

    it("joins a sender's run across a page boundary", () => {
      const alice = () => ({ senderId: "@alice:x", senderName: "Alice" });
      timeline.setMessages(msgs(10, 13, alice));
      const onScreen = timeline.getMessageElementById("m10");
      timeline.prependMessages(msgs(5, 10, alice));
      expect(range()).toEqual([5, 13]);
      const groups = scroller.querySelectorAll(".message-group-wrapper");
      expect(groups).toHaveLength(1);
      expect(groups[0].querySelectorAll(".message-group__header")).toHaveLength(1);
      expect(groups[0].querySelector(".message-group__timestamp")!.getAttribute("title"))
        .toBe(new Date(Date.UTC(2024, 0, 2) + 5 * 60_000).toLocaleString());
      expect(timeline.getMessageElementById("m10")).toBe(onScreen);

      timeline.appendMessages(msgs(13, 15, alice));
      expect(scroller.querySelectorAll(".message-group-wrapper")).toHaveLength(1);
      expect(range()).toEqual([5, 15]);
    });

    it("puts a separator over a long gap at a boundary, whichever way it is reached", () => {
      const later = (i: number) => ({
        timestamp: new Date(Date.UTC(2024, 0, 2) + (i + (i >= 750 ? 600 : 0)) * 60_000).toISOString(),
      });
      timeline.setMessages(msgs(0, 1000, later)); // m750 on: the gap is the window's edge
      expect(scroller.querySelectorAll(".time-separator")).toHaveLength(0);
      scrollTo(752);
      expect(range()).toEqual([700, 1000]);
      const sep = scroller.querySelectorAll(".time-separator");
      expect(sep).toHaveLength(1);
      expect(sep[0].nextElementSibling).toBe(
        timeline.getMessageElementById("m750")!.closest(".message-group-wrapper"),
      );
    });

    it("highlights the selected message again when it scrolls back in", () => {
      openAndPageBack();
      timeline.scrollToMessage("m640");
      scrollTo(320);
      settle();
      expect(timeline.getMessageElementById("m640")).toBeNull();
      for (let end = range()[1]; end < 650; end = range()[1]) {
        scrollTo(end - 60);
        scrollTo(end - 21);
      }
      expect(timeline.getMessageElementById("m640")!.classList.contains("message--selected")).toBe(true);
    });
  });

  describe("when it grows", () => {
    it("adds buffered rows a viewport before either edge", () => {
      timeline.setMessages(msgs(0, 1000));
      settle();
      scrollTo(750 + VIEWPORT / ROW + 1);
      expect(range()).toEqual([750, 1000]);
      scrollTo(750 + VIEWPORT / ROW - 1);
      expect(range()).toEqual([700, 1000]);

      settle(); // trimmed to m700–m949
      const [, end] = range();
      expect(end).toBeLessThan(1000);
      scrollTo(end - (2 * VIEWPORT) / ROW - 1);
      expect(range()[1]).toBe(end);
      scrollTo(end - (2 * VIEWPORT) / ROW + 1);
      expect(range()[1]).toBe(Math.min(1000, end + 50));
    });

    it("goes on adding older rows when a fling crosses a whole chunk between events", () => {
      timeline.setMessages(msgs(0, 1000));
      settle();
      for (const start of [700, 650, 600]) {
        scrollTo(ids()[0] + 1);
        expect(range()[0]).toBe(start);
      }
    });

    it("fetches only when the buffer cannot fill the margin", () => {
      const onTop = vi.fn();
      timeline.onScrollToTop(onTop);
      timeline.setMessages(msgs(0, 260));
      settle();
      scrollTo(11); // m10 is the first rendered; ten more rows are not a viewport
      expect(range()).toEqual([0, 260]);
      expect(onTop).toHaveBeenCalledTimes(1);
    });

    it("ignores the frame in which WebKit shows the new tail after an overshoot", () => {
      timeline.setMessages(msgs(0, 1000));
      settle();
      for (let i = 0; i < 4; i++) scrollTo(ids()[0] + 1);
      settle();
      const [, end] = range();
      expect(end).toBeLessThanOrEqual(850);

      const arrive = () => {
        scrollTop = 30; // rubber-banding past the edge
        scroller.dispatchEvent(new Event("scroll"));
      };
      arrive();
      expect(range()[1]).toBe(end + 50);
      const written = scrollTop;
      // One frame at the new tail, then back to where the write put it.
      scrollTop = 0;
      scroller.dispatchEvent(new Event("scroll"));
      expect(range()[1]).toBe(end + 50);
      scrollTop = written;
      scroller.dispatchEvent(new Event("scroll"));
      expect(range()[1]).toBe(end + 50);
      // Arriving again counts.
      arrive();
      expect(range()[1]).toBe(end + 100);
    });
  });
});

describe("Avatar layer (#167)", () => {
  it("paints above every other part of a row but the action bar", () => {
    // Below any of them, WebKit composites that part of every row on its own.
    const style = document.createElement("style");
    style.textContent = BASE_CSS;
    document.head.appendChild(style);
    const host = document.createElement("div");
    host.innerHTML = `
      <div class="message-group-wrapper">
        <span class="message-group__avatar-fallback"></span><img class="message-group__avatar">
        <div class="message-group">
          <div class="message-group__header"></div>
          <div class="message"><div class="reaction-bar"></div><div class="read-receipts"></div></div>
          <div class="message"><div class="reaction-bar"></div></div>
        </div>
      </div>`;
    document.body.appendChild(host);
    const z = (el: Element) => Number(getComputedStyle(el).zIndex) || 0;
    const parts = [...host.querySelectorAll(".message-group__header, .reaction-bar, .read-receipts")].map(z);
    for (const sel of [".message-group__avatar", ".message-group__avatar-fallback"]) {
      const avatar = host.querySelector(sel)!;
      expect(getComputedStyle(avatar).position).toBe("sticky");
      expect(z(avatar)).toBeGreaterThan(Math.max(...parts));
    }
    host.remove();
    style.remove();
  });
});
