/**
 * TrueType / OpenType font reader and glyph rasterizer.
 *
 * Reads .ttf, .otf and .ttc files: metrics (head, hhea, OS/2, hmtx), names,
 * cmap (formats 0, 4, 6, 12, 13), kerning (GPOS pair adjustment formats 1
 * and 2 under the 'kern' feature, including extension lookups; else the
 * 'kern' table, Microsoft and Apple headers, subtable formats 0, 2 and 3),
 * and outlines: 'glyf' (simple and composite glyphs with every transform
 * form and point matching) and 'CFF ' (Type 2 charstrings with local and
 * global subroutines, CID-keyed fonts with FDArray/FDSelect, flex and the
 * arithmetic operators).
 *
 * Glyphs are drawn without hinting into an 8-bit coverage bitmap by a
 * signed-area accumulation rasterizer (as in font-rs / stb_truetype v2):
 * each edge adds its exact area contribution to an accumulation buffer, a
 * running sum per row turns that into winding-weighted coverage, and
 * min(1, |sum|) gives the nonzero fill. Curves are flattened to within
 * 1/32 px first. By default the flattened outline is first offset outward
 * by macDilation(size), which matches the stem weight of browser text on
 * macOS (CoreText font smoothing).
 *
 * Not supported (throws a clear Error): CFF2 tables, the deprecated
 * endchar-as-seac accent composition in CFF, bitmap-only fonts (sbix, CBDT,
 * EBDT), and Type 1 'typ1' sfnts. Variable fonts load and draw their default
 * instance (gvar/HVAR/avar are not applied). Contextual AAT kerning ('kern'
 * format 1, 'kerx') is not applied; unsupportedKerning() names it. No
 * shaping: ligatures and other GSUB/morx substitutions are the caller's.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";

export interface GlyphBitmap {
  width: number;
  height: number;
  /** Offset of the bitmap's left edge from the pen position, in pixels */
  left: number;
  /** Offset of the bitmap's top edge from the baseline, in pixels (y down: negative above the baseline) */
  top: number;
  /** width * height coverage values, row-major, 0..255 */
  alpha: Uint8Array;
}

// ---------------------------------------------------------------------------
// Byte reading

function u16(d: Uint8Array, o: number): number { return (d[o] << 8) | d[o + 1]; }
function i16(d: Uint8Array, o: number): number { const v = (d[o] << 8) | d[o + 1]; return v >= 32768 ? v - 65536 : v; }
function u32(d: Uint8Array, o: number): number { return d[o] * 16777216 + ((d[o + 1] << 16) | (d[o + 2] << 8) | d[o + 3]); }
function i32(d: Uint8Array, o: number): number { return (d[o] << 24) | (d[o + 1] << 16) | (d[o + 2] << 8) | d[o + 3]; }
function f2dot14(d: Uint8Array, o: number): number { return i16(d, o) / 16384; }
function tagAt(d: Uint8Array, o: number): string { return String.fromCharCode(d[o], d[o + 1], d[o + 2], d[o + 3]); }

const MAC_ROMAN_HIGH =
  "ÄÅÇÉÑÖÜáàâäãåçéèêëíìîïñóòôöõúùûü†°¢£§•¶ß®©™´¨≠ÆØ∞±≤≥¥µ∂∑∏π∫ªºΩæø" +
  "¿¡¬√ƒ≈∆«»… ÀÃÕŒœ–—“”‘’÷◊ÿŸ⁄€‹›ﬁﬂ‡·‚„‰ÂÊÁËÈÍÎÏÌÓÔÒÚÛÙıˆ˜¯˘˙˚¸˝˛ˇ";

function sfntKind(d: Uint8Array, o: number): number {
  // 1 = TrueType outlines expected, 2 = CFF ('OTTO'), 0 = not an sfnt
  if (o + 12 > d.length) return 0;
  const v = u32(d, o);
  if (v === 0x00010000 || v === 0x74727565) return 1; // 1.0, 'true'
  if (v === 0x4f54544f) return 2; // 'OTTO'
  return 0;
}

/** Number of faces in a font file: the collection's count for .ttc, else 1. */
export function faceCount(bytes: Uint8Array): number {
  if (bytes.length >= 12 && tagAt(bytes, 0) === "ttcf") return u32(bytes, 8);
  if (bytes.length >= 4 && tagAt(bytes, 0) === "typ1") throw new Error("ttf: Type 1 ('typ1') sfnt fonts are not supported");
  if (sfntKind(bytes, 0) === 0) throw new Error("ttf: not a TrueType/OpenType font (unknown sfnt version)");
  return 1;
}

// ---------------------------------------------------------------------------
// Path flattening into closed polylines (pixel space, y down)

class PathSink {
  pts: Float64Array = new Float64Array(4096); // x, y pairs
  np = 0; // points
  ends: Int32Array = new Int32Array(64); // exclusive end point index per contour
  nc = 0;
  m0 = 1; m1 = 0; m2 = 0; m3 = 1; tx = 0; ty = 0;
  cx = 0; cy = 0;
  start = 0;
  open = false;

  begin(m0: number, m1: number, m2: number, m3: number, tx: number, ty: number): void {
    this.np = 0; this.nc = 0; this.m0 = m0; this.m1 = m1; this.m2 = m2; this.m3 = m3; this.tx = tx; this.ty = ty;
    this.open = false; this.cx = 0; this.cy = 0; this.start = 0;
  }

  private pt(x: number, y: number): void {
    const np = this.np;
    if (np > this.start) {
      const k = np * 2;
      if (this.pts[k - 2] === x && this.pts[k - 1] === y) return;
    }
    if ((np + 1) * 2 > this.pts.length) {
      const nb = new Float64Array(this.pts.length * 2);
      nb.set(this.pts);
      this.pts = nb;
    }
    this.pts[np * 2] = x;
    this.pts[np * 2 + 1] = y;
    this.np = np + 1;
  }

  moveTo(x: number, y: number): void {
    if (this.open) this.close();
    const px = this.m0 * x + this.m2 * y + this.tx;
    const py = this.m1 * x + this.m3 * y + this.ty;
    this.start = this.np;
    this.pt(px, py);
    this.cx = px; this.cy = py; this.open = true;
  }

  lineTo(x: number, y: number): void {
    const px = this.m0 * x + this.m2 * y + this.tx;
    const py = this.m1 * x + this.m3 * y + this.ty;
    this.pt(px, py);
    this.cx = px; this.cy = py;
  }

  quadTo(x1: number, y1: number, x2: number, y2: number): void {
    const ax = this.cx, ay = this.cy;
    const bx = this.m0 * x1 + this.m2 * y1 + this.tx, by = this.m1 * x1 + this.m3 * y1 + this.ty;
    const qx = this.m0 * x2 + this.m2 * y2 + this.tx, qy = this.m1 * x2 + this.m3 * y2 + this.ty;
    const ddx = ax - 2 * bx + qx, ddy = ay - 2 * by + qy;
    const dd = Math.sqrt(ddx * ddx + ddy * ddy);
    // chord error of n uniform pieces is dd / (4 n^2); keep it under 1/32 px
    let n = Math.ceil(Math.sqrt(dd * 8));
    if (n < 1) n = 1; else if (n > 100) n = 100;
    for (let i = 1; i < n; i++) {
      const t = i / n, mt = 1 - t;
      this.pt(mt * mt * ax + 2 * mt * t * bx + t * t * qx, mt * mt * ay + 2 * mt * t * by + t * t * qy);
    }
    this.pt(qx, qy);
    this.cx = qx; this.cy = qy;
  }

  cubicTo(x1: number, y1: number, x2: number, y2: number, x3: number, y3: number): void {
    const ax = this.cx, ay = this.cy;
    const bx = this.m0 * x1 + this.m2 * y1 + this.tx, by = this.m1 * x1 + this.m3 * y1 + this.ty;
    const cx = this.m0 * x2 + this.m2 * y2 + this.tx, cy = this.m1 * x2 + this.m3 * y2 + this.ty;
    const qx = this.m0 * x3 + this.m2 * y3 + this.tx, qy = this.m1 * x3 + this.m3 * y3 + this.ty;
    const d1x = ax - 2 * bx + cx, d1y = ay - 2 * by + cy;
    const d2x = bx - 2 * cx + qx, d2y = by - 2 * cy + qy;
    const dd = Math.max(Math.sqrt(d1x * d1x + d1y * d1y), Math.sqrt(d2x * d2x + d2y * d2y));
    // chord error <= 0.75 dd / n^2; keep it under 1/32 px
    let n = Math.ceil(Math.sqrt(dd * 24));
    if (n < 1) n = 1; else if (n > 100) n = 100;
    for (let i = 1; i < n; i++) {
      const t = i / n, mt = 1 - t;
      const w0 = mt * mt * mt, w1 = 3 * mt * mt * t, w2 = 3 * mt * t * t, w3 = t * t * t;
      this.pt(w0 * ax + w1 * bx + w2 * cx + w3 * qx, w0 * ay + w1 * by + w2 * cy + w3 * qy);
    }
    this.pt(qx, qy);
    this.cx = qx; this.cy = qy;
  }

  close(): void {
    if (!this.open) return;
    this.open = false;
    const s = this.start;
    let np = this.np;
    // drop an explicit closing point equal to the first
    if (np - s >= 2 && this.pts[(np - 1) * 2] === this.pts[s * 2] && this.pts[(np - 1) * 2 + 1] === this.pts[s * 2 + 1]) np--;
    if (np - s < 2) { this.np = s; return; }
    this.np = np;
    if (this.nc >= this.ends.length) {
      const ne = new Int32Array(this.ends.length * 2);
      ne.set(this.ends);
      this.ends = ne;
    }
    this.ends[this.nc++] = np;
    this.cx = this.pts[s * 2]; this.cy = this.pts[s * 2 + 1];
  }
}

const SINK = new PathSink();
let OFFSET_PTS: Float64Array = new Float64Array(4096);

/**
 * Move every polyline vertex outward by d pixels along the miter of its two
 * edges' normals (an outline offset, as CoreText's font smoothing dilation).
 * "Outward" follows the outline's overall orientation, so counters shrink.
 */
function dilate(src: Float64Array, ends: Int32Array, nc: number, d: number, dst: Float64Array): void {
  let area = 0;
  let s = 0;
  for (let c = 0; c < nc; c++) {
    const e = ends[c];
    for (let i = s; i < e; i++) {
      const j = i + 1 < e ? i + 1 : s;
      area += src[i * 2] * src[j * 2 + 1] - src[j * 2] * src[i * 2 + 1];
    }
    s = e;
  }
  const sd = area >= 0 ? d : -d;
  s = 0;
  for (let c = 0; c < nc; c++) {
    const e = ends[c];
    for (let i = s; i < e; i++) {
      const p = i > s ? i - 1 : e - 1;
      const n = i + 1 < e ? i + 1 : s;
      const x = src[i * 2], y = src[i * 2 + 1];
      let ax = x - src[p * 2], ay = y - src[p * 2 + 1];
      let bx = src[n * 2] - x, by = src[n * 2 + 1] - y;
      const la = Math.sqrt(ax * ax + ay * ay), lb = Math.sqrt(bx * bx + by * by);
      if (la > 0) { ax /= la; ay /= la; }
      if (lb > 0) { bx /= lb; by /= lb; }
      // edge normals (outward for positive area in y-down space)
      const n1x = ay, n1y = -ax, n2x = by, n2y = -bx;
      let k = 1 + n1x * n2x + n1y * n2y;
      if (k < 0.25) k = 0.25; // limit spikes at very sharp corners
      dst[i * 2] = x + sd * (n1x + n2x) / k;
      dst[i * 2 + 1] = y + sd * (n1y + n2y) / k;
    }
    s = e;
  }
}

let DEFAULT_SMOOTHING = true;

/**
 * Outline dilation (pixels per side) that macOS font smoothing applies at a
 * size, as measured against Chrome on macOS: about 0.0052 px per px of font
 * size, at most 0.28 px, and less below 12 px.
 */
export function macDilation(sizePx: number): number {
  const d = Math.min(0.28, sizePx * 0.0052);
  return sizePx >= 12 ? d : d * Math.max(0, sizePx - 6) / 6;
}

/** Turn the default macOS-style dilation in rasterize() on or off (on by default). */
export function setMacFontSmoothing(on: boolean): void { DEFAULT_SMOOTHING = on; }

// ---------------------------------------------------------------------------
// Signed-area accumulation rasterizer

function drawLine(a: Float32Array, stride: number, h: number, px0: number, py0: number, px1: number, py1: number): void {
  if (py0 === py1) return;
  let dir = 1;
  let x0 = px0, y0 = py0, x1 = px1, y1 = py1;
  if (y0 > y1) { dir = -1; x0 = px1; y0 = py1; x1 = px0; y1 = py0; }
  const dxdy = (x1 - x0) / (y1 - y0);
  let x = x0;
  const yStart = Math.floor(y0);
  const yEnd = Math.min(h, Math.ceil(y1));
  for (let y = yStart; y < yEnd; y++) {
    const row = y * stride;
    const dy = Math.min(y + 1, y1) - Math.max(y, y0);
    const xnext = x + dxdy * dy;
    const d = dy * dir;
    let xa = x, xb = xnext;
    if (xa > xb) { xa = xnext; xb = x; }
    const xaf = Math.floor(xa);
    const xai = xaf;
    const xbc = Math.ceil(xb);
    const xbi = xbc;
    if (xbi <= xai + 1) {
      // the edge stays within one pixel column on this row
      const xmf = 0.5 * (x + xnext) - xaf;
      a[row + xai] += d - d * xmf;
      a[row + xai + 1] += d * xmf;
    } else {
      const s = 1 / (xb - xa);
      const x0f = xa - xaf;
      const a0 = 0.5 * s * (1 - x0f) * (1 - x0f);
      const x1f = xb - xbc + 1;
      const am = 0.5 * s * x1f * x1f;
      a[row + xai] += d * a0;
      if (xbi === xai + 2) {
        a[row + xai + 1] += d * (1 - a0 - am);
      } else {
        const a1 = s * (1.5 - x0f);
        a[row + xai + 1] += d * (a1 - a0);
        const ds = d * s;
        const lim = xbi - 1;
        for (let xi = xai + 2; xi < lim; xi++) a[row + xi] += ds;
        const a2 = a1 + (xbi - xai - 3) * s;
        a[row + xbi - 1] += d * (1 - a2 - am);
      }
      a[row + xbi] += d * am;
    }
    x = xnext;
  }
}

function rasterizeSink(sink: PathSink, dil: number): GlyphBitmap {
  const np = sink.np;
  const nc = sink.nc;
  if (nc === 0 || np === 0) return { width: 0, height: 0, left: 0, top: 0, alpha: new Uint8Array(0) };
  const ends = sink.ends;
  let b = sink.pts;
  if (dil > 0) {
    if (OFFSET_PTS.length < np * 2) OFFSET_PTS = new Float64Array(sink.pts.length);
    dilate(sink.pts, ends, nc, dil, OFFSET_PTS);
    b = OFFSET_PTS;
  }
  const n2 = np * 2;
  let minX = b[0], maxX = b[0], minY = b[1], maxY = b[1];
  for (let i = 2; i < n2; i += 2) {
    const x = b[i], y = b[i + 1];
    minX = Math.min(minX, x); maxX = Math.max(maxX, x);
    minY = Math.min(minY, y); maxY = Math.max(maxY, y);
  }
  const left = Math.floor(minX), top = Math.floor(minY);
  const w = Math.ceil(maxX) - left, h = Math.ceil(maxY) - top;
  if (w <= 0 || h <= 0) return { width: 0, height: 0, left: 0, top: 0, alpha: new Uint8Array(0) };
  const stride = w + 2; // the right edge of a row may spill up to index w
  const acc = new Float32Array(stride * h);
  let s = 0;
  for (let c = 0; c < nc; c++) {
    const e = ends[c];
    let px = b[(e - 1) * 2] - left, py = b[(e - 1) * 2 + 1] - top;
    for (let i = s; i < e; i++) {
      const x = b[i * 2] - left, y = b[i * 2 + 1] - top;
      drawLine(acc, stride, h, px, py, x, y);
      px = x; py = y;
    }
    s = e;
  }
  const alpha = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    let sum = 0;
    const ri = y * stride, ro = y * w;
    for (let x = 0; x < w; x++) {
      sum += acc[ri + x];
      const v = sum < 0 ? -sum : sum;
      alpha[ro + x] = v >= 1 ? 255 : Math.floor(v * 255 + 0.5);
    }
  }
  return { width: w, height: h, left: left, top: top, alpha: alpha };
}

// ---------------------------------------------------------------------------
// TrueType glyph points

class PointBuf {
  xs: Float64Array = new Float64Array(512);
  ys: Float64Array = new Float64Array(512);
  on: Uint8Array = new Uint8Array(512);
  np = 0;
  ends: Int32Array = new Int32Array(64);
  nc = 0;

  reset(): void { this.np = 0; this.nc = 0; }

  reservePoints(k: number): void {
    const need = this.np + k;
    if (need <= this.xs.length) return;
    let cap = this.xs.length * 2;
    while (cap < need) cap *= 2;
    const nx = new Float64Array(cap); nx.set(this.xs); this.xs = nx;
    const ny = new Float64Array(cap); ny.set(this.ys); this.ys = ny;
    const no = new Uint8Array(cap); no.set(this.on); this.on = no;
  }

  reserveContours(k: number): void {
    const need = this.nc + k;
    if (need <= this.ends.length) return;
    let cap = this.ends.length * 2;
    while (cap < need) cap *= 2;
    const ne = new Int32Array(cap); ne.set(this.ends); this.ends = ne;
  }
}

const PTS = new PointBuf();

function emitPoints(p: PointBuf, sink: PathSink): void {
  const xs = p.xs, ys = p.ys, on = p.on, ends = p.ends;
  const nc = p.nc;
  let s = 0;
  for (let c = 0; c < nc; c++) {
    const e = ends[c];
    const n = e - s + 1;
    if (n >= 2) {
      let startX: number, startY: number, i0: number, i1: number;
      if (on[s] !== 0) { startX = xs[s]; startY = ys[s]; i0 = s + 1; i1 = e; }
      else if (on[e] !== 0) { startX = xs[e]; startY = ys[e]; i0 = s; i1 = e - 1; }
      else { startX = 0.5 * (xs[s] + xs[e]); startY = 0.5 * (ys[s] + ys[e]); i0 = s; i1 = e; }
      sink.moveTo(startX, startY);
      let pending = false;
      let qx = 0, qy = 0;
      for (let i = i0; i <= i1; i++) {
        const x = xs[i], y = ys[i];
        if (on[i] !== 0) {
          if (pending) { sink.quadTo(qx, qy, x, y); pending = false; }
          else sink.lineTo(x, y);
        } else {
          if (pending) sink.quadTo(qx, qy, 0.5 * (qx + x), 0.5 * (qy + y));
          qx = x; qy = y; pending = true;
        }
      }
      if (pending) sink.quadTo(qx, qy, startX, startY);
      else sink.lineTo(startX, startY);
      sink.close();
    }
    s = e + 1;
  }
}

// ---------------------------------------------------------------------------
// CFF

class CffIndex {
  d: Uint8Array;
  count: number;
  offSize: number;
  offBase: number;
  dataBase: number;
  end: number;

  constructor(d: Uint8Array, pos: number) {
    this.d = d;
    if (pos + 2 > d.length) throw new Error("ttf: CFF INDEX out of bounds");
    this.count = u16(d, pos);
    if (this.count === 0) {
      this.offSize = 0; this.offBase = pos + 2; this.dataBase = pos + 2; this.end = pos + 2;
    } else {
      this.offSize = d[pos + 2];
      if (this.offSize < 1 || this.offSize > 4) throw new Error("ttf: CFF INDEX has bad offSize " + this.offSize);
      this.offBase = pos + 3;
      this.dataBase = this.offBase + (this.count + 1) * this.offSize - 1;
      this.end = this.dataBase + this.off(this.count);
      if (this.end > d.length) throw new Error("ttf: CFF INDEX data out of bounds");
    }
  }

  off(i: number): number {
    const d = this.d;
    const os = this.offSize;
    let p = this.offBase + i * os;
    let v = 0;
    for (let k = 0; k < os; k++) v = v * 256 + d[p + k];
    return v;
  }

  start(i: number): number { return this.dataBase + this.off(i); }
  stop(i: number): number { return this.dataBase + this.off(i + 1); }
}

function emptyIndex(d: Uint8Array): CffIndex {
  // a count-0 INDEX positioned at a place whose first two bytes we do not read
  const z = new Uint8Array(2);
  const ix = new CffIndex(z, 0);
  ix.d = d;
  return ix;
}

function subrBias(count: number): number { return count < 1240 ? 107 : count < 33900 ? 1131 : 32768; }

/** Parse a CFF DICT; escaped operators (12 x) are keyed 1200 + x. */
function parseDict(d: Uint8Array, start: number, end: number): Map<number, number[]> {
  const out = new Map<number, number[]>();
  let ops: number[] = [];
  let p = start;
  while (p < end) {
    const b0 = d[p];
    if (b0 <= 21) {
      let op = b0;
      p++;
      if (b0 === 12) { op = 1200 + d[p]; p++; }
      out.set(op, ops);
      ops = [];
    } else if (b0 === 28) { ops.push(i16(d, p + 1)); p += 3; }
    else if (b0 === 29) { ops.push(i32(d, p + 1)); p += 5; }
    else if (b0 === 30) {
      let s = "";
      p++;
      let done = false;
      while (!done && p < end) {
        const byte = d[p++];
        for (let k = 0; k < 2; k++) {
          const nib = k === 0 ? byte >> 4 : byte & 15;
          if (nib <= 9) s += String.fromCharCode(48 + nib);
          else if (nib === 10) s += ".";
          else if (nib === 11) s += "E";
          else if (nib === 12) s += "E-";
          else if (nib === 14) s += "-";
          else if (nib === 15) { done = true; break; }
        }
      }
      ops.push(parseFloat(s));
    } else if (b0 >= 32 && b0 <= 246) { ops.push(b0 - 139); p++; }
    else if (b0 >= 247 && b0 <= 250) { ops.push((b0 - 247) * 256 + d[p + 1] + 108); p += 2; }
    else if (b0 >= 251 && b0 <= 254) { ops.push(-(b0 - 251) * 256 - d[p + 1] - 108); p += 2; }
    else throw new Error("ttf: bad CFF DICT byte " + b0);
  }
  return out;
}

function dictNum(m: Map<number, number[]>, op: number, def: number): number {
  const v = m.get(op);
  return v !== undefined && v.length > 0 ? v[0] : def;
}

class CffFont {
  d: Uint8Array;
  charStrings: CffIndex;
  gsubrs: CffIndex;
  gbias: number;
  // non-CID: one local subrs; CID: per FD
  localSubrs: CffIndex[] = [];
  localBias: number[] = [];
  fdSelect = -1; // offset of FDSelect, or -1 when not CID-keyed
  numGlyphs: number;
  /** FontMatrix a b c d (translation ignored) */
  fm0 = 0.001; fm1 = 0; fm2 = 0; fm3 = 0.001;

  constructor(d: Uint8Array, cff: number, numGlyphs: number) {
    this.d = d;
    this.numGlyphs = numGlyphs;
    const major = d[cff];
    if (major !== 1) throw new Error("ttf: CFF version " + major + " is not supported (CFF2 variable outlines are missing)");
    const hdrSize = d[cff + 2];
    const names = new CffIndex(d, cff + hdrSize);
    const tops = new CffIndex(d, names.end);
    const strings = new CffIndex(d, tops.end);
    this.gsubrs = new CffIndex(d, strings.end);
    this.gbias = subrBias(this.gsubrs.count);
    if (tops.count < 1) throw new Error("ttf: CFF has no Top DICT");
    const top = parseDict(d, tops.start(0), tops.stop(0));
    if (dictNum(top, 1206, 2) !== 2) throw new Error("ttf: CFF CharstringType " + dictNum(top, 1206, 2) + " is not supported (only Type 2)");
    const fm = top.get(1207);
    if (fm !== undefined && fm.length >= 4) { this.fm0 = fm[0]; this.fm1 = fm[1]; this.fm2 = fm[2]; this.fm3 = fm[3]; }
    const csOff = top.get(17);
    if (csOff === undefined) throw new Error("ttf: CFF has no CharStrings");
    this.charStrings = new CffIndex(d, cff + csOff[0]);
    if (top.has(1230)) {
      // CID-keyed: FDArray of font DICTs each with a Private DICT, FDSelect maps glyph -> FD
      const fdaOff = top.get(1236);
      const fdsOff = top.get(1237);
      if (fdaOff === undefined || fdsOff === undefined) throw new Error("ttf: CID-keyed CFF without FDArray/FDSelect");
      const fda = new CffIndex(d, cff + fdaOff[0]);
      for (let i = 0; i < fda.count; i++) {
        const fd = parseDict(d, fda.start(i), fda.stop(i));
        this.addPrivate(cff, fd);
      }
      this.fdSelect = cff + fdsOff[0];
      const fmt = d[this.fdSelect];
      if (fmt !== 0 && fmt !== 3) throw new Error("ttf: CFF FDSelect format " + fmt + " is not supported");
    } else {
      this.addPrivate(cff, top);
    }
  }

  private addPrivate(cff: number, dict: Map<number, number[]>): void {
    const pr = dict.get(18);
    if (pr === undefined || pr.length < 2 || pr[0] === 0) {
      this.localSubrs.push(emptyIndex(this.d)); this.localBias.push(0);
      return;
    }
    const pStart = cff + pr[1];
    const priv = parseDict(this.d, pStart, pStart + pr[0]);
    const subrs = priv.get(19);
    if (subrs === undefined) { this.localSubrs.push(emptyIndex(this.d)); this.localBias.push(0); return; }
    const ix = new CffIndex(this.d, pStart + subrs[0]);
    this.localSubrs.push(ix);
    this.localBias.push(subrBias(ix.count));
  }

  fdOf(g: number): number {
    if (this.fdSelect < 0) return 0;
    const d = this.d;
    const p = this.fdSelect;
    if (d[p] === 0) return d[p + 1 + g];
    const nRanges = u16(d, p + 1);
    let lo = 0, hi = nRanges - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const r = p + 3 + mid * 3;
      const first = u16(d, r);
      const next = u16(d, r + 3); // the following range's first (or the sentinel)
      if (g < first) hi = mid - 1;
      else if (g >= next) lo = mid + 1;
      else return d[r + 2];
    }
    throw new Error("ttf: glyph " + g + " not covered by CFF FDSelect");
  }

  draw(g: number, sink: PathSink): void {
    const fd = this.fdOf(g);
    if (fd >= this.localSubrs.length) throw new Error("ttf: CFF FD index " + fd + " out of range");
    T2.reset(this, sink, this.localSubrs[fd], this.localBias[fd]);
    T2.run(this.charStrings.start(g), this.charStrings.stop(g), 0);
    sink.close();
  }
}

class Type2 {
  font: CffFont | null = null;
  sink: PathSink = SINK;
  lsubrs: CffIndex | null = null;
  lbias = 0;
  st: Float64Array = new Float64Array(64);
  sp = 0;
  trans: Float64Array = new Float64Array(32);
  x = 0; y = 0;
  nStems = 0;
  haveWidth = false;
  done = false;
  open = false;

  reset(font: CffFont, sink: PathSink, lsubrs: CffIndex, lbias: number): void {
    this.font = font; this.sink = sink; this.lsubrs = lsubrs; this.lbias = lbias;
    this.sp = 0; this.x = 0; this.y = 0; this.nStems = 0; this.haveWidth = false; this.done = false; this.open = false;
  }

  private push(v: number): void {
    if (this.sp >= 48) throw new Error("ttf: CFF charstring stack overflow");
    this.st[this.sp++] = v;
  }

  private moveTo(): void { this.sink.moveTo(this.x, this.y); this.open = true; }
  private lineTo(): void {
    if (!this.open) this.moveTo();
    this.sink.lineTo(this.x, this.y);
  }
  private curve(x1: number, y1: number, x2: number, y2: number, x3: number, y3: number): void {
    if (!this.open) this.moveTo();
    this.sink.cubicTo(x1, y1, x2, y2, x3, y3);
    this.x = x3; this.y = y3;
  }

  private stems(): void {
    if (!this.haveWidth && (this.sp & 1) === 1) { /* leading width */ }
    this.nStems += this.sp >> 1;
    this.haveWidth = true;
    this.sp = 0;
  }

  run(start: number, end: number, depth: number): void {
    if (depth > 10) throw new Error("ttf: CFF subroutine nesting too deep");
    const font = this.font;
    if (font === null) throw new Error("ttf: CFF interpreter not initialized");
    const d = font.d;
    const st = this.st;
    let p = start;
    while (p < end) {
      const b0 = d[p];
      if (b0 >= 32) {
        if (b0 <= 246) { this.push(b0 - 139); p += 1; }
        else if (b0 <= 250) { this.push((b0 - 247) * 256 + d[p + 1] + 108); p += 2; }
        else if (b0 <= 254) { this.push(-(b0 - 251) * 256 - d[p + 1] - 108); p += 2; }
        else { this.push(i32(d, p + 1) / 65536); p += 5; }
        continue;
      }
      if (b0 === 28) { this.push(i16(d, p + 1)); p += 3; continue; }
      p++;
      const sp = this.sp;
      switch (b0) {
        case 1: case 3: case 18: case 23: // hstem vstem hstemhm vstemhm
          this.stems();
          break;
        case 19: case 20: { // hintmask cntrmask (pending args are an implied vstem)
          this.stems();
          p += (this.nStems + 7) >> 3;
          break;
        }
        case 21: { // rmoveto
          if (this.open) this.sink.close();
          this.x += st[sp - 2]; this.y += st[sp - 1];
          this.moveTo(); this.haveWidth = true; this.sp = 0;
          break;
        }
        case 22: { // hmoveto
          if (this.open) this.sink.close();
          this.x += st[sp - 1];
          this.moveTo(); this.haveWidth = true; this.sp = 0;
          break;
        }
        case 4: { // vmoveto
          if (this.open) this.sink.close();
          this.y += st[sp - 1];
          this.moveTo(); this.haveWidth = true; this.sp = 0;
          break;
        }
        case 5: { // rlineto
          for (let i = 0; i + 1 < sp; i += 2) { this.x += st[i]; this.y += st[i + 1]; this.lineTo(); }
          this.sp = 0;
          break;
        }
        case 6: case 7: { // hlineto vlineto
          let horiz = b0 === 6;
          for (let i = 0; i < sp; i++) {
            if (horiz) this.x += st[i]; else this.y += st[i];
            this.lineTo();
            horiz = !horiz;
          }
          this.sp = 0;
          break;
        }
        case 8: { // rrcurveto
          for (let i = 0; i + 5 < sp; i += 6) this.rr(i);
          this.sp = 0;
          break;
        }
        case 24: { // rcurveline
          let i = 0;
          for (; i + 5 < sp - 2; i += 6) this.rr(i);
          this.x += st[i]; this.y += st[i + 1]; this.lineTo();
          this.sp = 0;
          break;
        }
        case 25: { // rlinecurve
          let i = 0;
          for (; i + 1 < sp - 6; i += 2) { this.x += st[i]; this.y += st[i + 1]; this.lineTo(); }
          this.rr(i);
          this.sp = 0;
          break;
        }
        case 26: { // vvcurveto
          let i = 0;
          let dx1 = 0;
          if ((sp & 1) === 1) { dx1 = st[0]; i = 1; }
          for (; i + 3 < sp; i += 4) {
            const x1 = this.x + dx1, y1 = this.y + st[i];
            const x2 = x1 + st[i + 1], y2 = y1 + st[i + 2];
            this.curve(x1, y1, x2, y2, x2, y2 + st[i + 3]);
            dx1 = 0;
          }
          this.sp = 0;
          break;
        }
        case 27: { // hhcurveto
          let i = 0;
          let dy1 = 0;
          if ((sp & 1) === 1) { dy1 = st[0]; i = 1; }
          for (; i + 3 < sp; i += 4) {
            const x1 = this.x + st[i], y1 = this.y + dy1;
            const x2 = x1 + st[i + 1], y2 = y1 + st[i + 2];
            this.curve(x1, y1, x2, y2, x2 + st[i + 3], y2);
            dy1 = 0;
          }
          this.sp = 0;
          break;
        }
        case 30: case 31: { // vhcurveto hvcurveto
          let horiz = b0 === 31;
          let i = 0;
          while (i + 3 < sp) {
            const last = sp - i === 5;
            const df = last ? st[i + 4] : 0;
            if (horiz) {
              const x1 = this.x + st[i], y1 = this.y;
              const x2 = x1 + st[i + 1], y2 = y1 + st[i + 2];
              this.curve(x1, y1, x2, y2, x2 + df, y2 + st[i + 3]);
            } else {
              const x1 = this.x, y1 = this.y + st[i];
              const x2 = x1 + st[i + 1], y2 = y1 + st[i + 2];
              this.curve(x1, y1, x2, y2, x2 + st[i + 3], y2 + df);
            }
            i += last ? 5 : 4;
            horiz = !horiz;
          }
          this.sp = 0;
          break;
        }
        case 10: { // callsubr
          if (sp < 1) throw new Error("ttf: CFF callsubr with empty stack");
          const ls = this.lsubrs;
          if (ls === null) throw new Error("ttf: CFF callsubr without local subrs");
          const idx = st[sp - 1] + this.lbias;
          this.sp = sp - 1;
          if (idx < 0 || idx >= ls.count) throw new Error("ttf: CFF local subr " + idx + " out of range");
          this.run(ls.start(idx), ls.stop(idx), depth + 1);
          if (this.done) return;
          break;
        }
        case 29: { // callgsubr
          if (sp < 1) throw new Error("ttf: CFF callgsubr with empty stack");
          const gs = font.gsubrs;
          const idx = st[sp - 1] + font.gbias;
          this.sp = sp - 1;
          if (idx < 0 || idx >= gs.count) throw new Error("ttf: CFF global subr " + idx + " out of range");
          this.run(gs.start(idx), gs.stop(idx), depth + 1);
          if (this.done) return;
          break;
        }
        case 11: // return
          return;
        case 14: { // endchar
          if (!this.haveWidth && (sp === 1 || sp === 5)) { /* leading width */ }
          if (sp >= 4) throw new Error("ttf: CFF endchar accent composition (seac) is not supported");
          if (this.open) this.sink.close();
          this.open = false;
          this.done = true;
          this.sp = 0;
          return;
        }
        case 12: {
          const b1 = d[p];
          p++;
          this.escape(b1);
          break;
        }
        case 15: case 16:
          throw new Error("ttf: CFF2 operators (vsindex/blend) are not supported");
        default:
          throw new Error("ttf: CFF charstring operator " + b0 + " is not supported");
      }
    }
  }

  private rr(i: number): void {
    const st = this.st;
    const x1 = this.x + st[i], y1 = this.y + st[i + 1];
    const x2 = x1 + st[i + 2], y2 = y1 + st[i + 3];
    this.curve(x1, y1, x2, y2, x2 + st[i + 4], y2 + st[i + 5]);
  }

  private escape(op: number): void {
    const st = this.st;
    const sp = this.sp;
    switch (op) {
      case 35: { // flex
        if (sp < 13) throw new Error("ttf: CFF flex needs 13 args");
        this.rr(0); this.rr(6); this.sp = 0;
        return;
      }
      case 34: { // hflex: dx1 dx2 dy2 dx3 dx4 dx5 dx6
        if (sp < 7) throw new Error("ttf: CFF hflex needs 7 args");
        const y0 = this.y;
        const x1 = this.x + st[0], y1 = y0;
        const x2 = x1 + st[1], y2 = y1 + st[2];
        const x3 = x2 + st[3], y3 = y2;
        this.curve(x1, y1, x2, y2, x3, y3);
        const x4 = x3 + st[4], y4 = y3;
        const x5 = x4 + st[5], y5 = y0;
        this.curve(x4, y4, x5, y5, x5 + st[6], y0);
        this.sp = 0;
        return;
      }
      case 36: { // hflex1: dx1 dy1 dx2 dy2 dx3 dx4 dx5 dy5 dx6
        if (sp < 9) throw new Error("ttf: CFF hflex1 needs 9 args");
        const y0 = this.y;
        const x1 = this.x + st[0], y1 = y0 + st[1];
        const x2 = x1 + st[2], y2 = y1 + st[3];
        const x3 = x2 + st[4], y3 = y2;
        this.curve(x1, y1, x2, y2, x3, y3);
        const x4 = x3 + st[5], y4 = y3;
        const x5 = x4 + st[6], y5 = y4 + st[7];
        this.curve(x4, y4, x5, y5, x5 + st[8], y0);
        this.sp = 0;
        return;
      }
      case 37: { // flex1: dx1 dy1 .. dx5 dy5 d6
        if (sp < 11) throw new Error("ttf: CFF flex1 needs 11 args");
        const sx = this.x, sy = this.y;
        const x1 = sx + st[0], y1 = sy + st[1];
        const x2 = x1 + st[2], y2 = y1 + st[3];
        const x3 = x2 + st[4], y3 = y2 + st[5];
        this.curve(x1, y1, x2, y2, x3, y3);
        const x4 = x3 + st[6], y4 = y3 + st[7];
        const x5 = x4 + st[8], y5 = y4 + st[9];
        const dx = x5 - sx, dy = y5 - sy;
        if (Math.abs(dx) > Math.abs(dy)) this.curve(x4, y4, x5, y5, x5 + st[10], sy);
        else this.curve(x4, y4, x5, y5, sx, y5 + st[10]);
        this.sp = 0;
        return;
      }
      case 3: this.need(2, "and"); st[sp - 2] = (st[sp - 2] !== 0 && st[sp - 1] !== 0) ? 1 : 0; this.sp = sp - 1; return;
      case 4: this.need(2, "or"); st[sp - 2] = (st[sp - 2] !== 0 || st[sp - 1] !== 0) ? 1 : 0; this.sp = sp - 1; return;
      case 5: this.need(1, "not"); st[sp - 1] = st[sp - 1] === 0 ? 1 : 0; return;
      case 9: this.need(1, "abs"); st[sp - 1] = Math.abs(st[sp - 1]); return;
      case 10: this.need(2, "add"); st[sp - 2] = st[sp - 2] + st[sp - 1]; this.sp = sp - 1; return;
      case 11: this.need(2, "sub"); st[sp - 2] = st[sp - 2] - st[sp - 1]; this.sp = sp - 1; return;
      case 12: this.need(2, "div"); st[sp - 2] = st[sp - 2] / st[sp - 1]; this.sp = sp - 1; return;
      case 14: this.need(1, "neg"); st[sp - 1] = -st[sp - 1]; return;
      case 15: this.need(2, "eq"); st[sp - 2] = st[sp - 2] === st[sp - 1] ? 1 : 0; this.sp = sp - 1; return;
      case 18: this.need(1, "drop"); this.sp = sp - 1; return;
      case 20: { // put: val i
        this.need(2, "put");
        const i = st[sp - 1] | 0;
        if (i < 0 || i >= 32) throw new Error("ttf: CFF put index out of range");
        this.trans[i] = st[sp - 2]; this.sp = sp - 2;
        return;
      }
      case 21: { // get: i
        this.need(1, "get");
        const i = st[sp - 1] | 0;
        if (i < 0 || i >= 32) throw new Error("ttf: CFF get index out of range");
        st[sp - 1] = this.trans[i];
        return;
      }
      case 22: { // ifelse: s1 s2 v1 v2
        this.need(4, "ifelse");
        st[sp - 4] = st[sp - 2] <= st[sp - 1] ? st[sp - 4] : st[sp - 3];
        this.sp = sp - 3;
        return;
      }
      case 23: this.push(Math.random() * 0.99999 + 0.00001); return;
      case 24: this.need(2, "mul"); st[sp - 2] = st[sp - 2] * st[sp - 1]; this.sp = sp - 1; return;
      case 26: this.need(1, "sqrt"); st[sp - 1] = Math.sqrt(st[sp - 1]); return;
      case 27: this.need(1, "dup"); this.push(st[sp - 1]); return;
      case 28: { this.need(2, "exch"); const t = st[sp - 1]; st[sp - 1] = st[sp - 2]; st[sp - 2] = t; return; }
      case 29: { // index
        this.need(1, "index");
        let i = st[sp - 1] | 0;
        if (i < 0) i = 0;
        if (sp - 2 - i < 0) throw new Error("ttf: CFF index out of range");
        st[sp - 1] = st[sp - 2 - i];
        return;
      }
      case 30: { // roll: n j
        this.need(2, "roll");
        const n = st[sp - 2] | 0;
        let j = st[sp - 1] | 0;
        this.sp = sp - 2;
        if (n <= 0 || n > this.sp) throw new Error("ttf: CFF roll out of range");
        const base = this.sp - n;
        j = ((j % n) + n) % n;
        if (j !== 0) {
          const tmp = new Float64Array(n);
          for (let k = 0; k < n; k++) tmp[(k + j) % n] = st[base + k];
          for (let k = 0; k < n; k++) st[base + k] = tmp[k];
        }
        return;
      }
      default:
        throw new Error("ttf: CFF charstring operator 12 " + op + " is not supported");
    }
  }

  private need(k: number, name: string): void {
    if (this.sp < k) throw new Error("ttf: CFF " + name + " with too few operands");
  }
}

const T2 = new Type2();

// ---------------------------------------------------------------------------
// OpenType layout helpers (GPOS)

function coverageIndex(d: Uint8Array, cov: number, g: number): number {
  const fmt = u16(d, cov);
  if (fmt === 1) {
    let lo = 0, hi = u16(d, cov + 2) - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const v = u16(d, cov + 4 + mid * 2);
      if (v < g) lo = mid + 1; else if (v > g) hi = mid - 1; else return mid;
    }
    return -1;
  }
  if (fmt === 2) {
    let lo = 0, hi = u16(d, cov + 2) - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const r = cov + 4 + mid * 6;
      if (g < u16(d, r)) hi = mid - 1;
      else if (g > u16(d, r + 2)) lo = mid + 1;
      else return u16(d, r + 4) + g - u16(d, r);
    }
    return -1;
  }
  throw new Error("ttf: GPOS coverage format " + fmt + " is not supported");
}

function classOf(d: Uint8Array, cd: number, g: number): number {
  const fmt = u16(d, cd);
  if (fmt === 1) {
    const first = u16(d, cd + 2), count = u16(d, cd + 4);
    return g >= first && g < first + count ? u16(d, cd + 6 + (g - first) * 2) : 0;
  }
  if (fmt === 2) {
    let lo = 0, hi = u16(d, cd + 2) - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const r = cd + 4 + mid * 6;
      if (g < u16(d, r)) hi = mid - 1;
      else if (g > u16(d, r + 2)) lo = mid + 1;
      else return u16(d, r + 4);
    }
    return 0;
  }
  throw new Error("ttf: GPOS class definition format " + fmt + " is not supported");
}

function popcount16(v: number): number {
  let c = 0;
  for (let b = v; b !== 0; b = b >> 1) c += b & 1;
  return c;
}

/** Byte offset of XAdvance in a value record of this format, or -1 if absent. */
function xAdvanceOffset(vf: number): number { return (vf & 4) !== 0 ? 2 * popcount16(vf & 3) : -1; }

// ---------------------------------------------------------------------------
// Font file

export class FontFile {
  readonly unitsPerEm: number;
  readonly ascender: number;
  readonly descender: number;
  readonly lineGap: number;
  readonly familyName: string;
  /** nameID 1 (legacy family, e.g. "Helvetica Light"); familyName prefers nameID 16 */
  readonly legacyFamilyName: string;
  readonly styleName: string;
  readonly weight: number;
  /** OS/2 usWidthClass, 1 (ultra-condensed) .. 5 (normal) .. 9 (ultra-expanded) */
  readonly widthClass: number;
  readonly italic: boolean;
  readonly numGlyphs: number;
  /** "glyf" or "CFF" */
  readonly outlineFormat: string;

  private readonly d: Uint8Array;
  private readonly isCff: boolean;
  private readonly glyf: number;
  private readonly loca: number;
  private readonly locaLong: boolean;
  private readonly hmtx: number;
  private readonly numHMetrics: number;
  private readonly cffOff: number;
  private cffFont: CffFont | null = null;
  // cmap subtable offset and format (0 = none)
  private readonly cmapSub: number;
  private readonly cmapFmt: number;
  private readonly cmapSymbol: boolean;
  private readonly kernOff: number;
  private readonly gposOff: number;
  private kernReady = false;
  private gposSubs: number[] = []; // PairPos subtable offsets
  private gposLookupEnd: number[] = []; // per kern lookup: end index into gposSubs
  private kernSubs: number[] = []; // 'kern' subtable offsets (formats 0, 2, 3)
  private kernHeaders: number[] = []; // their header sizes (6 Microsoft, 8 Apple)
  private kernFormats: number[] = [];
  private kernLens: number[] = [];
  private kernGaps = "";
  private readonly hasKerx: boolean;
  private kernCache: Map<number, number> = new Map<number, number>();

  private constructor(bytes: Uint8Array, faceIndex: number) {
    const d = bytes;
    this.d = d;
    let base = 0;
    if (d.length >= 12 && tagAt(d, 0) === "ttcf") {
      const n = u32(d, 8);
      if (faceIndex < 0 || faceIndex >= n) throw new Error("ttf: face index " + faceIndex + " out of range (collection has " + n + " faces)");
      base = u32(d, 12 + faceIndex * 4);
    } else if (faceIndex !== 0) {
      throw new Error("ttf: face index " + faceIndex + " out of range (not a collection)");
    }
    if (d.length >= base + 4 && tagAt(d, base) === "typ1") throw new Error("ttf: Type 1 ('typ1') sfnt fonts are not supported");
    const kind = sfntKind(d, base);
    if (kind === 0) throw new Error("ttf: not a TrueType/OpenType font (unknown sfnt version)");
    const numTables = u16(d, base + 4);
    const tOff = new Map<string, number>();
    for (let i = 0; i < numTables; i++) {
      const r = base + 12 + i * 16;
      if (r + 16 > d.length) throw new Error("ttf: truncated table directory");
      const off = u32(d, r + 8), len = u32(d, r + 12);
      if (off + len > d.length) throw new Error("ttf: table '" + tagAt(d, r) + "' out of bounds");
      tOff.set(tagAt(d, r), off);
    }
    const req = (t: string): number => {
      const o = tOff.get(t);
      if (o === undefined) throw new Error("ttf: missing required '" + t + "' table");
      return o;
    };
    const head = req("head");
    const hhea = req("hhea");
    const maxp = req("maxp");
    this.unitsPerEm = u16(d, head + 18);
    this.numGlyphs = u16(d, maxp + 4);
    this.numHMetrics = u16(d, hhea + 34);
    this.hmtx = req("hmtx");
    if (this.numHMetrics < 1) throw new Error("ttf: hhea.numberOfHMetrics is 0");
    let asc = i16(d, hhea + 4), desc = i16(d, hhea + 6), gap = i16(d, hhea + 8);
    const macStyle = u16(d, head + 44);
    let weight = (macStyle & 1) !== 0 ? 700 : 400;
    let widthClass = 5;
    let italic = (macStyle & 2) !== 0;
    const os2 = tOff.get("OS/2");
    if (os2 !== undefined) {
      const wc = u16(d, os2 + 4);
      const wd = u16(d, os2 + 6);
      if (wd >= 1 && wd <= 9) widthClass = wd;
      if (wc >= 1 && wc <= 1000) weight = wc;
      const fsSel = u16(d, os2 + 62);
      if ((fsSel & 1) !== 0 || (fsSel & 512) !== 0) italic = true;
      if ((fsSel & 128) !== 0) { asc = i16(d, os2 + 68); desc = i16(d, os2 + 70); gap = i16(d, os2 + 72); }
    }
    this.ascender = asc; this.descender = desc; this.lineGap = gap;
    this.weight = weight; this.widthClass = widthClass;

    const name = tOff.get("name");
    const typo = name !== undefined ? readName(d, name, 16) : "";
    const fam = name !== undefined ? readName(d, name, 1) : "";
    const typoSub = name !== undefined ? readName(d, name, 17) : "";
    const sub = name !== undefined ? readName(d, name, 2) : "";
    this.familyName = typo !== "" ? typo : fam;
    this.legacyFamilyName = fam;
    this.styleName = typoSub !== "" ? typoSub : sub;
    // some faces (e.g. Avenir Next Ultra Light Italic) flag italic only in their name
    const sl = this.styleName.toLowerCase();
    if (sl.indexOf("italic") >= 0 || sl.indexOf("oblique") >= 0) italic = true;
    this.italic = italic;

    // outlines
    const glyf = tOff.get("glyf");
    const loca = tOff.get("loca");
    const cff = tOff.get("CFF ");
    if (glyf !== undefined && loca !== undefined) {
      this.isCff = false; this.glyf = glyf; this.loca = loca; this.cffOff = -1;
      this.locaLong = i16(d, head + 50) !== 0;
      this.outlineFormat = "glyf";
    } else if (cff !== undefined) {
      this.isCff = true; this.glyf = -1; this.loca = -1; this.cffOff = cff; this.locaLong = false;
      this.outlineFormat = "CFF";
    } else if (tOff.has("CFF2")) {
      throw new Error("ttf: CFF2 (variable CFF) outlines are not supported");
    } else {
      throw new Error("ttf: font has no glyf or CFF outlines (bitmap-only fonts such as sbix/CBDT are not supported)");
    }

    // cmap: prefer a full-Unicode format 12, then a BMP format 4, then 6/0
    const cmap = req("cmap");
    const nSub = u16(d, cmap + 2);
    let best = -1, bestScore = 0, bestFmt = 0, symbol = false;
    for (let i = 0; i < nSub; i++) {
      const r = cmap + 4 + i * 8;
      const pid = u16(d, r), eid = u16(d, r + 2);
      const so = cmap + u32(d, r + 4);
      if (so + 2 > d.length) continue;
      const fmt = u16(d, so);
      const unicode = pid === 0 || (pid === 3 && (eid === 1 || eid === 10));
      const sym = pid === 3 && eid === 0;
      let score = 0;
      if (unicode) {
        if (fmt === 12) score = 10;
        else if (fmt === 13) score = 9; // many-to-one (last-resort fonts)
        else if (fmt === 4) score = 8;
        else if (fmt === 6) score = 6;
        else if (fmt === 0) score = 4;
      } else if (sym && (fmt === 4 || fmt === 12)) score = 3;
      else if (pid === 1 && eid === 0 && (fmt === 0 || fmt === 6)) score = 1;
      if (score > bestScore) { bestScore = score; best = so; bestFmt = fmt; symbol = sym; }
    }
    if (best < 0) throw new Error("ttf: no supported cmap subtable (need Unicode format 4 or 12)");
    this.cmapSub = best; this.cmapFmt = bestFmt; this.cmapSymbol = symbol;

    const kern = tOff.get("kern");
    this.kernOff = kern !== undefined ? kern : -1;
    this.hasKerx = tOff.has("kerx");
    const gpos = tOff.get("GPOS");
    this.gposOff = gpos !== undefined ? gpos : -1;
  }

  static load(bytes: Uint8Array, faceIndex?: number): FontFile {
    return new FontFile(bytes, faceIndex === undefined ? 0 : faceIndex);
  }

  // ---- cmap ----

  glyphIndex(codePoint: number): number {
    let g = this.lookupCmap(codePoint);
    if (g === 0 && this.cmapSymbol && codePoint < 256) g = this.lookupCmap(0xf000 + codePoint);
    return g < this.numGlyphs ? g : 0;
  }

  private lookupCmap(cp: number): number {
    const d = this.d;
    const t = this.cmapSub;
    const fmt = this.cmapFmt;
    if (fmt === 4) {
      if (cp > 0xffff) return 0;
      const segX2 = u16(d, t + 6);
      const ends = t + 14;
      const starts = ends + segX2 + 2;
      const deltas = starts + segX2;
      const ranges = deltas + segX2;
      let lo = 0, hi = (segX2 >> 1) - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (u16(d, ends + mid * 2) < cp) lo = mid + 1; else hi = mid;
      }
      const i2 = lo * 2;
      const start = u16(d, starts + i2);
      if (cp < start || cp > u16(d, ends + i2)) return 0;
      const delta = u16(d, deltas + i2);
      const ro = u16(d, ranges + i2);
      if (ro === 0) return (cp + delta) & 0xffff;
      const gp = ranges + i2 + ro + 2 * (cp - start);
      if (gp + 2 > d.length) return 0;
      const gi = u16(d, gp);
      return gi === 0 ? 0 : (gi + delta) & 0xffff;
    }
    if (fmt === 12) {
      const n = u32(d, t + 12);
      let lo = 0, hi = n - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const r = t + 16 + mid * 12;
        if (cp < u32(d, r)) hi = mid - 1;
        else if (cp > u32(d, r + 4)) lo = mid + 1;
        else return u32(d, r + 8) + cp - u32(d, r);
      }
      return 0;
    }
    if (fmt === 13) {
      const n = u32(d, t + 12);
      let lo = 0, hi = n - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const r = t + 16 + mid * 12;
        if (cp < u32(d, r)) hi = mid - 1;
        else if (cp > u32(d, r + 4)) lo = mid + 1;
        else return u32(d, r + 8);
      }
      return 0;
    }
    if (fmt === 6) {
      const first = u16(d, t + 6), count = u16(d, t + 8);
      return cp >= first && cp < first + count ? u16(d, t + 10 + (cp - first) * 2) : 0;
    }
    if (fmt === 0) return cp < 256 ? d[t + 6 + cp] : 0;
    throw new Error("ttf: cmap format " + fmt + " is not supported");
  }

  has(codePoint: number): boolean { return this.glyphIndex(codePoint) !== 0; }

  // ---- metrics ----

  advance(glyph: number): number {
    const n = this.numHMetrics;
    return u16(this.d, this.hmtx + 4 * (glyph < n ? glyph : n - 1));
  }

  /** Left side bearing from hmtx, in font units. */
  leftSideBearing(glyph: number): number {
    const n = this.numHMetrics;
    if (glyph < n) return i16(this.d, this.hmtx + 4 * glyph + 2);
    return i16(this.d, this.hmtx + 4 * n + 2 * (glyph - n));
  }

  /** Width of a string in pixels at sizePx: advances plus kerning (no ligatures or other shaping). */
  measure(text: string, sizePx: number): number {
    let w = 0;
    let prev = -1;
    const len = text.length;
    for (let i = 0; i < len; i++) {
      let cp = text.charCodeAt(i);
      if (cp >= 0xd800 && cp < 0xdc00 && i + 1 < len) {
        const lo = text.charCodeAt(i + 1);
        if (lo >= 0xdc00 && lo < 0xe000) { cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00); i++; }
      }
      const g = this.glyphIndex(cp);
      if (prev >= 0) w += this.kerning(prev, g);
      w += this.advance(g);
      prev = g;
    }
    return w * sizePx / this.unitsPerEm;
  }

  // ---- kerning ----

  kerning(left: number, right: number): number {
    if (!this.kernReady) this.prepareKerning();
    const key = left * 65536 + right;
    const c = this.kernCache.get(key);
    if (c !== undefined) return c;
    let v = 0;
    if (this.gposLookupEnd.length > 0) v = this.gposKern(left, right);
    else if (this.kernSubs.length > 0) v = this.kernTable(left, right);
    this.kernCache.set(key, v);
    return v;
  }

  private kernTable(left: number, right: number): number {
    const d = this.d;
    const key = left * 65536 + right;
    let total = 0;
    const nt = this.kernSubs.length;
    for (let t = 0; t < nt; t++) {
      const fmt = this.kernFormats[t];
      const sub = this.kernSubs[t];
      const body = sub + this.kernHeaders[t];
      if (fmt === 0) {
        let lo = 0, hi = u16(d, body) - 1;
        const pairs = body + 8;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          const r = pairs + mid * 6;
          const k = u16(d, r) * 65536 + u16(d, r + 2);
          if (k < key) lo = mid + 1;
          else if (k > key) hi = mid - 1;
          else { total += i16(d, r + 4); break; }
        }
      } else if (fmt === 2) {
        // class-based 2D array; class values are byte offsets from the subtable start
        const arrayOff = u16(d, body + 6);
        const lt = sub + u16(d, body + 2), rt = sub + u16(d, body + 4);
        const lf = u16(d, lt), ln = u16(d, lt + 2);
        const rf = u16(d, rt), rn = u16(d, rt + 2);
        if (left < lf || left >= lf + ln || right < rf || right >= rf + rn) continue;
        const off = u16(d, lt + 4 + (left - lf) * 2) + u16(d, rt + 4 + (right - rf) * 2);
        if (off < arrayOff || off + 2 > this.kernLens[t]) continue;
        total += i16(d, sub + off);
      } else {
        // format 3: compact class-indexed array
        const glyphCount = u16(d, body);
        if (left >= glyphCount || right >= glyphCount) continue;
        const nValues = d[body + 2], nLeft = d[body + 3], nRight = d[body + 4];
        const values = body + 6;
        const leftClass = values + nValues * 2;
        const rightClass = leftClass + glyphCount;
        const index = rightClass + glyphCount;
        const lc = d[leftClass + left], rc = d[rightClass + right];
        if (lc >= nLeft || rc >= nRight) continue;
        const vi = d[index + lc * nRight + rc];
        if (vi < nValues) total += i16(d, values + vi * 2);
      }
    }
    return total;
  }

  private gposKern(left: number, right: number): number {
    const d = this.d;
    let total = 0;
    let si = 0;
    const nl = this.gposLookupEnd.length;
    for (let l = 0; l < nl; l++) {
      const end = this.gposLookupEnd[l];
      for (; si < end; si++) {
        const st = this.gposSubs[si];
        const fmt = u16(d, st);
        const ci = coverageIndex(d, st + u16(d, st + 2), left);
        if (ci < 0) continue;
        const vf1 = u16(d, st + 4), vf2 = u16(d, st + 6);
        const s1 = 2 * popcount16(vf1), s2 = 2 * popcount16(vf2);
        const xa = xAdvanceOffset(vf1);
        if (fmt === 1) {
          const ps = st + u16(d, st + 10 + ci * 2);
          const rec = 2 + s1 + s2;
          let lo = 0, hi = u16(d, ps) - 1;
          let found = -1;
          while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            const g2 = u16(d, ps + 2 + mid * rec);
            if (g2 < right) lo = mid + 1; else if (g2 > right) hi = mid - 1; else { found = ps + 2 + mid * rec + 2; break; }
          }
          if (found < 0) continue; // not this subtable: try the next
          if (xa >= 0) total += i16(d, found + xa);
          si = end;
          break;
        } else if (fmt === 2) {
          const c1 = classOf(d, st + u16(d, st + 8), left);
          const c2 = classOf(d, st + u16(d, st + 10), right);
          const n1 = u16(d, st + 12), n2 = u16(d, st + 14);
          if (c1 >= n1 || c2 >= n2) continue;
          if (xa >= 0) total += i16(d, st + 16 + (c1 * n2 + c2) * (s1 + s2) + xa);
          si = end;
          break;
        } else {
          throw new Error("ttf: GPOS PairPos format " + fmt + " is not supported");
        }
      }
      si = end;
    }
    return total;
  }

  private prepareKerning(): void {
    this.kernReady = true;
    const d = this.d;
    if (this.gposOff >= 0) this.prepareGpos();
    if (this.gposLookupEnd.length > 0) return;
    if (this.kernOff < 0) {
      if (this.hasKerx) this.kernGaps = "AAT 'kerx' table";
      return;
    }
    const k = this.kernOff;
    const ver = u16(d, k);
    const gaps: string[] = [];
    if (ver === 0) {
      const n = u16(d, k + 2);
      let p = k + 4;
      for (let i = 0; i < n; i++) {
        const len = u16(d, p + 2), cov = u16(d, p + 4);
        const fmt = cov >> 8;
        // horizontal, not minimum, not cross-stream, not override
        if ((cov & 1) !== 0 && (cov & 6) === 0) {
          if (fmt === 0 || fmt === 2) { this.kernSubs.push(p); this.kernHeaders.push(6); this.kernFormats.push(fmt); this.kernLens.push(len); }
          else gaps.push("'kern' subtable format " + fmt);
        }
        p += len;
      }
    } else if (ver === 1) {
      // Apple 'kern' 1.0: 32-bit version and count, 8-byte subtable headers
      const n = u32(d, k + 4);
      let p = k + 8;
      for (let i = 0; i < n; i++) {
        const len = u32(d, p), cov = u16(d, p + 4);
        const fmt = cov & 0xff;
        // horizontal (no 0x8000 vertical), no cross-stream (0x4000), no variation (0x2000)
        if ((cov & 0xe000) === 0) {
          if (fmt === 0 || fmt === 2 || fmt === 3) { this.kernSubs.push(p); this.kernHeaders.push(8); this.kernFormats.push(fmt); this.kernLens.push(len); }
          else gaps.push("'kern' subtable format " + fmt + (fmt === 1 ? " (AAT contextual state machine)" : ""));
        }
        p += len;
      }
    } else {
      gaps.push("'kern' table version " + ver);
    }
    if (this.hasKerx) gaps.push("AAT 'kerx' table");
    const uniq: string[] = [];
    for (const g of gaps) if (uniq.indexOf(g) < 0) uniq.push(g);
    this.kernGaps = uniq.join(", ");
  }

  /**
   * Kerning data in this font that kerning() does not apply ("" when none):
   * contextual AAT state-machine subtables ('kern' format 1, found in some
   * Arabic fonts) and AAT 'kerx' tables (some Indic and Hebrew fonts).
   */
  unsupportedKerning(): string {
    if (!this.kernReady) this.prepareKerning();
    return this.kernGaps;
  }

  private prepareGpos(): void {
    const d = this.d;
    const g = this.gposOff;
    const scriptList = g + u16(d, g + 4);
    const featureList = g + u16(d, g + 6);
    const lookupList = g + u16(d, g + 8);
    // pick the script: latn, else DFLT, else the first
    const nScripts = u16(d, scriptList);
    let script = -1;
    for (const want of ["latn", "DFLT"]) {
      for (let i = 0; i < nScripts && script < 0; i++) {
        const r = scriptList + 2 + i * 6;
        if (tagAt(d, r) === want) script = scriptList + u16(d, r + 4);
      }
      if (script >= 0) break;
    }
    if (script < 0 && nScripts > 0) script = scriptList + u16(d, scriptList + 2 + 4);
    const nFeatures = u16(d, featureList);
    const lookups: number[] = [];
    const addFeature = (fi: number): void => {
      if (fi >= nFeatures) return;
      const r = featureList + 2 + fi * 6;
      if (tagAt(d, r) !== "kern") return;
      const ft = featureList + u16(d, r + 4);
      const n = u16(d, ft + 2);
      for (let k = 0; k < n; k++) {
        const li = u16(d, ft + 4 + k * 2);
        if (lookups.indexOf(li) < 0) lookups.push(li);
      }
    };
    let langSys = -1;
    if (script >= 0) {
      const dl = u16(d, script);
      if (dl !== 0) langSys = script + dl;
      else if (u16(d, script + 2) > 0) langSys = script + u16(d, script + 4 + 4);
    }
    if (langSys >= 0) {
      const req = u16(d, langSys + 2);
      if (req !== 0xffff) addFeature(req);
      const n = u16(d, langSys + 4);
      for (let i = 0; i < n; i++) addFeature(u16(d, langSys + 6 + i * 2));
    } else {
      for (let i = 0; i < nFeatures; i++) addFeature(i);
    }
    lookups.sort((a, b) => a - b);
    const nLookups = u16(d, lookupList);
    for (const li of lookups) {
      if (li >= nLookups) continue;
      const lk = lookupList + u16(d, lookupList + 2 + li * 2);
      const type = u16(d, lk);
      const nSub = u16(d, lk + 4);
      for (let s = 0; s < nSub; s++) {
        let st = lk + u16(d, lk + 6 + s * 2);
        let t = type;
        if (t === 9) { t = u16(d, st + 2); st = st + u32(d, st + 4); }
        if (t === 2) this.gposSubs.push(st);
      }
      this.gposLookupEnd.push(this.gposSubs.length);
    }
    if (this.gposSubs.length === 0) this.gposLookupEnd = [];
  }

  // ---- outlines ----

  private locaOffset(g: number): number {
    return this.locaLong ? u32(this.d, this.loca + g * 4) : u16(this.d, this.loca + g * 2) * 2;
  }

  private loadGlyf(g: number, out: PointBuf, depth: number): void {
    if (depth > 16) throw new Error("ttf: composite glyph nesting too deep (glyph " + g + ")");
    if (g < 0 || g >= this.numGlyphs) throw new Error("ttf: component glyph " + g + " out of range");
    const d = this.d;
    const o0 = this.locaOffset(g), o1 = this.locaOffset(g + 1);
    if (o1 <= o0) return;
    const p = this.glyf + o0;
    const nc = i16(d, p);
    if (nc >= 0) {
      const base = out.np;
      if (nc === 0) return;
      const np = u16(d, p + 10 + (nc - 1) * 2) + 1;
      out.reserveContours(nc);
      out.reservePoints(np);
      for (let c = 0; c < nc; c++) out.ends[out.nc + c] = base + u16(d, p + 10 + c * 2);
      out.nc += nc;
      const insLen = u16(d, p + 10 + nc * 2);
      let q = p + 12 + nc * 2 + insLen;
      const on = out.on;
      // flags (stored in `on` temporarily as the raw flag byte)
      for (let i = 0; i < np;) {
        const f = d[q++];
        on[base + i] = f; i++;
        if ((f & 8) !== 0) {
          let r = d[q++];
          while (r > 0 && i < np) { on[base + i] = f; i++; r--; }
        }
      }
      const xs = out.xs, ys = out.ys;
      let v = 0;
      for (let i = 0; i < np; i++) {
        const f = on[base + i];
        if ((f & 2) !== 0) { const dx = d[q++]; v += (f & 16) !== 0 ? dx : -dx; }
        else if ((f & 16) === 0) { v += i16(d, q); q += 2; }
        xs[base + i] = v;
      }
      v = 0;
      for (let i = 0; i < np; i++) {
        const f = on[base + i];
        if ((f & 4) !== 0) { const dy = d[q++]; v += (f & 32) !== 0 ? dy : -dy; }
        else if ((f & 32) === 0) { v += i16(d, q); q += 2; }
        ys[base + i] = v;
        on[base + i] = f & 1;
      }
      out.np = base + np;
      return;
    }
    // composite
    const compStart = out.np;
    let q = p + 10;
    let flags = 0;
    do {
      flags = u16(d, q);
      const gi = u16(d, q + 2);
      q += 4;
      let a1: number, a2: number;
      if ((flags & 1) !== 0) {
        if ((flags & 2) !== 0) { a1 = i16(d, q); a2 = i16(d, q + 2); } else { a1 = u16(d, q); a2 = u16(d, q + 2); }
        q += 4;
      } else {
        if ((flags & 2) !== 0) { a1 = d[q] >= 128 ? d[q] - 256 : d[q]; a2 = d[q + 1] >= 128 ? d[q + 1] - 256 : d[q + 1]; }
        else { a1 = d[q]; a2 = d[q + 1]; }
        q += 2;
      }
      // x' = m0 x + m2 y, y' = m1 x + m3 y
      let m0 = 1, m1 = 0, m2 = 0, m3 = 1;
      if ((flags & 8) !== 0) { m0 = f2dot14(d, q); m3 = m0; q += 2; }
      else if ((flags & 0x40) !== 0) { m0 = f2dot14(d, q); m3 = f2dot14(d, q + 2); q += 4; }
      else if ((flags & 0x80) !== 0) { m0 = f2dot14(d, q); m1 = f2dot14(d, q + 2); m2 = f2dot14(d, q + 4); m3 = f2dot14(d, q + 6); q += 8; }
      const childStart = out.np;
      this.loadGlyf(gi, out, depth + 1);
      const end = out.np;
      const xs = out.xs, ys = out.ys;
      const transformed = m0 !== 1 || m1 !== 0 || m2 !== 0 || m3 !== 1;
      if (transformed) {
        for (let i = childStart; i < end; i++) {
          const x = xs[i], y = ys[i];
          xs[i] = m0 * x + m2 * y;
          ys[i] = m1 * x + m3 * y;
        }
      }
      let dx: number, dy: number;
      if ((flags & 2) !== 0) {
        dx = a1; dy = a2;
        if (transformed && (flags & 0x800) !== 0 && (flags & 0x1000) === 0) {
          const tx = m0 * dx + m2 * dy, ty = m1 * dx + m3 * dy;
          dx = tx; dy = ty;
        }
      } else {
        // point matching: parent point a1 (in this composite so far) meets child point a2
        const pi = compStart + a1, ci = childStart + a2;
        if (pi >= childStart || ci >= end) throw new Error("ttf: composite point-matching index out of range (glyph " + g + ")");
        dx = xs[pi] - xs[ci]; dy = ys[pi] - ys[ci];
      }
      if (dx !== 0 || dy !== 0) {
        for (let i = childStart; i < end; i++) { xs[i] += dx; ys[i] += dy; }
      }
    } while ((flags & 0x20) !== 0);
  }

  private cff(): CffFont {
    let c = this.cffFont;
    if (c === null) {
      c = new CffFont(this.d, this.cffOff, this.numGlyphs);
      this.cffFont = c;
    }
    return c;
  }

  /**
   * Antialiased coverage bitmap of a glyph at sizePx pixels per em (unhinted,
   * nonzero fill, exact area coverage). subpixelX shifts the outline right by a
   * fraction of a pixel before rasterizing (for subpixel positioning).
   *
   * dilatePx moves the outline outward by that many pixels per side before
   * filling. By default it is macDilation(sizePx), which reproduces the
   * stem weight of Chrome/Safari text on macOS (CoreText font smoothing);
   * pass 0 (or call setMacFontSmoothing(false)) for the bare outline, as
   * browsers draw it on Windows and Linux.
   */
  rasterize(glyph: number, sizePx: number, subpixelX?: number, dilatePx?: number): GlyphBitmap {
    if (glyph < 0 || glyph >= this.numGlyphs) throw new Error("ttf: glyph " + glyph + " out of range (font has " + this.numGlyphs + ")");
    const s = sizePx / this.unitsPerEm;
    const sx = subpixelX === undefined ? 0 : subpixelX;
    if (!this.isCff) {
      SINK.begin(s, 0, 0, -s, sx, 0);
      PTS.reset();
      this.loadGlyf(glyph, PTS, 0);
      emitPoints(PTS, SINK);
    } else {
      const c = this.cff();
      if (glyph >= c.charStrings.count) throw new Error("ttf: glyph " + glyph + " has no CFF charstring");
      // FontMatrix maps charstring units to em; scale em to pixels, flip y
      const k = sizePx;
      SINK.begin(c.fm0 * k, -c.fm1 * k, c.fm2 * k, -c.fm3 * k, sx, 0);
      c.draw(glyph, SINK);
    }
    SINK.close();
    const dil = dilatePx !== undefined ? dilatePx : DEFAULT_SMOOTHING ? macDilation(sizePx) : 0;
    return rasterizeSink(SINK, dil);
  }

  /**
   * A glyph's outline at sizePx pixels per em, flattened (within 1/32 px): one flat
   * [x0, y0, x1, y1, ...] array per closed contour, in pixels from the glyph origin on the
   * baseline, y down. For filling and stroking text along a path (canvas fillText/strokeText).
   */
  outline(glyph: number, sizePx: number): number[][] {
    if (glyph < 0 || glyph >= this.numGlyphs) throw new Error("ttf: glyph " + glyph + " out of range (font has " + this.numGlyphs + ")");
    const s = sizePx / this.unitsPerEm;
    if (!this.isCff) {
      SINK.begin(s, 0, 0, -s, 0, 0);
      PTS.reset();
      this.loadGlyf(glyph, PTS, 0);
      emitPoints(PTS, SINK);
    } else {
      const c = this.cff();
      if (glyph >= c.charStrings.count) throw new Error("ttf: glyph " + glyph + " has no CFF charstring");
      SINK.begin(c.fm0 * sizePx, -c.fm1 * sizePx, c.fm2 * sizePx, -c.fm3 * sizePx, 0, 0);
      c.draw(glyph, SINK);
    }
    SINK.close();
    const out: number[][] = [];
    let from = 0;
    for (let k = 0; k < SINK.nc; k++) {
      const end = SINK.ends[k];
      const poly: number[] = [];
      for (let i = from; i < end; i++) poly.push(SINK.pts[i * 2], SINK.pts[i * 2 + 1]);
      if (poly.length >= 6) out.push(poly);
      from = end;
    }
    return out;
  }
}

function readName(d: Uint8Array, name: number, id: number): string {
  const count = u16(d, name + 2);
  const strBase = name + u16(d, name + 4);
  let best = -1, bestScore = 0;
  for (let i = 0; i < count; i++) {
    const r = name + 6 + i * 12;
    if (u16(d, r + 6) !== id) continue;
    const pid = u16(d, r), eid = u16(d, r + 2), lang = u16(d, r + 4);
    let score = 0;
    if (pid === 3 && (eid === 1 || eid === 10)) score = lang === 0x409 ? 6 : 4;
    else if (pid === 0) score = 5;
    else if (pid === 1 && eid === 0) score = lang === 0 ? 3 : 1;
    if (score > bestScore) { bestScore = score; best = r; }
  }
  if (best < 0) return "";
  const pid = u16(d, best);
  const len = u16(d, best + 8);
  const off = strBase + u16(d, best + 10);
  if (off + len > d.length) return "";
  let s = "";
  if (pid === 1) {
    for (let i = 0; i < len; i++) {
      const c = d[off + i];
      s += c < 128 ? String.fromCharCode(c) : MAC_ROMAN_HIGH.charAt(c - 128);
    }
  } else {
    for (let i = 0; i + 1 < len; i += 2) s += String.fromCharCode(u16(d, off + i));
  }
  return s;
}

// ---------------------------------------------------------------------------
// System font lookup (macOS)

interface FaceInfo { path: string; faceIndex: number; family: string; legacy: string; style: string; weight: number; italic: boolean; stretch: number }

const FACE_CACHE = new Map<string, FaceInfo[]>();
let FONT_FILES: string[] | null = null;

function fontDirs(): string[] {
  const dirs = ["/System/Library/Fonts/", "/System/Library/Fonts/Supplemental/", "/Library/Fonts/"];
  let home = "";
  try { const h = process.env.HOME; if (h !== undefined) home = h; } catch { home = ""; }
  if (home !== "") dirs.push(home + "/Library/Fonts/");
  return dirs;
}

function fontFiles(): string[] {
  let files = FONT_FILES;
  if (files !== null) return files;
  files = [];
  for (const dir of fontDirs()) {
    if (!existsSync(dir)) continue;
    let names: string[] = [];
    try { names = readdirSync(dir); } catch { names = []; }
    for (const n of names) {
      const l = n.toLowerCase();
      if (l.endsWith(".ttf") || l.endsWith(".otf") || l.endsWith(".ttc")) files.push(dir + n);
    }
  }
  FONT_FILES = files;
  return files;
}

function norm(s: string): string {
  let o = "";
  const l = s.toLowerCase();
  for (let i = 0; i < l.length; i++) {
    const c = l.charAt(i);
    if (c !== " " && c !== "-" && c !== "_" && c !== "'" && c !== "\"") o += c;
  }
  return o;
}

function baseName(path: string): string {
  const slash = path.lastIndexOf("/");
  const b = path.substring(slash + 1);
  const dot = b.lastIndexOf(".");
  return dot > 0 ? b.substring(0, dot) : b;
}

/** Width class, also from the style name when OS/2 does not say ("Condensed" faces with usWidthClass 5). */
function stretchOf(f: FontFile): number {
  if (f.widthClass !== 5) return f.widthClass;
  const st = f.styleName.toLowerCase() + " " + f.familyName.toLowerCase();
  if (st.indexOf("condensed") >= 0 || st.indexOf("narrow") >= 0 || st.indexOf("compressed") >= 0) return 3;
  if (st.indexOf("expanded") >= 0 || st.indexOf("extended") >= 0) return 7;
  return 5;
}

function facesOf(path: string): FaceInfo[] {
  const cached = FACE_CACHE.get(path);
  if (cached !== undefined) return cached;
  const out: FaceInfo[] = [];
  try {
    const bytes = readFileSync(path);
    const n = faceCount(bytes);
    for (let i = 0; i < n; i++) {
      try {
        const f = FontFile.load(bytes, i);
        out.push({ path: path, faceIndex: i, family: f.familyName, legacy: f.legacyFamilyName, style: f.styleName, weight: f.weight, italic: f.italic, stretch: stretchOf(f) });
      } catch { /* a face we cannot read is not a candidate */ }
    }
  } catch { /* unreadable file: no candidates */ }
  FACE_CACHE.set(path, out);
  return out;
}

const STYLE_WORDS = ["thin", "ultralight", "extralight", "light", "regular", "book", "medium", "semibold", "demibold", "bold", "extrabold", "heavy", "black", "ultrablack", "italic", "oblique",
  "roman", "normal", "plain", "condensed", "narrow", "wide", "demi", "ultra", "extra", "semi", "upright"];

function onlyStyleWords(s: string): boolean {
  let rest = s;
  while (rest.length > 0) {
    let hit = false;
    for (const w of STYLE_WORDS) {
      if (rest.startsWith(w)) { rest = rest.substring(w.length); hit = true; break; }
    }
    if (!hit) return false;
  }
  return true;
}

/** Whether a face's family name belongs to the requested family ("Helvetica Light" belongs to "Helvetica"). */
function familyMatches(faceFamily: string, want: string): boolean {
  const f = norm(faceFamily);
  if (f === want) return true;
  if (!f.startsWith(want)) return false;
  return onlyStyleWords(f.substring(want.length));
}

// Generic CSS families and names whose files do not follow the family name, as Chrome on macOS resolves them.
const SYSTEM_UI = ["/System/Library/Fonts/SFNS.ttf", "/System/Library/Fonts/SFNSItalic.ttf"];
const SPECIAL_FILES = new Map<string, string[]>([
  ["systemui", SYSTEM_UI], ["applesystem", SYSTEM_UI], ["blinkmacsystemfont", SYSTEM_UI], ["uisansserif", SYSTEM_UI],
  ["sfpro", SYSTEM_UI], ["sfprotext", SYSTEM_UI], ["sfprodisplay", SYSTEM_UI], ["sfns", SYSTEM_UI],
  ["uimonospace", ["/System/Library/Fonts/SFNSMono.ttf", "/System/Library/Fonts/SFNSMonoItalic.ttf"]],
  ["sfmono", ["/System/Library/Fonts/SFNSMono.ttf", "/System/Library/Fonts/SFNSMonoItalic.ttf"]],
  ["uiserif", ["/System/Library/Fonts/NewYork.ttf", "/System/Library/Fonts/NewYorkItalic.ttf"]],
  ["uirounded", ["/System/Library/Fonts/SFNSRounded.ttf"]],
]);
const GENERIC = new Map<string, string>([
  ["serif", "Times"], ["sansserif", "Helvetica"], ["monospace", "Menlo"], ["cursive", "Apple Chancery"],
  ["fantasy", "Papyrus"], ["math", "STIX Two Math"], ["brushscriptmt", "Brush Script MT"],
]);
const FILE_PREFIX = new Map<string, string>([["brushscriptmt", "brushscript"], ["stixtwomath", "stixtwomath"]]);

function weightScore(w: number, want: number): number {
  if (w === want) return 0;
  if (want >= 400 && want <= 500) {
    if (w > want && w <= 500) return 1000 + (w - want);
    if (w < want) return 2000 + (want - w);
    return 3000 + (w - want);
  }
  if (want < 400) return w < want ? 1000 + (want - w) : 2000 + (w - want);
  return w > want ? 1000 + (w - want) : 2000 + (want - w);
}

/**
 * Font file on this Mac for a CSS family, nearest weight and style per CSS
 * font matching: generic families (serif, sans-serif, monospace, system-ui,
 * cursive, fantasy, ui-*) resolve as Chrome on macOS does; other names match
 * font files by name (/System/Library/Fonts, its Supplemental folder,
 * /Library/Fonts, ~/Library/Fonts). Returns null when no font has the family.
 * `weight` and `italic` in the result are the chosen face's own, so a caller
 * can synthesize bold or oblique when they differ from the request.
 */
export function findSystemFont(family: string, weight: number, italic: boolean): { path: string; faceIndex: number; weight: number; italic: boolean } | null {
  let key = norm(family);
  const special = SPECIAL_FILES.get(key);
  let faces: FaceInfo[] = [];
  if (special !== undefined) {
    for (const p of special) if (existsSync(p)) for (const f of facesOf(p)) faces.push(f);
  } else {
    const g = GENERIC.get(key);
    if (g !== undefined) key = norm(g);
    const fp = FILE_PREFIX.get(key);
    const prefix = fp !== undefined ? fp : key;
    for (const p of fontFiles()) {
      if (!norm(baseName(p)).startsWith(prefix)) continue;
      for (const f of facesOf(p)) {
        if (familyMatches(f.family, key) || familyMatches(f.legacy, key)) faces.push(f);
      }
    }
  }
  if (faces.length === 0) return null;
  let best: FaceInfo | null = null;
  let bestScore = 0;
  for (const f of faces) {
    // CSS font matching order: stretch (normal wanted), then style, then weight
    const st = f.stretch === 5 ? 0 : f.stretch < 5 ? 5 - f.stretch : 5 + f.stretch;
    // ties go to faces whose style is only style words: "Hoefler Text Regular" over "Hoefler Text Ornaments"
    const exact = onlyStyleWords(norm(f.style)) ? 0 : 1;
    const score = st * 1000000 + (f.italic === italic ? 0 : 100000) + weightScore(f.weight, weight) * 2 + exact;
    if (best === null || score < bestScore) { best = f; bestScore = score; }
  }
  if (best === null) return null;
  return { path: best.path, faceIndex: best.faceIndex, weight: best.weight, italic: best.italic };
}
