/**
 * TEMPORARY stand-in for src/frame.ts (being rewritten; today it imports
 * @bloomengine, which doesn't build here). Only onBeforeFrame is needed by
 * src/audio/context.ts; the test drives tickAudio() itself on a 16 ms timer,
 * so the callback is kept but never run. Delete this file (and point
 * main.ts at ../../src/audio) once src/frame.ts builds on its own.
 */
const before: (() => void)[] = [];
export function onBeforeFrame(fn: () => void): void { before.push(fn); }
