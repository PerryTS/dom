/**
 * <canvas> on the GPU: getContext("webgl2") is @perryts/webgl2 on the window's device, and
 * the page shows a canvas's picture where its box is (css/paint.ts asks canvasTexture): a
 * WebGL canvas's drawing buffer as it is, a 2D canvas's pixels uploaded when they changed.
 * <img> and 2D canvases give their pixels to texImage2D and drawImage (getImageDataForWebGL).
 *
 * getContext("webgl") (WebGL 1) gives null: only WebGL 2 is here, as in a browser without
 * WebGL 1.
 */
import { createWebGL2Context, installWebGL2Globals, WebGL2RenderingContext, WebGLUnsupportedError } from "@perryts/webgl2";
import { HTMLCanvasElement, HTMLImageElement, setCanvasContext, type Element } from "../dom/index.ts";
import { Canvas2D } from "../canvas2d.ts";
import { onFrameEnd } from "../frame.ts";
import { createTexture, destroyTexture, forgetView, OPAQUE, PREMULTIPLIED, updateTexture, wrapTexture, type Texture } from "./draw2d.ts";
import { getScreen } from "./screen.ts";
import { filePixels } from "./textures.ts";

installWebGL2Globals();

interface GLOptions { alpha?: boolean; depth?: boolean; stencil?: boolean; antialias?: boolean; premultipliedAlpha?: boolean; preserveDrawingBuffer?: boolean }

const shown = new Set<WebGL2RenderingContext>();

setCanvasContext("webgl2", (canvas: HTMLCanvasElement, options: unknown) => {
  const o = (options ?? {}) as GLOptions;
  const s = getScreen();
  return createWebGL2Context({
    device: s.device, queue: s.queue, features: s.features,
    width: canvas.width, height: canvas.height, canvas,
    alpha: o.alpha ?? true, depth: o.depth ?? true, stencil: o.stencil ?? false, antialias: o.antialias ?? true,
    premultipliedAlpha: o.premultipliedAlpha ?? true, preserveDrawingBuffer: o.preserveDrawingBuffer ?? false,
  });
});

/** Each canvas's texture as the painter knows it. */
const glTextures = new Map<WebGL2RenderingContext, { generation: number; texture: Texture }>();
const pixelTextures = new Map<HTMLCanvasElement, Texture>();

/** A canvas's picture for the page this frame, or null when it has none. */
export function canvasTexture(el: Element): Texture | null {
  const canvas = el as unknown as HTMLCanvasElement;
  const made = canvas.made;
  if (made === null) return null;
  if (made.kind === "webgl2") {
    const gl = made.context as WebGL2RenderingContext;
    const c = gl.compositeTexture();
    shown.add(gl);
    let t = glTextures.get(gl);
    if (t === undefined || t.generation !== c.generation) {
      if (t !== undefined) forgetView(t.texture.view);
      const attrs = gl.getContextAttributes() as { alpha: boolean; premultipliedAlpha: boolean };
      const mode = !attrs.alpha ? OPAQUE : attrs.premultipliedAlpha ? PREMULTIPLIED : 0;
      t = { generation: c.generation, texture: wrapTexture(c.texture, c.view, c.width, c.height, true, mode) };
      glTextures.set(gl, t);
    }
    return t.texture;
  }
  if (made.kind === "2d") {
    const d = canvas.data;
    if (d === null || canvas.width === 0 || canvas.height === 0) return null;
    let t = pixelTextures.get(canvas);
    if (t !== undefined && (t.width !== canvas.width || t.height !== canvas.height)) {
      destroyTexture(t);
      t = undefined;
    }
    if (t === undefined) {
      t = createTexture(canvas.width, canvas.height, null);
      pixelTextures.set(canvas, t);
      canvas.dirty = true;
    }
    if (canvas.dirty) {
      updateTexture(t, new Uint8Array(d.buffer, d.byteOffset, d.byteLength));
      canvas.dirty = false;
    }
    return t;
  }
  return null;
}

onFrameEnd(() => {
  for (const gl of shown) gl.frameShown();
  shown.clear();
});

/** Pixels of a 2D canvas, or of a loaded <img> (rows from the top). */
(HTMLCanvasElement.prototype as unknown as { getImageDataForWebGL(): unknown }).getImageDataForWebGL = function (this: HTMLCanvasElement) {
  const made = this.made;
  if (made !== null && made.kind === "2d") return (made.context as Canvas2D).getImageDataForWebGL();
  if (made !== null) throw new WebGLUnsupportedError(`a ${made.kind} canvas as an image source (its pixels stay on the GPU)`);
  return { width: this.width, height: this.height, data: new Uint8Array(this.width * this.height * 4) };
};
(HTMLImageElement.prototype as unknown as { getImageDataForWebGL(): unknown }).getImageDataForWebGL = function (this: HTMLImageElement) {
  if (this.file === null) throw new Error("an <img> that has not loaded, as an image source");
  return filePixels(this.file);
};
