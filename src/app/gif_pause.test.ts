import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { pauseGifs, resumeGifs } from "./gif_pause.js";

/** jsdom never decodes images; pretend `img` has (or hasn't) finished loading. */
function setLoaded(img: HTMLImageElement, loaded: boolean): void {
  Object.defineProperty(img, "complete", { configurable: true, get: () => loaded });
  Object.defineProperty(img, "naturalWidth", { configurable: true, get: () => (loaded ? 120 : 0) });
  Object.defineProperty(img, "naturalHeight", { configurable: true, get: () => (loaded ? 80 : 0) });
}

function gif(src = "blob:quark/gif", { loaded = true } = {}): HTMLImageElement {
  const img = document.createElement("img");
  img.className = "message__image";
  img.dataset.gif = "1";
  img.src = src;
  setLoaded(img, loaded);
  const row = document.createElement("div");
  row.appendChild(img);
  document.body.appendChild(row);
  return img;
}

const canvases = (): HTMLCanvasElement[] => Array.from(document.querySelectorAll("canvas"));

describe("GIF pause on blur (#163)", () => {
  let drawImage: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    drawImage = vi.fn();
    // jsdom has no 2D canvas; a stub context is all the still frame needs.
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
      () => ({ drawImage }) as unknown as CanvasRenderingContext2D,
    );
  });

  afterEach(() => {
    resumeGifs();
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  it("never touches src, so WebKit doesn't reset the animation on every focus change", () => {
    const img = gif("blob:quark/a");
    for (let i = 0; i < 5; i++) {
      pauseGifs();
      expect(img.getAttribute("src")).toBe("blob:quark/a");
      resumeGifs();
      expect(img.getAttribute("src")).toBe("blob:quark/a");
    }
  });

  it("hides a paused GIF behind a still frame that keeps its box, and brings it back", () => {
    const img = gif();
    pauseGifs();

    const [canvas] = canvases();
    expect(canvas).toBeDefined();
    expect(canvas.nextSibling).toBe(img);
    expect(canvas.className).toBe("message__image");
    expect([canvas.width, canvas.height]).toEqual([120, 80]);
    expect(drawImage).toHaveBeenCalledWith(img, 0, 0);
    expect(img.style.display).toBe("none");

    resumeGifs();
    expect(canvases()).toHaveLength(0);
    expect(img.style.display).toBe("");
  });

  it("restores an inline display the GIF had before it was paused", () => {
    const img = gif();
    img.style.display = "inline-block";
    pauseGifs();
    resumeGifs();
    expect(img.style.display).toBe("inline-block");
  });

  it("doesn't stack still frames when blur and visibilitychange both pause", () => {
    gif();
    pauseGifs();
    pauseGifs();
    expect(canvases()).toHaveLength(1);
  });

  it("leaves images that aren't GIFs alone", () => {
    const img = gif();
    delete img.dataset.gif;
    pauseGifs();
    expect(canvases()).toHaveLength(0);
    expect(img.style.display).toBe("");
  });

  it("pauses a GIF that was still loading once it loads", () => {
    const img = gif("blob:quark/slow", { loaded: false });
    pauseGifs();
    // Nothing to show in its place yet, so it stays as it is.
    expect(img.style.display).toBe("");
    expect(img.getAttribute("src")).toBe("blob:quark/slow");

    setLoaded(img, true);
    img.dispatchEvent(new Event("load"));
    expect(img.style.display).toBe("none");
    expect(canvases()).toHaveLength(1);

    resumeGifs();
    expect(img.style.display).toBe("");
    expect(canvases()).toHaveLength(0);
  });

  it("doesn't pause a GIF that finishes loading after the window came back", () => {
    const img = gif("blob:quark/slow", { loaded: false });
    pauseGifs();
    resumeGifs();
    setLoaded(img, true);
    img.dispatchEvent(new Event("load"));
    expect(img.style.display).toBe("");
    expect(canvases()).toHaveLength(0);
  });

  it("keeps a src swapped in while paused (media resolving in the background)", () => {
    const img = gif("blob:quark/placeholder");
    pauseGifs();
    img.src = "blob:quark/resolved";
    resumeGifs();
    expect(img.getAttribute("src")).toBe("blob:quark/resolved");
  });

  it("leaves a GIF playing rather than collapse its box when no still frame can be drawn", () => {
    vi.mocked(HTMLCanvasElement.prototype.getContext).mockReturnValue(null);
    const img = gif();
    pauseGifs();
    expect(img.style.display).toBe("");
    expect(canvases()).toHaveLength(0);
  });

  it("cleans up the still frame of a GIF removed from the page while paused", () => {
    const img = gif();
    pauseGifs();
    img.remove();
    resumeGifs();
    expect(canvases()).toHaveLength(0);
  });
});
