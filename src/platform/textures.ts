/**
 * Image files as the painter's textures (decoded once, kept by path), and
 * images' pixels for WebGL and a 2D canvas's drawImage.
 */
import { readFileSync } from "node:fs";
import { decodeImage, type Pixels } from "./decode.ts";
import { createTexture, type Texture } from "./draw2d.ts";

const pixels = new Map<string, Pixels>();
const textures = new Map<string, Texture>();

/** A file's pixels (RGBA, rows from the top), decoded once. Throws when the file is not an image this decodes. */
export function filePixels(file: string): Pixels {
  let p = pixels.get(file);
  if (p === undefined) {
    p = decodeImage(new Uint8Array(readFileSync(file)));
    pixels.set(file, p);
  }
  return p;
}

/** A file as a texture the painter draws, made once. */
export function loadTexture(file: string): Texture {
  let t = textures.get(file);
  if (t === undefined) {
    const p = filePixels(file);
    t = createTexture(p.width, p.height, p.data);
    textures.set(file, t);
  }
  return t;
}
