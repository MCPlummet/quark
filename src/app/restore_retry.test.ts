import { describe, it, expect, vi } from "vitest";
import { startSessionRestore, PROTECTED_DATA_EVENT, type RestoreAttempt, type RestoreRetryDeps } from "./restore_retry.js";

/** A fake document plus a fake native event bus, both fired by hand. */
function harness(opts: {
  loggedIn?: () => boolean;
  listenFails?: boolean;
  retryWhenLocked?: () => Promise<boolean>;
} = {}) {
  const docListeners = new Set<() => void>();
  let visibilityState: DocumentVisibilityState = "hidden";
  const doc = {
    get visibilityState() { return visibilityState; },
    addEventListener: (_: string, cb: () => void) => { docListeners.add(cb); },
    removeEventListener: (_: string, cb: () => void) => { docListeners.delete(cb); },
  } as unknown as RestoreRetryDeps["doc"];

  const native = new Map<string, () => void>();
  const unlisten = vi.fn();
  const listen = vi.fn(async (event: string, cb: () => void) => {
    if (opts.listenFails) throw new Error("not tauri");
    native.set(event, cb);
    return () => { native.delete(event); unlisten(); };
  });

  return {
    deps: {
      doc,
      listen,
      isLoggedIn: opts.loggedIn ?? (() => false),
      retryWhenLocked: opts.retryWhenLocked ?? (async () => true),
    },
    show() { visibilityState = "visible"; for (const cb of [...docListeners]) cb(); },
    hide() { visibilityState = "hidden"; for (const cb of [...docListeners]) cb(); },
    unlock() { native.get(PROTECTED_DATA_EVENT)?.(); },
    docListenerCount: () => docListeners.size,
    hasNative: () => native.has(PROTECTED_DATA_EVENT),
    unlisten,
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

/** An attempt that answers from `results` in order, then "locked". */
function scripted(...results: RestoreAttempt[]) {
  return vi.fn(async (_isRetry: boolean): Promise<RestoreAttempt> => results.shift() ?? "locked");
}

/** An attempt that stays pending until released by hand. */
function manual() {
  const pending: ((r: RestoreAttempt) => void)[] = [];
  const attempt = vi.fn((_isRetry: boolean) => new Promise<RestoreAttempt>((r) => { pending.push(r); }));
  return { attempt, release: (r: RestoreAttempt) => pending.shift()!(r) };
}

describe("startSessionRestore", () => {
  it("runs the startup attempt at once and reports its answer", async () => {
    const h = harness();
    const attempt = scripted("restored");
    const restore = startSessionRestore(attempt, h.deps);
    expect(attempt).toHaveBeenCalledWith(false);
    await expect(restore.first).resolves.toBe("restored");
    await flush();
    expect(h.hasNative()).toBe(false);
    expect(h.docListenerCount()).toBe(0);
  });

  it("retries on the native unlock event and stops once restored", async () => {
    const h = harness();
    const attempt = scripted("locked", "restored");
    startSessionRestore(attempt, h.deps);
    await flush();

    h.unlock();
    await flush();
    expect(attempt).toHaveBeenCalledTimes(2);
    expect(attempt).toHaveBeenLastCalledWith(true);
    expect(h.hasNative()).toBe(false);
    expect(h.docListenerCount()).toBe(0);

    h.show();
    await flush();
    expect(attempt).toHaveBeenCalledTimes(2);
  });

  it("retries when the page becomes visible, not when it hides", async () => {
    const h = harness();
    const attempt = scripted("locked");
    startSessionRestore(attempt, h.deps);
    await flush();

    h.hide();
    await flush();
    expect(attempt).toHaveBeenCalledTimes(1);

    h.show();
    await flush();
    expect(attempt).toHaveBeenCalledTimes(2);
  });

  it("stays armed while storage is still locked", async () => {
    const h = harness();
    const attempt = scripted("locked", "locked", "locked", "restored");
    startSessionRestore(attempt, h.deps);
    await flush();

    for (let i = 0; i < 4; i++) {
      h.unlock();
      await flush();
    }
    expect(attempt).toHaveBeenCalledTimes(4);
  });

  it("stops when an attempt finds nothing to restore", async () => {
    const h = harness();
    const attempt = scripted("locked", "login");
    startSessionRestore(attempt, h.deps);
    await flush();
    h.unlock();
    await flush();
    h.unlock();
    await flush();
    expect(attempt).toHaveBeenCalledTimes(2);
  });

  it("does not retry where the caller says locks don't lift by themselves", async () => {
    const h = harness({ retryWhenLocked: async () => false });
    const { attempt, release } = manual();
    startSessionRestore(attempt, h.deps);
    // A signal during the startup attempt, then focus changes after it: none
    // may run another attempt (on Linux each one reopens the unlock prompt).
    h.show();
    release("locked");
    await flush();
    h.unlock();
    h.hide();
    h.show();
    await flush();
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(h.hasNative()).toBe(false);
    expect(h.docListenerCount()).toBe(0);
  });

  it("keeps an unlock that lands while the startup attempt is in flight", async () => {
    // iOS can suspend the webview between the failed Keychain read and its
    // answer; the unlock arrives before the attempt has reported "locked".
    const h = harness();
    const { attempt, release } = manual();
    startSessionRestore(attempt, h.deps);
    await flush(); // native listener registered
    h.unlock();
    expect(attempt).toHaveBeenCalledTimes(1);

    release("locked");
    await flush();
    expect(attempt).toHaveBeenCalledTimes(2);
    expect(attempt).toHaveBeenLastCalledWith(true);
  });

  it("runs one attempt at a time and queues a single follow-up", async () => {
    const h = harness();
    const { attempt, release } = manual();
    startSessionRestore(attempt, h.deps);
    release("locked");
    await flush();

    h.unlock();
    h.show();
    h.unlock();
    expect(attempt).toHaveBeenCalledTimes(2);

    release("locked");
    await flush();
    expect(attempt).toHaveBeenCalledTimes(3); // the queued follow-up

    release("restored");
    await flush();
    expect(attempt).toHaveBeenCalledTimes(3);
  });

  it("stands down without attempting once the user has logged in by hand", async () => {
    let loggedIn = false;
    const h = harness({ loggedIn: () => loggedIn });
    const attempt = scripted("locked");
    startSessionRestore(attempt, h.deps);
    await flush();

    loggedIn = true;
    h.unlock();
    await flush();
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(h.hasNative()).toBe(false);
  });

  it("stops on an unexpected failure instead of looping, and reports it", async () => {
    const h = harness();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const attempt = vi.fn(async (_isRetry: boolean): Promise<RestoreAttempt> => { throw new Error("boom"); });
    const restore = startSessionRestore(attempt, h.deps);
    await expect(restore.first).rejects.toThrow("boom");
    await flush();
    h.unlock();
    h.show();
    await flush();
    expect(attempt).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("falls back to visibility alone outside Tauri", async () => {
    const h = harness({ listenFails: true });
    const attempt = scripted("locked", "restored");
    startSessionRestore(attempt, h.deps);
    await flush();
    h.show();
    await flush();
    expect(attempt).toHaveBeenCalledTimes(2);
  });

  it("drops a native listener that resolves after an early stop", async () => {
    const h = harness();
    const restore = startSessionRestore(scripted("locked"), h.deps);
    restore.stop();
    await flush();
    expect(h.unlisten).toHaveBeenCalledTimes(1);
    expect(h.hasNative()).toBe(false);
  });
});

describe("SessionRestore.hold", () => {
  it("lets an attempt in flight finish before a manual login starts", async () => {
    const h = harness();
    const { attempt, release } = manual();
    const restore = startSessionRestore(attempt, h.deps);
    release("locked");
    await flush();

    h.unlock(); // a retry is now running
    const order: string[] = [];
    const login = restore.hold(async () => { order.push("login"); });
    await flush();
    expect(order).toEqual([]);

    order.push("retry done");
    release("locked");
    await login;
    expect(order).toEqual(["retry done", "login"]);
  });

  it("starts no attempt while a login runs, and replays a signal if it fails", async () => {
    const h = harness();
    const attempt = scripted("locked", "login");
    const restore = startSessionRestore(attempt, h.deps);
    await flush();

    let finishLogin!: () => void;
    const login = restore.hold(() => new Promise<void>((r) => { finishLogin = r; }));
    await flush();
    h.unlock();
    h.show();
    await flush();
    expect(attempt).toHaveBeenCalledTimes(1);

    finishLogin(); // the login failed: still logged out
    await login;
    await flush();
    expect(attempt).toHaveBeenCalledTimes(2);
  });

  it("stops for good once a manual login succeeds", async () => {
    let loggedIn = false;
    const h = harness({ loggedIn: () => loggedIn });
    const attempt = scripted("locked");
    const restore = startSessionRestore(attempt, h.deps);
    await flush();

    await restore.hold(async () => {
      h.unlock(); // a signal mid-login is dropped, not replayed
      loggedIn = true;
    });
    await flush();
    expect(h.hasNative()).toBe(false);
    expect(h.docListenerCount()).toBe(0);

    loggedIn = false; // a later logout must not wake the retry either
    h.show();
    await flush();
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it("passes the login's result and errors through", async () => {
    const h = harness();
    const restore = startSessionRestore(scripted("restored"), h.deps);
    await expect(restore.hold(async () => 7)).resolves.toBe(7);
    await expect(restore.hold(async () => { throw new Error("bad password"); })).rejects.toThrow("bad password");
  });
});
