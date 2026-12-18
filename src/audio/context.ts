/**
 * Web Audio on perry/audio's mixer.
 *
 * Adapted from @bloomengine/web's audio (MIT, see LICENSE.bloom), moved from
 * Bloom's mixer to perry's own `perry/audio`.
 *
 * The node graph lives here, in TypeScript; perry/audio plays the samples.
 * Each playing source (AudioBufferSourceNode, OscillatorNode) is one
 * perry/audio voice (a PlaybackId), and once a frame (tickAudio, run through
 * onBeforeFrame) its settings are worked out from its paths through the
 * graph to the destination:
 *   - gain: the product of the GainNodes on a path (with their AudioParam
 *     automation: setValueAtTime, linear and exponential ramps,
 *     setTargetAtTime, setValueCurveAtTime, cancel...), summed over paths,
 *     then clamped to 0..1 (perry/audio's voice volume range)
 *   - stereo pan: a StereoPannerNode on the loudest path
 *   - 3D: a PannerNode on the loudest path, with the context's AudioListener,
 *     becomes a gain times a pan, computed here each frame from the listener's
 *     position and orientation and the panner's position and orientation:
 *     the inverse, linear and exponential distance models (refDistance,
 *     maxDistance, rolloffFactor), the sound cone, and equal-power panning
 *     from the azimuth. panningModel "HRTF" is panned the same equal-power
 *     way (no head-related filtering). The pan adds to a StereoPannerNode's.
 *   - rate: playbackRate and detune (an oscillator's frequency and detune),
 *     clamped to perry/audio's 0.25..4
 * Volume, pan and rate are set once a frame, without ramps inside the mixer,
 * so fast automation is stepped at the frame rate (about 16 ms).
 *
 * Not filtered: perry/audio has no per-voice filter, so a BiquadFilterNode
 * (lowpass, highpass, or any other type, and however its frequency is
 * automated) passes the sound through UNFILTERED. Its AudioParams still
 * work and getFrequencyResponse gives the real biquad response; only the
 * sound isn't filtered.
 *
 * Passed through unchanged (no perry/audio counterpart): DynamicsCompressor,
 * Delay, Convolver, WaveShaper, ChannelSplitter, ChannelMerger and Analyser
 * nodes. Their gains downstream still apply, so a reverb send through a
 * ConvolverNode adds its (dry) level. An AnalyserNode reports silence.
 * Unsupported, and throwing an Error: connecting a node to an AudioParam,
 * IIRFilterNode, ScriptProcessorNode, AudioWorklet, media streams,
 * OfflineAudioContext rendering, loopStart/loopEnd, and an offset into
 * decoded MP3/Ogg audio.
 *
 * Samples: an AudioBuffer made with createBuffer (or decoded from a WAV) has
 * real, writable Float32Array channels; when it first plays, it is written
 * as a 16-bit WAV in a temporary folder (under os.tmpdir(), removed at exit)
 * and loaded into perry/audio, once per buffer (and per start offset); later
 * changes to its samples aren't heard. decodeAudioData of MP3/Ogg hands
 * perry/audio the file the bytes came from (fetch.ts remembers it) or a
 * temporary copy; such a buffer has no samples here (getChannelData throws).
 *
 * Time: currentTime is real time while the context runs (frozen while
 * suspended). A source started in the future starts at the first frame at
 * or after its time; one started now starts immediately. Ends are timed
 * here from the buffer's length and rate (and perry/audio's onEnded).
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import {
  loadSound as paLoad, play as paPlay, stop as paStop, pause as paPause, resume as paResume,
  setVolume as paSetVolume, setRate as paSetRate, setPan as paSetPan, getDuration as paDuration,
  onEnded as paOnEnded, createBus as paCreateBus,
} from "perry/audio";
import { Event, EventTarget } from "../dom/index.ts";
import { sourceFile } from "../fetch.ts";
import { onBeforeFrame } from "../frame.ts";
import { decodeWav, encodeWav, extensionFor, probeAudio } from "./probe.ts";

/** Milliseconds, as precisely as the platform gives them. */
function nowMs(): number { return performance.now(); }

function clamp(v: number, lo: number, hi: number): number { return v < lo ? lo : v > hi ? hi : v; }

/**
 * The perry/audio bus every Web Audio sound plays through. Making it starts
 * perry/audio's engine (a few hundred ms on Apple), so AudioContext's
 * constructor makes it, not the first start().
 */
let webBus = 0;
function bus(): number {
  if (webBus === 0) webBus = paCreateBus("web-audio", 0);
  return webBus;
}

// ---------------------------------------------------------------- temporary files

let tempDir = "";
let tempCount = 0;
/** Bytes as a file perry/audio can load, in this process's temporary folder (removed at exit). */
export function tempAudioFile(bytes: Uint8Array, ext: string): string {
  if (tempDir === "") {
    tempDir = tmpdir().replace(/\/?$/, "/") + "perry-dom-audio-" + String(process.pid) + "/";
    mkdirSync(tempDir, { recursive: true });
    const dir = tempDir;
    process.on("exit", () => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } });
  }
  const file = tempDir + "audio-" + String(++tempCount) + "." + ext;
  writeFileSync(file, bytes);
  return file;
}

// ---------------------------------------------------------------- AudioParam

interface ParamEvent { kind: "set" | "linear" | "exp" | "target" | "curve"; time: number; value: number; tc: number; curve: number[]; duration: number }

function setEvent(value: number, time: number): ParamEvent { return { kind: "set", time, value, tc: 0, curve: [], duration: 0 }; }

export class AudioParam {
  readonly defaultValue: number;
  readonly minValue: number;
  readonly maxValue: number;
  automationRate: "a-rate" | "k-rate" = "a-rate";
  /** @internal the value before the first event */ _base: number;
  /** @internal */ _events: ParamEvent[] = [];
  private readonly ctx: BaseAudioContext;

  constructor(ctx: BaseAudioContext, value: number, min = -3.4028234663852886e38, max = 3.4028234663852886e38) {
    this.ctx = ctx;
    this.defaultValue = value;
    this._base = value;
    this.minValue = min;
    this.maxValue = max;
  }

  get value(): number { return this._valueAt(this.ctx.currentTime); }
  set value(v: number) {
    if (this._events.length === 0) { this._base = this.clamp(v); return; }
    this.setValueAtTime(v, this.ctx.currentTime);
  }

  private clamp(v: number): number { return Math.min(this.maxValue, Math.max(this.minValue, Number(v))); }
  private insert(e: ParamEvent): this {
    if (!Number.isFinite(e.time) || e.time < 0) throw new RangeError("AudioParam: time must be finite and >= 0");
    // events that are over fold into one, so a page that schedules every frame stays cheap
    this._settle(this.ctx.currentTime);
    // events at the same time keep their order; a new one goes after them
    let i = this._events.length;
    while (i > 0 && (this._events[i - 1] as ParamEvent).time > e.time) i--;
    this._events.splice(i, 0, e);
    return this;
  }
  setValueAtTime(value: number, time: number): this { return this.insert(setEvent(this.clamp(value), Math.max(0, time))); }
  linearRampToValueAtTime(value: number, time: number): this { return this.insert({ kind: "linear", time: Math.max(0, time), value: this.clamp(value), tc: 0, curve: [], duration: 0 }); }
  exponentialRampToValueAtTime(value: number, time: number): this {
    if (value === 0) throw new RangeError("exponentialRampToValueAtTime: the value can't be 0");
    return this.insert({ kind: "exp", time: Math.max(0, time), value: this.clamp(value), tc: 0, curve: [], duration: 0 });
  }
  setTargetAtTime(target: number, time: number, timeConstant: number): this {
    if (timeConstant < 0) throw new RangeError("setTargetAtTime: timeConstant must be >= 0");
    return this.insert({ kind: "target", time: Math.max(0, time), value: this.clamp(target), tc: timeConstant, curve: [], duration: 0 });
  }
  setValueCurveAtTime(values: ArrayLike<number>, time: number, duration: number): this {
    if (values.length < 2) throw new RangeError("setValueCurveAtTime: the curve needs at least 2 values");
    if (!(duration > 0)) throw new RangeError("setValueCurveAtTime: duration must be > 0");
    return this.insert({ kind: "curve", time: Math.max(0, time), value: Number(values[values.length - 1] ?? 0), tc: 0, curve: Array.from(values), duration });
  }
  cancelScheduledValues(time: number): this {
    const keep = this._events.filter((e) => e.time < time);
    if (keep.length !== this._events.length) this._events = keep;
    return this;
  }
  cancelAndHoldAtTime(time: number): this {
    const held = this._valueAt(time);
    this.cancelScheduledValues(time);
    return this.setValueAtTime(held, time);
  }

  /** @internal the value at a time, from the events (the Web Audio spec's rules) */
  _valueAt(t: number): number {
    let v = this._base;
    let start = 0;   // where the current segment starts (time); v is the value there
    const ev = this._events;
    const n = ev.length;
    for (let i = 0; i < n; i++) {
      const e = ev[i] as ParamEvent;
      switch (e.kind) {
        case "set":
          if (t < e.time) return v;
          v = e.value; start = e.time;
          break;
        case "linear": case "exp": {
          if (t < e.time) {
            if (t <= start || e.time <= start) return v;
            const f = (t - start) / (e.time - start);
            if (e.kind === "exp" && v !== 0 && v * e.value > 0) return v * Math.pow(e.value / v, f);
            return v + (e.value - v) * f;
          }
          v = e.value; start = e.time;
          break;
        }
        case "target": {
          if (t < e.time) return v;
          const next = ev[i + 1];
          // a ramp after a target starts where the target began; other events end it at their time
          const end = next === undefined ? Infinity : next.kind === "linear" || next.kind === "exp" ? e.time : next.time;
          const from = v;
          const at = (x: number): number => (e.tc === 0 ? e.value : e.value + (from - e.value) * Math.exp(-(x - e.time) / e.tc));
          if (t < end) return at(t);
          v = at(end); start = end;
          break;
        }
        case "curve": {
          if (t < e.time) return v;
          const k = e.curve.length;
          if (t < e.time + e.duration && k > 1) {
            const pos = ((t - e.time) / e.duration) * (k - 1);
            const j = Math.floor(pos);
            const a = e.curve[j] ?? 0, b = e.curve[Math.min(k - 1, j + 1)] ?? a;
            return a + (b - a) * (pos - j);
          }
          v = e.value; start = e.time + e.duration;
          break;
        }
      }
    }
    return v;
  }

  /** @internal fold the events that have started by `now` into one, keeping every value from now on */
  _settle(now: number): void {
    const ev = this._events;
    const n = ev.length;
    if (n === 0) return;
    let k = -1;
    for (let i = 0; i < n; i++) { if ((ev[i] as ParamEvent).time <= now) k = i; else break; }
    if (k < 0) return;
    const e = ev[k] as ParamEvent;
    if (e.kind === "set" || (e.kind === "curve" && now < e.time + e.duration)) {
      // these don't depend on what came before
      if (k > 0) this._events = ev.slice(k);
    } else if (e.kind === "target") {
      // depends only on the value where it starts
      if (k > 0) { this._base = this._valueAt(e.time); this._events = ev.slice(k); }
    } else {
      // a ramp or a curve that is over: its end value from its end time
      const end = e.kind === "curve" ? e.time + e.duration : e.time;
      this._events = [setEvent(e.value, end)].concat(ev.slice(k + 1));
    }
    // a target that has arrived is its value from then on (the event stays: a later ramp starts from its time)
    if (this._events.length === 1) {
      const only = this._events[0] as ParamEvent;
      if (only.kind === "target" && Math.abs(this._valueAt(now) - only.value) <= 1e-6 * Math.max(1, Math.abs(only.value))) this._events = [setEvent(only.value, only.time)];
    }
  }
}

// ---------------------------------------------------------------- nodes

type Output = AudioNode | AudioParam;

export class AudioNode extends EventTarget {
  readonly context: BaseAudioContext;
  readonly numberOfInputs: number;
  readonly numberOfOutputs: number;
  channelCount = 2;
  channelCountMode: "max" | "clamped-max" | "explicit" = "max";
  channelInterpretation: "speakers" | "discrete" = "speakers";
  /** @internal */ _outputs: AudioNode[] = [];

  constructor(context: BaseAudioContext, inputs = 1, outputs = 1) {
    super();
    if (!(context instanceof BaseAudioContext)) throw new TypeError("AudioNode: the first argument must be an AudioContext");
    this.context = context;
    this.numberOfInputs = inputs;
    this.numberOfOutputs = outputs;
  }
  connect<T extends Output>(destination: T, _output = 0, _input = 0): T {
    if (destination instanceof AudioParam) throw new Error("NotSupportedError: connecting a node to an AudioParam (modulation) isn't supported on perry/audio");
    const node = destination as unknown as AudioNode;
    if (node.context !== this.context) throw new Error("InvalidAccessError: nodes from different contexts");
    if (!this._outputs.includes(node)) this._outputs.push(node);
    return destination;
  }
  disconnect(destination?: Output | number, ..._rest: unknown[]): void {
    if (destination === undefined || typeof destination === "number") { this._outputs = []; return; }
    const i = this._outputs.indexOf(destination as unknown as AudioNode);
    if (i < 0) throw new Error("InvalidAccessError: not connected to that destination");
    this._outputs.splice(i, 1);
  }
}

export class AudioDestinationNode extends AudioNode {
  readonly maxChannelCount = 2;
  constructor(ctx: BaseAudioContext) { super(ctx, 1, 0); }
}

export class GainNode extends AudioNode {
  readonly gain: AudioParam;
  constructor(ctx: BaseAudioContext, options: { gain?: number } = {}) { super(ctx); this.gain = new AudioParam(ctx, options.gain ?? 1); }
}

export class StereoPannerNode extends AudioNode {
  readonly pan: AudioParam;
  constructor(ctx: BaseAudioContext, options: { pan?: number } = {}) { super(ctx); this.pan = new AudioParam(ctx, options.pan ?? 0, -1, 1); }
}

export interface PannerOptions {
  positionX?: number; positionY?: number; positionZ?: number; orientationX?: number; orientationY?: number; orientationZ?: number;
  refDistance?: number; maxDistance?: number; rolloffFactor?: number; distanceModel?: string; panningModel?: string;
  coneInnerAngle?: number; coneOuterAngle?: number; coneOuterGain?: number;
}
export class PannerNode extends AudioNode {
  readonly positionX: AudioParam; readonly positionY: AudioParam; readonly positionZ: AudioParam;
  readonly orientationX: AudioParam; readonly orientationY: AudioParam; readonly orientationZ: AudioParam;
  refDistance: number; maxDistance: number; rolloffFactor: number;
  distanceModel: string; panningModel: string;
  coneInnerAngle: number; coneOuterAngle: number; coneOuterGain: number;
  constructor(ctx: BaseAudioContext, o: PannerOptions = {}) {
    super(ctx);
    this.positionX = new AudioParam(ctx, o.positionX ?? 0); this.positionY = new AudioParam(ctx, o.positionY ?? 0); this.positionZ = new AudioParam(ctx, o.positionZ ?? 0);
    this.orientationX = new AudioParam(ctx, o.orientationX ?? 1); this.orientationY = new AudioParam(ctx, o.orientationY ?? 0); this.orientationZ = new AudioParam(ctx, o.orientationZ ?? 0);
    this.refDistance = o.refDistance ?? 1; this.maxDistance = o.maxDistance ?? 10000; this.rolloffFactor = o.rolloffFactor ?? 1;
    this.distanceModel = o.distanceModel ?? "inverse"; this.panningModel = o.panningModel ?? "equalpower";
    this.coneInnerAngle = o.coneInnerAngle ?? 360; this.coneOuterAngle = o.coneOuterAngle ?? 360; this.coneOuterGain = o.coneOuterGain ?? 0;
  }
  setPosition(x: number, y: number, z: number): void { this.positionX.value = x; this.positionY.value = y; this.positionZ.value = z; }
  setOrientation(x: number, y: number, z: number): void { this.orientationX.value = x; this.orientationY.value = y; this.orientationZ.value = z; }
}

/** Sound through it is NOT filtered (perry/audio has no per-voice filter); see the header. */
export class BiquadFilterNode extends AudioNode {
  type: string;
  readonly frequency: AudioParam; readonly detune: AudioParam; readonly Q: AudioParam; readonly gain: AudioParam;
  constructor(ctx: BaseAudioContext, o: { type?: string; frequency?: number; detune?: number; Q?: number; gain?: number } = {}) {
    super(ctx);
    this.type = o.type ?? "lowpass";
    this.frequency = new AudioParam(ctx, o.frequency ?? 350, 0, ctx.sampleRate / 2);
    this.detune = new AudioParam(ctx, o.detune ?? 0);
    this.Q = new AudioParam(ctx, o.Q ?? 1);
    this.gain = new AudioParam(ctx, o.gain ?? 0);
  }
  /** The filter's response (the Audio EQ Cookbook coefficients Web Audio uses), though the sound isn't filtered. */
  getFrequencyResponse(freqs: Float32Array, mag: Float32Array, phase: Float32Array): void {
    const t = this.context.currentTime, fs = this.context.sampleRate;
    const f0 = this.frequency._valueAt(t) * Math.pow(2, this.detune._valueAt(t) / 1200);
    const q = this.Q._valueAt(t), dbGain = this.gain._valueAt(t);
    const w0 = 2 * Math.PI * Math.max(1e-6, Math.min(f0, fs / 2)) / fs, cw = Math.cos(w0), sw = Math.sin(w0);
    const A = Math.pow(10, dbGain / 40);
    let b0 = 1, b1 = 0, b2 = 0, a0 = 1, a1 = 0, a2 = 0;
    switch (this.type) {
      case "lowpass": case "highpass": {
        const alpha = sw / (2 * Math.pow(10, q / 20));
        const lp = this.type === "lowpass";
        b0 = lp ? (1 - cw) / 2 : (1 + cw) / 2; b1 = lp ? 1 - cw : -(1 + cw); b2 = b0;
        a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha; break;
      }
      case "bandpass": { const alpha = sw / (2 * q); b0 = alpha; b1 = 0; b2 = -alpha; a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha; break; }
      case "notch": { const alpha = sw / (2 * q); b0 = 1; b1 = -2 * cw; b2 = 1; a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha; break; }
      case "allpass": { const alpha = sw / (2 * q); b0 = 1 - alpha; b1 = -2 * cw; b2 = 1 + alpha; a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha; break; }
      case "peaking": { const alpha = sw / (2 * q); b0 = 1 + alpha * A; b1 = -2 * cw; b2 = 1 - alpha * A; a0 = 1 + alpha / A; a1 = -2 * cw; a2 = 1 - alpha / A; break; }
      case "lowshelf": case "highshelf": {
        const alpha = sw / 2 * Math.sqrt(2), s = 2 * Math.sqrt(A) * alpha, sign = this.type === "lowshelf" ? 1 : -1;
        b0 = A * ((A + 1) - sign * (A - 1) * cw + s); b1 = sign * 2 * A * ((A - 1) - sign * (A + 1) * cw); b2 = A * ((A + 1) - sign * (A - 1) * cw - s);
        a0 = (A + 1) + sign * (A - 1) * cw + s; a1 = -sign * 2 * ((A - 1) + sign * (A + 1) * cw); a2 = (A + 1) + sign * (A - 1) * cw - s; break;
      }
    }
    for (let i = 0; i < freqs.length; i++) {
      const f = freqs[i] ?? 0;
      if (f < 0 || f > fs / 2) { mag[i] = NaN; phase[i] = NaN; continue; }
      const w = 2 * Math.PI * f / fs, c1 = Math.cos(w), s1 = Math.sin(w), c2 = Math.cos(2 * w), s2 = Math.sin(2 * w);
      const nr = b0 + b1 * c1 + b2 * c2, ni = -(b1 * s1 + b2 * s2);
      const dr = a0 + a1 * c1 + a2 * c2, di = -(a1 * s1 + a2 * s2);
      const d = dr * dr + di * di;
      const re = (nr * dr + ni * di) / d, im = (ni * dr - nr * di) / d;
      mag[i] = Math.hypot(re, im);
      phase[i] = Math.atan2(im, re);
    }
  }
}

/** Nodes with no counterpart in perry/audio's mixer: the sound passes through them unchanged. */
export class PassThroughNode extends AudioNode {}
export class DynamicsCompressorNode extends PassThroughNode {
  readonly threshold: AudioParam; readonly knee: AudioParam; readonly ratio: AudioParam; readonly attack: AudioParam; readonly release: AudioParam;
  readonly reduction = 0;
  constructor(ctx: BaseAudioContext, o: { threshold?: number; knee?: number; ratio?: number; attack?: number; release?: number } = {}) {
    super(ctx);
    this.threshold = new AudioParam(ctx, o.threshold ?? -24, -100, 0); this.knee = new AudioParam(ctx, o.knee ?? 30, 0, 40); this.ratio = new AudioParam(ctx, o.ratio ?? 12, 1, 20);
    this.attack = new AudioParam(ctx, o.attack ?? 0.003, 0, 1); this.release = new AudioParam(ctx, o.release ?? 0.25, 0, 1);
  }
}
export class DelayNode extends PassThroughNode {
  readonly delayTime: AudioParam;
  constructor(ctx: BaseAudioContext, o: { delayTime?: number; maxDelayTime?: number } = {}) { super(ctx); this.delayTime = new AudioParam(ctx, o.delayTime ?? 0, 0, o.maxDelayTime ?? 1); }
}
export class ConvolverNode extends PassThroughNode { buffer: AudioBuffer | null = null; normalize = true; }
export class WaveShaperNode extends PassThroughNode { curve: Float32Array | null = null; oversample = "none"; }
export class ChannelSplitterNode extends PassThroughNode { constructor(ctx: BaseAudioContext, o: { numberOfOutputs?: number } = {}) { super(ctx, 1, o.numberOfOutputs ?? 6); } }
export class ChannelMergerNode extends PassThroughNode { constructor(ctx: BaseAudioContext, o: { numberOfInputs?: number } = {}) { super(ctx, o.numberOfInputs ?? 6, 1); } }
export class AnalyserNode extends PassThroughNode {
  fftSize = 2048; minDecibels = -100; maxDecibels = -30; smoothingTimeConstant = 0.8;
  get frequencyBinCount(): number { return this.fftSize / 2; }
  getFloatFrequencyData(a: Float32Array): void { a.fill(-Infinity); }
  getByteFrequencyData(a: Uint8Array): void { a.fill(0); }
  getFloatTimeDomainData(a: Float32Array): void { a.fill(0); }
  getByteTimeDomainData(a: Uint8Array): void { a.fill(128); }
}
export class IIRFilterNode extends AudioNode {
  constructor(ctx: BaseAudioContext) { super(ctx); throw new Error("NotSupportedError: IIRFilterNode isn't supported on perry/audio (no per-voice filters)"); }
}
export class MediaStreamAudioDestinationNode extends AudioNode {
  constructor(ctx: BaseAudioContext) { super(ctx); throw new Error("NotSupportedError: media streams aren't supported on perry/audio"); }
}
export class ScriptProcessorNode extends AudioNode {
  constructor(ctx: BaseAudioContext) { super(ctx); throw new Error("NotSupportedError: ScriptProcessorNode isn't supported on perry/audio (no sample processing in script)"); }
}

// ---------------------------------------------------------------- AudioBuffer

type Sound = number;

export class AudioBuffer {
  readonly sampleRate: number;
  readonly length: number;
  readonly numberOfChannels: number;
  /** @internal the compressed file perry/audio decodes (no samples here), or null */ readonly _file: string | null;
  private readonly data: Float32Array[];
  /** perry/audio sounds made from this buffer, by start frame (negative: a one-shot from that frame) */
  private readonly sounds = new Map<number, Sound>();

  constructor(options: { length: number; sampleRate: number; numberOfChannels?: number }, file: string | null = null, channels: Float32Array[] | null = null) {
    if (!(options.length >= 0) || !(options.sampleRate > 0)) throw new RangeError("AudioBuffer: bad length or sampleRate");
    const n = options.numberOfChannels ?? 1;
    if (!(n >= 1 && n <= 32)) throw new RangeError("NotSupportedError: numberOfChannels must be 1..32");
    this.sampleRate = options.sampleRate;
    this.length = Math.max(0, Math.round(options.length));
    this.numberOfChannels = n;
    this._file = file;
    if (channels !== null) this.data = channels;
    else if (file !== null) this.data = [];
    else { this.data = []; for (let c = 0; c < n; c++) this.data.push(new Float32Array(this.length)); }
  }
  get duration(): number { return this.length / this.sampleRate; }
  getChannelData(channel: number): Float32Array {
    if (!(channel >= 0 && channel < this.numberOfChannels)) throw new RangeError("IndexSizeError: no channel " + String(channel));
    if (this._file !== null) throw new Error("NotSupportedError: the samples of decoded compressed audio (MP3/Ogg) aren't available on perry (perry/audio decodes them itself); WAV and createBuffer buffers have samples");
    return this.data[channel] as Float32Array;
  }
  copyFromChannel(dest: Float32Array, channel: number, start = 0): void { dest.set(this.getChannelData(channel).subarray(start, start + dest.length)); }
  copyToChannel(src: Float32Array, channel: number, start = 0): void { this.getChannelData(channel).set(src.subarray(0, Math.max(0, this.length - start)), start); }

  /** @internal keep the sound already loaded for a compressed file */
  _adopt(sound: Sound): void { this.sounds.set(0, sound); }

  /**
   * @internal perry/audio's sound for playing this buffer from frame `from`:
   * its file, or its samples written once as a WAV (rotated for a loop, so it
   * loops the whole buffer from there; cut for a one-shot).
   */
  _sound(from: number, loop: boolean): Sound {
    const key = from === 0 ? 0 : loop ? from : -from;
    const cached = this.sounds.get(key);
    if (cached !== undefined) return cached;
    let file: string;
    if (this._file !== null) {
      if (from !== 0) throw new Error("NotSupportedError: start() with an offset into decoded compressed audio (MP3/Ogg) isn't supported on perry (perry/audio voices start at the beginning)");
      file = this._file;
    } else {
      const chans = from === 0 ? this.data : this.data.map((c) => {
        if (!loop) return c.subarray(from);
        const out = new Float32Array(c.length);
        out.set(c.subarray(from), 0);
        out.set(c.subarray(0, from), c.length - from);
        return out;
      });
      file = tempAudioFile(encodeWav(chans, this.sampleRate), "wav");
    }
    const sound = paLoad(file, bus(), false);
    if (sound === 0) throw new Error("EncodingError: perry/audio couldn't load " + file);
    this.sounds.set(key, sound);
    return sound;
  }
}

// ---------------------------------------------------------------- the graph

/** What a source's paths to the destination add up to. */
export interface Route { gain: number; pan: number; panner: PannerNode | null }

/** Walk a node's outputs to the destination, multiplying gains; sum the paths, keep the loudest's pan and panner. */
export function route(node: AudioNode, t: number): Route {
  const out: Route = { gain: 0, pan: 0, panner: null };
  let loudest = -1;
  const walk = (n: AudioNode, gain: number, pan: number, panner: PannerNode | null, depth: number): void => {
    // depth bounds feedback loops (a delay feeding itself); a path this quiet adds nothing
    if (depth > 64 || gain < 1e-9) return;
    const outs = n._outputs;
    for (let i = 0; i < outs.length; i++) {
      const o = outs[i] as AudioNode;
      if (o instanceof AudioDestinationNode) {
        out.gain += gain;
        if (gain > loudest) { loudest = gain; out.pan = pan; out.panner = panner; }
        continue;
      }
      let g = gain, p = pan, pn = panner;
      if (o instanceof GainNode) g *= o.gain._valueAt(t);
      else if (o instanceof StereoPannerNode) p = clamp(o.pan._valueAt(t), -1, 1);
      else if (o instanceof PannerNode) pn = o;
      walk(o, g, p, pn, depth + 1);
    }
  };
  walk(node, 1, 0, null, 0);
  return out;
}

/** A PannerNode's effect for the listener at time t: the distance and cone gain, and an equal-power pan (-1..1). */
export function spatialize(p: PannerNode, l: AudioListener, t: number): { gain: number; pan: number } {
  const px = p.positionX._valueAt(t), py = p.positionY._valueAt(t), pz = p.positionZ._valueAt(t);
  const lx = l.positionX._valueAt(t), ly = l.positionY._valueAt(t), lz = l.positionZ._valueAt(t);
  const sx = px - lx, sy = py - ly, sz = pz - lz;
  const d = Math.hypot(sx, sy, sz);

  // distance
  const ref = Math.max(0, p.refDistance), max = Math.max(ref, p.maxDistance), roll = Math.max(0, p.rolloffFactor);
  let gain: number;
  if (p.distanceModel === "linear") {
    const dd = clamp(d, ref, max);
    gain = max === ref ? 1 : 1 - Math.min(1, roll) * (dd - ref) / (max - ref);
  } else if (p.distanceModel === "exponential") {
    gain = ref === 0 ? (d === 0 ? 1 : 0) : Math.pow(Math.max(d, ref) / ref, -roll);
  } else {
    const dd = Math.max(d, ref);
    gain = ref + roll * (dd - ref) === 0 ? 1 : ref / (ref + roll * (dd - ref));
  }

  // cone
  const inner = p.coneInnerAngle, outer = p.coneOuterAngle;
  if (!(inner >= 360 && outer >= 360) && d > 0) {
    const ox = p.orientationX._valueAt(t), oy = p.orientationY._valueAt(t), oz = p.orientationZ._valueAt(t);
    const ol = Math.hypot(ox, oy, oz);
    if (ol > 0) {
      const dot = -(sx * ox + sy * oy + sz * oz) / (d * ol);   // source orientation · (source → listener)
      const angle = Math.acos(clamp(dot, -1, 1)) * 180 / Math.PI;
      const ai = Math.abs(inner) / 2, ao = Math.abs(outer) / 2;
      let cone: number;
      if (angle <= ai) cone = 1;
      else if (angle >= ao) cone = p.coneOuterGain;
      else cone = 1 + (p.coneOuterGain - 1) * (angle - ai) / (ao - ai);
      gain *= cone;
    }
  }

  // azimuth in the listener's frame (the spec's equal-power panner)
  if (d === 0) return { gain, pan: 0 };
  let fx = l.forwardX._valueAt(t), fy = l.forwardY._valueAt(t), fz = l.forwardZ._valueAt(t);
  let ux = l.upX._valueAt(t), uy = l.upY._valueAt(t), uz = l.upZ._valueAt(t);
  const fl = Math.hypot(fx, fy, fz);
  if (fl === 0) return { gain, pan: 0 };
  fx /= fl; fy /= fl; fz /= fl;
  // right = forward × up
  let rx = fy * uz - fz * uy, ry = fz * ux - fx * uz, rz = fx * uy - fy * ux;
  const rl = Math.hypot(rx, ry, rz);
  if (rl === 0) return { gain, pan: 0 };
  rx /= rl; ry /= rl; rz /= rl;
  // the up that is square to both: right × forward
  ux = ry * fz - rz * fy; uy = rz * fx - rx * fz; uz = rx * fy - ry * fx;
  const nx = sx / d, ny = sy / d, nz = sz / d;
  const up = nx * ux + ny * uy + nz * uz;
  let qx = nx - up * ux, qy = ny - up * uy, qz = nz - up * uz;
  const ql = Math.hypot(qx, qy, qz);
  if (ql === 0) return { gain, pan: 0 };   // straight above or below
  qx /= ql; qy /= ql; qz /= ql;
  let az = Math.acos(clamp(qx * rx + qy * ry + qz * rz, -1, 1)) * 180 / Math.PI;
  if (qx * fx + qy * fy + qz * fz < 0) az = 360 - az;
  az = az <= 270 ? 90 - az : 450 - az;
  if (az < -90) az = -180 - az;
  else if (az > 90) az = 180 - az;
  return { gain, pan: az / 90 };
}

/** The volume (0..1) and pan (-1..1) a node's sound gets now: its route, its panner and the listener. */
export function mixOf(node: AudioNode): { gain: number; pan: number } {
  const ctx = node.context;
  const t = ctx.currentTime;
  const r = route(node, t);
  let gain = r.gain, pan = r.pan;
  if (r.panner !== null) {
    const s = spatialize(r.panner, ctx.listener, t);
    gain *= s.gain;
    pan += s.pan;
  }
  return { gain: clamp(gain, 0, 1), pan: clamp(pan, -1, 1) };
}

/** Something outside a context that updates once a frame (media elements); `now` in seconds. */
export interface Playing { _tick(now: number, dt: number): void }

// ---------------------------------------------------------------- voices

/** One perry/audio voice: started, steered every frame, stopped. */
class Voice {
  /** the PlaybackId, 0 when there is none */
  id = 0;
  /** perry/audio said it ended by itself */
  endedNatively = false;
  private gain = -1; private rate = -1; private pan = 2;

  start(sound: Sound, loop: boolean, gain: number, rate: number, pan: number): boolean {
    const r = clamp(rate, 0.25, 4);
    const id = paPlay(sound, gain, loop, r, pan, 0);
    if (id === 0) return false;
    this.id = id;
    this.endedNatively = false;
    // perry/audio's play() may ignore its pan argument (Apple); set it on the voice too
    if (pan !== 0) paSetPan(id, pan);
    this.gain = gain; this.rate = r; this.pan = pan;
    paOnEnded(id, () => { if (this.id === id) { this.id = 0; this.endedNatively = true; } });
    return true;
  }
  update(gain: number, rate: number, pan: number): void {
    const id = this.id;
    if (id === 0) return;
    if (Math.abs(gain - this.gain) > 1e-5) { paSetVolume(id, gain, 0); this.gain = gain; }
    const r = clamp(rate, 0.25, 4);
    if (Math.abs(r - this.rate) > 1e-5) { paSetRate(id, r); this.rate = r; }
    if (Math.abs(pan - this.pan) > 1e-4) { paSetPan(id, pan); this.pan = pan; }
  }
  pause(): void { if (this.id !== 0) paPause(this.id); }
  resume(): void { if (this.id !== 0) paResume(this.id); }
  stop(): void { const id = this.id; this.id = 0; if (id !== 0) paStop(id, 0); }
}

// ---------------------------------------------------------------- sources

export class AudioScheduledSourceNode extends AudioNode {
  onended: ((e: Event) => void) | null = null;
  /** @internal */ _startAt = -1;
  /** @internal */ _stopAt = Infinity;
  /** @internal */ _state: "idle" | "scheduled" | "playing" | "done" = "idle";
  constructor(ctx: BaseAudioContext) { super(ctx, 0, 1); }
  start(when = 0): void {
    if (this._state !== "idle") throw new Error("InvalidStateError: start() can only be called once");
    if (!(when >= 0) || !Number.isFinite(when)) throw new RangeError("start(): when must be a finite number >= 0");
    this._startAt = when;
    this._prepare();
    this._state = "scheduled";
    const ctx = this.context;
    if (ctx.state === "closed") { this._ended(); return; }
    ctx._playing.add(this);
    // a start that is due now begins now; a later one on its own timer (and failing that, at a frame)
    const wait = when - ctx.currentTime;
    if (ctx.state === "running" && wait <= 0) this._tick(ctx.currentTime, 0);
    else if (ctx.state === "running") setTimeout(() => { if (this._state === "scheduled" && ctx.state === "running") this._tick(ctx.currentTime, 0); }, Math.max(0, wait * 1000 - 0.5));
  }
  stop(when = 0): void {
    if (this._state === "idle") throw new Error("InvalidStateError: stop() before start()");
    if (!(when >= 0) || !Number.isFinite(when)) throw new RangeError("stop(): when must be a finite number >= 0");
    this._stopAt = when;
    if (this._state !== "done" && when <= this.context.currentTime) this._tick(this.context.currentTime, 0);
  }
  /** @internal get the sound ready when start() is called (so errors throw from start()) */
  _prepare(): void {}
  /** @internal once a frame */
  _tick(now: number, _dt: number): void { if (now >= this._stopAt && this._state !== "idle") this._ended(); }
  /** @internal perry/audio voices to pause while the context is suspended */
  _suspend(): void {}
  /** @internal */
  _resume(): void {}
  /** @internal */ _ended(): void {
    if (this._state === "done") return;
    this._state = "done";
    this.context._playing.delete(this);
    setTimeout(() => this.dispatchEvent(new Event("ended")), 0);
  }
}

export class AudioBufferSourceNode extends AudioScheduledSourceNode {
  private _buffer: AudioBuffer | null = null;
  readonly playbackRate: AudioParam;
  readonly detune: AudioParam;
  loop: boolean;
  loopStart: number;
  loopEnd: number;
  private readonly voice = new Voice();
  /** seconds of the buffer played (at the playback rate) since the voice began */
  private played = 0;
  private offset = 0;
  private duration = Infinity;
  private began = false;
  /** the context time `played` was last brought up to */
  private lastNow = 0;
  /** @internal for tests and diagnostics: the context time its voice began, -1 before */
  _begunAt = -1;

  constructor(ctx: BaseAudioContext, o: { buffer?: AudioBuffer | null; playbackRate?: number; detune?: number; loop?: boolean; loopStart?: number; loopEnd?: number } = {}) {
    super(ctx);
    this._buffer = o.buffer ?? null;
    this.playbackRate = new AudioParam(ctx, o.playbackRate ?? 1);
    this.detune = new AudioParam(ctx, o.detune ?? 0);
    this.loop = o.loop ?? false;
    this.loopStart = o.loopStart ?? 0;
    this.loopEnd = o.loopEnd ?? 0;
  }
  get buffer(): AudioBuffer | null { return this._buffer; }
  set buffer(b: AudioBuffer | null) {
    if (b !== null && this._buffer !== null) throw new Error("InvalidStateError: the buffer can only be set once");
    this._buffer = b;
    if (b !== null && this._state !== "idle") this._prepare();
  }
  /** @internal for tests and diagnostics: the perry/audio PlaybackId playing now, or 0 */
  get _playbackId(): number { return this.voice.id; }

  override start(when = 0, offset = 0, duration?: number): void {
    if (!(offset >= 0)) throw new RangeError("start(): offset must be >= 0");
    this.offset = offset;
    if (duration !== undefined) {
      if (!(duration >= 0)) throw new RangeError("start(): duration must be >= 0");
      this.duration = duration;
    }
    super.start(when);
  }
  /** The frame the voice starts from, in the buffer. */
  private fromFrame(b: AudioBuffer): number {
    let from = Math.round(this.offset * b.sampleRate);
    if (this.loop && b.length > 0) from %= b.length;
    return Math.min(from, b.length);
  }
  override _prepare(): void {
    const b = this._buffer;
    if (b === null) return;
    if (this.loop && (this.loopStart !== 0 || this.loopEnd !== 0) && !(this.loopStart <= 0 && (this.loopEnd <= 0 || this.loopEnd >= b.duration))) {
      throw new Error("NotSupportedError: loopStart/loopEnd aren't supported on perry (perry/audio loops whole sounds)");
    }
    const from = this.fromFrame(b);
    if (b.length > 0 && from < b.length) b._sound(from, this.loop);
  }
  private rate(t: number): number { return this.playbackRate._valueAt(t) * Math.pow(2, this.detune._valueAt(t) / 1200); }
  private begin(now: number): void {
    const b = this._buffer;
    if (b === null) return;   // silence until a buffer is set
    this.began = true;
    this.lastNow = now;
    this._begunAt = now;
    const from = this.fromFrame(b);
    if (b.length === 0 || from >= b.length) { if (!this.loop) this.finish(); return; }
    const m = mixOf(this);
    const ctx = this.context;
    if (!this.voice.start(b._sound(from, this.loop), m.gain, this.loop, this.rate(now), m.pan)) {
      ctx._failed++;
      console.error("Web Audio on perry: perry/audio couldn't start a voice");
      this.finish();
      return;
    }
    ctx._started++;
  }
  private finish(): void { this.voice.stop(); this._ended(); }
  override _tick(now: number, _dt: number): void {
    if (this._state === "scheduled") {
      if (now >= this._stopAt) { this._ended(); return; }
      if (now < this._startAt) return;
      this._state = "playing";
      this.begin(now);
      return;
    }
    if (this._state !== "playing") return;
    if (now >= this._stopAt) { this.finish(); return; }
    const b = this._buffer;
    if (!this.began) { if (b !== null) this.begin(now); return; }
    if (this.voice.endedNatively) { this.finish(); return; }
    const rate = clamp(this.rate(now), 0.25, 4);
    this.played += Math.max(0, now - this.lastNow) * rate;
    this.lastNow = now;
    const left = b === null ? 0 : (b.length - this.fromFrame(b)) / b.sampleRate;
    if (this.played >= this.duration || (!this.loop && this.played >= left)) { this.finish(); return; }
    const m = mixOf(this);
    this.voice.update(m.gain, rate, m.pan);
  }
  override _suspend(): void { this.voice.pause(); }
  override _resume(): void { this.voice.resume(); }
}

/** Oscillators play a looping one-second wave at a base pitch; frequency and detune ride the voice's rate. */
const waveCache = new Map<string, AudioBuffer>();
export class OscillatorNode extends AudioScheduledSourceNode {
  type: "sine" | "square" | "sawtooth" | "triangle" | "custom";
  readonly frequency: AudioParam;
  readonly detune: AudioParam;
  private readonly voice = new Voice();
  private base = 440;
  private custom: number[] | null = null;
  constructor(ctx: BaseAudioContext, o: { type?: "sine" | "square" | "sawtooth" | "triangle"; frequency?: number; detune?: number; periodicWave?: PeriodicWave } = {}) {
    super(ctx);
    this.type = o.type ?? "sine";
    this.frequency = new AudioParam(ctx, o.frequency ?? 440, -ctx.sampleRate / 2, ctx.sampleRate / 2);
    this.detune = new AudioParam(ctx, o.detune ?? 0);
    if (o.periodicWave !== undefined) this.setPeriodicWave(o.periodicWave);
  }
  setPeriodicWave(wave: PeriodicWave): void { this.type = "custom"; this.custom = wave._harmonics; }
  private freq(t: number): number { return Math.abs(this.frequency._valueAt(t) * Math.pow(2, this.detune._valueAt(t) / 1200)); }
  /** One second of the wave at a base frequency within two octaves of f (a whole number of cycles: a seamless loop). */
  private wave(f: number): AudioBuffer {
    let base = 440;
    while (f / base > 2 && base < 12000) base *= 2;
    while (f / base < 0.5 && base > 20) base /= 2;
    this.base = base;
    const key = this.type + ":" + String(base) + ":" + (this.custom ?? []).join(",");
    let b = waveCache.get(key);
    if (b === undefined) {
      const rate = 44100;
      b = new AudioBuffer({ length: rate, sampleRate: rate, numberOfChannels: 1 });
      const d = b.getChannelData(0);
      for (let i = 0; i < rate; i++) {
        const ph = (i * base / rate) % 1;
        let v: number;
        switch (this.type) {
          case "square": v = ph < 0.5 ? 1 : -1; break;
          case "sawtooth": v = 2 * ph - 1; break;
          case "triangle": v = ph < 0.5 ? 4 * ph - 1 : 3 - 4 * ph; break;
          case "custom": { v = 0; const h = this.custom ?? [1]; for (let k = 0; k < h.length; k++) v += (h[k] ?? 0) * Math.sin(2 * Math.PI * (k + 1) * ph); break; }
          default: v = Math.sin(2 * Math.PI * ph);
        }
        d[i] = v * 0.5;
      }
      waveCache.set(key, b);
    }
    return b;
  }
  private pitch(t: number): number { return clamp(this.freq(t) / this.base, 0.25, 4); }
  override _prepare(): void { this.wave(this.freq(this._startAt))._sound(0, true); }
  override _tick(now: number, _dt: number): void {
    const ctx = this.context;
    if (this._state === "scheduled") {
      if (now >= this._stopAt) { this._ended(); return; }
      if (now < this._startAt) return;
      this._state = "playing";
      const sound = this.wave(this.freq(now))._sound(0, true);
      const m = mixOf(this);
      if (!this.voice.start(sound, true, m.gain, this.pitch(now), m.pan)) { ctx._failed++; console.error("Web Audio on perry: perry/audio couldn't start a voice"); this._ended(); return; }
      ctx._started++;
      return;
    }
    if (this._state !== "playing") return;
    if (now >= this._stopAt) { this.voice.stop(); this._ended(); return; }
    const m = mixOf(this);
    this.voice.update(m.gain, this.pitch(now), m.pan);
  }
  override _suspend(): void { this.voice.pause(); }
  override _resume(): void { this.voice.resume(); }
}

/** Makes no sound of its own (its output can only feed AudioParams, which isn't supported); it ends at stop(). */
export class ConstantSourceNode extends AudioScheduledSourceNode {
  readonly offset: AudioParam;
  constructor(ctx: BaseAudioContext, o: { offset?: number } = {}) { super(ctx); this.offset = new AudioParam(ctx, o.offset ?? 1); }
}

export class PeriodicWave {
  /** @internal sine amplitudes of the harmonics */ readonly _harmonics: number[];
  constructor(_ctx: BaseAudioContext, o: { real?: ArrayLike<number>; imag?: ArrayLike<number>; disableNormalization?: boolean } = {}) {
    const imag = Array.from(o.imag ?? [0, 1]), real = Array.from(o.real ?? []);
    const h: number[] = [];
    for (let k = 1; k < Math.max(imag.length, real.length); k++) h.push(Math.hypot(imag[k] ?? 0, real[k] ?? 0));
    const max = h.reduce((a, b) => a + Math.abs(b), 0);
    this._harmonics = o.disableNormalization === true || max === 0 ? h : h.map((v) => v / max);
  }
}

// ---------------------------------------------------------------- listener

export class AudioListener {
  readonly positionX: AudioParam; readonly positionY: AudioParam; readonly positionZ: AudioParam;
  readonly forwardX: AudioParam; readonly forwardY: AudioParam; readonly forwardZ: AudioParam;
  readonly upX: AudioParam; readonly upY: AudioParam; readonly upZ: AudioParam;
  constructor(ctx: BaseAudioContext) {
    this.positionX = new AudioParam(ctx, 0); this.positionY = new AudioParam(ctx, 0); this.positionZ = new AudioParam(ctx, 0);
    this.forwardX = new AudioParam(ctx, 0); this.forwardY = new AudioParam(ctx, 0); this.forwardZ = new AudioParam(ctx, -1);
    this.upX = new AudioParam(ctx, 0); this.upY = new AudioParam(ctx, 1); this.upZ = new AudioParam(ctx, 0);
  }
  setPosition(x: number, y: number, z: number): void { this.positionX.value = x; this.positionY.value = y; this.positionZ.value = z; }
  setOrientation(x: number, y: number, z: number, ux: number, uy: number, uz: number): void {
    this.forwardX.value = x; this.forwardY.value = y; this.forwardZ.value = z; this.upX.value = ux; this.upY.value = uy; this.upZ.value = uz;
  }
}

// ---------------------------------------------------------------- contexts

const contexts = new Set<BaseAudioContext>();

export class BaseAudioContext extends EventTarget {
  readonly sampleRate: number;
  readonly destination: AudioDestinationNode;
  readonly listener: AudioListener;
  readonly audioWorklet = { addModule: (): Promise<void> => Promise.reject(new Error("NotSupportedError: AudioWorklet isn't supported on perry/audio")) };
  state: "suspended" | "running" | "closed" = "running";
  onstatechange: ((e: Event) => void) | null = null;
  /** @internal */ _playing = new Set<AudioScheduledSourceNode>();
  /** @internal running seconds before runningSince */ private clockBase = 0;
  /** @internal when (nowMs) the context last started running */ private runningSince = nowMs();
  /** @internal the time of the last frame's update */ private lastTick = 0;
  /** @internal sources started and those that couldn't play, for diagnostics */ _started = 0;
  /** @internal */ _failed = 0;

  constructor(sampleRate = 48000) {
    super();
    this.sampleRate = sampleRate;
    this.destination = new AudioDestinationNode(this);
    this.listener = new AudioListener(this);
    contexts.add(this);
  }
  /** Real time while running, frozen otherwise. */
  get currentTime(): number { return this.state === "running" ? this.clockBase + (nowMs() - this.runningSince) / 1000 : this.clockBase; }

  createGain(): GainNode { return new GainNode(this); }
  createStereoPanner(): StereoPannerNode { return new StereoPannerNode(this); }
  createPanner(): PannerNode { return new PannerNode(this); }
  createBiquadFilter(): BiquadFilterNode { return new BiquadFilterNode(this); }
  createDynamicsCompressor(): DynamicsCompressorNode { return new DynamicsCompressorNode(this); }
  createDelay(maxDelayTime = 1): DelayNode { return new DelayNode(this, { maxDelayTime }); }
  createConvolver(): ConvolverNode { return new ConvolverNode(this); }
  createWaveShaper(): WaveShaperNode { return new WaveShaperNode(this); }
  createAnalyser(): AnalyserNode { return new AnalyserNode(this); }
  createChannelSplitter(n = 6): ChannelSplitterNode { return new ChannelSplitterNode(this, { numberOfOutputs: n }); }
  createChannelMerger(n = 6): ChannelMergerNode { return new ChannelMergerNode(this, { numberOfInputs: n }); }
  createIIRFilter(): IIRFilterNode { return new IIRFilterNode(this); }
  createScriptProcessor(): ScriptProcessorNode { return new ScriptProcessorNode(this); }
  createBufferSource(): AudioBufferSourceNode { return new AudioBufferSourceNode(this); }
  createOscillator(): OscillatorNode { return new OscillatorNode(this); }
  createConstantSource(): ConstantSourceNode { return new ConstantSourceNode(this); }
  createPeriodicWave(real: ArrayLike<number>, imag: ArrayLike<number>, o: { disableNormalization?: boolean } = {}): PeriodicWave { return new PeriodicWave(this, { real, imag, disableNormalization: o.disableNormalization }); }
  createBuffer(numberOfChannels: number, length: number, sampleRate: number): AudioBuffer { return new AudioBuffer({ numberOfChannels, length, sampleRate }); }

  decodeAudioData(data: ArrayBuffer, success?: (b: AudioBuffer) => void, failure?: (e: Error) => void): Promise<AudioBuffer> {
    const result = new Promise<AudioBuffer>((resolve, reject) => {
      setTimeout(() => {
        try {
          let bytes = new Uint8Array(data);
          const known = sourceFile(data) ?? null;
          if (bytes.length === 0 && known !== null && existsSync(known)) bytes = readFileSync(known);
          const wav = decodeWav(bytes);
          if (wav !== null) {
            // samples here, like a browser's AudioBuffer
            const length = wav.channels[0]?.length ?? 0;
            resolve(new AudioBuffer({ length, sampleRate: wav.sampleRate, numberOfChannels: wav.channels.length }, null, wav.channels));
            return;
          }
          const file = known !== null && existsSync(known) ? known : tempAudioFile(bytes, extensionFor(bytes));
          const info = probeAudio(bytes);
          // decode now (as the browser does), so the first play doesn't wait
          const sound = paLoad(file, bus(), false);
          if (sound === 0) throw new Error("EncodingError: perry/audio can't decode this audio (" + info.kind + "; WAV and MP3 work everywhere, Ogg not on Apple platforms)");
          const seconds = paDuration(sound) > 0 ? paDuration(sound) : info.duration;
          const buffer = new AudioBuffer({ length: Math.round(seconds * info.sampleRate), sampleRate: info.sampleRate, numberOfChannels: Math.max(1, info.channels) }, file);
          buffer._adopt(sound);
          resolve(buffer);
        } catch (err) {
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      }, 0);
    });
    result.then((b) => success?.(b), (e: Error) => failure?.(e));
    return result;
  }

  /** @internal */ _setState(s: "suspended" | "running" | "closed"): void {
    if (this.state === s) return;
    const was = this.state;
    if (was === "running") this.clockBase = this.currentTime;
    this.state = s;
    if (s === "running") { this.runningSince = nowMs(); for (const p of this._playing) p._resume(); }
    else if (was === "running") for (const p of this._playing) p._suspend();
    this.dispatchEvent(new Event("statechange"));
  }
  /** @internal update what plays to the clock */
  _tick(): void {
    const now = this.currentTime;
    const dt = Math.max(0, now - this.lastTick);
    this.lastTick = now;
    for (const p of [...this._playing]) p._tick(now, dt);
  }
}

export class AudioContext extends BaseAudioContext {
  readonly baseLatency = 0.01;
  readonly outputLatency = 0.02;
  readonly latencyHint: string;
  sinkId = "";
  constructor(options: { latencyHint?: string | number; sampleRate?: number; sinkId?: string } = {}) {
    super(options.sampleRate ?? 48000);
    this.latencyHint = String(options.latencyHint ?? "interactive");
    bus();
  }
  resume(): Promise<void> { if (this.state === "closed") return Promise.reject(new Error("InvalidStateError: closed")); this._setState("running"); return Promise.resolve(); }
  suspend(): Promise<void> { if (this.state === "closed") return Promise.reject(new Error("InvalidStateError: closed")); this._setState("suspended"); return Promise.resolve(); }
  close(): Promise<void> {
    if (this.state === "closed") return Promise.resolve();
    const t = this.currentTime;
    for (const p of [...this._playing]) { p._stopAt = Math.min(p._stopAt, t); p._tick(t, 0); }
    this._setState("closed");
    contexts.delete(this);
    return Promise.resolve();
  }
  getOutputTimestamp(): { contextTime: number; performanceTime: number } { return { contextTime: this.currentTime, performanceTime: nowMs() }; }
  setSinkId(id: string): Promise<void> {
    if (id !== "" && id !== "default") return Promise.reject(new Error("NotSupportedError: perry/audio plays on the default output only"));
    this.sinkId = id;
    return Promise.resolve();
  }
  createMediaElementSource(element: { _attachSource(node: AudioNode): void }): MediaElementAudioSourceNode { return new MediaElementAudioSourceNode(this, { mediaElement: element }); }
  createMediaStreamSource(): never { throw new Error("NotSupportedError: media streams aren't supported on perry/audio"); }
  createMediaStreamDestination(): MediaStreamAudioDestinationNode { return new MediaStreamAudioDestinationNode(this); }
}

/** An <audio> or <video> element's sound in the graph: the element asks mixOf(node) for its volume and pan. */
export class MediaElementAudioSourceNode extends AudioNode {
  readonly mediaElement: unknown;
  constructor(ctx: BaseAudioContext, o: { mediaElement: { _attachSource(node: AudioNode): void } }) {
    super(ctx, 0, 1);
    this.mediaElement = o.mediaElement;
    o.mediaElement._attachSource(this);
  }
}

/** Offline rendering needs a mixer that renders to memory, which perry/audio doesn't have: startRendering rejects. */
export class OfflineAudioContext extends BaseAudioContext {
  readonly length: number;
  oncomplete: ((e: Event) => void) | null = null;
  constructor(channels: number | { numberOfChannels?: number; length: number; sampleRate: number }, length?: number, sampleRate?: number) {
    const o = typeof channels === "number" ? { numberOfChannels: channels, length: length ?? 0, sampleRate: sampleRate ?? 44100 } : channels;
    super(o.sampleRate);
    this.length = o.length;
    this.state = "suspended";
    contexts.delete(this);
  }
  startRendering(): Promise<AudioBuffer> { return Promise.reject(new Error("NotSupportedError: OfflineAudioContext rendering isn't supported on perry/audio (it mixes in real time only)")); }
  resume(): Promise<void> { return this.startRendering().then(() => undefined); }
  suspend(): Promise<void> { return Promise.resolve(); }
}

// ---------------------------------------------------------------- the frame

const others: Playing[] = [];
/** Something outside a context that updates once a frame (media elements). */
export function onAudioFrame(p: Playing): void { others.push(p); }

let lastOther = nowMs();
/**
 * Once a frame: advance every context's sources (start the due ones, steer
 * volume/pan/rate from the graph, end the finished ones) and the media
 * elements. Registered with onBeforeFrame; exported for a driver without
 * frames (a test on a timer).
 */
export function tickAudio(): void {
  for (const c of contexts) c._tick();
  const ms = nowMs();
  const dt = Math.min(0.25, (ms - lastOther) / 1000);
  lastOther = ms;
  for (const p of others) p._tick(ms / 1000, dt);
}
onBeforeFrame(tickAudio);

/** For diagnostics: each live context's state, clock and sources playing now. */
export function contextReport(): string[] {
  return [...contexts].map((c) => `AudioContext ${c.state} t=${c.currentTime.toFixed(2)}s, ${c._playing.size} sources playing, ${c._started} started, ${c._failed} failed`);
}
