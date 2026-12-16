// The action registry — one source of truth for what Quark can do.
//
// Before this module the same action was described in four places that drifted
// apart: KNOWN_COMMANDS (tab completion), the executeCommand switch (behaviour),
// HelpDialog's COMMANDS/BINDINGS tables (documentation), and the inline
// ContextMenuEntry literals in keyboard.ts (menus, with hardcoded `hint:`
// strings that lied as soon as the user remapped anything). `:room-settings`
// executed but never tab-completed; Help omitted fourteen implemented commands
// and advertised `:upload`, a stub.
//
// So the *metadata* lives here and the *behaviour* stays where it was. Every
// entry carries a stable `id`; consumers look an entry up and read whatever
// facet they need — command name and aliases, default binding, menu label and
// grouping, which surfaces the action is reachable from. Behaviour keeps living
// in dispatchAction (for the no-argument actions) and executeCommand (for the
// ones that parse arguments), both of which now switch on the registry's id
// rather than on raw user input, so an alias is resolved exactly once.
//
// This file is deliberately free of UI and action-layer imports: the parity
// test (#104) and the command palette (#98) both need to read the registry
// without dragging the DOM in behind it. The one runtime import is the keymap
// manager, which is itself dependency-free, and only for resolving a *live*
// binding — the whole point being that a menu hint reflects the user's quarkrc
// rather than what the default happened to be when the menu was written.

import { keymapManager, type KeyContext } from "../vim/keybindings.js";

// ── Facets ───────────────────────────────────────────────────────────────────

/**
 * What must be true for an action to be offered.
 *
 * Checked by {@link isAvailable} against a snapshot of app state, so the same
 * predicate filters the command palette, greys out a menu row, and decides
 * whether a `:` command can run at all — rather than each surface inventing its
 * own "is there a room selected?" test and disagreeing at the edges.
 */
export type Requirement =
  | "session"      // logged in
  | "room"         // a room is open
  | "space"        // a space is selected
  | "message"      // a timeline message is selected
  | "own-message"  // …and the account sent it (implies "message")
  | "thread"       // a thread is open
  | "desktop";     // not available in mobile mode

/** Context menus an action can appear in. */
export type MenuSurface =
  | "message"
  | "room"
  | "space"
  | "section"
  /** A room-list tab on the space strip (Home, All Rooms, your own). */
  | "tab"
  /** The space strip's empty space, below and between its icons. */
  | "strip"
  /**
   * The mobile top bar's ⋮ menu. Mobile hides the desktop room header, which
   * carried the only pointer affordance for search and pinned messages, so
   * this surface is where that chrome went (#99).
   */
  | "overflow"
  /** The room list header's `+`: new room, new space, browse the directory. */
  | "create"
  /**
   * Right-click inside the compose box. Desktop only: on touch the native
   * selection callout is the editing UI, and a second one would fight it.
   */
  | "compose";

/**
 * Non-menu places an action has a dedicated on-screen control. Declaring it
 * here is what lets the parity test (#104) tell "reachable by mouse" from
 * "reachable only if you know the keystroke".
 */
export type ChromeSurface =
  | "room-header"
  | "mobile-top-bar"
  | "compose"
  | "space-strip"
  | "status-bar"
  | "drawer"
  | "settings"
  | "timeline"
  /** The room list header's sort button, shown while a tab is listed. */
  | "room-list-header";

export interface BindingSpec {
  /** Key sequence in keymapManager's syntax, e.g. "gg" or "Ctrl-e". */
  sequence: string;
  context: KeyContext;
}

export interface CommandSpec {
  /** Canonical name, without the leading colon. */
  name: string;
  /** Accepted alternatives. Resolved to the canonical id before dispatch. */
  aliases?: readonly string[];
  /** Usage hint for help and the palette, e.g. "<room-id|alias>". */
  args?: string;
}

export interface MenuSpec {
  surface: MenuSurface;
  label: string;
  /**
   * Rows are sorted by (group, order) and a separator is drawn between groups,
   * which is how the menus keep their shape without a builder having to
   * interleave `{ separator: true }` literals by hand.
   */
  group: number;
  order: number;
  /** Rendered as destructive (leave, redact, …). */
  danger?: boolean;
  /**
   * What the row does when its `requires` fail against the menu's target.
   * Hidden by default; "disable" keeps it listed but greyed, for rows whose
   * absence would read as a missing feature — Edit and Delete on someone
   * else's message.
   */
  whenUnavailable?: "hide" | "disable";
  /**
   * Hint for a key the platform owns rather than the keymap — Ctrl-x in a
   * text field — or a glyph naming where the row goes (↗ leaves the app). Never
   * set it for anything a quarkrc can rebind: those hints come from the live
   * keymap, which is the reason this registry exists.
   */
  hint?: string;
  /**
   * Render as a toggle in the group's chip row rather than as a menu row, with
   * this as its glyph. The label becomes the chip's tooltip.
   */
  chip?: string;
  /** Chip glyph in the secondary accent (the inline-code chip). */
  accent?: boolean;
}

/**
 * Section-header titles for surfaces whose groups are named. A surface listed
 * here draws a header strip above each group; any other surface separates its
 * groups with a plain rule.
 */
export const MENU_SECTIONS: Readonly<Partial<Record<MenuSurface, Readonly<Record<number, string>>>>> = {
  message: { 0: "link", 1: "respond", 2: "clipboard", 3: "selection", 4: "save", 5: "event" },
  compose: { 1: "format", 2: "clipboard", 3: "selection", 4: "insert", 5: "draft" },
};

/** Why a compose-menu row needs no keyboard or touch path of its own. */
const EDITING_EXEMPT =
  "Restates an editing affordance the platform already gives keyboard and touch users — the text field's own keys and the native selection callout.";

/** Why a link row needs no keyboard or touch path of its own. */
const LINK_EXEMPT =
  "Targets the link under the pointer, which only a pointer has. A tap or click on the link already opens it, and on touch the long-press callout copies it.";

/** Why a formatting toggle has no touch path. */
const FORMAT_EXEMPT =
  "Touch has no compose menu by decision (#54): a custom mobile format bar duplicates the native selection callout poorly, and doing it properly needs native UIEditMenuInteraction / Android ActionMode work.";

export interface ActionEntry {
  /** Stable identifier. Matches the dispatchAction case where one exists. */
  id: string;
  /** One line, shown in help and the palette. */
  description: string;
  requires?: readonly Requirement[];
  command?: CommandSpec;
  bindings?: readonly BindingSpec[];
  menus?: readonly MenuSpec[];
  chrome?: readonly ChromeSurface[];
  /**
   * Whether the action is offered in the command palette. Defaults to true for
   * anything with a `command`; pure navigation (`nav-down`, `close`) opts out —
   * running "move selection down" from a palette makes no sense.
   */
  palette?: boolean;
  /** Mode label for the help dialog's MODE column. Derived when omitted. */
  mode?: string;
  /**
   * Id of a confirm-wrapped variant to invoke in place of running this action's
   * command outright.
   *
   * The `:` form is typed deliberately, character by character, and is allowed
   * to act at once. A palette row is not: it is reached by fuzzy match, so `:le`
   * focuses `:leave` and a single Enter would leave the room irreversibly. The
   * confirm-wrapped ids already exist for the menus — this points the palette at
   * the same one rather than giving it a faster path to the destructive thing
   * than any other surface has.
   */
  confirmVia?: string;
  /**
   * Why this action needs no pointer or touch affordance.
   *
   * The parity test (#104) fails any entry that is keyboard-only, so an action
   * that genuinely cannot have one states its reason here and the reason
   * travels with the entry rather than living in a list somewhere else. An
   * empty string is not accepted: if you cannot say why, it is a gap.
   */
  parityExempt?: string;
}

// ── The registry ─────────────────────────────────────────────────────────────

const ACTION_LITERALS = [
  // ── Modes ──────────────────────────────────────────────────────────────
  {
    id: "mode-insert",
    description: "Enter insert mode",
    bindings: [{ sequence: "i", context: "global" }],
    palette: false,
    parityExempt:
      "Vim mode transition; no meaning outside modal editing.",
  },
  {
    id: "mode-command",
    description: "Open the command bar",
    bindings: [{ sequence: ":", context: "global" }],
    palette: false,
    parityExempt:
      "Vim mode transition; no meaning outside modal editing.",
  },
  {
    id: "mode-visual",
    description: "Enter visual mode",
    bindings: [{ sequence: "v", context: "global" }],
    palette: false,
    parityExempt:
      "Vim mode transition; no meaning outside modal editing.",
  },

  // ── Navigation ─────────────────────────────────────────────────────────
  {
    id: "nav-down",
    description: "Select next item",
    bindings: [
      { sequence: "j", context: "global" },
      { sequence: "ArrowDown", context: "global" },
    ],
    palette: false,
    parityExempt:
      "Navigation \u2014 the pointer equivalent is clicking the thing itself.",
  },
  {
    id: "nav-up",
    description: "Select previous item",
    bindings: [
      { sequence: "k", context: "global" },
      { sequence: "ArrowUp", context: "global" },
    ],
    palette: false,
    parityExempt:
      "Navigation \u2014 the pointer equivalent is clicking the thing itself.",
  },
  {
    id: "nav-left",
    description: "Move focus to the panel on the left",
    bindings: [
      { sequence: "h", context: "global" },
      { sequence: "ArrowLeft", context: "global" },
    ],
    palette: false,
    parityExempt:
      "Navigation \u2014 the pointer equivalent is clicking the thing itself.",
  },
  {
    id: "nav-right",
    description: "Move focus to the panel on the right",
    bindings: [
      { sequence: "l", context: "global" },
      { sequence: "ArrowRight", context: "global" },
    ],
    palette: false,
    parityExempt:
      "Navigation \u2014 the pointer equivalent is clicking the thing itself.",
  },
  {
    id: "jump-top",
    description: "Jump to the first item",
    bindings: [{ sequence: "gg", context: "global" }],
    palette: false,
    parityExempt:
      "Navigation \u2014 the pointer equivalent is clicking the thing itself.",
  },
  {
    id: "jump-bottom",
    description: "Jump to the last item",
    bindings: [{ sequence: "G", context: "global" }],
    palette: false,
    parityExempt:
      "Navigation \u2014 the pointer equivalent is clicking the thing itself.",
  },
  {
    id: "select",
    description: "Open the focused item",
    bindings: [
      { sequence: "Enter", context: "global" },
      { sequence: "o", context: "global" },
    ],
    palette: false,
    parityExempt:
      "Navigation \u2014 the pointer equivalent is clicking the thing itself.",
  },
  {
    // `o` in the timeline drops a caret into the selected message instead of
    // running the generic select; other panels keep `o` as a select alias.
    id: "enter-text-select",
    description: "Select text within the message",
    requires: ["message"],
    bindings: [{ sequence: "o", context: "timeline" }],
    palette: false,
    parityExempt:
      "Navigation \u2014 the pointer equivalent is clicking the thing itself.",
  },
  {
    id: "close",
    description: "Clear selection / close the active panel",
    bindings: [{ sequence: "Escape", context: "global" }],
    palette: false,
    parityExempt:
      "Navigation \u2014 the pointer equivalent is clicking the thing itself.",
  },
  // \u2500\u2500 Picker navigation (pmap) \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500
  // Keys a picker's grid resolves beyond movement. Registered here, rather
  // than matched as literals in each picker, so `pmap` can rebind them.
  {
    id: "picker-search",
    description: "Picker: focus the search field",
    bindings: [{ sequence: "/", context: "picker" }],
    palette: false,
    parityExempt:
      "Picker navigation \u2014 the pointer equivalent is clicking the search field.",
  },
  {
    id: "picker-prev-section",
    description: "Picker: jump to the previous emoji category",
    bindings: [{ sequence: "[", context: "picker" }],
    palette: false,
    parityExempt:
      "Picker navigation \u2014 the pointer equivalent is clicking a category button.",
  },
  {
    id: "picker-next-section",
    description: "Picker: jump to the next emoji category",
    bindings: [{ sequence: "]", context: "picker" }],
    palette: false,
    parityExempt:
      "Picker navigation \u2014 the pointer equivalent is clicking a category button.",
  },
  {
    // The palette itself — excluded from its own listing, and from the `:`
    // vocabulary, because reaching it already means you are in it.
    id: "open-command-palette",
    description: "Search rooms and commands",
    requires: ["session"],
    bindings: [{ sequence: "Ctrl-k", context: "global" }],
    chrome: ["status-bar"],
    palette: false,
  },

  // ── Message actions ────────────────────────────────────────────────────
  {
    id: "reply",
    description: "Reply to the selected message",
    requires: ["message"],
    bindings: [{ sequence: "r", context: "global" }],
    menus: [{ surface: "message", label: "Reply", group: 1, order: 1 }],
    chrome: ["timeline"],
    palette: false,
  },
  {
    id: "react",
    description: "React to the selected message",
    requires: ["message"],
    bindings: [{ sequence: "e", context: "global" }],
    menus: [{ surface: "message", label: "React", group: 1, order: 2 }],
    chrome: ["timeline"],
    palette: false,
  },
  {
    // A toggle: with a thread open, `t` closes it whatever is selected.
    id: "open-thread",
    description: "Reply in the selected message's thread (again to close it)",
    requires: ["message"],
    bindings: [{ sequence: "t", context: "global" }],
    menus: [{ surface: "message", label: "Reply in thread", group: 1, order: 3 }],
    chrome: ["timeline"],
    palette: false,
  },
  {
    // Esc (`close`) and `t` close it from the keyboard; the panel's [x], its
    // dimmed backdrop and the compose banner's [x] by pointer and touch. In the
    // palette as well, so "how do I get out of this thread" has an answer that
    // needs none of those to be known (#131).
    id: "close-thread",
    description: "Close the open thread and return to the room",
    requires: ["thread"],
    chrome: ["compose"],
    palette: true,
  },
  {
    id: "copy-message",
    description: "Copy the selected message's text",
    requires: ["message"],
    bindings: [{ sequence: "y", context: "global" }],
    menus: [{ surface: "message", label: "Copy message text", group: 2, order: 1 }],
    palette: false,
  },
  {
    id: "copy-as-quote",
    description: "Copy text as a markdown quote",
    menus: [
      { surface: "message", label: "Copy as quote", group: 2, order: 2 },
      { surface: "compose", label: "Copy as quote", group: 3, order: 2 },
    ],
    palette: false,
    parityExempt:
      "`>` (quote-selection) is the keyboard form, and quotes straight into the compose box rather than via the clipboard.",
  },
  {
    // Mobile only, and expressed by the caller withholding the handler off
    // mobile rather than by a requirement: on desktop you select text by
    // dragging, and the row would be noise.
    id: "select-message-text",
    description: "Select text within the message",
    requires: ["message"],
    menus: [{ surface: "message", label: "Select text", group: 2, order: 3 }],
    palette: false,
    parityExempt:
      "Keyboard users reach the same thing through enter-text-select (`o`), which is the richer form; this row exists because that path needs a caret and mobile has none.",
  },
  {
    // Offered only with a selection, by the caller withholding the handler
    // otherwise. Its label echoes the query, which the caller supplies.
    id: "search-web",
    description: "Search the web for the selected text",
    menus: [
      { surface: "message", label: "Search web", group: 3, order: 1, hint: "\u2197" },
      { surface: "compose", label: "Search web", group: 3, order: 1, hint: "\u2197" },
    ],
    palette: false,
    parityExempt:
      "Leaves the app for a browser search; the browser is the keyboard path, and a binding would be a shortcut to a URL.",
  },
  {
    id: "copy-selection",
    description: "Copy the selected text",
    menus: [
      { surface: "message", label: "Copy selected text", group: 3, order: 2, hint: "Ctrl-c" },
      { surface: "compose", label: "Copy", group: 2, order: 2, hint: "Ctrl-c" },
    ],
    palette: false,
    parityExempt: EDITING_EXEMPT,
  },
  {
    // Offered only when the right-click landed on a link, by the caller
    // withholding the handler otherwise — the menu's first section, since the
    // link is the most specific thing under the pointer.
    id: "open-link",
    description: "Open the link under the pointer in the browser",
    menus: [{ surface: "message", label: "Open link", group: 0, order: 1, hint: "↗" }],
    palette: false,
    parityExempt: LINK_EXEMPT,
  },
  {
    id: "copy-link",
    description: "Copy the address of the link under the pointer",
    menus: [{ surface: "message", label: "Copy link", group: 0, order: 2 }],
    palette: false,
    parityExempt: LINK_EXEMPT,
  },
  {
    // Image messages only, and Photos only on a platform with a photo library
    // (#124) — both expressed by the caller withholding the handler, since
    // neither is something `requires` can say.
    id: "save-image-photos",
    description: "Save the selected image to Photos",
    requires: ["message"],
    menus: [{ surface: "message", label: "Save to Photos", group: 4, order: 1 }],
    palette: false,
    parityExempt:
      "Only exists on iOS and Android, which have no keyboard path to a message at all; the image viewer's photos button is the other way there.",
  },
  {
    id: "save-image-file",
    description: "Save the selected image as a file",
    requires: ["message"],
    menus: [{ surface: "message", label: "Save as file", group: 4, order: 2 }],
    palette: false,
    parityExempt:
      "Keyboard users open the image with Enter or `o` and press `s` in the viewer, which saves through the same dialog.",
  },
  {
    id: "view-raw-event",
    description: "View the selected message's source event",
    requires: ["message"],
    menus: [{ surface: "message", label: "View raw event", group: 5, order: 1 }],
    palette: false,
    parityExempt:
      "`:debug $eventId` is the keyboard form, and `:debug` covers the room's state; this row is the pointer shortcut to the same viewer.",
  },
  {
    id: "edit",
    description: "Edit the selected message",
    requires: ["own-message"],
    bindings: [
      { sequence: "E", context: "global" },
      { sequence: "c", context: "global" },
    ],
    menus: [{ surface: "message", label: "Edit", group: 5, order: 2, whenUnavailable: "disable" }],
    palette: false,
  },
  {
    id: "redact",
    description: "Delete the selected message",
    requires: ["own-message"],
    bindings: [{ sequence: "dd", context: "global" }],
    menus: [{ surface: "message", label: "Delete", group: 5, order: 3, danger: true, whenUnavailable: "disable" }],
    palette: false,
  },
  {
    id: "paste-to-input",
    description: "Paste into the compose box",
    bindings: [{ sequence: "p", context: "global" }],
    palette: false,
    parityExempt:
      "Navigation \u2014 the pointer equivalent is clicking the thing itself.",
  },
  {
    id: "quote-selection",
    description: "Quote the selected text into the compose box",
    bindings: [{ sequence: ">", context: "global" }],
    palette: false,
    parityExempt:
      "Navigation \u2014 the pointer equivalent is clicking the thing itself.",
  },

  // ── Compose box ────────────────────────────────────────────────────────
  {
    id: "open-emoji-picker",
    description: "Open the emoji / sticker picker",
    requires: ["room"],
    command: { name: "emoji" },
    bindings: [{ sequence: "Ctrl-e", context: "insert" }],
    menus: [{ surface: "compose", label: "Emoji\u2026", group: 4, order: 1 }],
    chrome: ["compose"],
    palette: true,
  },
  {
    id: "open-gif-picker",
    description: "Open the GIF picker",
    requires: ["room"],
    command: { name: "gif" },
    bindings: [{ sequence: "Ctrl-g", context: "insert" }],
    menus: [{ surface: "compose", label: "GIF\u2026", group: 4, order: 2 }],
    chrome: ["compose"],
    palette: true,
  },
  {
    // openStickerPicker existed and was called from nowhere. DESIGN.md has
    // documented `:stickers` all along, so this is the caller it was missing
    // rather than dead code to delete.
    id: "open-sticker-picker",
    description: "Browse sticker packs",
    requires: ["room"],
    command: { name: "stickers" },
    chrome: ["compose"],
    palette: true,
  },
  {
    id: "format-bold",
    description: "Bold the selected text",
    requires: ["room"],
    bindings: [{ sequence: "Ctrl-b", context: "insert" }],
    menus: [{ surface: "compose", label: "Bold \u2014 **text**", group: 1, order: 1, chip: "B" }],
    palette: false,
    parityExempt: FORMAT_EXEMPT,
  },
  {
    id: "format-italic",
    description: "Italicise the selected text",
    requires: ["room"],
    bindings: [{ sequence: "Ctrl-i", context: "insert" }],
    menus: [{ surface: "compose", label: "Italic \u2014 *text*", group: 1, order: 2, chip: "I" }],
    palette: false,
    parityExempt: FORMAT_EXEMPT,
  },
  {
    id: "format-underline",
    description: "Underline the selected text",
    requires: ["room"],
    bindings: [{ sequence: "Ctrl-u", context: "insert" }],
    menus: [{ surface: "compose", label: "Underline \u2014 __text__", group: 1, order: 3, chip: "U" }],
    palette: false,
    parityExempt: FORMAT_EXEMPT,
  },
  {
    id: "format-strikethrough",
    description: "Strike through the selected text",
    requires: ["room"],
    // Shift because there is no conventional bare chord for strikethrough.
    bindings: [{ sequence: "Ctrl-Shift-x", context: "insert" }],
    menus: [{ surface: "compose", label: "Strikethrough \u2014 ~~text~~", group: 1, order: 4, chip: "S" }],
    palette: false,
    parityExempt: FORMAT_EXEMPT,
  },
  {
    id: "format-spoiler",
    description: "Mark the selected text as a spoiler",
    requires: ["room"],
    menus: [{ surface: "compose", label: "Spoiler \u2014 ||text||", group: 1, order: 5, chip: "\u2016" }],
    palette: false,
    parityExempt: FORMAT_EXEMPT,
  },
  {
    id: "format-code",
    description: "Mark the selected text as inline code",
    requires: ["room"],
    menus: [{ surface: "compose", label: "Inline code \u2014 `text`", group: 1, order: 6, chip: "`", accent: true }],
    palette: false,
    parityExempt: FORMAT_EXEMPT,
  },
  {
    id: "cut",
    description: "Cut the selected text",
    requires: ["room"],
    menus: [{ surface: "compose", label: "Cut", group: 2, order: 1, hint: "Ctrl-x" }],
    palette: false,
    parityExempt: EDITING_EXEMPT,
  },
  {
    id: "paste",
    description: "Paste from the clipboard",
    requires: ["room"],
    menus: [{ surface: "compose", label: "Paste", group: 2, order: 3, hint: "Ctrl-v" }],
    palette: false,
    parityExempt: EDITING_EXEMPT,
  },
  {
    id: "attach-file",
    description: "Attach a file",
    requires: ["room"],
    menus: [{ surface: "compose", label: "Attach file\u2026", group: 4, order: 3 }],
    chrome: ["compose"],
    palette: false,
    parityExempt:
      "The file dialog it opens is itself pointer-driven; `:upload` is the keyboard form it is meant to become.",
  },
  {
    id: "insert-mention",
    description: "Start a mention",
    requires: ["room"],
    menus: [{ surface: "compose", label: "Mention\u2026", group: 4, order: 4, hint: "@" }],
    palette: false,
    parityExempt:
      "Typing `@` is the keyboard and touch form; this row only types it for you at the caret.",
  },
  {
    id: "discard-draft",
    description: "Discard the draft, its staged attachments and any pending reply; while editing a message, cancel the edit",
    requires: ["room"],
    // Relabelled "Cancel edit" while a message is being edited (compose_menu.ts).
    menus: [{ surface: "compose", label: "Discard draft", group: 5, order: 3, danger: true }],
    palette: false,
    parityExempt:
      "Clearing the field and pressing Escape is the keyboard and touch form; the row does both in one step, and while editing it is Escape alone.",
  },
  {
    // #117. Compose Normal resolves these insert-context chords too (they are
    // the box's, not the mode's), beside vim's own `u` / Ctrl-r, which are the
    // editor's grammar (counts included) rather than bindings.
    id: "compose-undo",
    description: "Undo the last change to the message being written",
    requires: ["room"],
    command: { name: "undo", aliases: ["u"] },
    bindings: [{ sequence: "Ctrl-z", context: "insert" }],
    // No hint: the row prints whatever the live keymap binds.
    menus: [{ surface: "compose", label: "Undo", group: 5, order: 1 }],
    parityExempt:
      "Editing history of the text field itself, reached by keyboard, by :undo (palette) and on desktop by the compose menu's Undo row. Touch has no compose menu (#54): where the platform has an undo command (macOS Edit menu, iOS shake) it reaches the same history through beforeinput; Android has none.",
  },
  {
    id: "compose-redo",
    description: "Redo the change last undone in the message being written",
    requires: ["room"],
    command: { name: "redo", aliases: ["red"] },
    bindings: [
      { sequence: "Ctrl-Shift-z", context: "insert" },
      { sequence: "Ctrl-y", context: "insert" },
    ],
    menus: [{ surface: "compose", label: "Redo", group: 5, order: 2 }],
    parityExempt:
      "Editing history of the text field itself, reached by keyboard, by :redo (palette) and on desktop by the compose menu's Redo row. Touch has no compose menu (#54), and the platform's own redo never has anything to redo (no native undo runs), so there is no touch route.",
  },

  // ── Panels and dialogs ─────────────────────────────────────────────────
  {
    id: "toggle-members",
    description: "Toggle the member list",
    requires: ["room"],
    bindings: [{ sequence: "m", context: "global" }],
    chrome: ["room-header", "mobile-top-bar"],
    // No `:` form, but a real user action — opt into the palette, which
    // otherwise lists only entries that carry a command.
    palette: true,
    menus: [{ surface: "overflow", label: "Members", group: 2, order: 1 }],
  },
  {
    id: "open-profile",
    description: "Open your profile",
    requires: ["session"],
    command: { name: "profile" },
    bindings: [{ sequence: "P", context: "global" }],
    chrome: ["status-bar"],
  },
  {
    id: "open-settings",
    description: "Open settings",
    requires: ["session"],
    command: { name: "settings" },
    bindings: [{ sequence: "?", context: "global" }],
    chrome: ["status-bar"],
  },
  {
    id: "open-room-info",
    description: "Open room info",
    requires: ["room"],
    command: { name: "info" },
    bindings: [{ sequence: "I", context: "global" }],
    menus: [{ surface: "room", label: "Room info", group: 2, order: 2 }, { surface: "overflow", label: "Room info", group: 1, order: 3 }],
  },
  {
    id: "open-room-settings",
    description: "Open room settings",
    requires: ["room"],
    command: { name: "roomsettings", aliases: ["room-settings"] },
    menus: [{ surface: "room", label: "Room settings", group: 2, order: 1 }],
    chrome: ["room-header", "mobile-top-bar"],
  },
  {
    id: "open-space-settings",
    description: "Open space settings",
    requires: ["space"],
    command: { name: "spacesettings", aliases: ["space-settings"] },
    menus: [
      { surface: "space", label: "Space settings", group: 1, order: 1 },
      { surface: "section", label: "Space settings", group: 1, order: 1 },
    ],
  },
  {
    id: "open-pinned",
    description: "Show pinned messages",
    requires: ["room"],
    command: { name: "pinned" },
    chrome: ["room-header"],
    menus: [{ surface: "overflow", label: "Pinned messages", group: 1, order: 2 }],
  },
  {
    id: "open-search",
    description: "Search messages in this room",
    requires: ["room"],
    command: { name: "search", args: "[query]" },
    chrome: ["room-header"],
    menus: [{ surface: "overflow", label: "Search messages", group: 1, order: 1 }],
  },
  {
    id: "open-directory",
    description: "Browse the public room directory",
    requires: ["session"],
    command: { name: "directory" },
    menus: [{ surface: "create", label: "Browse room directory", group: 2, order: 1 }],
  },
  {
    id: "open-invites",
    description: "Show pending room invites",
    requires: ["session"],
    command: { name: "invites" },
    chrome: ["status-bar"],
  },
  {
    // The room requirement describes the bare form, which dumps the open room's
    // state. `:debug cache` reports on the app-wide event cache and has no room
    // to be scoped to — see ROOM_FREE_SUBCOMMANDS in actions/commands.ts, which
    // is what lets that one spelling past the gate.
    id: "open-debug",
    description: "Open the debug viewer for this room",
    requires: ["room"],
    command: { name: "debug", args: "[cache|$eventId]" },
  },
  {
    // The Web Inspector, in a build that has one; Settings → General → Debug
    // says which this is and, where it can, switches it on.
    id: "open-devtools",
    description: "Open the Web Inspector (developer tools)",
    command: { name: "inspect", aliases: ["devtools"] },
    chrome: ["settings"],
  },
  {
    id: "help",
    description: "Show commands and keybindings",
    command: { name: "help" },
    menus: [{ surface: "overflow", label: "Keys and commands", group: 3, order: 1 }],
  },
  {
    id: "edit-status",
    description: "Set your presence status",
    requires: ["session"],
    bindings: [{ sequence: "S", context: "global" }],
    chrome: ["status-bar"],
    // No `:` form, but a real user action — opt into the palette, which
    // otherwise lists only entries that carry a command.
    palette: true,
  },

  // ── Rooms ──────────────────────────────────────────────────────────────
  {
    id: "join-room",
    description: "Join a room or space",
    requires: ["session"],
    command: { name: "join", args: "<room-id|alias>" },
  },
  {
    id: "open-room",
    description: "Open a room",
    menus: [{ surface: "room", label: "Open", group: 1, order: 1 }],
    palette: false,
    parityExempt:
      "`select` (Enter on the focused room) is the keyboard form; this row is the menu's explicit restatement of a plain click.",
  },
  {
    // Offered only when the room is unread — expressed by the caller passing a
    // handler conditionally, since `requires` describes app state rather than
    // the menu's target.
    id: "mark-room-read",
    description: "Mark this room as read",
    requires: ["room"],
    command: { name: "read", args: "[room-id]" },
    menus: [{ surface: "room", label: "Mark as read", group: 3, order: 1 }],
  },
  {
    id: "leave-room",
    description: "Leave a room",
    requires: ["room"],
    command: { name: "leave", args: "[room-id]" },
    confirmVia: "leave-room-confirm",
  },
  {
    // The confirm-then-leave flow the room-info dialog fires; the bare
    // `:leave` command above skips straight to leaveRoomWithFeedback.
    id: "leave-room-confirm",
    description: "Leave this room",
    requires: ["room"],
    menus: [{ surface: "room", label: "Leave room", group: 4, order: 1, danger: true }],
    palette: false,
    parityExempt:
      "`:leave` is the keyboard form; this entry is the confirm-wrapped variant the menus, the room dialog and the palette use.",
  },
  {
    // Mute and unmute are separate entries rather than one toggle so each can
    // carry its own `:` command and its own menu label. Only one is ever
    // applicable, which the menus express by the caller passing a handler for
    // just that one — the same mechanism "Mark as read" uses.
    id: "mute-room",
    description: "Silence notifications for this room",
    requires: ["room"],
    command: { name: "mute", args: "[room-id]" },
    menus: [
      { surface: "room", label: "Mute", group: 3, order: 2 },
      { surface: "overflow", label: "Mute room", group: 2, order: 2 },
    ],
    chrome: ["settings"],
  },
  {
    id: "unmute-room",
    description: "Restore notifications for this room",
    requires: ["room"],
    command: { name: "unmute", args: "[room-id]" },
    menus: [
      { surface: "room", label: "Unmute", group: 3, order: 2 },
      { surface: "overflow", label: "Unmute room", group: 2, order: 2 },
    ],
    chrome: ["settings"],
  },
  {
    id: "open-dm",
    description: "Open or start a direct message",
    requires: ["session"],
    command: { name: "msg", args: "<user-id>" },
  },
  {
    id: "convert-to-dm",
    description: "Mark this room as a direct message",
    requires: ["room"],
    command: { name: "converttodm", aliases: ["convert-to-dm"], args: "[room-id]" },
  },
  {
    id: "convert-to-room",
    description: "Unmark this room as a direct message",
    requires: ["room"],
    command: { name: "converttoroom", aliases: ["convert-to-room"], args: "[room-id]" },
  },
  {
    id: "set-topic",
    description: "Set the room topic",
    requires: ["room"],
    command: { name: "topic", args: "<text>" },
  },
  {
    // Bare `:myroomnick` puts it back to the global display name.
    id: "set-room-nick",
    description: "Set your display name in this room",
    requires: ["room"],
    command: { name: "myroomnick", aliases: ["roomnick"], args: "[name]" },
    chrome: ["settings"],
  },
  {
    id: "create-room",
    description: "Create a room",
    requires: ["session"],
    command: { name: "createroom", aliases: ["mkroom"], args: "[name]" },
    menus: [
      { surface: "create", label: "New room", group: 1, order: 1 },
      { surface: "space", label: "New room in this space", group: 2, order: 1 },
      { surface: "section", label: "New room in this space", group: 2, order: 1 },
    ],
  },
  {
    id: "create-space",
    description: "Create a space",
    requires: ["session"],
    command: { name: "createspace", aliases: ["mkspace"], args: "[name]" },
    menus: [
      { surface: "create", label: "New space", group: 1, order: 2 },
      { surface: "space", label: "New subspace", group: 2, order: 2 },
      { surface: "strip", label: "New space", group: 2, order: 1 },
    ],
    chrome: ["space-strip"],
  },
  {
    // Within the room's section of a space's list or a tab's (which the first
    // move makes hand-sorted); the menu rows are only offered where a move is
    // possible.
    id: "move-room-up",
    description: "Move the room up in its space",
    requires: ["room"],
    bindings: [{ sequence: "K", context: "roomlist" }],
    menus: [{ surface: "room", label: "Move up", group: 3, order: 3 }],
    palette: true,
  },
  {
    id: "move-room-down",
    description: "Move the room down in its space",
    requires: ["room"],
    bindings: [{ sequence: "J", context: "roomlist" }],
    menus: [{ surface: "room", label: "Move down", group: 3, order: 4 }],
    palette: true,
  },

  // ── Room tags ──────────────────────────────────────────────────────────
  // Tabs filter and group by `m.tag`. Favourite gets a menu row each way, the
  // same as mute; any other tag is typed (`:tag work`) or edited in the room
  // settings' tags field.
  {
    id: "favourite-room",
    description: "Mark this room as a favourite",
    requires: ["room"],
    command: { name: "favourite", aliases: ["fav", "favorite"] },
    menus: [{ surface: "room", label: "Favourite", group: 3, order: 2.5 }],
    chrome: ["settings"],
  },
  {
    id: "unfavourite-room",
    description: "Remove this room from your favourites",
    requires: ["room"],
    command: { name: "unfavourite", aliases: ["unfav", "unfavorite"] },
    menus: [{ surface: "room", label: "Unfavourite", group: 3, order: 2.5 }],
    chrome: ["settings"],
  },
  {
    id: "tag-room",
    description: "Tag this room (work, favourite, low priority, …)",
    requires: ["room"],
    command: { name: "tag", args: "<tag>" },
    chrome: ["settings"],
  },
  {
    id: "untag-room",
    description: "Remove a tag from this room",
    requires: ["room"],
    command: { name: "untag", args: "<tag>" },
    chrome: ["settings"],
  },

  // ── Room-list tabs ─────────────────────────────────────────────────────
  // The tab menu is a right-click or long press on a tab in the space strip.
  // From the keyboard each acts on the tab being viewed, and `:tabs` reaches
  // every one of them, hidden tabs included.
  {
    id: "open-tabs",
    description: "Show, hide, order and edit the room-list tabs",
    requires: ["session"],
    command: { name: "tabs", aliases: ["edittab"] },
    menus: [{ surface: "tab", label: "Edit tab…", group: 1, order: 1 }, { surface: "strip", label: "Edit tabs…", group: 1, order: 2 }],
    chrome: ["settings"],
  },
  {
    id: "new-tab",
    description: "Add a room-list tab",
    requires: ["session"],
    command: { name: "newtab", aliases: ["mktab"], args: "[name]" },
    menus: [{ surface: "tab", label: "New tab…", group: 3, order: 1 }, { surface: "strip", label: "New tab…", group: 1, order: 1 }],
  },
  {
    // A shortcut tab: the room alone, opened by selecting the tab, drawn with
    // its avatar (a DM's, the other person's picture).
    id: "pin-room-tab",
    description: "Put this room or DM on the strip as a tab that opens it",
    requires: ["room"],
    command: { name: "pintab", aliases: ["tabroom"], args: "[room-id]" },
    menus: [{ surface: "room", label: "Add as tab", group: 3, order: 2.7 }],
  },
  {
    id: "hide-tab",
    description: "Hide the room-list tab (bring it back from :tabs)",
    requires: ["session"],
    command: { name: "hidetab" },
    menus: [{ surface: "tab", label: "Hide tab", group: 1, order: 2 }],
  },
  {
    id: "move-tab-up",
    description: "Move the tab up the strip",
    requires: ["session"],
    menus: [{ surface: "tab", label: "Move up", group: 2, order: 1 }],
    palette: true,
  },
  {
    id: "move-tab-down",
    description: "Move the tab down the strip",
    requires: ["session"],
    menus: [{ surface: "tab", label: "Move down", group: 2, order: 2 }],
    palette: true,
  },
  {
    id: "sort-tab",
    description: "Sort the tab being viewed: recent, unread, name, or by hand",
    requires: ["session"],
    command: { name: "sort", args: "<recent|unread|name|hand>" },
    chrome: ["room-list-header"],
  },
  {
    id: "group-tab",
    description: "Group the tab being viewed: none, kind, space, or tag",
    requires: ["session"],
    command: { name: "group", args: "<none|kind|space|tag>" },
    chrome: ["room-list-header"],
  },
  {
    id: "reset-tab",
    description: "Reset a built-in tab to how it ships",
    requires: ["session"],
    command: { name: "resettab" },
    menus: [{ surface: "tab", label: "Reset tab", group: 4, order: 1 }],
  },
  {
    id: "delete-tab",
    description: "Delete a tab you made",
    requires: ["session"],
    command: { name: "deletetab", aliases: ["rmtab"] },
    menus: [{ surface: "tab", label: "Delete tab", group: 4, order: 2, danger: true }],
  },

  // ── Membership ─────────────────────────────────────────────────────────
  {
    id: "invite-user",
    description: "Invite a user to this room",
    requires: ["room"],
    command: { name: "invite", args: "<user-id>" },
  },
  {
    id: "kick-user",
    description: "Remove a user from this room",
    requires: ["room"],
    command: { name: "kick", args: "<user-id> [reason]" },
  },
  {
    id: "ban-user",
    description: "Ban a user from this room",
    requires: ["room"],
    command: { name: "ban", args: "<user-id> [reason]" },
  },
  {
    id: "unban-user",
    description: "Lift a ban on a user",
    requires: ["room"],
    command: { name: "unban", args: "<user-id>" },
  },

  // ── Account ────────────────────────────────────────────────────────────
  {
    id: "set-nick",
    description: "Set your display name",
    requires: ["session"],
    command: { name: "nick", args: "<display-name>" },
    chrome: ["settings"],
  },
  {
    id: "verify-user",
    description: "Start verification with a user",
    requires: ["session"],
    command: { name: "verify", args: "<user-id>" },
    chrome: ["settings"],
  },
  {
    id: "verify-session",
    description: "Verify one of your other sessions",
    requires: ["session"],
    chrome: ["settings"],
    // No `:` form, but a real user action — opt into the palette, which
    // otherwise lists only entries that carry a command.
    palette: true,
  },
  {
    id: "setup-cross-signing",
    description: "Set up cross-signing for this account",
    requires: ["session"],
    command: { name: "cross-sign", aliases: ["setup-cross-signing"], args: "[password]" },
    chrome: ["settings"],
  },
  {
    id: "logout",
    description: "Log out",
    requires: ["session"],
    command: { name: "logout" },
    chrome: ["settings"],
  },

  // ── App ────────────────────────────────────────────────────────────────
  {
    id: "load-theme",
    description: "Switch to a colour theme",
    command: { name: "theme", args: "<name>" },
    chrome: ["settings"],
  },
  {
    id: "show-version",
    description: "Show the running version",
    command: { name: "version" },
    chrome: ["settings"],
  },
  {
    // Desktop-only: mobile builds update through the app store or F-Droid, and
    // Settings → About hides the whole Updates section there.
    id: "check-for-updates",
    description: "Check for updates",
    requires: ["desktop"],
    command: { name: "update" },
    chrome: ["settings"],
  },
  {
    id: "upload-file",
    description: "Upload a file to this room (not yet implemented)",
    requires: ["room"],
    command: { name: "upload", args: "<path>" },
  },
  {
    id: "quit",
    description: "Close Quark",
    requires: ["desktop"],
    command: { name: "quit", aliases: ["q"] },
  },
] as const satisfies readonly ActionEntry[];

// `as const` above is load-bearing rather than decoration: it narrows every
// `id` to a string literal, which is what lets the `:` executor switch
// exhaustively over CommandId so that `tsc` — not a test, not a reviewer —
// refuses a build where a command has been added here with no handler behind
// it. That is the drift this module exists to make impossible.
//
// The literal types stop there. Consumers iterate the *widened* ACTIONS below,
// because under `as const` an omitted optional field does not exist on the
// union at all, and every `entry.command` read would need narrowing first.

/** Every action id in the registry. */
export type ActionId = (typeof ACTION_LITERALS)[number]["id"];

/** Ids of entries exposing a `:` command — the executor's exhaustive domain. */
export type CommandId = Extract<
  (typeof ACTION_LITERALS)[number],
  { command: object }
>["id"];

/** An entry known to expose a `:` command. */
export type CommandEntry = ActionEntry & { id: CommandId; command: CommandSpec };

/** The registry, widened for iteration. */
export const ACTIONS: readonly ActionEntry[] = ACTION_LITERALS;

// ── Lookups ──────────────────────────────────────────────────────────────────

const _byId = new Map<string, ActionEntry>();
const _byCommand = new Map<string, CommandEntry>();

for (const entry of ACTIONS) {
  _byId.set(entry.id, entry);
  if (!entry.command) continue;
  // Sound by construction: only entries carrying a `command` reach this line,
  // and every such id is in the CommandId union by derivation.
  const withCommand = entry as CommandEntry;
  _byCommand.set(withCommand.command.name, withCommand);
  for (const alias of withCommand.command.aliases ?? []) {
    _byCommand.set(alias, withCommand);
  }
}

/** Look up an entry by its stable id. */
export function actionById(id: string): ActionEntry | undefined {
  return _byId.get(id);
}

/**
 * Resolve a `:` command name — canonical or alias — to its entry. This is the
 * single place an alias collapses, which is why `:room-settings` now behaves
 * identically to `:roomsettings` in completion, help and execution rather than
 * in whichever of the three happened to list it.
 */
export function actionByCommand(name: string): CommandEntry | undefined {
  return _byCommand.get(name.toLowerCase());
}

/** Every accepted `:` command name, aliases included, in registration order. */
export function commandNames(): string[] {
  return [..._byCommand.keys()];
}

/** Entries that expose a `:` command, in registration order. */
export function commandEntries(): CommandEntry[] {
  return ACTIONS.filter((e): e is CommandEntry => e.command !== undefined);
}

/** Entries offered in the command palette (#98), respecting the opt-out. */
export function paletteEntries(): ActionEntry[] {
  return ACTIONS.filter((e) => e.palette ?? e.command !== undefined);
}

/** Entries appearing in a given context menu, sorted into their groups. */
export function menuEntries(surface: MenuSurface): Array<ActionEntry & { menu: MenuSpec }> {
  const rows: Array<ActionEntry & { menu: MenuSpec }> = [];
  for (const entry of ACTIONS) {
    const menu = entry.menus?.find((m) => m.surface === surface);
    if (menu) rows.push({ ...entry, menu });
  }
  rows.sort((a, b) => a.menu.group - b.menu.group || a.menu.order - b.menu.order);
  return rows;
}

// ── Availability ─────────────────────────────────────────────────────────────

/** Snapshot of the app state the requirement predicates read. */
export interface AvailabilityContext {
  loggedIn: boolean;
  roomId: string | null;
  spaceId: string | null;
  selectedMessageId: string | null;
  selectedMessageIsOwn: boolean;
  isMobile: boolean;
  /** A thread is open. Optional so contexts built for message menus — where
   *  it never matters — need not spell it out. */
  threadOpen?: boolean;
}

/**
 * Whether every requirement an entry declares is satisfied.
 *
 * Pure, so the palette can filter its list, a menu builder can drop a row, and
 * the `:` executor can refuse with a consistent message — all from one rule
 * rather than three hand-written state checks that disagree about, say, whether
 * "a room is open" also means "a message is selected".
 */
export function isAvailable(entry: ActionEntry, ctx: AvailabilityContext): boolean {
  for (const req of entry.requires ?? []) {
    switch (req) {
      case "session":
        if (!ctx.loggedIn) return false;
        break;
      case "room":
        if (!ctx.roomId) return false;
        break;
      case "space":
        if (!ctx.spaceId) return false;
        break;
      case "message":
        if (!ctx.selectedMessageId) return false;
        break;
      case "own-message":
        if (!ctx.selectedMessageId || !ctx.selectedMessageIsOwn) return false;
        break;
      case "thread":
        if (!ctx.threadOpen) return false;
        break;
      case "desktop":
        if (ctx.isMobile) return false;
        break;
    }
  }
  return true;
}

// ── Live bindings ────────────────────────────────────────────────────────────

/**
 * The key sequences currently bound to an action, newest registration last.
 *
 * Read from keymapManager rather than from this file's `bindings` so the answer
 * reflects the user's quarkrc. A menu that prints its defaults is worse than one
 * that prints nothing: it tells a user who has remapped `dd` that their delete
 * key is still `dd`.
 */
export function liveSequences(id: string, context?: KeyContext): string[] {
  return keymapManager
    .getEntries()
    .filter((e) => e.action === id && (context === undefined || e.context === context))
    .map((e) => e.sequence);
}

/**
 * The single sequence to print beside a menu row, or undefined when the action
 * has no binding at all. First match wins — `edit` is bound to both `E` and `c`,
 * and a menu has room for one.
 */
export function menuHint(id: string): string | undefined {
  return liveSequences(id)[0];
}

/**
 * Register every default binding the registry declares.
 *
 * Replaces the hand-written `registerDefaultBindings()` list in keyboard.ts, so
 * adding an action with a default key is one edit here rather than two edits
 * that can disagree.
 */
export function registerDefaultBindings(): void {
  for (const entry of ACTIONS) {
    for (const binding of entry.bindings ?? []) {
      keymapManager.map(binding.context, binding.sequence, entry.id, false);
    }
  }
}

/**
 * Whether a command cannot run without an argument the caller must type.
 *
 * The args spec is the grammar: `<…>` is required, `[…]` is optional. So
 * `:search [query]` and `:leave [room-id]` are runnable bare — they fall back
 * to the open room or an empty query — while `:join <room-id|alias>` is not.
 * The palette uses this to decide between running a command outright and
 * prefilling the command bar for the user to finish (#98).
 */
export function requiresArguments(entry: ActionEntry): boolean {
  return entry.command?.args?.includes("<") ?? false;
}

/** Help dialog MODE column: the binding's context, in the spec's vocabulary. */
export function modeLabel(entry: ActionEntry, context: KeyContext): string {
  if (entry.mode) return entry.mode;
  switch (context) {
    case "global": return "normal";
    case "timeline": return "timeline";
    case "roomlist": return "roomlist";
    case "insert": return "insert";
    case "command": return "command";
    case "picker": return "picker";
    case "visual": return "visual";
  }
}

// ── Completion ───────────────────────────────────────────────────────────────

export type CompletionResult = string[];

/**
 * Tab-complete a partial command name against every accepted name and alias.
 *
 * Sourced from the registry rather than a parallel list, which is what fixes
 * `:room-settings` and `:space-settings` — both executed but neither completed,
 * because the old KNOWN_COMMANDS array had been updated on one side only.
 */
export function completeCommand(partial: string): CompletionResult {
  const lower = partial.toLowerCase();
  return commandNames().filter((name) => name.startsWith(lower));
}

/**
 * Tab-complete within a full command line. Operates on the name portion only —
 * argument completion is per-command and out of scope here.
 */
export function completeLine(line: string): CompletionResult {
  const trimmed = line.startsWith(":") ? line.slice(1) : line;
  const spaceIdx = trimmed.indexOf(" ");
  if (spaceIdx !== -1) return [];
  return completeCommand(trimmed);
}
