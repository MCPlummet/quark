// Settings → General tab.
//
// Confirm-redact, input (vim mode + Enter key), appearance, home, sync, read
// receipts, typing, link browser, help, security, and updates. Migrated from
// SettingsDialog._buildGeneralTab; behaviour is unchanged — the host now drives
// it through SettingsTabContext (controls/close/dispatch) instead of `this`.

import { getAppConfig, getDevtoolsSupport, listBrowsers, setAppConfig } from "../../../ipc/app_config.js";
import type { AppConfig, BrowserChoice, DevtoolsSupport } from "../../../ipc/app_config.js";
import { applyReadReceiptVisibility } from "../../../app/actions.js";
import { AppState } from "../../../app/state.js";
import { setUserColorToggles } from "../../../app/user_colors.js";
import type { SettingsControls } from "../controls.js";
import type { SettingsTab } from "../types.js";

export const generalTab: SettingsTab = {
  id: "general",
  label: "General",
  async build(ctx) {
    const { content, controls } = ctx;
    const { section, loading } = controls.loadingSection(content);

    // Mobile has no browser choice: the OS owns link handling there.
    const browsers: Promise<BrowserChoice[]> = ctx.isMobile
      ? Promise.resolve([])
      : listBrowsers().catch(() => []);

    let cfg: AppConfig;
    try {
      cfg = await getAppConfig();
    } catch {
      loading.textContent = "Failed to load config.";
      return;
    }

    section.innerHTML = "";
    section.appendChild(controls.sectionTitle("General"));

    let draft = structuredClone(cfg);

    section.appendChild(controls.checkbox(
      "Confirm before redacting messages",
      draft.general.confirm_redact,
      (v) => { draft = { ...draft, general: { ...draft.general, confirm_redact: v } }; },
    ));

    section.appendChild(controls.sectionTitle("Input"));

    section.appendChild(controls.checkbox(
      "Vim mode (modal editing with Normal/Insert/Command modes)",
      draft.general.vim_mode,
      (v) => { draft = { ...draft, general: { ...draft.general, vim_mode: v } }; },
    ));

    section.appendChild(controls.selectRow(
      "Enter key",
      draft.general.send_key_behavior,
      [
        ["auto", "Automatic (sends on desktop, newline on mobile)"],
        ["enter", "Sends the message (Shift+Enter for a newline)"],
        ["newline", "Inserts a newline (send button / Ctrl+Enter)"],
      ],
      (v) => {
        if (v === "auto" || v === "enter" || v === "newline") {
          draft = { ...draft, general: { ...draft.general, send_key_behavior: v } };
        }
      },
    ));

    section.appendChild(controls.sectionTitle("Appearance"));

    section.appendChild(controls.selectRow(
      "Icon shape",
      draft.general.icon_radius ?? "50%",
      [
        ["50%", "Circle"],
        ["8px", "Rounded square"],
        ["0", "Square"],
      ],
      (v) => {
        draft = { ...draft, general: { ...draft.general, icon_radius: v } };
        document.documentElement.style.setProperty("--icon-radius", v);
      },
    ));

    // User colors (#45): which parts of a message group show its sender's color.
    const userColorsLead = document.createElement("div");
    userColorsLead.className = "settings-dialog__hint";
    userColorsLead.textContent = "Show user color via…";
    section.appendChild(userColorsLead);
    for (const [key, label] of [["name", "Name"], ["avatar", "Avatar outline"], ["border", "Box border"]] as const) {
      section.appendChild(controls.checkbox(
        label,
        draft.user_colors[key],
        (v) => { draft = { ...draft, user_colors: { ...draft.user_colors, [key]: v } }; },
      ));
    }

    // The tabs live in account data and save as they are edited, so they get
    // their own dialog rather than riding on this tab's [save].
    section.appendChild(controls.sectionTitle("Room list"));
    section.appendChild(controls.dispatchButton(
      "[room-list tabs]",
      "Show, hide, order and edit the room-list tabs",
      () => {
        ctx.close();
        ctx.dispatch("open-tabs");
      },
    ));

    section.appendChild(controls.sectionTitle("Home"));

    section.appendChild(controls.numberRow(
      "Chats on the Home canvas",
      draft.home.dm_limit,
      1, 50,
      (v) => { draft = { ...draft, home: { ...draft.home, dm_limit: v } }; },
    ));

    section.appendChild(controls.sectionTitle("Sync"));

    section.appendChild(controls.numberRow(
      "Timeline messages to load",
      draft.sync.timeline_limit,
      10, 500,
      (v) => { draft = { ...draft, sync: { ...draft.sync, timeline_limit: v } }; },
    ));

    section.appendChild(controls.sectionTitle("Read receipts"));

    section.appendChild(controls.checkbox(
      "Send my read receipts (others see how far you've read)",
      draft.general.send_read_receipts,
      (v) => { draft = { ...draft, general: { ...draft.general, send_read_receipts: v } }; },
    ));

    section.appendChild(controls.checkbox(
      "Show others' read receipts in the timeline",
      draft.general.show_read_receipts,
      (v) => { draft = { ...draft, general: { ...draft.general, show_read_receipts: v } }; },
    ));

    section.appendChild(controls.sectionTitle("Typing"));

    section.appendChild(controls.checkbox(
      "Let others see when I'm typing",
      draft.general.send_typing_notifications,
      (v) => { draft = { ...draft, general: { ...draft.general, send_typing_notifications: v } }; },
    ));

    if (!ctx.isMobile) section.appendChild(linkSection(controls, await browsers, draft.links.browser, (browser) => {
      draft = { ...draft, links: { ...draft.links, browser } };
    }));

    // (Session verification / cross-signing and the prompt-to-verify toggle now
    // live in the Account tab.)

    // Help — the keybindings/help screen is otherwise only reachable via `?`
    // or `:help`, which mouse/touch users can't discover. Surface it here.
    section.appendChild(controls.sectionTitle("Help"));
    section.appendChild(controls.dispatchButton(
      "[keybindings & help]",
      "Open keybindings and help",
      () => {
        // One overlay at a time: close settings, then open the help dialog.
        ctx.close();
        ctx.dispatch("help");
      },
    ));

    // Debug — the Web Inspector, where the build has one (src-tauri/src/devtools.rs).
    section.appendChild(controls.sectionTitle("Debug"));
    const support = await getDevtoolsSupport().catch((): DevtoolsSupport => "none");
    const note = (text: string): HTMLElement => {
      const el = document.createElement("div");
      el.className = "settings-dialog__hint";
      el.textContent = text;
      return el;
    };
    if (support === "toggle") {
      section.appendChild(controls.checkbox(
        "Developer tools (right-click → Inspect Element, or :inspect)",
        draft.debug.devtools,
        (v) => { draft = { ...draft, debug: { ...draft.debug, devtools: v } }; },
      ));
    } else if (support === "always") {
      section.appendChild(note("Developer tools are always on in this build: right-click → Inspect Element, or :inspect."));
    } else {
      section.appendChild(note("This build has no developer tools. Build it with the `devtools` feature (Nix: withDevtools = true) to turn them on here."));
    }
    if (support !== "none") {
      section.appendChild(controls.dispatchButton(
        "[open inspector]",
        "Open the Web Inspector",
        () => {
          ctx.close();
          ctx.dispatch("open-devtools");
        },
      ));
    }

    // Save bar lives outside the content section so it aligns at the gutter
    // (not double-indented) and reads as a footer to the pane.
    const actions = document.createElement("div");
    actions.className = "settings-dialog__actions";
    actions.appendChild(controls.saveButton(async () => {
      await setAppConfig(draft);
      // Apply runtime-visible changes immediately (the vim-mode state listener
      // drives editor behaviour; read-receipt visibility re-seeds/clears here).
      AppState.set("vimMode", draft.general.vim_mode);
      AppState.set("sendKeyBehavior", draft.general.send_key_behavior);
      const receiptsChanged = draft.general.show_read_receipts !== cfg.general.show_read_receipts;
      AppState.set("showReadReceipts", draft.general.show_read_receipts);
      if (receiptsChanged) void applyReadReceiptVisibility();
      // Opting out withdraws a live announcement (the typing wiring listens).
      AppState.set("sendTypingNotices", draft.general.send_typing_notifications);
      setUserColorToggles(draft.user_colors);
    }));
    content.appendChild(actions);
  },
};

/** Value of the browser select's "Custom command…" option. Can't collide with
 *  a real command: no browser command starts with a NUL. */
const CUSTOM_BROWSER = "\u0000custom";

/**
 * Settings → General → Link: which browser opens links. The select offers the
 * system default, every browser `list_browsers` found, and a custom command,
 * which reveals a text field. A stored command that matches no preset (typed
 * by hand, or a browser since uninstalled) opens as custom so it isn't lost.
 */
export function linkSection(
  controls: SettingsControls,
  browsers: BrowserChoice[],
  current: string,
  onChange: (browser: string) => void,
): HTMLElement {
  const wrap = document.createElement("div");
  wrap.appendChild(controls.sectionTitle("Link"));

  const value = current.trim();
  const isPreset = value === "" || browsers.some((b) => b.command === value);
  let custom = isPreset ? "" : current;

  const customRow = controls.textRow("Browser command", custom, "firefox --new-window", (v) => {
    custom = v;
    onChange(v);
  });
  const hint = document.createElement("div");
  hint.className = "settings-dialog__hint";
  hint.textContent = "The link is added to the end, or replaces %u wherever it appears.";
  const showCustom = (on: boolean) => {
    customRow.style.display = on ? "" : "none";
    hint.style.display = on ? "" : "none";
  };

  wrap.appendChild(controls.selectRow(
    "Open links in",
    isPreset ? value : CUSTOM_BROWSER,
    [
      ["", "System default browser"],
      ...browsers.map((b): [string, string] => [b.command, b.name]),
      [CUSTOM_BROWSER, "Custom command…"],
    ],
    (v) => {
      const isCustom = v === CUSTOM_BROWSER;
      showCustom(isCustom);
      onChange(isCustom ? custom : v);
      if (isCustom) customRow.querySelector("input")?.focus();
    },
  ));
  wrap.appendChild(customRow);
  wrap.appendChild(hint);
  showCustom(!isPreset);
  return wrap;
}
