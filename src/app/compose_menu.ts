// Behaviour behind the compose-box context menu, and the clipboard and
// selection helpers the message menu shares with it.
//
// The rows themselves — labels, grouping, the formatting chips — are the
// registry's (see the "compose" surface there); this module only says what
// each id does to the compose box.

import { modeManager, Mode } from "../vim/mode.js";
import { openExternalUrl } from "./links.js";
import { showToast } from "../ui/NotificationToast.js";
import type { Input } from "../ui/Input.js";
import type { MenuHandlers, MenuRow } from "./context_menus.js";
import { cancelEdit, cancelReply, openEmojiPicker, openGifPicker } from "./actions.js";
import { AppState } from "./state.js";

/** Longest query echoed back inside a menu label before it gets an ellipsis. */
const QUERY_LABEL_MAX = 28;

/**
 * Markdown markers per formatting action. `parity` marks italic's `*`, which
 * doubled is bold: `*text*` and `**text**` both have a `*` on each side, so
 * italic is on only when the run of `*` around the text is odd (see
 * `Input.isSelectionWrapped`). Without it, the italic toggle stripped bold.
 */
export const FORMAT_MARKERS: Readonly<Record<string, { marker: string; parity?: boolean }>> = {
  "format-bold": { marker: "**" },
  "format-italic": { marker: "*", parity: true },
  "format-underline": { marker: "__" },
  "format-strikethrough": { marker: "~~" },
  "format-spoiler": { marker: "||" },
  "format-code": { marker: "`" },
};

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Collapse whitespace and clip, for echoing a selection inside a menu label. */
export function labelQuery(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > QUERY_LABEL_MAX ? `${flat.slice(0, QUERY_LABEL_MAX)}…` : flat;
}

/** Prefix every line with a markdown quote marker. */
export function asQuote(text: string): string {
  return text.split("\n").map((line) => `> ${line}`).join("\n");
}

export function copyToClipboard(text: string, toast: string): void {
  if (!text) return;
  void navigator.clipboard.writeText(text).then(
    () => showToast(toast),
    () => showToast("Clipboard unavailable"),
  );
}

/** The "Search web for …" row, labelled with the query it will run. */
export function searchWebRow(selection: string): MenuRow {
  return {
    label: `Search web for “${labelQuery(selection)}”`,
    action: () => openExternalUrl(`https://duckduckgo.com/?q=${encodeURIComponent(selection)}`),
  };
}

/**
 * Clear the whole in-progress composition: typed text, a pending reply, and any
 * staged attachments. `setValue` records the clear as a step of its own, so
 * one Undo brings the text back.
 */
function discardDraft(input: Input): void {
  input.setValue("");
  input.discardStagedAttachments();
  cancelReply();
  showToast("Draft discarded");
}

/**
 * The draft row while a message is being edited: cancel the edit, exactly as
 * Esc or the banner's [x] does. The box holds the message's text, not a draft —
 * the draft it displaced was set aside and comes back with its undo history —
 * so clearing the box would only throw the edit away under a misleading name.
 */
function discardRow(input: Input): MenuRow {
  if (AppState.get("editingEventId") !== null) {
    return {
      label: "Cancel edit",
      action: () => {
        cancelEdit();
        showToast("Edit cancelled");
      },
    };
  }
  return {
    disabled: input.getValue().length === 0 && !input.hasStagedAttachments(),
    action: () => discardDraft(input),
  };
}

// ── Compose menu ──────────────────────────────────────────────────────────────

/** Handlers for the compose surface, read against the box's state right now. */
export function composeMenuHandlers(input: Input): MenuHandlers {
  const selection = input.getSelectedText();
  const hasSelection = selection.length > 0;
  const handlers: MenuHandlers = {};

  // Formatting only makes sense against a selection — with a collapsed caret
  // every toggle would just drop an empty marker pair into the draft.
  if (hasSelection) {
    for (const [id, { marker, parity }] of Object.entries(FORMAT_MARKERS)) {
      handlers[id] = {
        action: () => input.toggleWrap(marker, marker, { parity }),
        active: () => input.isSelectionWrapped(marker, marker, { parity }),
      };
    }
    handlers["search-web"] = searchWebRow(selection);
    handlers["copy-as-quote"] = () => copyToClipboard(asQuote(selection), "Copied as quote");
  }

  handlers["cut"] = {
    disabled: !hasSelection,
    action: () => {
      copyToClipboard(input.getSelectedText(), "Cut");
      input.replaceSelection("");
    },
  };
  handlers["copy-selection"] = {
    disabled: !hasSelection,
    action: () => copyToClipboard(input.getSelectedText(), "Copied"),
  };
  handlers["paste"] = () => void input.pasteFromClipboard();

  handlers["open-emoji-picker"] = () => openEmojiPicker();
  handlers["open-gif-picker"] = () => openGifPicker();
  handlers["attach-file"] = () => input.openFilePicker();
  handlers["insert-mention"] = () => {
    // Autocomplete keys off the compose `input` event in Insert mode, and only
    // treats an `@` at a word boundary as the start of a query.
    modeManager.transition(Mode.Insert);
    input.focus();
    const { start } = input.getSelectionRange();
    const prev = input.getValue().slice(0, start).slice(-1);
    input.replaceSelection(prev && !/\s/.test(prev) ? " @" : "@");
  };

  handlers["compose-undo"] = { disabled: !input.canUndo(), action: () => void input.undo() };
  handlers["compose-redo"] = { disabled: !input.canRedo(), action: () => void input.redo() };
  handlers["discard-draft"] = discardRow(input);

  return handlers;
}
