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
