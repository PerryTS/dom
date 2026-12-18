/**
 * Input as polls, the way the page's input code (input.ts) reads it each
 * frame: keys and mouse buttons pressed, held and released since the last
 * frame, the mouse position, the wheel and typed characters. perry/ui
 * delivers them as events (key down/up app-wide, mouse down/up/move on the
 * view); they are collected here and handed out one frame at a time
 * (`pollFrame`, called before the page's input runs).
 *
 * Key codes follow the table input.ts was written against (letters 65-90,
 * digits 48-57, F1-F12 112-123, the rest named in `Key`). Modifier keys come
 * from perry/ui's modifier state, read every frame, so Shift, Control, Alt
 * and Meta press and release like other keys (the left one of each).
 *
 * Not yet in perry/ui, so not here: the mouse wheel (always 0), touches and
 * gamepads (desktop only for now), and mouse events outside the view.
 */
import { currentModifiers, onAppKeyDown, onAppKeyUp, widgetSetOnMouseDown, widgetSetOnMouseMove, widgetSetOnMouseUp } from "perry/ui";

// perry/ui's Key and Modifier values (const enums in its types, which perry doesn't inline when
// imported: the values are copied here from types/perry/ui/index.d.ts).
const PK = {
  A: 1, Z: 26, Digit0: 27, Digit9: 36, F1: 37, F12: 48,
  ArrowUp: 49, ArrowDown: 50, ArrowLeft: 51, ArrowRight: 52, Space: 53, Enter: 54, Tab: 55, Escape: 56,
  Backspace: 57, Delete: 58, Home: 59, End: 60, PageUp: 61, PageDown: 62, Insert: 63,
  Minus: 64, Equal: 65, BracketLeft: 66, BracketRight: 67, Backslash: 68, Semicolon: 69, Quote: 70, Comma: 71,
  Period: 72, Slash: 73, Backquote: 74,
  Numpad0: 83, Numpad9: 92, NumpadDecimal: 93, NumpadEnter: 94, NumpadAdd: 95, NumpadSubtract: 96,
  NumpadMultiply: 97, NumpadDivide: 98, NumpadEqual: 99,
};
const Modifier = { Cmd: 1, Shift: 2, Alt: 4, Ctrl: 8 };
import type { Widget } from "perry/ui";

export const Key = {
  SPACE: 32, APOSTROPHE: 39, COMMA: 44, MINUS: 45, PERIOD: 46, SLASH: 47, SEMICOLON: 59, EQUAL: 61,
  LEFT_BRACKET: 91, BACKSLASH: 92, RIGHT_BRACKET: 93, GRAVE: 96,
  A: 65, Q: 81, W: 87,
  ESCAPE: 256, ENTER: 257, TAB: 258, BACKSPACE: 259, INSERT: 260, DELETE: 261,
  RIGHT: 262, LEFT: 263, DOWN: 264, UP: 265, PAGE_UP: 266, PAGE_DOWN: 267, HOME: 268, END: 269,
  LEFT_SHIFT: 340, LEFT_CONTROL: 341, LEFT_ALT: 342, LEFT_SUPER: 343,
  RIGHT_SHIFT: 344, RIGHT_CONTROL: 345, RIGHT_ALT: 346, RIGHT_SUPER: 347,
};

export const MouseButton = { LEFT: 0, RIGHT: 1, MIDDLE: 2 };

/** perry/ui's key -> the code above. */
function codeOf(k: number): number {
  if (k >= PK.A && k <= PK.Z) return 65 + (k - PK.A);
  if (k >= PK.Digit0 && k <= PK.Digit9) return 48 + (k - PK.Digit0);
  if (k >= PK.F1 && k <= PK.F12) return 112 + (k - PK.F1);
  if (k >= PK.Numpad0 && k <= PK.Numpad9) return 48 + (k - PK.Numpad0);
  switch (k) {
    case PK.ArrowUp: return Key.UP;
    case PK.ArrowDown: return Key.DOWN;
    case PK.ArrowLeft: return Key.LEFT;
    case PK.ArrowRight: return Key.RIGHT;
    case PK.Space: return Key.SPACE;
    case PK.Enter: case PK.NumpadEnter: return Key.ENTER;
    case PK.Tab: return Key.TAB;
    case PK.Escape: return Key.ESCAPE;
    case PK.Backspace: return Key.BACKSPACE;
    case PK.Delete: return Key.DELETE;
    case PK.Home: return Key.HOME;
    case PK.End: return Key.END;
    case PK.PageUp: return Key.PAGE_UP;
    case PK.PageDown: return Key.PAGE_DOWN;
    case PK.Insert: return Key.INSERT;
    case PK.Minus: case PK.NumpadSubtract: return Key.MINUS;
    case PK.Equal: return Key.EQUAL;
    case PK.BracketLeft: return Key.LEFT_BRACKET;
    case PK.BracketRight: return Key.RIGHT_BRACKET;
    case PK.Backslash: return Key.BACKSLASH;
    case PK.Semicolon: return Key.SEMICOLON;
    case PK.Quote: return Key.APOSTROPHE;
    case PK.Comma: return Key.COMMA;
    case PK.Period: case PK.NumpadDecimal: return Key.PERIOD;
    case PK.Slash: case PK.NumpadDivide: return Key.SLASH;
    case PK.Backquote: return Key.GRAVE;
  }
  return 0;
}

const UNSHIFTED: Record<number, string> = {
  32: " ", 39: "'", 44: ",", 45: "-", 46: ".", 47: "/", 59: ";", 61: "=", 91: "[", 92: "\\", 93: "]", 96: "`",
};
const SHIFTED: Record<string, string> = {
  "1": "!", "2": "@", "3": "#", "4": "$", "5": "%", "6": "^", "7": "&", "8": "*", "9": "(", "0": ")",
  "-": "_", "=": "+", ",": "<", ".": ">", "/": "?", ";": ":", "'": "\"", "[": "{", "]": "}", "\\": "|", "`": "~",
};

// What arrives between frames, and what this frame hands out.
const downNow = new Set<number>();
let pressedIn: number[] = [];
let releasedIn: number[] = [];
let charsIn: number[] = [];
let pressed = new Set<number>();
let released = new Set<number>();
let chars: number[] = [];
let lastMods = 0;

const buttonsDown = new Set<number>();
let buttonsPressedIn: number[] = [];
let buttonsReleasedIn: number[] = [];
let buttonsPressed = new Set<number>();
let buttonsReleased = new Set<number>();
let mouseX = 0;
let mouseY = 0;
let scale = 1;

function typed(code: number, mods: number): void {
  if (mods & (Modifier.Cmd | Modifier.Ctrl)) return;
  const shift = (mods & Modifier.Shift) !== 0;
  let ch = "";
  if (code >= 65 && code <= 90) ch = String.fromCharCode(shift ? code : code + 32);
  else if (code >= 48 && code <= 57) ch = String.fromCharCode(code);
  else ch = UNSHIFTED[code] ?? "";
  if (ch === "") return;
  if (shift && !(code >= 65 && code <= 90)) ch = SHIFTED[ch] ?? ch;
  charsIn.push(ch.charCodeAt(0));
}

let installed = false;
/** Start listening: keys app-wide, the mouse over `view` (widget-local points; `viewScale` pixels a point). */
export function installInput(view: Widget): void {
  if (installed) return;
  installed = true;
  onAppKeyDown((k: number, mods: number, repeat: boolean) => {
    const code = codeOf(k);
    if (code === 0) return;
    if (!repeat && !downNow.has(code)) {
      downNow.add(code);
      pressedIn.push(code);
    }
    typed(code, mods);
  });
  onAppKeyUp((k: number) => {
    const code = codeOf(k);
    if (code === 0) return;
    if (downNow.has(code)) {
      downNow.delete(code);
      releasedIn.push(code);
    }
  });
  const button = (b: number): number => (b === 2 ? MouseButton.RIGHT : b === 1 ? MouseButton.MIDDLE : MouseButton.LEFT);
  widgetSetOnMouseDown(view, (e) => {
    mouseX = e.x;
    mouseY = e.y;
    const b = button(e.button);
    if (!buttonsDown.has(b)) {
      buttonsDown.add(b);
      buttonsPressedIn.push(b);
    }
  });
  widgetSetOnMouseUp(view, (e) => {
    mouseX = e.x;
    mouseY = e.y;
    const b = button(e.button);
    if (buttonsDown.has(b)) {
      buttonsDown.delete(b);
      buttonsReleasedIn.push(b);
    }
  });
  widgetSetOnMouseMove(view, (e) => {
    mouseX = e.x;
    mouseY = e.y;
  });
}

const MODS: [number, number][] = [[Modifier.Shift, Key.LEFT_SHIFT], [Modifier.Ctrl, Key.LEFT_CONTROL], [Modifier.Alt, Key.LEFT_ALT], [Modifier.Cmd, Key.LEFT_SUPER]];

/** Hand out what arrived since the last frame. `pixelScale`: device pixels a point. */
export function pollFrame(pixelScale: number): void {
  scale = pixelScale;
  const mods = currentModifiers();
  for (const [bit, code] of MODS) {
    const now = (mods & bit) !== 0, was = (lastMods & bit) !== 0;
    if (now && !was) { downNow.add(code); pressedIn.push(code); }
    if (!now && was) { downNow.delete(code); releasedIn.push(code); }
  }
  lastMods = mods;
  pressed = new Set(pressedIn);
  released = new Set(releasedIn);
  chars = charsIn;
  pressedIn = [];
  releasedIn = [];
  charsIn = [];
  buttonsPressed = new Set(buttonsPressedIn);
  buttonsReleased = new Set(buttonsReleasedIn);
  buttonsPressedIn = [];
  buttonsReleasedIn = [];
}

export function isKeyPressed(k: number): boolean { return pressed.has(k); }
export function isKeyReleased(k: number): boolean { return released.has(k); }
/** Held now, or pressed and released within the last frame (so a quick tap still shows as down for that frame). */
export function isKeyDown(k: number): boolean { return downNow.has(k) || pressed.has(k); }
export function getCharPressed(): number { return chars.shift() ?? 0; }

/** The mouse in device pixels (input.ts divides by the pixel ratio). */
export function getMouseX(): number { return mouseX * scale; }
export function getMouseY(): number { return mouseY * scale; }
export function isMouseButtonPressed(b: number): boolean { return buttonsPressed.has(b); }
export function isMouseButtonReleased(b: number): boolean { return buttonsReleased.has(b); }
export function isMouseButtonDown(b: number): boolean { return buttonsDown.has(b) || buttonsPressed.has(b); }
/** Not in perry/ui yet: no wheel. */
export function getMouseWheel(): number { return 0; }

// Touch screens and gamepads: desktop only for now.
export function getTouchX(_i: number): number { return 0; }
export function getTouchY(_i: number): number { return 0; }
export function isTouchActive(_i: number): boolean { return false; }
export function getMaxTouchPoints(): number { return 0; }
export function getGamepadAxis(_a: number): number { return 0; }
export function setMenuButtonExits(_exits: boolean): void {}
