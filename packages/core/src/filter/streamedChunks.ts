import type { WorkMeter } from '../error/workBudget.ts';
import type { FlateWarning } from '../flate/inflate.ts';
import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { StreamBytes } from '../object/streamBytes.ts';
import type { LoadWarning } from '../parse/loadWarning.ts';
import type { StreamFilter } from './decodeStream.ts';
import type { PredictorParameters } from './predictor.ts';

import { allocateBytes } from '../error/allocation.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { truncatedInputError } from '../error/truncatedInput.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { updateAdler32 } from '../flate/adler32.ts';
import { ChunkedInflateOutput } from '../flate/chunkedInflateOutput.ts';
import { huffmanEntry } from '../flate/huffman.ts';
import { decodeCompressedChunks, dynamicTrees, fixedTrees, inflateStreamChunksOnce } from '../flate/inflate.ts';
import { HUFFMAN_SYMBOL_BITS, HUFFMAN_SYMBOL_MASK } from '../flate/tables.ts';
import { nameIs } from '../object/nameBytes.ts';
import { pdfName } from '../object/pdfObject.ts';
import { isSourceStreamBytes, streamSpans } from '../object/streamBytes.ts';
import { isWhitespace } from '../parse/characterClass.ts';

import { predictorRowBytes, undoPngBytes, undoTiffComponents, validatePredictor, wholeTiffComponents } from './predictor.ts';

type Deref = (value: PdfDirectObject | undefined) => PdfObject | undefined;

/** Where decoding counts the bytes it holds: `reserve` refuses bytes that do not fit before counting any of them, and `release` gives back bytes a reservation counted. */
export interface ChunkMemory {
  reserve(bytes: number): void;
  release(bytes: number): void;
}

/** What decoding a chain as a stream charges and reserves, and how its decode parameters are read. */
export interface StreamedChunksOptions {
  /** Charged the byte length of each chunk a stage yields, before it yields it; the caller charges the encoded bytes. */
  readonly meter: WorkMeter;
  /** Where each stage's working bytes and the rows a predictor keeps are reserved while the chunks are read; returning the generator releases them. */
  readonly memory: ChunkMemory;
  /** Follows an indirect reference in a filter's decode parameters, one step. */
  readonly deref: Deref;
  /** Receives the FlateDecode trailer warnings decodeStream reports, of each stage that has read all of its input, in chain order when the chunks end, are returned or throw. */
  readonly warn: (warning: LoadWarning) => void;
  /** Whether a stage that reaches its own end of data now reads the output of the filter before it on to its end, so that its warnings can be reported; asked when a stage ends and when the last one has. */
  readonly readOn: () => boolean;
  /** The longest row a FlateDecode or LZWDecode predictor may have, in bytes without a PNG row's tag; a predictor whose row is longer throws ResourceLimitError `predictor-row-bytes` before its stage reads any of its input. */
  readonly maxPredictorRowBytes: number;
}

const CHUNK = 65_536;
/** The most filters that decode a stream's data as a stream, so that the stages, which nest one in another, stay within any runtime's call stack. */
export const MAX_FILTER_STAGES = 32;
// What every decoding stage holds: the chunk it writes into and the full one the next stage is reading.
const STAGE_BYTES = 2 * CHUNK;
// FlateDecode: the 32 KiB window, and 128.25 KiB that covers the room for one longest match past the inflater's chunk (RFC 1951, 3.2.5) and a dynamic block's literal/length, distance and code-length tables (3.2.7) of at most 918, 662 and 128 four-byte entries.
const FLATE_BYTES = STAGE_BYTES + 32_768 + 2 * 65_536 + 256;
// LZWDecode: prefix codes and lengths of two bytes, appended and first bytes of one, for 4,096 entries, and an entry of at most 4,096 bytes.
const LZW_BYTES = STAGE_BYTES + 4096 * 6 + 4096;
// RunLengthDecode: one literal run.
const RUN_LENGTH_BYTES = STAGE_BYTES + 128;
const EMPTY = new Uint8Array();
// Ranges up to this long are copied byte by byte, so that a decoder writing one small unit at a time allocates no view for it.
const SHORT_RANGE = 32;

const copyRange = (target: Uint8Array, offset: number, source: Uint8Array, start: number, length: number): void => {
  if (length <= SHORT_RANGE) {
    for (let index = 0; index < length; index++) {
      target[offset + index] = source[start + index] ?? 0;
    }
  } else {
    target.set(source.subarray(start, start + length), offset);
  }
};

// Decoded bytes gathered into chunks of 64 KiB; a decoder yields the full ones as it goes, and the stage yields the last, partial one at the end or before an error.
class ChunkWriter {
  private chunk: Uint8Array = EMPTY;
  private used = 0;
  private readonly full: Array<Uint8Array> = [];

  get pending(): boolean {
    return this.full.length > 0;
  }

  push(byte: number): void {
    if (this.chunk === EMPTY) {
      this.chunk = new Uint8Array(CHUNK);
    }
    this.chunk[this.used++] = byte;
    if (this.used === CHUNK) {
      this.full.push(this.chunk);
      this.chunk = EMPTY;
      this.used = 0;
    }
  }

  /** Writes `bytes` from `start` to `end`. */
  write(bytes: Uint8Array, start = 0, end = bytes.length): void {
    let at = start;
    while (at < end) {
      if (this.chunk === EMPTY) {
        this.chunk = new Uint8Array(CHUNK);
      }
      const length = Math.min(end - at, CHUNK - this.used);
      copyRange(this.chunk, this.used, bytes, at, length);
      this.used += length;
      at += length;
      if (this.used === CHUNK) {
        this.full.push(this.chunk);
        this.chunk = EMPTY;
        this.used = 0;
      }
    }
  }

  *ready(): Generator<Uint8Array> {
    for (let chunk = this.full.shift(); chunk !== undefined; chunk = this.full.shift()) {
      yield chunk;
    }
  }

  *rest(): Generator<Uint8Array> {
    yield* this.ready();
    if (this.used > 0) {
      const last = this.chunk.subarray(0, this.used);
      this.chunk = EMPTY;
      this.used = 0;
      yield last;
    }
  }
}

// A stage's input, read byte by byte or in pieces from the chunks the stage before it yields, or from the stream's own data, counting the bytes read.
class ByteSource {
  private readonly chunks: Iterator<Uint8Array>;
  private chunk: Uint8Array = EMPTY;
  private at = 0;
  /** Whether the input is the stream's own data, which decodes nothing when it is read and is charged in full before any stage runs. */
  readonly ownData: boolean;
  /** Bytes of the input read so far, including those `drain` read. */
  consumed = 0;
  /** Whether a read has found the end of the input. */
  ended = false;

  constructor(chunks: Iterator<Uint8Array>, ownData: boolean) {
    this.chunks = chunks;
    this.ownData = ownData;
  }

  private refill(): boolean {
    for (;;) {
      const step = this.chunks.next();
      if (step.done === true) {
        this.ended = true;
        return false;
      }
      if (step.value.length > 0) {
        this.chunk = step.value;
        this.at = 0;
        return true;
      }
    }
  }

  byte(): number | undefined {
    if (this.at === this.chunk.length && !this.refill()) {
      return undefined;
    }
    this.consumed++;
    return this.chunk[this.at++];
  }

  /** Copies at most `count` bytes from the current chunk into `target` at `offset` and gives their number, 0 at the end of the input. */
  read(target: Uint8Array, offset: number, count: number): number {
    if (this.at === this.chunk.length && !this.refill()) {
      return 0;
    }
    const length = Math.min(count, this.chunk.length - this.at);
    copyRange(target, offset, this.chunk, this.at, length);
    this.at += length;
    this.consumed += length;
    return length;
  }

  /** At most `count` bytes from the current chunk, or none at the end of the input. */
  take(count: number): Uint8Array {
    if (this.at === this.chunk.length && !this.refill()) {
      return EMPTY;
    }
    const length = Math.min(count, this.chunk.length - this.at);
    const bytes = this.chunk.subarray(this.at, this.at + length);
    this.at += length;
    this.consumed += length;
    return bytes;
  }

  /** Reads the rest of the input, so that the stages before this one decode all of theirs, charging it and throwing their errors. */
  drain(): void {
    this.consumed += this.chunk.length - this.at;
    this.at = this.chunk.length;
    while (this.refill()) {
      this.consumed += this.chunk.length;
      this.at = this.chunk.length;
    }
  }

  close(): void {
    this.chunks.return?.();
  }
}

/** A stage that reached its own end of data before its input ended and outside a read-on, with the warnings it holds until that input is read on to its end and the place they are reported to. */
interface PendingEnd {
  readonly source: ByteSource;
  readonly warnings: ReadonlyArray<LoadWarning>;
  readonly reported: Array<LoadWarning>;
}

/** What a stage charges, reserves and reports to. */
interface StageContext {
  readonly meter: WorkMeter;
  readonly memory: ChunkMemory;
  readonly maxPredictorRowBytes: number;
  readonly readOn: () => boolean;
  /** The warnings each stage has reported, one array for each stage in chain order, since the stages are made in that order, so that they go to `warn` in chain order whichever stage reaches the end of its input first. */
  readonly reported: Array<Array<LoadWarning>>;
  /** The stages that ended before their input did, in the order they ended, which is chain order: once a stage has ended this way, no stage before it is read again until a read-on. */
  readonly pending: Array<PendingEnd>;
}

/**
 * One filter's decoding as a stage: each chunk the decoder yields, then what its writer still holds, charged to `meter` before it is yielded, with `reserved` bytes reserved against `memory` from the first chunk asked for until the stage ends or is returned.
 * A stage reads its input no further after its own error, as every reader that pulls a chain does, so that the error is the first failure in streaming order, after the bytes decoded before it; ISO 32000-1:2008, 7.4 does not say which failure of a chain is reported. The meter's or the memory's ResourceLimitError is thrown at once, without those bytes.
 * After its own end of data, a stage reports its warnings once its input has ended; an input the stage has not read to its end is read on only during a read-on, and otherwise kept pending with the warnings, unread, for the read-on after the last stage ends. The stream's own data, which decodes nothing and is charged in full before any stage runs, is read to its end after the stage ends or fails, as decodeStream reads it.
 */
const stageChunks = function* (
  source: ByteSource | undefined,
  context: StageContext,
  reserved: number,
  decode: (writer: ChunkWriter, warnings: Array<LoadWarning>) => Iterable<Uint8Array>,
  reported: Array<LoadWarning>,
): Generator<Uint8Array> {
  const { meter, memory } = context;
  memory.reserve(reserved);
  const writer = new ChunkWriter();
  const warnings: Array<LoadWarning> = [];
  let pending = false;
  try {
    for (const chunk of decode(writer, warnings)) {
      meter.charge(chunk.byteLength);
      yield chunk;
    }
    for (const chunk of writer.rest()) {
      meter.charge(chunk.byteLength);
      yield chunk;
    }
    if (source === undefined || source.ended || source.ownData || context.readOn()) {
      source?.drain();
      reported.push(...warnings);
    } else {
      context.pending.push({ source, warnings, reported });
      pending = true;
    }
  } catch (error: unknown) {
    if (error instanceof ResourceLimitError) {
      throw error;
    }
    // The bytes decoded before the failure.
    for (const chunk of writer.rest()) {
      meter.charge(chunk.byteLength);
      yield chunk;
    }
    if (source?.ownData === true) {
      source.drain();
    }
    throw error;
  } finally {
    if (!pending) {
      source?.close();
    }
    memory.release(reserved);
  }
};

const stage = (
  source: ByteSource | undefined,
  context: StageContext,
  reserved: number,
  decode: (writer: ChunkWriter, warnings: Array<LoadWarning>) => Iterable<Uint8Array>,
): Generator<Uint8Array> => {
  const reported: Array<LoadWarning> = [];
  context.reported.push(reported);
  return stageChunks(source, context, reserved, decode, reported);
};

// ISO 32000-1:2008, 7.4.2: white space is ignored, > is EOD, any other character that is not a hexadecimal digit is an error, and an odd final digit is followed by a 0.
const hexValue = (byte: number): number => {
  if (byte >= 0x30 && byte <= 0x39) {
    return byte - 0x30;
  }
  if (byte >= 0x41 && byte <= 0x46) {
    return byte - 0x37;
  }
  if (byte >= 0x61 && byte <= 0x66) {
    return byte - 0x57;
  }
  return -1;
};

const asciiHex = function* (source: ByteSource, writer: ChunkWriter): Generator<Uint8Array> {
  let high = -1;
  for (let byte = source.byte(); byte !== undefined && byte !== 0x3e; byte = source.byte()) {
    if (isWhitespace(byte)) {
      continue;
    }
    const value = hexValue(byte);
    if (value < 0) {
      throw new ParseError('ASCIIHexDecode data holds a character that is not a hexadecimal digit', source.consumed - 1, 'stream-data');
    }
    if (high < 0) {
      high = value;
    } else {
      writer.push(high * 16 + value);
      high = -1;
      if (writer.pending) {
        yield* writer.ready();
      }
    }
  }
  if (high >= 0) {
    writer.push(high * 16);
  }
};

// The first `count` bytes of a group's value, most significant first.
const GROUP_PLACES = [16_777_216, 65_536, 256, 1];
const writeGroup = (writer: ChunkWriter, value: number, count: number): void => {
  for (let index = 0; index < count; index++) {
    writer.push(Math.floor(value / (GROUP_PLACES[index] ?? 1)) % 256);
  }
};

// ISO 32000-1:2008, 7.4.3: ! through u carry base-85 digits, z stands for four zero bytes outside a group, ~ ends the data, white space is ignored, and no group, the padded final group included, exceeds 2^32 - 1.
const ascii85 = function* (source: ByteSource, writer: ChunkWriter): Generator<Uint8Array> {
  let value = 0;
  let digits = 0;
  let byte = source.byte();
  for (; byte !== undefined && byte !== 0x7e; byte = source.byte()) {
    if (isWhitespace(byte)) {
      continue;
    }
    if (byte === 0x7a) {
      if (digits !== 0) {
        throw new ParseError('ASCII85Decode data holds z inside a group', source.consumed - 1, 'stream-data');
      }
      writeGroup(writer, 0, 4);
    } else {
      if (byte < 0x21 || byte > 0x75) {
        throw new ParseError('ASCII85Decode data holds a character outside ! to u', source.consumed - 1, 'stream-data');
      }
      value = value * 85 + (byte - 0x21);
      digits++;
      if (digits === 5) {
        if (value > 0xff_ff_ff_ff) {
          throw new ParseError('an ASCII85Decode group exceeds 2^32 - 1', source.consumed - 1, 'stream-data');
        }
        writeGroup(writer, value, 4);
        value = 0;
        digits = 0;
      }
    }
    if (writer.pending) {
      yield* writer.ready();
    }
  }
  if (digits === 0) {
    return;
  }
  // A final group with no ~ after it is a group the data ends inside; one that ~ closes is the encoder's.
  const groupError = (message: string, offset: number): ParseError =>
    byte === undefined ? truncatedInputError(message, offset) : new ParseError(message, offset, 'stream-data');
  // decodeStream gives the length of the whole input as the offset of an error in the final group, which the stream's own data is read on for; after another filter, the offset is the length read up to the end of data.
  if (source.ownData) {
    source.drain();
  }
  if (byte === undefined) {
    // An open group above 2^32 - 1 even when completed with !, the lowest digit, is corrupt whatever follows it.
    let lowest = value;
    for (let index = digits; index < 5; index++) {
      lowest *= 85;
    }
    if (lowest > 0xff_ff_ff_ff) {
      throw new ParseError('the final ASCII85Decode group exceeds 2^32 - 1', source.consumed, 'stream-data');
    }
  }
  if (digits === 1) {
    throw groupError('the final ASCII85Decode group holds only one character', source.consumed);
  }
  // A final group of n + 1 characters stands for n bytes, padded with u, the highest digit.
  for (let index = digits; index < 5; index++) {
    value = value * 85 + 84;
  }
  if (value > 0xff_ff_ff_ff) {
    throw groupError('the final ASCII85Decode group exceeds 2^32 - 1', source.consumed);
  }
  writeGroup(writer, value, digits - 1);
};

// ISO 32000-1:2008, 7.4.5: a length byte of 0 to 127 copies the next length + 1 bytes, 129 to 255 repeats the next byte 257 - length times, and 128 is EOD; a literal run is written only once all of its bytes are present.
const runLength = function* (source: ByteSource, writer: ChunkWriter): Generator<Uint8Array> {
  const literal = new Uint8Array(128);
  for (;;) {
    const header = source.consumed;
    const length = source.byte();
    if (length === undefined || length === 128) {
      return;
    }
    if (length < 128) {
      let have = 0;
      while (have <= length) {
        const read = source.read(literal, have, length + 1 - have);
        if (read === 0) {
          throw truncatedInputError('RunLengthDecode data ends inside a literal run', header);
        }
        have += read;
      }
      writer.write(literal, 0, have);
    } else {
      const byte = source.byte();
      if (byte === undefined) {
        throw truncatedInputError('RunLengthDecode data ends inside a repeated run', header);
      }
      for (let count = 257 - length; count > 0; count--) {
        writer.push(byte);
      }
    }
    if (writer.pending) {
      yield* writer.ready();
    }
  }
};

const CLEAR = 256;
const EOD = 257;
const LZW_CODES = 4096;

/**
 * ISO 32000-1:2008, 7.4.4.2: codes of 9 to 12 bits, most significant bit first, 256 clears the table and 257 is EOD; with EarlyChange 1 (Table 8) the code length grows one code early.
 * Each table entry is the entry before it and one byte, so the table holds a prefix code, the appended byte, the first byte and the length of each of its 4,096 entries, and an entry is written backwards from them.
 */
const lzw = function* (source: ByteSource, writer: ChunkWriter, earlyChange: number): Generator<Uint8Array> {
  const early = earlyChange === 0 ? 0 : 1;
  const prefix = new Uint16Array(LZW_CODES);
  const suffix = new Uint8Array(LZW_CODES);
  const first = new Uint8Array(LZW_CODES);
  const lengths = new Uint16Array(LZW_CODES);
  for (let code = 0; code < 256; code++) {
    suffix[code] = code;
    first[code] = code;
    lengths[code] = 1;
  }
  const entry = new Uint8Array(LZW_CODES);
  let size = 258;
  let width = 9;
  let buffer = 0;
  let bits = 0;
  let previous = -1;
  for (let byte = source.byte(); byte !== undefined; byte = source.byte()) {
    buffer = buffer * 256 + byte;
    bits += 8;
    // The buffer holds fewer than 12 + 8 bits, so integer shifts read it exactly.
    while (bits >= width) {
      const code = buffer >>> (bits - width);
      bits -= width;
      buffer &= (1 << bits) - 1;
      if (code === EOD) {
        return;
      }
      if (code === CLEAR) {
        size = 258;
        width = 9;
        previous = -1;
        continue;
      }
      // A code one past the table is the one this step defines: the previous entry followed by its own first byte.
      if (code > size || (code === size && previous < 0)) {
        throw new ParseError('LZWDecode data holds a code that is not in the table', source.consumed - 1, 'stream-data');
      }
      if (previous >= 0 && size < LZW_CODES) {
        prefix[size] = previous;
        suffix[size] = first[code < size ? code : previous] ?? 0;
        first[size] = first[previous] ?? 0;
        lengths[size] = (lengths[previous] ?? 0) + 1;
        size++;
      }
      const length = lengths[code] ?? 0;
      let link = code;
      for (let at = length - 1; at >= 0; at--) {
        entry[at] = suffix[link] ?? 0;
        link = prefix[link] ?? 0;
      }
      writer.write(entry, 0, length);
      previous = code;
      if (size + early >= 1 << width && width < 12) {
        width++;
      }
      if (writer.pending) {
        yield* writer.ready();
      }
    }
  }
};

// RFC 1951, 3.1.1: bit fields packed from the least significant bit of each byte, read from a ByteSource; positions count from the start of the deflate data, after the two-byte zlib header, as decodeStream's offsets do.
class SourceBits {
  private readonly source: ByteSource;
  private readonly start: number;
  private buffer = 0;
  private count = 0;

  constructor(source: ByteSource, start: number) {
    this.source = source;
    this.start = start;
  }

  get bitPosition(): number {
    return (this.source.consumed - this.start) * 8 - this.count;
  }

  private fill(need: number): void {
    while (this.count < need) {
      const byte = this.source.byte();
      if (byte === undefined) {
        return;
      }
      this.buffer |= byte << this.count;
      this.count += 8;
    }
  }

  readBits(count: number): number {
    this.fill(count);
    if (this.count < count) {
      throw truncatedInputError('truncated deflate stream', Math.ceil(this.bitPosition / 8));
    }
    const value = this.buffer & ((1 << count) - 1);
    this.buffer >>>= count;
    this.count -= count;
    return value;
  }

  readCode(table: Uint32Array, rootBits: number, width: number): number {
    this.fill(width);
    const available = Math.min(width, this.count);
    const entry = huffmanEntry(table, rootBits, this.buffer & ((1 << available) - 1));
    const length = entry >>> HUFFMAN_SYMBOL_BITS;
    if (available === 0 || length === 0 || length > available) {
      // A code the data ends inside is truncated, one the table does not hold is invalid.
      throw available === 0 || length > available
        ? truncatedInputError('truncated Huffman code', Math.ceil(this.bitPosition / 8))
        : new ParseError('invalid Huffman code', Math.ceil(this.bitPosition / 8), 'stream-data');
    }
    this.buffer >>>= length;
    this.count -= length;
    return entry & HUFFMAN_SYMBOL_MASK;
  }

  alignByte(): void {
    const skip = this.count & 7;
    this.buffer >>>= skip;
    this.count -= skip;
  }

  /** The next whole byte after `alignByte`, from the bits already read or from the source; undefined at the end of the input. */
  byte(): number | undefined {
    if (this.count >= 8) {
      const value = this.buffer & 255;
      this.buffer >>>= 8;
      this.count -= 8;
      return value;
    }
    return this.source.byte();
  }
}

const FLATE_WARNINGS = {
  'trailing-data': 'flate-trailing-data',
  'truncated-trailer': 'flate-truncated-trailer',
  'checksum-mismatch': 'flate-checksum-mismatch',
} as const;

// The warning decodeStream reports for an inflater's trailer finding.
const flateWarning = ({ code, offset }: FlateWarning): LoadWarning => ({
  code: FLATE_WARNINGS[code],
  detail: `FlateDecode data: ${code} at byte ${String(offset)}`,
});

// RFC 1950, 2.2: the four-byte Adler-32 of the inflated data, most significant byte first, follows the deflate blocks; decodeStream warns about a missing or wrong one and about bytes after it, in that order.
const readTrailer = (reader: SourceBits, checksum: number, warnings: Array<LoadWarning>): void => {
  reader.alignByte();
  const offset = reader.bitPosition / 8 + 2;
  let expected = 0;
  for (let index = 0; index < 4; index++) {
    const byte = reader.byte();
    if (byte === undefined) {
      warnings.push(flateWarning({ code: 'truncated-trailer', offset }));
      return;
    }
    expected = expected * 256 + byte;
  }
  if (expected !== checksum) {
    warnings.push(flateWarning({ code: 'checksum-mismatch', offset }));
  }
  if (reader.byte() !== undefined) {
    warnings.push(flateWarning({ code: 'trailing-data', offset: offset + 4 }));
  }
};

// RFC 1950, 2.2 and RFC 1951, 3.2.3 to 3.2.7, for a FlateDecode stage that reads the chunks of the stage before it, with inflate.ts's block decoder and output; a failure yields what was inflated before it, as inflateStreamChunksOnce does.
const inflate = function* (source: ByteSource, warnings: Array<LoadWarning>, stops: Pick<WorkMeter, 'poll'>): Generator<Uint8Array> {
  const cmf = source.byte();
  const flg = source.byte();
  if (cmf === undefined || flg === undefined) {
    throw truncatedInputError('truncated zlib header', source.consumed);
  }
  if ((cmf & 15) !== 8 || cmf >>> 4 > 7 || (cmf * 256 + flg) % 31 !== 0) {
    throw new ParseError('invalid zlib header', 0, 'stream-data');
  }
  if ((flg & 0x20) !== 0) {
    throw new UnsupportedFeatureError('preset dictionaries are unsupported');
  }
  const reader = new SourceBits(source, 2);
  const output = new ChunkedInflateOutput(Number.MAX_SAFE_INTEGER, stops);
  let checksum = 1;
  try {
    let last = 0;
    while (last === 0) {
      last = reader.readBits(1);
      const blockType = reader.readBits(2);
      if (blockType === 0) {
        // RFC 1951, 3.2.4: a stored block is byte-aligned, and LEN is checked against its complement NLEN; the bytes present are kept before a missing one is reported.
        reader.alignByte();
        const length = reader.readBits(16);
        const complement = reader.readBits(16);
        if (((length ^ complement) & 0xff_ff) !== 0xff_ff) {
          throw new ParseError('invalid stored block length', Math.ceil(reader.bitPosition / 8), 'stream-data');
        }
        // The bit buffer is empty after NLEN: it holds at most 16 bits after aligning, and filling it reads no byte past the bits a read needs.
        let remaining = length;
        while (remaining > 0) {
          const bytes = source.take(Math.min(remaining, CHUNK));
          if (bytes.length === 0) {
            reader.readBits(8);
          }
          output.append(bytes);
          remaining -= bytes.length;
          for (let chunk = output.take(); chunk !== undefined; chunk = output.take()) {
            checksum = updateAdler32(checksum, chunk);
            yield chunk;
          }
        }
      } else if (blockType === 1 || blockType === 2) {
        for (const chunk of decodeCompressedChunks(reader, output, blockType === 1 ? fixedTrees() : dynamicTrees(reader, 'oversubscribed'))) {
          checksum = updateAdler32(checksum, chunk);
          yield chunk;
        }
      } else {
        throw new ParseError('reserved deflate block type', Math.ceil(reader.bitPosition / 8), 'stream-data');
      }
      output.endBlock();
    }
  } catch (error: unknown) {
    if (error instanceof ResourceLimitError) {
      throw error;
    }
    for (let chunk = output.take(); chunk !== undefined; chunk = output.take()) {
      yield chunk;
    }
    const rest = output.finish();
    if (rest.length > 0) {
      yield rest;
    }
    throw error;
  }
  const rest = output.finish();
  if (rest.length > 0) {
    checksum = updateAdler32(checksum, rest);
    yield rest;
  }
  readTrailer(reader, checksum, warnings);
};

const reserveRows = (memory: ChunkMemory, bytes: number): void => {
  if (!Number.isSafeInteger(bytes)) {
    throw new ResourceLimitError('max-render-bytes', 'The live render buffers exceed the render byte limit.');
  }
  memory.reserve(bytes);
};

// The smallest buffer a predictor row starts with; it doubles from there as bytes arrive, up to the whole row.
const FIRST_ROW_BYTES = 256;

// The most bytes a RowBuffer of `size` reserves at once while it grows to `size` by the rule of `hold`, the buffer it replaces included while it is copied.
const rowBufferPeak = (size: number): number => {
  let held = 0;
  let peak = 0;
  while (held < size) {
    const grown = Math.min(size, Math.max(held + 1, held * 2, FIRST_ROW_BYTES));
    peak = Math.max(peak, held + grown);
    held = grown;
  }
  return peak;
};

/** A row buffer that grows towards `size` only as far as the bytes read need, reserving against `memory` what it holds, the old buffer included while it is copied. */
class RowBuffer {
  bytes: Uint8Array = EMPTY;
  private readonly memory: ChunkMemory;
  private readonly size: number;

  constructor(memory: ChunkMemory, size: number) {
    this.memory = memory;
    this.size = size;
  }

  /** Grows the buffer to hold at least `length` bytes, which is at most `size`. */
  hold(length: number): void {
    if (length <= this.bytes.length) {
      return;
    }
    const grown = Math.min(this.size, Math.max(length, this.bytes.length * 2, FIRST_ROW_BYTES));
    reserveRows(this.memory, grown);
    const bytes = allocateBytes(grown, 'a predictor row');
    bytes.set(this.bytes);
    this.memory.release(this.bytes.length);
    this.bytes = bytes;
  }

  release(): void {
    this.memory.release(this.bytes.length);
    this.bytes = EMPTY;
  }
}

/**
 * ISO 32000-1:2008, 7.4.4.4: each PNG-predicted row begins with its algorithm tag, and the PNG filter types predict each byte from the byte one pixel to the left, the byte above and the byte above that one, all 0 outside the image.
 * Each byte is undone in place in the tagged row as it arrives, from the bytes before it and the row above, and written, so that the work done is proportional to the bytes read, however long the row; a partial last row is undone as far as it goes, as decodeStream's predictor does, and a tag is checked as soon as it arrives, even when no byte follows it.
 * The tagged row grows as its bytes arrive and the row above is kept from the end of the first whole row, so that a long row of which only part arrives holds only that part.
 */
const pngRows = function* (source: ByteSource, writer: ChunkWriter, parameters: PredictorParameters, memory: ChunkMemory): Generator<Uint8Array> {
  const size = predictorRowBytes(parameters);
  const bytesPerPixel = Math.max(1, Math.ceil((parameters.colors * parameters.bitsPerComponent) / 8));
  const taggedRow = new RowBuffer(memory, size + 1);
  const aboveRow = new RowBuffer(memory, size);
  try {
    let start = 0;
    // Undoes the bytes `from` to `to` after the tag, in place, given that those before `from` are undone.
    const undo = (from: number, to: number): void => {
      const tagged = taggedRow.bytes;
      const above = aboveRow.bytes;
      const tag = tagged[0] ?? 0;
      if (tag > 4) {
        throw new ParseError(`unknown PNG predictor tag ${String(tag)}`, start, 'stream-data');
      }
      // The row above is empty until the first whole row has been undone.
      undoPngBytes(tag, tagged, 1, tagged, 1, above.length > 0 ? above : undefined, 0, from, to, bytesPerPixel);
    };
    let filled = 0;
    let undone = 0;
    for (;;) {
      taggedRow.hold(filled + 1);
      const read = source.read(taggedRow.bytes, filled, taggedRow.bytes.length - filled);
      if (read === 0) {
        break;
      }
      filled += read;
      undo(undone, filled - 1);
      // The bytes undone are written a chunk at a time, so that a row longer than a chunk is not gathered twice.
      for (let at = 1 + undone; at < filled; at += CHUNK) {
        writer.write(taggedRow.bytes, at, Math.min(filled, at + CHUNK));
        if (writer.pending) {
          yield* writer.ready();
        }
      }
      undone = filled - 1;
      if (filled === size + 1) {
        aboveRow.hold(size);
        copyRange(aboveRow.bytes, 0, taggedRow.bytes, 1, size);
        start += size + 1;
        filled = 0;
        undone = 0;
      }
    }
  } finally {
    taggedRow.release();
    aboveRow.release();
  }
};

// ISO 32000-1:2008, 7.4.4.4, NOTE 1: TIFF Predictor 2 predicts each colour component from the same component of the sample to its left. Each component is undone as its last bit arrives and written, so that the work done is proportional to the bytes read, however long the row; a partial last row is undone as far as its whole components go, as decodeStream's predictor does, and the bytes of a row grow as they arrive.
const tiffRows = function* (source: ByteSource, writer: ChunkWriter, parameters: PredictorParameters, memory: ChunkMemory): Generator<Uint8Array> {
  const { colors, bitsPerComponent: bits } = parameters;
  const size = predictorRowBytes(parameters);
  const buffer = new RowBuffer(memory, size);
  try {
    let filled = 0;
    let undone = 0;
    let written = 0;
    for (;;) {
      buffer.hold(filled + 1);
      const row = buffer.bytes;
      const read = source.read(row, filled, row.length - filled);
      filled += read;
      const whole = wholeTiffComponents(parameters, filled);
      undoTiffComponents(row, colors, bits, undone, whole);
      undone = whole;
      // The bytes of the components undone, and at the end of a row or of the data every byte read, the bits after the last component included.
      const end = filled === size || read === 0 ? filled : Math.floor((whole * bits) / 8);
      for (let at = written; at < end; at += CHUNK) {
        writer.write(row, at, Math.min(end, at + CHUNK));
        if (writer.pending) {
          yield* writer.ready();
        }
      }
      written = end;
      if (read === 0) {
        return;
      }
      if (filled === size) {
        filled = 0;
        undone = 0;
        written = 0;
      }
    }
  } finally {
    buffer.release();
  }
};

// ISO 32000-1:2008, 7.4.4.4, Table 10: predictor 2 is TIFF and 10 or more PNG; decodeStream checks the parameters of any other predictor after decoding the filter's data, and the predictor's stage checks them before it reads any of that data, as a filter refused for its parameters reads none of its input.
const predicted = function* (source: ByteSource, writer: ChunkWriter, parameters: PredictorParameters, context: StageContext): Generator<Uint8Array> {
  validatePredictor(parameters);
  const size = predictorRowBytes(parameters);
  if (size > context.maxPredictorRowBytes) {
    throw new ResourceLimitError(
      'predictor-row-bytes',
      `A predictor row of ${String(size)} bytes is longer than the ${String(context.maxPredictorRowBytes)} bytes its rows may hold.`,
    );
  }
  yield* parameters.predictor === 2 ? tiffRows(source, writer, parameters, context.memory) : pngRows(source, writer, parameters, context.memory);
};

// The decode parameters each filter reads, in the order it reads them: ISO 32000-1:2008, 7.4.4.3, Table 8 for FlateDecode and LZWDecode, and 7.4.10, Table 14 for Crypt; decodeStream reads the same.
const PREDICTOR_KEYS = ['Predictor', 'Colors', 'BitsPerComponent', 'Columns'];
const DECODER_KEYS: ReadonlyMap<string, ReadonlyArray<string>> = new Map([
  ['FlateDecode', PREDICTOR_KEYS],
  ['LZWDecode', ['EarlyChange', ...PREDICTOR_KEYS]],
  ['ASCIIHexDecode', []],
  ['ASCII85Decode', []],
  ['RunLengthDecode', []],
  ['Crypt', ['Name']],
]);

type DecoderValues = ReadonlyMap<string, PdfObject | undefined>;

interface PlannedFilter {
  readonly name: string;
  readonly values: DecoderValues;
}

// ISO 32000-1:2008, 7.4.10, Table 14: Name defaults to Identity, and 7.6.5, Table 26: Identity passes the data through unchanged; 7.3.9: a null value is the same as omitting the entry.
const cryptFilter = (name: PdfObject | undefined): 'identity' | 'other' | 'not-a-name' => {
  if (name === undefined || name.kind === 'null') {
    return 'identity';
  }
  if (name.kind !== 'name') {
    return 'not-a-name';
  }
  return nameIs(name.bytes, 'Identity') ? 'identity' : 'other';
};

const integerOrAbsent = (value: PdfObject | undefined): boolean => value === undefined || value.kind === 'null' || value.kind === 'integer';

/**
 * Reads through `deref`, in chain order and before any filter runs, the decode parameters each filter reads, stopping after the first filter decodeStream refuses: a Crypt filter after the first (ISO 32000-1:2008, 7.4.10), an unknown filter, a decode parameter that is not an integer, or a Crypt filter that needs decryption.
 */
const planFilters = (filters: ReadonlyArray<StreamFilter>, deref: Deref): ReadonlyArray<PlannedFilter | ParseError> => {
  const planned: Array<PlannedFilter | ParseError> = [];
  for (const [index, { name, parameters }] of filters.entries()) {
    if (name === 'Crypt' && index !== 0) {
      planned.push(new ParseError('the Crypt filter is not the first filter', 0, 'stream-filter'));
      break;
    }
    const keys = DECODER_KEYS.get(name);
    const values: DecoderValues = new Map((keys ?? []).map(key => [key, deref(parameters?.get(pdfName(key).bytes))]));
    planned.push({ name, values });
    const refused = name === 'Crypt' ? cryptFilter(values.get('Name')) !== 'identity' : [...values.values()].some(value => !integerOrAbsent(value));
    if (keys === undefined || refused) {
      break;
    }
  }
  return planned;
};

const integerParameter = (values: DecoderValues, key: string, fallback: number): number => {
  const value = values.get(key);
  if (!integerOrAbsent(value)) {
    throw new ParseError(`the decode parameter ${key} is not an integer`, 0, 'stream-filter');
  }
  return value?.kind === 'integer' ? value.value : fallback;
};

// ISO 32000-1:2008, 7.4.4.3, Table 8: Predictor defaults to 1, Colors to 1, BitsPerComponent to 8 and Columns to 1.
const predictorParameters = (values: DecoderValues): PredictorParameters => ({
  predictor: integerParameter(values, 'Predictor', 1),
  colors: integerParameter(values, 'Colors', 1),
  bitsPerComponent: integerParameter(values, 'BitsPerComponent', 8),
  columns: integerParameter(values, 'Columns', 1),
});

const cryptError = (values: DecoderValues): Error | undefined => {
  const filter = cryptFilter(values.get('Name'));
  if (filter === 'not-a-name') {
    return new ParseError('the Crypt filter Name is not a name', 0, 'stream-filter');
  }
  // Every other crypt filter needs the document's security handler.
  return filter === 'other' ? new UnsupportedFeatureError('the Crypt filter needs decryption, which pdfwright does not perform', 'crypt-filter') : undefined;
};

/** A stream's encoded data given as chunks that are made as they are read, whose maker charges them, rather than as data that is held. */
export interface GeneratedData {
  readonly chunks: Generator<Uint8Array>;
}

/** The input of the next stage: the stream's encoded data, or the chunks the stage before it yields. */
type StageInput = { readonly kind: 'raw'; readonly data: StreamBytes } | { readonly kind: 'chunks'; readonly chunks: Generator<Uint8Array> };

// The stream's own data, a span at a time; data still in a source read in pages is read a page at a time as the next stage asks for it.
const rawChunks = function* (data: StreamBytes): Generator<Uint8Array> {
  if (isSourceStreamBytes(data)) {
    for (let index = 0; index < data.spanCount; index++) {
      yield data.span(index);
    }
    return;
  }
  for (const span of streamSpans(data)) {
    if (span.length > 0) {
      yield span;
    }
  }
};

const sourceOf = (input: StageInput): ByteSource => (input.kind === 'raw' ? new ByteSource(rawChunks(input.data), true) : new ByteSource(input.chunks, false));

// A stage that throws `error` before reading its input.
const refused = (input: StageInput, error: Error, context: StageContext): StageInput => {
  const source = sourceOf(input);
  return {
    kind: 'chunks',
    chunks: stage(source, context, 0, function* (): Generator<Uint8Array> {
      yield* [];
      throw error;
    }),
  };
};

interface LzwFlateSettings {
  readonly earlyChange: number;
  readonly parameters: PredictorParameters;
}

/** A FlateDecode or LZWDecode filter's EarlyChange and predictor, read in decodeStream's order, which checks a PNG predictor's parameters before decoding the filter's data and any other predictor's after. */
const lzwFlateSettings = (step: PlannedFilter): LzwFlateSettings => {
  const earlyChange = step.name === 'LZWDecode' ? integerParameter(step.values, 'EarlyChange', 1) : 1;
  const parameters = predictorParameters(step.values);
  if (parameters.predictor >= 10) {
    validatePredictor(parameters);
  }
  return { earlyChange, parameters };
};

// The stream's own data inflated by inflate.ts, which reports the trailer findings once the last chunk is yielded.
const rawInflate = function* (data: StreamBytes, step: PlannedFilter, warnings: Array<LoadWarning>, stops: Pick<WorkMeter, 'poll'>): Generator<Uint8Array> {
  lzwFlateSettings(step);
  // The stage charges each chunk, so the inflate only runs the meter's stop checks.
  yield* inflateStreamChunksOnce(data, {
    maxOutputBytes: Number.MAX_SAFE_INTEGER,
    meter: undefined,
    stops,
    onWarning: warning => {
      warnings.push(flateWarning(warning));
    },
  });
};

const decoderStage = (step: PlannedFilter, input: StageInput, context: StageContext): StageInput => {
  const chunks = (reserved: number, decode: (source: ByteSource, writer: ChunkWriter, warnings: Array<LoadWarning>) => Iterable<Uint8Array>): StageInput => {
    const source = sourceOf(input);
    return { kind: 'chunks', chunks: stage(source, context, reserved, (writer, warnings) => decode(source, writer, warnings)) };
  };
  switch (step.name) {
    case 'ASCIIHexDecode': {
      return chunks(STAGE_BYTES, asciiHex);
    }
    case 'ASCII85Decode': {
      return chunks(STAGE_BYTES, ascii85);
    }
    case 'RunLengthDecode': {
      return chunks(RUN_LENGTH_BYTES, runLength);
    }
    case 'FlateDecode':
    case 'LZWDecode': {
      // A parameter error is thrown by the stage before it reads its input.
      const decoded: StageInput =
        step.name === 'LZWDecode'
          ? chunks(LZW_BYTES, function* (source, writer): Generator<Uint8Array> {
              yield* lzw(source, writer, lzwFlateSettings(step).earlyChange);
            })
          : input.kind === 'raw'
            ? { kind: 'chunks', chunks: stage(undefined, context, FLATE_BYTES, (_writer, warnings) => rawInflate(input.data, step, warnings, context.meter)) }
            : chunks(FLATE_BYTES, function* (source, _writer, warnings): Generator<Uint8Array> {
                lzwFlateSettings(step);
                yield* inflate(source, warnings, context.meter);
              });
      const predictor = step.values.get('Predictor');
      if (predictor?.kind !== 'integer' || predictor.value === 1) {
        // Without an integer Predictor, the decoding stage throws before it yields anything.
        return decoded;
      }
      const source = sourceOf(decoded);
      return {
        kind: 'chunks',
        chunks: stage(source, context, STAGE_BYTES, writer => predicted(source, writer, lzwFlateSettings(step).parameters, context)),
      };
    }
    default: {
      return refused(input, new UnsupportedFeatureError(`the ${step.name} filter is not supported for decoding`, 'stream-filter'), context);
    }
  }
};

// The filters streamedChunks decodes.
const CHUNKED_FILTERS: ReadonlySet<string> = new Set(['FlateDecode', 'LZWDecode', 'ASCIIHexDecode', 'ASCII85Decode', 'RunLengthDecode', 'Crypt']);

/** The first filter of the chain `names` that keeps its data from being read as rows: one streamedChunks does not decode, or DCTDecode anywhere but last, where the JPEG decoder reads what the filters before it give; undefined when there is none. Of the filters that decode only to images (ISO 32000-1:2008, 7.4.1, Table 6), DCTDecode alone is read, and JPXDecode, JBIG2Decode and CCITTFaxDecode are named. */
export const undecodableFilter = (names: ReadonlyArray<string>): string | undefined =>
  names.find((name, index) => !CHUNKED_FILTERS.has(name) && !(name === 'DCTDecode' && index === names.length - 1));

// The chain planned as streamedChunks decodes it, refused with ResourceLimitError `render-filter-stages` when more than MAX_FILTER_STAGES of its filters decode.
const plannedChain = (filters: ReadonlyArray<StreamFilter>, deref: Deref): ReadonlyArray<PlannedFilter | ParseError> => {
  const planned = planFilters(filters, deref);
  if (planned.filter(step => step instanceof ParseError || step.name !== 'Crypt').length > MAX_FILTER_STAGES) {
    throw new ResourceLimitError('render-filter-stages', `A stream decoded as chunks passes through more than ${String(MAX_FILTER_STAGES)} filters.`);
  }
  return planned;
};

/**
 * Throws, before any data is read, each refusal streamedChunks throws for the chain's decode parameters when the refused filter's stage first runs, before it reads its input, reading them through `deref` as streamedChunks reads them, in chain order: ResourceLimitError `render-filter-stages`; ParseError `stream-filter` for a Crypt filter after the first, a Crypt Name that is not a name, or a decode parameter that is not an integer or that ISO 32000-1:2008, 7.4.4.3, Table 8 does not allow for a predictor; UnsupportedFeatureError `crypt-filter` for a Crypt filter that needs decryption, and `stream-filter` for a predictor Table 10 does not define. A filter streamedChunks does not decode is the caller's to refuse.
 * Returns the parameters of each FlateDecode and LZWDecode predictor streamedChunks undoes, those whose Predictor is not 1, with Table 8's defaults applied.
 */
export const checkedPredictors = (filters: ReadonlyArray<StreamFilter>, deref: Deref): ReadonlyArray<PredictorParameters> => {
  const predictors: Array<PredictorParameters> = [];
  for (const step of plannedChain(filters, deref)) {
    if (step instanceof ParseError) {
      throw step;
    }
    if (step.name === 'Crypt') {
      const error = cryptError(step.values);
      if (error !== undefined) {
        throw error;
      }
    } else if (step.name === 'FlateDecode' || step.name === 'LZWDecode') {
      const { parameters } = lzwFlateSettings(step);
      if (parameters.predictor !== 1) {
        validatePredictor(parameters);
        predictors.push(parameters);
      }
    }
  }
  return predictors;
};

/**
 * The most bytes the stages of `filters` reserve against `memory` at once, given the `predictors` checkedPredictors returned for them, so that a caller can bound what a read will hold before it reads anything: each filter's stage at what it reserves, below, the identity Crypt filter and the stream's own data none, and each predictor a stage and the most its rows reserve at once, a PNG predictor's tagged row and the row above, and TIFF Predictor 2's one row, each with the buffer it replaces while it grows.
 */
export const chainHeldBytes = (filters: ReadonlyArray<StreamFilter>, predictors: ReadonlyArray<PredictorParameters>): number => {
  let bytes = 0;
  for (const { name } of filters) {
    bytes +=
      name === 'FlateDecode'
        ? FLATE_BYTES
        : name === 'LZWDecode'
          ? LZW_BYTES
          : name === 'RunLengthDecode'
            ? RUN_LENGTH_BYTES
            : name === 'ASCIIHexDecode' || name === 'ASCII85Decode'
              ? STAGE_BYTES
              : 0;
  }
  for (const parameters of predictors) {
    const size = predictorRowBytes(parameters);
    // ISO 32000-1:2008, 7.4.4.4: a PNG predictor keeps the row above beside the tagged row it undoes; the tagged row is at its whole size + 1 bytes when the row above is first reserved, and no point of its growth before that holds more, since each step holds less than twice what it grows to.
    bytes += STAGE_BYTES + (parameters.predictor >= 10 ? 2 * size + 1 : rowBufferPeak(size));
  }
  return bytes;
};

/**
 * Decodes a stream's data through its filters as a sequence of chunks, stage by stage, each stage reading the chunks of the one before it as they are read: the concatenated chunks are the bytes decodeStream gives for the same stream, and with no limit on their total, since the caller reads rows and keeps none.
 * The filters are FlateDecode, LZWDecode with EarlyChange (ISO 32000-1:2008, 7.4.4), each with its own predictor (7.4.4.4, Table 8), RunLengthDecode (7.4.5), ASCIIHexDecode (7.4.2), ASCII85Decode (7.4.3) and the identity Crypt filter (7.4.10); their decode parameters are read through `deref` as decodeStream reads them, before any filter runs. Any other filter, DCTDecode, JPXDecode, JBIG2Decode and CCITTFaxDecode included, throws UnsupportedFeatureError `stream-filter`, and a Crypt filter that needs decryption UnsupportedFeatureError `crypt-filter`.
 * A chain of more than MAX_FILTER_STAGES filters that decode throws ResourceLimitError `render-filter-stages` before anything is read, where decodeStream decodes it.
 * Each stage reserves against `memory`, from the first chunk asked for until the generator ends or is returned, the bytes it holds:
 * - every stage, its 64 KiB output chunk and the full one the next stage is reading, 128 KiB;
 * - FlateDecode, whose inflater's chunk is the stage's output chunk, besides them its 32 KiB window and a further 128.25 KiB, which covers room for one 258-byte match past the chunk and a dynamic block's Huffman tables of at most 6.7 KiB, 288.25 KiB in all;
 * - LZWDecode, its table of 4,096 entries in typed arrays (24 KiB) and a 4 KiB entry, 156 KiB in all;
 * - RunLengthDecode, one literal run of at most 128 bytes; ASCIIHexDecode and ASCII85Decode hold no more than a digit or a group;
 * - a predictor, a stage of its own, also the rows it keeps: a PNG predictor's tagged row of rowBytes + 1 and, from the end of the first whole row, the row above, of rowBytes, and TIFF Predictor 2 one row, where rowBytes comes from the predictor's Colors, BitsPerComponent and Columns; a row grows from 256 bytes, doubling as its bytes arrive, so a long row of which only part arrives holds at most twice that part.
 * A reservation that does not fit throws ResourceLimitError `max-render-bytes`, so a chain can hold at most 32 × (288.25 + 128) KiB, 13 MiB, and its rows.
 * With no filter that decodes, the chunks are the spans of `data` itself and nothing is charged, where decodeStream charges a copy that joins segmented data. Each chunk a stage yields, a predictor's included, is charged to `meter` after it is decoded and before it is yielded, so that a stream read to its end is charged what decodeStream charges less the encoded length.
 * Damaged data yields every byte each stage decoded before the damage and then throws the first failure in streaming order: a stage that fails or ends reads the output of the filter before it no further, as every reader that pulls a chain does, so a later filter that fails or ends before it has read an earlier filter's damage throws its own error, or none, where decodeStream, which decodes each filter whole before the next, throws the earlier filter's; ISO 32000-1:2008, 7.4 does not say which failure of a chain is reported. A filter refused for its parameters reads none of its input. The exceptions are FlateDecode, which reads one byte past its Adler-32 to detect data after it (RFC 1950, 2.2), and the stream's own data, which the first filter reads to its end after it ends or fails, since reading it decodes nothing and it is charged in full, so that a single filter without a predictor throws the error decodeStream throws, an ASCII85Decode final group's error at the length of the whole input included. Not decoding the rest of a highly compressed input once a filter after it has failed or ended keeps a small damaged stream from costing what its filters could output (CWE-409; OWASP Denial of Service Cheat Sheet), so a damaged stream is charged what its stages decoded up to the failure. A ResourceLimitError of the meter or of `memory` is thrown at once, without the bytes a stage holds and has not yielded.
 * Data given as GeneratedData is read as the output of a filter before the first is: no further than the first filter reads, and never on to its end after that filter ends or fails.
 * The FlateDecode trailer warnings go to `warn`, in chain order as decodeStream reports them, when the generator ends, is returned or throws, for each stage that has read the rest of its input by then: its input has ended, is the stream's own data, or was read on. A stage that ends while `readOn` gives true reads the output of the filter before it on to its end, charging what that decodes and throwing its errors; one that ends while it gives false keeps its input unread, and once the last stage has ended, if `readOn` then gives true, the inputs kept are read on in turn, from the stage nearest the last filter toward the first. A stage whose input is never read on reports no warnings.
 */
export const streamedChunks = function* (
  data: StreamBytes | GeneratedData,
  filters: ReadonlyArray<StreamFilter>,
  options: StreamedChunksOptions,
): Generator<Uint8Array> {
  const planned = plannedChain(filters, options.deref);
  const context: StageContext = {
    meter: options.meter,
    memory: options.memory,
    maxPredictorRowBytes: options.maxPredictorRowBytes,
    readOn: options.readOn,
    pending: [],
    reported: [],
  };
  let input: StageInput = 'chunks' in data ? { kind: 'chunks', chunks: data.chunks } : { kind: 'raw', data };
  for (const step of planned) {
    if (step instanceof ParseError) {
      input = refused(input, step, context);
      break;
    }
    if (step.name === 'Crypt') {
      const error = cryptError(step.values);
      if (error !== undefined) {
        input = refused(input, error, context);
        break;
      }
      continue;
    }
    input = decoderStage(step, input, context);
  }
  try {
    yield* input.kind === 'raw' ? rawChunks(input.data) : input.chunks;
    // A read-on reads the inputs of the stages that ended before them, the one nearest the last filter first, and reports each stage's warnings once its input has ended.
    if (options.readOn()) {
      for (let pending = context.pending.at(-1); pending !== undefined; pending = context.pending.at(-1)) {
        pending.source.drain();
        context.pending.pop();
        pending.reported.push(...pending.warnings);
      }
    }
  } finally {
    for (const { source } of context.pending) {
      source.close();
    }
    for (const warning of context.reported.flat()) {
      options.warn(warning);
    }
  }
};
