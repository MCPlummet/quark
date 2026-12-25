import { describe, it, expect, vi, beforeEach } from "vitest";
import type { AppConfig } from "../../../ipc/app_config.js";

const ipc = vi.hoisted(() => ({
  config: null as AppConfig | null,
  getAppConfig: vi.fn(),
  setAppConfig: vi.fn(),
  getDevtoolsSupport: vi.fn(),
  listBrowsers: vi.fn(),
  setLinkBrowser: vi.fn(),
}));

vi.mock("../../../ipc/app_config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../ipc/app_config.js")>();
  ipc.getAppConfig.mockImplementation(async () => structuredClone(ipc.config ?? actual.DEFAULT_APP_CONFIG));
  ipc.setAppConfig.mockResolvedValue(undefined);
  ipc.getDevtoolsSupport.mockResolvedValue("none");
  ipc.setLinkBrowser.mockResolvedValue(undefined);
  ipc.listBrowsers.mockResolvedValue([
    { name: "Firefox", command: "firefox" },
    { name: "Chromium", command: "chromium" },
  ]);
  return {
    ...actual,
    getAppConfig: ipc.getAppConfig,
    setAppConfig: ipc.setAppConfig,
    getDevtoolsSupport: ipc.getDevtoolsSupport,
    listBrowsers: ipc.listBrowsers,
    setLinkBrowser: ipc.setLinkBrowser,
  };
});
// The real module pulls in the whole app; the tab only needs this one call.
vi.mock("../../../app/actions.js", () => ({ applyReadReceiptVisibility: vi.fn() }));

import { generalTab } from "./general.js";
import { makeControls } from "../controls.js";
import { DEFAULT_APP_CONFIG } from "../../../ipc/app_config.js";
import { resetUserColors } from "../../../app/user_colors.js";
import { AppState } from "../../../app/state.js";

async function render(isMobile = false): Promise<HTMLElement> {
  const content = document.createElement("div");
  document.body.appendChild(content);
  await generalTab.build({ content, controls: makeControls(), isMobile, close: vi.fn(), dispatch: vi.fn() });
  return content;
}

function checkbox(content: HTMLElement, label: string): HTMLInputElement {
  const lbl = [...content.querySelectorAll("label")].find((l) => l.textContent?.trim() === label);
  if (!lbl) throw new Error(`no checkbox "${label}"`);
  return lbl.querySelector("input")!;
}

async function save(content: HTMLElement): Promise<void> {
  const btn = [...content.querySelectorAll("button")].find((b) => b.textContent === "[save]")!;
  btn.click();
  await new Promise((r) => setTimeout(r, 0));
}

describe("General → Appearance → Show user color via…", () => {
  beforeEach(() => {
    resetUserColors();
    document.body.innerHTML = "";
    ipc.setAppConfig.mockClear();
    ipc.config = structuredClone(DEFAULT_APP_CONFIG);
  });

  it("shows the three toggles with config values", async () => {
    ipc.config!.user_colors = { name: true, avatar: false, border: true, overrides: {} };
    const content = await render();
    expect(content.textContent).toContain("Show user color via…");
    expect(checkbox(content, "Name").checked).toBe(true);
    expect(checkbox(content, "Avatar outline").checked).toBe(false);
    expect(checkbox(content, "Box border").checked).toBe(true);
  });

  it("saves toggles and applies them live", async () => {
    const content = await render();
    const avatar = checkbox(content, "Avatar outline");
    avatar.checked = true;
    avatar.dispatchEvent(new Event("change"));
    await save(content);
    expect(ipc.setAppConfig).toHaveBeenCalledTimes(1);
    expect(ipc.setAppConfig.mock.calls[0][0].user_colors.avatar).toBe(true);
    expect(document.documentElement.classList.contains("uc-avatar")).toBe(true);
  });

  it("keeps overrides untouched on save", async () => {
    ipc.config!.user_colors.overrides = { "@a:x": "#ff4466" };
    const content = await render();
    const name = checkbox(content, "Name");
    name.checked = false;
    name.dispatchEvent(new Event("change"));
    await save(content);
    expect(ipc.setAppConfig.mock.calls[0][0].user_colors.overrides).toEqual({ "@a:x": "#ff4466" });
  });
});

describe("General → Debug", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
    ipc.setAppConfig.mockClear();
    ipc.config = structuredClone(DEFAULT_APP_CONFIG);
  });

  const DEVTOOLS = "Developer tools (right-click → Inspect Element, or :inspect)";
  const button = (content: HTMLElement) =>
    [...content.querySelectorAll("button")].find((b) => b.textContent === "[open inspector]");

  it("offers the switch in a build that can toggle the inspector, and saves it", async () => {
    ipc.getDevtoolsSupport.mockResolvedValueOnce("toggle");
    const content = await render();
    const box = checkbox(content, DEVTOOLS);
    expect(box.checked).toBe(false);
    box.click();
    await save(content);
    expect(ipc.setAppConfig).toHaveBeenCalledWith(expect.objectContaining({ debug: { devtools: true } }));
    expect(button(content)).toBeDefined();
  });

  it("says a debug build always has it", async () => {
    ipc.getDevtoolsSupport.mockResolvedValueOnce("always");
    const content = await render();
    expect(content.textContent).toContain("always on in this build");
    expect(() => checkbox(content, DEVTOOLS)).toThrow();
    expect(button(content)).toBeDefined();
  });

  it("says how to get one in a build without it", async () => {
    ipc.getDevtoolsSupport.mockResolvedValueOnce("none");
    const content = await render();
    expect(content.textContent).toContain("withDevtools = true");
    expect(button(content)).toBeUndefined();
  });
});

describe("General → Link", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
    ipc.setAppConfig.mockClear();
    ipc.setLinkBrowser.mockClear();
    ipc.config = structuredClone(DEFAULT_APP_CONFIG);
  });

  const browserSelect = (content: HTMLElement) =>
    [...content.querySelectorAll<HTMLElement>(".settings-dialog__row")]
      .find((r) => r.textContent?.startsWith("Open links in"))!
      .querySelector("select")!;
  const pick = (sel: HTMLSelectElement, value: string) => {
    sel.value = value;
    sel.dispatchEvent(new Event("change"));
  };

  it("offers the system default and the browsers found", async () => {
    const content = await render();
    const sel = browserSelect(content);
    expect([...sel.options].map((o) => o.textContent)).toEqual(["System default browser", "Firefox", "Chromium"]);
    expect(sel.selectedOptions[0].textContent).toBe("System default browser");
  });

  it("saves a picked browser through its own command", async () => {
    const content = await render();
    pick(browserSelect(content), "chromium");
    await save(content);
    expect(ipc.setLinkBrowser.mock.calls).toEqual([["chromium"]]);
  });

  // It can only have come from config.toml or quarkrc, and stays until changed.
  it("shows a command that matches no browser, and leaves it alone on save", async () => {
    ipc.config!.links.browser = "flatpak run org.mozilla.firefox %u";
    const content = await render();
    expect(browserSelect(content).selectedOptions[0].textContent).toBe("Custom: flatpak run org.mozilla.firefox %u");
    await save(content);
    expect(ipc.setAppConfig).toHaveBeenCalled();
    expect(ipc.setLinkBrowser).not.toHaveBeenCalled();
  });

  // quarkrc wins over what is saved here, so a pick would do nothing (#200).
  it("shows the browser quarkrc sets, locked, and saves nothing over the stored one", async () => {
    ipc.config!.links = { browser: "firefox", rc_browser: "chromium" };
    const content = await render();
    const sel = browserSelect(content);
    expect(sel.selectedOptions[0].textContent).toBe("Chromium");
    expect(sel.disabled).toBe(true);
    expect(content.textContent).toContain("Set by the \"set browser=\" line in quarkrc");
    await save(content);
    expect(ipc.setAppConfig).toHaveBeenCalled();
    expect(ipc.setLinkBrowser).not.toHaveBeenCalled();
  });

  it("shows the system default when quarkrc asks for it", async () => {
    ipc.config!.links = { browser: "firefox", rc_browser: "" };
    const sel = browserSelect(await render());
    expect(sel.selectedOptions[0].textContent).toBe("System default browser");
    expect(sel.disabled).toBe(true);
  });

  it("leaves the select open without a quarkrc line", async () => {
    expect(browserSelect(await render()).disabled).toBe(false);
  });

  it("offers no way to type a command", async () => {
    const content = await render();
    expect(content.querySelector("input[type=text]")).toBeNull();
  });

  it("returns to the system default", async () => {
    ipc.config!.links.browser = "firefox";
    const content = await render();
    pick(browserSelect(content), "");
    await save(content);
    expect(ipc.setLinkBrowser.mock.calls).toEqual([[""]]);
  });

  const saveButton = (content: HTMLElement) =>
    [...content.querySelectorAll("button")].find((b) => b.textContent === "[save]" || b.textContent === "[saved!]" || b.textContent === "[error]")!;

  // #200: a refused browser used to skip the AppState block after it.
  it("still applies the rest of the config when the browser is refused", async () => {
    AppState.set("vimMode", true);
    AppState.set("sendTypingNotices", true);
    ipc.setLinkBrowser.mockRejectedValueOnce(new Error("unknown browser"));
    const content = await render();
    checkbox(content, "Vim mode (modal editing with Normal/Insert/Command modes)").click();
    checkbox(content, "Let others see when I'm typing").click();
    checkbox(content, "Avatar outline").click();
    pick(browserSelect(content), "chromium");
    await save(content);
    expect(ipc.setAppConfig).toHaveBeenCalledTimes(1);
    expect(AppState.get("vimMode")).toBe(false);
    expect(AppState.get("sendTypingNotices")).toBe(false);
    expect(document.documentElement.classList.contains("uc-avatar")).toBe(true);
    // The failure is still surfaced, and the unsaved browser is retried next save.
    expect(saveButton(content).textContent).toBe("[error]");
    ipc.setLinkBrowser.mockClear();
    saveButton(content).click();
    await new Promise((r) => setTimeout(r, 0));
    expect(ipc.setLinkBrowser.mock.calls).toEqual([["chromium"]]);
  });

  it("drops the Custom row once another browser has saved", async () => {
    ipc.config!.links.browser = "flatpak run org.mozilla.firefox %u";
    const content = await render();
    pick(browserSelect(content), "firefox");
    await save(content);
    expect(ipc.setLinkBrowser.mock.calls).toEqual([["firefox"]]);
    const sel = browserSelect(content);
    expect([...sel.options].map((o) => o.textContent)).toEqual(["System default browser", "Firefox", "Chromium"]);
    expect(sel.value).toBe("firefox");
    expect(content.textContent?.match(/Open links in/g)?.length).toBe(1);
  });

  it("keeps the Custom row when the browser save fails", async () => {
    ipc.config!.links.browser = "flatpak run org.mozilla.firefox %u";
    ipc.setLinkBrowser.mockRejectedValueOnce(new Error("unknown browser"));
    const content = await render();
    pick(browserSelect(content), "firefox");
    await save(content);
    expect([...browserSelect(content).options].map((o) => o.textContent)).toContain("Custom: flatpak run org.mozilla.firefox %u");
  });

  it("applies nothing when the config itself is refused", async () => {
    AppState.set("vimMode", true);
    ipc.setAppConfig.mockRejectedValueOnce(new Error("write failed"));
    const content = await render();
    checkbox(content, "Vim mode (modal editing with Normal/Insert/Command modes)").click();
    pick(browserSelect(content), "chromium");
    await save(content);
    expect(AppState.get("vimMode")).toBe(true);
    expect(ipc.setLinkBrowser).not.toHaveBeenCalled();
    expect(saveButton(content).textContent).toBe("[error]");
  });

  it("saves the browser picked when save was pressed, not one picked mid-save", async () => {
    let finish!: () => void;
    ipc.setAppConfig.mockImplementationOnce(() => new Promise<void>((r) => { finish = r; }));
    const content = await render();
    const sel = browserSelect(content);
    pick(sel, "chromium");
    saveButton(content).click();
    pick(sel, "firefox");
    finish();
    await new Promise((r) => setTimeout(r, 0));
    expect(ipc.setLinkBrowser.mock.calls).toEqual([["chromium"]]);
    // The later pick is still pending: the re-rendered select shows it, and
    // the next save sends it.
    expect(browserSelect(content).value).toBe("firefox");
    ipc.setLinkBrowser.mockClear();
    saveButton(content).click();
    await new Promise((r) => setTimeout(r, 0));
    expect(ipc.setLinkBrowser.mock.calls).toEqual([["firefox"]]);
  });

  it("falls back to the saved browser when the Custom row is re-picked mid-save", async () => {
    const custom = "flatpak run org.mozilla.firefox %u";
    ipc.config!.links.browser = custom;
    let finish!: () => void;
    ipc.setAppConfig.mockImplementationOnce(() => new Promise<void>((r) => { finish = r; }));
    const content = await render();
    const sel = browserSelect(content);
    pick(sel, "firefox");
    saveButton(content).click();
    pick(sel, custom);
    finish();
    await new Promise((r) => setTimeout(r, 0));
    // The Custom row is gone, so the select and the next save both use firefox.
    const fresh = browserSelect(content);
    expect([...fresh.options].map((o) => o.value)).not.toContain(custom);
    expect(fresh.value).toBe("firefox");
    ipc.setLinkBrowser.mockClear();
    saveButton(content).click();
    await new Promise((r) => setTimeout(r, 0));
    expect(ipc.setLinkBrowser).not.toHaveBeenCalled();
    expect(saveButton(content).textContent).toBe("[saved!]");
  });

  it("ignores a second save while the first is in flight", async () => {
    let finish!: () => void;
    ipc.setAppConfig.mockImplementationOnce(() => new Promise<void>((r) => { finish = r; }));
    const content = await render();
    const sel = browserSelect(content);
    pick(sel, "chromium");
    saveButton(content).click();
    pick(sel, "firefox");
    saveButton(content).click();
    finish();
    await new Promise((r) => setTimeout(r, 0));
    expect(ipc.setAppConfig).toHaveBeenCalledTimes(1);
    expect(ipc.setLinkBrowser.mock.calls).toEqual([["chromium"]]);
  });

  it("is hidden on mobile, where the OS owns links", async () => {
    const content = await render(true);
    expect(content.textContent).not.toContain("Open links in");
  });
});
