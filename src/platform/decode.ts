/**
 * Images to RGBA pixels (rows from the top, straight alpha), for textures,
 * <img> as a WebGL texture source and a 2D canvas's drawImage: PNG (all
 * colour types and bit depths, interlaced too) with node:zlib, and JPEG
 * (baseline and progressive) with jpeg-js. Other formats throw.
 */
import { inflateSync } from "node:zlib";
import decodeJpeg from "jpeg-js/lib/decoder.js";

export interface Pixels { width: number; height: number; data: Uint8Array }

export function decodeImage(b: Uint8Array): Pixels {
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return decodePng(b);
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8) {
    const r = decodeJpeg(b, { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 1024 });
    const d = r.data as Uint8Array;
    return { width: r.width, height: r.height, data: new Uint8Array(d.buffer, d.byteOffset, d.byteLength) };
  }
  if (b.length >= 3 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) throw new Error("@perryts/dom: GIF images are not supported yet");
  if (b.length >= 12 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) throw new Error("@perryts/dom: WebP images are not supported yet");
  throw new Error("@perryts/dom: not an image format this can decode (PNG and JPEG)");
}

function u32(b: Uint8Array, i: number): number {
  return b[i] * 16777216 + ((b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]);
}

const ADAM7 = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]];

export function decodePng(b: Uint8Array): Pixels {
  let p = 8;
  let width = 0, height = 0, depth = 8, type = 6, interlace = 0;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let idatLen = 0;
  while (p + 8 <= b.length) {
    const len = u32(b, p);
    const name = String.fromCharCode(b[p + 4], b[p + 5], b[p + 6], b[p + 7]);
    const body = b.subarray(p + 8, p + 8 + len);
    if (name === "IHDR") {
      width = u32(body, 0); height = u32(body, 4); depth = body[8]; type = body[9]; interlace = body[12];
    } else if (name === "PLTE") palette = body;
    else if (name === "tRNS") trns = body;
    else if (name === "IDAT") { idat.push(body); idatLen += body.length; }
    else if (name === "IEND") break;
    p += 12 + len;
  }
  const z = new Uint8Array(idatLen);
  let o = 0;
  for (const c of idat) { z.set(c, o); o += c.length; }
  const raw = new Uint8Array(inflateSync(z));
  const channels = type === 0 ? 1 : type === 2 ? 3 : type === 3 ? 1 : type === 4 ? 2 : 4;
  const bpp = Math.max(1, (channels * depth) >> 3);
  const out = new Uint8Array(width * height * 4);
  let at = 0;
  const pass = (x0: number, y0: number, dx: number, dy: number): void => {
    const w = Math.ceil((width - x0) / dx), h = Math.ceil((height - y0) / dy);
    if (w <= 0 || h <= 0) return;
    const stride = Math.ceil((w * channels * depth) / 8);
    let prev = new Uint8Array(stride);
    for (let y = 0; y < h; y++) {
      const filter = raw[at++];
      const line = raw.slice(at, at + stride);
      at += stride;
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? line[i - bpp] : 0, up = prev[i], c = i >= bpp ? prev[i - bpp] : 0;
        let v = line[i];
        if (filter === 1) v += a;
        else if (filter === 2) v += up;
        else if (filter === 3) v += (a + up) >> 1;
        else if (filter === 4) {
          const pp = a + up - c, pa = Math.abs(pp - a), pb = Math.abs(pp - up), pc = Math.abs(pp - c);
          v += pa <= pb && pa <= pc ? a : pb <= pc ? up : c;
        }
        line[i] = v & 255;
      }
      prev = line;
      for (let x = 0; x < w; x++) {
        const d = (((y0 + y * dy) * width) + x0 + x * dx) * 4;
        const sample = (k: number): number => {
          if (depth === 8) return line[x * channels + k];
          if (depth === 16) return line[(x * channels + k) * 2];
          const bit = (x * channels + k) * depth;
          const v = (line[bit >> 3] >> (8 - depth - (bit & 7))) & ((1 << depth) - 1);
          return type === 3 ? v : Math.round((v * 255) / ((1 << depth) - 1));
        };
        if (type === 3) {
          const i = sample(0);
          out[d] = palette ? palette[i * 3] : 0; out[d + 1] = palette ? palette[i * 3 + 1] : 0; out[d + 2] = palette ? palette[i * 3 + 2] : 0;
          out[d + 3] = trns !== null && i < trns.length ? trns[i] : 255;
        } else if (channels <= 2) {
          const g = sample(0);
          out[d] = g; out[d + 1] = g; out[d + 2] = g;
          out[d + 3] = channels === 2 ? sample(1) : trns !== null && depth <= 8 && ((trns[0] << 8) | trns[1]) === g ? 0 : 255;
        } else {
          out[d] = sample(0); out[d + 1] = sample(1); out[d + 2] = sample(2);
          out[d + 3] = channels === 4 ? sample(3) : 255;
        }
      }
    }
  };
  if (interlace === 1) for (const [x0, y0, dx, dy] of ADAM7) pass(x0, y0, dx, dy);
  else pass(0, 0, 1, 1);
  return { width, height, data: out };
}
