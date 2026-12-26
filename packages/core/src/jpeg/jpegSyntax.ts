import type { ParseReason } from '../error/parseError.ts';
import type { ByteView } from '../object/spanView.ts';

import { checkByteLength } from '../bytes/fixedBytes.ts';
import { ParseError } from '../error/parseError.ts';
import { byteAt as at, SpanView } from '../object/spanView.ts';

/** One component of a frame header: its identifier, sampling factors and quantization table selector (ITU-T T.81 (1992), B.2.2). */
export interface Component {
  readonly id: number;
  readonly horizontal: number;
  readonly vertical: number;
  readonly quantization: number;
}

/** A frame header with its largest sampling factors. */
export interface Frame {
  readonly width: number;
  readonly height: number;
  readonly components: ReadonlyArray<Component>;
  readonly maxHorizontal: number;
  readonly maxVertical: number;
}

const HUFFMAN_LOOKAHEAD = 6;
const LOOKUP_SIZE = 1 << HUFFMAN_LOOKAHEAD;
const MAX_CODE_LENGTH = 16;

/** A Huffman table with a prefix lookup and canonical code ranges for longer codes. */
export interface HuffmanTable {
  /** Length and symbol in each prefix entry, then the exclusive code limit and relative symbol offset for each longer length. */
  readonly codes: Uint16Array;
  readonly symbols: Uint8Array;
}

/** Builds a checked DHT definition when a scan selects it, using the work already charged for its 16 counts and symbols. */
export const buildHuffmanTable = (data: ByteView, start: number, symbolCount: number): HuffmanTable => {
  const symbols = data.slice(start + 16, start + 16 + symbolCount);
  const codes = new Uint16Array(LOOKUP_SIZE + 2 * (MAX_CODE_LENGTH - HUFFMAN_LOOKAHEAD));
  let code = 0;
  let offset = 0;
  // ITU-T T.81 (1992), F.2.2.3 and Figure F.15: assign consecutive codes within each length, then shift left before the next length.
  for (let length = 1; length <= MAX_CODE_LENGTH; length++) {
    const count = at(data, start + length - 1) ?? 0;
    if (length <= HUFFMAN_LOOKAHEAD) {
      const suffix = HUFFMAN_LOOKAHEAD - length;
      for (let index = 0; index < count; index++) {
        const prefix = code + index;
        codes.fill((length << 8) | (symbols[offset + index] ?? 0), prefix << suffix, (prefix + 1) << suffix);
      }
    } else if (count > 0) {
      const range = LOOKUP_SIZE + 2 * (length - HUFFMAN_LOOKAHEAD - 1);
      // The exclusive upper bound fits in 16 bits because the all-ones code is reserved (C.2).
      codes[range] = code + count;
      codes[range + 1] = (offset - code) & 0xff_ff;
    }
    code = (code + count) * 2;
    offset += count;
  }
  return { codes, symbols };
};

/** One component of a scan header with the tables it was given at that scan's SOS marker (ITU-T T.81 (1992), B.2.2 and B.2.3). */
export interface ScanComponent {
  readonly component: Component;
  /** The component's position in the frame header, which orders the planes and the output samples. */
  readonly index: number;
  readonly dc: HuffmanTable;
  readonly ac: HuffmanTable;
  readonly quantization: Uint16Array;
}

/** The parameters of a marker segment, after its length field. */
export interface SegmentBounds {
  readonly start: number;
  readonly end: number;
}

/** ITU-T T.81 (1992), Figure A.6: the natural index of each zigzag position. */
export const ZIGZAG: ReadonlyArray<number> = [
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22,
  15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63,
];

// EntropyReader calls these module-private bindings rather than the exported ones: calling the exported bindings from the reader measured about 12% slower decoding under V8.
const fail = (offset: number, detail: string, reason: ParseReason = 'image-invalid'): never => {
  throw new ParseError(`invalid JPEG: ${detail}`, offset, reason);
};

const byteAt = (data: Uint8Array, offset: number): number => data[offset] ?? fail(offset, 'truncated marker segment', 'image-truncated');

/** Throws a ParseError for a malformed JPEG. */
export const invalid: typeof fail = fail;

/** The byte at `offset`, or a truncation error past the end. */
export const byte = (data: ByteView, offset: number): number => at(data, offset) ?? fail(offset, 'truncated marker segment', 'image-truncated');

/** The big-endian 16-bit value at `offset`. */
export const word = (data: ByteView, offset: number): number => byte(data, offset) * 256 + byte(data, offset + 1);

/** The bounds of the marker segment whose length field is at `position` (ITU-T T.81 (1992), B.1.1.4). */
export const segment = (data: ByteView, position: number): SegmentBounds => {
  const length = word(data, position);
  if (length < 2) {
    return invalid(position, 'marker segment length is invalid');
  }
  if (position + length > data.length) {
    return invalid(position, 'marker segment is truncated', 'image-truncated');
  }
  return { start: position + 2, end: position + length };
};

// The offset of the first marker at or after `start`, past stuffed bytes, or `end`. The scan's data holds no marker but restart markers, and any marker ends it, so the search of an array stops at `end` too.
const markerFrom = (data: ByteView, start: number, end: number): number => {
  let position = start;
  while (position < end) {
    // A marker usually follows at once, so the first byte is read before a search starts.
    const found = at(data, position) === 0xff ? position : SpanView.is(data) ? data.indexOf(0xff, position, end) : data.indexOf(0xff, position);
    if (found < 0) {
      break;
    }
    if (at(data, found + 1) !== 0) {
      return Math.min(found, end);
    }
    position = found + 2;
  }
  return end;
};

/** Reads the bits of one scan's entropy-coded data. A tolerant reader passes over what no code reads before a restart marker and at the end of the scan: pad bits of any value, and whole bytes, whose first offset `stray` keeps. */
export class EntropyReader {
  /** The offset of the first byte a tolerant reader passed over, undefined while there is none. */
  stray: number | undefined;
  protected readonly tolerant: boolean;
  private readonly data: Uint8Array;
  protected readonly end: number;
  protected position: number;
  /** The unread bits occupy the low `count` bits, with the next bit at their high end. */
  protected bits = 0;
  protected count = 0;

  checkInput(): void {
    // The contiguous reader reports truncated entropy data itself.
  }

  constructor(data: Uint8Array, start: number, end: number, tolerant = false) {
    this.data = data;
    this.tolerant = tolerant;
    this.position = start;
    this.end = end;
  }

  // ITU-T T.81 (1992), F.2.2.5: only FF 00 contributes an FF byte. Leave FF at the cursor until a read needs its bits.
  protected refill(): boolean {
    const { data, position, count } = this;
    if (position >= this.end) {
      return false;
    }
    const first = data[position] ?? 0;
    if (first === 0xff) {
      return false;
    }
    if (count <= 8 && position + 2 < this.end) {
      const second = data[position + 1] ?? 0;
      const third = data[position + 2] ?? 0;
      if (second !== 0xff && third !== 0xff) {
        this.bits = (this.bits << 24) | (first << 16) | (second << 8) | third;
        this.count = count + 24;
        this.position = position + 3;
        return true;
      }
    }
    this.bits = (this.bits << 8) | first;
    this.count = count + 8;
    this.position = position + 1;
    return true;
  }

  // The buffer is empty and refill stopped at FF or the end of the scan.
  // The scan walk includes both bytes of each stuffed byte and restart marker in the scan.
  protected requireByte(): void {
    const { position } = this;
    if (position >= this.end) {
      return fail(position, 'truncated entropy data', 'image-truncated');
    }
    if (byteAt(this.data, position + 1) !== 0) {
      return fail(position, 'marker inside entropy code');
    }
    this.position = position + 2;
    this.bits = 0xff;
    this.count = 8;
  }

  bit(): number {
    if (this.count === 0 && !this.refill()) {
      this.requireByte();
    }
    this.count--;
    return (this.bits >>> this.count) & 1;
  }

  // ITU-T T.81 (1992), F.2.2.4: receive the requested bits MSB first.
  bitsOf(length: number): number {
    if (this.count < length) {
      this.refill();
      if (this.count < length) {
        return this.splitBits(length);
      }
    }
    this.count -= length;
    return (this.bits >>> this.count) & ((1 << length) - 1);
  }

  private splitBits(length: number): number {
    let result = 0;
    for (let index = 0; index < length; index++) {
      result = (result << 1) | this.bit();
    }
    return result;
  }

  // ITU-T T.81 (1992), F.2.2.3: return the symbol for the next canonical Huffman code.
  huffman(table: HuffmanTable): number {
    if (this.count < HUFFMAN_LOOKAHEAD && !this.refill()) {
      return this.huffmanAtBoundary(table);
    }
    const prefix = (this.bits >>> (this.count - HUFFMAN_LOOKAHEAD)) & (LOOKUP_SIZE - 1);
    const entry = table.codes[prefix] ?? 0;
    if (entry !== 0) {
      this.count -= entry >>> 8;
      return entry & 0xff;
    }
    this.count -= HUFFMAN_LOOKAHEAD;
    return this.longHuffman(table, prefix);
  }

  private huffmanAtBoundary(table: HuffmanTable): number {
    const missing = HUFFMAN_LOOKAHEAD - this.count;
    const prefix = (this.bits << missing) & (LOOKUP_SIZE - 1);
    const candidate = table.codes[prefix] ?? 0;
    const length = candidate >>> 8;
    // A code that fits in the buffered bits matches every suffix. Otherwise the next byte is required.
    if (candidate !== 0 && length <= this.count) {
      this.count -= length;
      return candidate & 0xff;
    }
    this.count = 0;
    this.requireByte();
    const code = prefix + this.bitsOf(missing);
    const entry = table.codes[code] ?? 0;
    if (entry !== 0) {
      this.count += HUFFMAN_LOOKAHEAD - (entry >>> 8);
      return entry & 0xff;
    }
    return this.longHuffman(table, code);
  }

  private longHuffman(table: HuffmanTable, code: number): number {
    for (let range = LOOKUP_SIZE; range < table.codes.length; range += 2) {
      code = (code << 1) | this.bit();
      if (code < (table.codes[range] ?? 0)) {
        const symbol = (code + (table.codes[range + 1] ?? 0)) & 0xff_ff;
        return table.symbols[symbol] ?? this.refuse('Huffman symbol is missing');
      }
    }
    return this.refuse('Huffman code is invalid');
  }

  signed(length: number): number {
    if (length === 0) {
      return 0;
    }
    const value = this.bitsOf(length);
    return value < 2 ** (length - 1) ? value - (2 ** length - 1) : value;
  }

  // Ends the blocks of an interval where the restart marker after them is to be read.
  protected endInterval(data: ByteView): void {
    const position = this.consumedPosition();
    // ITU-T T.81 (1992), F.1.2.3: the bits left before a restart marker pad the segment to a byte with 1 bits.
    if (this.tolerant) {
      const marker = markerFrom(data, position, this.end);
      this.passOver(position, marker);
      this.position = marker;
    } else if (this.hasPadBits()) {
      this.position = position;
    } else {
      return fail(position, 'invalid pad bits before restart marker');
    }
    this.count = 0;
  }

  private passOver(start: number, end: number): void {
    if (start < end) {
      this.stray ??= start;
    }
  }

  restart(number: number): void {
    this.endInterval(this.data);
    if (this.position >= this.end) {
      return fail(this.position, 'truncated entropy data', 'image-truncated');
    }
    if (byteAt(this.data, this.position++) !== 0xff) {
      return fail(this.position, 'restart marker is missing');
    }
    while (this.position < this.end && this.data[this.position] === 0xff) {
      this.position++;
    }
    if (byteAt(this.data, this.position++) !== 0xd0 + number) {
      return fail(this.position, 'restart marker sequence is invalid');
    }
  }

  finish(): void {
    // ITU-T T.81 (1992), B.1.1.5: unused Huffman bits at the end of a segment are all 1.
    const position = this.consumedPosition();
    if (this.tolerant) {
      this.passOver(position, this.end);
    } else if (position !== this.end || !this.hasPadBits()) {
      fail(position, 'trailing entropy data or invalid pad bits');
    }
  }

  /** Refuses entropy data that decodes to something its scan cannot hold, at the byte after the last one a code has taken bits from. */
  refuse(detail: string): never {
    return fail(this.consumedPosition(), detail);
  }

  // Every whole unread byte advanced the input cursor by one. A stuffed byte enters the buffer only when a read consumes part of it.
  protected consumedPosition(): number {
    return this.position - (this.count >>> 3);
  }

  protected hasPadBits(): boolean {
    const mask = (1 << (this.count & 7)) - 1;
    return ((this.bits >>> (this.count & ~7)) & mask) === mask;
  }
}

const EMPTY = new Uint8Array();

class SpanEntropyReader extends EntropyReader {
  private readonly source: SpanView;
  private span: Uint8Array = EMPTY;
  private spanStart = 0;
  private spanEnd = 0;

  constructor(data: SpanView, start: number, end: number, tolerant: boolean) {
    super(EMPTY, start, end, tolerant);
    this.source = data;
  }

  override checkInput(): void {
    checkByteLength(this.span);
  }

  protected override refill(): boolean {
    const { position, count } = this;
    if (position >= this.end) {
      return false;
    }
    if (position >= this.spanEnd || position < this.spanStart) {
      const { bytes, start } = this.source.containing(position);
      this.span = bytes;
      this.spanStart = start;
      this.spanEnd = Math.min(start + bytes.length, this.end);
    }
    const offset = position - this.spanStart;
    const first = this.span[offset] ?? 0;
    if (first === 0xff) {
      return false;
    }
    if (count <= 8 && position + 2 < this.spanEnd) {
      const second = this.span[offset + 1] ?? 0;
      const third = this.span[offset + 2] ?? 0;
      if (second !== 0xff && third !== 0xff) {
        this.bits = (this.bits << 24) | (first << 16) | (second << 8) | third;
        this.count = count + 24;
        this.position = position + 3;
        return true;
      }
    }
    this.bits = (this.bits << 8) | first;
    this.count = count + 8;
    this.position = position + 1;
    return true;
  }

  protected override requireByte(): void {
    const { position } = this;
    if (position >= this.end) {
      return fail(position, 'truncated entropy data', 'image-truncated');
    }
    if (byte(this.source, position + 1) !== 0) {
      return fail(position, 'marker inside entropy code');
    }
    this.position = position + 2;
    this.bits = 0xff;
    this.count = 8;
  }

  override restart(number: number): void {
    const position = this.consumedPosition();
    const offset = position - this.spanStart;
    if (
      (this.tolerant || this.hasPadBits()) &&
      offset >= 0 &&
      position + 1 < this.spanEnd &&
      this.span[offset] === 0xff &&
      this.span[offset + 1] === 0xd0 + number
    ) {
      this.position = position + 2;
      this.count = 0;
      return;
    }
    this.endInterval(this.source);
    if (this.position >= this.end) {
      return fail(this.position, 'truncated entropy data', 'image-truncated');
    }
    if (byte(this.source, this.position++) !== 0xff) {
      return fail(this.position, 'restart marker is missing');
    }
    while (this.position < this.end && this.source.at(this.position) === 0xff) {
      this.position++;
    }
    if (byte(this.source, this.position++) !== 0xd0 + number) {
      return fail(this.position, 'restart marker sequence is invalid');
    }
  }
}

/** Selects an entropy reader once per scan. */
export const entropyReader = (data: ByteView, start: number, end: number, tolerant: boolean): EntropyReader =>
  SpanView.is(data) ? new SpanEntropyReader(data, start, end, tolerant) : new EntropyReader(data, start, end, tolerant);
