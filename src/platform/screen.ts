/**
 * The window: a perry/ui App whose body is one BloomView that fills it, a
 * WebGPU surface on that view, and the device every canvas context shares
 * (WebGL 2 through @perryts/webgl2, WebGPU through @perryts/webgpu, the
 * page's own drawing). Frames come from perry/ui's onFrame.
 *
 * Sizes: the surface reports device pixels and a scale (device pixels a
 * point); the page is laid out in CSS pixels = points.
 */
import { App, BloomView, VStack, bloomViewGetNativeHandle, onFrame, widgetMatchParentHeight, widgetMatchParentWidth } from "perry/ui";
import type { Widget } from "perry/ui";
import {
  surfaceConfigure, surfaceFromNativeView, surfaceGetCurrentTexture, surfaceGetPreferredFormat, surfaceGetViewSize, surfacePresent,
} from "@perryts/webgpu";
import { requestWebGL2DeviceSync } from "@perryts/webgl2";

export interface Screen {
  view: Widget;
  surface: any;
  adapter: any;
  device: any;
  queue: any;
  features: string[];
  format: string;
  /** Device pixels, and device pixels a point; 0 until the view is laid out. */
  width: number;
  height: number;
  scale: number;
}

let screen: Screen | null = null;

export function getScreen(): Screen {
  if (screen === null) throw new Error("@perryts/dom: the window is not open yet");
  return screen;
}
export function hasScreen(): boolean { return screen !== null; }

/**
 * Make the view, its surface and the device, at once: the page's scripts don't import this
 * package, so they would run before a top-level await finished. The App itself starts after the
 * page's modules ran (startApp).
 */
export function openScreen(width: number, height: number): Screen {
  if (screen !== null) return screen;
  const view = BloomView(width, height);
  const surface = surfaceFromNativeView(bloomViewGetNativeHandle(view));
  const { adapter, device, queue, features } = requestWebGL2DeviceSync(surface);
  const format = surfaceGetPreferredFormat(surface, adapter);
  screen = { view, surface, adapter, device, queue, features, format, width: 0, height: 0, scale: 1 };
  return screen;
}

let appStarted = false;
/** Show the window and run `tick` once a frame. */
export function startApp(title: string, width: number, height: number, tick: () => void): void {
  if (appStarted) return;
  appStarted = true;
  const s = getScreen();
  const loop = (): void => {
    onFrame(loop);
    tick();
  };
  onFrame(loop);
  const body = VStack(0, [s.view]);
  widgetMatchParentWidth(s.view);
  widgetMatchParentHeight(s.view);
  App({ title, width, height, body });
}

/** Follow the view's size: reconfigures the surface when it changed. Returns false while there is nothing to draw on. */
export function followSize(): boolean {
  const s = getScreen();
  const size = JSON.parse(surfaceGetViewSize(s.surface));
  if (size === null || size.width === 0 || size.height === 0) return false;
  if (size.width !== s.width || size.height !== s.height) {
    s.width = size.width;
    s.height = size.height;
    s.scale = size.scale > 0 ? size.scale : 1;
    surfaceConfigure(s.surface, { device: s.device, format: s.format, width: s.width, height: s.height });
  }
  return true;
}

/** This frame's surface texture, or 0 when the window is not on screen. */
export function currentTexture(): any {
  return surfaceGetCurrentTexture(getScreen().surface);
}

export function present(): void {
  surfacePresent(getScreen().surface);
}
