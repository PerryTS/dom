/**
 * Text on the GPU: font files loaded once, and glyphs rasterized once
 * (text/ttf.ts) into atlas pages the painter draws from (platform/draw2d.ts).
 * Glyphs are placed at quarter-pixel horizontal positions and kept per size
 * (to a quarter pixel); a frame with more glyphs than the atlas holds gets
 * another page.
 */
import { readFileSync } from "node:fs";
import { FontFile } from "./ttf.ts";
import { createTexture, drawTexturePro, updateTexture, type Texture } from "../platform/draw2d.ts";

const files = new Map<string, FontFile>();

/** A font file's face, loaded once. Throws when it can't be read. */
export function loadFontFile(path: string, faceIndex = 0): FontFile {
  const key = path + "#" + String(faceIndex);
  let f = files.get(key);
  if (f === undefined) {
    f = FontFile.load(new Uint8Array(readFileSync(path)), faceIndex);
    files.set(key, f);
  }
  return f;
}

const PAGE = 1024;
interface Page { tex: Texture; x: number; y: number; row: number }
interface Slot { page: Page; x: number; y: number; w: number; h: number; left: number; top: number }
const pages: Page[] = [];
const slots = new Map<string, Slot | null>();
const ids = new Map<FontFile, number>();

function fontId(f: FontFile): number {
  let id = ids.get(f);
  if (id === undefined) { id = ids.size + 1; ids.set(f, id); }
  return id;
}

function place(w: number, h: number): { page: Page; x: number; y: number } {
  for (const p of pages) {
    if (p.x + w + 1 > PAGE) { p.y += p.row + 1; p.x = 0; p.row = 0; }
    if (p.y + h + 1 <= PAGE && w + 1 <= PAGE) {
      const at = { page: p, x: p.x, y: p.y };
      p.x += w + 1;
      p.row = Math.max(p.row, h);
      return at;
    }
  }
  if (w + 1 > PAGE || h + 1 > PAGE) throw new Error(`text: a glyph of ${w}x${h} px is larger than the glyph atlas`);
  pages.push({ tex: createTexture(PAGE, PAGE, new Uint8Array(PAGE * PAGE * 4)), x: 0, y: 0, row: 0 });
  return place(w, h);
}

function slot(font: FontFile, glyph: number, sizePx: number, sub: number): Slot | null {
  const key = `${fontId(font)}|${glyph}|${Math.round(sizePx * 4)}|${sub}`;
  let s = slots.get(key);
  if (s !== undefined) return s;
  const bm = font.rasterize(glyph, Math.round(sizePx * 4) / 4, sub / 4);
  if (bm.width === 0 || bm.height === 0) { slots.set(key, null); return null; }
  const at = place(bm.width, bm.height);
  const rgba = new Uint8Array(bm.width * bm.height * 4);
  for (let i = 0; i < bm.alpha.length; i++) {
    rgba[i * 4] = 255; rgba[i * 4 + 1] = 255; rgba[i * 4 + 2] = 255; rgba[i * 4 + 3] = bm.alpha[i];
  }
  updateTexture(at.page.tex, rgba, at.x, at.y, bm.width, bm.height);
  s = { page: at.page, x: at.x, y: at.y, w: bm.width, h: bm.height, left: bm.left, top: bm.top };
  slots.set(key, s);
  return s;
}

/** Draw a line of text with its baseline at y, from x (device pixels). Returns its advance. */
export function drawRun(font: FontFile, text: string, x: number, y: number, sizePx: number, color: { r: number; g: number; b: number; a: number }): number {
  const k = sizePx / font.unitsPerEm;
  let pen = 0;
  let prev = -1;
  const by = Math.round(y);
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    const g = font.glyphIndex(cp);
    if (prev >= 0) pen += font.kerning(prev, g) * k;
    const gx = x + pen;
    const ix = Math.floor(gx), sub = Math.floor((gx - ix) * 4);
    const s = cp === 32 ? null : slot(font, g, sizePx, sub);
    if (s !== null) {
      drawTexturePro(s.page.tex, { x: s.x, y: s.y, width: s.w, height: s.h },
        { x: ix + s.left, y: by + s.top, width: s.w, height: s.h }, { x: 0, y: 0 }, 0, color);
    }
    pen += font.advance(g) * k;
    prev = g;
  }
  return pen;
}
