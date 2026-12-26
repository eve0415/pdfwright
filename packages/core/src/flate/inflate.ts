import type { HeldCount } from '../error/heldCount.ts';
import type { WorkMeter } from '../error/workBudget.ts';
import type { SegmentedStreamBytes, SourceStreamBytes, StreamBytes } from '../object/streamBytes.ts';

import { borrowBytes, checkByteLength } from '../bytes/fixedBytes.ts';
import { isUint8Array } from '../bytes/isUint8Array.ts';
import { allocateBytes } from '../error/allocation.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { truncatedInputError } from '../error/truncatedInput.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { STOP_POLL_BYTES, WorkBudget, refuseAfter } from '../error/workBudget.ts';
import { SpanCursor } from '../object/spanCursor.ts';
import { isSourceStreamBytes } from '../object/streamBytes.ts';

import { adler32, updateAdler32 } from './adler32.ts';
import { BitReader, SpanBitReader } from './bitReader.ts';
import { ChunkedInflateOutput, copyMatch, STOP_POLL_BLOCKS } from './chunkedInflateOutput.ts';
import { Huffman, huffmanEntry } from './huffman.ts';
import {
  CODE_LENGTH_ORDER,
  DISTANCE_BASE,
  DISTANCE_EXTRA,
  FIXED_DISTANCE_LENGTHS,
  FIXED_LITERAL_LENGTHS,
  HUFFMAN_SYMBOL_BITS,
  HUFFMAN_SYMBOL_MASK,
  LENGTH_BASE,
  LENGTH_EXTRA,
} from './tables.ts';

/** A nonfatal trailing-data, truncated-trailer, or checksum finding at a compressed byte offset under RFC 1950, 2.2. */
export interface FlateWarning {
  readonly code: 'trailing-data' | 'truncated-trailer' | 'checksum-mismatch';
  readonly offset: number;
}

/** Caps decoded output at 256 MiB by default; invalid caps raise InvalidArgumentError without a reason and output past the cap raises ResourceLimitError under RFC 1950 and RFC 1951. An output buffer within the cap that the engine cannot allocate raises ResourceLimitError with reason `allocation-failed`. */
export interface InflateOptions {
  /** Largest decoded size accepted, in bytes; larger output throws ResourceLimitError. Defaults to 256 MiB. */
  maxOutputBytes?: number;
}

/** Told of the buffers an inflate allocates, in bytes. */
export interface InflateMemory {
  /** Called with the size of a buffer just before it is allocated; an error it throws ends the inflate and reaches the caller unchanged. */
  readonly reserve: (bytes: number) => void;
  /** Called with the size of a buffer once it is dropped. */
  readonly release: (bytes: number) => void;
}

/** The options of `inflateZlib`. */
export interface InflateZlibOptions extends InflateOptions {
  /**
   * Told how many bytes are inflated so far, just before the output reaches each further multiple of 65,536 bytes and after every 256 deflate blocks, so that a caller can count the work or stop it.
   * An error it throws ends the inflate and reaches the caller unchanged.
   */
  onOutput?: (inflatedBytes: number) => void;
  /**
   * Told of each buffer of the output, so that a caller can bound the memory the inflate takes: one of 256 bytes, then one of twice the size each time the output fills it, each released once it is copied into the next, and at the end the array returned.
   * When the inflate returns, that array alone is still reserved, and when it throws, no buffer of the growing output is.
   */
  memory?: InflateMemory;
}

export interface ChunkedInflateOptions extends InflateOptions {
  /** Receives trailer warnings before the first decoded chunk is yielded. */
  onWarning?: (warning: FlateWarning) => void;
  /** Whether to decode from a copy of the input; defaults to true. With false the caller's buffer is read directly and must not change until iteration ends. */
  copyInput?: boolean;
}

interface DecodedRaw {
  data: Uint8Array<ArrayBuffer>;
  bytesConsumed: number;
}

interface InflatedZlib {
  data: Uint8Array<ArrayBuffer>;
  warnings: Array<FlateWarning>;
}

interface InflatedZlibWithEnd extends InflatedZlib {
  /** The offset after the ADLER32 trailer, or undefined where the data ends before it (RFC 1950, 2.2). */
  readonly end: number | undefined;
}

const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024 * 1024;

// The bytes of the buffer an output starts with, which doubles as it fills.
const INITIAL_CAPACITY = 256;

const maxOutputBytes = (options?: InflateOptions): number => {
  const limit = options?.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  if (!Number.isSafeInteger(limit) || limit < 0) {
    throw new InvalidArgumentError('maxOutputBytes must be a non-negative integer');
  }
  return limit;
};

/** Inflated bytes under `limit`, throwing `max-output-bytes` past it, or the meter's own error past what the meter has left; the caller charges `uncharged` to the meter once the inflate returns or throws, and a refusal by the meter charges the bytes inflated before it refuses. */
export class InflateOutput {
  buffer: Uint8Array<ArrayBuffer>;
  private readonly held: HeldCount | undefined;
  private used = 0;
  private readonly limit: number;
  private cap: number;
  private readonly meter: WorkMeter | undefined;
  private charged = 0;
  private blocks = 0;
  // The output length at which the meter is next told what has been inflated and not charged, so that its stop checks run as the output grows within a block.
  private pollAt: number;
  // The output length below which a literal is written with no check, as one more byte then stays within the cap and the buffer and short of pollAt.
  private room: number;

  /** Given `held`, the output takes each buffer through it before allocating it, the old and the new buffer together while one is copied into the other, and the array toUint8Array returns; the caller calls `release` once the inflate returns or throws (CWE-770). */
  constructor(limit: number, meter: WorkMeter | undefined, held?: HeldCount) {
    this.held = held;
    held?.reserve(INITIAL_CAPACITY);
    this.buffer = new Uint8Array(INITIAL_CAPACITY);
    this.limit = limit;
    this.meter = meter;
    this.cap = meter === undefined ? limit : Math.min(limit, meter.remaining);
    this.pollAt = meter === undefined ? Number.POSITIVE_INFINITY : STOP_POLL_BYTES;
    this.room = this.nextRoom();
  }

  private nextRoom(): number {
    return Math.min(this.cap, this.pollAt - 1, this.buffer.length);
  }

  /** Charges the bytes inflated and not yet charged, and takes the meter's room again, for an inflate whose meter other work can charge while it runs. */
  settle(): void {
    if (this.meter === undefined) {
      return;
    }
    const produced = this.uncharged;
    this.charged = this.used;
    this.meter.charge(produced);
    this.cap = Math.min(this.limit, this.charged + this.meter.remaining);
    this.room = this.nextRoom();
  }

  /** Bytes inflated so far. */
  get length(): number {
    return this.used;
  }

  get target(): number {
    return this.used;
  }

  // How many bytes can be written before reserve must check the limit, poll or grow the buffer.
  get writable(): number {
    return this.room - this.used;
  }

  advance(count: number): void {
    this.used += count;
  }

  /** Bytes inflated and not yet charged to the meter, which the caller charges once the inflate returns or throws; a refusal by the meter has charged them already. */
  get uncharged(): number {
    return this.used - this.charged;
  }

  /** Counts one deflate block inflated, running the meter's stop checks after every STOP_POLL_BLOCKS of them. */
  endBlock(): void {
    if (++this.blocks % STOP_POLL_BLOCKS === 0) {
      this.meter?.poll();
    }
  }

  // Runs the meter's stop checks when they are due with the output so far and `additional` bytes about to be written counted as pending.
  private pollDue(additional: number): void {
    const end = this.used + additional;
    this.pollAt = end - (end % STOP_POLL_BYTES) + STOP_POLL_BYTES;
    this.room = this.nextRoom();
    this.meter?.pollWhenDue(end - this.charged);
  }

  private reserve(additional: number): void {
    const end = this.used + additional;
    if (end <= this.cap && end < this.pollAt) {
      this.grow(end);
      return;
    }
    if (end >= this.pollAt) {
      this.pollDue(additional);
    }
    if (end <= this.cap) {
      this.grow(end);
      return;
    }
    if (this.used + additional > this.limit || this.meter === undefined) {
      throw new ResourceLimitError('max-output-bytes', `inflated data exceeds maxOutputBytes (${String(this.limit)} bytes)`);
    }
    const produced = this.uncharged;
    this.charged = this.used;
    refuseAfter(this.meter, produced);
  }

  // Doubles the buffer until it holds `needed` bytes.
  private grow(needed: number): void {
    if (needed <= this.buffer.length) {
      return;
    }
    let capacity = this.buffer.length;
    while (capacity < needed) {
      capacity *= 2;
    }
    this.held?.reserve(capacity);
    const grown = allocateBytes(capacity, 'the inflated data');
    grown.set(this.buffer);
    this.held?.release(this.buffer.length);
    this.buffer = grown;
    this.room = this.nextRoom();
  }

  /** Writes one literal, checking the cap, the poll point and the buffer only once the output reaches `room`. */
  push(byte: number): void {
    if (this.used >= this.room) {
      this.reserve(1);
    }
    this.buffer[this.used++] = byte;
  }

  /** Keeps the prefix that fits so partial output and budget refusals match byte-at-a-time writes. */
  append(data: Uint8Array): void {
    const fitting = data.subarray(0, Math.min(data.length, this.cap - this.used));
    this.grow(this.used + fitting.length);
    this.buffer.set(fitting, this.used);
    this.used += fitting.length;
    if (this.used >= this.pollAt) {
      this.pollDue(0);
    }
    if (fitting.length < data.length) {
      this.reserve(1);
    }
  }

  // Appends `length` bytes that start `distance` bytes before the end; when distance < length the source overlaps the bytes being written, as in an LZ77 back-reference, and repeats the last distance bytes (RFC 1951, 3.2.3).
  copy(distance: number, length: number, offset: number): void {
    if (distance < 1 || distance > this.used || distance > 32_768) {
      throw new ParseError('invalid backward distance', offset, 'stream-data');
    }
    this.reserve(length);
    copyMatch(this.buffer, this.used, distance, length);
    this.used += length;
  }

  toUint8Array(): Uint8Array<ArrayBuffer> {
    this.held?.reserve(this.used);
    const bytes = allocateBytes(this.used, 'the inflated data');
    bytes.set(this.buffer.subarray(0, this.used));
    return bytes;
  }

  /** Gives back the buffer taken through `held`, once the output is dropped. */
  release(): void {
    this.held?.release(this.buffer.length);
  }
}

/** Which dynamic Huffman trees a decode refuses: `oversubscribed` refuses only trees with more codes than their lengths allow and decodes an incomplete tree until it reads an unassigned code; `zlib` also refuses every incomplete tree that zlib's inflate refuses. */
export type TreeCheck = 'oversubscribed' | 'zlib';

type TreeKind = 'code-length' | 'literal/length' | 'distance';

// zlib's inftrees.c refuses an incomplete code other than a single one-bit code, which RFC 1951, 3.2.7 gives for a block that uses one distance code, and accepts a code with no codes at all, which RFC 1951, 3.2.7 gives for a distance code in a block of literals only. For the code-length code it also refuses a single one-bit code and reads an empty one as all-zero lengths, but such a code gives every literal/length code length one value, or opens with a repeat of nothing, so the block is refused here too: its literal/length code is then oversubscribed, incomplete or without the end-of-block code.
const checkTree = (tree: Huffman, check: TreeCheck, kind: TreeKind, offset: number): Huffman => {
  if (check === 'zlib' && tree.shape === 'incomplete') {
    throw new ParseError(`incomplete ${kind} Huffman tree`, offset, 'stream-data');
  }
  return tree;
};

/** What the block decoders read from: bit fields and Huffman codes in RFC 1951, 3.1.1 order, and the position in bits for error offsets. */
export type DeflateBits = Pick<BitReader, 'bitPosition' | 'readBits' | 'readCode'>;

let fixed: readonly [Huffman, Huffman] | undefined;

/** The fixed literal/length and distance codes of RFC 1951, 3.2.6, built on the first call. */
export const fixedTrees = (): readonly [Huffman, Huffman] => (fixed ??= [new Huffman(FIXED_LITERAL_LENGTHS, 0), new Huffman(FIXED_DISTANCE_LENGTHS, 0)]);

const repeatCount = (symbol: number, reader: DeflateBits): number => {
  if (symbol === 16) {
    return reader.readBits(2) + 3;
  }
  if (symbol === 17) {
    return reader.readBits(3) + 3;
  }
  return reader.readBits(7) + 11;
};

/** Reads the code lengths of a dynamic block (RFC 1951, 3.2.7) and builds its literal/length and distance codes. */
export const dynamicTrees = (reader: DeflateBits, check: TreeCheck): [Huffman, Huffman] => {
  // RFC 1951, 3.2.7 encodes the code-length alphabet in a fixed permutation, then run-length encodes the two trees.
  const literalCount = reader.readBits(5) + 257;
  const distanceCount = reader.readBits(5) + 1;
  // RFC 1951, 3.2.7 gives HLIT the range "(257 - 286)". Its HDIST range is "(1 - 32)", but 3.2.6 says "distance codes 30-31 cannot occur in the compressed data", and zlib's inflate rejects more than 30 distance codes, so this decoder does too.
  const headerOffset = Math.ceil(reader.bitPosition / 8);
  if (literalCount > 286) {
    throw new ParseError(`dynamic block declares ${String(literalCount)} literal/length codes; at most 286 are allowed`, headerOffset, 'stream-data');
  }
  if (distanceCount > 30) {
    throw new ParseError(`dynamic block declares ${String(distanceCount)} distance codes; at most 30 are allowed`, headerOffset, 'stream-data');
  }
  const codeCount = reader.readBits(4) + 4;
  const codeLengths = new Uint8Array(19);
  for (let index = 0; index < codeCount; index++) {
    codeLengths[CODE_LENGTH_ORDER[index] ?? 0] = reader.readBits(3);
  }
  const codeTreeOffset = Math.ceil(reader.bitPosition / 8);
  const codeTree = checkTree(new Huffman(codeLengths, codeTreeOffset), check, 'code-length', codeTreeOffset);
  const total = literalCount + distanceCount;
  const lengths = new Uint8Array(total);
  let used = 0;
  while (used < total) {
    const symbol = codeTree.read(reader);
    if (symbol <= 15) {
      lengths[used++] = symbol;
      continue;
    }
    if (symbol === 16 && used === 0) {
      throw new ParseError('missing previous code length', Math.ceil(reader.bitPosition / 8), 'stream-data');
    }
    const end = used + repeatCount(symbol, reader);
    if (end > total) {
      throw new ParseError('too many code lengths', Math.ceil(reader.bitPosition / 8), 'stream-data');
    }
    // Codes 17 and 18 repeat zero, which the array already holds.
    if (symbol === 16) {
      lengths.fill(lengths[used - 1] ?? 0, used, end);
    }
    used = end;
  }
  if (lengths[256] === 0) {
    throw new ParseError('missing end-of-block code', Math.ceil(reader.bitPosition / 8), 'stream-data');
  }
  const offset = Math.ceil(reader.bitPosition / 8);
  return [
    checkTree(new Huffman(lengths.subarray(0, literalCount), offset), check, 'literal/length', offset),
    checkTree(new Huffman(lengths.subarray(literalCount), offset), check, 'distance', offset),
  ];
};

type Output = InflateOutput | ChunkedInflateOutput;
type Trees = readonly [Huffman, Huffman];

// Decode within one input span and one already reserved region of output, without crossing a poll, a yield or an allocation.
// Stop before an end marker, invalid code or boundary so decodeOne handles every exceptional case at its exact bit position.
const decodeRun = (reader: BitReader | SpanBitReader, output: Output, trees: Trees): void => {
  const literals = trees[0];
  const distances = trees[1];
  const view = reader.view;
  const start = reader.bitPosition - reader.spanStart * 8;
  // RFC 1951, 3.2.5: at most 15 + 5 + 15 bits precede the distance extras, so even at bit 7 the last four-byte load starts within five bytes.
  // Keep shifts relative to a byte offset so they never wrap on inputs longer than 2^32 bits.
  const offset = Math.floor(start / 8);
  const end = Math.min((view.byteLength - offset - 8) * 8, 0x7f_ff_ff_ff);
  const buffer = output.buffer;
  const target = output.target;
  const limit = target + output.writable;
  const origin = target - output.length;
  let position = start & 7;
  let at = target;
  while (position < end && at < limit) {
    const word = view.getUint32(offset + (position >>> 3), true) >>> (position & 7);
    const entry = huffmanEntry(literals.table, literals.rootBits, word);
    const symbol = entry & HUFFMAN_SYMBOL_MASK;
    if (entry === 0 || symbol === 256) {
      break;
    }
    const bits = entry >>> HUFFMAN_SYMBOL_BITS;
    if (symbol < 256) {
      position += bits;
      buffer[at++] = symbol;
      continue;
    }

    const base = LENGTH_BASE[symbol - 257];
    const extra = LENGTH_EXTRA[symbol - 257] ?? 0;
    if (base === undefined) {
      break;
    }
    const length = base + ((word >>> bits) & ((1 << extra) - 1));
    const next = position + bits + extra;
    const distanceWord = view.getUint32(offset + (next >>> 3), true) >>> (next & 7);
    const code = huffmanEntry(distances.table, distances.rootBits, distanceWord);
    const index = code & HUFFMAN_SYMBOL_MASK;
    const distanceBase = DISTANCE_BASE[index];
    if (code === 0 || distanceBase === undefined || at + length > limit) {
      break;
    }
    const from = next + (code >>> HUFFMAN_SYMBOL_BITS);
    const count = DISTANCE_EXTRA[index] ?? 0;
    const value = view.getUint32(offset + (from >>> 3), true) >>> (from & 7);
    const distance = distanceBase + (value & ((1 << count) - 1));
    if (at - distance < origin) {
      break;
    }
    copyMatch(buffer, at, distance, length);
    at += length;
    position = from + count;
  }
  reader.skipBits(position - (start & 7));
  output.advance(at - target);
};

// Returns true at the end of the block.
const decodeOne = (reader: DeflateBits, output: Output, trees: Trees): boolean => {
  // RFC 1951, 3.2.5 maps symbols 257-285 to lengths and distance symbols 0-29 to backward distances.
  const symbol = trees[0].read(reader);
  if (symbol < 256) {
    output.push(symbol);
  } else if (symbol === 256) {
    return true;
  } else {
    const index = symbol - 257;
    const base = LENGTH_BASE[index];
    if (base === undefined) {
      throw new ParseError('invalid length code', Math.ceil(reader.bitPosition / 8), 'stream-data');
    }
    const length = base + reader.readBits(LENGTH_EXTRA[index] ?? 0);
    // RFC 1951, 3.2.7: "One distance code of zero bits means that there are no distance codes used at all (the data is all literals)."
    if (trees[1].empty) {
      throw new ParseError('distance code used with an empty distance tree', Math.ceil(reader.bitPosition / 8), 'stream-data');
    }
    const distanceCode = trees[1].read(reader);
    const distanceBase = DISTANCE_BASE[distanceCode];
    if (distanceBase === undefined) {
      throw new ParseError('invalid distance code', Math.ceil(reader.bitPosition / 8), 'stream-data');
    }
    const distance = distanceBase + reader.readBits(DISTANCE_EXTRA[distanceCode] ?? 0);
    output.copy(distance, length, Math.ceil(reader.bitPosition / 8));
  }
  return false;
};

const decodeCompressed = (reader: BitReader | SpanBitReader, output: InflateOutput, trees: Trees): void => {
  do {
    decodeRun(reader, output, trees);
  } while (!decodeOne(reader, output, trees));
};

// RFC 1951, 3.2.4: stored data is byte-aligned; preserve all available bytes before reporting the first missing byte.
const copyStored = (reader: BitReader, output: InflateOutput | ChunkedInflateOutput, length: number): void => {
  const bytes = reader.readBytes(length);
  output.append(bytes);
  if (bytes.length < length) {
    reader.readBits(8);
  }
};

const copyStoredSpans = (reader: SpanBitReader, output: InflateOutput | ChunkedInflateOutput, length: number): void => {
  let remaining = length;
  while (remaining > 0) {
    const bytes = reader.readSpan(remaining);
    if (bytes.length === 0) {
      reader.readBits(8);
    }
    output.append(bytes);
    remaining -= bytes.length;
  }
};

const decodeRaw = (data: Uint8Array, output: InflateOutput, check: TreeCheck): DecodedRaw => {
  const reader = new BitReader(data);
  let last = 0;
  while (last === 0) {
    last = reader.readBits(1);
    const blockType = reader.readBits(2);
    if (blockType === 0) {
      // RFC 1951, 3.2.4 aligns stored blocks and checks LEN against one's complement NLEN.
      reader.alignByte();
      const length = reader.readBits(16);
      const complement = reader.readBits(16);
      if (((length ^ complement) & 0xff_ff) !== 0xff_ff) {
        throw new ParseError('invalid stored block length', Math.ceil(reader.bitPosition / 8), 'stream-data');
      }
      copyStored(reader, output, length);
    } else if (blockType === 1 || blockType === 2) {
      const trees = blockType === 1 ? fixedTrees() : dynamicTrees(reader, check);
      decodeCompressed(reader, output, trees);
    } else {
      throw new ParseError('reserved deflate block type', Math.ceil(reader.bitPosition / 8), 'stream-data');
    }
    output.endBlock();
  }
  return { data: output.toUint8Array(), bytesConsumed: Math.ceil(reader.bitPosition / 8) };
};

const decodeRawSpans = (reader: SpanBitReader, output: InflateOutput): DecodedRaw => {
  let last = 0;
  while (last === 0) {
    last = reader.readBits(1);
    const blockType = reader.readBits(2);
    if (blockType === 0) {
      // RFC 1951, 3.2.4 aligns stored blocks and checks LEN against one's complement NLEN.
      reader.alignByte();
      const length = reader.readBits(16);
      const complement = reader.readBits(16);
      if (((length ^ complement) & 0xff_ff) !== 0xff_ff) {
        throw new ParseError('invalid stored block length', Math.ceil(reader.bitPosition / 8), 'stream-data');
      }
      copyStoredSpans(reader, output, length);
    } else if (blockType === 1 || blockType === 2) {
      const trees = blockType === 1 ? fixedTrees() : dynamicTrees(reader, 'oversubscribed');
      decodeCompressed(reader, output, trees);
    } else {
      throw new ParseError('reserved deflate block type', Math.ceil(reader.bitPosition / 8), 'stream-data');
    }
    output.endBlock();
  }
  return { data: output.toUint8Array(), bytesConsumed: Math.ceil(reader.bitPosition / 8) };
};

/** Decodes a raw DEFLATE stream under the output limit. */
export const inflateRaw = (data: Uint8Array, options?: InflateOptions): Uint8Array<ArrayBuffer> =>
  decodeRaw(data, new InflateOutput(maxOutputBytes(options), undefined), 'oversubscribed').data;

// RFC 1950, 2.2 requires CM=8, CINFO≤7, a header divisible by 31, and a preset dictionary marker when FDICT is set.
const checkZlibHeader = (length: number, cmf: number, flg: number): void => {
  if (length < 2) {
    throw truncatedInputError('truncated zlib header', length);
  }
  if ((cmf & 15) !== 8 || cmf >>> 4 > 7 || (cmf * 256 + flg) % 31 !== 0) {
    throw new ParseError('invalid zlib header', 0, 'stream-data');
  }
  if ((flg & 0x20) !== 0) {
    throw new UnsupportedFeatureError('preset dictionaries are unsupported');
  }
};

const zlibResult = (data: Uint8Array<ArrayBuffer>, trailerOffset: number, length: number, expected: number): InflatedZlibWithEnd => {
  const warnings: Array<FlateWarning> = [];
  // RFC 1950, 2.2 ends the stream with a four-byte ADLER32 field; without all four bytes there is no checksum to compare.
  if (length - trailerOffset < 4) {
    warnings.push({ code: 'truncated-trailer', offset: trailerOffset });
    return { data, warnings, end: undefined };
  }
  if (adler32(data) !== expected) {
    warnings.push({ code: 'checksum-mismatch', offset: trailerOffset });
  }
  const end = trailerOffset + 4;
  if (length > end) {
    warnings.push({ code: 'trailing-data', offset: end });
  }
  return { data, warnings, end };
};

// RFC 1950, 2.2 stores the Adler-32 checksum most-significant byte first.
const bigEndianWord = (a: number, b: number, c: number, d: number): number => a * 16_777_216 + b * 65_536 + c * 256 + d;

const zlibSpans = (data: SegmentedStreamBytes | SourceStreamBytes): SpanCursor => {
  const cursor = new SpanCursor(data);
  checkZlibHeader(data.byteLength, cursor.read() ?? 0, cursor.read() ?? 0);
  return cursor;
};

const trailerWord = (reader: BitReader | SpanBitReader): number => {
  if (reader.availableBits < 32) {
    return 0;
  }
  const high = reader.readBits(16);
  const low = reader.readBits(16);
  return bigEndianWord(high & 255, high >>> 8, low & 255, low >>> 8);
};

const inflateZlibSpans = (data: SegmentedStreamBytes | SourceStreamBytes, output: InflateOutput): InflatedZlibWithEnd => {
  const cursor = zlibSpans(data);
  const reader = new SpanBitReader(cursor);
  const decoded = decodeRawSpans(reader, output);
  reader.alignByte();
  return zlibResult(decoded.data, reader.bitPosition / 8 + 2, data.byteLength, trailerWord(reader));
};

/** Decodes a zlib stream into `output`, whose length after a failure is what was inflated before it, and tells where the stream ends. */
export const inflateZlibInto = (data: Uint8Array, output: InflateOutput, check: TreeCheck = 'oversubscribed'): InflatedZlibWithEnd => {
  checkZlibHeader(data.length, data[0] ?? 0, data[1] ?? 0);
  const decoded = decodeRaw(data.subarray(2), output, check);
  const offset = decoded.bytesConsumed + 2;
  const checksum = bigEndianWord(data[offset] ?? 0, data[offset + 1] ?? 0, data[offset + 2] ?? 0, data[offset + 3] ?? 0);
  return zlibResult(decoded.data, offset, data.length, checksum);
};

/** Decodes a PDF stream's zlib filter over its encoded arrays, reading data in a paged source a page at a time. */
export const inflateStreamInto = (data: StreamBytes, output: InflateOutput): InflatedZlibWithEnd =>
  isUint8Array(data) ? inflateZlibInto(data, output) : inflateZlibSpans(data, output);

/** Decodes a zlib stream and reports recoverable wrapper warnings. */
export const inflateZlib = (data: Uint8Array, options?: InflateZlibOptions): InflatedZlib => {
  const onOutput = options?.onOutput;
  // A budget without a limit, whose stop check is the caller's.
  const meter =
    onOutput === undefined
      ? undefined
      : new WorkBudget(Number.POSITIVE_INFINITY, 'max-output-bytes', 'inflated data', [
          () => {
            onOutput(output.length);
          },
        ]);
  const output = new InflateOutput(maxOutputBytes(options), meter, options?.memory);
  try {
    const { data: inflated, warnings } = inflateZlibInto(data, output);
    return { data: inflated, warnings };
  } finally {
    output.release();
  }
};

/** Decodes one compressed block into `output`, yielding each full chunk it holds after a symbol is decoded. */
export const decodeCompressedChunks = function* (
  reader: BitReader | SpanBitReader | (DeflateBits & { view?: never }),
  output: ChunkedInflateOutput,
  trees: readonly [Huffman, Huffman],
): Generator<Uint8Array<ArrayBuffer>> {
  for (;;) {
    if (reader.view !== undefined) {
      decodeRun(reader, output, trees);
    }
    if (decodeOne(reader, output, trees)) {
      return;
    }
    const chunk = output.take();
    if (chunk !== undefined) {
      yield chunk;
    }
  }
};

const checkChunkTrailer = (data: StreamBytes, reader: BitReader | SpanBitReader, checksum: number, warnings: Array<FlateWarning> | undefined): void => {
  const trailerOffset = reader.bitPosition / 8 + 2;
  const length = data.byteLength;
  // RFC 1950, 2.2: the four-byte Adler-32 trailer follows the deflate blocks.
  if (length - trailerOffset < 4) {
    warnings?.push({ code: 'truncated-trailer', offset: trailerOffset });
  } else {
    const expected = isUint8Array(data) ? new DataView(data.buffer, data.byteOffset + trailerOffset, 4).getUint32(0) : trailerWord(reader);
    if (checksum !== expected) {
      warnings?.push({ code: 'checksum-mismatch', offset: trailerOffset });
    }
    if (length > trailerOffset + 4) {
      warnings?.push({ code: 'trailing-data', offset: trailerOffset + 4 });
    }
  }
};

/** Where a stream's final block lies, in bits from the start of the deflate data, which follows the two-byte zlib header, and its type (RFC 1951, 3.2.3). */
export interface FinalBlock {
  /** The position of the block's BFINAL bit. */
  readonly header: number;
  /** BTYPE: 0 for stored, 1 for the fixed codes and 2 for dynamic codes. */
  readonly type: 0 | 1 | 2;
  /** The position just past the block's last bit, before the alignment to a byte that precedes the trailer. */
  readonly end: number;
}

/** Inflates a zlib stream in chunks of at most 64 KiB, refusing the dynamic trees `check` names, and returns where its final block lies; trailer warnings go to `warnings`. */
export const decodeChunks = function* (
  stream: StreamBytes,
  limit: number,
  check: TreeCheck,
  warnings?: Array<FlateWarning>,
  output: ChunkedInflateOutput = new ChunkedInflateOutput(limit),
): Generator<Uint8Array<ArrayBuffer>, FinalBlock, undefined> {
  // Data within one page of a source read in pages is read whole, as the view a segment gives; data across pages is read a page at a time.
  const data = isSourceStreamBytes(stream) && stream.spanCount === 1 ? stream.bytes() : stream;
  const input = isUint8Array(data) ? data : zlibSpans(data);
  let reader: BitReader | SpanBitReader;
  if (!isUint8Array(input)) {
    reader = new SpanBitReader(input);
  } else {
    checkZlibHeader(input.length, input[0] ?? 0, input[1] ?? 0);
    reader = new BitReader(input.subarray(2));
  }
  const checkInput = (): void => {
    if (isUint8Array(input)) {
      checkByteLength(input);
    } else {
      input.checkCurrentSpan();
    }
  };
  checkInput();
  // Only a warning consumer needs the checksum. Still read the trailer on every pass so span reads and errors stay the same.
  let checksum = 1;
  let last = 0;
  let header = 0;
  let type: FinalBlock['type'] = 0;
  while (last === 0) {
    header = reader.bitPosition;
    last = reader.readBits(1);
    const blockType = reader.readBits(2);
    if (blockType === 0) {
      type = 0;
      reader.alignByte();
      const length = reader.readBits(16);
      const complement = reader.readBits(16);
      if (((length ^ complement) & 0xff_ff) !== 0xff_ff) {
        throw new ParseError('invalid stored block length', Math.ceil(reader.bitPosition / 8), 'stream-data');
      }
      if ('readSpan' in reader) {
        copyStoredSpans(reader, output, length);
      } else {
        copyStored(reader, output, length);
      }
      let chunk = output.take();
      while (chunk !== undefined) {
        if (warnings !== undefined) {
          checksum = updateAdler32(checksum, chunk);
        }
        yield chunk;
        checkInput();
        chunk = output.take();
      }
    } else if (blockType === 1 || blockType === 2) {
      type = blockType;
      const trees = blockType === 1 ? fixedTrees() : dynamicTrees(reader, check);
      for (const chunk of decodeCompressedChunks(reader, output, trees)) {
        if (warnings !== undefined) {
          checksum = updateAdler32(checksum, chunk);
        }
        yield chunk;
        checkInput();
      }
    } else {
      throw new ParseError('reserved deflate block type', Math.ceil(reader.bitPosition / 8), 'stream-data');
    }
    output.endBlock();
  }
  const rest = output.finish();
  if (warnings !== undefined) {
    checksum = updateAdler32(checksum, rest);
  }
  if (rest.length > 0) {
    yield rest;
    checkInput();
  }
  const end = reader.bitPosition;
  reader.alignByte();
  checkChunkTrailer(data, reader, checksum, warnings);
  return { header, type, end };
};

const scanThenDecodeChunks = function* (data: StreamBytes, limit: number, options?: ChunkedInflateOptions): Generator<Uint8Array<ArrayBuffer>> {
  const warnings: Array<FlateWarning> = [];
  const scan = decodeChunks(data, limit, 'oversubscribed', options === undefined ? undefined : warnings);
  let complete = false;
  while (!complete) {
    complete = scan.next().done === true;
  }
  for (const warning of warnings) {
    options?.onWarning?.(warning);
  }
  yield* decodeChunks(data, limit, 'oversubscribed');
};

/** Inflates a zlib stream with a 32 KiB history window and at most one 64 KiB output chunk; maxOutputBytes is validated when called, before iteration starts. The input is copied by default; with copyInput: false it is borrowed until iteration ends. */
export const inflateChunks = (data: Uint8Array, options?: ChunkedInflateOptions): Generator<Uint8Array<ArrayBuffer>> => {
  const limit = maxOutputBytes(options);
  const input = borrowBytes(data);
  if (options?.copyInput === false) {
    return scanThenDecodeChunks(input, limit, options);
  }
  const copy = allocateBytes(input.length, 'the copy of the deflated data');
  copy.set(input);
  return scanThenDecodeChunks(copy, limit, options);
};

/** Inflates borrowed encoded stream data under the chunked output limit. */
export const inflateStreamChunks = (data: StreamBytes, options?: Omit<ChunkedInflateOptions, 'copyInput'>): Generator<Uint8Array<ArrayBuffer>> =>
  scanThenDecodeChunks(data, maxOutputBytes(options), options);

const decodeChunksOnce = function* (
  data: StreamBytes,
  limit: number,
  meter: WorkMeter | undefined,
  stops: Pick<WorkMeter, 'poll'> | undefined,
  onWarning: ((warning: FlateWarning) => void) | undefined,
): Generator<Uint8Array<ArrayBuffer>, void, undefined> {
  const warnings: Array<FlateWarning> | undefined = onWarning === undefined ? undefined : [];
  const output = new ChunkedInflateOutput(limit, stops);
  try {
    for (const chunk of decodeChunks(data, limit, 'oversubscribed', warnings, output)) {
      meter?.charge(chunk.byteLength);
      yield chunk;
    }
  } catch (error: unknown) {
    if (!(error instanceof ParseError)) {
      throw error;
    }
    // What was inflated before the damage, in the chunk not yet full, is yielded before the error is thrown.
    for (let chunk = output.take(); chunk !== undefined; chunk = output.take()) {
      meter?.charge(chunk.byteLength);
      yield chunk;
    }
    const rest = output.finish();
    if (rest.length > 0) {
      meter?.charge(rest.byteLength);
      yield rest;
    }
    throw error;
  }
  if (warnings !== undefined) {
    for (const warning of warnings) {
      onWarning?.(warning);
    }
  }
};

/**
 * Inflates borrowed encoded stream data in one pass, where `inflateStreamChunks` inflates it twice to report the trailer warnings before the first chunk.
 * Each chunk of at most 64 KiB is yielded as it is produced, and before a ParseError for damage is thrown every byte inflated before it is yielded, the chunk not yet full included, so that a caller reading rows gets each row the damage left whole; each chunk is charged to `meter` by its byteLength before it is yielded.
 * The trailer warnings (RFC 1950, 2.2) go to `onWarning` after the last chunk, and none is reported for a stream that throws.
 * At most `maxOutputBytes` bytes are yielded in total, and output past it throws ResourceLimitError with reason `max-output-bytes`, as `inflateStreamChunks` does; `maxOutputBytes` is validated when called, before iteration starts.
 */
export const inflateStreamChunksOnce = (
  data: StreamBytes,
  options: {
    readonly maxOutputBytes: number;
    readonly meter: WorkMeter | undefined;
    /** The meter whose stop checks run after every 256 deflate blocks; `meter` when absent. */
    readonly stops?: Pick<WorkMeter, 'poll'>;
    readonly onWarning?: (warning: FlateWarning) => void;
  },
): Generator<Uint8Array<ArrayBuffer>, void, undefined> =>
  decodeChunksOnce(data, maxOutputBytes(options), options.meter, options.stops ?? options.meter, options.onWarning);
