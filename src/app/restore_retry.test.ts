import { describe, it, expect, vi } from "vitest";
import { armRestoreRetry, PROTECTED_DATA_EVENT, type RestoreAttempt } from "./restore_retry.js";

/** A fake document plus a fake native event bus, both fired by hand. */
function harness(opts: { loggedIn?: () => boolean; listenFails?: boolean } = {}) {
  const docListeners = new Set<() => void>();
  let visibilityState: DocumentVisibilityState = "hidden";
  const doc = {
    get visibilityState() { return visibilityState; },
    addEventListener: (_: string, cb: () => void) => { docListeners.add(cb); },
    removeEventListener: (_: string, cb: () => void) => { docListeners.delete(cb); },
  } as unknown as Pick<Document, "addEventListener" | "removeEventListener" | "visibilityState">;

  const native = new Map<string, () => void>();
  const unlisten = vi.fn();
  const listen = vi.fn(async (event: string, cb: () => void) => {
    if (opts.listenFails) throw new Error("not tauri");
    native.set(event, cb);
    return () => { native.delete(event); unlisten(); };
  });

  return {
    deps: { doc, listen, isLoggedIn: opts.loggedIn ?? (() => false) },
    show() { visibilityState = "visible"; for (const cb of [...docListeners]) cb(); },
    hide() { visibilityState = "hidden"; for (const cb of [...docListeners]) cb(); },
    unlock() { native.get(PROTECTED_DATA_EVENT)?.(); },
    docListenerCount: () => docListeners.size,
    hasNative: () => native.has(PROTECTED_DATA_EVENT),
    unlisten,
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("armRestoreRetry", () => {
  it("retries on the native unlock event and disarms once restored", async () => {
    const h = harness();
    const attempt = vi.fn(async (): Promise<RestoreAttempt> => "restored");
    armRestoreRetry(attempt, h.deps);
    await flush();

    h.unlock();
    await flush();
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(h.hasNative()).toBe(false);
    expect(h.docListenerCount()).toBe(0);

    h.show();
    await flush();
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it("retries when the page becomes visible, not when it hides", async () => {
    const h = harness();
    const attempt = vi.fn(async (): Promise<RestoreAttempt> => "locked");
    armRestoreRetry(attempt, h.deps);

    h.hide();
    await flush();
    expect(attempt).not.toHaveBeenCalled();

    h.show();
    await flush();
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it("stays armed while storage is still locked", async () => {
    const h = harness();
    const results: RestoreAttempt[] = ["locked", "locked", "restored"];
    const attempt = vi.fn(async () => results.shift()!);
    armRestoreRetry(attempt, h.deps);
    await flush();

    for (let i = 0; i < 4; i++) {
      h.unlock();
      await flush();
    }
    expect(attempt).toHaveBeenCalledTimes(3);
  });

  it("disarms when an attempt finds nothing to restore", async () => {
    const h = harness();
    const attempt = vi.fn(async (): Promise<RestoreAttempt> => "login");
    armRestoreRetry(attempt, h.deps);
    await flush();
    h.unlock();
    await flush();
    h.unlock();
    await flush();
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it("runs one attempt at a time and queues a single follow-up", async () => {
    const h = harness();
    let release!: (r: RestoreAttempt) => void;
    const attempt = vi.fn(() => new Promise<RestoreAttempt>((r) => { release = r; }));
    armRestoreRetry(attempt, h.deps);
    await flush();

    h.unlock();
    h.show();
    h.unlock();
    expect(attempt).toHaveBeenCalledTimes(1);

    release("locked");
    await flush();
    expect(attempt).toHaveBeenCalledTimes(2); // the queued follow-up

    release("restored");
    await flush();
    expect(attempt).toHaveBeenCalledTimes(2);
  });

  it("stands down without attempting once the user has logged in by hand", async () => {
    let loggedIn = false;
    const h = harness({ loggedIn: () => loggedIn });
    const attempt = vi.fn(async (): Promise<RestoreAttempt> => "locked");
    armRestoreRetry(attempt, h.deps);
    await flush();

    loggedIn = true;
    h.unlock();
    await flush();
    expect(attempt).not.toHaveBeenCalled();
    expect(h.hasNative()).toBe(false);
  });

  it("disarms on an unexpected failure instead of looping", async () => {
    const h = harness();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const attempt = vi.fn(async (): Promise<RestoreAttempt> => { throw new Error("boom"); });
    armRestoreRetry(attempt, h.deps);
    await flush();
    h.unlock();
    await flush();
    h.show();
    await flush();
    expect(attempt).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("falls back to visibility alone outside Tauri", async () => {
    const h = harness({ listenFails: true });
    const attempt = vi.fn(async (): Promise<RestoreAttempt> => "restored");
    armRestoreRetry(attempt, h.deps);
    await flush();
    h.show();
    await flush();
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it("drops a native listener that resolves after an early disarm", async () => {
    const h = harness();
    const disarm = armRestoreRetry(async () => "locked", h.deps);
    disarm();
    await flush();
    expect(h.unlisten).toHaveBeenCalledTimes(1);
    expect(h.hasNative()).toBe(false);
  });
});
