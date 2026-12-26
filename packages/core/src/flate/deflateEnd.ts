import type { ByteView } from '../object/spanView.ts';
import type { Huffman } from './huffman.ts';
import type { DeflateBits } from './inflate.ts';

import { ParseError } from '../error/parseError.ts';
import { truncatedInputError } from '../error/truncatedInput.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { byteAt, SpanView } from '../object/spanView.ts';

import { huffmanEntry } from './huffman.ts';
import { checkZlibHeader, readBlockHeader } from './inflate.ts';
import { DISTANCE_BASE, DISTANCE_EXTRA, HUFFMAN_SYMBOL_BITS, HUFFMAN_SYMBOL_MASK, LENGTH_BASE, LENGTH_EXTRA } from './tables.ts';

// RFC 1951, 2: a distance reaches back at most 32,768 bytes.
const WINDOW = 32_768;

/** One contiguous part of a view: its bytes as words, and the position in the view of the first. */
interface Words {
  readonly words: DataView;
  readonly start: number;
}

/** RFC 1951, 3.1.1 bit fields and Huffman codes read forward from one byte of a view, with positions counted from the view's start. */
class ViewBits implements DeflateBits {
  private readonly bytes: ByteView;
  // The next byte to load; `buffer` holds the `held` bits loaded and not read, the next one lowest.
  private next: number;
  private buffer = 0;
  private held = 0;
  // The part of the view that `wordsHere` gave last.
  private part: Words | undefined = undefined;

  constructor(bytes: ByteView, start: number) {
    this.bytes = bytes;
    this.next = start;
  }

  get bitPosition(): number {
    return this.next * 8 - this.held;
  }

  // Loads bytes until `count` bits are held, at most 24, or the view ends, whose missing bits read as zeros.
  private load(count: number): void {
    while (this.held < count && this.next < this.bytes.length) {
      this.buffer |= (byteAt(this.bytes, this.next) ?? 0) << this.held;
      this.next++;
      this.held += 8;
    }
  }

  private take(count: number): void {
    this.buffer >>>= count;
    this.held -= count;
  }

  readBits(count: number): number {
    this.load(count);
    if (this.held < count) {
      throw truncatedInputError('truncated deflate stream', this.bytes.length);
    }
    const value = this.buffer & ((1 << count) - 1);
    this.take(count);
    return value;
  }

  readCode(table: Uint32Array, rootBits: number, width: number): number {
    this.load(width);
    const entry = huffmanEntry(table, rootBits, this.buffer);
    const length = entry >>> HUFFMAN_SYMBOL_BITS;
    if (entry === 0 || length > this.held) {
      throw new ParseError('invalid Huffman code', Math.ceil(this.bitPosition / 8), 'stream-data');
    }
    this.take(length);
    return entry & HUFFMAN_SYMBOL_MASK;
  }

  alignByte(): void {
    this.take(this.held % 8);
  }

  /** The part of the view that holds the next bit, or undefined at the view's end. */
  wordsHere(): Words | undefined {
    const byte = Math.floor(this.bitPosition / 8);
    const { part, bytes } = this;
    if (part !== undefined && byte < part.start + part.words.byteLength) {
      return part;
    }
    if (byte >= bytes.length) {
      return undefined;
    }
    const span = SpanView.is(bytes) ? bytes.containing(byte) : { bytes, start: 0 };
    this.part = { words: new DataView(span.bytes.buffer, span.bytes.byteOffset, span.bytes.byteLength), start: span.start };
    return this.part;
  }

  /** Moves forward to a bit position within the part of the view that holds the next bit. */
  moveTo(position: number): void {
    this.next = Math.floor(position / 8);
    this.buffer = 0;
    this.held = 0;
    this.readBits(position % 8);
  }

  /** Skips `count` whole bytes after alignment. */
  skipBytes(count: number): void {
    const end = this.bitPosition / 8 + count;
    if (end > this.bytes.length) {
      throw truncatedInputError('truncated deflate stream', this.bytes.length);
    }
    this.next = end;
    this.buffer = 0;
    this.held = 0;
  }
}

/** Where reading data to its end-of-data marker stopped: `end`, the offset after the marker, undefined where the data is malformed or ends without one, and `reached`, how far it was read. */
export interface DataEnd {
  readonly end: number | undefined;
  readonly reached: number;
}

/** Where encoded data ends, and how many bytes the data read stands for. */
export interface CountedDataEnd extends DataEnd {
  readonly decoded: number;
}

// Reads codes within one contiguous part of the view, as decodeRun of inflate.ts reads them, and returns how many bytes they stand for, `inflated` being how many the data before them does.
// It stops before an end-of-block code, a code or distance the data cannot have and the last bytes of the part, all of which `deflateDataEnd` reads one code at a time.
const passRun = (bits: ViewBits, literals: Huffman, distances: Huffman, inflated: number): number => {
  const part = bits.wordsHere();
  if (part === undefined) {
    return 0;
  }
  const { words } = part;
  const from = bits.bitPosition - part.start * 8;
  // RFC 1951, 3.2.5: at most 15 + 5 + 15 bits precede the distance extras, so even at bit 7 the last four-byte load starts within five bytes. Shifts stay relative to a byte offset so that they never wrap.
  const offset = Math.floor(from / 8);
  const end = Math.min((words.byteLength - offset - 8) * 8, 0x7f_ff_ff_ff);
  let position = from % 8;
  let count = 0;
  while (position < end) {
    const word = words.getUint32(offset + (position >>> 3), true) >>> (position & 7);
    const entry = huffmanEntry(literals.table, literals.rootBits, word);
    const symbol = entry & HUFFMAN_SYMBOL_MASK;
    const length = entry >>> HUFFMAN_SYMBOL_BITS;
    if (symbol < 256 && entry !== 0) {
      position += length;
      count++;
      continue;
    }
    const base = LENGTH_BASE[symbol - 257];
    if (base === undefined) {
      break;
    }
    const extra = LENGTH_EXTRA[symbol - 257] ?? 0;
    const next = position + length + extra;
    const distanceWord = words.getUint32(offset + (next >>> 3), true) >>> (next & 7);
    const code = huffmanEntry(distances.table, distances.rootBits, distanceWord);
    const distanceBase = DISTANCE_BASE[code & HUFFMAN_SYMBOL_MASK];
    if (code === 0 || distanceBase === undefined) {
      break;
    }
    const after = next + (code >>> HUFFMAN_SYMBOL_BITS);
    const distanceExtra = DISTANCE_EXTRA[code & HUFFMAN_SYMBOL_MASK] ?? 0;
    const value = words.getUint32(offset + (after >>> 3), true) >>> (after & 7);
    if (distanceBase + (value & ((1 << distanceExtra) - 1)) > Math.min(inflated + count, WINDOW)) {
      break;
    }
    count += base + ((word >>> length) & ((1 << extra) - 1));
    position = after + distanceExtra;
  }
  bits.moveTo((part.start + offset) * 8 + position);
  return count;
};

/**
 * Where the deflate data of the zlib stream at `start` ends, before the four bytes of its Adler-32 trailer (RFC 1950, 2.2), found by reading its codes without writing what they stand for: a stored block is skipped whole, so the work follows the encoded bytes read however much they inflate to.
 * Data `inflateZlib` refuses has no end.
 */
export const deflateDataEnd = (bytes: ByteView, start: number): DataEnd => {
  const bits = new ViewBits(bytes, start + 2);
  try {
    checkZlibHeader(bytes.length - start, byteAt(bytes, start) ?? 0, byteAt(bytes, start + 1) ?? 0);
    let inflated = 0;
    for (let final = false; !final;) {
      const block = readBlockHeader(bits, 'oversubscribed');
      ({ final } = block);
      if (block.type === 0) {
        bits.skipBytes(block.length);
        inflated += block.length;
        continue;
      }
      const [literals, distances] = block.trees;
      // RFC 1951, 3.2.5: 256 ends the block, 257 to 285 are lengths, each followed by a distance.
      for (;;) {
        inflated += passRun(bits, literals, distances, inflated);
        const symbol = literals.read(bits);
        if (symbol === 256) {
          break;
        }
        if (symbol < 256) {
          inflated++;
          continue;
        }
        const base = LENGTH_BASE[symbol - 257];
        const length = (base ?? 0) + bits.readBits(LENGTH_EXTRA[symbol - 257] ?? 0);
        const code = base === undefined || distances.empty ? -1 : distances.read(bits);
        const distance = (DISTANCE_BASE[code] ?? Number.POSITIVE_INFINITY) + bits.readBits(DISTANCE_EXTRA[code] ?? 0);
        if (distance > Math.min(inflated, WINDOW)) {
          throw new ParseError('invalid length or distance', Math.ceil(bits.bitPosition / 8), 'stream-data');
        }
        inflated += length;
      }
    }
    const end = Math.ceil(bits.bitPosition / 8);
    return { end, reached: end };
  } catch (error: unknown) {
    if (error instanceof ParseError || error instanceof UnsupportedFeatureError) {
      return { end: undefined, reached: Math.min(bytes.length, Math.ceil(bits.bitPosition / 8)) };
    }
    throw error;
  }
};
