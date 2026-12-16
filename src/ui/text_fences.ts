// Fenced code that arrived as text: the code block it is drawn as, and the
// repair that finds such fences in a `formatted_body` and swaps blocks in.
// message_body.ts calls both; the fence rules themselves are app/markdown.ts's.

import { plainFences, SHORTCODE_ALT_RE } from "../app/markdown.js";
import { MAX_BLOCKS_PER_BODY } from "./code_highlight.js";

/**
 * Elements whose edges break a line the way a <br> does. A fence line inside
 * one isn't beside a <br>, but it still starts a line of its own.
 */
const BLOCK_TAGS = new Set([
  "BLOCKQUOTE", "DETAILS", "DIV", "H1", "H2", "H3", "H4", "H5", "H6", "HR",
  "LI", "OL", "P", "PRE", "SUMMARY", "TABLE", "TR", "UL",
]);

/**
 * A rendered body's text as one string, with where each character came from:
 * a position in a text node, a <br> or <img> (a "\n" or U+FFFC), or `null` for
 * what no node holds and nothing can delete: the line break at a block
 * element's edge, and the `>` that starts each line of a quote, as it does in
 * the plain body.
 */
interface FlatText {
  text: string;
  at: Array<Spot | null>;
  /** The markdown the HTML's formatting stands for, by the index it goes in before (see sourceOf). */
  marks: Map<number, string>;
}

/** A character of a FlatText: one in a text node, or a <br> or <img>. */
type Spot = { node: Text; offset: number } | Element;

/**
 * How deep a body's elements may nest for its fences to be repaired. Each
 * block is lifted out level by level, so a crafted body 500 deep with 64
 * fences took most of a second; a reply quoting a list item's bold spoiler is
 * still under ten.
 */
const MAX_REPAIR_DEPTH = 32;

/** The marker Quark's formatter turns into each inline element, at both its ends. */
const MARKERS: Record<string, string> = {
  B: "**", STRONG: "**", I: "*", EM: "*", U: "__", S: "~~", DEL: "~~", CODE: "`",
};

/** The markdown `el` stands for, before and after its content; none for an element that has none. */
function markersOf(el: Element): [string, string] {
  if (el.tagName === "A") {
    const href = el.getAttribute("href") ?? "";
    // A bare URL some client linkified was typed as it reads.
    const bare = (url: string): string => url.replace(/^(?:https?:\/\/|mailto:)/, "").replace(/\/$/, "");
    return bare(href) === bare(el.textContent ?? "") ? ["", ""] : ["[", `](${href})`];
  }
  const marker = el.hasAttribute("data-mx-spoiler") ? "||" : (MARKERS[el.tagName] ?? "");
  return [marker, marker];
}

/** `root`'s FlatText, or null when it nests deeper than MAX_REPAIR_DEPTH. */
function flatten(root: Element): FlatText | null {
  const chars: string[] = [];
  const at: FlatText["at"] = [];
  const marks: FlatText["marks"] = new Map();
  const mark = (markdown: string): void => {
    if (markdown) marks.set(chars.length, (marks.get(chars.length) ?? "") + markdown);
  };
  let quotes = 0;
  const push = (ch: string, spot: Spot | null): void => {
    if (quotes > 0 && ch !== "\n" && (chars.length === 0 || chars[chars.length - 1] === "\n")) {
      chars.push(">");
      at.push(null);
    }
    chars.push(ch);
    at.push(spot);
  };
  const walk = (parent: Node, depth: number): boolean => {
    if (depth > MAX_REPAIR_DEPTH) return false;
    for (const child of parent.childNodes) {
      if (child instanceof Text) {
        for (let i = 0; i < child.data.length; i++) push(child.data[i], { node: child, offset: i });
      } else if (child instanceof Element) {
        if (child.tagName === "BR" || child.tagName === "IMG") {
          // Only a shortcode the formatter could have made: any other alt is
          // text the sender's HTML hides behind an image.
          if (child.tagName === "IMG") mark(SHORTCODE_ALT_RE.exec(child.getAttribute("alt") ?? "")?.[0] ?? "\uFFFC");
          push(child.tagName === "BR" ? "\n" : "\uFFFC", child);
          continue;
        }
        const block = BLOCK_TAGS.has(child.tagName);
        const quote = child.tagName === "BLOCKQUOTE";
        const [opening, closing] = markersOf(child);
        if (block) push("\n", null);
        if (quote) quotes++;
        mark(opening);
        if (!walk(child, depth + 1)) return false;
        mark(closing);
        if (quote) quotes--;
        if (block) push("\n", null);
      }
    }
    return true;
  };
  return walk(root, 0) ? { text: chars.join(""), at, marks } : null;
}

/**
 * The text from `from` to `to` with its formatting written back as the markdown
 * it came from: `<u>init</u>` as `__init__`, a custom emoji as its
 * `:shortcode:`. For code a formatter mangled, that is the code as typed.
 */
function sourceOf(flat: FlatText, from: number, to: number): string {
  let source = "";
  for (let i = from; i <= to; i++) {
    source += flat.marks.get(i) ?? "";
    const spot = flat.at[i];
    if (i < to && !(spot instanceof Element && spot.tagName === "IMG")) source += flat.text[i];
  }
  return source;
}

/**
 * Whether two pieces of code differ in nothing but how much whitespace they
 * have, which HTML doesn't keep reliably. Where there is whitespace still
 * counts, and so does whether it breaks the line: `rm -rf ~ /x` is not
 * `rm -rf ~/x`, and a `#` comment line followed by a command is not one long
 * comment.
 */
function sameCode(a: string, b: string): boolean {
  // NUL goes outright: the HTML parser drops it, so only the body still has it.
  const bare = (s: string): string =>
    s.replace(/\0/g, "").replace(/\s+/g, (run) => (/[\n\r]/.test(run) ? "\n" : " ")).trim();
  return bare(a) === bare(b);
}

/** The outermost spoiler within `root` that `spot` sits in, if any. */
function spoilerAround(spot: Spot | null, root: Element): Element | null {
  let found: Element | null = null;
  const start = spot && (spot instanceof Element ? spot : spot.node.parentElement);
  for (let el = start; el && el !== root; el = el.parentElement) {
    if (el.hasAttribute("data-mx-spoiler")) found = el;
  }
  return found;
}

/**
 * Swap the fenced code a body's HTML shows as text for code blocks, taking
 * the code from its plain body.
 *
 * Quark's formatter knew no fences until it did, and ran bold, italics,
 * spoilers and code spans over code lines too, so fenced code holding
 * `__init__`, `*args`, `a || b` or a backtick — most Python and shell — went
 * out as HTML with the ``` lines as text between <br>s and the code
 * underlined, italicised or spoilered. Other clients send fences as text in
 * HTML too, from Element with markdown off to bridges. Their plain body still
 * has the code as typed.
 *
 * Only the fences change. Each one plain text means as code (plainFences) is
 * found twice — in the plain body, and as lines of the HTML's rendered text —
 * and the stretch of the HTML from its opening line to its closing one is
 * replaced with a code block holding the plain body's code. Everything else
 * the sender's HTML says stays as sent: mentions, quotes, formatting from
 * whatever client sent it. Nothing is parsed as markdown, and the work is one
 * walk over the body. If the two don't find the same fences, in order, with
 * the same languages and the same code, or the HTML shows one across a block's
 * edge, nothing changes.
 *
 * The code has to match because other clients show the HTML: a sender could
 * otherwise have them show one command and Quark another. A block inside a
 * spoiler stays as sent too, since lifting it out would show what was hidden.
 *
 * No Range is used: WebKit keeps each one until it is collected and updates
 * every one on every later removal, anywhere in the document, so a Range per
 * block made a crafted body take minutes and slowed the timeline after it.
 */
export function repairTextFences(el: HTMLElement, html: string, body: string): void {
  if (!html.includes("```") || el.querySelector("pre")) return;
  const wanted = plainFences(body);
  if (wanted.length === 0 || wanted.length > MAX_BLOCKS_PER_BODY) return;
  const flat = flatten(el);
  if (!flat) return;
  const found = plainFences(flat.text);
  if (found.length !== wanted.length || found.some((f, k) => f.lang !== wanted[k].lang)) return;

  const lineStarts = [0];
  for (let i = 0; i < flat.text.length; i++) if (flat.text[i] === "\n") lineStarts.push(i + 1);
  // Every stretch is checked before any is changed. `limit` is where the
  // stretch after this one starts: two fences a line apart share the break
  // between them, and only one of them can take it.
  const stretches: Array<[Spot, Spot]> = [];
  let limit = flat.text.length;
  for (let k = found.length - 1; k >= 0; k--) {
    const { open, close } = found[k];
    const code = sourceOf(flat, lineStarts[open + 1], lineStarts[close] - 1);
    if (!sameCode(code, wanted[k].code)) return;
    const spoiler = spoilerAround(flat.at[lineStarts[open]], el);
    if (spoiler && spoiler === spoilerAround(flat.at[lineStarts[close]], el)) return;
    // [from, to): the fence lines and what's between them, plus the line break
    // each side and one blank line beside it — the block's own edges break the
    // line, as when the composer sends a block.
    let from = lineStarts[open];
    let to = close + 1 < lineStarts.length ? lineStarts[close + 1] - 1 : flat.text.length;
    for (let n = 0; n < 2 && from > 0 && flat.text[from - 1] === "\n" && flat.at[from - 1]; n++) from--;
    for (let n = 0; n < 2 && to < limit && flat.text[to] === "\n" && flat.at[to]; n++) to++;
    limit = from;
    // A fence opened in a quote and closed after it is one the plain body
    // doesn't have, since it reads `>` lines as text, even when the counts
    // agree.
    for (let i = from; i < to; i++) if (!flat.at[i]) return;
    stretches[k] = [flat.at[from]!, flat.at[to - 1]!];
  }
  // Last first, so the positions of the ones before it still hold.
  for (let k = stretches.length - 1; k >= 0; k--) {
    const pre = codeBlock(wanted[k].lang, wanted[k].code);
    replaceStretch(stretches[k][0], stretches[k][1], pre);
    hoist(pre, el);
  }
}

/**
 * Put `block` where the characters from `from` to `to` (inclusive) are,
 * splitting the text nodes they start and end in. The text before a split
 * keeps its node, so positions earlier in the body stay valid.
 */
function replaceStretch(from: Spot, to: Spot, block: Element): void {
  let last: ChildNode = to instanceof Element ? to : to.node;
  if (!(to instanceof Element) && to.offset + 1 < to.node.length) to.node.splitText(to.offset + 1);
  let first: ChildNode = from instanceof Element ? from : from.node;
  if (!(from instanceof Element) && from.offset > 0) {
    first = from.node.splitText(from.offset);
    if (last === from.node) last = first;
  }
  first.before(block);
  removeThrough(first, last);
}

/**
 * Remove `first`, `last` and every node between them in document order. The
 * elements `first` sits in keep what comes before it; those `last` sits in
 * keep what comes after it, and go if that is nothing, so no empty spoiler or
 * link is left behind.
 */
function removeThrough(first: ChildNode, last: ChildNode): void {
  if (first === last) {
    first.remove();
    return;
  }
  const lastPath = new Set<Node>();
  for (let n: Node | null = last; n; n = n.parentNode) lastPath.add(n);
  // Up from each end to the child of their common ancestor, dropping what lies
  // between them at each level.
  let top = first;
  for (; !lastPath.has(top.parentElement!); top = top.parentElement!) {
    while (top.nextSibling) top.nextSibling.remove();
  }
  const common = top.parentElement!;
  let bottom = last;
  for (; bottom.parentElement !== common; bottom = bottom.parentElement!) {
    while (bottom.previousSibling) bottom.previousSibling.remove();
  }
  while (top.nextSibling !== bottom) top.nextSibling!.remove();
  first.remove();
  for (let n = last; ; ) {
    const parent = n.parentElement!;
    n.remove();
    if (n === bottom || parent.hasChildNodes()) break;
    n = parent;
  }
}

/**
 * Lift a code block out of the inline elements it was put inside, splitting
 * each one at it: a spoiler or emphasis the old formatter opened before a
 * fence and closed inside the code would otherwise blur or slant the block.
 */
function hoist(block: Element, root: Element): void {
  // Sibling moves, not a Range: every Range left alive is updated on every
  // later mutation, and one per level made a deeply nested body take minutes.
  for (let parent = block.parentElement; parent && parent !== root && !BLOCK_TAGS.has(parent.tagName); parent = block.parentElement) {
    const copy = parent.cloneNode(false) as Element;
    while (block.nextSibling) copy.appendChild(block.nextSibling);
    parent.after(block);
    if (copy.firstElementChild || copy.textContent) block.after(copy);
    if (!parent.hasChildNodes()) parent.remove();
  }
}

/**
 * A `<pre><code>` holding `code`, built with the DOM, as the composer sends one.
 *
 * The code goes in as the HTML parser would leave it: a lone CR becomes a
 * newline and NULs go. The highlighter checks its result by parsing it, and
 * code holding either came back as different text: never coloured, and asked
 * for again on every render.
 */
export function codeBlock(lang: string | undefined, code: string): HTMLPreElement {
  const pre = document.createElement("pre");
  const el = document.createElement("code");
  if (lang) el.className = `language-${lang}`;
  el.textContent = code.replace(/\r/g, "\n").replace(/\0/g, "");
  pre.appendChild(el);
  return pre;
}
