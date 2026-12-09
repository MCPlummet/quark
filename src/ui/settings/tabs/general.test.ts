import { describe, it, expect, vi, beforeEach } from "vitest";
import type { AppConfig } from "../../../ipc/app_config.js";

const ipc = vi.hoisted(() => ({
  config: null as AppConfig | null,
  getAppConfig: vi.fn(),
  setAppConfig: vi.fn(),
  getDevtoolsSupport: vi.fn(),
  listBrowsers: vi.fn(),
}));

vi.mock("../../../ipc/app_config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../ipc/app_config.js")>();
  ipc.getAppConfig.mockImplementation(async () => structuredClone(ipc.config ?? actual.DEFAULT_APP_CONFIG));
  ipc.setAppConfig.mockResolvedValue(undefined);
  ipc.getDevtoolsSupport.mockResolvedValue("none");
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
  };
});
// The real module pulls in the whole app; the tab only needs this one call.
vi.mock("../../../app/actions.js", () => ({ applyReadReceiptVisibility: vi.fn() }));

import { generalTab } from "./general.js";
import { makeControls } from "../controls.js";
import { DEFAULT_APP_CONFIG } from "../../../ipc/app_config.js";
import { resetUserColors } from "../../../app/user_colors.js";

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
    ipc.config = structuredClone(DEFAULT_APP_CONFIG);
  });

  const browserSelect = (content: HTMLElement) =>
    [...content.querySelectorAll<HTMLElement>(".settings-dialog__row")]
      .find((r) => r.textContent?.startsWith("Open links in"))!
      .querySelector("select")!;
  const commandRow = (content: HTMLElement) =>
    [...content.querySelectorAll<HTMLElement>(".settings-dialog__row")]
      .find((r) => r.textContent?.startsWith("Browser command"))!;
  const pick = (sel: HTMLSelectElement, value: string) => {
    sel.value = value;
    sel.dispatchEvent(new Event("change"));
  };
  const savedBrowser = () => (ipc.setAppConfig.mock.lastCall![0] as AppConfig).links.browser;

  it("offers the system default, the browsers found, and a custom command", async () => {
    const content = await render();
    const sel = browserSelect(content);
    expect([...sel.options].map((o) => o.textContent)).toEqual([
      "System default browser", "Firefox", "Chromium", "Custom command…",
    ]);
    expect(sel.selectedOptions[0].textContent).toBe("System default browser");
    expect(commandRow(content).style.display).toBe("none");
  });

  it("saves a picked browser's command", async () => {
    const content = await render();
    pick(browserSelect(content), "chromium");
    await save(content);
    expect(savedBrowser()).toBe("chromium");
  });

  it("opens a command that matches no preset as custom, so it isn't lost", async () => {
    ipc.config!.links.browser = "flatpak run org.mozilla.firefox %u";
    const content = await render();
    expect(browserSelect(content).selectedOptions[0].textContent).toBe("Custom command…");
    const input = commandRow(content).querySelector("input")!;
    expect(commandRow(content).style.display).toBe("");
    expect(input.value).toBe("flatpak run org.mozilla.firefox %u");

    input.value = "librewolf";
    input.dispatchEvent(new Event("input"));
    await save(content);
    expect(savedBrowser()).toBe("librewolf");
  });

  it("returns to the system default", async () => {
    ipc.config!.links.browser = "firefox";
    const content = await render();
    pick(browserSelect(content), "");
    await save(content);
    expect(savedBrowser()).toBe("");
  });

  it("is hidden on mobile, where the OS owns links", async () => {
    const content = await render(true);
    expect(content.textContent).not.toContain("Open links in");
  });
});
