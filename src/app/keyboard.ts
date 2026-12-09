// Keyboard orchestration — wires vim mode + keymaps to action dispatcher

import { modeManager, Mode } from "../vim/mode.js";
import { keymapManager, eventChord } from "../vim/keybindings.js";
import { registerDefaultBindings, liveSequences } from "./registry.js";
import { currentAvailability } from "./availability.js";
import { buildMenu } from "./context_menus.js";
import { initSaveTargets, savableMediaForEvent, saveMedia, saveMenuHandlers, type SavableMedia } from "./media_save.js";
import {
  FORMAT_MARKERS,
  asQuote,
  composeMenuHandlers,
  copyToClipboard,
  searchWebRow,
} from "./compose_menu.js";
import { openExternalUrl } from "./links.js";
import { ComposeNormalEditor } from "../vim/compose_normal.js";
import { modalManager } from "../ui/ModalManager.js";
import type { AppComponents } from "../ui/App.js";
import {
  sendMessage,
  cancelReply,
  openEmojiPicker,
  openGifPicker,
  openStickerPicker,
  openProfileDialog,
  openSettings,
  openRoomInfo,
  openRoomSettings,
  openSpaceSettings,
  openDebugViewer,
  openDebugViewerForEvent,
  openInspector,
  resolveDisplayName,
  openPinnedMessages,
  openSearch,
  openRoomDirectory,
  executeCommand,
  toggleMemberList,
  startReply,
  startEdit,
  cancelEdit,
  finishEdit,
  dismissComposeBanner,
  editMessage,
  redactMessage,
  openThread,
  closeThread,
  openReactionPicker,
  setupReactionChipHandler,
  setupMessageActionHandlers,
  sendStagedAttachments,
  attachFiles,
  readCopiedFiles,
  setupStatusBar,
  editStatus,
  jumpToMessage,
  resolveReplyPreview,
  jumpToLatest,
  loadTheme,
  configThemeOverridesRc,
  selectRoom,
  markRoomAsRead,
  confirmAndLeaveRoom,
  setRoomMuted,
  startVerification,
  setupCrossSigning,
  logout,
  openInvites,
  acceptInvite,
  declineInvite,
  openCreateRoom,
  createRoomFromForm,
  applySectionOrder,
  moveRoomInSpace,
  canMoveRoom,
  roomForReorder,
  bindRoomViews,
  openTabEditor,
  createTab,
  hideTab,
  deleteTab,
  setTag,
  roomTags,
  knownTags,
} from "./actions.js";
import { bindRoomListHeader, currentTabId, pinRoomTab, resetTab, tabSortMenu, withCurrentTab } from "./actions/views.js";
import { canMoveView, defaultViewId, getView, moveView } from "./view_store.js";
import { FAVOURITE_TAG, isBuiltinView } from "./room_views.js";
import { AppState } from "./state.js";
import { resolveComposeSubmit } from "./compose_submit.js";
import { setupTypingNotices, typingNotifier } from "./typing.js";
import { setupFileDrop } from "./file_drop.js";
import {
  enterMessageTextSelect,
  enterComposeTextSelect,
  selectMessageTextForTouch,
  exitTextSelect,
  copyTextSelection,
  quoteTextSelectionIntoCompose,
  modifyMessageSelection,
  modifyComposeSelection,
  primeBlockSelection,
  collapseMessageSelectionToStart,
  collapseToFocus,
  setVisualModeClass,
} from "./text_select.js";
import { loadQuarkrc } from "../ipc/config.js";
import type { ParsedRc } from "../ipc/types.js";
import { getAppConfig, setAppConfig } from "../ipc/app_config.js";
import type { KeyContext } from "../vim/keybindings.js";
import { BUILTIN_EMOJI } from "../data/unicode-emoji.js";
import {
  loadCustomEmoji,
  customEmojiImage,
  customEmojiVersion,
  onCustomEmojiInvalidated,
} from "./actions/custom_emoji.js";
import type { CustomEmojiPack } from "../ui/emoji_catalog.js";
import { findLoadedEvent } from "./actions/threads.js";
import { onMobileChange, isMobile } from "./mobile.js";
import { autocompleteAllowed, enterSends, shouldShowSendButton } from "./send_behavior.js";
import { showToast, showError } from "../ui/NotificationToast.js";
import { runUpdateCheck } from "./update_check.js";
import { filterShortcodes, type ShortcodeEntry } from "../ui/ShortcodePreview.js";
import { filterMembers, type MentionEntry } from "../ui/MentionPreview.js";
import { getRoomMembers } from "../ipc/rooms.js";
import { extractShortcodeQuery, extractMentionQuery } from "./autocomplete_query.js";
import { applySetOptions } from "./set_options.js";

// ── Mode routing ──────────────────────────────────────────────────────────────

/** Which handler owns a keystroke, once modals and Escape have had their say. */
export type ModeRoute = "insert" | "command" | "vim";


/**
 * Whether an Escape keypress also runs the active panel's `close`.
 *
 * Normally it does: Esc both resets to Normal and closes. A panel registered
 * `closeFromNormalOnly` is the exception — the thread panel. Opening a thread
 * lands in Insert, so if leaving Insert also closed the thread, a vim user
 * could never reach its rows (`k` from the composer) — and a reflexive Esc
 * mid-reply would quietly retarget the draft at the room, the very surprise
 * #131 is about. So there the Esc that leaves Insert or Visual only changes
 * mode; the next one, in Normal, peels the banner a layer (reply, then the
 * thread itself).
 */
export function escapeRunsPanelClose(modeBefore: Mode, closeFromNormalOnly: boolean, vimMode: boolean): boolean {
  if (!vimMode || !closeFromNormalOnly) return true;
  return modeBefore !== Mode.Insert && modeBefore !== Mode.Visual;
}
/**
 * Decide which handler a keystroke belongs to.
 *
 * Extracted from the global keydown ladder because the ordering is load-bearing
 * and was wrong: the vim-off fallback used to be tested before Command mode, so
 * with vim disabled every keystroke meant for the command bar was routed into
 * the compose box instead. That never surfaced while the command bar was
 * reachable only through the `mode-command` action — which requires vim — but
 * the palette now opens it to finish a command that needs arguments, and on
 * mobile vim is always off (#98).
 *
 * Command mode therefore outranks the vim-mode question: if the command bar is
 * open, it owns the keys, whatever the editing model is.
 */
export function resolveModeRoute(mode: Mode, vimMode: boolean): ModeRoute {
  if (mode === Mode.Insert) return "insert";
  if (mode === Mode.Command) return "command";
  // Normal/Visual are unreachable with vim disabled; treat anything that gets
  // here as Insert rather than letting it fall through to the vim keymap.
  if (!vimMode) return "insert";
  return "vim";
}

// ── Action dispatcher ─────────────────────────────────────────────────────────

/**
 * The message a message action (r, y, dd, reacting) targets: the message
 * panel's selection — the thread panel's while a thread is open — else the
 * timeline's (see `AppState.messagePanelNav`).
 */
function selectedMessageId(): string | null {
  return AppState.messagePanelNav()?.selectedMessageId?.() ?? null;
}

export function dispatchAction(action: string, components: AppComponents): void {
  const { input, commandBar, timeline, imageLightbox, revisionHistoryDialog, contextMenu } = components;

  switch (action) {
    case "mode-insert":
      modeManager.transition(Mode.Insert);
      input.focus();
      break;

    case "mode-command":
      modeManager.transition(Mode.Command);
      commandBar.show();
      break;

    case "mode-visual":
      modeManager.transition(Mode.Visual);
      break;

    // ── Navigation — routed through panel registry ─────────────────────
    case "nav-down": {
      // When nav-down can't advance the timeline selection any further, fall
      // through into the compose box (#15) — it behaves like the message below
      // the last one.
      const movedWithinPanel = AppState.navDown();
      if (!movedWithinPanel && AppState.activePanelNav()?.composeBelow) {
        enterComposeFromTimeline(components);
      }
      break;
    }

    case "nav-up":
      AppState.navUp();
      break;

    case "nav-left":
      AppState.moveFocusLeft();
      break;

    case "nav-right":
      AppState.moveFocusRight();
      break;

    case "jump-top":
      AppState.jumpTop();
      break;

    case "jump-bottom":
      AppState.jumpBottom();
      break;

    // ── Message actions — operate on the selected message ───────────────
    case "reply": {
      const msgId = selectedMessageId();
      if (msgId) {
        const evt = findLoadedEvent(msgId);
        if (evt) {
          startReply(msgId, evt.sender, evt.body.slice(0, 80));
          modeManager.transition(Mode.Insert);
          input.focus();
        }
      }
      break;
    }

    case "redact": {
      const msgId = selectedMessageId();
      if (msgId) void redactMessage(msgId);
      break;
    }

    case "copy-message": {
      const msgId = selectedMessageId();
      if (msgId) {
        const evt = findLoadedEvent(msgId);
        if (evt) {
          void navigator.clipboard.writeText(evt.body).then(() => {
            showToast("Copied message");
          });
        }
      }
      break;
    }

    case "paste-to-input": {
      // Avoid navigator.clipboard.readText() — on macOS it triggers a system
      // permission popup for external clipboard sources. Switch to insert mode
      // and focus the input; the user pastes with ⌘V / Ctrl+V as usual.
      modeManager.transition(Mode.Insert);
      input.focus();
      break;
    }

    case "open-thread": {
      // A toggle keyed on the one thread state there is: with a thread open,
      // `t` closes it — whatever is selected — so the key never strands you.
      if (AppState.get("threadRootEventId")) {
        closeThread();
      } else {
        const msgId = timeline.selectedMessageId;
        if (msgId) void openThread(msgId);
      }
      break;
    }

    case "close-thread":
      closeThread();
      break;

    case "react": {
      const msgId = selectedMessageId();
      if (msgId) openReactionPicker(msgId);
      break;
    }

    case "select":
    case "select-room": {
      // On an image in a panel that views them, open the lightbox
      const sel = AppState.activePanelNav()?.selectedMessage?.();
      if (sel?.type === "image" && sel.mediaUrl) {
        imageLightbox.show(sel.mediaUrl, sel.mediaAlt ?? sel.body, savableMediaForMessage(sel.id));
      } else {
        AppState.select();
      }
      break;
    }

    case "enter-text-select": {
      // `o`: drop a caret into the selected message's body. Images (and other
      // media) have no text to select — fall back to the lightbox. A panel
      // that supports neither (the thread's) leaves them out, so the room's
      // selection dimmed behind it is never acted on.
      const panel = AppState.messagePanelNav();
      const sel = panel?.selectedMessage?.();
      if (sel?.type === "image" && sel.mediaUrl) {
        imageLightbox.show(sel.mediaUrl, sel.mediaAlt ?? sel.body, savableMediaForMessage(sel.id));
        break;
      }
      const bodyEl = panel?.selectedBodyElement?.();
      if (bodyEl) enterMessageTextSelect(bodyEl);
      break;
    }

    case "edit": {
      // Thread messages aren't editable here (the thread panel registers no
      // `selectedMessage`), and the room's selection sits dimmed behind the
      // open thread — editing it would close the thread.
      const msg = AppState.messagePanelNav()?.selectedMessage?.();
      if (msg?.id && msg.isOwn) {
        // Use body from MessageData (already has _applyEdits applied and
        // reflects any subsequent updateMessageBody calls).
        startEdit(msg.id, msg.body);
        modeManager.transition(Mode.Insert);
        input.focus();
      }
      break;
    }

    case "toggle-members":
      toggleMemberList();
      break;

    case "open-profile":
      void openProfileDialog();
      break;

    case "open-settings":
      openSettings();
      break;

    case "open-emoji-picker":
      modeManager.transition(Mode.Insert);
      input.focus();
      openEmojiPicker();
      break;

    case "open-gif-picker":
      modeManager.transition(Mode.Insert);
      input.focus();
      openGifPicker();
      break;

    // Markdown wrappers. Previously a hardcoded chord ladder in
    // handleInsertKeydown; they are actions now so a quarkrc can move them.
    // They toggle rather than always wrap, which keeps a chord in step with the
    // compose menu's chips: those render lit when the marker is already on.
    case "format-bold":
    case "format-italic":
    case "format-underline":
    case "format-strikethrough":
    case "format-spoiler":
    case "format-code": {
      const { marker, parity } = FORMAT_MARKERS[action];
      input.toggleWrap(marker, marker, { parity });
      break;
    }

    case "compose-undo":
      input.undo();
      break;

    case "compose-redo":
      input.redo();
      break;

    case "open-room-info":
      void openRoomInfo();
      break;

    case "open-room-settings":
      void openRoomSettings();
      break;

    case "open-space-settings":
      void openSpaceSettings();
      break;

    case "open-debug":
      void openDebugViewer();
      break;

    case "open-directory":
      openRoomDirectory();
      break;

    case "open-invites":
      openInvites();
      break;

    case "create-room":
      void openCreateRoom({ kind: "room" });
      break;

    case "create-space":
      // A new top-level space; "New subspace" on a space's menu nests one.
      void openCreateRoom({ kind: "space", parentSpaceId: null });
      break;

    case "move-room-up":
    case "move-room-down": {
      const roomId = roomForReorder();
      if (roomId) void moveRoomInSpace(roomId, action === "move-room-up" ? -1 : 1);
      break;
    }

    case "move-tab-up":
    case "move-tab-down":
      withCurrentTab((id) => moveView(id, action === "move-tab-up" ? -1 : 1));
      break;

    case "open-tabs":
      openTabEditor(currentTabId() ?? undefined);
      break;

    case "new-tab":
      createTab();
      break;

    case "hide-tab":
      withCurrentTab(hideTab);
      break;

    case "reset-tab":
      withCurrentTab(resetTab);
      break;

    case "delete-tab":
      withCurrentTab(deleteTab);
      break;

    case "open-sticker-picker":
      modeManager.transition(Mode.Insert);
      input.focus();
      openStickerPicker();
      break;

    // Settings → About's [check now]. The `:update` path goes through
    // executeCommand; this is the same work reached from a button.
    case "check-for-updates":
      showToast("Checking for updates…", "info");
      void runUpdateCheck(components, true);
      break;

    case "edit-status":
      editStatus();
      break;

    case "open-devtools":
      void openInspector();
      break;

    case "help":
      components.helpDialog.show();
      break;

    case "verify-session": {
      // Self-verification: verify one of your own other sessions.
      const uid = AppState.get("ownUserId");
      if (uid) void startVerification(uid);
      break;
    }

    case "setup-cross-signing":
      void setupCrossSigning();
      break;

    case "logout":
      void logout();
      break;

    case "open-command-palette":
      components.commandPalette.show();
      break;

    case "close":
      AppState.close();
      break;

    case "leave-room-confirm":
      void confirmAndLeaveRoom();
      break;

    default:
      // Never re-dispatch quark:action here — the quark:action listener feeds
      // back into dispatchAction, so an unhandled name would recurse forever
      // and hang the app (#22).
      console.warn(`[keyboard] unhandled action: ${action}`);
      break;
  }
}

// ── Shortcode autocomplete ──────────────────────────────────────────────────

/** The current room's custom emoji packs, from the shared loader. */
let _customPacks: CustomEmojiPack[] = [];
let _customEmojiRoomId: string | null = null;
let _customEmojiVersion = -1;

/**
 * Refresh the custom emoji when the room changes. The shared loader also
 * records each shortcode's mxc, so a typed `:shortcode:` is sent as
 * <img data-mx-emoticon> even if no picker was ever opened in the room, and
 * fetches the thumbnails the preview shows.
 */
async function refreshCustomEmoji(): Promise<void> {
  const roomId = AppState.get("currentRoomId");
  // Reload on a room change, and after a pack was edited (#12).
  if (roomId === _customEmojiRoomId && _customEmojiVersion === customEmojiVersion()) return;
  _customEmojiRoomId = roomId;
  _customEmojiVersion = customEmojiVersion();
  _customPacks = [];
  await loadCustomEmoji(roomId, {
    onPacks: (packs) => {
      if (_customEmojiRoomId === roomId) _customPacks = packs;
    },
  });
}

/** All available shortcode entries (built-in + custom). */
function allShortcodes(): ShortcodeEntry[] {
  const custom = _customPacks.flatMap((pack) =>
    pack.emojis.map((e) => ({
      key: `:${e.shortcode}:`,
      shortcode: e.shortcode,
      // Read live: a thumbnail that resolved since the packs loaded shows up.
      imageUrl: customEmojiImage(e.url),
    })),
  );
  return [...custom, ...BUILTIN_EMOJI];
}

// extractShortcodeQuery lives in ./autocomplete_query.ts (pure, unit-tested).

// ── Mention autocomplete ──────────────────────────────────────────────────────

/** Cached member list for the current room. */
let _roomMembers: MentionEntry[] = [];
let _roomMembersRoomId: string | null = null;

async function refreshRoomMembers(): Promise<void> {
  const roomId = AppState.get("currentRoomId");
  if (!roomId || roomId === _roomMembersRoomId) return;
  _roomMembersRoomId = roomId;
  try {
    const members = await getRoomMembers(roomId);
    _roomMembers = members.map((m) => ({
      userId: m.user_id,
      displayName: m.display_name ?? m.user_id,
      avatarUrl: undefined, // resolved lazily below if needed
    }));
  } catch {
    _roomMembers = [];
  }
}

// extractMentionQuery lives in ./autocomplete_query.ts (pure, unit-tested).

/**
 * Whether the autocompletes may open for the compose field as it stands — not
 * with the caret, or the end of the text, in an open ``` fence
 * (send_behavior.autocompleteAllowed).
 */
function autocompleteAllowedIn(field: HTMLTextAreaElement): boolean {
  return autocompleteAllowed(field.value, field.selectionStart ?? field.value.length);
}

// ── Text-select submode keyboard handler ──────────────────────────────────────

/**
 * Translate a movement direction + active target into the appropriate
 * Selection.modify / input-selection call.
 *
 * In Visual mode this just extends the existing selection (vim semantics).
 * In Normal mode, the 1-character block cursor must slide one character per
 * keystroke — so we collapse the current selection to its "cursor" end,
 * apply the move, then prime back to a 1-char block. Without the collapse,
 * `Selection.modify("move", "forward", "character")` on `[N, N+1)` would
 * land at `N+2`, making each press feel like a two-character jump.
 *
 * Direction is given in semantic vim terms (up/down/left/right). Compose-box
 * vertical movement uses word granularity (the field is single-line, so
 * line granularity would just bounce to either end).
 */
function moveTextSelection(
  components: AppComponents,
  dir: "up" | "down" | "left" | "right",
): void {
  const target = AppState.get("textSelectMode");
  const inVisual = modeManager.current === Mode.Visual;
  const alter: "move" | "extend" = inVisual ? "extend" : "move";

  if (target === "message") {
    const direction = dir === "up" || dir === "left" ? "backward" : "forward";
    const granularity = dir === "up" || dir === "down" ? "line" : "character";
    if (!inVisual) collapseMessageSelectionToStart();
    modifyMessageSelection(alter, direction, granularity);
    if (!inVisual) primeBlockSelection();
    return;
  }

  if (target === "compose") {
    const field = components.input.getFieldElement();
    const direction = dir === "up" || dir === "left" ? "backward" : "forward";
    const granularity = dir === "up" || dir === "down" ? "word" : "character";
    if (!inVisual) {
      const cursor = field.selectionStart ?? 0;
      field.setSelectionRange(cursor, cursor);
    }
    modifyComposeSelection(field, alter, direction, granularity);
    if (!inVisual) primeBlockSelection(field);
  }
}

// Vim Normal-mode editor for the compose textarea (#45). Holds pending
// count/operator state between keystrokes; reset whenever we leave the
// compose-normal submode.
const composeEditor = new ComposeNormalEditor();

// The compose editor speaks canonical vim keys (h/j/k/l), but the user may have
// remapped navigation in their quarkrc (e.g. the documented ijkl scheme). The
// rest of the app honours those remaps because it resolves keys to action names
// through the keymap; the compose editor didn't, so rebinds never reached it.
// We bridge the gap by mapping a key's bound nav action back to the canonical
// motion key before the editor sees it. Only nav actions are translated —
// operators/word-motions have no keymap action to rebind, so they pass through
// as literal keys and keep working.
const NAV_ACTION_TO_COMPOSE_KEY: Record<string, string> = {
  "nav-left": "h",
  "nav-down": "j",
  "nav-up": "k",
  "nav-right": "l",
};

/**
 * Translate a physical key into the canonical compose-editor key, honouring
 * quarkrc nav remaps. A key bound to a nav action becomes its motion key; any
 * other key (operators, word motions, insert-entry, unbound keys) is returned
 * unchanged so the editor's own grammar still applies.
 */
function translateComposeKey(key: string): string {
  const action = keymapManager.actionForKey(key, "global");
  if (action && action in NAV_ACTION_TO_COMPOSE_KEY) {
    return NAV_ACTION_TO_COMPOSE_KEY[action];
  }
  return key;
}

/**
 * The undo/redo a chord asks of the compose box (#117), or null: whatever the
 * keymap binds to compose-undo / compose-redo. Those bindings live in the
 * insert context (`imap`) and apply in compose Normal too — they belong to the
 * box, not to the mode — so a quarkrc that moves or unmaps one does so in both.
 * Vim's own `u` and Ctrl-r are not bindings but compose Normal grammar, with
 * counts (see ComposeNormalEditor).
 */
export function composeHistoryChord(chord: string | null): "undo" | "redo" | null {
  if (!chord) return null;
  switch (keymapManager.actionForKey(chord, "insert")) {
    case "compose-undo":
      return "undo";
    case "compose-redo":
      return "redo";
    default:
      return null;
  }
}

/**
 * Routes keys for compose-box Normal mode (#45) through the vim editor:
 * motions, operators, counts, x/D/C/Y, insert-entry, p/P, r, u / Ctrl-r.
 * Returns true if the key was handled. Keys the editor doesn't own (v, :,
 * copy/quote/paste) fall through to {@link handleTextSelectKeydown}.
 */
function handleComposeNormalKeydown(e: KeyboardEvent, components: AppComponents): boolean {
  const field = components.input.getFieldElement();
  const chord = eventChord(e);

  // The compose box's undo/redo chords (#117), as the keymap has them. Claimed
  // here, ahead of the modifier pass-through below, or the webview takes them
  // as its own undo — outside the compose box's history.
  const chordOp = composeHistoryChord(chord);
  if (chordOp) {
    e.preventDefault();
    e.stopPropagation();
    composeEditor.reset();
    if (chordOp === "undo") components.input.undo();
    else components.input.redo();
    return true; // the block cursor is re-settled by onHistoryApplied
  }

  // Other modifier combos (clipboard, Ctrl+K palette, …) and bare modifier
  // presses are not editor commands — let them reach their handlers. The one
  // chord vim's grammar has is Ctrl-r, redo; claiming it also keeps the
  // webview from taking it as "reload".
  let key: string;
  if (chord === "Ctrl-r") key = chord;
  else if (e.ctrlKey || e.metaKey || e.altKey) return false;
  else if (e.key === "Shift" || e.key === "Control" || e.key === "Alt" || e.key === "Meta") return false;
  else key = translateComposeKey(e.key);

  const res = composeEditor.handleKey(key, field);
  if (!res.consumed) return false;

  e.preventDefault();
  e.stopPropagation();

  if (res.history) {
    const step = res.history === "undo" ? () => components.input.undo() : () => components.input.redo();
    for (let i = 0; i < (res.times ?? 1); i++) {
      if (!step()) break;
    }
  } else if (res.exitUp) {
    // `k` on the first line: leave the compose box upward into the timeline.
    // Falls back to staying put (and re-priming the block) when there's no
    // message to land on (#15).
    if (!exitComposeToTimeline(components)) composeEditor.primeBlock(field);
  } else if (res.enterInsert) {
    exitTextSelect();
    composeEditor.reset();
    modeManager.transition(Mode.Insert);
    components.input.focus();
  } else {
    composeEditor.primeBlock(field);
  }
  return true;
}

/**
 * Leave the compose box upward into the timeline (#15). The compose box reads
 * as the bottom-most message, so this drops compose text-select and lands the
 * selection on the last timeline message. Returns false (and changes nothing)
 * when the timeline has no message to move to, so the caller can stay put.
 */
function exitComposeToTimeline(components: AppComponents): boolean {
  const { input, timeline, threadView } = components;
  // The compose box sits under the thread panel while one is open, so "up"
  // is the thread's newest reply, not the dimmed room behind it.
  const inThread = AppState.get("threadRootEventId") !== null;
  const landed = inThread ? threadView.selectLast() : timeline.selectLast();
  if (!landed) return false; // nothing to land on — stay in compose
  exitTextSelect();
  composeEditor.reset();
  input.blur(); // focus has left the compose box; keys now drive the panel above
  AppState.set("activePanel", inThread ? "thread" : "timeline");
  return true;
}

/**
 * Whether the compose box holds a draft to come back to in compose Normal:
 * text, or a draft emptied by hand that undo can bring back (#117). An empty
 * box with nothing to undo has nothing to edit, so Esc and `j` leave it to the
 * panels.
 */
function composeHoldsDraft(input: AppComponents["input"]): boolean {
  return input.getValue().length > 0 || input.canUndo();
}

/**
 * Enter the compose box from the timeline's bottom edge (#15). Triggered when
 * `nav-down` can't move the timeline selection any further and the compose box
 * holds a draft: focus the field in compose-Normal mode with the caret at the
 * top so a subsequent `k` returns to the timeline. No-op when it holds none
 * (see {@link composeHoldsDraft}), so plain timeline navigation in an empty
 * room is unaffected — `i` still composes.
 */
function enterComposeFromTimeline(components: AppComponents): void {
  const { input, timeline, threadView } = components;
  if (modeManager.current !== Mode.Normal) return;
  if (!composeHoldsDraft(input)) return;
  timeline.clearSelection();
  threadView.clearSelection();
  input.focus();
  const field = input.getFieldElement();
  field.setSelectionRange(0, 0); // entered from above — caret at the top
  enterComposeTextSelect(field);
  composeEditor.reset();
}

/**
 * Routes keys when text-select mode is active.
 *
 * Resolves through the keymap so user remappings (e.g. ijkl-nav) apply here
 * too — we switch on the resolved action name (`nav-down`, `copy-message`, …)
 * rather than the literal key, so the text-select layer inherits whatever
 * movement scheme the user has configured.
 *
 * Returns true to consume the key (preventing it from reaching the focused
 * contenteditable / input). The handler preventDefault's everything except
 * Ctrl/Cmd/Alt combos so destructive keys (Backspace, Enter, Tab, raw
 * character typing) can't reach the focused editable region.
 */
function handleTextSelectKeydown(e: KeyboardEvent, components: AppComponents): boolean {
  const { input } = components;
  const target = AppState.get("textSelectMode");
  if (target === null) return false;

  // Let modifier combos (Ctrl/Cmd/Alt) through so browser copy/cut/paste/
  // select-all and our Ctrl+K palette still work without being shadowed.
  if (e.ctrlKey || e.metaKey || e.altKey) return false;

  // Shift+modifier-only events (pressing Shift alone, etc.) carry no semantic
  // payload — let them through so the user can prepare for the next key combo.
  if (e.key === "Shift" || e.key === "Control" || e.key === "Alt" || e.key === "Meta") {
    return false;
  }

  // Default: consume the key so contenteditable / input don't process it.
  // This is what blocks Backspace, Delete, Enter, Tab, and raw typing from
  // mutating the focused region.
  e.preventDefault();
  e.stopPropagation();

  // Resolve through the keymap so `nmap k nav-down` etc. apply here too.
  const panel = AppState.get("activePanel");
  const activeContext: KeyContext = panel === "timeline" ? "timeline"
    : panel === "roomlist" ? "roomlist"
    : "global";
  const result = keymapManager.resolveKey(e.key, activeContext);

  if (result.kind === "partial") return true;
  const action = result.kind === "action" ? result.action : null;

  switch (action) {
    case "nav-up":    moveTextSelection(components, "up"); return true;
    case "nav-down":  moveTextSelection(components, "down"); return true;
    case "nav-left":  moveTextSelection(components, "left"); return true;
    case "nav-right": moveTextSelection(components, "right"); return true;

    case "mode-visual":
      modeManager.transition(Mode.Visual);
      return true;

    case "mode-insert":
      // Re-enter Insert at the current caret. exitTextSelect() before the
      // transition so the mode listener doesn't try to bounce us back into
      // text-select. The compose field stays focused, so the caret position
      // the user navigated to is preserved for typing.
      exitTextSelect();
      modeManager.transition(Mode.Insert);
      input.focus();
      return true;

    case "mode-command":
      exitTextSelect();
      dispatchAction("mode-command", components);
      return true;

    case "copy-message":
      copyTextSelection(components);
      exitTextSelect();
      if (modeManager.current === Mode.Visual) modeManager.transition(Mode.Normal);
      return true;

    case "paste-to-input":
      // We don't read the system clipboard programmatically — on macOS that
      // pops a permission dialog every time. Instead, exit text-select with
      // the caret preserved and drop into Insert; the user pastes with
      // Ctrl/Cmd+V at the cursor.
      if (target === "compose") {
        const field = input.getFieldElement();
        const start = field.selectionStart;
        const end = field.selectionEnd;
        exitTextSelect();
        modeManager.transition(Mode.Insert);
        if (start !== null && end !== null) {
          field.setSelectionRange(start, end);
        }
      }
      return true;

    case "quote-selection":
      quoteTextSelectionIntoCompose(components);
      return true;

    default:
      // Block anything else — typing, Backspace, Enter, Tab, unrelated
      // actions (reply/redact/etc.) — to keep the text-select layer
      // read-only and non-destructive. The user can Escape to leave first.
      return true;
  }
}

// ── Insert mode keyboard handlers ─────────────────────────────────────────────

/**
 * Submit the compose box: commit an in-progress edit, send the staged
 * attachments (typed text becomes the first one's caption), or send a new
 * message. Shared by the Enter key, the dedicated send button (#4), and the
 * attachment tray's Send button.
 */
function submitComposeBox(components: AppComponents): void {
  const { input, shortcodePreview } = components;
  shortcodePreview.hide();
  const plan = resolveComposeSubmit({
    rawValue: input.getValue(),
    editingEventId: AppState.get("editingEventId"),
    hasStagedAttachments: input.hasStagedAttachments(),
  });
  if (plan.kind !== "none") typingNotifier.stop();
  switch (plan.kind) {
    case "none":
      return;
    case "edit": {
      const editingId = AppState.get("editingEventId")!;
      finishEdit();
      input.restoreDraft(); // the draft the edit displaced comes back
      void editMessage(editingId, plan.body);
      return;
    }
    case "attachments": {
      const staged = input.takeStagedAttachments();
      if (staged.length === 0) return;
      input.resetValue("");
      void sendStagedAttachments(staged, plan.caption ?? undefined);
      return;
    }
    case "text":
      void sendMessage(plan.body);
  }
}

function handleInsertKeydown(e: KeyboardEvent, components: AppComponents): void {
  const { input, shortcodePreview, mentionPreview } = components;
  const field = input.getFieldElement();

  // A popup opened outside a fence stays open if the caret is then clicked
  // into one (no input event to close it), and would turn the Enter meant as a
  // newline into a completion. Close it first.
  if ((mentionPreview.isVisible() || shortcodePreview.isVisible()) && !autocompleteAllowedIn(field)) {
    mentionPreview.hide();
    shortcodePreview.hide();
  }

  // Mention autocomplete intercepts first
  if (mentionPreview.isVisible()) {
    const consumed = mentionPreview.handleKeydown(e);
    if (consumed) return;
  }

  // Shortcode autocomplete intercepts next
  if (shortcodePreview.isVisible()) {
    const consumed = shortcodePreview.handleKeydown(e);
    if (consumed) return;
  }

  // Insert-mode chords (emoji/GIF pickers, the markdown wrappers) resolve
  // through the keymap in the "insert" context, which is what finally makes
  // `imap` mean something: the parser accepted imap directives and registered
  // them, but nothing ever resolved that context, so a user's insert-mode
  // mapping was silently ignored (#103).
  //
  // Only bindings that exist are claimed, so Ctrl+C / Ctrl+V / Ctrl+A keep
  // reaching the browser untouched.
  const insertChord = eventChord(e);
  if (insertChord) {
    const chordAction = keymapManager.actionForKey(insertChord, "insert");
    if (chordAction) {
      e.preventDefault();
      dispatchAction(chordAction, components);
      return;
    }
  }

  // Enter → send message, reply, or commit an inline edit. Ctrl/Cmd+Enter always
  // sends (a send affordance when Enter inserts a newline). A bare Enter sends
  // only when the send-key behavior says so and the caret isn't inside an open
  // ``` fence (see app/send_behavior.ts); otherwise it falls through so the
  // textarea inserts a newline.
  if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    submitComposeBox(components);
    return;
  }
  if (e.key === "Enter" && !e.shiftKey) {
    if (enterSends(field.value, field.selectionStart ?? field.value.length)) {
      e.preventDefault();
      submitComposeBox(components);
    }
    return;
  }

  // Tab → trigger shortcode autocomplete (handled via input event elsewhere)
  if (e.key === "Tab") {
    e.preventDefault();
    // Shortcode autocomplete trigger — just cycle if visible
    return;
  }

  // Escape already handled globally

  // If focus escaped the compose box (e.g. user clicked elsewhere), redirect
  // printable characters back to it so typing always works in Insert mode.
  if (document.activeElement !== field && e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey) {
    e.preventDefault();
    // As typing, so it groups with the keystrokes around it for undo (#117).
    input.insertText(e.key);
  }
}

// ── User rc application ───────────────────────────────────────────────────────

const MAP_TYPE_TO_CONTEXT: Readonly<Record<string, KeyContext>> = {
  normal: "global",
  insert: "insert",
  timeline: "timeline",
  roomlist: "roomlist",
  picker: "picker",
  command: "command",
  visual: "visual",
};

/**
 * Contexts no key handler consults, so a mapping into one can never fire.
 *
 * `insert` and `visual` used to be here too: the quarkrc parser accepted imap
 * and vmap directives, registered them, and nothing ever resolved those
 * contexts — the user's mapping was taken and silently dropped. Both are wired
 * now. `command` remains because the command bar is a text field that handles
 * its own structural keys (Enter, Tab, history) and has no action vocabulary to
 * bind against; rather than accept cmap and ignore it, say so (#103).
 */
const UNSUPPORTED_CONTEXTS: ReadonlySet<KeyContext> = new Set<KeyContext>(["command"]);

// applySetOptions lives in ./set_options.ts (pure, unit-tested).

export async function applyRcDirectives(rc: ParsedRc): Promise<void> {
  // Collected rather than warned per-directive so a file with several gets one
  // message instead of a stack of toasts.
  const unsupportedMaps: string[] = [];

  // Read the config up front: `colorscheme` is subordinate to config.toml's
  // `general.theme` (#91), so that decision needs the config in hand before any
  // directive runs. A config we cannot read leaves `cfg` null, which lets the rc
  // file apply as it always did — losing the config read should not also lose
  // the user's theme.
  const cfg = await getAppConfig().catch((err) => {
    console.warn("[quarkrc] failed to read config:", err);
    return null;
  });

  for (const directive of rc.directives) {
    if (directive.type === "map") {
      const context = MAP_TYPE_TO_CONTEXT[directive.map_type];
      if (context && UNSUPPORTED_CONTEXTS.has(context)) {
        unsupportedMaps.push(`${directive.map_type}: ${directive.key}`);
        continue;
      }
      if (context) keymapManager.map(context, directive.key, directive.action, directive.noremap);
    } else if (directive.type === "unmap") {
      const context = MAP_TYPE_TO_CONTEXT[directive.map_type];
      if (context) keymapManager.unmap(context, directive.key);
    } else if (directive.type === "let" && directive.name === "mapleader") {
      keymapManager.setLeaderKey(directive.value);
    } else if (directive.type === "colorscheme") {
      if (configThemeOverridesRc(cfg?.general.theme)) {
        // Not a failure, so no toast — but the user is looking at a theme their
        // rc file does not name, and this is the only place that says why.
        console.info(
          `[quarkrc] colorscheme ${directive.name} ignored: config.toml's ` +
          `general.theme (${cfg?.general.theme}) takes precedence`,
        );
        continue;
      }
      // Silent: this is the rc file being applied at startup, not the user
      // asking for a theme. It is also the second of two startup paths that can
      // name one — config.toml's `general.theme` is the other — so announcing
      // here toasted the same theme twice on every launch.
      void loadTheme(directive.name, { announce: false });
    }
  }
  if (rc.errors.length > 0) {
    console.warn("[quarkrc] parse errors:", rc.errors);
  }

  // A mapping that cannot fire is worse than a rejected one: the user believes
  // it took. Say which, once.
  if (unsupportedMaps.length > 0) {
    const detail = unsupportedMaps.join(", ");
    console.warn(`[quarkrc] ignored — command mode has no bindable actions: ${detail}`);
    showToast(`quarkrc: cmap is not supported (${unsupportedMaps.length} ignored)`, "info");
  }

  const setDirectives = rc.directives.filter(
    (d): d is Extract<typeof d, { type: "set" }> => d.type === "set"
  );
  if (setDirectives.length === 0 || !cfg) return;

  try {
    await setAppConfig(applySetOptions(cfg, setDirectives));
  } catch (err) {
    console.warn("[quarkrc] failed to apply set directives:", err);
  }
}

/**
 * Mute or unmute from a menu row.
 *
 * A row handler returns void, so the rejection has nowhere to propagate to and
 * would surface as an unhandled promise rather than as anything the user sees.
 * setRoomMuted reports a rule the *homeserver* refused itself; this is the other
 * failure — the write never completing at all.
 */
function toggleMute(roomId: string, muted: boolean): void {
  void setRoomMuted(roomId, muted).catch((err) => {
    const verb = muted ? "mute" : "unmute";
    showError(`Failed to ${verb} room: ${err instanceof Error ? err.message : String(err)}`);
  });
}

// ── Global keydown handler ────────────────────────────────────────────────────

export function setupKeyboard(components: AppComponents): void {
  // Overlays no longer need to be referenced here for the keydown guard — they
  // self-register with modalManager. Only components wired with callbacks below
  // are destructured.
  const { input, commandBar, shortcodePreview, mentionPreview, timeline, threadView,
          pinnedMessagesDialog, searchDialog, revisionHistoryDialog,
          roomHeader, imageLightbox, commandPalette, contextMenu,
          spaceStrip, roomList } = components;

  registerDefaultBindings();

  // Load vim mode + send-key preferences from persisted config
  void getAppConfig().then((cfg) => {
    AppState.set("vimMode", cfg.general.vim_mode);
    // Apply immediately — the state listener won't fire if the value matches the default
    input.setVimMode(cfg.general.vim_mode);
    if (!cfg.general.vim_mode) {
      modeManager.transition(Mode.Insert);
      input.focus();
    }
    AppState.set("sendKeyBehavior", cfg.general.send_key_behavior);
    input.setSendButtonVisible(shouldShowSendButton());
  }).catch(() => { /* use defaults */ });

  // React to vim mode toggling at runtime (e.g. from Settings)
  AppState.on("vimMode", (_key, enabled) => {
    if (enabled) {
      modeManager.transition(Mode.Normal);
      input.blur();
    } else {
      modeManager.transition(Mode.Insert);
      input.focus();
    }
    input.setVimMode(enabled);
  });

  // The dedicated send button submits the compose box (#4); its visibility tracks
  // the send-key behavior and the platform (mobile vs desktop).
  input.onSendClick(() => submitComposeBox(components));
  AppState.on("sendKeyBehavior", () => input.setSendButtonVisible(shouldShowSendButton()));
  onMobileChange(() => input.setSendButtonVisible(shouldShowSendButton()));

  // Member count in the header toggles the member list sidebar
  roomHeader.setMemberCountClickHandler(() => toggleMemberList());

  // Pinned messages button in the header opens the pinned messages dialog
  roomHeader.setPinnedClickHandler(() => void openPinnedMessages());

  // Search button in the header opens the search dialog
  roomHeader.setSearchHandler(() => openSearch());

  // Clicking a search result jumps to it in the timeline
  searchDialog.onJumpToMessage((eventId) => void jumpToMessage(eventId));

  // Clicking a pinned message jumps to it in the timeline
  pinnedMessagesDialog.onJumpToMessage((eventId) => void jumpToMessage(eventId));

  // Reply preview jumps to the original when message is not loaded
  timeline.onJumpToMessage((eventId) => void jumpToMessage(eventId));

  // A reply whose original is outside the loaded window fetches it (#106)
  timeline.onUnresolvedReply((eventId) => resolveReplyPreview(eventId));

  // "Jump to latest" button
  timeline.onJumpToLatest(() => void jumpToLatest());

  // Image lightbox — wire timeline image clicks, and saving from it. The
  // destinations depend on the platform (Photos exists only on mobile), so the
  // buttons are filled in once the backend has said which one this is.
  timeline.onImageClick((src, alt, eventId) => {
    imageLightbox.show(src, alt, eventId ? savableMediaForMessage(eventId) : null);
  });
  imageLightbox.setSaveHandler(saveMedia);
  void initSaveTargets().then((targets) => imageLightbox.setSaveTargets(targets));

  // Revision history — wire (edited) marker clicks
  timeline.onShowRevisionHistory((eventId, originalBody) => {
    revisionHistoryDialog.show(eventId, originalBody);
  });

  // ── Context menus ────────────────────────────────────────────────────────
  // Rows, order and grouping come from the registry; hints come from the live
  // keymap. Only behaviour is wired here, keyed by action id — and an id with
  // no handler is dropped, which is how "Mark as read" appears on unread rooms
  // alone without the registry needing to model that.

  // The hover bar's ⋯ button opens the same menu right-click and long-press do,
  // so all three routes to a message offer the same capabilities.
  document.addEventListener("quark:msg-menu" as keyof DocumentEventMap, (e: Event) => {
    const { eventId, x, y } = (e as CustomEvent<{ eventId: string; x: number; y: number }>).detail;
    if (eventId) timeline.emitContextMenu(eventId, x, y);
  });

  /**
   * The message menu, for a message on either surface. Both offer the same
   * core — reply, react, copy, view source, save, delete — and only the
   * entries in `surfaceOnly` differ; buildMenu leaves out any entry without a
   * handler. Two copies of the core used to sit side by side, free to drift.
   * `selection` is any text highlighted inside that message, which is what
   * offers the selection rows; `link` is the URL right-clicked on, which
   * offers the link rows.
   */
  const showMessageMenu = (
    eventId: string,
    x: number,
    y: number,
    selection: string,
    link: string | undefined,
    surfaceOnly: { "open-thread"?: () => void; "edit"?: () => void; "select-message-text"?: () => void },
  ): void => {
    const evt = findLoadedEvent(eventId);
    const ownUserId = AppState.get("ownUserId");
    const isOwn = !!evt && !!ownUserId && evt.sender === ownUserId;
    // Both the desktop right-click menu and the mobile long-press sheet flow
    // through here, so this is the single place that gives finger-input users
    // a way to edit or delete.
    const ctx = currentAvailability({ selectedMessageId: eventId, selectedMessageIsOwn: isOwn });
    const sender = evt ? resolveDisplayName(evt.sender) : "";
    contextMenu.show(x, y, buildMenu("message", ctx, {
      "reply": () => {
        if (!evt) return;
        startReply(eventId, evt.sender, evt.body.slice(0, 80));
        input.focus();
      },
      "react": () => openReactionPicker(eventId),
      "copy-message": () => copyToClipboard(evt?.body ?? "", "Copied message"),
      "copy-as-quote": () => copyToClipboard(asQuote(evt?.body ?? ""), "Copied as quote"),
      // Link rows: only when the right-click landed on a link.
      "open-link": link ? () => openExternalUrl(link) : undefined,
      "copy-link": link ? () => copyToClipboard(link, "Copied link") : undefined,
      // Selection rows: only when text inside this message is highlighted.
      "search-web": selection ? searchWebRow(selection) : undefined,
      "copy-selection": selection
        ? () => copyToClipboard(selection, "Copied selection")
        : undefined,
      "view-raw-event": () => void openDebugViewerForEvent(eventId),
      // Image messages only, and Photos only where there is a photo library —
      // which is why these are withheld rather than registry requirements.
      ...saveMenuHandlers(evt),
      "redact": () => void redactMessage(eventId),
      ...surfaceOnly,
    }), { title: sender ? `message · ${sender}` : "message" });
  };

  // In the thread panel, minus what doesn't apply there: opening a thread (it
  // is one), editing (not supported in threads) and the touch text-selection
  // row (it targets the timeline's DOM).
  threadView.onContextMenu((eventId, x, y, selection, link) => showMessageMenu(eventId, x, y, selection, link, {}));

  // Right-click / long-press context menu for messages
  timeline.onContextMenu((eventId, x, y, selection, link) => showMessageMenu(eventId, x, y, selection, link, {
    "open-thread": () => void openThread(eventId),
    // Mobile only. On desktop you select text by dragging, so the row would
    // be noise; withholding the handler is what keeps it out of the menu.
    "select-message-text": isMobile()
      ? () => {
          const bodyEl = timeline.getMessageBodyElementById(eventId);
          if (bodyEl) selectMessageTextForTouch(bodyEl);
        }
      : undefined,
    "edit": () => {
      // Prefer the MessageData body (reflects applied edits) over the raw
      // timeline event.
      const evt = findLoadedEvent(eventId);
      const body = timeline.getMessageBodyById(eventId) ?? evt?.body ?? "";
      startEdit(eventId, body);
      modeManager.transition(Mode.Insert);
      input.focus();
    },
  }));

  // Right-click inside the compose box — formatting, clipboard, insert, draft.
  input.onContextMenu((x, y) => {
    contextMenu.show(
      x, y,
      buildMenu("compose", currentAvailability(), composeMenuHandlers(input)),
      { title: "compose" },
    );
  });

  // Right-click context menu for rooms in the room list
  roomList.onContextMenu((roomId, x, y) => {
    const room = AppState.get("roomListCache").find((r) => r.room_id === roomId);
    // The menu targets the room under the cursor, which is not necessarily the
    // one that is open — so the room requirement is evaluated against that
    // target rather than against AppState's current room.
    const ctx = currentAvailability({ roomId });

    contextMenu.show(x, y, buildMenu("room", ctx, {
      "open-room": () => void selectRoom(roomId),
      "open-room-settings": () => void selectRoom(roomId).then(() => openRoomSettings()),
      "open-room-info": () => void selectRoom(roomId).then(() => openRoomInfo()),
      // Unread rooms only; see the note above buildMenu's handler map. Marks
      // read *without* opening — it used to call selectRoom, so the item both
      // did the wrong thing and did nothing at all on the open room (#102).
      "mark-room-read": room && room.unread_count > 0
        ? () => markRoomAsRead(roomId)
        : undefined,
      // Exactly one of these is applicable, so exactly one gets a handler.
      // `muted` is undefined before the room has synced, which reads as unmuted
      // — the same fallback the Info tab uses.
      "mute-room": room?.muted ? undefined : () => toggleMute(roomId, true),
      "unmute-room": room?.muted ? () => toggleMute(roomId, false) : undefined,
      "leave-room-confirm": () => void selectRoom(roomId).then(() => confirmAndLeaveRoom()),
      // Only inside a space's list, and only where there's somewhere to go.
      "move-room-up": canMoveRoom(roomId, -1) ? () => void moveRoomInSpace(roomId, -1) : undefined,
      "move-room-down": canMoveRoom(roomId, 1) ? () => void moveRoomInSpace(roomId, 1) : undefined,
      // Exactly one of the pair applies, as with mute.
      "favourite-room": roomTags(roomId).includes(FAVOURITE_TAG)
        ? undefined
        : () => void setTag(roomId, FAVOURITE_TAG, true),
      "unfavourite-room": roomTags(roomId).includes(FAVOURITE_TAG)
        ? () => void setTag(roomId, FAVOURITE_TAG, false)
        : undefined,
      "pin-room-tab": () => void pinRoomTab(roomId),
    }), { title: room?.name ? `room · ${room.name}` : "room" });
  });

  // Right-click context menu for subspace section labels in the room list
  roomList.onSectionContextMenu((spaceId, x, y) => {
    contextMenu.show(x, y, buildMenu("section", currentAvailability({ spaceId }), {
      "open-space-settings": () => void openSpaceSettings(spaceId),
      "create-room": () => void openCreateRoom({ kind: "room", parentSpaceId: spaceId }),
    }), { title: "space" });
  });

  // Mobile top bar's ⋮ menu — the room-scoped chrome the hidden desktop header
  // used to carry. Same registry rows, same builder, rendered by ContextMenu as
  // a bottom sheet in mobile mode.
  components.mobileTopBar.onOverflowClick((x, y) => {
    contextMenu.show(x, y, buildMenu("overflow", currentAvailability(), {
      "open-search": () => openSearch(),
      "open-pinned": () => void openPinnedMessages(),
      "open-room-info": () => void openRoomInfo(),
      "toggle-members": () => toggleMemberList(),
      "help": () => components.helpDialog.show(),
      ...(() => {
        const id = AppState.get("currentRoomId");
        const current = AppState.get("roomListCache").find((r) => r.room_id === id);
        return id && current?.muted
          ? { "unmute-room": () => toggleMute(id, false) }
          : id
            ? { "mute-room": () => toggleMute(id, true) }
            : {};
      })(),
    }), { title: "room" });
  });

  // Right-click context menu for spaces in the space strip
  spaceStrip.onContextMenu((spaceId, x, y) => {
    contextMenu.show(x, y, buildMenu("space", currentAvailability({ spaceId }), {
      "open-space-settings": () => void openSpaceSettings(spaceId),
      "create-room": () => void openCreateRoom({ kind: "room", parentSpaceId: spaceId }),
      "create-space": () => void openCreateRoom({ kind: "space", parentSpaceId: spaceId }),
    }), { title: "space" });
  });

  // Right-click (or long press) on a room-list tab.
  spaceStrip.onViewContextMenu((viewId, x, y) => {
    const view = getView(viewId);
    if (!view) return;
    const builtin = isBuiltinView(viewId);
    contextMenu.show(x, y, buildMenu("tab", currentAvailability(), {
      "open-tabs": () => openTabEditor(viewId),
      "hide-tab": () => hideTab(viewId),
      "move-tab-up": canMoveView(viewId, -1) ? () => void moveView(viewId, -1) : undefined,
      "move-tab-down": canMoveView(viewId, 1) ? () => void moveView(viewId, 1) : undefined,
      "new-tab": () => createTab(),
      "reset-tab": builtin ? () => resetTab(viewId) : undefined,
      "delete-tab": builtin ? undefined : () => void deleteTab(viewId),
    }));
  });

  // Right-click (or long press) on the strip's empty space.
  spaceStrip.onStripContextMenu((x, y) => {
    contextMenu.show(x, y, buildMenu("strip", currentAvailability(), {
      "new-tab": () => createTab(),
      "open-tabs": () => openTabEditor(currentTabId() ?? undefined),
      "create-space": () => void openCreateRoom({ kind: "space", parentSpaceId: null }),
    }));
  });

  // The tabs dialog's delete asks first, like the menu's.
  components.tabsDialog.onDelete((viewId) => void deleteTab(viewId));
  components.tabsDialog.setKnownTags(knownTags);
  bindRoomViews();

  // The room list header: what is listed, and for a tab its sort menu.
  bindRoomListHeader();
  roomList.onSortClick((x, y) => {
    const viewId = currentTabId() ?? defaultViewId();
    contextMenu.show(x, y, tabSortMenu(viewId));
  });

  // The room list header's `+`: new room / new space / directory.
  roomList.onCreateClick((x, y) => {
    contextMenu.show(x, y, buildMenu("create", currentAvailability(), {
      "create-room": () => void openCreateRoom({ kind: "room" }),
      "create-space": () => void openCreateRoom({ kind: "space", parentSpaceId: null }),
      "open-directory": () => openRoomDirectory(),
    }), { title: "create" });
  });

  // The `+` closing the space strip's list.
  spaceStrip.onCreateSpaceClick(() => void openCreateRoom({ kind: "space", parentSpaceId: null }));

  // Drag-to-reorder within a space's section, or a hand-sorted tab's.
  roomList.onReorder((orderKey, roomIds) => void applySectionOrder(orderKey, roomIds));

  // Invites: the status line's button and count, and the dialog's answers.
  const { statusBar, invitesDialog, createRoomDialog } = components;
  // The status line shows your name beside your avatar.
  const showOwnName = (): void =>
    statusBar.setOwnName(AppState.get("ownDisplayName") || AppState.get("ownUserId") || "");
  showOwnName();
  AppState.on("ownDisplayName", showOwnName);
  AppState.on("ownUserId", showOwnName);
  statusBar.onInvitesClick(() => openInvites());
  statusBar.setInviteCount(AppState.get("invites").length);
  AppState.on("invites", (_key, invites) => {
    statusBar.setInviteCount(invites.length);
    invitesDialog.setInvites(invites);
  });
  invitesDialog.setInvites(AppState.get("invites"));
  invitesDialog.onAccept((roomId) => acceptInvite(roomId));
  invitesDialog.onDecline((roomId) => declineInvite(roomId));

  createRoomDialog.onCreate((req) => createRoomFromForm(req));

  // ── User keybindings ──────────────────────────────────────────────────────
  void loadQuarkrc().then(applyRcDirectives).catch(() => { /* no rc file is fine */ });

  // Wire quick nav palette → selectRoom
  // Visible palette affordance on the status line, beside the other app-level
  // controls. The status line is the drawer's footer on mobile, so the palette
  // still does not depend on knowing Ctrl+K or finding the pull-down gesture.
  statusBar.onSearchClick(() => commandPalette.show());

  commandPalette.onSelectRoom((roomId) => {
    void selectRoom(roomId);
  });

  // Action rows. The registry's arg grammar decides which of the three routes
  // a row takes; see invocationFor in CommandPalette.ts.
  commandPalette.onInvoke((invocation) => {
    switch (invocation.kind) {
      case "dispatch":
        dispatchAction(invocation.actionId, components);
        break;
      case "run":
        void executeCommand({ name: invocation.command, args: [], raw: `:${invocation.command}` });
        break;
      case "prefill":
        // The command needs an argument the palette cannot supply, so hand the
        // user the command bar with the line started. This is the one path that
        // needs Command mode to work without vim — see the keydown ordering.
        modeManager.transition(Mode.Command);
        commandBar.show(invocation.line);
        break;
    }
  });

  // Track activePanel when focus lands on the space strip
  components.spaceStrip.getElement().addEventListener("quark:space-focused", () => {
    AppState.set("activePanel", "spaces");
  });

  // However an undo or redo reached the compose box (#117) — chord, `u`,
  // `:undo`, or the platform's own undo command — in compose Normal the text
  // may have changed under the block cursor: bring it back onto a character,
  // and drop any half-typed operator, as vim does.
  input.onHistoryApplied(() => {
    if (AppState.get("textSelectMode") !== "compose" || modeManager.current !== Mode.Normal) return;
    composeEditor.reset();
    composeEditor.settle(input.getFieldElement());
  });

  // Clicking the input field while not in Insert mode switches to Insert mode
  input.onFocusEnterInsert(() => {
    if (AppState.get("vimMode") && modeManager.current !== Mode.Insert) {
      modeManager.transition(Mode.Insert);
      input.focus();
    }
  });

  // Wire compose box action buttons
  input.onEmojiPickerClick(() => {
    modeManager.transition(Mode.Insert);
    input.focus();
    openEmojiPicker();
  });

  input.onGifPickerClick(() => {
    modeManager.transition(Mode.Insert);
    input.focus();
    openGifPicker();
  });

  input.onAttachClick(() => {
    input.openFilePicker();
  });

  // Picked, pasted and dropped files share one route (`attachFiles`): each one
  // stages in the composer's tray, and the user lands in Insert mode to type a
  // caption. Nothing sends until the composer is submitted.
  const attach = (files: File[]) =>
    void attachFiles(files, {
      onStaged: () => {
        modeManager.transition(Mode.Insert);
        input.focus();
      },
    });
  input.onAttachFiles(attach);
  // A file-manager copy reaches the page only as text; the backend reads the
  // files themselves off the OS clipboard.
  input.setClipboardFileReader(readCopiedFiles);
  void setupFileDrop({
    onFiles: attach,
    setActive: (active) => input.setDropActive(active),
  });

  // Wire reaction chip clicks (bubbling custom events) → sendReaction
  setupReactionChipHandler();
  // Wire hover action bar button clicks → react / reply
  setupMessageActionHandlers();
  setupStatusBar();

  // Sync mode indicators + blur/focus on mode change
  modeManager.on((from, to) => {
    input.setMode(to);

    if (to === Mode.Normal) {
      shortcodePreview.hide();
      mentionPreview.hide();

      // Insert → Normal with a draft in the compose box: keep the caret in
      // the field so the user can navigate/select text and `p` to paste at the
      // cursor position. The keyboard handler routes keys through text-select
      // instead of the normal panel keymap while textSelectMode is "compose".
      // A draft just deleted counts, so that `u` is there to bring it back.
      const enteringFromInsert = from === Mode.Insert;
      const alreadyInTextSelect = AppState.get("textSelectMode") !== null;
      if (enteringFromInsert && AppState.get("vimMode") && composeHoldsDraft(input)) {
        enterComposeTextSelect(input.getFieldElement());
        composeEditor.reset(); // fresh sequence state for this editing session
        // Don't blur — the input field stays focused for caret-driven editing.
      } else if (!alreadyInTextSelect) {
        // Blur the input so normal-mode keys don't type into the textbox.
        // Skip when text-select is already active (e.g. Visual→Normal while
        // selecting in the compose box) so we don't kill the active caret.
        input.blur();
      }
    }

    // Any transition out of Normal/Visual exits text-select if it was active.
    // (Visual is the one mode where text-select makes sense alongside vim mode.)
    if (to === Mode.Insert || to === Mode.Command) {
      exitTextSelect();
      composeEditor.reset();
    }

    // Visual → Normal while text-select is active: the user has been extending
    // a selection in Visual; collapse it to the focus end and re-prime to a
    // 1-char block so the cursor lands where they last moved towards.
    if (AppState.get("textSelectMode") !== null && from === Mode.Visual && to === Mode.Normal) {
      collapseToFocus(input.getFieldElement());
      primeBlockSelection(input.getFieldElement());
    }

    // Toggle the Visual-mode selection-color override so the highlight reads
    // muted (theme `--selection-bg`/`--selection-fg`) while extending in
    // Visual and bright (theme `--cursor`) when it represents the block
    // cursor in Normal. Drops on Insert/Command too — exitTextSelect handles
    // those, this is the in-text-select toggle.
    if (AppState.get("textSelectMode") !== null) {
      setVisualModeClass(to === Mode.Visual, input.getFieldElement());
    }
  });

  // Command bar wiring
  // Where the command bar returns to depends on whether there *is* a Normal
  // mode to return to. With vim off, dropping the user into Normal would strand
  // them in a mode the rest of the app refuses to route keys for.
  const leaveCommandMode = (): void => {
    if (AppState.get("vimMode")) {
      modeManager.transition(Mode.Normal);
    } else {
      modeManager.transition(Mode.Insert);
      input.focus();
    }
  };

  commandBar.onExecute((parsed) => {
    leaveCommandMode();
    void executeCommand(parsed);
  });

  commandBar.onCancel(leaveCommandMode);

  // The compose banner's [x] cancels what it shows — and when it shows the
  // thread, that closes the thread outright, panel and all (#131).
  components.replyPreview.onDismiss(() => dismissComposeBanner());

  // The thread panel's [x], or a click on the dimmed room behind it.
  threadView.onClose(() => closeThread());
  // A reply banner in the thread pointing outside it: leave, then jump.
  threadView.onJumpOutside((eventId) => {
    closeThread();
    void jumpToMessage(eventId);
  });
  threadView.onUnresolvedReply((eventId) => resolveReplyPreview(eventId));
  threadView.onImageClick((src, alt, eventId) => {
    imageLightbox.show(src, alt, savableMediaForEvent(findLoadedEvent(eventId)));
  });
  // The panel names the key that closes it, as the user has it bound.
  const refreshThreadCloseHint = (): void => {
    const seq = liveSequences("close")[0] ?? null;
    threadView.setCloseHint(seq === "Escape" ? "Esc" : seq);
  };
  refreshThreadCloseHint();
  AppState.on("threadRootEventId", (_k, root) => {
    if (root) refreshThreadCloseHint();
  });

  // ── Shortcode preview wiring ────────────────────────────────────────────
  shortcodePreview.onSelect((entry) => {
    const value = input.getValue();
    const lastColon = value.lastIndexOf(":");
    if (lastColon >= 0) {
      // Replace :query with the emoji
      const before = value.slice(0, lastColon);
      const replacement = entry.imageUrl ? `:${entry.shortcode}: ` : `${entry.key} `;
      input.setValue(before + replacement);
    }
    input.focus();
  });

  // ── Mention preview wiring ───────────────────────────────────────────────
  mentionPreview.onSelect((entry) => {
    const value = input.getValue();
    const lastAt = value.lastIndexOf("@");
    if (lastAt >= 0) {
      const before = value.slice(0, lastAt);
      // Insert display name as the visible text, user ID as the Matrix mention pill
      input.setValue(`${before}@${entry.displayName} `);
    }
    input.focus();
  });

  setupTypingNotices(input);

  input.onInput((value) => {
    if (modeManager.current !== Mode.Insert) return;

    // No autocomplete in a ``` fence (see autocompleteAllowedIn).
    if (!autocompleteAllowedIn(input.getFieldElement())) {
      mentionPreview.hide();
      shortcodePreview.hide();
      return;
    }

    // Mention autocomplete (@name) — takes precedence over shortcodes if active
    const mentionQuery = extractMentionQuery(value);
    if (mentionQuery !== null) {
      shortcodePreview.hide();
      const matches = filterMembers(_roomMembers, mentionQuery);
      if (matches.length > 0) {
        mentionPreview.show(matches);
      } else {
        mentionPreview.hide();
      }
      return;
    }
    mentionPreview.hide();

    // Shortcode autocomplete
    const query = extractShortcodeQuery(value);
    if (query) {
      const all = allShortcodes();
      const matches = filterShortcodes(all, query);
      console.debug("[shortcode]", { value, query, allCount: all.length, matchCount: matches.length });
      if (matches.length > 0) {
        shortcodePreview.show(matches);
      } else {
        shortcodePreview.hide();
      }
    } else {
      shortcodePreview.hide();
    }
  });

  // Refresh custom emoji and room members when room changes
  AppState.on("currentRoomId", () => {
    void refreshCustomEmoji();
    void refreshRoomMembers();
  });
  // …and the custom emoji when a pack is edited (#12).
  onCustomEmojiInvalidated(() => void refreshCustomEmoji());

  // ── quark:action events from UI components ───────────────────────────────
  // Components that can't import actions.ts dispatch quark:action custom events.
  document.addEventListener("quark:action" as keyof DocumentEventMap, (e: Event) => {
    const detail = (e as CustomEvent<{ action: string }>).detail;
    if (detail?.action) {
      dispatchAction(detail.action, components);
    }
  });

  // ── Global keydown ──────────────────────────────────────────────────────
  document.addEventListener("keydown", (e) => {
    const mode = modeManager.current;

    // Any open modal overlay (dialog / picker / context menu / lightbox) owns
    // its own keys; each stopPropagation's on its own keydown listener, so this
    // document-level guard only fires when focus has escaped the overlay. In
    // that case Escape / Ctrl+[ closes the topmost overlay and every other key
    // is swallowed. Overlays self-register with modalManager on show/hide, so
    // adding a new dialog or picker needs no change here.
    if (modalManager.isAnyOpen) {
      if (e.key === "Escape" || (e.ctrlKey && e.key === "[")) {
        e.preventDefault();
        modalManager.closeTopMost();
      }
      return;
    }

    // The mention popup is not a modal: while it is up it owns its keys, and
    // global nav and Escape-to-Normal must not run. Insert routing gives it
    // them first, then the Insert chords — undo and redo among them (#117).
    // This used to return here outright, which left the popup's Enter / Tab /
    // arrows / Esc dead along with the chords.
    if (mentionPreview.isVisible()) {
      if (resolveModeRoute(mode, AppState.get("vimMode")) === "insert") handleInsertKeydown(e, components);
      return;
    }

    // Global chords, resolved through the keymap so a quarkrc can move them.
    // Runs above the vim branches because the palette is the one entry point
    // that must not depend on modal editing — and only claims a chord that is
    // actually bound, so browser copy/paste/select-all stay untouched.
    if (AppState.get("loggedIn")) {
      const chord = eventChord(e);
      if (chord) {
        const chordAction = keymapManager.actionForKey(chord, "global");
        if (chordAction) {
          e.preventDefault();
          dispatchAction(chordAction, components);
          return;
        }
      }
    }

    // Escape (or Ctrl+[) always resets to Normal (if not already) and clears sequences.
    // When vim mode is disabled, Escape just closes overlays — don't leave Insert mode.
    if (e.key === "Escape" || (e.ctrlKey && e.key === "[")) {
      // The attachment tray is a lightweight modal: the first Escape only
      // clears it — mode, text-select, and reply/edit state all stay untouched.
      if (input.discardStagedAttachments()) {
        e.preventDefault();
        keymapManager.resetSequence();
        return;
      }
      const modeBefore = modeManager.current;
      if (AppState.get("vimMode")) {
        // If a text-select submode is active in Visual, drop the selection
        // first (back to Normal+text-select). A second Escape exits text-select
        // entirely — and a third runs the usual panel `close` action.
        const inTextSelect = AppState.get("textSelectMode") !== null;
        const wasVisual = modeManager.current === Mode.Visual;
        if (inTextSelect && wasVisual) {
          modeManager.transition(Mode.Normal);
          keymapManager.resetSequence();
          return;
        }
        if (inTextSelect) {
          exitTextSelect();
          composeEditor.reset();
          keymapManager.resetSequence();
          return;
        }
        modeManager.transition(Mode.Normal);
        keymapManager.resetSequence();
        commandBar.hide();
      }
      const closeFromNormalOnly = AppState.activePanelNav()?.closeFromNormalOnly ?? false;
      if (escapeRunsPanelClose(modeBefore, closeFromNormalOnly, AppState.get("vimMode"))) {
        AppState.close();
      }
      return;
    }

    // Only intercept when logged in
    if (!AppState.get("loggedIn")) return;

    const route = resolveModeRoute(mode, AppState.get("vimMode"));
    if (route === "insert") {
      handleInsertKeydown(e, components);
      return;
    }
    if (route === "command") {
      // Command bar handles its own keydown — nothing to do here
      return;
    }

    // Compose-box Normal mode: route through the vim editor first so motions /
    // operators / counts edit the textarea. Unhandled keys (v, :, copy, …) fall
    // through to the text-select handler below.
    if (AppState.get("textSelectMode") === "compose" && mode === Mode.Normal) {
      if (handleComposeNormalKeydown(e, components)) return;
    }

    // Text-select submode takes precedence over the normal panel keymap so
    // that h/j/k/l move the caret / extend selection inside a message or the
    // compose box, and y / > / p operate on the selection rather than the
    // whole message.
    if (AppState.get("textSelectMode") !== null) {
      if (handleTextSelectKeydown(e, components)) return;
    }

    // Normal / Visual — resolve through keymap. Visual gets its own context so
    // `vmap` applies; like `imap` it was parsed, registered, and never consulted.
    const panel = AppState.get("activePanel");
    const activeContext: KeyContext = mode === Mode.Visual ? "visual"
      : panel === "timeline" ? "timeline"
      : panel === "roomlist" ? "roomlist"
      : "global";

    // Quark's keymap encodes only bare keys — feeding Ctrl+C into resolveKey
    // would match the `c` (edit) action and preventDefault, stealing the
    // browser's native copy/cut/paste/select-all. Ctrl+K and Ctrl+[ are the
    // app-level Ctrl combos and are intercepted above this block.
    if (e.ctrlKey || e.metaKey) {
      keymapManager.resetSequence();
      return;
    }

    const result = keymapManager.resolveKey(e.key, activeContext);

    if (result.kind === "action") {
      e.preventDefault();
      e.stopPropagation();
      dispatchAction(result.action, components);
    } else if (result.kind === "partial") {
      e.preventDefault();
      e.stopPropagation();
    } else {
      // "none" — in Normal mode, prevent any key from reaching a focused input
      if (mode === Mode.Normal || mode === Mode.Visual) {
        // Allow modifier-only keys, function keys, and browser shortcuts through
        const passthrough = e.key.length > 1 || e.ctrlKey || e.metaKey || e.altKey;
        if (!passthrough) {
          e.preventDefault();
        }
      }
    }
  });
}

/** The savable original behind a message in the loaded timeline, if any. */
function savableMediaForMessage(eventId: string): SavableMedia | null {
  const evt = AppState.get("currentTimeline").find((ev) => ev.event_id === eventId);
  return savableMediaForEvent(evt);
}
