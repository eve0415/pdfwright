import type { SpanCursor } from '../object/spanCursor.ts';

import { ParseError } from '../error/parseError.ts';
import { truncatedInputError } from '../error/truncatedInput.ts';

import { huffmanEntry } from './huffman.ts';
import { HUFFMAN_SYMBOL_BITS, HUFFMAN_SYMBOL_MASK } from './tables.ts';

// A code the data ends inside is truncated, one the table does not hold is invalid.
const huffmanError = (position: number, available: number, length: number): ParseError =>
  available === 0 || length > available
    ? truncatedInputError('truncated Huffman code', Math.ceil(position / 8))
    : new ParseError('invalid Huffman code', Math.ceil(position / 8), 'stream-data');

// RFC 1951, 3.1.1: "Data elements are packed into bytes in order of increasing bit number within the byte, i.e., starting with the least-significant bit of the byte."
/**
 * Reads RFC 1951, 3.1.1 bit fields from one array, or from the spans left in a cursor, with offsets relative to the first byte given.
 * The reader keeps the 32-bit word that starts at the byte holding bufferStart and refills it once a read would run past it, with zeros past the end of the data.
 */
export class BitReader {
  private position = 0;
  private readonly cursor: SpanCursor | undefined;
  private readonly bitLength: number;
  // The span being read, the whole array where there is no cursor, and where it starts.
  private span: Uint8Array;
  spanStart = 0;
  private words: DataView | undefined;
  private buffer = 0;
  private bufferStart = -32;

  constructor(input: Uint8Array | SpanCursor) {
    if ('take' in input) {
      this.cursor = input;
      this.bitLength = input.remaining * 8;
      this.span = input.take(input.remaining);
    } else {
      this.cursor = undefined;
      this.bitLength = input.length * 8;
      this.span = input;
    }
  }

  /** The span being read, which starts at byte `spanStart`. */
  get view(): DataView {
    return (this.words ??= new DataView(this.span.buffer, this.span.byteOffset, this.span.byteLength));
  }

  get bitPosition(): number {
    return this.position;
  }

  get availableBits(): number {
    return this.bitLength - this.position;
  }

  // Keep the cursor at the end of the borrowed span. A word that straddles spans can look ahead without consuming the next one.
  private spanOffset(byte: number): number {
    const { cursor } = this;
    while (cursor !== undefined && byte >= this.spanStart + this.span.length && cursor.remaining > 0) {
      this.spanStart += this.span.length;
      this.span = cursor.take(cursor.remaining);
      this.words = undefined;
    }
    return byte - this.spanStart;
  }

  private refill(): number {
    // The position is a double, so the byte offset is an exact division rather than a 32-bit shift, which wraps at 2^32 bits; the low three bits that `& 7` keeps survive that wrap.
    const shift = this.position & 7;
    this.bufferStart = this.position - shift;
    const offset = this.spanOffset(this.bufferStart / 8);
    const { cursor, span } = this;
    if (cursor === undefined || offset + 4 <= span.length) {
      this.buffer = (span[offset] ?? 0) | ((span[offset + 1] ?? 0) << 8) | ((span[offset + 2] ?? 0) << 16) | ((span[offset + 3] ?? 0) << 24);
    } else {
      let word = 0;
      for (let index = 0; index < 4; index++) {
        const at = offset + index;
        const byte = at < span.length ? span[at] : cursor.peek(at - span.length);
        word |= (byte ?? 0) << (8 * index);
      }
      this.buffer = word;
    }
    return shift;
  }

  /** The next `count` bits, at most 25, without moving; bits past the end of the data read as zeros. */
  peekBits(count: number): number {
    let shift = this.position - this.bufferStart;
    if (shift + count > 32) {
      shift = this.refill();
    }
    return (this.buffer >>> shift) & ((1 << count) - 1);
  }

  readCode(table: Uint32Array, rootBits: number, width: number): number {
    const remaining = this.bitLength - this.position;
    if (remaining < width) {
      const entry = huffmanEntry(table, rootBits, this.peekBits(remaining));
      const length = entry >>> HUFFMAN_SYMBOL_BITS;
      if (remaining === 0 || length === 0 || length > remaining) {
        throw huffmanError(this.position, remaining, length);
      }
      this.position += length;
      return entry & HUFFMAN_SYMBOL_MASK;
    }
    let shift = this.position - this.bufferStart;
    if (shift + width > 32) {
      shift = this.refill();
    }
    const entry = huffmanEntry(table, rootBits, this.buffer >>> shift);
    if (entry === 0) {
      throw huffmanError(this.position, width, 0);
    }
    this.position += entry >>> HUFFMAN_SYMBOL_BITS;
    return entry & HUFFMAN_SYMBOL_MASK;
  }

  readBits(count: number): number {
    if (this.availableBits < count) {
      throw truncatedInputError('truncated deflate stream', Math.ceil(this.position / 8));
    }
    const value = this.peekBits(count);
    this.position += count;
    return value;
  }

  skipBits(count: number): void {
    if (this.availableBits < count) {
      throw truncatedInputError('truncated deflate stream', Math.ceil(this.position / 8));
    }
    this.position += count;
  }

  /** Borrows up to count bytes from the span being read after byte alignment, none at the end of the input. */
  readSpan(count: number): Uint8Array {
    this.alignByte();
    const offset = this.spanOffset(this.position / 8);
    const bytes = this.span.subarray(offset, offset + count);
    this.position += bytes.length * 8;
    return bytes;
  }

  alignByte(): void {
    this.position = Math.ceil(this.position / 8) * 8;
  }
}
