/**
 * A 2D canvas context that keeps RGBA bytes on the CPU: the page shows them (uploaded when they
 * changed) and WebGL and drawImage read them.
 *
 * CanvasRenderingContext2D's drawing: paths (moveTo, lineTo, quadratic and bezier curves, arc,
 * arcTo, ellipse, rect, closePath), fill with the nonzero or evenodd rule, stroke (lineWidth,
 * lineCap, round joins), clip, fillRect/strokeRect/clearRect, linear and radial gradients,
 * globalAlpha, globalCompositeOperation, shadows, affine transforms with save/restore,
 * drawImage, get/putImageData, and fillText/strokeText/measureText from the font's outlines
 * (no shaping: no ligatures).
 *
 * Paths are flattened to polygons in device space and filled by scanline with 4 sub-scanlines a
 * pixel and exact horizontal coverage, so edges are antialiased. Strokes become polygons (a quad
 * per segment, discs at joins and round caps) filled as a union. A clip is a coverage mask.
 * Hot loops follow Perry's rules (hoisted lengths, 2-argument Math.min/max, typed arrays).
 */

import type { FontFile } from "./text/ttf.ts";

export interface CanvasLike { width: number; height: number; data: Uint8ClampedArray | null; dirty?: boolean }

type Rgba = [number, number, number, number];

/**
 * CanvasGradient, in the user space at fill time: linear between two points, or radial between
 * two circles (r0 < 0 marks a linear one).
 */
export class Gradient {
  readonly stops: { offset: number; color: Rgba }[] = [];
  readonly x0: number; readonly y0: number; readonly x1: number; readonly y1: number;
  readonly r0: number; readonly r1: number;
  constructor(x0: number, y0: number, x1: number, y1: number, r0 = -1, r1 = -1) {
    this.x0 = x0; this.y0 = y0; this.x1 = x1; this.y1 = y1; this.r0 = r0; this.r1 = r1;
  }
  addColorStop(offset: number, color: string): void {
    this.stops.push({ offset: Math.min(1, Math.max(0, offset)), color: parseColor(color) });
    this.stops.sort((a, b) => a.offset - b.offset);
  }
}

type Paint = string | Gradient;

/** A clip: coverage (0..1) over its bounding box; everything outside it is clipped away. */
interface Clip { x0: number; y0: number; w: number; h: number; mask: Float32Array }

function clipAt(c: Clip, x: number, y: number): number {
  const cx = x - c.x0, cy = y - c.y0;
  return cx < 0 || cy < 0 || cx >= c.w || cy >= c.h ? 0 : (c.mask[cy * c.w + cx] ?? 0);
}

interface State {
  fillStyle: Paint; strokeStyle: Paint; lineWidth: number; lineCap: string; lineJoin: string;
  globalAlpha: number; font: string; textAlign: string; textBaseline: string;
  m: number[]; clip: Clip | null;
  op: string; shadowColor: string; shadowBlur: number; shadowOffsetX: number; shadowOffsetY: number; smoothing: boolean;
}

/** An image source's pixels: <img> and <canvas> (getImageDataForWebGL), ImageData, ImageBitmap-likes. */
export interface PixelSource { width: number; height: number; data: Uint8ClampedArray | Uint8Array }
function sourcePixels(src: unknown): PixelSource | null {
  const s = src as { getImageDataForWebGL?: () => PixelSource; data?: Uint8ClampedArray | Uint8Array | null; width?: number; height?: number };
  if (typeof s.getImageDataForWebGL === "function") return s.getImageDataForWebGL();
  if (s.data !== undefined && s.data !== null && typeof s.width === "number" && typeof s.height === "number") return { width: s.width, height: s.height, data: s.data };
  return null;
}

/** globalCompositeOperation as a number for the blend loop (0: source-over). */
const OPS: Record<string, number> = {
  "source-over": 0, "source-atop": 1, "destination-over": 2, "destination-out": 3, "destination-in": 4, "source-in": 5,
  "source-out": 6, "xor": 7, "copy": 8, "lighter": 9, "multiply": 10, "screen": 11, "darken": 12, "lighten": 13, "overlay": 14,
  "destination-atop": 15,
};
let OP = 0;

const SUB = 4;   // sub-scanlines per pixel row

export class Canvas2D {
  fillStyle: Paint = "#000000";
  strokeStyle: Paint = "#000000";
  lineWidth = 1;
  lineCap = "butt";
  lineJoin = "miter";
  globalAlpha = 1;
  font = "10px sans-serif";
  textAlign = "start";
  textBaseline = "alphabetic";
  globalCompositeOperation = "source-over";
  shadowColor = "rgba(0, 0, 0, 0)";
  shadowBlur = 0;
  shadowOffsetX = 0;
  shadowOffsetY = 0;
  imageSmoothingEnabled = true;
  imageSmoothingQuality = "low";
  filter = "none";
  readonly canvas: CanvasLike;
  // affine transform [a, b, c, d, e, f] (as in setTransform)
  private m = [1, 0, 0, 1, 0, 0];
  private clipMask: Clip | null = null;
  private stack: State[] = [];
  // the current path: closed polygons and the open subpath being built, all in device space
  private polys: number[][] = [];
  private closed: boolean[] = [];
  private cur: number[] = [];
  constructor(canvas: CanvasLike) { this.canvas = canvas; }

  // ------------------------------------------------------------ state

  save(): void {
    this.stack.push({
      fillStyle: this.fillStyle, strokeStyle: this.strokeStyle, lineWidth: this.lineWidth, lineCap: this.lineCap,
      lineJoin: this.lineJoin, globalAlpha: this.globalAlpha, font: this.font, textAlign: this.textAlign,
      textBaseline: this.textBaseline, m: this.m.slice(), clip: this.clipMask,
      op: this.globalCompositeOperation, shadowColor: this.shadowColor, shadowBlur: this.shadowBlur,
      shadowOffsetX: this.shadowOffsetX, shadowOffsetY: this.shadowOffsetY, smoothing: this.imageSmoothingEnabled,
    });
  }
  restore(): void {
    const s = this.stack.pop();
    if (s === undefined) return;
    this.fillStyle = s.fillStyle; this.strokeStyle = s.strokeStyle; this.lineWidth = s.lineWidth; this.lineCap = s.lineCap;
    this.lineJoin = s.lineJoin; this.globalAlpha = s.globalAlpha; this.font = s.font; this.textAlign = s.textAlign;
    this.textBaseline = s.textBaseline; this.m = s.m; this.clipMask = s.clip;
    this.globalCompositeOperation = s.op; this.shadowColor = s.shadowColor; this.shadowBlur = s.shadowBlur;
    this.shadowOffsetX = s.shadowOffsetX; this.shadowOffsetY = s.shadowOffsetY; this.imageSmoothingEnabled = s.smoothing;
  }
  translate(x: number, y: number): void { this.transform(1, 0, 0, 1, x, y); }
  scale(x: number, y: number): void { this.transform(x, 0, 0, y, 0, 0); }
  rotate(angle: number): void {
    const cos = Math.cos(angle), sin = Math.sin(angle);
    this.transform(cos, sin, -sin, cos, 0, 0);
  }
  transform(a2: number, b2: number, c2: number, d2: number, e2: number, f2: number): void {
    const m = this.m;
    const a = m[0] ?? 1, b = m[1] ?? 0, c = m[2] ?? 0, d = m[3] ?? 1, e = m[4] ?? 0, f = m[5] ?? 0;
    this.m = [a * a2 + c * b2, b * a2 + d * b2, a * c2 + c * d2, b * c2 + d * d2, a * e2 + c * f2 + e, b * e2 + d * f2 + f];
  }
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void { this.m = [a, b, c, d, e, f]; }
  resetTransform(): void { this.m = [1, 0, 0, 1, 0, 0]; }
  createLinearGradient(x0: number, y0: number, x1: number, y1: number): Gradient { return new Gradient(x0, y0, x1, y1); }
  createRadialGradient(x0: number, y0: number, r0: number, x1: number, y1: number, r1: number): Gradient {
    return new Gradient(x0, y0, x1, y1, Math.max(0, r0), Math.max(0, r1));
  }

  private px(x: number, y: number): number { const m = this.m; return (m[0] ?? 1) * x + (m[2] ?? 0) * y + (m[4] ?? 0); }
  private py(x: number, y: number): number { const m = this.m; return (m[1] ?? 0) * x + (m[3] ?? 1) * y + (m[5] ?? 0); }
  /** How much the transform scales lengths (for line widths and curve flattening). */
  private unit(): number { const m = this.m; return Math.sqrt(Math.abs((m[0] ?? 1) * (m[3] ?? 1) - (m[1] ?? 0) * (m[2] ?? 0))); }

  // ------------------------------------------------------------ path

  beginPath(): void { this.polys = []; this.closed = []; this.cur = []; }
  private flush(close: boolean): void {
    if (this.cur.length >= 4) { this.polys.push(this.cur); this.closed.push(close); }
    this.cur = [];
  }
  moveTo(x: number, y: number): void { this.flush(false); this.cur.push(this.px(x, y), this.py(x, y)); }
  lineTo(x: number, y: number): void {
    if (this.cur.length === 0) { this.moveTo(x, y); return; }
    this.cur.push(this.px(x, y), this.py(x, y));
  }
  closePath(): void {
    const n = this.cur.length;
    if (n < 2) return;
    const x = this.cur[0] ?? 0, y = this.cur[1] ?? 0;
    this.flush(true);
    this.cur.push(x, y);   // a new subpath starts where the closed one began
  }
  rect(x: number, y: number, w: number, h: number): void {
    this.moveTo(x, y); this.lineTo(x + w, y); this.lineTo(x + w, y + h); this.lineTo(x, y + h); this.closePath();
  }
  /** The last point, back in user space (curves start from it). */
  private last(): [number, number] {
    const n = this.cur.length;
    const X = this.cur[n - 2] ?? 0, Y = this.cur[n - 1] ?? 0;
    const m = this.m;
    const a = m[0] ?? 1, b = m[1] ?? 0, c = m[2] ?? 0, d = m[3] ?? 1, e = m[4] ?? 0, f = m[5] ?? 0;
    const det = a * d - b * c;
    if (det === 0) return [0, 0];
    return [(d * (X - e) - c * (Y - f)) / det, (a * (Y - f) - b * (X - e)) / det];
  }
  quadraticCurveTo(cx: number, cy: number, x: number, y: number): void {
    if (this.cur.length === 0) this.moveTo(cx, cy);
    const [x0, y0] = this.last();
    const n = Math.max(4, Math.min(64, Math.ceil(Math.hypot(x - x0, y - y0) * this.unit() / 3)));
    for (let i = 1; i <= n; i++) {
      const t = i / n, u = 1 - t;
      this.lineTo(u * u * x0 + 2 * u * t * cx + t * t * x, u * u * y0 + 2 * u * t * cy + t * t * y);
    }
  }
  bezierCurveTo(c1x: number, c1y: number, c2x: number, c2y: number, x: number, y: number): void {
    if (this.cur.length === 0) this.moveTo(c1x, c1y);
    const [x0, y0] = this.last();
    const n = Math.max(6, Math.min(96, Math.ceil(Math.hypot(x - x0, y - y0) * this.unit() / 3)));
    for (let i = 1; i <= n; i++) {
      const t = i / n, u = 1 - t;
      this.lineTo(u * u * u * x0 + 3 * u * u * t * c1x + 3 * u * t * t * c2x + t * t * t * x,
        u * u * u * y0 + 3 * u * u * t * c1y + 3 * u * t * t * c2y + t * t * t * y);
    }
  }
  arc(x: number, y: number, r: number, a0: number, a1: number, ccw = false): void { this.ellipse(x, y, r, r, 0, a0, a1, ccw); }
  /** A line toward (x1, y1), then an arc of radius r that turns toward (x2, y2). */
  arcTo(x1: number, y1: number, x2: number, y2: number, r: number): void {
    if (this.cur.length === 0) { this.moveTo(x1, y1); return; }
    const [x0, y0] = this.last();
    const ax = x0 - x1, ay = y0 - y1, bx = x2 - x1, by = y2 - y1;
    const la = Math.hypot(ax, ay), lb = Math.hypot(bx, by);
    const cross = ax * by - ay * bx;
    if (r <= 0 || la === 0 || lb === 0 || Math.abs(cross) < 1e-9) { this.lineTo(x1, y1); return; }
    // the arc touches both lines at distance d from the corner
    const angle = Math.acos(Math.min(1, Math.max(-1, (ax * bx + ay * by) / (la * lb))));
    const d = r / Math.tan(angle / 2);
    const tax = x1 + ax / la * d, tay = y1 + ay / la * d, tbx = x1 + bx / lb * d, tby = y1 + by / lb * d;
    // the center: r along the normal of the first line, on the side of the second
    const side = cross > 0 ? 1 : -1;
    const nx = -ay / la * side, ny = ax / la * side;
    const cx = tax - nx * r, cy = tay - ny * r;
    this.lineTo(tax, tay);
    const a0 = Math.atan2(tay - cy, tax - cx), a1 = Math.atan2(tby - cy, tbx - cx);
    let sweep = a1 - a0;
    while (sweep > Math.PI) sweep -= Math.PI * 2;
    while (sweep < -Math.PI) sweep += Math.PI * 2;
    this.ellipse(cx, cy, r, r, 0, a0, a0 + sweep, sweep < 0);
  }
  ellipse(x: number, y: number, rx: number, ry: number, rotation: number, a0: number, a1: number, ccw = false): void {
    let sweep = a1 - a0;
    const full = Math.PI * 2;
    if (!ccw && sweep < 0) sweep = sweep % full + full;
    if (ccw && sweep > 0) sweep = sweep % full - full;
    if (Math.abs(a1 - a0) >= full) sweep = ccw ? -full : full;
    const r = Math.max(rx, ry) * this.unit();
    const n = Math.max(8, Math.min(128, Math.ceil(Math.abs(sweep) * Math.max(2, Math.sqrt(r) * 2.5))));
    const cos = Math.cos(rotation), sin = Math.sin(rotation);
    for (let i = 0; i <= n; i++) {
      const t = a0 + sweep * i / n;
      const ex = Math.cos(t) * rx, ey = Math.sin(t) * ry;
      this.lineTo(x + ex * cos - ey * sin, y + ex * sin + ey * cos);
    }
  }

  /** The path's polygons (every subpath, closed for filling). */
  private fillPolys(): number[][] {
    const out: number[][] = [];
    const polys = this.polys, n = polys.length;
    for (let i = 0; i < n; i++) { const p = polys[i]; if (p !== undefined && p.length >= 6) out.push(p); }
    if (this.cur.length >= 6) out.push(this.cur);
    return out;
  }

  fill(rule: string = "nonzero"): void {
    this.paint(this.fillPolys(), rule === "evenodd", this.fillStyle);
  }
  stroke(): void {
    const all: number[][] = [];
    const polys = this.polys, n = polys.length;
    for (let i = 0; i < n; i++) { const p = polys[i]; if (p !== undefined) all.push(...strokePolys(p, this.closed[i] === true, this.lineWidth * this.unit(), this.lineCap)); }
    if (this.cur.length >= 4) all.push(...strokePolys(this.cur, false, this.lineWidth * this.unit(), this.lineCap));
    this.paint(all, false, this.strokeStyle);
  }
  clip(rule: string = "nonzero"): void {
    const W = this.canvas.width, H = this.canvas.height;
    const polys = this.fillPolys();
    // the clip's box: the path's bounds, inside the previous clip's
    let x0 = W, y0 = H, x1 = 0, y1 = 0;
    const np = polys.length;
    for (let i = 0; i < np; i++) {
      const p = polys[i];
      if (p === undefined) continue;
      const len = p.length;
      for (let j = 0; j < len; j += 2) {
        x0 = Math.min(x0, Math.floor(p[j] ?? 0)); x1 = Math.max(x1, Math.ceil(p[j] ?? 0) + 1);
        y0 = Math.min(y0, Math.floor(p[j + 1] ?? 0)); y1 = Math.max(y1, Math.ceil(p[j + 1] ?? 0) + 1);
      }
    }
    const old = this.clipMask;
    if (old !== null) { x0 = Math.max(x0, old.x0); y0 = Math.max(y0, old.y0); x1 = Math.min(x1, old.x0 + old.w); y1 = Math.min(y1, old.y0 + old.h); }
    x0 = Math.max(0, x0); y0 = Math.max(0, y0); x1 = Math.min(W, x1); y1 = Math.min(H, y1);
    const w = Math.max(0, x1 - x0), h = Math.max(0, y1 - y0);
    const clip: Clip = { x0, y0, w, h, mask: new Float32Array(Math.max(1, w * h)) };
    if (w > 0 && h > 0) {
      rasterize(polys, rule === "evenodd", W, H, (rx, y, cov, n) => {
        if (y < y0 || y >= y0 + h) return;
        for (let i = 0; i < n; i++) {
          const x = rx + i - x0;
          if (x < 0 || x >= w) continue;
          let v = cov[i] ?? 0;
          if (old !== null) v *= clipAt(old, rx + i, y);
          clip.mask[(y - y0) * w + x] = v;
        }
      }, clip);
    }
    this.clipMask = clip;
  }

  fillRect(x: number, y: number, w: number, h: number): void {
    const m = this.m;
    const plain = (m[0] ?? 1) === 1 && (m[1] ?? 0) === 0 && (m[2] ?? 0) === 0 && (m[3] ?? 1) === 1 && this.clipMask === null && typeof this.fillStyle === "string";
    const X = x + (m[4] ?? 0), Y = y + (m[5] ?? 0);
    if (plain && X === Math.round(X) && Y === Math.round(Y) && w === Math.round(w) && h === Math.round(h)) {
      this.solidRect(X, Y, w, h, parseColor(this.fillStyle as string));
      return;
    }
    const keep = [this.polys, this.closed, this.cur] as const;
    this.beginPath(); this.rect(x, y, w, h);
    this.paint(this.fillPolys(), false, this.fillStyle);
    [this.polys, this.closed, this.cur] = [keep[0], keep[1], keep[2]];
  }
  strokeRect(x: number, y: number, w: number, h: number): void {
    const keep = [this.polys, this.closed, this.cur] as const;
    this.beginPath(); this.rect(x, y, w, h); this.stroke();
    [this.polys, this.closed, this.cur] = [keep[0], keep[1], keep[2]];
  }
  clearRect(x: number, y: number, w: number, h: number): void {
    const data = this.pixels(), W = this.canvas.width, H = this.canvas.height;
    const m = this.m;
    const x0 = Math.max(0, Math.floor(x + (m[4] ?? 0))), y0 = Math.max(0, Math.floor(y + (m[5] ?? 0)));
    const x1 = Math.min(W, Math.ceil(x + w + (m[4] ?? 0))), y1 = Math.min(H, Math.ceil(y + h + (m[5] ?? 0)));
    for (let py = y0; py < y1; py++) for (let px = x0; px < x1; px++) {
      const k = (py * W + px) * 4;
      data[k] = 0; data[k + 1] = 0; data[k + 2] = 0; data[k + 3] = 0;
    }
  }

  // ------------------------------------------------------------ text (font outlines, text/ttf.ts)

  /** The font, size (px) and its vertical metrics (em) for this.font. */
  private textFont(): { font: FontFile; size: number; ascent: number; descent: number } {
    const f = parseFont(this.font);
    const font = canvasFont(f.family, f.weight, f.style);
    const em = font.unitsPerEm;
    return { font, size: f.size, ascent: font.ascender / em, descent: -font.descender / em };
  }

  measureText(text: string): TextMetrics2D {
    const { font, size, ascent, descent } = this.textFont();
    const width = font.measure(text, size);
    const top = this.baselineShift(size, ascent, descent);
    return {
      width,
      actualBoundingBoxLeft: 0, actualBoundingBoxRight: width,
      actualBoundingBoxAscent: ascent * size + top, actualBoundingBoxDescent: descent * size - top,
      fontBoundingBoxAscent: ascent * size + top, fontBoundingBoxDescent: descent * size - top,
    };
  }

  /** How far below y the baseline is, for textBaseline (em box from the font's ascent and descent, as Chrome). */
  private baselineShift(size: number, ascent: number, descent: number): number {
    const above = (ascent / (ascent + descent)) * size, below = size - above;
    switch (this.textBaseline) {
      case "top": return above;
      case "hanging": return above * 0.8;
      case "middle": return (above - below) / 2;
      case "bottom": case "ideographic": return -below;
      default: return 0;
    }
  }

  /** The text's glyph outlines in device space, placed by textAlign and textBaseline. */
  private textPolys(text: string, x: number, y: number, maxWidth?: number): number[][] {
    const { font, size, ascent, descent } = this.textFont();
    const width = font.measure(text, size);
    const squeeze = maxWidth !== undefined && maxWidth > 0 && width > maxWidth ? maxWidth / width : 1;
    const shown = width * squeeze;
    const align = this.textAlign;
    let left = x;
    if (align === "center") left = x - shown / 2;
    else if (align === "right" || align === "end") left = x - shown;
    const base = y + this.baselineShift(size, ascent, descent);
    const k = size / font.unitsPerEm;
    const out: number[][] = [];
    let pen = 0, prev = -1;
    for (const ch of text) {
      const g = font.glyphIndex(ch.codePointAt(0) ?? 0);
      if (prev >= 0) pen += font.kerning(prev, g) * k;
      for (const poly of font.outline(g, size)) {
        const p: number[] = new Array(poly.length);
        for (let i = 0; i < poly.length; i += 2) {
          const ux = left + (pen + poly[i]) * squeeze, uy = base + poly[i + 1];
          p[i] = this.px(ux, uy);
          p[i + 1] = this.py(ux, uy);
        }
        out.push(p);
      }
      pen += font.advance(g) * k;
      prev = g;
    }
    return out;
  }

  fillText(text: string, x: number, y: number, maxWidth?: number): void {
    this.paint(this.textPolys(text, x, y, maxWidth), false, this.fillStyle);
  }

  strokeText(text: string, x: number, y: number, maxWidth?: number): void {
    const all: number[][] = [];
    const w = this.lineWidth * this.unit();
    for (const p of this.textPolys(text, x, y, maxWidth)) all.push(...strokePolys(p, true, w, this.lineCap));
    this.paint(all, false, this.strokeStyle);
  }

  // ------------------------------------------------------------ pixels

  /** A copy of the pixels in a rectangle (device space, transform ignored, as in the browser). */
  /**
   * drawImage(image, dx, dy), (image, dx, dy, dw, dh) or (image, sx, sy, sw, sh, dx, dy, dw, dh):
   * the source rectangle onto the destination through the transform, sampled bilinearly
   * (nearest when imageSmoothingEnabled is false), at globalAlpha, through the clip, with the
   * composite operation.
   */
  drawImage(image: unknown, a: number, b: number, c?: number, d?: number, e?: number, f?: number, g?: number, h?: number): void {
    const src = sourcePixels(image);
    if (src === null) throw new Error("drawImage: not an image source this canvas can read");
    let sx = 0, sy = 0, sw = src.width, sh = src.height, dx = a, dy = b, dw = src.width, dh = src.height;
    if (e !== undefined) { sx = a; sy = b; sw = c ?? 0; sh = d ?? 0; dx = e; dy = f ?? 0; dw = g ?? 0; dh = h ?? 0; }
    else if (c !== undefined) { dw = c; dh = d ?? 0; }
    if (sw === 0 || sh === 0 || dw === 0 || dh === 0 || src.width === 0 || src.height === 0) return;
    const poly = [this.px(dx, dy), this.py(dx, dy), this.px(dx + dw, dy), this.py(dx + dw, dy),
      this.px(dx + dw, dy + dh), this.py(dx + dw, dy + dh), this.px(dx, dy + dh), this.py(dx, dy + dh)];
    OP = OPS[this.globalCompositeOperation] ?? 0;
    if (this.hasShadow()) this.shadow([poly], false);
    const data = this.pixels(), W = this.canvas.width, H = this.canvas.height;
    const clip = this.clipMask, alpha = this.globalAlpha;
    // device pixel -> user space (inverse transform) -> source texel
    const m = this.m;
    const ma = m[0] ?? 1, mb = m[1] ?? 0, mc = m[2] ?? 0, md = m[3] ?? 1, me = m[4] ?? 0, mf = m[5] ?? 0;
    const det = ma * md - mb * mc;
    if (det === 0) return;
    const ia = md / det, ib = -mb / det, ic = -mc / det, id = ma / det;
    const sxPer = sw / dw, syPer = sh / dh;
    const SW = src.width, SH = src.height, sd = src.data, smooth = this.imageSmoothingEnabled;
    const x0s = Math.max(0, Math.floor(Math.min(sx, sx + sw))), x1s = Math.min(SW - 1, Math.ceil(Math.max(sx, sx + sw)) - 1);
    const y0s = Math.max(0, Math.floor(Math.min(sy, sy + sh))), y1s = Math.min(SH - 1, Math.ceil(Math.max(sy, sy + sh)) - 1);
    // Unscaled at a whole-pixel offset, without a clip: each pixel is one texel, fully covered,
    // so the result is the general path's, without rasterizing or interpolating.
    const X0 = dx + me, Y0 = dy + mf;
    if (ma === 1 && mb === 0 && mc === 0 && md === 1 && clip === null && dw === sw && dh === sh && sw > 0 && sh > 0 &&
      X0 === Math.round(X0) && Y0 === Math.round(Y0) && sx === Math.round(sx) && sy === Math.round(sy) && sw === Math.round(sw) && sh === Math.round(sh)) {
      const px0 = Math.max(0, X0), py0 = Math.max(0, Y0), px1 = Math.min(W, X0 + sw), py1 = Math.min(H, Y0 + sh);
      for (let y = py0; y < py1; y++) {
        const ty = Math.min(y1s, Math.max(y0s, sy + y - Y0));
        let k = (y * W + px0) * 4;
        for (let x = px0; x < px1; x++) {
          const tx = Math.min(x1s, Math.max(x0s, sx + x - X0));
          const s = (ty * SW + tx) * 4;
          const aa = sd[s + 3];
          const seen = smooth && aa === 0 ? 0 : 1;
          const av = (aa / 255) * alpha * 1;
          if (av > 0 || OP !== 0) blend(data, k, sd[s] * seen, sd[s + 1] * seen, sd[s + 2] * seen, av);
          k += 4;
        }
      }
      return;
    }
    rasterize([poly], false, W, H, (x0, y, cov, n) => {
      let k = (y * W + x0) * 4;
      for (let i = 0; i < n; i++) {
        let v = cov[i] ?? 0;
        if (clip !== null) v *= clipAt(clip, x0 + i, y);
        if (v > 0) {
          const X = x0 + i + 0.5 - me, Y = y + 0.5 - mf;
          const ux = ia * X + ic * Y, uy = ib * X + id * Y;
          const tx = sx + (ux - dx) * sxPer, ty = sy + (uy - dy) * syPer;
          let r = 0, gg = 0, bb = 0, aa = 0;
          // Math.floor/min/max written out: this runs for every pixel. Same values, same order.
          if (smooth) {
            const fx = tx - 0.5, fy = ty - 0.5;
            let ix = fx | 0, iy = fy | 0;
            if (ix > fx) ix--;
            if (iy > fy) iy--;
            const wx = fx - ix, wy = fy - iy;
            for (let q = 0; q < 4; q++) {
              let px = ix + (q & 1), py = iy + (q >> 1);
              px = px < x0s ? x0s : px; px = px > x1s ? x1s : px;
              py = py < y0s ? y0s : py; py = py > y1s ? y1s : py;
              const w = ((q & 1) === 1 ? wx : 1 - wx) * ((q >> 1) === 1 ? wy : 1 - wy);
              const s = (py * SW + px) * 4, sa = sd[s + 3] * w;
              r += sd[s] * sa; gg += sd[s + 1] * sa; bb += sd[s + 2] * sa; aa += sa;
            }
            if (aa > 0) { r /= aa; gg /= aa; bb /= aa; }
          } else {
            let px = tx | 0, py = ty | 0;
            if (px > tx) px--;
            if (py > ty) py--;
            px = px < x0s ? x0s : px; px = px > x1s ? x1s : px;
            py = py < y0s ? y0s : py; py = py > y1s ? y1s : py;
            const s = (py * SW + px) * 4;
            r = sd[s]; gg = sd[s + 1]; bb = sd[s + 2]; aa = sd[s + 3];
          }
          const av = (aa / 255) * alpha * v;
          if (av > 0 || OP !== 0) blend(data, k, r, gg, bb, av);
        }
        k += 4;
      }
    }, clip);
  }

  /** For WebGL (texImage2D) and drawImage from this canvas: its pixels, rows from the top. */
  getImageDataForWebGL(): PixelSource { return { width: this.canvas.width, height: this.canvas.height, data: this.pixels() }; }

  getImageData(x: number, y: number, w: number, h: number): { width: number; height: number; data: Uint8ClampedArray } {
    const src = this.pixels(), W = this.canvas.width, H = this.canvas.height;
    const data = new Uint8ClampedArray(w * h * 4);
    for (let row = 0; row < h; row++) {
      const sy = y + row;
      if (sy < 0 || sy >= H) continue;
      for (let col = 0; col < w; col++) {
        const sx = x + col;
        if (sx < 0 || sx >= W) continue;
        const s = (sy * W + sx) * 4, d = (row * w + col) * 4;
        data[d] = src[s] ?? 0; data[d + 1] = src[s + 1] ?? 0; data[d + 2] = src[s + 2] ?? 0; data[d + 3] = src[s + 3] ?? 0;
      }
    }
    return { width: w, height: h, data };
  }
  /** Write pixels back unblended (no clip, alpha or transform, as in the browser). */
  putImageData(img: { width: number; height: number; data: Uint8ClampedArray }, x: number, y: number): void {
    const dst = this.pixels(), W = this.canvas.width, H = this.canvas.height;
    const w = img.width, h = img.height, src = img.data;
    for (let row = 0; row < h; row++) {
      const dy = y + row;
      if (dy < 0 || dy >= H) continue;
      for (let col = 0; col < w; col++) {
        const dx = x + col;
        if (dx < 0 || dx >= W) continue;
        const s = (row * w + col) * 4, d = (dy * W + dx) * 4;
        dst[d] = src[s] ?? 0; dst[d + 1] = src[s + 1] ?? 0; dst[d + 2] = src[s + 2] ?? 0; dst[d + 3] = src[s + 3] ?? 0;
      }
    }
  }
  createImageData(w: number, h: number): { width: number; height: number; data: Uint8ClampedArray } {
    return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
  }

  private pixels(): Uint8ClampedArray {
    const c = this.canvas;
    if (c.data === null || c.data.length !== c.width * c.height * 4) c.data = new Uint8ClampedArray(c.width * c.height * 4);
    c.dirty = true;
    return c.data;
  }

  /** An axis-aligned, pixel-aligned rectangle in one solid color: no coverage to compute. */
  private solidRect(x: number, y: number, w: number, h: number, color: Rgba): void {
    if (this.hasShadow()) {
      this.paint([[x, y, x + w, y, x + w, y + h, x, y + h]], false, `rgba(${color[0]},${color[1]},${color[2]},${color[3]})`);
      return;
    }
    // Every pixel of the rectangle is covered: each is blended as paint() would, at full coverage.
    OP = OPS[this.globalCompositeOperation] ?? 0;
    const data = this.pixels(), W = this.canvas.width, H = this.canvas.height;
    const x0 = Math.max(0, x), y0 = Math.max(0, y), x1 = Math.min(W, x + w), y1 = Math.min(H, y + h);
    const a = color[3] * this.globalAlpha;
    if (x1 <= x0 || y1 <= y0 || a <= 0) return;
    if (a >= 1 && OP === 0) {
      // opaque: write one row, copy it down (boards and backgrounds are mostly this)
      const r = color[0], g = color[1], b = color[2];
      const first = (y0 * W + x0) * 4, end = first + (x1 - x0) * 4;
      for (let k = first; k < end; k += 4) { data[k] = r; data[k + 1] = g; data[k + 2] = b; data[k + 3] = 255; }
      for (let py = y0 + 1; py < y1; py++) data.copyWithin((py * W + x0) * 4, first, end);
      return;
    }
    for (let py = y0; py < y1; py++) {
      let k = (py * W + x0) * 4;
      for (let px = x0; px < x1; px++) { blend(data, k, color[0], color[1], color[2], a); k += 4; }
    }
  }

  /** Fill polygons (device space) with a paint, through the clip, at globalAlpha. */
  private hasShadow(): boolean {
    return parseColor(this.shadowColor)[3] > 0 && (this.shadowBlur > 0 || this.shadowOffsetX !== 0 || this.shadowOffsetY !== 0);
  }

  /** The shape's shadow: its coverage, offset and blurred (a Gaussian, as three box blurs), in the shadow color. */
  private shadow(polys: number[][], evenodd: boolean): void {
    const CW = this.canvas.width, CH = this.canvas.height;
    const ox = this.shadowOffsetX, oy = this.shadowOffsetY;
    const sigma = this.shadowBlur / 2;
    const r = sigma > 0 ? Math.max(1, Math.round(sigma * 0.87)) : 0;
    // Only the shape's box and the reach of the blur (three passes of radius r): the mask is 0
    // everywhere else, so the result is the same as over the whole canvas.
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of polys) {
      for (let i = 0; i + 1 < p.length; i += 2) {
        const x = (p[i] ?? 0) + ox, y = (p[i + 1] ?? 0) + oy;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
    const reach = 3 * r + 2;
    const bx = Math.max(0, Math.floor(minX) - reach), by = Math.max(0, Math.floor(minY) - reach);
    const W = Math.min(CW, Math.ceil(maxX) + reach) - bx, H = Math.min(CH, Math.ceil(maxY) + reach) - by;
    if (!(W > 0 && H > 0)) return;
    const mask = new Float32Array(W * H);
    const moved = polys.map((p) => p.map((v, i) => v + (i % 2 === 0 ? ox - bx : oy - by)));
    rasterize(moved, evenodd, W, H, (x0, y, cov, n) => {
      const row = y * W + x0;
      for (let i = 0; i < n; i++) mask[row + i] = cov[i] ?? 0;
    }, null);
    if (r > 0) {
      const tmp = new Float32Array(W * H);
      for (let pass = 0; pass < 3; pass++) { boxBlur(mask, tmp, W, H, r, true); boxBlur(tmp, mask, W, H, r, false); }
    }
    const c = parseColor(this.shadowColor);
    const a = c[3] * this.globalAlpha;
    const data = this.pixels(), clip = this.clipMask;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        let v = mask[y * W + x];
        if (v <= 0) continue;
        const cx = bx + x, cy = by + y;
        if (clip !== null) v *= clipAt(clip, cx, cy);
        if (v > 0) blend(data, (cy * CW + cx) * 4, c[0], c[1], c[2], a * v);
      }
    }
  }

  private paint(polys: number[][], evenodd: boolean, paint: Paint): void {
    if (polys.length === 0) return;
    OP = OPS[this.globalCompositeOperation] ?? 0;
    if (this.hasShadow()) this.shadow(polys, evenodd);
    const data = this.pixels(), W = this.canvas.width, H = this.canvas.height;
    const clip = this.clipMask, alpha = this.globalAlpha;
    if (typeof paint === "string") {
      const c = parseColor(paint);
      const a = c[3] * alpha;
      if (a <= 0) return;
      const r = c[0], g = c[1], b = c[2];
      rasterize(polys, evenodd, W, H, (x0, y, cov, n) => {
        const row = y * W;
        let k = (row + x0) * 4;
        for (let i = 0; i < n; i++) {
          let v = cov[i] ?? 0;
          if (clip !== null) v *= clipAt(clip, x0 + i, y);
          // fully covered and opaque (most of a shape): the color, without blending
          if (v >= 1 && a >= 1 && OP === 0) { data[k] = r; data[k + 1] = g; data[k + 2] = b; data[k + 3] = 255; }
          else if (v > 0) blend(data, k, r, g, b, a * v);
          k += 4;
        }
      }, clip);
      return;
    }
    // linear gradient: its line in device space, t = projection onto it
    const g = paint;
    const gx0 = this.px(g.x0, g.y0), gy0 = this.py(g.x0, g.y0), gx1 = this.px(g.x1, g.y1), gy1 = this.py(g.x1, g.y1);
    const dx = gx1 - gx0, dy = gy1 - gy0, len2 = dx * dx + dy * dy;
    const stops = g.stops, ns = stops.length;
    if (ns === 0) return;
    const radial = g.r0 >= 0;
    // radial: pixels go back to user space, where the circles are (inverse transform)
    const m = this.m;
    const ma = m[0] ?? 1, mb = m[1] ?? 0, mc = m[2] ?? 0, md = m[3] ?? 1, me = m[4] ?? 0, mf = m[5] ?? 0;
    const det = ma * md - mb * mc;
    const cdx = g.x1 - g.x0, cdy = g.y1 - g.y0, dr = g.r1 - g.r0;
    const qa = cdx * cdx + cdy * cdy - dr * dr;
    rasterize(polys, evenodd, W, H, (x0, y, cov, n) => {
      const row = y * W;
      let k = (row + x0) * 4;
      for (let i = 0; i < n; i++) {
        let v = cov[i] ?? 0;
        if (clip !== null) v *= clipAt(clip, x0 + i, y);
        let t = 0;
        if (v > 0 && radial) {
          // the largest t whose circle (center c0 + t(c1 - c0), radius r0 + t dr >= 0) passes through the pixel
          const X = x0 + i + 0.5 - me, Y = y + 0.5 - mf;
          const ux = det === 0 ? 0 : (md * X - mc * Y) / det - g.x0, uy = det === 0 ? 0 : (ma * Y - mb * X) / det - g.y0;
          const qb = ux * cdx + uy * cdy + g.r0 * dr, qc = ux * ux + uy * uy - g.r0 * g.r0;
          if (Math.abs(qa) < 1e-9) t = qb === 0 ? 0 : qc / (2 * qb);
          else {
            const disc = qb * qb - qa * qc;
            if (disc < 0) v = 0;
            else {
              const root = Math.sqrt(disc);
              const ta = (qb + root) / qa, tb = (qb - root) / qa;
              const hi = Math.max(ta, tb), lo = Math.min(ta, tb);
              if (g.r0 + hi * dr >= 0) t = hi;
              else if (g.r0 + lo * dr >= 0) t = lo;
              else v = 0;
            }
          }
          t = Math.min(1, Math.max(0, t));
        } else if (v > 0) {
          t = len2 === 0 ? 0 : Math.min(1, Math.max(0, ((x0 + i + 0.5 - gx0) * dx + (y + 0.5 - gy0) * dy) / len2));
        }
        if (v > 0) {
          let j = 0;
          while (j < ns - 1 && (stops[j + 1]?.offset ?? 1) < t) j++;
          const s0 = stops[j], s1 = stops[Math.min(j + 1, ns - 1)];
          if (s0 !== undefined && s1 !== undefined) {
            const span = s1.offset - s0.offset, f = span <= 0 ? 0 : Math.min(1, Math.max(0, (t - s0.offset) / span));
            const c0 = s0.color, c1 = s1.color;
            blend(data, k, c0[0] + (c1[0] - c0[0]) * f, c0[1] + (c1[1] - c0[1]) * f, c0[2] + (c1[2] - c0[2]) * f,
              (c0[3] + (c1[3] - c0[3]) * f) * alpha * v);
          }
        }
        k += 4;
      }
    }, clip);
  }
}

/** Source-over of one non-premultiplied color at alpha a onto data[k..k+3]. */
function blend(data: Uint8ClampedArray, k: number, r: number, g: number, b: number, a: number): void {
  if (OP !== 0) { blendOp(data, k, r, g, b, a); return; }
  if (a >= 1) { data[k] = r; data[k + 1] = g; data[k + 2] = b; data[k + 3] = 255; return; }
  const da = (data[k + 3] ?? 0) / 255;
  const oa = a + da * (1 - a);
  if (oa <= 0) return;
  const w = da * (1 - a);
  data[k] = (r * a + (data[k] ?? 0) * w) / oa;
  data[k + 1] = (g * a + (data[k + 1] ?? 0) * w) / oa;
  data[k + 2] = (b * a + (data[k + 2] ?? 0) * w) / oa;
  data[k + 3] = oa * 255;
}

/** One color at alpha a (coverage included) onto a pixel with the composite operation OP (Porter-Duff, and the separable blend modes over source-over). */
function blendOp(data: Uint8ClampedArray, k: number, r: number, g: number, b: number, a: number): void {
  const da = (data[k + 3] ?? 0) / 255;
  const dr = data[k] ?? 0, dg = data[k + 1] ?? 0, db = data[k + 2] ?? 0;
  let sr = r, sg = g, sb = b;
  let fa = 1, fb = 1 - a;
  switch (OP) {
    case 1: fa = da; fb = 1 - a; break;            // source-atop
    case 2: fa = 1 - da; fb = 1; break;            // destination-over
    case 3: fa = 0; fb = 1 - a; break;             // destination-out
    case 4: fa = 0; fb = a; break;                 // destination-in
    case 5: fa = da; fb = 0; break;                // source-in
    case 6: fa = 1 - da; fb = 0; break;            // source-out
    case 7: fa = 1 - da; fb = 1 - a; break;        // xor
    case 8: fa = 1; fb = 0; break;                 // copy
    case 9: fa = 1; fb = 1; break;                 // lighter
    case 15: fa = 1 - da; fb = a; break;           // destination-atop
    default: {
      // a blend mode: the mixed color where both are, then source-over
      const mix = (s: number, d: number): number => {
        const cs = s / 255, cd = d / 255;
        let m = cs;
        if (OP === 10) m = cs * cd;
        else if (OP === 11) m = cs + cd - cs * cd;
        else if (OP === 12) m = Math.min(cs, cd);
        else if (OP === 13) m = Math.max(cs, cd);
        else if (OP === 14) m = cd <= 0.5 ? 2 * cs * cd : 1 - 2 * (1 - cs) * (1 - cd);
        return ((1 - da) * cs + da * m) * 255;
      };
      sr = mix(r, dr); sg = mix(g, dg); sb = mix(b, db);
    }
  }
  const oa = Math.min(1, fa * a + fb * da);
  if (oa <= 0) { data[k] = 0; data[k + 1] = 0; data[k + 2] = 0; data[k + 3] = 0; return; }
  data[k] = Math.min(255, (fa * a * sr + fb * da * dr) / oa);
  data[k + 1] = Math.min(255, (fa * a * sg + fb * da * dg) / oa);
  data[k + 2] = Math.min(255, (fa * a * sb + fb * da * db) / oa);
  data[k + 3] = oa * 255;
}

/** A box blur of radius r along rows (horizontal) or columns, src to dst. */
function boxBlur(src: Float32Array, dst: Float32Array, W: number, H: number, r: number, horizontal: boolean): void {
  const n = horizontal ? W : H, lines = horizontal ? H : W;
  const step = horizontal ? 1 : W, inv = 1 / (2 * r + 1);
  for (let l = 0; l < lines; l++) {
    const base = horizontal ? l * W : l;
    let sum = 0;
    for (let i = -r; i <= r; i++) { const j = Math.min(n - 1, Math.max(0, i)); sum += i < 0 || i >= n ? 0 : src[base + j * step]; }
    for (let i = 0; i < n; i++) {
      dst[base + i * step] = sum * inv;
      const add = i + r + 1, sub = i - r;
      if (add < n) sum += src[base + add * step];
      if (sub >= 0) sum -= src[base + sub * step];
    }
  }
}

/**
 * Scanline-fill polygons (flat [x0, y0, x1, y1, ...], each implicitly closed) and hand each
 * covered row's coverage (0..1 per pixel, from x0 for n pixels) to `row`.
 */
function rasterize(polys: number[][], evenodd: boolean, W: number, H: number,
  row: (x0: number, y: number, cov: Float32Array, n: number) => void, within: Clip | null = null): void {
  // edges, and the bounding box
  let count = 0;
  const np = polys.length;
  for (let i = 0; i < np; i++) count += (polys[i]?.length ?? 0) / 2;
  const ex0 = new Float64Array(count), ey0 = new Float64Array(count), ex1 = new Float64Array(count), ey1 = new Float64Array(count);
  const dir = new Int8Array(count);
  let e = 0, minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let i = 0; i < np; i++) {
    const p = polys[i];
    if (p === undefined) continue;
    const len = p.length;
    for (let j = 0; j < len; j += 2) {
      const ax = p[j] ?? 0, ay = p[j + 1] ?? 0;
      const bx = p[(j + 2) % len] ?? 0, by = p[(j + 3) % len] ?? 0;
      minX = Math.min(minX, ax); maxX = Math.max(maxX, ax); minY = Math.min(minY, ay); maxY = Math.max(maxY, ay);
      if (ay === by) continue;
      if (ay < by) { ex0[e] = ax; ey0[e] = ay; ex1[e] = bx; ey1[e] = by; dir[e] = 1; }
      else { ex0[e] = bx; ey0[e] = by; ex1[e] = ax; ey1[e] = ay; dir[e] = -1; }
      e++;
    }
  }
  const edges = e;
  if (edges === 0) return;
  // the path's box, inside the canvas and the clip's box
  let lx = 0, ly = 0, hx = W, hy = H;
  if (within !== null) { lx = within.x0; ly = within.y0; hx = within.x0 + within.w; hy = within.y0 + within.h; }
  const bx0 = Math.max(lx, Math.floor(minX)), bx1 = Math.min(hx, Math.ceil(maxX) + 1);
  const by0 = Math.max(ly, Math.floor(minY)), by1 = Math.min(hy, Math.ceil(maxY));
  const n = bx1 - bx0;
  if (n <= 0 || by1 <= by0) return;
  const cov = new Float32Array(n);
  const xs = new Float64Array(edges), ws = new Int8Array(edges);
  const weight = 1 / SUB;
  for (let y = by0; y < by1; y++) {
    cov.fill(0);
    let any = false;
    for (let s = 0; s < SUB; s++) {
      const sy = y + (s + 0.5) / SUB;
      // crossings of this sub-scanline, sorted by x (insertion sort: few per line)
      let c = 0;
      for (let i = 0; i < edges; i++) {
        const y0 = ey0[i] ?? 0, y1 = ey1[i] ?? 0;
        if (sy < y0 || sy >= y1) continue;
        const x = (ex0[i] ?? 0) + ((ex1[i] ?? 0) - (ex0[i] ?? 0)) * (sy - y0) / (y1 - y0);
        let k = c;
        while (k > 0 && (xs[k - 1] ?? 0) > x) { xs[k] = xs[k - 1] ?? 0; ws[k] = ws[k - 1] ?? 0; k--; }
        xs[k] = x; ws[k] = dir[i] ?? 0;
        c++;
      }
      // spans inside the path, added with exact horizontal coverage
      let wind = 0;
      for (let k = 0; k < c - 1; k++) {
        wind += ws[k] ?? 0;
        const inside = evenodd ? (wind & 1) !== 0 : wind !== 0;
        if (!inside) continue;
        const xa = Math.max(bx0, xs[k] ?? 0) - bx0, xb = Math.min(bx1, xs[k + 1] ?? 0) - bx0;
        if (xb <= xa) continue;
        any = true;
        const ia = Math.floor(xa), ib = Math.floor(xb);
        if (ia === ib) { cov[ia] = (cov[ia] ?? 0) + (xb - xa) * weight; continue; }
        cov[ia] = (cov[ia] ?? 0) + (ia + 1 - xa) * weight;
        for (let i = ia + 1; i < ib; i++) cov[i] = (cov[i] ?? 0) + weight;
        if (ib < n) cov[ib] = (cov[ib] ?? 0) + (xb - ib) * weight;
      }
    }
    if (any) {
      for (let i = 0; i < n; i++) if ((cov[i] ?? 0) > 1) cov[i] = 1;
      row(bx0, y, cov, n);
    }
  }
}

/** A polyline (device space) as polygons of one orientation: a quad per segment, discs at joins and round caps. */
function strokePolys(p: number[], closed: boolean, width: number, cap: string): number[][] {
  const out: number[][] = [];
  const hw = Math.max(0.35, width / 2);
  const len = p.length;
  const pts = closed && len >= 6 ? p.concat([p[0] ?? 0, p[1] ?? 0]) : p;
  const n = pts.length;
  for (let j = 0; j + 3 < n; j += 2) {
    let ax = pts[j] ?? 0, ay = pts[j + 1] ?? 0, bx = pts[j + 2] ?? 0, by = pts[j + 3] ?? 0;
    const dx = bx - ax, dy = by - ay, l = Math.hypot(dx, dy);
    if (l === 0) continue;
    const ux = dx / l, uy = dy / l, nx = -uy * hw, ny = ux * hw;
    if (cap === "square" && !closed) {
      if (j === 0) { ax -= ux * hw; ay -= uy * hw; }
      if (j + 4 >= n) { bx += ux * hw; by += uy * hw; }
    }
    out.push(orient([ax + nx, ay + ny, bx + nx, by + ny, bx - nx, by - ny, ax - nx, ay - ny]));
  }
  // discs: at every interior vertex (round joins) and, for round caps, at the ends
  const first = 0, lastV = n - 2;
  for (let j = 0; j < n; j += 2) {
    const end = j === first || j === lastV;
    if (end && !closed && cap !== "round") continue;
    out.push(disc(pts[j] ?? 0, pts[j + 1] ?? 0, hw));
  }
  return out;
}

function disc(x: number, y: number, r: number): number[] {
  const n = Math.max(8, Math.min(48, Math.ceil(r * 3)));
  const out: number[] = [];
  for (let i = 0; i < n; i++) { const t = i / n * Math.PI * 2; out.push(x + Math.cos(t) * r, y + Math.sin(t) * r); }
  return out;
}

/** The polygon with positive signed area (so a union of them fills under the nonzero rule). */
function orient(p: number[]): number[] {
  let area = 0;
  const n = p.length;
  for (let j = 0; j < n; j += 2) area += (p[j] ?? 0) * (p[(j + 3) % n] ?? 0) - (p[(j + 2) % n] ?? 0) * (p[j + 1] ?? 0);
  if (area >= 0) return p;
  const out: number[] = [];
  for (let j = n - 2; j >= 0; j -= 2) out.push(p[j] ?? 0, p[j + 1] ?? 0);
  return out;
}

/** The parts of a CSS font shorthand: [style] [variant] [weight] [stretch] size[/line-height] family. */
export function parseFont(font: string): { style: string; weight: number; size: number; family: string } {
  const m = /^\s*((?:(?:italic|oblique|normal|small-caps|bold|bolder|lighter|[1-9]00|condensed|expanded|semi-condensed|semi-expanded)\s+)*)([\d.]+)(px|pt|em|rem|%)?(?:\s*\/\s*\S+)?\s+(.+)$/i.exec(font);
  if (m === null) return { style: "normal", weight: 400, size: 10, family: "sans-serif" };
  const words = (m[1] ?? "").toLowerCase().split(/\s+/);
  let size = Number(m[2]);
  const unit = (m[3] ?? "px").toLowerCase();
  if (unit === "pt") size = (size * 4) / 3;
  else if (unit === "em" || unit === "rem") size *= 16;
  else if (unit === "%") size = (size / 100) * 16;
  const w = words.find((x) => /^(bold|bolder|lighter|[1-9]00)$/.test(x));
  const weight = w === undefined ? 400 : w === "bold" || w === "bolder" ? 700 : w === "lighter" ? 300 : Number(w);
  const style = words.includes("italic") ? "italic" : words.includes("oblique") ? "oblique" : "normal";
  return { style, weight, size, family: (m[4] ?? "sans-serif").trim() };
}

export interface TextMetrics2D {
  width: number;
  actualBoundingBoxLeft: number; actualBoundingBoxRight: number;
  actualBoundingBoxAscent: number; actualBoundingBoxDescent: number;
  fontBoundingBoxAscent: number; fontBoundingBoxDescent: number;
}

/** The font file for a family list, weight and style (the page's font matching sets it: css/fonts.ts). */
let canvasFont: (family: string, weight: number, style: string) => FontFile = () => {
  throw new Error("canvas text: no fonts are installed (setCanvasFonts)");
};
export function setCanvasFonts(fn: (family: string, weight: number, style: string) => FontFile): void { canvasFont = fn; }


const colorCache = new Map<string, Rgba>();

/** #rgb, #rrggbb, rgb(...), rgba(...) and a few names -> [r, g, b, alpha 0..1]. */
export function parseColor(css: string): Rgba {
  const hit = colorCache.get(css);
  if (hit !== undefined) return hit;
  const s = css.trim().toLowerCase();
  let out: Rgba = [0, 0, 0, 1];
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(s);
  if (hex !== null) {
    let h = hex[1] ?? "000";
    if (h.length === 3) h = h.charAt(0) + h.charAt(0) + h.charAt(1) + h.charAt(1) + h.charAt(2) + h.charAt(2);
    const v = parseInt(h, 16);
    out = [(v >> 16) & 255, (v >> 8) & 255, v & 255, 1];
  } else {
    const fn = /^rgba?\(([^)]*)\)$/.exec(s);
    if (fn !== null) {
      const parts = (fn[1] ?? "").split(/[\s,/]+/).filter((x) => x !== "").map(Number);
      out = [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0, parts.length > 3 ? (parts[3] ?? 1) : 1];
    } else if (s === "white") out = [255, 255, 255, 1];
    else if (s === "transparent") out = [0, 0, 0, 0];
  }
  colorCache.set(css, out);
  return out;
}
