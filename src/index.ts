/**
 * @perryts/dom: a web game's browser, natively under Perry.
 *
 * Importing it opens the window (perry/ui) with its GPU device, and installs
 * `window`, `document` (parsed from the game's own index.html), the DOM and
 * CSS, events from the window's input, fetch for the game's files,
 * localStorage that persists, <img>, canvases (2D, and WebGL 2 through
 * @perryts/webgl2), Web Audio and <audio> (perry/audio). Configure it first
 * (config.ts), in a module the entry imports first:
 *
 *   import "./setup.ts";                // configure({ app, title, root, ... })
 *   import "@perryts/dom";
 *   import "../src/main.ts";            // the game, unchanged
 *
 * The page (HTML and CSS, canvases in their boxes) is drawn with WebGPU
 * each frame after the game's animation frame callbacks.
 *
 * Built from Bloom Engine's web layer (MIT, see LICENSE.bloom).
 */
import "./window.ts";
import "./blob.ts";
import "./streams.ts";
import "./fetch.ts";
import { document, pageLoaded } from "./browser.ts";
import { setCanvasContext, type HTMLCanvasElement } from "./dom/index.ts";
import { Canvas2D, setCanvasFonts } from "./canvas2d.ts";
import { faceFor } from "./css/fonts.ts";
import { canvasTexture } from "./platform/canvases.ts";
import { setCanvasSource } from "./css/paint.ts";
import { onCompose, showWindow } from "./frame.ts";
import { drawTexturePro } from "./platform/draw2d.ts";
import { pixelRatio, cssSize } from "./frame.ts";
import "./image.ts";
import "./storage.ts";
import "./input.ts";
import "./audio/index.ts";
import "./script.ts";
import { setComputedStyleProvider, viewCanvas } from "./browser.ts";
import { setScrollDefault } from "./input.ts";
import { installPage } from "./css/index.ts";

// the page's HTML and CSS, drawn over the 3D view (config page: "css")
const page = installPage(document, () => viewCanvas());
if (page !== null) {
  setScrollDefault((target, dy) => page.scroll(target, dy));
  setComputedStyleProvider((e) => page.computed(e)?.values ?? null);
  setCanvasSource(canvasTexture);
} else {
  // no page to paint: the view canvas fills the window
  onCompose(() => {
    const t = canvasTexture(viewCanvas());
    if (t === null) return;
    const S = pixelRatio(), { width, height } = cssSize();
    drawTexturePro(t, { x: 0, y: 0, width: t.width, height: t.height }, { x: 0, y: 0, width: width * S, height: height * S }, { x: 0, y: 0 }, 0, { r: 255, g: 255, b: 255, a: 255 });
  });
}

setCanvasContext("2d", (canvas: HTMLCanvasElement) => new Canvas2D(canvas));
setCanvasFonts((family, weight, style) => {
  const f = faceFor(family, weight, style).font;
  if (f === null) throw new Error("canvas text: '" + family + "' resolved to the emoji pictures");
  return f;
});

// The page starts in `@perryts/dom/run`, imported last: DOMContentLoaded, then load, then the window
// shows and frames run. perry/ui's App() runs the run loop and does not return, so it must be
// called from the top of a module, never from a timer or a promise callback (no later timer
// or promise job would run).
let started = false;
/** Fire the page's load events and run the window (from `@perryts/dom/run`). Once only. */
export function startPage(): void {
  if (started) return;
  started = true;
  pageLoaded();
  showWindow();
}
setTimeout(() => {
  if (!started) throw new Error('@perryts/dom: the page never started. Import "@perryts/dom/run" last in your entry module, after the page\'s own modules.');
}, 0);

export { configure, config, webRoot, pageUrl, type WebConfig, type TvHooks } from "./config.ts";
export { document, location, windowTarget, viewCanvas, setViewCanvas } from "./browser.ts";
export { targetAt, pressKey, moveFocus, clickAt, nearestFocusable } from "./input.ts";
export { MOBILE, TV, cssSize, pixelRatio, safeArea, screenSize, onBeforeFrame, onAfterFrame, onQuit, quit, frameCount, setFrameCallback, timing } from "./frame.ts";
export { flushStorage, storagePath } from "./storage.ts";
export { extraTimings } from "./script.ts";
export { fetchFile, localPath, sourceFile } from "./fetch.ts";
export { imageSize, fileFor } from "./image.ts";
export { createObjectURL, revokeObjectURL, blobFile } from "./blob.ts";
export { Canvas2D } from "./canvas2d.ts";
export * as dom from "./dom/index.ts";
export { setLayoutBox, layoutBox, type Element, type Rect } from "./dom/index.ts";
