import { describe, it, expect, beforeEach, vi } from "vitest";
import type { AppComponents } from "../../ui/App.js";
import type { TimelineEvent } from "../../ipc/types.js";
import type { ReactionGroup } from "../../ui/Reactions.js";

// #197: a custom-emoji reaction that arrives while the room is open used to
// render as its bare mxc:// key — only the room-load path downloaded images.

const getThumbnail = vi.fn(async () => ({ data_base64: "SU1H", mime_type: "image/png", filename: null }));
vi.mock("../../ipc/index.js", () => ({
  getThumbnail: (...a: unknown[]) => getThumbnail(...(a as [])),
  sendReaction: vi.fn(async () => "$reaction:x"),
}));

import { applyIncomingReaction } from "./reactions.js";
import { setComponents, _emojiImageCache, _seenReactionEventIds, _resetEmojiThumbnailsInFlight, _downloadReactionEmoji } from "./context.js";
import { AppState } from "../state.js";

const flush = () => new Promise((r) => setTimeout(r, 0));

function event(id: string): TimelineEvent {
  return { event_id: id, sender: "@a:x", body: "hi", timestamp: 1, reactions: [] } as unknown as TimelineEvent;
}

let timelineUpdates: Array<[string, ReactionGroup[]]>;
let threadUpdates: Array<[string, ReactionGroup[]]>;

beforeEach(() => {
  _emojiImageCache.clear();
  _seenReactionEventIds.clear();
  _resetEmojiThumbnailsInFlight();
  getThumbnail.mockClear();
  timelineUpdates = [];
  threadUpdates = [];
  setComponents({
    timeline: { updateMessageReactions: (id: string, g: ReactionGroup[]) => timelineUpdates.push([id, g]) },
    threadView: { updateMessageReactions: (id: string, g: ReactionGroup[]) => threadUpdates.push([id, g]) },
  } as unknown as AppComponents);
  AppState.set("currentTimeline", [event("$m:x")]);
});

describe("applyIncomingReaction", () => {
  it("downloads a live custom-emoji reaction's image and redraws the chip with it", async () => {
    applyIncomingReaction("$m:x", "@b:x", "mxc://x/blob", "$r1:x");
    // First draw has no image yet…
    expect(timelineUpdates[0][1][0]).toMatchObject({ key: "mxc://x/blob", imageUrl: undefined });

    await flush();

    expect(getThumbnail).toHaveBeenCalledTimes(1);
    // …then the chip is redrawn with the downloaded image, in both panes.
    const last = timelineUpdates[timelineUpdates.length - 1];
    expect(last[0]).toBe("$m:x");
    expect(last[1][0]).toMatchObject({ key: "mxc://x/blob", count: 1, imageUrl: "data:image/png;base64,SU1H" });
    expect(threadUpdates[threadUpdates.length - 1][1][0].imageUrl).toBe("data:image/png;base64,SU1H");
  });

  it("uses an already-cached image at once without downloading again", async () => {
    _emojiImageCache.set("mxc://x/blob", "data:image/png;base64,Q0FDSEU=");
    applyIncomingReaction("$m:x", "@b:x", "mxc://x/blob", "$r1:x");
    await flush();
    expect(getThumbnail).not.toHaveBeenCalled();
    expect(timelineUpdates).toHaveLength(1);
    expect(timelineUpdates[0][1][0].imageUrl).toBe("data:image/png;base64,Q0FDSEU=");
  });

  it("does not download anything for a Unicode reaction", async () => {
    applyIncomingReaction("$m:x", "@b:x", "👍", "$r1:x");
    await flush();
    expect(getThumbnail).not.toHaveBeenCalled();
    expect(timelineUpdates).toHaveLength(1);
  });
});

describe("applyIncomingReaction — failed download", () => {
  it("does not redraw when the emoji image cannot be fetched", async () => {
    getThumbnail.mockRejectedValueOnce(new Error("404"));
    applyIncomingReaction("$m:x", "@b:x", "mxc://x/gone", "$r1:x");
    expect(timelineUpdates).toHaveLength(1);
    await flush();
    expect(getThumbnail).toHaveBeenCalledTimes(1);
    expect(timelineUpdates).toHaveLength(1);
    expect(threadUpdates).toHaveLength(1);
  });
});

describe("_downloadReactionEmoji", () => {
  it("redraws from current state, not the room-load snapshot", async () => {
    const snapshot = [{ ...event("$m:x"), reactions: [{ key: "mxc://x/blob", count: 1, senders: ["@a:x"], own: false, own_event_id: null }] }];
    AppState.set("currentTimeline", snapshot);
    void _downloadReactionEmoji(snapshot);
    // A live reaction lands while the image is downloading (state only, as
    // applyIncomingReaction leaves it once the bare-key chip is drawn).
    AppState.set("currentTimeline", [{ ...snapshot[0], reactions: [{ ...snapshot[0].reactions[0], count: 2, senders: ["@a:x", "@b:x"] }] }]);
    await flush();

    const last = timelineUpdates[timelineUpdates.length - 1];
    expect(last[0]).toBe("$m:x");
    expect(last[1][0]).toMatchObject({ key: "mxc://x/blob", count: 2, imageUrl: "data:image/png;base64,SU1H" });
    expect(getThumbnail).toHaveBeenCalledTimes(1);
  });
});
