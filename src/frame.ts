/**
 * The window and its frame loop, on perry/ui and WebGPU (platform/).
 *
 * Each frame, in order: the input (onBeforeFrame: the page's input code
 * turns this frame's keys and mouse into DOM events), the renderer's
 * animation loop (setAnimationLoop) and requestAnimationFrame callbacks
 * (the game renders its canvases), the canvases are put on screen
 * (onCompose), then the page is painted over them (onAfterFrame), and the
 * frame is presented.
 */
import { pollFrame, installInput } from "./platform/poll.ts";
import { currentTexture, followSize, getScreen, hasScreen, openScreen, present, startApp } from "./platform/screen.ts";
import { beginFrame, endFrame } from "./platform/draw2d.ts";

/** Phones, tablets and TVs are not supported yet: desktop. */
export const MOBILE = false;
export const TV = false;
export const ANDROID = false;

let callback: ((time: number) => void) | null = null;
let rafQueue: { id: number; fn: (time: number) => void }[] = [];
let rafNext = 1;
const before: (() => void)[] = [];
const compose: (() => void)[] = [];
const quitting: (() => void)[] = [];
const after: (() => void)[] = [];
const ended: (() => void)[] = [];
const started = Date.now();
let frames = 0;
let wanted = { width: 1280, height: 800 };

export function setFrameCallback(cb: ((time: number) => void) | null): void { callback = cb; }

/** window.requestAnimationFrame: the callback runs in the next frame. */
export function requestAnimationFrame(fn: (time: number) => void): number {
  const id = rafNext++;
  rafQueue.push({ id, fn });
  return id;
}
export function cancelAnimationFrame(id: number): void { rafQueue = rafQueue.filter((r) => r.id !== id); }
/** Run before each frame (input), after the canvases are drawn (the page), and once the frame is presented. */
export function onBeforeFrame(fn: () => void): void { before.push(fn); }
export function onAfterFrame(fn: () => void): void { after.push(fn); }
/** Put the canvases on screen: after the app drew them, before the page. */
export function onCompose(fn: () => void): void { compose.push(fn); }
export function onFrameEnd(fn: () => void): void { ended.push(fn); }
export function frameCount(): number { return frames; }
/** Run when the app quits (quit()). */
export function onQuit(fn: () => void): void { quitting.push(fn); }
export function quit(): never {
  for (const fn of quitting) fn();
  process.exit(0);
}

/** The window in device pixels (its size as asked for, until it is laid out). */
export function screenSize(): { width: number; height: number } {
  if (hasScreen()) {
    const s = getScreen();
    if (s.width > 0) return { width: s.width, height: s.height };
  }
  return { width: wanted.width * pixelRatio(), height: wanted.height * pixelRatio() };
}

/** Device pixels per CSS pixel, like window.devicePixelRatio. */
export function pixelRatio(): number {
  if (hasScreen()) {
    const s = getScreen();
    if (s.width > 0) return s.scale;
  }
  return 1;
}

/** The window in CSS pixels (what the page is laid out in, and pointer events report). */
export function cssSize(): { width: number; height: number } {
  const r = pixelRatio(), s = screenSize();
  return { width: s.width / r, height: s.height / r };
}

/** No notches or rounded corners on a desktop window. */
export function safeArea(): { top: number; right: number; bottom: number; left: number } {
  return { top: 0, right: 0, bottom: 0, left: 0 };
}

let title = "";
/** Make the window's view and the GPU device; the window shows once the page's modules ran (showWindow). */
export function openWindow(width: number, height: number, t: string): void {
  wanted = { width, height };
  title = t;
  const s = openScreen(width, height);
  installInput(s.view);
}

export function showWindow(): void {
  startApp(title, wanted.width, wanted.height, tick);
}

/** Milliseconds spent per part of the last frames (sum since the last read). */
export const timing = { input: 0, app: 0, hud: 0, present: 0, idle: 0, frames: 0, worst: 0 };
let lastEnd = Date.now();
/** The page's background behind everything, until it paints its own. */
export const background = { r: 0, g: 0, b: 0, a: 255 };

function tick(): void {
  if (!followSize()) return;
  const t0 = Date.now();
  timing.idle += t0 - lastEnd;
  pollFrame(pixelRatio());
  for (const fn of before) fn();
  const t1 = Date.now();
  const now = Date.now() - started;
  const raf = rafQueue;
  rafQueue = [];
  if (callback !== null) callback(now);
  const n = raf.length;
  for (let i = 0; i < n; i++) { const r = raf[i]; if (r !== undefined) r.fn(now); }
  const t2 = Date.now();
  const tex = currentTexture();
  if ((tex as number) !== 0) {
    const s = getScreen();
    beginFrame(tex, s.width, s.height, background);
    for (const fn of compose) fn();
    for (const fn of after) fn();
    const t3 = Date.now();
    endFrame();
    present();
    timing.hud += t3 - t2;
    timing.present += Date.now() - t3;
  }
  for (const fn of ended) fn();
  lastEnd = Date.now();
  timing.input += t1 - t0; timing.app += t2 - t1; timing.frames += 1;
  if (lastEnd - t0 > timing.worst) timing.worst = lastEnd - t0;
  frames += 1;
}
