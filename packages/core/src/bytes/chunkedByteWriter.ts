import { allocate } from '../error/allocation.ts';

/** The longest chunk a ChunkedByteWriter writes into. */
const MAX_CHUNK_BYTES = 65_536;

/**
 * Bytes written one at a time into chunks, the first of 256 bytes and each next twice the last up to 64 KiB, none copied until `toUint8Array` joins them once into an array of the exact length.
 * Writing n bytes holds at most n bytes and one chunk before the join and twice that during it, where a buffer that doubles and is then copied out holds up to three times n.
 * No chunk reaches past `maxBytes`, so the chunks never hold more than `maxBytes` bytes, and a byte that would pass it is refused.
 */
export class ChunkedByteWriter {
  private readonly full: Array<Uint8Array<ArrayBuffer>> = [];
  private chunk: Uint8Array<ArrayBuffer>;
  private used = 0;
  private before = 0;
  private readonly what: string;
  private readonly maxBytes: number;

  /** `what` names the bytes in a ResourceLimitError `allocation-failed`; `maxBytes` is the most bytes the writer takes, `Infinity` for no bound. */
  constructor(what: string, maxBytes: number) {
    this.what = what;
    this.maxBytes = maxBytes;
    this.chunk = allocate(Uint8Array, Math.min(256, maxBytes), `a chunk of ${what}`);
  }

  get length(): number {
    return this.before + this.used;
  }

  /** Writes `byte` and returns true, or returns false and writes nothing when the writer already holds `maxBytes` bytes. */
  writeByte(byte: number): boolean {
    if (this.used === this.chunk.length) {
      if (this.length >= this.maxBytes) {
        return false;
      }
      this.full.push(this.chunk);
      this.before += this.chunk.length;
      this.chunk = allocate(Uint8Array, Math.min(2 * this.chunk.length, MAX_CHUNK_BYTES, this.maxBytes - this.before), `a chunk of ${this.what}`);
      this.used = 0;
    }
    this.chunk[this.used++] = byte;
    return true;
  }

  /** A new array holding every byte written, in order. */
  toUint8Array(): Uint8Array<ArrayBuffer> {
    const bytes = allocate(Uint8Array, this.length, this.what);
    let offset = 0;
    for (const chunk of this.full) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    bytes.set(this.chunk.subarray(0, this.used), offset);
    return bytes;
  }
}
