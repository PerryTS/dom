/**
 * The page's drawing, on WebGPU: filled rectangles and textured quads
 * (images, canvases, glyphs), in device pixels from the top left, tinted
 * and alpha-blended in the order they are drawn. A frame collects them
 * (beginFrame ... the draw calls ... endFrame) and records one render pass
 * over the window's surface texture.
 *
 * Textures hold straight (not premultiplied) RGBA in sRGB bytes, as a
 * browser's images and canvases do; colors are 0-255 bytes, written to the
 * surface as they are (no linear blending, as in a browser).
 */
import {
  GPUBufferUsage, GPUShaderStage, GPUTextureUsage, bufferDestroy, bufferGetMappedRange, bufferMapAsync, bufferUnmap,
  commandEncoderCopyTextureToBuffer, deviceCreateBindGroupLayout, deviceCreatePipelineLayout, commandEncoderBeginRenderPass, commandEncoderFinish, deviceCreateBindGroup,
  deviceCreateBuffer, deviceCreateCommandEncoder, deviceCreateRenderPipeline, deviceCreateSampler, deviceCreateShaderModule,
  deviceCreateTexture, queueSubmit, queueWriteBuffer, queueWriteTexture, renderPassDraw, renderPassEnd, renderPassSetBindGroup,
  renderPassSetPipeline, renderPassSetScissorRect, renderPassSetVertexBuffer, textureCreateView,
  textureDestroy,
} from "@perryts/webgpu";
import { getScreen } from "./screen.ts";

export interface Color { r: number; g: number; b: number; a: number }
export interface Rect { x: number; y: number; width: number; height: number }

/** A texture the painter can draw: its view and size. `version` changes when its pixels do. */
export class Texture {
  texture: any;
  view: any;
  width: number;
  height: number;
  /** Drawn from the bottom row up (a WebGL canvas). */
  flipY = false;
  /** How its alpha is read: STRAIGHT, PREMULTIPLIED (a WebGL canvas) or OPAQUE (alpha: false). */
  mode = STRAIGHT;
  constructor(texture: any, view: any, width: number, height: number) {
    this.texture = texture;
    this.view = view;
    this.width = width;
    this.height = height;
  }
}

export const STRAIGHT = 0;
export const PREMULTIPLIED = 1;
export const OPAQUE = 2;

const SHADER = `
struct U { size: vec2f };
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var t: texture_2d<f32>;
@group(0) @binding(2) var s: sampler;
struct V { @builtin(position) pos: vec4f, @location(0) uv: vec2f, @location(1) color: vec4f };
@vertex fn vs(@location(0) p: vec2f, @location(1) uv: vec2f, @location(2) c: vec4f) -> V {
  var o: V;
  o.pos = vec4f(p.x / u.size.x * 2.0 - 1.0, 1.0 - p.y / u.size.y * 2.0, 0.0, 1.0);
  o.uv = uv;
  o.color = c;
  return o;
}
@fragment fn fs(i: V) -> @location(0) vec4f { return textureSample(t, s, i.uv) * i.color; }
@fragment fn fsPremultiplied(i: V) -> @location(0) vec4f {
  let c = textureSample(t, s, i.uv);
  return vec4f(c.rgb * i.color.rgb * i.color.a, c.a * i.color.a);
}
@fragment fn fsOpaque(i: V) -> @location(0) vec4f { return vec4f(textureSample(t, s, i.uv).rgb * i.color.rgb, i.color.a); }
`;

const FLOATS = 8; // x y u v r g b a
/** Pipelines by target format ([straight, premultiplied, opaque]). */
const pipelinesBy = new Map<string, any[]>();
let pipelines: any[] = [];
let layout: any = null;
let module: any = null;
let pipeline: any = null;
let bgl: any = null;
let uniform: any = null;
let linear: any = null;
let white: Texture | null = null;
let format = "";
const groups = new Map<any, any>();
let verts = new Float32Array(FLOATS * 6 * 1024);
let count = 0;
/** Runs of quads with one texture and one clip. */
let batches: { tex: Texture; first: number; count: number; clip: number[] | null }[] = [];
let clip: number[] | null = null;
let vbuf: any = null;
let vbufSize = 0;
let target: any = null;
let targetW = 0;
let targetH = 0;
let clear: Color = { r: 0, g: 0, b: 0, a: 255 };

function setup(): void {
  const s = getScreen();
  if (pipeline !== null && format === s.format) return;
  format = s.format;
  module = deviceCreateShaderModule(s.device, SHADER);
  const vis = GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT;
  bgl = deviceCreateBindGroupLayout(s.device, { entries: [
    { binding: 0, visibility: vis, buffer: { type: "uniform" } },
    { binding: 1, visibility: vis, texture: { sampleType: "float", viewDimension: "2d" } },
    { binding: 2, visibility: vis, sampler: { type: "filtering" } },
  ] } as any);
  layout = deviceCreatePipelineLayout(s.device, { bindGroupLayouts: [bgl] } as any);
  pipelinesBy.clear();
  pipelines = pipelinesFor(format);
  pipeline = pipelines[0];
  uniform = deviceCreateBuffer(s.device, { size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  linear = deviceCreateSampler(s.device, { magFilter: "linear", minFilter: "linear" });
  groups.clear();
  white = createTexture(1, 1, new Uint8Array([255, 255, 255, 255]));
}

function pipelinesFor(fmt: string): any[] {
  const known = pipelinesBy.get(fmt);
  if (known !== undefined) return known;
  const s = getScreen();
  const list = [["fs", "src-alpha"], ["fsPremultiplied", "one"], ["fsOpaque", "src-alpha"]].map(([entry, src]) => deviceCreateRenderPipeline(s.device, {
    layout,
    vertex: {
      module, entryPoint: "vs",
      buffers: [{ arrayStride: FLOATS * 4, attributes: [
        { shaderLocation: 0, format: "float32x2", offset: 0 },
        { shaderLocation: 1, format: "float32x2", offset: 8 },
        { shaderLocation: 2, format: "float32x4", offset: 16 },
      ] }],
    },
    fragment: {
      module, entryPoint: entry,
      targets: [{ format: fmt, blend: {
        color: { srcFactor: src, dstFactor: "one-minus-src-alpha", operation: "add" },
        alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
      } }],
    },
    primitive: { topology: "triangle-list" },
  } as any));
  pipelinesBy.set(fmt, list);
  return list;
}

/** A texture from RGBA bytes (rows from the top). */
export function createTexture(width: number, height: number, rgba: Uint8Array | null): Texture {
  const s = getScreen();
  const texture = deviceCreateTexture(s.device, {
    size: { width, height }, format: "rgba8unorm",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  } as any);
  const t = new Texture(texture, textureCreateView(texture), width, height);
  if (rgba !== null) updateTexture(t, rgba);
  return t;
}

/** Replace a texture's pixels (RGBA, rows from the top), the whole of it or a rectangle. */
export function updateTexture(t: Texture, rgba: Uint8Array, x = 0, y = 0, w = t.width, h = t.height): void {
  queueWriteTexture(getScreen().queue, {
    destination: { texture: t.texture, origin: { x, y, z: 0 } },
    dataLayout: { offset: 0, bytesPerRow: w * 4, rowsPerImage: h },
    size: { width: w, height: h },
  } as any, rgba);
}

export function destroyTexture(t: Texture): void {
  groups.delete(t.view);
  textureDestroy(t.texture);
}

/** A texture over a GPU texture someone else owns (a WebGL canvas's drawing buffer). */
export function wrapTexture(texture: any, view: any, width: number, height: number, flipY: boolean, mode: number): Texture {
  const t = new Texture(texture, view, width, height);
  t.flipY = flipY;
  t.mode = mode;
  return t;
}

/** Start a frame on the surface texture `tex` (device pixels w x h), cleared to `background`. */
export function beginFrame(tex: any, w: number, h: number, background: Color): void {
  setup();
  target = tex;
  targetW = w;
  targetH = h;
  clear = background;
  count = 0;
  batches = [];
  clip = null;
}

/** Clip what follows to a rectangle (device pixels), or stop clipping (null). */
export function setClip(r: Rect | null): void {
  clip = r === null ? null : [Math.max(0, Math.floor(r.x)), Math.max(0, Math.floor(r.y)), Math.max(0, Math.ceil(r.x + r.width)), Math.max(0, Math.ceil(r.y + r.height))];
}

function sameClip(a: number[] | null, b: number[] | null): boolean {
  if (a === null || b === null) return a === b;
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3];
}

function quad(tex: Texture, x0: number, y0: number, x1: number, y1: number, x2: number, y2: number, x3: number, y3: number,
  u0: number, v0: number, u1: number, v1: number, c: Color): void {
  if (verts.length < (count + 6) * FLOATS) {
    const bigger = new Float32Array(verts.length * 2);
    bigger.set(verts);
    verts = bigger;
  }
  const last = batches.length > 0 ? batches[batches.length - 1] : null;
  if (last === null || last.tex !== tex || !sameClip(last.clip, clip)) batches.push({ tex, first: count, count: 0, clip });
  const b = batches[batches.length - 1];
  const r = c.r / 255, g = c.g / 255, bl = c.b / 255, a = c.a / 255;
  // two triangles: 0 1 2, 0 2 3 (corners clockwise from the top left)
  let o = count * FLOATS;
  const put = (x: number, y: number, u: number, v: number): void => {
    verts[o] = x; verts[o + 1] = y; verts[o + 2] = u; verts[o + 3] = v;
    verts[o + 4] = r; verts[o + 5] = g; verts[o + 6] = bl; verts[o + 7] = a;
    o += FLOATS;
  };
  put(x0, y0, u0, v0); put(x1, y1, u1, v0); put(x2, y2, u1, v1);
  put(x0, y0, u0, v0); put(x2, y2, u1, v1); put(x3, y3, u0, v1);
  count += 6;
  b.count += 6;
}

/** A filled rectangle. */
export function drawRect(x: number, y: number, w: number, h: number, c: Color): void {
  if (w <= 0 || h <= 0 || c.a <= 0) return;
  quad(white as Texture, x, y, x + w, y, x + w, y + h, x, y + h, 0, 0, 1, 1, c);
}

/** Part of a texture (src, texels) into a rectangle (dst), rotated by `rotation` degrees about `origin` (relative to dst's corner). */
export function drawTexturePro(t: Texture, src: Rect, dst: Rect, origin: { x: number; y: number }, rotation: number, tint: Color): void {
  if (dst.width === 0 || dst.height === 0 || tint.a <= 0) return;
  let u0 = src.x / t.width, u1 = (src.x + src.width) / t.width;
  let v0 = src.y / t.height, v1 = (src.y + src.height) / t.height;
  if (t.flipY) { v0 = 1 - v0; v1 = 1 - v1; }
  if (rotation === 0) {
    const x = dst.x - origin.x, y = dst.y - origin.y;
    quad(t, x, y, x + dst.width, y, x + dst.width, y + dst.height, x, y + dst.height, u0, v0, u1, v1, tint);
    return;
  }
  const a = rotation * Math.PI / 180, cs = Math.cos(a), sn = Math.sin(a);
  const pt = (px: number, py: number): [number, number] => [dst.x + px * cs - py * sn, dst.y + px * sn + py * cs];
  const p0 = pt(-origin.x, -origin.y), p1 = pt(dst.width - origin.x, -origin.y);
  const p2 = pt(dst.width - origin.x, dst.height - origin.y), p3 = pt(-origin.x, dst.height - origin.y);
  quad(t, p0[0], p0[1], p1[0], p1[1], p2[0], p2[1], p3[0], p3[1], u0, v0, u1, v1, tint);
}

function groupFor(t: Texture): any {
  let g = groups.get(t.view);
  if (g === undefined) {
    const s = getScreen();
    g = deviceCreateBindGroup(s.device, {
      layout: bgl,
      entries: [
        { binding: 0, resource: { buffer: uniform } },
        { binding: 1, resource: t.view },
        { binding: 2, resource: linear },
      ],
    });
    groups.set(t.view, g);
  }
  return g;
}

/** Forget the bind group of a texture view that is gone (a canvas made a new drawing buffer). */
export function forgetView(view: any): void { groups.delete(view); }

let captures: ((p: { width: number; height: number; data: Uint8Array }) => void)[] = [];
/** The next frame as it is drawn (RGBA, rows from the top), read back from the GPU. */
export function captureFrame(): Promise<{ width: number; height: number; data: Uint8Array }> {
  return new Promise((resolve) => { captures.push(resolve); });
}

function recordPass(enc: any, view: any, list: any[]): void {
  const pass = commandEncoderBeginRenderPass(enc, {
    colorAttachments: [{ view, loadOp: "clear", storeOp: "store",
      clearValue: { r: clear.r / 255, g: clear.g / 255, b: clear.b / 255, a: clear.a / 255 } }],
  });
  if (count > 0) {
    renderPassSetVertexBuffer(pass, 0, vbuf, 0);
    let mode = -1;
    let lastClip: number[] | null = null;
    let clipped = false;
    for (const b of batches) {
      if (b.count === 0) continue;
      if (!sameClip(b.clip, lastClip) || (b.clip === null && clipped)) {
        if (b.clip === null) {
          renderPassSetScissorRect(pass, 0, 0, targetW, targetH);
          clipped = false;
        } else {
          const x0 = Math.min(b.clip[0], targetW), y0 = Math.min(b.clip[1], targetH);
          const x1 = Math.min(b.clip[2], targetW), y1 = Math.min(b.clip[3], targetH);
          renderPassSetScissorRect(pass, x0, y0, Math.max(0, x1 - x0), Math.max(0, y1 - y0));
          clipped = true;
        }
        lastClip = b.clip;
      }
      if (b.tex.mode !== mode) { mode = b.tex.mode; renderPassSetPipeline(pass, list[mode]); }
      renderPassSetBindGroup(pass, 0, groupFor(b.tex));
      renderPassDraw(pass, b.count, 1, b.first, 0);
    }
  }
  renderPassEnd(pass);
}

/** Record and submit the frame's drawing. */
export function endFrame(): void {
  const s = getScreen();
  queueWriteBuffer(s.queue, uniform, 0, new Uint8Array(new Float32Array([targetW, targetH, 0, 0]).buffer));
  const bytes = count * FLOATS * 4;
  if (bytes > vbufSize) {
    if (vbuf !== null) bufferDestroy(vbuf);
    vbufSize = Math.max(bytes, 65536);
    vbuf = deviceCreateBuffer(s.device, { size: vbufSize, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
  }
  if (bytes > 0) queueWriteBuffer(s.queue, vbuf, 0, new Uint8Array(verts.buffer, 0, bytes));
  const enc = deviceCreateCommandEncoder(s.device);
  recordPass(enc, textureCreateView(target), pipelines);
  let read: any = null;
  let shot: any = null;
  const stride = Math.ceil((targetW * 4) / 256) * 256;
  if (captures.length > 0) {
    shot = deviceCreateTexture(s.device, { size: { width: targetW, height: targetH }, format: "rgba8unorm",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC } as any);
    recordPass(enc, textureCreateView(shot), pipelinesFor("rgba8unorm"));
    read = deviceCreateBuffer(s.device, { size: stride * targetH, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    commandEncoderCopyTextureToBuffer(enc, {
      source: { texture: shot },
      destination: { buffer: read, bytesPerRow: stride, rowsPerImage: targetH },
      size: { width: targetW, height: targetH },
    } as any);
  }
  queueSubmit(s.queue, JSON.stringify([commandEncoderFinish(enc)]));
  if (read !== null) {
    const waiting = captures, w = targetW, h = targetH, buf = read, tex = shot;
    captures = [];
    bufferMapAsync(buf, 1).then(() => {
      const m = bufferGetMappedRange(buf);
      const out = new Uint8Array(w * h * 4);
      for (let y = 0; y < h; y++) out.set(m.subarray(y * stride, y * stride + w * 4), y * w * 4);
      bufferUnmap(buf);
      bufferDestroy(buf);
      textureDestroy(tex);
      for (const fn of waiting) fn({ width: w, height: h, data: out });
    });
  }
}
