import { describe, it, expect, beforeEach, vi } from "vitest";
import { Input, isFileUriList, looksLikeFileListText, compositionRecord } from "./Input.js";
import { Mode } from "../vim/mode.js";

describe("compositionRecord", () => {
  const at = (value: string, caret: number, collapsed = true) => ({ value, caret, collapsed });

  it("records a pure insertion at the caret as typing that continues from there", () => {
    expect(compositionRecord(at("caf", 3), "café")).toEqual({ kind: "insert", caretBefore: 3 });
    expect(compositionRecord(at("ab", 1), "a日本b")).toEqual({ kind: "insert", caretBefore: 1 });
  });

  it("records anything else as a change of its own", () => {
    expect(compositionRecord(null, "x")).toEqual({ kind: "edit" });
    expect(compositionRecord(at("cafe", 3, false), "café")).toEqual({ kind: "edit" });
    expect(compositionRecord(at("cafe", 4), "café")).toEqual({ kind: "edit" });
    expect(compositionRecord(at("ab", 2), "ab c")).toEqual({ kind: "edit" });
    expect(compositionRecord(at("abc", 3), "abc")).toEqual({ kind: "edit" });
  });
});

describe("Input", () => {
  let input: Input;

  beforeEach(() => {
    input = new Input();
    document.body.appendChild(input.getElement());
  });

  afterEach(() => {
    input.getElement().remove();
  });

  describe("setMode", () => {
    // The visible label (NOR/INS/…) is the theme's, drawn by CSS from
    // --mode-*; the DOM carries the mode's name for screen readers.
    it.each([
      [Mode.Normal, ""],
      [Mode.Insert, "input-bar__mode--insert"],
      [Mode.Command, "input-bar__mode--command"],
      [Mode.Visual, "input-bar__mode--visual"],
    ])("names %s mode for screen readers and tags the badge for its theme label", (mode, cls) => {
      input.setMode(mode);

      const modeEl = input.getElement().querySelector(".input-bar__mode")!;
      expect(modeEl.textContent).toBe(mode);
      expect(modeEl.querySelector(".input-bar__mode-label")?.getAttribute("aria-hidden")).toBe("true");
      const modeClasses = [...modeEl.classList].filter((c) => c.startsWith("input-bar__mode--"));
      expect(modeClasses).toEqual(cls ? [cls] : []);
    });

    it("adds insert class in Insert mode", () => {
      input.setMode(Mode.Insert);

      const modeEl = input.getElement().querySelector(".input-bar__mode");
      expect(modeEl?.classList.contains("input-bar__mode--insert")).toBe(true);
    });

    it("removes previous mode class when mode changes", () => {
      input.setMode(Mode.Insert);
      input.setMode(Mode.Normal);

      const modeEl = input.getElement().querySelector(".input-bar__mode");
      expect(modeEl?.classList.contains("input-bar__mode--insert")).toBe(false);
    });
  });

  describe("getValue / setValue", () => {
    it("returns empty string by default", () => {
      expect(input.getValue()).toBe("");
    });

    it("setValue updates the field value", () => {
      input.setValue("hello there");
      expect(input.getValue()).toBe("hello there");
    });

    it("getValue reflects the current field content", () => {
      const field = input.getElement().querySelector<HTMLInputElement>(".input-bar__field");
      if (field) field.value = "typed text";

      expect(input.getValue()).toBe("typed text");
    });
  });

  // #117: Ctrl-Z / `u` / `:undo` had nothing to call. Most of the field's edits
  // write `value` directly, which the browser's own undo never sees.
  describe("undo history", () => {
    /** Mutate the field the way the browser does for one InputEvent, firing beforeinput + input. */
    function browserEdit(inputType: string, data: string | null, next: string, caret: number) {
      const f = input.getFieldElement();
      f.dispatchEvent(new InputEvent("beforeinput", { inputType, data, bubbles: true, cancelable: true }));
      f.value = next;
      f.setSelectionRange(caret, caret);
      f.dispatchEvent(new InputEvent("input", { inputType, data, bubbles: true }));
    }

    function typeChars(text: string) {
      const f = input.getFieldElement();
      for (const ch of text) {
        const at = f.selectionStart ?? f.value.length;
        browserEdit("insertText", ch, f.value.slice(0, at) + ch + f.value.slice(f.selectionEnd ?? at), at + 1);
      }
    }

    it("brings a message back after select-all and delete", () => {
      typeChars("hello world");
      const f = input.getFieldElement();
      f.setSelectionRange(0, f.value.length);
      browserEdit("deleteContentBackward", null, "", 0);

      expect(input.undo()).toBe(true);
      expect(input.getValue()).toBe("hello world");
      expect(f.selectionStart).toBe(11);
    });

    it("undoes typing a word at a time and redoes it", () => {
      typeChars("hello world");
      input.undo();
      expect(input.getValue()).toBe("hello ");
      input.undo();
      expect(input.getValue()).toBe("");
      expect(input.undo()).toBe(false);
      input.redo();
      expect(input.getValue()).toBe("hello ");
    });

    // Review fix: the caret landed between the halves of the 😀, and compose
    // Normal's `x` then deleted one of them.
    it("leaves the caret on a character boundary after undoing an emoji", () => {
      const f = input.getFieldElement();
      input.resetValue("😀");
      f.setSelectionRange(0, 0);
      browserEdit("insertText", "😂", "😂😀", 2);
      input.undo();
      expect(input.getValue()).toBe("😀");
      expect(f.selectionStart).toBe(0);
    });

    it("undoes a programmatic setValue (autocomplete, quoting)", () => {
      typeChars("hi :jo");
      input.setValue("hi 😂 ");
      input.undo();
      expect(input.getValue()).toBe("hi :jo");
    });

    it("undoes a write that fired a plain input event (vim operators, wrapSelection)", () => {
      typeChars("bold");
      input.getFieldElement().setSelectionRange(0, 4);
      input.wrapSelection("**");
      input.undo();
      expect(input.getValue()).toBe("bold");
    });

    // Review fix: the first character typed over a selection was its own step,
    // so select-all + "new" + Ctrl-Z left "n".
    it("undoes typing over a selection in one step", () => {
      typeChars("hello world");
      input.getFieldElement().setSelectionRange(0, 11);
      typeChars("new");
      input.undo();
      expect(input.getValue()).toBe("hello world");
    });

    // Review fix: the replacement joined the typing before it because the
    // selection began where that typing ended, so one undo took both.
    it("keeps typing over a selection apart from the typing it follows", () => {
      const f = input.getFieldElement();
      input.resetValue("abc XYZ");
      f.setSelectionRange(4, 4);
      typeChars("hi");
      f.setSelectionRange(6, 9); // Shift+End over "XYZ"
      typeChars("Q");
      input.undo();
      expect(input.getValue()).toBe("abc hiXYZ");
      input.undo();
      expect(input.getValue()).toBe("abc XYZ");
    });

    describe("IME compositions", () => {
      /** Commit `text` at the caret through an IME, as the browser reports one. */
      function compose(text: string) {
        const f = input.getFieldElement();
        const start = f.selectionStart ?? f.value.length;
        const end = f.selectionEnd ?? start;
        const head = f.value.slice(0, start);
        const tail = f.value.slice(end);
        f.dispatchEvent(new CompositionEvent("compositionstart", { data: "", bubbles: true }));
        // Interim states, as the IME shows them; none is a change of its own.
        for (let i = 1; i <= text.length; i++) {
          const shown = text.slice(0, i);
          f.dispatchEvent(new InputEvent("beforeinput", { inputType: "insertCompositionText", data: shown, isComposing: true, bubbles: true }));
          f.value = head + shown + tail;
          f.setSelectionRange(start + i, start + i);
          f.dispatchEvent(new InputEvent("input", { inputType: "insertCompositionText", data: shown, isComposing: true, bubbles: true }));
        }
        f.dispatchEvent(new CompositionEvent("compositionend", { data: text, bubbles: true }));
      }

      // Review fix: every composition was a sealed step of its own, so "café "
      // through a dead key took three undos.
      it("groups a dead-key accent with the typing around it", () => {
        typeChars("caf");
        compose("é");
        typeChars(" ");
        input.undo();
        expect(input.getValue()).toBe("");
      });

      it("undoes a phone keyboard's composed words a word at a time", () => {
        compose("hello");
        typeChars(" ");
        compose("world");
        input.undo();
        expect(input.getValue()).toBe("hello ");
        input.undo();
        expect(input.getValue()).toBe("");
      });

      it("keeps a composition that replaced text as a step of its own", () => {
        typeChars("cafe");
        input.getFieldElement().setSelectionRange(3, 4);
        compose("é");
        input.undo();
        expect(input.getValue()).toBe("cafe");
      });

      it("keeps a composition that committed whitespace as a step of its own", () => {
        typeChars("ab");
        compose("c d");
        input.undo();
        expect(input.getValue()).toBe("ab");
      });
    });

    it("keeps typing after a room's history comes back apart from its old steps", () => {
      input.switchContext("!a", "");
      typeChars("abc");
      input.switchContext("!b", "");
      input.switchContext("!a", "abc");
      input.getFieldElement().setSelectionRange(3, 3);
      typeChars("d");
      input.undo();
      expect(input.getValue()).toBe("abc");
    });

    it("routes the platform's own redo into this history", () => {
      typeChars("abc");
      input.undo();
      const evt = new InputEvent("beforeinput", { inputType: "historyRedo", bubbles: true, cancelable: true });
      input.getFieldElement().dispatchEvent(evt);
      expect(evt.defaultPrevented).toBe(true);
      expect(input.getValue()).toBe("abc");
    });

    it("covers a change no event reported", () => {
      input.getFieldElement().value = "written behind its back";
      expect(input.undo()).toBe(true);
      expect(input.getValue()).toBe("");
    });

    it("canUndo says whether undo has a change to take back", () => {
      expect(input.canUndo()).toBe(false);
      typeChars("abc");
      expect(input.canUndo()).toBe(true);
      input.undo();
      expect(input.canUndo()).toBe(false);
      input.getFieldElement().value = "written behind its back";
      expect(input.canUndo()).toBe(true);
    });

    // Review fix: starting an edit threw the draft away, so cancelling the
    // edit left an empty box.
    it("sets a draft aside for an edit and brings it back, undo history and all", () => {
      typeChars("hello world");
      input.setDraftAside("the message being edited");
      expect(input.getValue()).toBe("the message being edited");
      expect(input.undo()).toBe(false); // the edit can't undo into the draft

      input.restoreDraft();
      const f = input.getFieldElement();
      expect(input.getValue()).toBe("hello world");
      expect(f.selectionStart).toBe(11);
      input.undo();
      expect(input.getValue()).toBe("hello ");
    });

    it("restoreDraft with nothing set aside empties the box with a fresh history", () => {
      typeChars("abc");
      input.restoreDraft();
      expect(input.getValue()).toBe("");
      expect(input.undo()).toBe(false);
    });

    it("resetValue starts a fresh history", () => {
      typeChars("abc");
      input.resetValue("");
      expect(input.undo()).toBe(false);
      expect(input.getValue()).toBe("");
    });

    it("keeps each room's history across a room switch", () => {
      input.switchContext("!a", "");
      typeChars("draft in a");
      input.switchContext("!b", "");
      expect(input.getValue()).toBe("");
      expect(input.undo()).toBe(false);
      input.switchContext("!a", "draft in a");
      input.undo();
      expect(input.getValue()).toBe("draft in ");
    });

    it("drops a room's history if the draft it returns to is not the one it left", () => {
      input.switchContext("!a", "");
      typeChars("abc");
      input.switchContext("!b", "");
      input.switchContext("!a", "something else");
      expect(input.undo()).toBe(false);
      expect(input.getValue()).toBe("something else");
    });

    it("routes the platform's own undo (Edit menu, shake) into this history", () => {
      typeChars("abc");
      const evt = new InputEvent("beforeinput", { inputType: "historyUndo", bubbles: true, cancelable: true });
      input.getFieldElement().dispatchEvent(evt);
      expect(evt.defaultPrevented).toBe(true);
      expect(input.getValue()).toBe("");
    });

    it("reports every undo and redo, by whatever route, to onHistoryApplied", () => {
      const applied = vi.fn();
      input.onHistoryApplied(applied);
      typeChars("ab cd");
      input.undo();
      input.redo();
      input.getFieldElement().dispatchEvent(
        new InputEvent("beforeinput", { inputType: "historyUndo", bubbles: true, cancelable: true }),
      );
      expect(applied).toHaveBeenCalledTimes(3);
      // Nothing applied, nothing reported.
      input.undo();
      expect(input.undo()).toBe(false);
      expect(applied).toHaveBeenCalledTimes(4);
    });

    it("tells input listeners about an undo without recording it as a new change", () => {
      typeChars("abc");
      const seen: string[] = [];
      input.onInput((v) => seen.push(v));
      input.undo();
      expect(seen).toEqual([""]);
      expect(input.redo()).toBe(true);
      expect(input.getValue()).toBe("abc");
    });
  });

  // What an emoji picked from the picker does: it used to be appended to the
  // end of the draft wherever the caret was.
  describe("insertText", () => {
    it("inserts at the caret and leaves the caret after it", () => {
      input.setValue("hello world");
      const field = input.getFieldElement();
      field.setSelectionRange(5, 5);
      input.insertText("🎉");
      expect(input.getValue()).toBe("hello🎉 world");
      expect(field.selectionStart).toBe(5 + "🎉".length);
    });

    it("replaces a selection", () => {
      input.setValue("hello world");
      input.getFieldElement().setSelectionRange(6, 11);
      input.insertText(":blob: ");
      expect(input.getValue()).toBe("hello :blob: ");
    });

    it("tells input listeners the draft changed", () => {
      const seen: string[] = [];
      input.onInput((v) => seen.push(v));
      input.insertText("👍");
      expect(seen).toEqual(["👍"]);
    });

    it("inserts through the editing command where there is one, so Ctrl-Z undoes it", () => {
      const original = document.execCommand;
      const exec = vi.fn(() => true);
      document.execCommand = exec;
      try {
        input.insertText("🎉");
        expect(exec).toHaveBeenCalledWith("insertText", false, "🎉");
        expect(document.activeElement).toBe(input.getFieldElement());
      } finally {
        document.execCommand = original;
      }
    });
  });

  describe("command mode", () => {
    it("shows command placeholder in Command mode", () => {
      input.setMode(Mode.Command);

      const field = input.getElement().querySelector<HTMLInputElement>(".input-bar__field");
      expect(field?.placeholder).toBe("command…");
    });

    it("restores default placeholder when leaving command mode", () => {
      input.setMode(Mode.Command);
      input.setMode(Mode.Normal);

      const field = input.getElement().querySelector<HTMLInputElement>(".input-bar__field");
      expect(field?.placeholder).toBe("…");
    });
  });

  describe("onSubmit", () => {
    it("fires handler with current value on Enter", () => {
      const handler = vi.fn();
      input.onSubmit(handler);
      input.setValue("test message");

      const field = input.getElement().querySelector<HTMLInputElement>(".input-bar__field");
      field?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

      expect(handler).toHaveBeenCalledWith("test message");
    });

    it("does not fire on Shift+Enter", () => {
      const handler = vi.fn();
      input.onSubmit(handler);

      const field = input.getElement().querySelector<HTMLInputElement>(".input-bar__field");
      field?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true })
      );

      expect(handler).not.toHaveBeenCalled();
    });
  });

  describe("staged attachments", () => {
    // jsdom doesn't implement object URLs — stub so image thumbnails can render.
    beforeEach(() => {
      vi.stubGlobal("URL", {
        ...URL,
        createObjectURL: vi.fn(() => "blob:mock"),
        revokeObjectURL: vi.fn(),
      });
      attached = [];
      // Stand-in for the app's `attachFiles`: record what the composer handed
      // over, and stage every file the way the app does.
      input.onAttachFiles((files) => {
        attached.push(files);
        for (const f of files) input.stageAttachment(f, f.name || null);
      });
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    let attached: File[][] = [];
    const blob = () => new Blob(["x"], { type: "image/png" });
    const field = () => input.getElement().querySelector<HTMLTextAreaElement>(".input-bar__field");

    const tray = () => input.getElement().querySelector<HTMLElement>(".attach-tray");
    const items = () => [...input.getElement().querySelectorAll<HTMLElement>(".attach-tray__item")];
    const pdf = () => new File(["%PDF-1.4"], "notes.pdf", { type: "application/pdf" });
    const mp4 = () => new File(["v"], "clip.mp4", { type: "video/mp4" });

    it("shows the tray and reports what is staged", () => {
      expect(input.hasStagedAttachments()).toBe(false);
      expect(tray()?.style.display).toBe("none");
      input.stageAttachment(blob());

      expect(input.hasStagedAttachments()).toBe(true);
      expect(tray()?.style.display).not.toBe("none");
    });

    it("stages every kind of file, in the order added", () => {
      input.stageAttachment(blob(), "cat.png");
      input.stageAttachment(pdf(), "notes.pdf");
      input.stageAttachment(mp4(), "clip.mp4");

      expect(input.stagedAttachments().map((a) => [a.filename, a.kind])).toEqual([
        ["cat.png", "image"],
        ["notes.pdf", "file"],
        ["clip.mp4", "video"],
      ]);
      const [img, file, video] = items();
      expect(img.querySelector("img.attach-tray__thumb")).not.toBeNull();
      // Non-images are a chip: glyph, name, human size.
      expect(file.querySelector(".attach-tray__name")?.textContent).toBe("notes.pdf");
      expect(file.querySelector(".attach-tray__size")?.textContent).toBe("8 B");
      expect(video.classList.contains("attach-tray__item--video")).toBe(true);
    });

    it("labels one attachment by name and a batch by count", () => {
      const label = () => input.getElement().querySelector(".attach-tray__label")?.textContent;
      input.stageAttachment(blob(), "cat.png");
      expect(label()).toContain("cat.png");
      input.stageAttachment(pdf(), "notes.pdf");
      expect(label()).toContain("2 attachments");
    });

    it("switches the placeholder to a caption hint while anything is staged", () => {
      input.setMode(Mode.Insert);
      input.stageAttachment(pdf(), "notes.pdf");
      expect(field()?.placeholder).toBe("Add a caption…");

      // Re-entering Insert must keep the hint.
      input.setMode(Mode.Insert);
      expect(field()?.placeholder).toBe("Add a caption…");
    });

    it("takeStagedAttachments hands back everything in order and empties the tray", () => {
      const b = blob();
      const f = pdf();
      input.stageAttachment(b, "cat.png");
      input.stageAttachment(f, "notes.pdf");

      const taken = input.takeStagedAttachments();
      expect(taken.map((a) => a.file)).toEqual([b, f]);
      expect(input.hasStagedAttachments()).toBe(false);
      expect(tray()?.style.display).toBe("none");
      expect(items()).toHaveLength(0);
      expect(field()?.placeholder).toBe("…");
      expect(input.takeStagedAttachments()).toEqual([]);
    });

    it("keeps filename null for a pasted image with no name", () => {
      input.stageAttachment(blob());
      expect(input.takeStagedAttachments()[0].filename).toBeNull();
    });

    it("the × on an item removes only that item", () => {
      input.stageAttachment(blob(), "cat.png");
      input.stageAttachment(pdf(), "notes.pdf");
      input.stageAttachment(mp4(), "clip.mp4");

      items()[1].querySelector<HTMLButtonElement>(".attach-tray__remove")!.click();

      expect(input.stagedAttachments().map((a) => a.filename)).toEqual(["cat.png", "clip.mp4"]);
      expect(items()).toHaveLength(2);
    });

    it("removing the last item hides the tray", () => {
      const a = input.stageAttachment(pdf(), "notes.pdf");
      expect(input.removeStagedAttachment(a.id)).toBe(true);
      expect(input.removeStagedAttachment(a.id)).toBe(false);
      expect(tray()?.style.display).toBe("none");
    });

    it("discardStagedAttachments clears the whole tray and reports whether it did anything", () => {
      expect(input.discardStagedAttachments()).toBe(false);

      input.stageAttachment(blob());
      input.stageAttachment(pdf());
      expect(input.discardStagedAttachments()).toBe(true);
      expect(input.hasStagedAttachments()).toBe(false);
      expect(tray()?.style.display).toBe("none");
    });

    it("puts restored attachments back ahead of anything staged since", () => {
      const first = input.stageAttachment(pdf(), "first.pdf");
      const taken = input.takeStagedAttachments();
      expect(taken).toEqual([first]);
      input.stageAttachment(mp4(), "later.mp4");

      input.restoreStagedAttachments(taken);
      expect(input.stagedAttachments().map((a) => a.filename)).toEqual(["first.pdf", "later.mp4"]);
      expect(items().map((el) => el.querySelector(".attach-tray__name")?.textContent)).toEqual([
        "first.pdf",
        "later.mp4",
      ]);
    });

    it("revokes an image thumbnail's object URL when the item goes", () => {
      const a = input.stageAttachment(blob(), "cat.png");
      input.removeStagedAttachment(a.id);
      expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:mock");
    });

    it("a paste event with an image in clipboard items stages it", () => {
      // jsdom lacks a usable DataTransfer/ClipboardEvent, so stub clipboardData.
      const evt = new Event("paste", { bubbles: true }) as unknown as ClipboardEvent;
      Object.defineProperty(evt, "clipboardData", {
        value: {
          items: [{ type: "image/png", getAsFile: () => blob() }],
          files: [],
        },
      });
      field()?.dispatchEvent(evt);

      expect(input.hasStagedAttachments()).toBe(true);
    });

    // #83: every branch filtered on `image/`, so a PDF fell through to the
    // browser's default text paste and vanished — even though the attach button
    // beside it has sent those as m.file all along.
    it("hands a pasted non-image file to the attach handler", () => {
      const pdf = new File(["%PDF"], "notes.pdf", { type: "application/pdf" });

      const evt = new Event("paste", { bubbles: true, cancelable: true }) as unknown as ClipboardEvent;
      Object.defineProperty(evt, "clipboardData", {
        value: { items: [{ type: "application/pdf", getAsFile: () => pdf }], files: [] },
      });
      field()?.dispatchEvent(evt);

      expect(attached).toHaveLength(1);
      expect(attached[0].map((f) => f.name)).toEqual(["notes.pdf"]);
      expect(evt.defaultPrevented).toBe(true);
    });

    // Copying several files in a file manager puts all of them on the
    // clipboard; the handler used to return after the first.
    it("hands over every file on the clipboard, not just the first", () => {
      const a = new File(["a"], "a.txt", { type: "text/plain" });
      const b = new File(["b"], "b.zip", { type: "application/zip" });
      const evt = new Event("paste", { bubbles: true }) as unknown as ClipboardEvent;
      Object.defineProperty(evt, "clipboardData", {
        value: {
          items: [
            { type: "text/plain", getAsFile: () => a },
            { type: "text/plain", getAsFile: () => null }, // a string flavour
            { type: "application/zip", getAsFile: () => b },
          ],
          files: [],
        },
      });
      field()?.dispatchEvent(evt);

      expect(attached[0].map((f) => f.name)).toEqual(["a.txt", "b.zip"]);
    });

    it("falls back to clipboardData.files when items carry none", () => {
      const a = new File(["a"], "a.txt", { type: "text/plain" });
      const evt = new Event("paste", { bubbles: true }) as unknown as ClipboardEvent;
      Object.defineProperty(evt, "clipboardData", { value: { items: [], files: [a] } });
      field()?.dispatchEvent(evt);

      expect(attached[0]).toEqual([a]);
    });

    // An engine that hands back an untyped File for an image clipboard target
    // would otherwise send the picture as a nameless `m.file`.
    it("keeps the clipboard item's image type when the file has none", () => {
      const untyped = new File(["x"], "", { type: "" });
      const evt = new Event("paste", { bubbles: true }) as unknown as ClipboardEvent;
      Object.defineProperty(evt, "clipboardData", {
        value: { items: [{ type: "image/bmp", getAsFile: () => untyped }], files: [] },
      });
      field()?.dispatchEvent(evt);

      expect(attached[0][0].type).toBe("image/bmp");
      expect(input.hasStagedAttachments()).toBe(true);
    });

    it("keeps a pasted image file's own name instead of inventing one", () => {
      const png = new File(["x"], "screenshot.png", { type: "image/png" });
      const evt = new Event("paste", { bubbles: true }) as unknown as ClipboardEvent;
      Object.defineProperty(evt, "clipboardData", {
        value: { items: [{ type: "image/png", getAsFile: () => png }], files: [] },
      });
      field()?.dispatchEvent(evt);

      expect(input.takeStagedAttachments()[0]?.filename).toBe("screenshot.png");
    });

    // The async clipboard fallback (Linux/WebKitGTK) cannot call
    // `preventDefault()` — whether there is an image to paste is not known
    // until the read resolves. So the clipboard's *text* flavour gets typed
    // into the composer at the same moment the image stages, and has to be
    // taken back out.
    describe("async clipboard fallback", () => {
      /** Drive a paste with no synchronous file, holding the clipboard read open. */
      function pasteWithClipboardImage() {
        let resolveRead!: (items: unknown[]) => void;
        const read = vi.fn(() => new Promise((res) => { resolveRead = res as typeof resolveRead; }));
        Object.defineProperty(navigator, "clipboard", {
          value: { read },
          configurable: true,
        });

        const evt = new Event("paste", { bubbles: true }) as unknown as ClipboardEvent;
        Object.defineProperty(evt, "clipboardData", { value: { items: [], files: [] } });
        field()?.dispatchEvent(evt);

        const deliverImage = async () => {
          resolveRead([
            {
              types: ["image/png"],
              getType: async () => new Blob(["x"], { type: "image/png" }),
            },
          ]);
          // The read, then getType, then the staging — three hops.
          await new Promise((r) => setTimeout(r, 0));
          await new Promise((r) => setTimeout(r, 0));
        };
        return { deliverImage };
      }

      /** Let the post-paste snapshot (a `setTimeout(…, 0)`) land. */
      const settle = () => new Promise((r) => setTimeout(r, 0));

      it("removes the text the default paste inserted once an image arrives", async () => {
        const f = field()!;
        f.value = "hello";
        f.selectionStart = f.selectionEnd = 5;

        const { deliverImage } = pasteWithClipboardImage();
        f.value = "hello https://example.org/img.png"; // the default paste
        await settle();
        await deliverImage();

        expect(f.value).toBe("hello");
        expect(input.hasStagedAttachments()).toBe(true);
      });

      // The stand-in text came and went in one gesture; undo must not resurrect it.
      it("leaves no undo step behind for the stand-in text it removed", async () => {
        const f = field()!;
        f.value = "hello";
        f.selectionStart = f.selectionEnd = 5;

        const { deliverImage } = pasteWithClipboardImage();
        f.value = "hello https://example.org/img.png";
        await settle();
        await deliverImage();

        input.undo();
        expect(f.value).toBe("");
        input.redo();
        expect(f.value).toBe("hello");
      });

      // `clipboard.read()` can sit behind a permission prompt, so the window is
      // not always a microtask. Restoring a stale snapshot wholesale would take
      // the user's sentence with it.
      it("leaves the field alone if the user typed while the read was pending", async () => {
        const f = field()!;
        f.value = "hello";

        const { deliverImage } = pasteWithClipboardImage();
        f.value = "hello https://example.org/img.png";
        await settle();
        f.value = "hello https://example.org/img.png and more"; // user kept typing
        await deliverImage();

        expect(f.value).toBe("hello https://example.org/img.png and more");
        // The image still stages — only the undo stands down.
        expect(input.hasStagedAttachments()).toBe(true);
      });

      // An image on the clipboard does not make the text beside it a stand-in
      // for the image. A rich selection copied out of a browser or a spreadsheet
      // carries text/plain *and* image/png, and the undo used to fire on the
      // image alone — deleting a paste the user had asked for.
      it("keeps pasted prose that merely shares the clipboard with an image", async () => {
        const f = field()!;
        f.value = "";

        const { deliverImage } = pasteWithClipboardImage();
        f.value = "Q1 revenue was up 12%";
        await settle();
        await deliverImage();

        expect(f.value).toBe("Q1 revenue was up 12%");
        // The image still stages — only the undo stands down.
        expect(input.hasStagedAttachments()).toBe(true);
      });

      it("keeps a pasted single word", async () => {
        const f = field()!;
        f.value = "";

        const { deliverImage } = pasteWithClipboardImage();
        f.value = "changelog";
        await settle();
        await deliverImage();

        expect(f.value).toBe("changelog");
      });

      it("removes a pasted file path, which is a stand-in like a URL", async () => {
        const f = field()!;
        f.value = "";

        const { deliverImage } = pasteWithClipboardImage();
        f.value = "/home/u/Pictures/shot.png";
        await settle();
        await deliverImage();

        expect(f.value).toBe("");
        expect(input.hasStagedAttachments()).toBe(true);
      });

      it("disturbs nothing when the paste inserted no text", async () => {
        const f = field()!;
        f.value = "hello";

        const { deliverImage } = pasteWithClipboardImage();
        await settle();
        await deliverImage();

        expect(f.value).toBe("hello");
        expect(input.hasStagedAttachments()).toBe(true);
      });
    });

    // A file-manager copy (Dolphin, Nautilus) reaches WebKitGTK only as text —
    // the files' URIs or paths — which the page cannot open. The backend reads
    // the list off the OS clipboard instead.
    describe("files copied in a file manager", () => {
      const copiedPng = () => new File(["x"], "shot.png", { type: "image/png" });
      const copiedPdf = () => new File(["%PDF"], "doc.pdf", { type: "application/pdf" });
      const flush = async () => {
        for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 0));
      };

      function paste(data: Record<string, string>) {
        const evt = new Event("paste", { bubbles: true, cancelable: true }) as unknown as ClipboardEvent;
        Object.defineProperty(evt, "clipboardData", {
          value: { items: [], files: [], getData: (t: string) => data[t] ?? "" },
        });
        field()!.dispatchEvent(evt);
        return evt;
      }

      beforeEach(() => {
        // No async image path in these: the file list is the whole story.
        Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
      });

      it("intercepts a file:// URI list and attaches what the backend read", async () => {
        const reader = vi.fn(async () => ({ files: [copiedPng(), copiedPdf()], listed: true }));
        input.setClipboardFileReader(reader);

        const evt = paste({
          "text/plain": "file:///home/u/shot.png\nfile:///home/u/doc.pdf",
          "text/uri-list": "file:///home/u/shot.png\r\nfile:///home/u/doc.pdf\r\n",
        });
        expect(evt.defaultPrevented).toBe(true);
        await flush();

        expect(reader).toHaveBeenCalledTimes(1);
        expect(attached[0].map((f) => f.name)).toEqual(["shot.png", "doc.pdf"]);
        expect(field()!.value).toBe("");
      });

      it("intercepts on the text flavour alone when there is no uri-list", async () => {
        input.setClipboardFileReader(async () => ({ files: [copiedPdf()], listed: true }));
        const evt = paste({ "text/plain": "file:///home/u/doc.pdf" });
        expect(evt.defaultPrevented).toBe(true);
        await flush();
        expect(attached[0].map((f) => f.name)).toEqual(["doc.pdf"]);
      });

      it("pastes the URI text after all when the OS clipboard holds no file list", async () => {
        input.setClipboardFileReader(async () => ({ files: [], listed: false }));
        const f = field()!;
        f.value = "see ";
        f.selectionStart = f.selectionEnd = 4;

        paste({ "text/plain": "file:///tmp/x.log" });
        await flush();

        expect(attached).toHaveLength(0);
        expect(f.value).toBe("see file:///tmp/x.log");
      });

      it("pastes nothing when the list held only things that can't attach", async () => {
        // The reader has already reported the folder; the URI is not a message.
        input.setClipboardFileReader(async () => ({ files: [], listed: true }));
        paste({ "text/plain": "file:///home/u/Pictures" });
        await flush();

        expect(attached).toHaveLength(0);
        expect(field()!.value).toBe("");
      });

      it("leaves an ordinary text paste alone and never asks the backend", async () => {
        const reader = vi.fn(async () => ({ files: [], listed: false }));
        input.setClipboardFileReader(reader);
        const evt = paste({ "text/plain": "hello there", "text/uri-list": "" });
        await flush();

        expect(evt.defaultPrevented).toBe(false);
        expect(reader).not.toHaveBeenCalled();
      });

      it("does not treat a copied web link as a file list", async () => {
        const reader = vi.fn(async () => ({ files: [], listed: false }));
        input.setClipboardFileReader(reader);
        const evt = paste({ "text/plain": "https://e.com/a.png", "text/uri-list": "https://e.com/a.png" });
        await flush();

        expect(evt.defaultPrevented).toBe(false);
        expect(reader).not.toHaveBeenCalled();
      });

      // Nautilus offers the list's plain text as bare paths. Those are also
      // what a user copies out of a terminal, so the paste goes ahead and is
      // only taken back out if the clipboard really held files.
      it("takes pasted paths back out when they were a file-manager copy", async () => {
        input.setClipboardFileReader(async () => ({ files: [copiedPng()], listed: true }));
        const f = field()!;
        f.value = "";

        const evt = paste({ "text/plain": "/home/u/My Pictures/shot.png" });
        expect(evt.defaultPrevented).toBe(false);
        f.value = "/home/u/My Pictures/shot.png"; // the default paste
        await flush();

        expect(attached[0].map((x) => x.name)).toEqual(["shot.png"]);
        expect(f.value).toBe("");
      });

      it("keeps pasted paths that were only text", async () => {
        input.setClipboardFileReader(async () => ({ files: [], listed: false }));
        const f = field()!;
        paste({ "text/plain": "/etc/hosts" });
        f.value = "/etc/hosts";
        await flush();

        expect(attached).toHaveLength(0);
        expect(f.value).toBe("/etc/hosts");
      });

      it("asks the backend when the engine exposed nothing at all", async () => {
        const reader = vi.fn(async () => ({ files: [copiedPdf()], listed: true }));
        input.setClipboardFileReader(reader);
        paste({});
        await flush();

        expect(reader).toHaveBeenCalledTimes(1);
        expect(attached[0].map((x) => x.name)).toEqual(["doc.pdf"]);
      });

      it("pastes the text when the backend read fails", async () => {
        input.setClipboardFileReader(async () => { throw new Error("no clipboard"); });
        paste({ "text/plain": "file:///tmp/a.txt" });
        await flush();
        expect(field()!.value).toBe("file:///tmp/a.txt");
      });

      describe("with an image only the async Clipboard API can see", () => {
        const clipboardImage = [
          { types: ["image/png"], getType: async () => new Blob(["x"], { type: "image/png" }) },
        ];

        // WebKit allows `clipboard.read()` only while the paste event is being
        // dispatched. Waiting for the backend first got every read refused, so
        // a pasted screenshot attached nothing.
        it("reads the clipboard inside the paste event, before the backend answers", async () => {
          let answer!: (v: { files: File[]; listed: boolean }) => void;
          input.setClipboardFileReader(() => new Promise((res) => { answer = res; }));
          const read = vi.fn(async () => clipboardImage);
          Object.defineProperty(navigator, "clipboard", { value: { read }, configurable: true });

          paste({});
          expect(read).toHaveBeenCalledTimes(1);

          answer({ files: [], listed: false });
          await flush();
          expect(attached).toHaveLength(1);
          expect(attached[0][0].type).toBe("image/png");
        });

        it("still prefers the files a file manager copied", async () => {
          input.setClipboardFileReader(async () => ({ files: [copiedPdf()], listed: true }));
          Object.defineProperty(navigator, "clipboard", {
            value: { read: async () => clipboardImage },
            configurable: true,
          });

          paste({});
          await flush();
          expect(attached).toHaveLength(1);
          expect(attached[0].map((x) => x.name)).toEqual(["doc.pdf"]);
        });
      });
    });

    it("isFileUriList / looksLikeFileListText", () => {
      expect(isFileUriList("file:///a\r\nfile:///b\r\n")).toBe(true);
      expect(isFileUriList("# comment\nfile:///a")).toBe(true);
      expect(isFileUriList("file:///a\nhttps://e.com")).toBe(false);
      expect(isFileUriList("")).toBe(false);
      expect(looksLikeFileListText("/home/u/a b.png\n/home/u/c.png")).toBe(true);
      expect(looksLikeFileListText("hello /home")).toBe(false);
    });

    it("the tray's Send button routes through the send-click handler", () => {
      const onSend = vi.fn();
      input.onSendClick(onSend);
      input.stageAttachment(blob());

      const sendBtn = input.getElement().querySelector<HTMLButtonElement>(".attach-tray__btn--send");
      sendBtn?.click();
      expect(onSend).toHaveBeenCalledTimes(1);
    });

    it("the tray's Cancel button clears everything without sending", () => {
      const onSend = vi.fn();
      input.onSendClick(onSend);
      input.stageAttachment(blob());
      input.stageAttachment(pdf());

      const cancelBtn = input.getElement().querySelector<HTMLButtonElement>(".attach-tray__btn--cancel");
      cancelBtn?.click();
      expect(onSend).not.toHaveBeenCalled();
      expect(input.hasStagedAttachments()).toBe(false);
    });
  });

  // The mobile compose row is centered by styling `.input-bar__action-btn` into a
  // uniform box (#33), so every control in the cluster has to carry that class —
  // a new button added without it would sit off the shared center line.
  describe("compose-row action buttons", () => {
    function actionButtons(): HTMLButtonElement[] {
      return Array.from(
        input.getElement().querySelectorAll<HTMLButtonElement>(
          ".input-bar__actions .input-bar__action-btn",
        ),
      );
    }

    it("styles every control in the cluster as an action button", () => {
      expect(actionButtons().map((b) => b.getAttribute("aria-label"))).toEqual([
        "Open emoji picker",
        "Open GIF picker",
        "Attach file",
        "Send message",
      ]);
    });

    it("toggles the send button by display alone, leaving the styling class in place", () => {
      // setSendButtonVisible clears the inline display rather than setting one,
      // so the button falls back to the stylesheet's (flex, on mobile) box.
      const send = input.getElement().querySelector<HTMLButtonElement>(".input-bar__send-btn")!;
      expect(send.style.display).toBe("none");

      input.setSendButtonVisible(true);
      expect(send.style.display).toBe("");
      expect(send.classList.contains("input-bar__action-btn")).toBe(true);
    });
  });

  describe("hidden mode indicator", () => {
    function modeEl(): HTMLElement {
      return input.getElement().querySelector<HTMLElement>(".input-bar__mode")!;
    }

    // The indicator carries the compose row's touch-action guard on mobile, where
    // vim is always off (#33). `visibility: hidden` drops an element out of hit
    // testing, so mobile hides it by paint instead (base.css) — which it can only
    // do if the state is a class. An inline style would beat that rule and leave
    // the row's whole left edge handing drags to the viewport pan again.
    it("hides via a class, never an inline visibility, so the stylesheet can override it", () => {
      input.setVimMode(false);
      expect(modeEl().classList.contains("input-bar__mode--hidden")).toBe(true);
      expect(modeEl().style.visibility).toBe("");

      // setMode re-asserts the hidden state while vim is off — same mechanism.
      input.setMode(Mode.Normal);
      expect(modeEl().classList.contains("input-bar__mode--hidden")).toBe(true);
      expect(modeEl().style.visibility).toBe("");
    });

    it("keeps the hidden indicator out of the a11y tree", () => {
      input.setVimMode(false);
      expect(modeEl().getAttribute("aria-hidden")).toBe("true");

      input.setVimMode(true);
      expect(modeEl().classList.contains("input-bar__mode--hidden")).toBe(false);
      expect(modeEl().hasAttribute("aria-hidden")).toBe(false);
    });

    it("marks the bar --no-vim in lockstep, since the mobile geometry keys off it", () => {
      const bar = input.getElement().querySelector(".input-bar")!;

      input.setVimMode(false);
      expect(bar.classList.contains("input-bar--no-vim")).toBe(true);

      input.setVimMode(true);
      expect(bar.classList.contains("input-bar--no-vim")).toBe(false);
    });
  });

  describe("attachment progress (#63)", () => {
    const region = () => input.getElement().querySelector<HTMLElement>(".attach-progress")!;
    const rowCount = () => region().querySelectorAll(".attach-progress__row").length;

    it("mounts a hidden progress region above the compose bar", () => {
      expect(region()).not.toBeNull();
      expect(region().style.display).toBe("none");
      expect(rowCount()).toBe(0);
      // Ahead of the attachment tray and the bar itself, so the composer reads
      // top-down in the order things happened.
      const children = [...input.getElement().children];
      expect(children.indexOf(region())).toBeLessThan(
        children.indexOf(input.getElement().querySelector(".attach-tray")!),
      );
    });

    it("shows a named row while an attachment is in flight", () => {
      input.startAttachmentProgress("cat.png");

      expect(region().style.display).not.toBe("none");
      expect(rowCount()).toBe(1);
      expect(region().querySelector(".attach-progress__name")?.textContent).toBe("cat.png");
    });

    it("clears the region once the attachment finishes", () => {
      vi.useFakeTimers();
      try {
        const row = input.startAttachmentProgress("cat.png");
        row.succeed();
        vi.advanceTimersByTime(2000);

        expect(rowCount()).toBe(0);
        expect(region().style.display).toBe("none");
      } finally {
        vi.useRealTimers();
      }
    });
  });

  // The context menu's formatting chips render lit when the marker is already
  // applied and strip it on the next press, so wrapping has to be a toggle and
  // the "is it applied?" test has to work from either side of the selection.
  describe("formatting toggles", () => {
    const field = (): HTMLTextAreaElement =>
      input.getElement().querySelector<HTMLTextAreaElement>(".input-bar__field")!;

    const select = (text: string, start: number, end: number): void => {
      input.setValue(text);
      field().setSelectionRange(start, end);
    };

    it("wraps a selection that isn't wrapped yet", () => {
      select("the branch is green", 4, 10);
      input.toggleWrap("**");

      expect(input.getValue()).toBe("the **branch** is green");
      expect(input.getSelectedText()).toBe("branch");
    });

    it("unwraps when the markers surround the selection", () => {
      select("the **branch** is green", 6, 12);
      expect(input.isSelectionWrapped("**")).toBe(true);

      input.toggleWrap("**");
      expect(input.getValue()).toBe("the branch is green");
      expect(input.getSelectedText()).toBe("branch");
    });

    it("unwraps when the markers sit inside the selection", () => {
      select("the **branch** is green", 4, 14);
      expect(input.isSelectionWrapped("**")).toBe(true);

      input.toggleWrap("**");
      expect(input.getValue()).toBe("the branch is green");
    });

    // `*` doubled is bold, so italic counts the run of `*` around the text.
    describe("italic beside bold", () => {
      const italic = { parity: true };

      it("adds italic to bold text instead of stripping the bold", () => {
        select("the **branch** is", 6, 12);
        expect(input.isSelectionWrapped("*", "*", italic)).toBe(false);
        input.toggleWrap("*", "*", italic);
        expect(input.getValue()).toBe("the ***branch*** is");
        expect(input.getSelectedText()).toBe("branch");
      });

      it("takes italic off bold-italic text and leaves it bold", () => {
        select("the ***branch*** is", 7, 13);
        expect(input.isSelectionWrapped("*", "*", italic)).toBe(true);
        input.toggleWrap("*", "*", italic);
        expect(input.getValue()).toBe("the **branch** is");
        expect(input.getSelectedText()).toBe("branch");
      });

      it("counts markers inside the selection the same way", () => {
        select("**branch**", 0, 10);
        expect(input.isSelectionWrapped("*", "*", italic)).toBe(false);
        input.toggleWrap("*", "*", italic);
        expect(input.getValue()).toBe("***branch***");

        select("*branch*", 0, 8);
        expect(input.isSelectionWrapped("*", "*", italic)).toBe(true);
        input.toggleWrap("*", "*", italic);
        expect(input.getValue()).toBe("branch");
      });

      it("still toggles plain italic", () => {
        select("an *aside* here", 4, 9);
        expect(input.isSelectionWrapped("*", "*", italic)).toBe(true);
        input.toggleWrap("*", "*", italic);
        expect(input.getValue()).toBe("an aside here");
      });

      it("leaves bold's own toggle unchanged on bold-italic text", () => {
        select("***branch***", 3, 9);
        input.toggleWrap("**");
        expect(input.getValue()).toBe("*branch*");
      });
    });

    it("reports the caret-adjacent markers, not just the selected ones", () => {
      select("a ||spoiler|| b", 4, 11);
      expect(input.isSelectionWrapped("||")).toBe(true);
      expect(input.isSelectionWrapped("~~")).toBe(false);
    });

    it("inserts an empty pair when nothing is selected", () => {
      select("hi", 2, 2);
      input.toggleWrap("`");

      expect(input.getValue()).toBe("hi``");
    });

    it("replaceSelection drops text at the caret", () => {
      select("ab", 1, 1);
      input.replaceSelection("@");

      expect(input.getValue()).toBe("a@b");
      expect(input.getSelectionRange()).toEqual({ start: 2, end: 2 });
    });

    // The compose menu's Undo / Redo rows: a toggle is one step of the draft's
    // history (#117), whichever way it went.
    it("steps back and forward over a formatting toggle", () => {
      select("branch", 0, 6);
      input.toggleWrap("**");
      expect(input.getValue()).toBe("**branch**");

      expect(input.canUndo()).toBe(true);
      expect(input.undo()).toBe(true);
      expect(input.getValue()).toBe("branch");

      expect(input.canRedo()).toBe(true);
      expect(input.redo()).toBe(true);
      expect(input.getValue()).toBe("**branch**");
      expect(input.canRedo()).toBe(false);
    });
  });

  describe("right-click", () => {
    const field = (): HTMLTextAreaElement =>
      input.getElement().querySelector<HTMLTextAreaElement>(".input-bar__field")!;

    it("fires the handler with the pointer position and suppresses the native menu", () => {
      const onMenu = vi.fn();
      input.onContextMenu(onMenu);

      const evt = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 12, clientY: 34 });
      field().dispatchEvent(evt);

      expect(onMenu).toHaveBeenCalledWith(12, 34);
      expect(evt.defaultPrevented).toBe(true);
    });

    it("leaves the native menu alone when no handler is registered", () => {
      const evt = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
      field().dispatchEvent(evt);

      expect(evt.defaultPrevented).toBe(false);
    });
  });

  // The context menu cannot synthesise a `paste` event, so its Paste row reads
  // the clipboard itself — and must prefer what Ctrl+V would have preferred.
  describe("pasteFromClipboard", () => {
    const field = (): HTMLTextAreaElement =>
      input.getElement().querySelector<HTMLTextAreaElement>(".input-bar__field")!;

    const stubClipboard = (value: unknown): void => {
      Object.defineProperty(navigator, "clipboard", { value, configurable: true });
    };

    it("attaches files a file manager copied before looking at anything else", async () => {
      const onAttach = vi.fn();
      input.onAttachFiles(onAttach);
      const pdf = new File(["%PDF"], "notes.pdf", { type: "application/pdf" });
      input.setClipboardFileReader(async () => ({ files: [pdf], listed: true }));
      stubClipboard({ readText: async () => "file:///home/ada/notes.pdf" });

      await input.pasteFromClipboard();

      expect(onAttach).toHaveBeenCalledWith([pdf]);
      expect(input.getValue()).toBe("");
    });

    // WebKit allows a clipboard read only while the click that asked for it is
    // still the gesture in progress. Waiting for the backend first got both
    // reads refused, so the row pasted nothing.
    it("reads the clipboard before waiting on the backend", () => {
      input.setClipboardFileReader(() => new Promise(() => {}));
      const read = vi.fn(async () => []);
      const readText = vi.fn(async () => "");
      stubClipboard({ read, readText });

      void input.pasteFromClipboard();

      expect(read).toHaveBeenCalledTimes(1);
      expect(readText).toHaveBeenCalledTimes(1);
    });

    it("attaches clipboard images", async () => {
      const onAttach = vi.fn();
      input.onAttachFiles(onAttach);
      stubClipboard({
        read: async () => [{ types: ["image/png"], getType: async () => new Blob(["x"], { type: "image/png" }) }],
        readText: async () => "",
      });

      await input.pasteFromClipboard();

      expect(onAttach).toHaveBeenCalledTimes(1);
      expect(onAttach.mock.calls[0][0][0].type).toBe("image/png");
    });

    it("falls back to text, inserted at the caret", async () => {
      stubClipboard({ read: async () => [], readText: async () => "sync " });
      input.setValue("sliding branch");
      field().setSelectionRange(8, 8);

      await input.pasteFromClipboard();

      expect(input.getValue()).toBe("sliding sync branch");
    });
  });
});
