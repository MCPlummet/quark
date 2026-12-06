/**
 * Freeze animated images (`img[data-gif="1"]`) while the window is hidden or
 * blurred, so the app spends no CPU/GPU on them while nobody is looking.
 *
 * A paused GIF keeps its `src`: it's hidden behind a `<canvas>` still frame,
 * and `display: none` stops the engine animating it, because neither WebKit nor
 * Chromium animates an image it isn't painting. Resuming shows the `<img>`
 * again. WebKit carries on from the frame it stopped on; Chromium skips ahead to
 * where the animation would be by now. Neither replays the missed frames.
 *
 * Don't pause by removing `src` and restoring it later. That was the old
 * approach, and it made GIFs play far too fast (#163). Each time the `src`
 * comes back, WebKit resets the image's animation: it restarts from frame 0
 * and re-requests asynchronous decodes for every animated image over 100 KB
 * decoded. After enough focus changes, those stale decode completions advance
 * frames on top of the animation timer. Large GIFs then raced through most of
 * their frames at several times the intended speed.
 *
 * The canvas holds the image's layout box (a `display: none` img has none), so
 * pausing doesn't shift the timeline. WebKit draws an animated image's FIRST
 * frame into a canvas, Chromium the current one. Either way it's a still frame
 * instead of an empty box.
 */

/** Whether GIFs are currently paused (window hidden or blurred). */
let paused = false;

interface PausedGif {
  canvas: HTMLCanvasElement;
  /** The img's inline `display` before pausing, restored on resume. */
  display: string;
}

const pausedGifs = new Map<HTMLImageElement, PausedGif>();

/** Images still loading at pause time, waiting to be paused once they load. */
const pendingLoad = new WeakSet<HTMLImageElement>();

function stillFrame(img: HTMLImageElement): HTMLCanvasElement | null {
  const canvas = document.createElement("canvas");
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  canvas.className = img.className;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  try {
    ctx.drawImage(img, 0, 0);
  } catch {
    return null;
  }
  return canvas;
}

function pauseOne(img: HTMLImageElement): void {
  if (pausedGifs.has(img)) return;

  // Not decoded yet: there is no frame to hold its place, and hiding it would
  // collapse its box. Leave it be and pause it the moment it loads instead.
  if (!img.complete || img.naturalWidth === 0) {
    if (pendingLoad.has(img)) return;
    pendingLoad.add(img);
    img.addEventListener("load", () => {
      pendingLoad.delete(img);
      if (paused && img.isConnected) pauseOne(img);
    }, { once: true });
    return;
  }

  // Without a still frame to stand in for it, hiding the image would collapse
  // its box and shift everything around it, so leave that one playing.
  const parent = img.parentNode;
  const canvas = parent ? stillFrame(img) : null;
  if (!parent || !canvas) return;
  parent.insertBefore(canvas, img);
  pausedGifs.set(img, { canvas, display: img.style.display });
  img.style.display = "none";
}

/** Freeze every animated image currently in the document. */
export function pauseGifs(): void {
  paused = true;
  document.querySelectorAll<HTMLImageElement>('img[data-gif="1"]').forEach(pauseOne);
}

/** Bring back every image `pauseGifs` froze. */
export function resumeGifs(): void {
  paused = false;
  for (const [img, { canvas, display }] of pausedGifs) {
    canvas.remove();
    img.style.display = display;
  }
  pausedGifs.clear();
}

/** Pause GIFs while the window is hidden or blurred, resume on return. */
export function setupGifPause(): void {
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) pauseGifs(); else resumeGifs();
  });
  window.addEventListener("blur", pauseGifs);
  window.addEventListener("focus", resumeGifs);
}
