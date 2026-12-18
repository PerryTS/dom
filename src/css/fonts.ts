/**
 * Fonts for the page. A CSS font-family list, weight and style resolve to a
 * font file: @font-face rules with local url()s, configured fonts, then the
 * system's fonts by name and for the generic families (text/ttf.ts's
 * findSystemFont, as Chrome resolves them on macOS). Within a family the
 * face nearest the weight wins (CSS font matching); a bold weight without a
 * bold face is drawn as faux bold.
 *
 * Text is drawn from glyphs rasterized once into the GPU atlas
 * (text/glyphs.ts), and measured with the font's advances and kerning.
 * Each face knows its vertical metrics (ascender, descender and line gap,
 * in em), which place the baseline and give `line-height: normal`.
 */
import { existsSync } from "node:fs";
import { config, webRoot } from "../config.ts";
import { localPath } from "../fetch.ts";
import { split } from "./values.ts";
import { emojiFace } from "./emoji.ts";
import type { FontFace } from "./sheet.ts";
import { findSystemFont, type FontFile } from "../text/ttf.ts";
import { drawRun, loadFontFile } from "../text/glyphs.ts";

export interface Face {
  /** Draw text with its baseline at y + size, in device pixels (Bloom's convention). */
  draw(text: string, x: number, y: number, size: number, color: { r: number; g: number; b: number; a: number }): void;
  measure(text: string, size: number): number;
  /** Draw a bold weight twice over (no bold face) */
  synthBold: boolean;
  /** Vertical metrics in em */
  ascent: number;
  descent: number;
  lineGap: number;
  /** Whether the font has a glyph for a code point */
  has(cp: number): boolean;
  /** The font file (null for the emoji pictures) */
  font: FontFile | null;
}

interface Candidate { file: string; faceIndex: number; weight: number; italic: boolean }

let faces: FontFace[] = [];
export function setFontFaces(f: FontFace[]): void { faces = f; cache.clear(); }

const unreadable = new Set<string>();
/** A face of a font file, or null (said once) when it can't be read. */
function load(file: string, faceIndex: number): FontFile | null {
  if (unreadable.has(file)) return null;
  try { return loadFontFile(file, faceIndex); } catch (e) {
    unreadable.add(file);
    console.error("font " + file + ": " + String(e instanceof Error ? e.message : e));
    return null;
  }
}

/** A Face drawing with a font file. */
export function fileFace(font: FontFile, synthBold: boolean): Face {
  const em = font.unitsPerEm;
  let ascent = font.ascender / em;
  const descent = -font.descender / em;
  // Chrome on macOS gives Times, Helvetica and Courier 15% more ascent, to match the vertical
  // metrics of their Windows counterparts, which pages are made for (Blink's SimpleFontData)
  if (/^(Times|Helvetica|Courier)$/.test(font.familyName)) ascent += (ascent + descent) * 0.15;
  return {
    draw: (t, x, y, size, col) => { drawRun(font, t, x, y + size, size, col); },
    measure: (t, size) => font.measure(t, size),
    synthBold,
    ascent, descent, lineGap: font.lineGap / em,
    has: (cp) => font.has(cp),
    font,
  };
}

/** CSS font matching: the italic faces if asked (else the upright ones), then the nearest weight. */
function pick(cands: Candidate[], weight: number, italic: boolean): Candidate | null {
  const present = cands.filter((c) => existsSync(c.file));
  if (present.length === 0) return null;
  const styled = present.filter((c) => c.italic === italic);
  const pool = styled.length > 0 ? styled : present;
  const dist = (w: number): number => {
    if (w === weight) return 0;
    // heavier first for bold requests, lighter first for light ones (CSS's order, simplified)
    if (weight >= 400) return w > weight ? w - weight : 1000 + weight - w;
    return w < weight ? weight - w : 1000 + w - weight;
  };
  return pool.reduce((best, c) => (dist(c.weight) < dist(best.weight) ? c : best));
}

/** The page's own faces for a family name (configured fonts, @font-face), or null. */
function ownFaces(family: string): Candidate[] | null {
  const name = family.replace(/["']/g, "").trim();
  const lower = name.toLowerCase();
  const own = config().fonts[name] ?? config().fonts[lower];
  if (own !== undefined) return [{ file: own.startsWith("/") ? own : webRoot() + own, faceIndex: 0, weight: 400, italic: false }];
  const ff = faces.filter((f) => f.family.toLowerCase() === lower);
  if (ff.length === 0) return null;
  const out: Candidate[] = [];
  for (const f of ff) {
    for (const m of f.src.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/g)) {
      const p = localPath(m[1] ?? "");
      if (p !== null && existsSync(p) && /\.(ttf|otf|ttc)$/i.test(p)) {
        const w = f.weight === "bold" ? 700 : f.weight === "normal" ? 400 : parseInt(f.weight, 10) || 400;
        out.push({ file: p, faceIndex: 0, weight: w, italic: /italic|oblique/.test(f.style) });
        break;
      }
    }
  }
  return out.length > 0 ? out : null;
}

/** The face for one family name of a font-family list, or null when there is none. */
function familyFace(family: string, weight: number, italic: boolean): Face | null {
  const own = ownFaces(family);
  if (own !== null) {
    const c = pick(own, weight, italic);
    const f = c === null ? null : load(c.file, c.faceIndex);
    if (c !== null && f !== null) return fileFace(f, weight >= 600 && c.weight < 600);
  }
  const sys = findSystemFont(family.replace(/["']/g, "").trim(), weight, italic);
  if (sys === null) return null;
  const f = load(sys.path, sys.faceIndex);
  return f === null ? null : fileFace(f, weight >= 600 && sys.weight < 600);
}

const cache = new Map<string, Face>();

/** Families tried for characters the page's fonts don't have, in order (a browser's fallback list). */
const FALLBACK = ["Helvetica", "Apple Symbols", "STIXGeneral", "Arial Unicode MS", "Hiragino Sans", "PingFang SC", "Apple SD Gothic Neo"];
const fallbackFaces = new Map<string, Face | null>();

/** The face that draws a code point when `face` lacks it (null: none does). */
export function fallbackFor(face: Face, cp: number, weight: number): Face | null {
  void face;
  // emoji (U+1F000 and up) prefer color, as in a browser; other symbols are text first
  const emojiFirst = cp >= 0x1f000;
  if (emojiFirst) { const e = emojiFace(); if (e !== null && e.has(cp)) return e; }
  const f = textFallback(cp, weight);
  if (f !== null || emojiFirst) return f;
  const e = emojiFace();
  return e !== null && e.has(cp) ? e : null;
}

function textFallback(cp: number, weight: number): Face | null {
  for (const family of FALLBACK) {
    let f = fallbackFaces.get(family);
    if (f === undefined) {
      f = familyFace(family, 400, false);
      fallbackFaces.set(family, f);
    }
    if (f !== null && f.has(cp)) return weight >= 600 ? { ...f, synthBold: true } : f;
  }
  return null;
}

/** The face for a computed font-family, font-weight and font-style. */
export function faceFor(family: string, weight: number, style = "normal"): Face {
  const italic = style === "italic" || style.startsWith("oblique");
  const key = family + "|" + String(weight) + "|" + String(italic);
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  let face: Face | null = null;
  for (const fam of split(family, true)) {
    face = familyFace(fam, weight, italic);
    if (face !== null) break;
  }
  // a browser's default font when no family in the list is there
  if (face === null) face = familyFace("serif", weight, italic) ?? familyFace("sans-serif", weight, italic);
  if (face === null) throw new Error("fonts: no font for '" + family + "' and no system serif or sans-serif font");
  cache.set(key, face);
  return face;
}
