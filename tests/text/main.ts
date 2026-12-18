/**
 * ttf.ts test: rasterizes a line of text with several system fonts at 14, 24
 * and 48 px into one grayscale image (PGM), and prints each line's width
 * (advances + kerning, in px) against widths measured in headless Chrome.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { FontFile, findSystemFont, faceCount } from "../../src/text/ttf.ts";

const OUT_DIR = "/private/tmp/claude-501/s/956224738874/scratchpad/ttf/";
const TEXT = "Ashen Bell — Hamburg 123 ÄÖÜ fi";
const CJK_TEXT = "Ashen Bell 123 ÄÖÜ ひらがな 漢字";
const KERN_TEXT = "AVATAR To We Ty. LT Yo P, F. \"Kerning\" r. y, f) VA";
const SIZES = [14, 24, 48];

// Widths measured in headless Chrome (macOS): [label, px, canvas measureText, DOM span with font-variant-ligatures: none]
const CHROME_TEXT: [string, number, number, number][] = [
  ["Georgia", 14, 214.990234375, 215],
  ["Georgia", 24, 368.5546875, 368.5625],
  ["Georgia", 48, 737.109375, 737.109375],
  ["Helvetica", 14, 218.654296875, 218.65625],
  ["Helvetica", 24, 374.8359375, 374.84375],
  ["Helvetica", 48, 749.671875, 749.671875],
  ["Arial", 14, 218.654296875, 218.65625],
  ["Arial", 24, 374.8359375, 374.84375],
  ["Arial", 48, 749.671875, 749.671875],
  ["monospace", 14, 261.2900390625, 261.296875],
  ["monospace", 24, 447.92578125, 447.9375],
  ["monospace", 48, 895.8515625, 895.859375],
  ["Courier New", 14, 260.4423828125, 260.453125],
  ["Courier New", 24, 446.47265625, 446.484375],
  ["Courier New", 48, 892.9453125, 892.953125],
  ["Georgia bold italic", 14, 247.3173828125, 247.328125],
  ["Georgia bold italic", 24, 423.97265625, 423.984375],
  ["Georgia bold italic", 48, 847.9453125, 847.953125],
  ["Times New Roman", 14, 206.609375, 206.609375],
  ["Times New Roman", 24, 354.1875, 354.1875],
  ["Times New Roman", 48, 708.375, 708.375],
  ["serif", 14, 205.8505859375, 206.625],
  ["serif", 24, 352.88671875, 354.203125],
  ["serif", 48, 705.7734375, 708.40625],
  ["STIXGeneral (CFF)", 14, 205.8978729248047, 206.84375],
  ["STIXGeneral (CFF)", 24, 352.9678649902344, 354.578125],
  ["STIXGeneral (CFF)", 48, 705.9358520507812, 709.15625],
  ["Hiragino Sans W3 (CID CFF, ttc)", 14, 235.59182739257812, 235.59375],
  ["Hiragino Sans W3 (CID CFF, ttc)", 24, 403.871826171875, 403.875],
  ["Hiragino Sans W3 (CID CFF, ttc)", 48, 807.743896484375, 807.75],
];
const CHROME_KERN: [string, number, number, number][] = [
  ["Georgia", 14, 320.44140625, 320.453125],
  ["Georgia", 24, 549.328125, 549.328125],
  ["Georgia", 48, 1098.65625, 1098.65625],
  ["Helvetica", 14, 307.234375, 306.25],
  ["Helvetica", 24, 526.6875, 525],
  ["Helvetica", 48, 1053.375, 1050],
  ["Arial", 14, 307.1591796875, 306.15625],
  ["Arial", 24, 526.55859375, 524.828125],
  ["Arial", 48, 1053.1171875, 1049.65625],
  ["monospace", 14, 421.435546875, 421.4375],
  ["monospace", 24, 722.4609375, 722.46875],
  ["monospace", 48, 1444.921875, 1444.921875],
  ["Courier New", 14, 420.068359375, 420.078125],
  ["Courier New", 24, 720.1171875, 720.125],
  ["Courier New", 48, 1440.234375, 1440.234375],
  ["Georgia bold italic", 14, 371.7177734375, 371.71875],
  ["Georgia bold italic", 24, 637.23046875, 637.234375],
  ["Georgia bold italic", 48, 1274.4609375, 1274.46875],
  ["Times New Roman", 14, 297.5478515625, 295.765625],
  ["Times New Roman", 24, 510.08203125, 507.03125],
  ["Times New Roman", 48, 1020.1640625, 1014.046875],
  ["serif", 14, 297.58203125, 295.84375],
  ["serif", 24, 510.140625, 507.15625],
  ["serif", 48, 1020.28125, 1014.3125],
  ["STIXGeneral (CFF)", 14, 304.0797119140625, 304.09375],
  ["STIXGeneral (CFF)", 24, 521.2796630859375, 521.28125],
  ["STIXGeneral (CFF)", 48, 1042.559814453125, 1042.5625],
  ["Hiragino Sans W3 (CID CFF, ttc)", 14, 336.18170166015625, 336.1875],
  ["Hiragino Sans W3 (CID CFF, ttc)", 24, 576.311767578125, 576.3125],
  ["Hiragino Sans W3 (CID CFF, ttc)", 48, 1152.6239013671875, 1152.625],
];

function chromeWidth(tab: [string, number, number, number][], label: string, size: number): number {
  for (const r of tab) if (r[0] === label && r[1] === size) return r[3];
  throw new Error("no Chrome reference for " + label + " " + size);
}

interface Spec { label: string; family: string; weight: number; italic: boolean; path: string; face: number; text: string }

const specs: Spec[] = [
  { label: "Georgia", family: "Georgia", weight: 400, italic: false, path: "", face: 0, text: TEXT },
  { label: "Helvetica", family: "Helvetica", weight: 400, italic: false, path: "", face: 0, text: TEXT },
  { label: "Arial", family: "Arial", weight: 400, italic: false, path: "", face: 0, text: TEXT },
  { label: "monospace", family: "monospace", weight: 400, italic: false, path: "", face: 0, text: TEXT },
  { label: "Courier New", family: "Courier New", weight: 400, italic: false, path: "", face: 0, text: TEXT },
  { label: "Georgia bold italic", family: "Georgia", weight: 700, italic: true, path: "", face: 0, text: TEXT },
  { label: "Times New Roman", family: "Times New Roman", weight: 400, italic: false, path: "", face: 0, text: TEXT },
  { label: "serif", family: "serif", weight: 400, italic: false, path: "", face: 0, text: TEXT },
  { label: "STIXGeneral (CFF)", family: "", weight: 400, italic: false, path: "/System/Library/Fonts/Supplemental/STIXGeneral.otf", face: 0, text: TEXT },
  { label: "Hiragino Sans W3 (CID CFF, ttc)", family: "", weight: 400, italic: false, path: "/System/Library/Fonts/ヒラギノ角ゴシック W3.ttc", face: 0, text: CJK_TEXT },
];

function codePoints(s: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < s.length; i++) {
    let c = s.charCodeAt(i);
    if (c >= 0xd800 && c < 0xdc00 && i + 1 < s.length) { c = 0x10000 + ((c - 0xd800) << 10) + (s.charCodeAt(i + 1) - 0xdc00); i++; }
    out.push(c);
  }
  return out;
}

const W = 1100;
let H = 0;
for (const sp of specs) for (const sz of SIZES) H += Math.ceil(sz * 1.35);
H += 20;
const cov = new Float32Array(W * H);

let y = 10;
let glyphCount = 0;
let failures = 0;
let rasterMs = 0;
const results: string[] = [];
for (const sp of specs) {
  let path = sp.path, face = sp.face;
  if (sp.family !== "") {
    const r = findSystemFont(sp.family, sp.weight, sp.italic);
    if (r === null) throw new Error("no system font for " + sp.family);
    path = r.path; face = r.faceIndex;
  }
  const bytes = readFileSync(path);
  const font = FontFile.load(bytes, face);
  console.log(sp.label + ": " + path + " #" + face + " of " + faceCount(bytes) + " family=\"" + font.familyName + "\" style=\"" + font.styleName + "\" weight=" + font.weight + " italic=" + font.italic + " upm=" + font.unitsPerEm + " asc=" + font.ascender + " desc=" + font.descender + " gap=" + font.lineGap + " " + font.outlineFormat + " glyphs=" + font.numGlyphs);
  const cps = codePoints(sp.text);
  const glyphs: number[] = [];
  for (const c of cps) glyphs.push(font.glyphIndex(c));
  for (const sz of SIZES) {
    const scale = sz / font.unitsPerEm;
    const base = y + Math.round(font.ascender * scale);
    let x = 10;
    let prev = -1;
    for (let i = 0; i < glyphs.length; i++) {
      const g = glyphs[i];
      if (prev >= 0) x += font.kerning(prev, g) * scale;
      const ix = Math.floor(x);
      const t0 = Date.now();
      const bm = font.rasterize(g, sz, x - ix);
      rasterMs += Date.now() - t0;
      glyphCount++;
      const ox = ix + bm.left, oy = base + bm.top;
      for (let r = 0; r < bm.height; r++) {
        const yy = oy + r;
        if (yy < 0 || yy >= H) continue;
        for (let c = 0; c < bm.width; c++) {
          const xx = ox + c;
          if (xx < 0 || xx >= W) continue;
          const a = bm.alpha[r * bm.width + c] / 255;
          const k = yy * W + xx;
          cov[k] = cov[k] + a * (1 - cov[k]);
        }
      }
      x += font.advance(g) * scale;
      prev = g;
    }
    const width = font.measure(sp.text, sz);
    const kw = font.measure(KERN_TEXT, sz);
    const c1 = chromeWidth(CHROME_TEXT, sp.label, sz), c2 = chromeWidth(CHROME_KERN, sp.label, sz);
    const ok = Math.abs(width - c1) < 1 && Math.abs(kw - c2) < 1;
    if (!ok) failures++;
    results.push((ok ? "PASS" : "FAIL") + "\t" + sp.label + "\t" + sz + "px\ttext " + width.toFixed(3) + " (Chrome " + c1.toFixed(3) + ")\tkern-heavy " + kw.toFixed(3) + " (Chrome " + c2.toFixed(3) + ")");
    y += Math.ceil(sz * 1.35);
  }
}
for (const r of results) console.log(r);
console.log("rasterized " + glyphCount + " glyphs in " + rasterMs + " ms");

// kerning probes
const kp = findSystemFont("Georgia", 400, false);
if (kp !== null) {
  const f = FontFile.load(readFileSync(kp.path), kp.faceIndex);
  console.log("Georgia kern AV=" + f.kerning(f.glyphIndex(65), f.glyphIndex(86)) + " To=" + f.kerning(f.glyphIndex(84), f.glyphIndex(111)));
}
const hp = findSystemFont("Helvetica", 400, false);
if (hp !== null) {
  const f = FontFile.load(readFileSync(hp.path), hp.faceIndex);
  console.log("Helvetica kern AV=" + f.kerning(f.glyphIndex(65), f.glyphIndex(86)) + " To=" + f.kerning(f.glyphIndex(84), f.glyphIndex(111)));
}
for (const q of ["sans-serif", "serif", "monospace", "system-ui", "cursive", "fantasy", "Verdana", "Helvetica Neue", "Avenir Next", "Times", "Menlo", "Nonexistent Font"]) {
  for (const wt of [400, 700]) {
    const r = findSystemFont(q, wt, false);
    const ri = findSystemFont(q, wt, true);
    console.log("find " + q + " " + wt + ": " + (r === null ? "null" : r.path + " #" + r.faceIndex + " w" + r.weight) + " | italic: " + (ri === null ? "null" : ri.path + " #" + ri.faceIndex + " w" + ri.weight + (ri.italic ? " i" : "")));
  }
}

// PGM, black text on white
const header = "P5\n" + W + " " + H + "\n255\n";
const out = new Uint8Array(header.length + W * H);
for (let i = 0; i < header.length; i++) out[i] = header.charCodeAt(i);
const n = W * H;
for (let i = 0; i < n; i++) out[header.length + i] = 255 - Math.round(cov[i] * 255);
writeFileSync(OUT_DIR + "text.pgm", out);
console.log("wrote " + OUT_DIR + "text.pgm " + W + "x" + H);
console.log(failures === 0 ? "ALL WIDTHS WITHIN 1px OF CHROME" : failures + " WIDTH CHECKS FAILED");
