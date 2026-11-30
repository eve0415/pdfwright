import type { ParseReason } from '../error/parseError.ts';

import { ParseError } from '../error/parseError.ts';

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

/** A Huffman table in the decoding form of ITU-T T.81 (1992), F.2.2.3: the smallest and largest code of each length and the offset of its first value. */
export interface HuffmanTable {
  readonly minimum: Int32Array;
  readonly maximum: Int32Array;
  readonly offsets: Int32Array;
  readonly symbols: Uint8Array;
}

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

// EntropyReader calls these module-private bindings rather than the exported ones: V8 reads an exported binding through its module cell with a hole check, which made bit-level decoding about 12% slower.
const fail = (offset: number, detail: string, reason: ParseReason = 'image-invalid'): never => {
  throw new ParseError(`invalid JPEG: ${detail}`, offset, reason);
};

const byteAt = (data: Uint8Array, offset: number): number => data[offset] ?? fail(offset, 'truncated marker segment', 'image-truncated');

/** Throws a ParseError for a malformed JPEG. */
export const invalid: typeof fail = fail;

/** The byte at `offset`, or a truncation error past the end. */
export const byte: typeof byteAt = byteAt;

/** The big-endian 16-bit value at `offset`. */
export const word = (data: Uint8Array, offset: number): number => byte(data, offset) * 256 + byte(data, offset + 1);

/** The bounds of the marker segment whose length field is at `position` (ITU-T T.81 (1992), B.1.1.4). */
export const segment = (data: Uint8Array, position: number): SegmentBounds => {
  const length = word(data, position);
  if (length < 2) {
    return invalid(position, 'marker segment length is invalid');
  }
  if (position + length > data.length) {
    return invalid(position, 'marker segment is truncated', 'image-truncated');
  }
  return { start: position + 2, end: position + length };
};

/** Reads the bits of one scan's entropy-coded data. */
export class EntropyReader {
  private readonly data: Uint8Array;
  private readonly end: number;
  private position: number;
  private bits = 0;
  private count = 0;

  constructor(data: Uint8Array, start: number, end: number) {
    this.data = data;
    this.position = start;
    this.end = end;
  }

  bit(): number {
    if (this.count === 0) {
      const { position } = this;
      if (position >= this.end) {
        return fail(position, 'truncated entropy data', 'image-truncated');
      }
      this.bits = byteAt(this.data, this.position++);
      if (this.bits === 0xff && byteAt(this.data, this.position++) !== 0) {
        return fail(position, 'marker inside entropy code');
      }
      this.count = 8;
    }
    this.count--;
    return (this.bits >> this.count) & 1;
  }

  bitsOf(length: number): number {
    let result = 0;
    for (let index = 0; index < length; index++) {
      result = result * 2 + this.bit();
    }
    return result;
  }

  huffman(table: HuffmanTable): number {
    let code = 0;
    for (let length = 1; length <= 16; length++) {
      code = code * 2 + this.bit();
      const minimum = table.minimum[length] ?? -1;
      const maximum = table.maximum[length] ?? -1;
      if (minimum >= 0 && code <= maximum) {
        return table.symbols[(table.offsets[length] ?? 0) + code - minimum] ?? fail(this.position, 'Huffman symbol is missing');
      }
    }
    return fail(this.position, 'Huffman code is invalid');
  }

  signed(length: number): number {
    if (length === 0) {
      return 0;
    }
    const value = this.bitsOf(length);
    return value < 2 ** (length - 1) ? value - (2 ** length - 1) : value;
  }

  restart(number: number): void {
    // ITU-T T.81 (1992), F.1.2.3: the bits left before a restart marker pad the segment to a byte with 1 bits.
    if (this.bits % 2 ** this.count !== 2 ** this.count - 1) {
      return fail(this.position, 'invalid pad bits before restart marker');
    }
    this.count = 0;
    if (this.position >= this.end || byteAt(this.data, this.position++) !== 0xff) {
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
    if (this.position !== this.end || this.bits % 2 ** this.count !== 2 ** this.count - 1) {
      fail(this.position, 'trailing entropy data or invalid pad bits');
    }
  }
}
