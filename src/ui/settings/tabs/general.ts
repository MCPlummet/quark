// Settings → General tab.
//
// Confirm-redact, input (vim mode + Enter key), appearance, home, sync, read
// receipts, typing, link browser, help, security, and updates. Migrated from
// SettingsDialog._buildGeneralTab; behaviour is unchanged — the host now drives
// it through SettingsTabContext (controls/close/dispatch) instead of `this`.

import { getAppConfig, getDevtoolsSupport, listBrowsers, setAppConfig, setLinkBrowser } from "../../../ipc/app_config.js";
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

    let cfg: AppConfig;
    let browsers: BrowserChoice[];
    try {
      [cfg, browsers] = await Promise.all([
        getAppConfig(),
        // Mobile has no browser choice: the OS owns link handling there.
        ctx.isMobile ? [] : listBrowsers().catch(() => []),
      ]);
    } catch {
      loading.textContent = "Failed to load config.";
      return;
    }

    section.innerHTML = "";
    section.appendChild(controls.sectionTitle("General"));

    let draft = structuredClone(cfg);
    // Saved by a command of its own: setAppConfig leaves `links` as stored.
    let linkBrowser = cfg.links.browser;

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

    section.appendChild(controls.selectRow(
      "Sync protocol",
      draft.sync.mode ?? "auto",
      [
        ["auto", "Automatic (Sliding Sync if the server supports it)"],
        ["sliding", "Sliding Sync (MSC4186)"],
        ["classic", "Classic /sync"],
      ],
      (v) => {
        if (v === "auto" || v === "sliding" || v === "classic") {
          draft = { ...draft, sync: { ...draft.sync, mode: v } };
        }
      },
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

    const onLinkChange = (browser: string): void => { linkBrowser = browser; };
    let linkEl: HTMLElement | null = null;
    if (!ctx.isMobile) {
      linkEl = linkSection(controls, browsers, linkBrowser, onLinkChange, cfg.links.rc_browser);
      section.appendChild(linkEl);
    }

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
      // Read the picked browser before any await: a pick made while this save
      // is in flight belongs to the next save, not this one.
      const browser = linkBrowser;
      await setAppConfig(draft);
      // Apply runtime-visible changes immediately (the vim-mode state listener
      // drives editor behaviour; read-receipt visibility re-seeds/clears here).
      // This runs before the link browser saves, so a refused browser can't
      // leave the rest of the saved config un-applied until restart.
      AppState.set("vimMode", draft.general.vim_mode);
      AppState.set("sendKeyBehavior", draft.general.send_key_behavior);
      const receiptsChanged = draft.general.show_read_receipts !== cfg.general.show_read_receipts;
      AppState.set("showReadReceipts", draft.general.show_read_receipts);
      if (receiptsChanged) void applyReadReceiptVisibility();
      // Opting out withdraws a live announcement (the typing wiring listens).
      AppState.set("sendTypingNotices", draft.general.send_typing_notifications);
      setUserColorToggles(draft.user_colors);
      // The backend refuses a browser it didn't detect (one uninstalled while
      // the dialog was open, or a "Custom: …" row re-picked after another value
      // saved). The rejection propagates so the button still shows [error].
      if (browser !== cfg.links.browser) {
        await setLinkBrowser(browser);
        cfg.links.browser = browser;
        // A custom command is gone from the config once another value saves:
        // re-render so its row can't be picked again (the backend would refuse it).
        // Keep a browser picked mid-save if it is still offered, so the select
        // and the next save agree; a re-picked Custom row falls back to `browser`.
        if (linkEl) {
          const offered = linkBrowser === "" || browsers.some((b) => b.command === linkBrowser);
          if (!offered) linkBrowser = browser;
          const fresh = linkSection(controls, browsers, linkBrowser, onLinkChange);
          linkEl.replaceWith(fresh);
          linkEl = fresh;
        }
      }
    }));
    content.appendChild(actions);
  },
};

/**
 * Settings → General → Link: which browser opens links. The select offers the
 * system default and every browser `list_browsers` found. Any other command
 * comes only from config.toml or quarkrc, because Quark runs it and the webview
 * must not choose what runs. One stored there is listed as it is, so opening
 * Settings doesn't lose it.
 *
 * `rcBrowser` is the command quarkrc's `set browser=` names, if it has that
 * line. It wins over anything saved here, so it is shown and the select is
 * locked: a pick would have no effect.
 */
export function linkSection(
  controls: SettingsControls,
  browsers: BrowserChoice[],
  current: string,
  onChange: (browser: string) => void,
  rcBrowser?: string,
): HTMLElement {
  const wrap = document.createElement("div");
  wrap.appendChild(controls.sectionTitle("Link"));
  const shown = rcBrowser ?? current;

  const options: [string, string][] = [
    ["", "System default browser"],
    ...browsers.map((b): [string, string] => [b.command, b.name]),
  ];
  if (!options.some(([command]) => command === shown)) options.push([shown, `Custom: ${shown}`]);
  const row = controls.selectRow("Open links in", shown, options, onChange);
  row.querySelector("select")!.disabled = rcBrowser !== undefined;
  wrap.appendChild(row);

  const hint = document.createElement("div");
  hint.className = "settings-dialog__hint";
  hint.textContent = rcBrowser !== undefined
    ? "Set by the \"set browser=\" line in quarkrc. Remove it and restart Quark to choose here."
    : "For any other command, set browser under [links] in config.toml.";
  wrap.appendChild(hint);
  return wrap;
}
