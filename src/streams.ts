/**
 * Byte streams where the runtime's are missing or broken: Blob.prototype.stream,
 * DecompressionStream / CompressionStream (gzip, deflate, deflate-raw, through node:zlib),
 * pipeThrough, getReader, and a Response that reads such a stream (new Response(stream)
 * .arrayBuffer() / .text() / .json() / .blob()).
 *
 * The bytes go through whole (one chunk), which is what pages that decompress an asset do.
 * Installed only where the runtime's own don't work, checked when this loads.
 */
import { deflateRawSync, deflateSync, gunzipSync, gzipSync, inflateRawSync, inflateSync } from "node:zlib";

const g = globalThis as any;

/** A stream of bytes that arrive at once (as a promise). */
export class ByteStream {
  readonly bytes: Promise<Uint8Array>;
  locked = false;
  constructor(bytes: Promise<Uint8Array>) { this.bytes = bytes; }
  pipeThrough(transform: { readable?: unknown; convert?: (b: Uint8Array) => Uint8Array }): ByteStream {
    const t = transform as ZlibStream;
    if (typeof t.convert !== "function") throw new TypeError("pipeThrough: only a DecompressionStream or CompressionStream is supported here");
    return new ByteStream(this.bytes.then((b) => t.convert(b)));
  }
  getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array }>; releaseLock(): void; cancel(): Promise<void> } {
    this.locked = true;
    let sent = false;
    return {
      read: () => {
        if (sent) return Promise.resolve({ done: true });
        sent = true;
        return this.bytes.then((value) => ({ done: false, value }));
      },
      releaseLock: () => { this.locked = false; },
      cancel: () => Promise.resolve(),
    };
  }
  cancel(): Promise<void> { return Promise.resolve(); }
}

class ZlibStream {
  readonly convert: (b: Uint8Array) => Uint8Array;
  readonly readable = null;
  readonly writable = null;
  constructor(convert: (b: Uint8Array) => Uint8Array) { this.convert = convert; }
}

function zlibFor(format: string, decompress: boolean): (b: Uint8Array) => Uint8Array {
  const wrap = (f: (b: Uint8Array) => Uint8Array) => (b: Uint8Array): Uint8Array => new Uint8Array(f(b));
  switch (format) {
    case "gzip": return wrap(decompress ? gunzipSync : gzipSync);
    case "deflate": return wrap(decompress ? inflateSync : deflateSync);
    case "deflate-raw": return wrap(decompress ? inflateRawSync : deflateRawSync);
    default: throw new TypeError(`unsupported compression format: '${format}'`);
  }
}

export class DecompressionStream extends ZlibStream { constructor(format: string) { super(zlibFor(format, true)); } }
export class CompressionStream extends ZlibStream { constructor(format: string) { super(zlibFor(format, false)); } }

function blobBytes(blob: any): Promise<Uint8Array> {
  return blob.arrayBuffer().then((b: ArrayBuffer) => new Uint8Array(b));
}

function streamsWork(): boolean {
  try {
    const s = new g.Blob([new Uint8Array([1])]).stream();
    return s !== undefined && s !== null && typeof s.pipeThrough === "function" && typeof g.DecompressionStream === "function";
  } catch { return false; }
}

if (!streamsWork()) {
  g.Blob.prototype.stream = function (this: any): ByteStream { return new ByteStream(blobBytes(this)); };
  g.DecompressionStream = DecompressionStream;
  g.CompressionStream = CompressionStream;
  const Native = g.Response;
  /** The runtime's Response, which also reads a ByteStream body. */
  class StreamResponse {
    private readonly bytes: Promise<Uint8Array> | null;
    private readonly native: any;
    readonly status: number;
    readonly ok: boolean;
    readonly headers: any;
    constructor(body?: unknown, init?: { status?: number; headers?: unknown }) {
      if (body instanceof ByteStream) {
        this.bytes = body.bytes;
        this.native = null;
        this.status = init?.status ?? 200;
        this.ok = this.status >= 200 && this.status < 300;
        this.headers = init?.headers ?? {};
      } else {
        this.bytes = null;
        this.native = new Native(body, init);
        this.status = this.native.status;
        this.ok = this.native.ok;
        this.headers = this.native.headers;
      }
    }
    arrayBuffer(): Promise<ArrayBuffer> {
      if (this.bytes === null) return this.native.arrayBuffer();
      return this.bytes.then((b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer);
    }
    text(): Promise<string> {
      if (this.bytes === null) return this.native.text();
      return this.bytes.then((b) => new TextDecoder().decode(b));
    }
    json(): Promise<unknown> { return this.text().then((t) => JSON.parse(t)); }
    blob(): Promise<unknown> {
      if (this.bytes === null) return this.native.blob();
      return this.bytes.then((b) => new g.Blob([b]));
    }
    get body(): ByteStream {
      if (this.bytes !== null) return new ByteStream(this.bytes);
      return new ByteStream(this.native.arrayBuffer().then((b: ArrayBuffer) => new Uint8Array(b)));
    }
  }
  g.Response = StreamResponse;
}
