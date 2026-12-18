/**
 * Web Audio over perry/audio, end to end on the real mixer, QUIETLY (the
 * loudest voice is a 440 Hz tone at amplitude 0.5 x gain 0.05).
 *
 * BufferSource -> Gain -> StereoPanner -> Panner -> destination with a
 * generated buffer, played for about half a second; then a short one-shot
 * twice. Checks the clock, the voice, gain automation, the panner's
 * distance gain and pan, stop(), onended, and that a buffer is written as a
 * WAV once. Then an <audio> element (streamed by perry/audio, volume 0.05)
 * on a 0.3 s WAV: duration, play, ended, loop, pause, seek rules. Prints
 * PASS/FAIL lines; exits 1 on any FAIL.
 *
 * shim/ mirrors src/ with symlinks plus a stand-in frame.ts (src/frame.ts is
 * being rewritten); the frame loop is replaced by tickAudio() on a 16 ms
 * timer.
 */
import { readdirSync, existsSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isPlaying } from "perry/audio";
import { AudioContext, tickAudio, spatialize, mixOf, PannerNode } from "./shim/audio/context.ts";
import { HTMLAudioElement } from "./shim/audio/media.ts";
import { encodeWav } from "./shim/audio/probe.ts";
import { defaultDocument } from "./shim/dom/index.ts";

let failures = 0;
function check(name: string, ok: boolean, detail: string): void {
  console.log((ok ? "PASS " : "FAIL ") + name + (detail === "" ? "" : " (" + detail + ")"));
  if (!ok) failures++;
}
function near(a: number, b: number, eps: number): boolean { return Math.abs(a - b) <= eps; }
function sleep(ms: number): Promise<void> { return new Promise((resolve) => { setTimeout(resolve, ms); }); }
function f3(x: number): string { return x.toFixed(4); }

async function main(): Promise<void> {
  const ctx = new AudioContext();

  // the frame loop: tickAudio on a 16 ms timer
  const timer = setInterval(tickAudio, 16);

  // --- the clock
  const t0 = ctx.currentTime;
  await sleep(200);
  const t1 = ctx.currentTime;
  check("currentTime advances in real time", near(t1 - t0, 0.2, 0.06), "+" + f3(t1 - t0) + " s over 200 ms");

  // --- a generated 440 Hz buffer with writable channel data
  const rate = 44100;
  const buf = ctx.createBuffer(1, rate, rate);
  const data = buf.getChannelData(0);
  for (let i = 0; i < data.length; i++) data[i] = 0.5 * Math.sin(2 * Math.PI * 440 * i / rate);
  check("getChannelData is real and writable", buf.getChannelData(0) === data && near(data[25] ?? 0, 0.5 * Math.sin(2 * Math.PI * 440 * 25 / rate), 1e-6) && buf.duration === 1, "");

  // --- the graph
  const s = ctx.createBufferSource();
  s.buffer = buf;
  s.loop = true;
  const gain = ctx.createGain();
  gain.gain.value = 0.05;
  const stereo = ctx.createStereoPanner();
  stereo.pan.value = 0;
  const panner = ctx.createPanner();
  panner.panningModel = "equalpower";
  panner.distanceModel = "inverse";
  panner.refDistance = 1;
  panner.rolloffFactor = 1;
  panner.maxDistance = 400;
  panner.positionX.value = 0; panner.positionY.value = 0; panner.positionZ.value = -3;   // 3 m straight ahead
  s.connect(gain).connect(stereo).connect(panner).connect(ctx.destination);

  // --- the panner's math (listener at the origin facing -z)
  const ahead = spatialize(panner, ctx.listener, ctx.currentTime);
  check("inverse distance gain at 3 m (ref 1, rolloff 1) = 1/3", near(ahead.gain, 1 / 3, 1e-9), f3(ahead.gain));
  check("pan straight ahead = 0", near(ahead.pan, 0, 1e-9), f3(ahead.pan));
  const right = new PannerNode(ctx, { positionX: 3, positionZ: 0 });
  const r = spatialize(right, ctx.listener, ctx.currentTime);
  check("source to the right: pan +1, gain 1/3", near(r.pan, 1, 1e-9) && near(r.gain, 1 / 3, 1e-9), "pan " + f3(r.pan));
  const left = new PannerNode(ctx, { positionX: -2, positionZ: 2 });   // behind-left at 45 degrees
  const l = spatialize(left, ctx.listener, ctx.currentTime);
  check("source behind-left: pan -0.5 (equal-power azimuth folded)", near(l.pan, -0.5, 1e-9), "pan " + f3(l.pan));
  const lin = new PannerNode(ctx, { positionZ: -50, distanceModel: "linear", refDistance: 10, maxDistance: 110, rolloffFactor: 1 });
  check("linear distance gain at 50 m (ref 10, max 110) = 0.6", near(spatialize(lin, ctx.listener, 0).gain, 0.6, 1e-9), f3(spatialize(lin, ctx.listener, 0).gain));
  const exp = new PannerNode(ctx, { positionZ: -4, distanceModel: "exponential", refDistance: 1, rolloffFactor: 2 });
  check("exponential distance gain at 4 m (ref 1, rolloff 2) = 1/16", near(spatialize(exp, ctx.listener, 0).gain, 1 / 16, 1e-9), f3(spatialize(exp, ctx.listener, 0).gain));
  const m = mixOf(s);
  check("route gain = 0.05 x 1/3", near(m.gain, 0.05 / 3, 1e-9), f3(m.gain));

  // --- start in the future
  const when = ctx.currentTime + 0.1;
  s.start(when);
  await sleep(40);
  check("not started before its time", s._playbackId === 0, "");
  await sleep(120);
  const id = s._playbackId;
  check("started on time (within a frame)", s._begunAt >= when && s._begunAt - when < 0.017, "late by " + f3(s._begunAt - when) + " s");
  check("perry/audio voice is playing", id !== 0 && isPlaying(id), "PlaybackId " + String(id));

  // --- gain automation, live: 0.05 -> 0.02 over 0.3 s, then a target
  const a0 = ctx.currentTime;
  gain.gain.setValueAtTime(0.05, a0);
  gain.gain.linearRampToValueAtTime(0.02, a0 + 0.3);
  check("linear ramp midpoint = 0.035", near(gain.gain._valueAt(a0 + 0.15), 0.035, 1e-9), f3(gain.gain._valueAt(a0 + 0.15)));
  await sleep(150);
  const live = gain.gain.value;
  const expected = 0.05 + (0.02 - 0.05) * Math.min(1, (ctx.currentTime - a0) / 0.3);
  check("live ramp value follows the clock", near(live, expected, 1e-3) && live < 0.05 && live > 0.02, f3(live) + " vs " + f3(expected));
  await sleep(200);
  check("ramp reaches its end value 0.02", near(gain.gain.value, 0.02, 1e-9), f3(gain.gain.value));
  const b0 = ctx.currentTime;
  gain.gain.setTargetAtTime(0.04, b0, 0.1);
  const want = 0.04 + (0.02 - 0.04) * Math.exp(-0.1 / 0.1);
  check("setTargetAtTime after one time constant", near(gain.gain._valueAt(b0 + 0.1), want, 1e-9), f3(gain.gain._valueAt(b0 + 0.1)));
  check("voice volume = gain x distance gain", near(mixOf(s).gain, gain.gain.value / 3, 1e-4), f3(mixOf(s).gain));

  // --- moving the panner each frame changes the mix
  panner.positionZ.value = -9;
  check("panner at 9 m: distance gain 1/9", near(spatialize(panner, ctx.listener, ctx.currentTime).gain, 1 / 9, 1e-9), "");
  await sleep(40);
  check("still playing after updates", isPlaying(id), "");

  // --- stop and onended
  let ended = false;
  s.onended = () => { ended = true; };
  s.stop();
  check("stop() ends the voice now", s._playbackId === 0 && !isPlaying(id), "");
  await sleep(50);
  check("onended fired after stop()", ended, "");

  // --- a one-shot, twice: ends by itself, fires onended, its buffer written once
  const shortBuf = ctx.createBuffer(1, Math.round(rate * 0.15), rate);
  const sd = shortBuf.getChannelData(0);
  for (let i = 0; i < sd.length; i++) sd[i] = 0.5 * Math.sin(2 * Math.PI * 660 * i / rate) * (1 - i / sd.length);
  let endedCount = 0;
  for (let k = 0; k < 2; k++) {
    const o = ctx.createBufferSource();
    o.buffer = shortBuf;
    const g = ctx.createGain();
    g.gain.value = 0.05;
    o.connect(g).connect(ctx.destination);
    o.onended = () => { endedCount++; };
    o.start(ctx.currentTime + k * 0.2);
  }
  await sleep(600);
  check("one-shots ended by themselves and fired onended", endedCount === 2, String(endedCount) + " of 2");
  const dir = tmpdir().replace(/\/?$/, "/") + "perry-dom-audio-" + String(process.pid) + "/";
  const files = existsSync(dir) ? readdirSync(dir) : [];
  check("each buffer written as a WAV once (2 buffers, 3 plays)", files.length === 2, String(files.length) + " files in " + dir);
  console.log("TEMPDIR " + dir);

  // --- <audio>: a 0.3 s WAV streamed by perry/audio
  const wavPath = tmpdir().replace(/\/?$/, "/") + "perry-dom-audio-test-" + String(process.pid) + ".wav";
  const tone = new Float32Array(Math.round(rate * 0.3));
  for (let i = 0; i < tone.length; i++) tone[i] = 0.5 * Math.sin(2 * Math.PI * 550 * i / rate);
  writeFileSync(wavPath, encodeWav([tone], rate));
  const el = new HTMLAudioElement(defaultDocument(), "audio");
  el.volume = 0.05;
  const seen: string[] = [];
  for (const type of ["canplaythrough", "play", "playing", "pause", "ended"]) el.addEventListener(type, () => { seen.push(type); });
  el.src = "file://" + wavPath;
  await sleep(50);
  check("<audio> loads: canplaythrough, duration 0.3 s", seen.includes("canplaythrough") && near(el.duration, 0.3, 1e-3), "duration " + f3(el.duration));
  await el.play();
  const eid = el._playbackId;
  check("<audio> plays a perry/audio voice", eid !== 0 && isPlaying(eid) && !el.paused, "PlaybackId " + String(eid));
  await sleep(150);
  check("<audio> currentTime advances", el.currentTime > 0.08 && el.currentTime < 0.3, f3(el.currentTime));
  await sleep(300);
  check("<audio> ends: ended event, paused, ended", seen.includes("ended") && el.paused && el.ended && !isPlaying(eid), seen.join(","));
  el.loop = true;
  await el.play();
  await sleep(450);
  check("<audio loop> still playing past its length", !el.paused && el._playbackId !== 0 && isPlaying(el._playbackId) && el.currentTime < 0.3, "currentTime " + f3(el.currentTime));
  el.pause();
  const lid = el._playbackId;
  check("<audio> pause pauses the voice", el.paused && lid !== 0 && !isPlaying(lid), "");
  let threw = false;
  try { el.currentTime = 0.1; } catch (e) { threw = e instanceof Error && e.message.includes("NotSupportedError"); }
  check("<audio> seeking mid-sound throws NotSupportedError", threw, "");
  el.currentTime = 0;
  check("<audio> currentTime = 0 restarts", el.currentTime === 0 && el._playbackId === 0, "");
  el.removeAttribute("src");
  rmSync(wavPath, { force: true });

  // --- closing
  check("clock still advancing", ctx.currentTime > t1 + 1, f3(ctx.currentTime) + " s");
  clearInterval(timer);
  console.log(failures === 0 ? "ALL PASS" : String(failures) + " FAILED");
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e: unknown) => { console.log("FAIL uncaught: " + (e instanceof Error ? e.message : String(e))); process.exit(1); });
