import type { SpanCursor } from '../bytes/spanCursor.ts';

import { ParseError } from '../error/parseError.ts';

// RFC 1951, 3.1.1: "Data elements are packed into bytes in order of increasing bit number within the byte, i.e., starting with the least-significant bit of the byte."
export class BitReader {
  private position = 0;
  private readonly data: Uint8Array;

  constructor(data: Uint8Array) {
    this.data = data;
  }

  get bitPosition(): number {
    return this.position;
  }

  get availableBits(): number {
    return this.data.length * 8 - this.position;
  }

  peekBits(count: number): number {
    // The position is a double, so the byte offset is an exact division rather than a 32-bit shift, which wraps at 2^32 bits; the low three bits that `& 7` keeps survive that wrap.
    const shift = this.position & 7;
    const offset = (this.position - shift) / 8;
    let value = (this.data[offset] ?? 0) >>> shift;
    if (count > 8 - shift) {
      value |= (this.data[offset + 1] ?? 0) << (8 - shift);
    }
    if (count > 16 - shift) {
      value |= (this.data[offset + 2] ?? 0) << (16 - shift);
    }
    return value & ((1 << count) - 1);
  }

  readBits(count: number): number {
    if (this.availableBits < count) {
      throw new ParseError('truncated deflate stream', Math.ceil(this.position / 8));
    }
    const value = this.peekBits(count);
    this.position += count;
    return value;
  }

  skipBits(count: number): void {
    if (this.availableBits < count) {
      throw new ParseError('truncated deflate stream', Math.ceil(this.position / 8));
    }
    this.position += count;
  }

  /** Reads up to count bytes after byte alignment, leaving a truncated read at the end of the input. */
  readBytes(count: number): Uint8Array {
    this.alignByte();
    const start = this.position / 8;
    const end = Math.min(start + count, this.data.length);
    this.position = end * 8;
    return this.data.subarray(start, end);
  }

  alignByte(): void {
    this.position = Math.ceil(this.position / 8) * 8;
  }
}

/** Reads RFC 1951, 3.1.1 bit fields across spans, with offsets relative to the start of the deflate data. */
export class SpanBitReader {
  private position = 0;
  private readonly cursor: SpanCursor;
  private readonly length: number;

  constructor(cursor: SpanCursor) {
    this.cursor = cursor;
    this.length = cursor.remaining;
  }

  get bitPosition(): number {
    return this.position;
  }

  get availableBits(): number {
    return this.length * 8 - this.position;
  }

  peekBits(count: number): number {
    const shift = this.position & 7;
    let value = (this.cursor.peek(0) ?? 0) >>> shift;
    if (count > 8 - shift) {
      value |= (this.cursor.peek(1) ?? 0) << (8 - shift);
    }
    if (count > 16 - shift) {
      value |= (this.cursor.peek(2) ?? 0) << (16 - shift);
    }
    return value & ((1 << count) - 1);
  }

  readBits(count: number): number {
    const value = this.peekBits(count);
    this.skipBits(count);
    return value;
  }

  skipBits(count: number): void {
    if (this.availableBits < count) {
      throw new ParseError('truncated deflate stream', Math.ceil(this.position / 8));
    }
    this.cursor.skip(((this.position & 7) + count) >>> 3);
    this.position += count;
  }

  /** Borrows up to count bytes from the current span after byte alignment. */
  readBytes(count: number): Uint8Array {
    this.alignByte();
    const bytes = this.cursor.take(count);
    this.position += bytes.length * 8;
    return bytes;
  }

  alignByte(): void {
    this.skipBits((8 - (this.position & 7)) & 7);
  }
}
