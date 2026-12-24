// When rooms received room (megolm) keys, and what those keys changed.
//
// The backend decrypts a page of messages with the keys it holds at that
// moment, and the page reaches the frontend some time later. Keys that arrive
// in between are announced (`quark://sync/room_keys`) while there is nothing on
// screen for them to decrypt, and nothing announces them again, so the page's
// "🔒 unable to decrypt" rows used to stay (#203). Whoever fetches messages
// therefore takes a mark before the fetch, and asks after it whether keys came.

import type { TimelineEvent } from "../ipc/types.js";

let _arrivals = 0;
/** Room → the arrival that last brought it keys. */
const _lastArrival = new Map<string, number>();

/** Record that keys arrived for these rooms. */
export function noteRoomKeys(roomIds: readonly string[]): void {
  _arrivals++;
  for (const id of roomIds) _lastArrival.set(id, _arrivals);
}

/** Take before fetching messages; pass to {@link roomKeysSince} once they are in. */
export function roomKeysMark(): number {
  return _arrivals;
}

/** Whether `roomId` received keys after `mark` was taken. */
export function roomKeysSince(mark: number, roomId: string): boolean {
  return (_lastArrival.get(roomId) ?? 0) > mark;
}

/** An event the backend had no key for; its body is the placeholder. */
export function isUndecryptable(e: Pick<TimelineEvent, "msg_type">): boolean {
  return e.msg_type === "m.room.encrypted";
}

/** Whether every undecryptable event of `held` is still undecryptable in
 *  `fetched`: re-rendering would then change none of the placeholders. */
export function nothingDecrypted(held: readonly TimelineEvent[], fetched: readonly TimelineEvent[]): boolean {
  const still = new Set(fetched.filter(isUndecryptable).map((e) => e.event_id));
  return held.every((e) => !isUndecryptable(e) || still.has(e.event_id));
}

/** Undecryptable events that can be read now, by ID; null for one that turned
 *  out not to be a message. */
export type Decrypted = ReadonlyMap<string, TimelineEvent | null>;

/** `events` with the undecryptable ones that can be read now in their places.
 *  What reached the held copy in the clear since it was fetched (reactions, its
 *  thread's reply count) stays with it. */
export function withDecrypted(events: readonly TimelineEvent[], decrypted: Decrypted): TimelineEvent[] {
  return events.flatMap((held) => {
    const now = isUndecryptable(held) ? decrypted.get(held.event_id) : undefined;
    if (now === undefined) return [held];
    if (now === null) return [];
    return [{
      ...now,
      reactions: held.reactions,
      thread_reply_count: held.thread_reply_count,
      thread_latest_reply_ts: held.thread_latest_reply_ts,
    }];
  });
}
