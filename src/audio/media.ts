/**
 * <audio> and <video> (sound only), and `new Audio(src)`, as perry/audio
 * voices of a sound loaded for streaming (loadSound(path, 0, true)): played
 * from the file as it goes, with play/pause, loop, volume, muted,
 * playbackRate (perry/audio's 0.25..4, changing pitch with speed:
 * preservesPitch is false), currentTime, duration (read from the file's
 * header, else perry/audio's), the media events (loadstart, durationchange,
 * loadedmetadata, loadeddata, canplay, canplaythrough, play, playing,
 * pause, timeupdate, seeking, seeked, ended, volumechange, ratechange,
 * emptied, error), and a place in a Web Audio graph through
 * createMediaElementSource (its gains, stereo pan and PannerNode then apply,
 * as in context.ts).
 *
 * Seeking: perry/audio voices start at the beginning, so currentTime = 0
 * restarts the sound, and any other seek throws a NotSupportedError.
 * Looping is done here: when the sound's length has played, the voice is
 * stopped and a new one started (a gap of at most a frame). The end of a
 * sound is timed here from its length and rate (and perry/audio's onEnded).
 *
 * Each element has its own voice, so two elements can play one file at
 * once (a crossfade between two copies of a loop).
 *
 * Adapted from @bloomengine/web's audio (MIT, see LICENSE.bloom).
 */
import { existsSync, openSync, readSync, closeSync, statSync } from "node:fs";
import {
  loadSound as paLoad, unload as paUnload, play as paPlay, stop as paStop, pause as paPause, resume as paResume,
  setVolume as paSetVolume, setRate as paSetRate, setPan as paSetPan, getDuration as paDuration,
  isPlaying as paIsPlaying, onEnded as paOnEnded,
} from "perry/audio";
import { Event, HTMLElement, defineElement, type Document } from "../dom/index.ts";
import { fileFor } from "../image.ts";
import { mixOf, onAudioFrame, type AudioNode } from "./context.ts";
import { probeAudio } from "./probe.ts";

function nowMs(): number { return performance.now(); }
function clampRate(r: number): number { return r < 0.25 ? 0.25 : r > 4 ? 4 : r; }


/** The first bytes of a file: enough for its header (an MP3's length needs its frames, so all of it when small). */
function head(path: string, max: number): Uint8Array {
  const fd = openSync(path, "r");
  try {
    const buf = new Uint8Array(Math.min(max, statSync(path).size));
    const n = readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n);
  } finally { closeSync(fd); }
}

class TimeRanges {
  private readonly ranges: [number, number][];
  constructor(ranges: [number, number][]) { this.ranges = ranges; }
  get length(): number { return this.ranges.length; }
  start(i: number): number { const r = this.ranges[i]; if (r === undefined) throw new RangeError("IndexSizeError"); return r[0]; }
  end(i: number): number { const r = this.ranges[i]; if (r === undefined) throw new RangeError("IndexSizeError"); return r[1]; }
}

const all: HTMLMediaElement[] = [];
/** Every media element made, for diagnostics. */
export function mediaElements(): HTMLMediaElement[] { return all.slice(); }

export class HTMLMediaElement extends HTMLElement {
  static readonly HAVE_NOTHING = 0;
  static readonly HAVE_METADATA = 1;
  static readonly HAVE_CURRENT_DATA = 2;
  static readonly HAVE_FUTURE_DATA = 3;
  static readonly HAVE_ENOUGH_DATA = 4;
  static readonly NETWORK_EMPTY = 0;
  static readonly NETWORK_IDLE = 1;
  static readonly NETWORK_LOADING = 2;
  static readonly NETWORK_NO_SOURCE = 3;

  paused = true;
  ended = false;
  seeking = false;
  readyState = 0;
  networkState = 0;
  error: { code: number; message: string } | null = null;
  duration = NaN;
  defaultPlaybackRate = 1;
  private _playbackRate = 1;
  private _volume = 1;
  private _muted: boolean | null = null;
  private file: string | null = null;
  /** the perry/audio sound (streamed), 0 before the first play */
  private sound = 0;
  /** the perry/audio voice playing (or paused), 0 when there is none */
  private voice = 0;
  private voicePaused = false;
  private voiceEnded = false;
  /** seconds into the sound where the running stretch began, and when (nowMs) it began */
  private posBase = 0;
  private runSince = 0;
  private pausedAt = 0;
  private source: AudioNode | null = null;
  private lastGain = -1;
  private lastPan = 0;
  private lastUpdate = 0;
  private loadTicket = 0;
  private playWaiters: { resolve: () => void; reject: (e: Error) => void }[] = [];

  constructor(doc: Document, localName: string) {
    super(doc, localName);
    onAudioFrame(this);
    all.push(this);
  }

  /** @internal for diagnostics: the voice and its gain */
  _report(): string {
    const name = this.src.slice(this.src.lastIndexOf("/") + 1);
    return `${this.localName} ${name === "" ? "(no src)" : name} ${this.paused ? "paused" : "playing"} ${this.currentTime.toFixed(1)}/${Number.isFinite(this.duration) ? this.duration.toFixed(1) : "?"}s gain ${this.lastGain.toFixed(2)}` +
      (this.voice !== 0 && !this.paused ? (paIsPlaying(this.voice) ? " (perry/audio: playing)" : " (perry/audio: stopped)") : "");
  }
  /** @internal for tests and diagnostics: the perry/audio PlaybackId, or 0 */
  get _playbackId(): number { return this.voice; }

  get src(): string {
    const s = this.getAttribute("src");
    if (s === null || s === "") return "";
    if (s.startsWith("data:")) return s;
    try { return new URL(s, this.ownerDocument?.URL ?? undefined).href; } catch { return s; }
  }
  set src(v: string) { this.setAttribute("src", v); }
  get currentSrc(): string { return this.file === null ? "" : this.src; }
  get loop(): boolean { return this.hasAttribute("loop"); }
  set loop(v: boolean) { this.toggleAttribute("loop", v); }
  get autoplay(): boolean { return this.hasAttribute("autoplay"); }
  set autoplay(v: boolean) { this.toggleAttribute("autoplay", v); }
  get controls(): boolean { return this.hasAttribute("controls"); }
  set controls(v: boolean) { this.toggleAttribute("controls", v); }
  get preload(): string { return this.getAttribute("preload") ?? "auto"; }
  set preload(v: string) { this.setAttribute("preload", v); }
  get crossOrigin(): string | null { return this.getAttribute("crossorigin"); }
  set crossOrigin(v: string | null) { if (v === null) this.removeAttribute("crossorigin"); else this.setAttribute("crossorigin", v); }
  get defaultMuted(): boolean { return this.hasAttribute("muted"); }
  set defaultMuted(v: boolean) { this.toggleAttribute("muted", v); }
  get muted(): boolean { return this._muted ?? this.defaultMuted; }
  set muted(v: boolean) { if (this.muted === Boolean(v)) return; this._muted = Boolean(v); this.applyMix(); this.fire("volumechange"); }
  get volume(): number { return this._volume; }
  set volume(v: number) {
    if (!(v >= 0 && v <= 1)) throw new RangeError("IndexSizeError: volume must be between 0 and 1");
    if (v === this._volume) return;
    this._volume = v;
    this.applyMix();
    this.fire("volumechange");
  }
  get playbackRate(): number { return this._playbackRate; }
  set playbackRate(v: number) {
    if (!Number.isFinite(v)) throw new TypeError("playbackRate must be a finite number");
    if (v === this._playbackRate) return;
    if (this.running()) { this.posBase = this.position(); this.runSince = nowMs(); }
    this._playbackRate = v;
    if (this.voice !== 0) paSetRate(this.voice, clampRate(v));
    this.fire("ratechange");
  }
  /** perry/audio changes speed by resampling, so pitch follows the rate. */
  get preservesPitch(): boolean { return false; }
  set preservesPitch(v: boolean) { if (v) throw new Error("NotSupportedError: preservesPitch isn't supported on perry (perry/audio's rate changes pitch)"); }
  get buffered(): TimeRanges { return new TimeRanges(this.readyState > 0 && Number.isFinite(this.duration) ? [[0, this.duration]] : []); }
  get seekable(): TimeRanges { return this.buffered; }
  get played(): TimeRanges { return new TimeRanges([]); }
  get textTracks(): unknown[] { return []; }

  private running(): boolean { return !this.paused && this.voice !== 0 && !this.voicePaused; }
  /** Seconds into the sound now, not wrapped for a loop. */
  private position(): number { return this.posBase + (nowMs() - this.runSince) / 1000 * clampRate(this._playbackRate); }

  get currentTime(): number {
    if (!this.running()) return this.pausedAt;
    let t = this.position();
    const d = this.duration;
    if (Number.isFinite(d) && d > 0) t = this.loop ? t % d : Math.min(t, d);
    return t;
  }
  set currentTime(v: number) {
    const t = Math.max(0, Number(v) || 0);
    if (Math.abs(t - this.currentTime) < 1e-3) { this.fire("seeking"); this.fire("timeupdate"); this.fire("seeked"); return; }
    if (t > 1e-3) throw new Error("NotSupportedError: seeking an <audio> element to " + String(t) + " s isn't supported on perry (perry/audio voices start at the beginning; only currentTime = 0 restarts)");
    this.seeking = true;
    this.fire("seeking");
    this.ended = false;
    this.stopVoice();
    this.pausedAt = 0;
    if (!this.paused && this.sound !== 0) this.startVoice();
    this.seeking = false;
    this.fire("timeupdate");
    this.fire("seeked");
  }
  fastSeek(t: number): void { this.currentTime = t; }

  canPlayType(type: string): "" | "maybe" | "probably" {
    const t = type.toLowerCase();
    if (/^audio\/(mpeg|mp3|wav|wave|x-wav)/.test(t)) return t.includes("codecs") && !/mp3|1/.test(t) ? "" : "probably";
    if (/^audio\/(ogg|vorbis)/.test(t) || t.startsWith("application/ogg") || t.startsWith("audio/flac") || t.startsWith("audio/mp4") || t.startsWith("audio/aac")) return "maybe";
    return "";
  }

  private fire(type: string): void { this.dispatchEvent(new Event(type)); }

  override _attributeChanged(name: string, old: string | null, value: string | null): void {
    super._attributeChanged(name, old, value);
    if (name === "src" && value !== old) this.load();
  }

  /** @internal its sound goes through this graph node (createMediaElementSource) */
  _attachSource(node: AudioNode): void {
    if (this.source !== null) throw new Error("InvalidStateError: this element already has a MediaElementAudioSourceNode");
    this.source = node;
  }

  /** Start over with the current src: find its file, read its length, send the loading events. */
  load(): void {
    const ticket = ++this.loadTicket;
    this.stopVoice();
    if (this.sound !== 0) { paUnload(this.sound); this.sound = 0; }
    const wasPlaying = !this.paused;
    this.paused = true; this.ended = false; this.pausedAt = 0; this.duration = NaN;
    this.readyState = 0; this.networkState = 0; this.error = null; this.file = null;
    for (const w of this.playWaiters.splice(0)) w.reject(new Error("AbortError: the media was reloaded"));
    if (wasPlaying) this.fire("pause");
    this.fire("emptied");
    const url = this.src;
    if (url === "") { this.networkState = 3; return; }
    this.networkState = 2;
    setTimeout(() => {
      if (ticket !== this.loadTicket) return;
      this.fire("loadstart");
      fileFor(url).then((path) => { if (ticket === this.loadTicket) this.loaded(url, path); }, () => this.fail(2, "MEDIA_ERR_NETWORK: " + url));
    }, 0);
  }

  private loaded(url: string, path: string | null): void {
    if (path === null || !existsSync(path)) { this.fail(4, "MEDIA_ERR_SRC_NOT_SUPPORTED: " + url); return; }
    let info;
    try { info = probeAudio(head(path, 64 * 1024 * 1024)); } catch { info = null; }
    if (info === null || info.kind === "unknown") { this.fail(4, "MEDIA_ERR_SRC_NOT_SUPPORTED: not WAV, MP3 or Ogg: " + url); return; }
    this.file = path;
    this.duration = info.duration > 0 ? info.duration : NaN;
    this.networkState = 1;
    this.readyState = 1;
    this.fire("durationchange");
    this.fire("loadedmetadata");
    this.readyState = 4;
    this.fire("loadeddata");
    this.fire("canplay");
    this.fire("canplaythrough");
    if (this.autoplay && this.paused) void this.play();
    // a play() before the file was found starts now
    if (this.playWaiters.length > 0) this.startPlayback();
  }

  private fail(code: number, message: string): void {
    this.error = { code, message };
    this.networkState = 3;
    this.fire("error");
    for (const w of this.playWaiters.splice(0)) w.reject(new Error("NotSupportedError: " + message));
  }

  play(): Promise<void> {
    if (this.error !== null) return Promise.reject(new Error("NotSupportedError: " + this.error.message));
    if (this.src === "") return Promise.reject(new Error("NotSupportedError: no source"));
    const promise = new Promise<void>((resolve, reject) => this.playWaiters.push({ resolve, reject }));
    if (this.paused) { this.paused = false; this.fire("play"); }
    if (this.file !== null) this.startPlayback();
    return promise;
  }

  /** A new voice from the beginning of the sound. */
  private startVoice(): void {
    const m = this.mix();
    const id = paPlay(this.sound, m.gain, false, clampRate(this._playbackRate), m.pan, 0);
    if (id === 0) { this.fail(3, "MEDIA_ERR_DECODE: perry/audio couldn't play " + String(this.file)); return; }
    if (m.pan !== 0) paSetPan(id, m.pan);
    this.voice = id;
    this.voicePaused = false;
    this.voiceEnded = false;
    this.lastGain = m.gain;
    this.lastPan = m.pan;
    paOnEnded(id, () => { if (this.voice === id) this.voiceEnded = true; });
    this.posBase = 0;
    this.runSince = nowMs();
  }
  private stopVoice(): void {
    const id = this.voice;
    this.voice = 0;
    this.voicePaused = false;
    if (id !== 0) paStop(id, 0);
  }

  private startPlayback(): void {
    if (this.paused || this.file === null) return;
    if (this.sound === 0) {
      const s = paLoad(this.file, 0, true);
      if (s === 0) { this.fail(3, "MEDIA_ERR_DECODE: perry/audio can't decode " + this.file); return; }
      this.sound = s;
      if (!Number.isFinite(this.duration)) { const d = paDuration(s); if (d > 0) { this.duration = d; this.fire("durationchange"); } }
    }
    if (this.voice !== 0 && this.voicePaused && !this.ended) {
      // carry on from where pause() left it
      paResume(this.voice);
      this.voicePaused = false;
      this.posBase = this.pausedAt;
      this.runSince = nowMs();
    } else if (!this.running()) {
      this.stopVoice();
      this.pausedAt = 0;
      this.startVoice();
      if (this.voice === 0) return;
    }
    this.ended = false;
    this.fire("playing");
    for (const w of this.playWaiters.splice(0)) w.resolve();
  }

  pause(): void {
    if (this.paused) return;
    this.pausedAt = this.currentTime;
    this.paused = true;
    if (this.voice !== 0) { paPause(this.voice); this.voicePaused = true; }
    for (const w of this.playWaiters.splice(0)) w.reject(new Error("AbortError: play() was interrupted by pause()"));
    this.fire("timeupdate");
    this.fire("pause");
  }

  /** Volume (0..1) and pan: the element's volume and muted, times its route through a Web Audio graph. */
  private mix(): { gain: number; pan: number } {
    if (this.muted) return { gain: 0, pan: 0 };
    const src = this.source;
    if (src === null) return { gain: this._volume, pan: 0 };
    if (src.context.state !== "running") return { gain: 0, pan: 0 };
    const m = mixOf(src);
    return { gain: Math.min(1, this._volume * m.gain), pan: m.pan };
  }
  private applyMix(): void {
    if (this.voice === 0) return;
    const m = this.mix();
    if (Math.abs(m.gain - this.lastGain) > 1e-5) { paSetVolume(this.voice, m.gain, 0); this.lastGain = m.gain; }
    if (Math.abs(m.pan - this.lastPan) > 1e-4) { paSetPan(this.voice, m.pan); this.lastPan = m.pan; }
  }

  /** @internal once a frame: volume and pan through the graph, time updates, looping, the end */
  _tick(_now: number, _dt: number): void {
    if (!this.running()) return;
    this.applyMix();
    const now = nowMs();
    if (now - this.lastUpdate >= 250) { this.lastUpdate = now; this.fire("timeupdate"); }
    const d = this.duration;
    const over = this.voiceEnded || (Number.isFinite(d) && d > 0 && this.position() >= d);
    if (!over) return;
    if (this.loop) {
      // perry/audio streams once: start the sound again
      this.stopVoice();
      this.startVoice();
      return;
    }
    this.stopVoice();
    this.pausedAt = Number.isFinite(d) ? d : 0;
    this.paused = true;
    this.ended = true;
    this.fire("timeupdate");
    this.fire("pause");
    this.fire("ended");
  }
}

export class HTMLAudioElement extends HTMLMediaElement {}
export class HTMLVideoElement extends HTMLMediaElement {
  videoWidth = 0;
  videoHeight = 0;
  poster = "";
  playsInline = true;
  getVideoPlaybackQuality(): { totalVideoFrames: number; droppedVideoFrames: number } { return { totalVideoFrames: 0, droppedVideoFrames: 0 }; }
  requestVideoFrameCallback(): number { return 0; }
}

defineElement("audio", HTMLAudioElement as never);
defineElement("video", HTMLVideoElement as never);

/** `new Audio(src)` */
export function makeAudioClass(doc: () => Document): unknown {
  return class Audio extends HTMLAudioElement {
    constructor(src?: string) {
      super(doc(), "audio");
      this.preload = "auto";
      if (src !== undefined) this.src = src;
    }
  };
}
