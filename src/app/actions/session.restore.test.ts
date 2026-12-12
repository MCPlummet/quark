import { describe, it, expect, beforeEach, vi } from "vitest";

const ipc = vi.hoisted(() => ({
  restoreSession: vi.fn(),
  clearStoredSession: vi.fn(),
  getPlatform: vi.fn(),
}));
const setStatus = vi.hoisted(() => vi.fn());

vi.mock("../../ipc/index.js", () => ({
  ...ipc,
  login: vi.fn(),
  logout: vi.fn(),
  getOwnProfile: vi.fn(),
  downloadMedia: vi.fn(),
  getAppConfig: vi.fn(),
  setAppConfig: vi.fn(),
  requestUserColors: vi.fn(),
  verificationPromptTarget: vi.fn(),
  logVerificationPromptChoice: vi.fn(),
}));
vi.mock("./context.js", () => ({ getComponents: () => ({ loginScreen: { setStatus } }) }));
vi.mock("../session.js", () => ({ clearLegacySession: vi.fn() }));
vi.mock("../../ui/App.js", () => ({ showMainLayout: vi.fn() }));
vi.mock("../../ui/NotificationToast.js", () => ({ showSuccess: vi.fn() }));
vi.mock("./verification.js", () => ({ startVerification: vi.fn(), verificationInProgress: vi.fn() }));
vi.mock("./rooms.js", () => ({ refreshRooms: vi.fn(), applyCacheConfig: vi.fn() }));
vi.mock("./theme.js", () => ({ loadThemeFromConfig: vi.fn() }));
vi.mock("../user_colors.js", () => ({ initUserColors: vi.fn(), resetUserColors: vi.fn() }));

import { attemptSessionRestore } from "./session.js";
import type { AppComponents } from "../../ui/App.js";

const components = {} as AppComponents;

describe("attemptSessionRestore with secure storage unavailable", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ipc.restoreSession.mockResolvedValue("Unavailable");
  });

  it("promises an automatic resume on iOS, which retries on unlock", async () => {
    ipc.getPlatform.mockResolvedValue("ios");
    await expect(attemptSessionRestore(components)).resolves.toBe("locked");
    expect(setStatus).toHaveBeenCalledWith(expect.stringMatching(/will resume your session/), "error");
  });

  it("asks for a restart on Android, where nothing locks or retries", async () => {
    ipc.getPlatform.mockResolvedValue("android");
    await attemptSessionRestore(components);
    const [message] = setStatus.mock.calls[0] as [string];
    expect(message).toMatch(/Restart Quark/);
    expect(message).not.toMatch(/locked|will resume/);
  });

  it("asks for an unlock and a restart on desktop, which doesn't retry", async () => {
    ipc.getPlatform.mockResolvedValue("linux");
    await attemptSessionRestore(components);
    const [message] = setStatus.mock.calls[0] as [string];
    expect(message).toMatch(/then restart Quark/);
    expect(message).not.toMatch(/Quark will resume/);
  });

  it("leaves the status line alone on a retry", async () => {
    // It may be showing a manual login's error by now.
    await expect(attemptSessionRestore(components, true)).resolves.toBe("locked");
    expect(setStatus).not.toHaveBeenCalled();
    expect(ipc.clearStoredSession).not.toHaveBeenCalled();
  });
});

describe("attemptSessionRestore with an unusable session", () => {
  it("clears it and shows login", async () => {
    vi.clearAllMocks();
    ipc.restoreSession.mockResolvedValue("Invalid");
    ipc.clearStoredSession.mockResolvedValue(undefined);
    await expect(attemptSessionRestore(components)).resolves.toBe("login");
    expect(ipc.clearStoredSession).toHaveBeenCalledTimes(1);
  });
});

describe("attemptSessionRestore with a store that won't open", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ipc.restoreSession.mockResolvedValue("StoreUnavailable");
  });

  it("keeps the store, which holds this device's keys, and shows login", async () => {
    await expect(attemptSessionRestore(components)).resolves.toBe("login");
    expect(ipc.clearStoredSession).not.toHaveBeenCalled();
  });

  it("says nothing was deleted and that signing in replaces it", async () => {
    await attemptSessionRestore(components);
    const [message, kind] = setStatus.mock.calls[0] as [string, string];
    expect(kind).toBe("error");
    expect(message).toMatch(/Nothing was deleted/);
    expect(message).toMatch(/Signing in here instead replaces/);
  });

  it("replaces an iOS retry's \"will resume\" promise, which no longer holds", async () => {
    await expect(attemptSessionRestore(components, true)).resolves.toBe("login");
    expect(setStatus).toHaveBeenCalledWith(expect.stringMatching(/Nothing was deleted/), "error");
  });
});
