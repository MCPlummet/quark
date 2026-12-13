// Settings → General tab.
//
// Confirm-redact, input (vim mode + Enter key), appearance, home, sync, read
// receipts, help, security, and updates. Migrated from
// SettingsDialog._buildGeneralTab; behaviour is unchanged — the host now drives
// it through SettingsTabContext (controls/close/dispatch) instead of `this`.

import { getAppConfig, getDevtoolsSupport, setAppConfig } from "../../../ipc/app_config.js";
import type { AppConfig, DevtoolsSupport } from "../../../ipc/app_config.js";
import { applyReadReceiptVisibility } from "../../../app/actions.js";
import { AppState } from "../../../app/state.js";
import { setUserColorToggles } from "../../../app/user_colors.js";
import type { SettingsTab } from "../types.js";

export const generalTab: SettingsTab = {
  id: "general",
  label: "General",
  async build(ctx) {
    const { content, controls } = ctx;
    const { section, loading } = controls.loadingSection(content);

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
