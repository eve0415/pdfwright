import type { HeldCount } from '../error/heldCount.ts';

import { allocateBytes } from '../error/allocation.ts';

const INITIAL_CAPACITY = 256;

/**
 * Bytes written in order into a buffer that doubles as it fills, up to `limit`, the most bytes the caller writes, so that no capacity is taken past it.
 * Given `held`, the writer takes each buffer it allocates through it before allocating it, the old and the new buffer together while one is copied into the other, and the array toUint8Array returns; `release` gives back the buffer (CWE-770).
 */
export class ByteWriter {
  private buffer: Uint8Array<ArrayBuffer>;
  private used = 0;
  private readonly held: HeldCount | undefined;
  private readonly limit: number;

  constructor(held?: HeldCount, limit: number = Number.POSITIVE_INFINITY) {
    this.held = held;
    this.limit = limit;
    held?.reserve(INITIAL_CAPACITY);
    this.buffer = new Uint8Array(INITIAL_CAPACITY);
  }

  get length(): number {
    return this.used;
  }

  /** The last byte written, or undefined before the first. */
  get last(): number | undefined {
    return this.used === 0 ? undefined : this.buffer[this.used - 1];
  }

  private reserve(additional: number): void {
    const needed = this.used + additional;
    if (needed <= this.buffer.length) {
      return;
    }
    let capacity = this.buffer.length;
    while (capacity < needed) {
      capacity *= 2;
    }
    capacity = Math.max(needed, Math.min(capacity, this.limit));
    this.held?.reserve(capacity);
    const grown = allocateBytes(capacity, 'the written bytes');
    grown.set(this.buffer);
    this.held?.release(this.buffer.length);
    this.buffer = grown;
  }

  writeByte(byte: number): void {
    this.reserve(1);
    this.buffer[this.used++] = byte;
  }

  writeBytes(bytes: Uint8Array): void {
    this.reserve(bytes.length);
    this.buffer.set(bytes, this.used);
    this.used += bytes.length;
  }

  writeRepeated(byte: number, count: number): void {
    this.reserve(count);
    this.buffer.fill(byte, this.used, this.used + count);
    this.used += count;
  }

  writeAscii(text: string): void {
    this.reserve(text.length);
    for (let index = 0; index < text.length; index++) {
      this.buffer[this.used++] = text.codePointAt(index) ?? 0;
    }
  }

  /** The byte written at `index`, or -1 past the bytes written. */
  at(index: number): number {
    return index >= 0 && index < this.used ? (this.buffer[index] ?? -1) : -1;
  }

  /** Writes the bytes written to this writer into `target` and empties this writer, which keeps its buffer for the bytes written next. */
  moveTo(target: ByteWriter): void {
    target.writeBytes(this.buffer.subarray(0, this.used));
    this.used = 0;
  }

  /** A copy of the bytes written, taken through `held` before it is allocated, which then stays taken. */
  toUint8Array(): Uint8Array<ArrayBuffer> {
    this.held?.reserve(this.used);
    const bytes = allocateBytes(this.used, 'the written bytes');
    bytes.set(this.buffer.subarray(0, this.used));
    return bytes;
  }

  /** Gives back through `held` the buffer the writer holds, once it is dropped. */
  release(): void {
    this.held?.release(this.buffer.length);
  }

  drain(): Uint8Array<ArrayBuffer> {
    const result = this.toUint8Array();
    this.release();
    this.held?.reserve(INITIAL_CAPACITY);
    this.buffer = new Uint8Array(INITIAL_CAPACITY);
    this.used = 0;
    return result;
  }
}
