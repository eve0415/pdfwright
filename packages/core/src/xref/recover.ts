import type { WorkBudget } from '../error/workBudget.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfObject } from '../object/pdfObject.ts';
import type { ParsedIndirectObject } from '../parse/indirectObject.ts';
import type { LexContext } from '../parse/lexer.ts';
import type { LoadWarning } from '../parse/loadWarning.ts';
import type { DecodedObjectStream, ObjectStreamContext } from './objectStream.ts';
import type { XrefEntry } from './xrefSection.ts';

import { currentMeter } from '../document/operation.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { deepEqual } from '../object/deepEqual.ts';
import { pdfName } from '../object/pdfObject.ts';
import { valueDigest } from '../object/valueDigest.ts';
import { ByteSource } from '../parse/byteSource.ts';
import { isRegular, isWhitespace } from '../parse/characterClass.ts';
import { parseIndirectObject } from '../parse/indirectObject.ts';
import { Lexer } from '../parse/lexer.ts';
import { VALUE_WEIGHT, chargeLexer, fileValueLimit, parseObject } from '../parse/parseObject.ts';

import { refuseEncryption } from './encryption.ts';
import { ObjectIndex } from './objectIndex.ts';
import { decodeObjectStream, parseMember } from './objectStream.ts';
import { MAX_GENERATION, MAX_OBJECT_NUMBER } from './xrefSection.ts';

export interface Reconstruction {
  readonly index: ObjectIndex;
  /** Trailer dictionaries and cross-reference stream dictionaries, in file order. */
  readonly trailers: ReadonlyArray<PdfDictionaryEntries>;
  /** Top-level objects that are dictionaries with Type Catalog and a Pages entry, in file order. */
  readonly catalogs: ReadonlyArray<number>;
  /** Object numbers with differing readable copies, or with both readable and unreadable copies. */
  readonly ambiguous: ReadonlyArray<number>;
  /** Object numbers whose only copies cannot be parsed or decoded; they resolve to null. */
  readonly unreadable: ReadonlyArray<number>;
  readonly objects: number;
  readonly objectStreams: number;
}

/** Limits of a reconstruction: those of reading object streams, and the readable copies of objects it may find. */
export interface RecoveryContext extends ObjectStreamContext {
  /** Most readable copies of objects, top-level objects and object-stream members alike, that one reconstruction records. */
  readonly maxRecoveredObjects: number;
}

// The shortest readable copy of an object, `1 0 obj()` with no endobj, takes 9 bytes of the file.
const SHORTEST_COPY = 9;

/** The default of `maxRecoveredObjects` for a file of `sourceLength` bytes: 1,000,000 or one copy per 9 bytes of the file, whichever is larger, so that top-level objects alone never reach it. */
export const defaultMaxRecoveredObjects = (sourceLength: number): number => Math.max(1_000_000, Math.floor(sourceLength / SHORTEST_COPY));

// The carrier of a copy that is a top-level object rather than an object-stream member.
const TOP_LEVEL = -1;

/** One readable copy of an object, as `CopyTable` records it. */
interface Copy {
  readonly objectNumber: number;
  /** A top-level copy's generation, or a member's index in its object stream. */
  readonly generation: number;
  /** A top-level copy's header offset, or the object number of a member's object stream. */
  readonly location: number;
  /** TOP_LEVEL, or the index in `Scanner.objectStreams` of a member's object stream. */
  readonly carrier: number;
  /** The span of the value: in the file for a top-level copy, in the decoded stream for a member. Members that share a span hold one value. */
  readonly start: number;
  readonly end: number;
  readonly digest: number;
}

const INITIAL_CAPACITY = 1024;

const grown = <T extends Uint32Array | Int32Array | Float64Array>(column: T, empty: T): T => {
  empty.set(column);
  return empty;
};

// Object numbers are sorted 16 bits at a time.
const RADIX_BITS = 16;
const RADIX = 1 << RADIX_BITS;

/**
 * The readable copies of objects that a scan found, one row each in the order found.
 * A row keeps the digest of the copy's value and where its span is, never the value or the decoded stream it was read from, in columns of 40 bytes a row.
 */
class CopyTable {
  count = 0;
  private capacity = INITIAL_CAPACITY;
  private objectNumbers = new Uint32Array(INITIAL_CAPACITY);
  private generations = new Uint32Array(INITIAL_CAPACITY);
  private locations = new Float64Array(INITIAL_CAPACITY);
  private carriers = new Int32Array(INITIAL_CAPACITY);
  private starts = new Float64Array(INITIAL_CAPACITY);
  private ends = new Float64Array(INITIAL_CAPACITY);
  private digests = new Uint32Array(INITIAL_CAPACITY);

  add(copy: Copy): void {
    if (this.count === this.capacity) {
      this.grow();
    }
    const row = this.count++;
    this.objectNumbers[row] = copy.objectNumber;
    this.generations[row] = copy.generation;
    this.locations[row] = copy.location;
    this.carriers[row] = copy.carrier;
    this.starts[row] = copy.start;
    this.ends[row] = copy.end;
    this.digests[row] = copy.digest;
  }

  private grow(): void {
    this.capacity *= 2;
    this.objectNumbers = grown(this.objectNumbers, new Uint32Array(this.capacity));
    this.generations = grown(this.generations, new Uint32Array(this.capacity));
    this.locations = grown(this.locations, new Float64Array(this.capacity));
    this.carriers = grown(this.carriers, new Int32Array(this.capacity));
    this.starts = grown(this.starts, new Float64Array(this.capacity));
    this.ends = grown(this.ends, new Float64Array(this.capacity));
    this.digests = grown(this.digests, new Uint32Array(this.capacity));
  }

  /** Every row, in order of object number and, within one object, in the order found: a stable radix sort of the object numbers, which fit in 32 bits, linear in the rows. */
  byObject(): Int32Array {
    let order = Int32Array.from({ length: this.count }, (_, row) => row);
    let sorted = new Int32Array(this.count);
    for (let shift = 0; shift < 32; shift += RADIX_BITS) {
      const starts = new Uint32Array(RADIX + 1);
      for (const row of order) {
        const next = (((this.objectNumbers[row] ?? 0) >>> shift) & (RADIX - 1)) + 1;
        starts[next] = (starts[next] ?? 0) + 1;
      }
      for (let bucket = 0; bucket < RADIX; bucket++) {
        starts[bucket + 1] = (starts[bucket + 1] ?? 0) + (starts[bucket] ?? 0);
      }
      for (const row of order) {
        const bucket = ((this.objectNumbers[row] ?? 0) >>> shift) & (RADIX - 1);
        sorted[starts[bucket] ?? 0] = row;
        starts[bucket] = (starts[bucket] ?? 0) + 1;
      }
      [order, sorted] = [sorted, order];
    }
    return order;
  }

  objectNumber(row: number): number {
    return this.objectNumbers[row] ?? 0;
  }

  carrier(row: number): number {
    return this.carriers[row] ?? TOP_LEVEL;
  }

  start(row: number): number {
    return this.starts[row] ?? 0;
  }

  get(row: number): Copy {
    return {
      objectNumber: this.objectNumber(row),
      generation: this.generations[row] ?? 0,
      location: this.locations[row] ?? 0,
      carrier: this.carrier(row),
      start: this.start(row),
      end: this.ends[row] ?? 0,
      digest: this.digests[row] ?? 0,
    };
  }
}

const OBJ = [0x6f, 0x62, 0x6a];
const TRAILER = [0x74, 0x72, 0x61, 0x69, 0x6c, 0x65, 0x72];
const TYPE = pdfName('Type').bytes;
const PAGES = pdfName('Pages').bytes;

// A context per use, so that interned names do not outlive it.
const quiet = (maxTokenBytes: number): LexContext => ({
  maxTokenBytes,
  warn: (): void => {
    // The scan only locates objects, and a replay reads again what the scan read; objects are parsed again, with warnings, when used.
  },
  names: new Map(),
});

const typeName = (value: PdfObject): string => {
  let entries: PdfDictionaryEntries | undefined;
  if (value.kind === 'dictionary') {
    ({ entries } = value);
  } else if (value.kind === 'stream') {
    entries = value.dictionary;
  }
  const type = entries?.get(TYPE);
  if (type?.kind !== 'name') {
    return '';
  }
  let text = '';
  for (const byte of type.bytes) {
    text += String.fromCodePoint(byte);
  }
  return text;
};

const matchesAt = (bytes: Uint8Array, position: number, pattern: ReadonlyArray<number>): boolean =>
  pattern.every((byte, index) => bytes[position + index] === byte);

const indexOfPattern = (bytes: Uint8Array, pattern: ReadonlyArray<number>, from: number): number => {
  for (let position = bytes.indexOf(pattern[0] ?? 0, from); position >= 0; position = bytes.indexOf(pattern[0] ?? 0, position + 1)) {
    if (matchesAt(bytes, position, pattern)) {
      return position;
    }
  }
  return -1;
};

const ENDSTREAM = [0x65, 0x6e, 0x64, 0x73, 0x74, 0x72, 0x65, 0x61, 0x6d];
const ENDOBJ = [0x65, 0x6e, 0x64, 0x6f, 0x62, 0x6a];

interface IndexedEndstream {
  readonly position: number;
  readonly recovered: number;
}

const indexEndstreams = (source: ByteSource, bytes: Uint8Array): Array<IndexedEndstream> => {
  const positions = source.indexesOf(ENDSTREAM);
  // Check following white space once too: many damaged streams can share the same candidate.
  const preferred = positions.map(position => {
    let after = position + ENDSTREAM.length;
    while (isWhitespace(bytes[after] ?? -1)) {
      after++;
    }
    return matchesAt(bytes, after, ENDOBJ);
  });
  return positions.map((position, index) => ({
    position,
    recovered: preferred[index] === false && preferred[index + 1] === true ? (positions[index + 1] ?? position) : position,
  }));
};

const isBoundary = (byte: number | undefined): boolean => byte === undefined || !isRegular(byte);

const skipDigitsBack = (bytes: Uint8Array, end: number): number => {
  let position = end;
  while (position > 0 && (bytes[position - 1] ?? 0) >= 0x30 && (bytes[position - 1] ?? 0) <= 0x39) {
    position--;
  }
  return position;
};

const skipDigitsForward = (bytes: Uint8Array, start: number): number => {
  let position = start;
  while ((bytes[position] ?? 0) >= 0x30 && (bytes[position] ?? 0) <= 0x39) {
    position++;
  }
  return position;
};

const latin1 = (bytes: Uint8Array): string => {
  let text = '';
  for (const byte of bytes) {
    text += String.fromCodePoint(byte);
  }
  return text;
};

const skipWhitespaceBack = (bytes: Uint8Array, end: number): number => {
  let position = end;
  while (position > 0 && isWhitespace(bytes[position - 1] ?? 0)) {
    position--;
  }
  return position;
};

// Walks back from the keyword obj over white space, the generation, white space and the object number, which must follow a delimiter, white space or the start of the file.
const headerStart = (bytes: Uint8Array, keyword: number): number | undefined => {
  if (!isBoundary(bytes[keyword + 3])) {
    return undefined;
  }
  const generationEnd = skipWhitespaceBack(bytes, keyword);
  if (generationEnd === keyword) {
    return undefined;
  }
  const generationStart = skipDigitsBack(bytes, generationEnd);
  if (generationStart === generationEnd) {
    return undefined;
  }
  const numberEnd = skipWhitespaceBack(bytes, generationStart);
  if (numberEnd === generationStart) {
    return undefined;
  }
  const numberStart = skipDigitsBack(bytes, numberEnd);
  if (numberStart === numberEnd || !isBoundary(bytes[numberStart - 1]) || numberEnd - numberStart > 10) {
    return undefined;
  }
  return numberStart;
};

// Compares two copies' bytes, charging each byte compared to `meter`.
const sameBytes = (left: Uint8Array, right: Uint8Array, meter: WorkBudget): boolean => {
  if (left.length !== right.length) {
    return false;
  }
  let index = 0;
  while (index < left.length && left[index] === right[index]) {
    index++;
  }
  meter.charge(Math.min(index + 1, left.length));
  return index === left.length;
};

/** A member span of one object stream as recovery read it: the digest of its value or undefined when it does not parse, and the warnings its parse gave. */
interface SpanReading {
  readonly digest: number | undefined;
  readonly warnings: ReadonlyArray<LoadWarning>;
  /** What the parse charged to the operation. */
  readonly charged: number;
}

/** The cross-reference entry of each object's latest copy, in increasing order of object number, and the objects whose copies differ, in the same order. */
interface Ranking {
  readonly ranked: Array<XrefEntry>;
  readonly ambiguous: Array<number>;
}

/** An object stream's number and the stream its Extends entry names. */
interface ExtendsLink {
  readonly objectNumber: number;
  readonly extends: number | undefined;
}

/** Object streams grouped into blocks for comparisons: the block of each stream, the range of its rows in the sorted sides, and the streams of each block. */
interface SpanBlocks {
  readonly of: ReadonlyMap<number, number>;
  readonly ranges: ReadonlyMap<number, { readonly from: number; readonly to: number }>;
  readonly members: ReadonlyArray<ReadonlyArray<number>>;
}

/** The spans of one object stream that comparisons read again, copied out of its decoded data so that the data can be dropped. */
class KeptSpans {
  private readonly starts: Float64Array;
  private readonly offsets: Float64Array;
  private readonly bytes: Uint8Array;

  // `rows` are copies in this stream, sorted by start.
  constructor(data: Uint8Array, copies: ReadonlyArray<Copy>) {
    const distinct = copies.filter((copy, index) => index === 0 || copy.start !== copies[index - 1]?.start);
    this.starts = Float64Array.from(distinct, copy => copy.start);
    this.offsets = new Float64Array(distinct.length + 1);
    for (const [index, copy] of distinct.entries()) {
      this.offsets[index + 1] = (this.offsets[index] ?? 0) + copy.end - copy.start;
    }
    this.bytes = new Uint8Array(this.offsets[distinct.length] ?? 0);
    for (const [index, copy] of distinct.entries()) {
      this.bytes.set(data.subarray(copy.start, copy.end), this.offsets[index]);
    }
  }

  get(start: number): Uint8Array {
    let low = 0;
    let high = this.starts.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if ((this.starts[middle] ?? 0) < start) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    return this.bytes.subarray(this.offsets[low] ?? 0, this.offsets[low + 1] ?? 0);
  }
}

/** A value read again for a comparison, and the span it was read from. */
interface Replayed {
  readonly carrier: number;
  readonly start: number;
  readonly value: PdfObject;
}

// How many blocks of kept spans a replay holds: the two that a pair of copies needs.
const KEPT_BLOCKS = 2;

/** Reads copies again to compare them: top-level copies from the file, members from the kept spans of their block. */
class Replay {
  private readonly scanner: Scanner;
  private readonly blocks: SpanBlocks;
  private readonly sides: Int32Array;
  // Kept spans by block and stream, least recently used block first.
  private readonly kept = new Map<number, Map<number, KeptSpans>>();
  // The value read again last on each side of a comparison, and its span.
  private copyValue: Replayed | undefined;
  private latestValue: Replayed | undefined;

  constructor(scanner: Scanner, blocks: SpanBlocks, sides: Int32Array) {
    this.scanner = scanner;
    this.blocks = blocks;
    this.sides = sides;
  }

  // Whether two copies hold equal values: equal when their bytes are, and otherwise when their values are. `lower` is the lower of their blocks, kept first so that it stays kept for the pairs after.
  equal(copy: Copy, newest: Copy, lower: number): boolean {
    this.keep(lower);
    this.keep(this.blockOf(copy) === lower ? this.blockOf(newest) : this.blockOf(copy));
    const meter = currentMeter();
    // Top-level copies had their bytes compared before their digests.
    if ((copy.carrier !== TOP_LEVEL || newest.carrier !== TOP_LEVEL) && sameBytes(this.spanBytes(copy), this.spanBytes(newest), meter)) {
      return true;
    }
    this.copyValue = this.value(copy, this.copyValue);
    this.latestValue = this.value(newest, this.latestValue);
    return deepEqual(this.copyValue.value, this.latestValue.value, 'strict', meter);
  }

  private blockOf(copy: Copy): number {
    return copy.carrier === TOP_LEVEL ? TOP_LEVEL : (this.blocks.of.get(copy.carrier) ?? TOP_LEVEL);
  }

  private keep(block: number): void {
    if (block === TOP_LEVEL) {
      return;
    }
    const held = this.kept.get(block);
    if (held !== undefined) {
      this.kept.delete(block);
      this.kept.set(block, held);
      return;
    }
    for (const [oldest] of this.kept) {
      if (this.kept.size < KEPT_BLOCKS) {
        break;
      }
      this.kept.delete(oldest);
    }
    const streams = new Map<number, KeptSpans>();
    for (const carrier of this.blocks.members[block] ?? []) {
      const range = this.blocks.ranges.get(carrier);
      const rows = range === undefined ? [] : Array.from(this.sides.subarray(range.from, range.to), row => this.scanner.copies.get(row));
      streams.set(carrier, new KeptSpans(this.scanner.decodeAgain(carrier).data, rows));
    }
    this.kept.set(block, streams);
  }

  private spanBytes(copy: Copy): Uint8Array {
    if (copy.carrier === TOP_LEVEL) {
      return this.scanner.fileSpan(copy);
    }
    const kept = this.kept.get(this.blockOf(copy))?.get(copy.carrier);
    if (kept === undefined) {
      throw new ParseError(`the spans of object stream ${String(copy.location)} are not kept`, 0);
    }
    return kept.get(copy.start);
  }

  // The value of a copy read again, or `last` when that holds the value of the same span.
  private value(copy: Copy, last: Replayed | undefined): Replayed {
    if (last?.carrier === copy.carrier && last.start === copy.start) {
      return last;
    }
    const value = copy.carrier === TOP_LEVEL ? this.scanner.parseAgain(copy) : this.scanner.parseSpan(this.spanBytes(copy));
    return { carrier: copy.carrier, start: copy.start, value };
  }
}

class Scanner {
  private readonly source: ByteSource;
  private readonly bytes: Uint8Array;
  private readonly context: RecoveryContext;
  readonly copies = new CopyTable();
  readonly trailers: Array<PdfDictionaryEntries> = [];
  readonly catalogs: Array<number> = [];
  /** The object streams found, as copies of their own objects, recorded once they decode; each is parsed again from the file when it is decoded. */
  readonly objectStreams: Array<Copy> = [];
  /** Object numbers with copies that cannot be parsed or decoded, including object-stream members. */
  readonly unreadable = new Set<number>();
  // Readable copies found so far.
  private recovered = 0;

  private readonly endstreams: ReadonlyArray<IndexedEndstream>;

  constructor(source: ByteSource, context: RecoveryContext) {
    // A reconstruction scans one contiguous buffer; a source held as several segments is joined for it.
    this.bytes = source.segments.length === 1 ? (source.segments[0] ?? new Uint8Array()) : source.copy(0, source.length).bytes;
    this.source = new ByteSource(this.bytes);
    this.endstreams = indexEndstreams(this.source, this.bytes);
    this.context = context;
  }

  private findEndstream(dataStart: number): number | undefined {
    let low = 0;
    let high = this.endstreams.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if ((this.endstreams[middle]?.position ?? 0) < dataStart) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    return this.endstreams[low]?.recovered;
  }

  // Counts one more readable copy, before anything is kept for it.
  private count(): void {
    // House limit, not a PDF rule: a reconstruction that finds more readable copies than maxRecoveredObjects is refused rather than recorded.
    if (this.recovered >= this.context.maxRecoveredObjects) {
      throw new ResourceLimitError(
        'max-recovered-objects',
        `the reconstruction finds more than maxRecoveredObjects (${String(this.context.maxRecoveredObjects)}) readable copies of objects`,
      );
    }
    this.recovered++;
  }

  private parseObjectAt(offset: number): ParsedIndirectObject | undefined {
    try {
      return this.source.parseAt(offset, quiet(this.context.maxTokenBytes), (window, local, context) =>
        parseIndirectObject(
          window,
          local,
          {
            ...context,
            maxNesting: this.context.maxNesting,
            maxObjectValues: this.context.maxObjectValues,
            findEndstream: start => this.findEndstream(start),
          },
          currentMeter(),
        ),
      );
    } catch (error: unknown) {
      // A match that does not parse as an object is not one; the scan goes on after its keyword.
      if (error instanceof ParseError) {
        return undefined;
      }
      throw error;
    }
  }

  private trailerAt(keyword: number): number {
    const lexer = new Lexer({ bytes: this.bytes, base: 0, final: true }, keyword + TRAILER.length, quiet(this.context.maxTokenBytes));
    const meter = currentMeter();
    try {
      const value = parseObject(lexer, this.context.maxNesting, fileValueLimit(this.context));
      if (value.kind === 'dictionary') {
        this.trailers.push(value.entries);
      }
      return lexer.position;
    } catch (error: unknown) {
      if (error instanceof ParseError) {
        return keyword + TRAILER.length;
      }
      throw error;
    } finally {
      chargeLexer(meter, lexer);
    }
  }

  private object(header: number, keyword: number): number {
    const object = this.parseObjectAt(header);
    if (object === undefined) {
      const digits = this.bytes.subarray(header, skipDigitsForward(this.bytes, header));
      this.unreadable.add(Number(latin1(digits)));
      return keyword + OBJ.length;
    }
    const { objectNumber, generation, value, source } = object;
    if (objectNumber > MAX_OBJECT_NUMBER || generation > MAX_GENERATION) {
      return keyword + OBJ.length;
    }
    const type = typeName(value);
    // An object stream counts once it decodes.
    if (type !== 'ObjStm') {
      this.count();
    }
    const copy: Copy = {
      objectNumber,
      generation,
      location: header,
      carrier: TOP_LEVEL,
      start: source.valueStart,
      end: source.valueEnd,
      digest: valueDigest(value),
    };
    if (type === 'XRef' && value.kind === 'stream') {
      this.trailers.push(value.dictionary);
    }
    if (type === 'ObjStm') {
      this.objectStreams.push(copy);
    } else {
      this.copies.add(copy);
    }
    if (type === 'Catalog' && value.kind === 'dictionary' && value.entries.has(PAGES)) {
      this.catalogs.push(objectNumber);
    }
    // Scanning resumes after the object, so bytes inside stream data whose extent is known never produce objects; a stream whose Length is indirect has its extent found from endstream.
    return source.objectEnd;
  }

  private afterTrailer(keyword: number): number {
    const isKeyword = isBoundary(this.bytes[keyword - 1]) && isBoundary(this.bytes[keyword + TRAILER.length]);
    return isKeyword ? this.trailerAt(keyword) : keyword + 1;
  }

  private afterObject(keyword: number): number {
    const header = headerStart(this.bytes, keyword);
    return header === undefined ? keyword + 1 : this.object(header, keyword);
  }

  scan(): void {
    const { bytes } = this;
    let nextObj = indexOfPattern(bytes, OBJ, 0);
    let nextTrailer = indexOfPattern(bytes, TRAILER, 0);
    while (nextObj >= 0 || nextTrailer >= 0) {
      const position = nextTrailer >= 0 && (nextObj < 0 || nextTrailer < nextObj) ? this.afterTrailer(nextTrailer) : this.afterObject(nextObj);
      if (nextObj >= 0 && nextObj < position) {
        nextObj = indexOfPattern(bytes, OBJ, position);
      }
      if (nextTrailer >= 0 && nextTrailer < position) {
        nextTrailer = indexOfPattern(bytes, TRAILER, position);
      }
    }
  }

  private decode(object: ParsedIndirectObject): DecodedObjectStream | undefined {
    try {
      return decodeObjectStream(object.objectNumber, object.value, this.context, currentMeter());
    } catch (error: unknown) {
      if (!(error instanceof ParseError || error instanceof UnsupportedFeatureError)) {
        throw error;
      }
      this.unreadable.add(object.objectNumber);
      return undefined;
    }
  }

  // Parses the span of member `index`, reporting its warnings as parseMember does and keeping them for the other members that share the span, and digests its value.
  private readSpan(stream: DecodedObjectStream, objectNumber: number, index: number): SpanReading {
    const warnings: Array<LoadWarning> = [];
    const context = {
      ...this.context,
      warn: (warning: LoadWarning): void => {
        warnings.push(warning);
        this.context.warn(warning);
      },
    };
    const meter = currentMeter();
    const before = meter.used;
    let value: PdfObject;
    try {
      value = parseMember(stream, { objectNumber, index }, context, meter);
    } catch (error: unknown) {
      if (!(error instanceof ParseError)) {
        throw error;
      }
      return { digest: undefined, warnings, charged: meter.used - before };
    }
    const charged = meter.used - before;
    return { digest: valueDigest(value), warnings, charged };
  }

  // Reports a shared span's warnings again for another member. Each repeat is charged the smaller of what it allocates, 128 per warning plus the bytes of each key it copies, and what the parse charged.
  // That is never more than parsing the span again, and still covers each warning and the bytes of its key, since the parse scanned and counted every key it warned about and scanned at least 1 byte for any other warning.
  private repeatWarnings(reading: SpanReading, objectNumber: number): void {
    if (reading.warnings.length === 0) {
      return;
    }
    const allocated = reading.warnings.reduce((sum, warning) => sum + VALUE_WEIGHT + (warning.key?.length ?? 0), 0);
    currentMeter().charge(Math.min(allocated, reading.charged));
    for (const warning of reading.warnings) {
      // A repeated key is copied, as a parse of its own would have given it.
      this.context.warn(warning.key === undefined ? { ...warning, objectNumber } : { ...warning, objectNumber, key: warning.key.slice() });
    }
  }

  // Members of every object stream found rank at the stream's position. Members that share a span share the digest of one parse of it; the decoded stream is dropped once its members are recorded.
  members(): Array<ExtendsLink> {
    const links: Array<ExtendsLink> = [];
    for (const [carrier, copy] of this.objectStreams.entries()) {
      const object = this.parseObjectAt(copy.location);
      const stream = object === undefined ? undefined : this.decode(object);
      if (object === undefined || stream === undefined) {
        continue;
      }
      this.count();
      this.copies.add(copy);
      links.push({ objectNumber: stream.objectNumber, extends: stream.extends });
      // Spans are keyed by start, which decides the end, within this stream only.
      const spans = new Map<number, SpanReading>();
      for (const [index, member] of stream.members.entries()) {
        // A member numbered above what the object model accepts can never be referenced, so it is skipped before it is parsed, as a readable top-level object with such a number is.
        if (member.objectNumber > MAX_OBJECT_NUMBER) {
          continue;
        }
        let reading = spans.get(member.start);
        if (reading === undefined) {
          reading = this.readSpan(stream, member.objectNumber, index);
          spans.set(member.start, reading);
        } else {
          this.repeatWarnings(reading, member.objectNumber);
        }
        const { digest } = reading;
        if (digest === undefined) {
          this.unreadable.add(member.objectNumber);
        } else {
          this.count();
          this.copies.add({
            objectNumber: member.objectNumber,
            generation: index,
            location: object.objectNumber,
            carrier,
            start: member.start,
            end: member.end,
            digest,
          });
        }
      }
    }
    return links;
  }

  // The file position that ranks a copy: later wins. Object-stream members rank at their stream's position.
  private position(copy: Copy): number {
    return copy.carrier === TOP_LEVEL ? copy.location : (this.objectStreams[copy.carrier]?.location ?? 0);
  }

  /**
   * The cross-reference entry of each object's latest copy, and the objects whose copies differ or that also have unreadable copies.
   * A copy differs from the latest when their digests differ. Copies with equal digests are read again and compared, since equal digests do not prove equal values.
   */
  rank(): Ranking {
    const meter = currentMeter();
    const ranked: Array<XrefEntry> = [];
    const ambiguous: Array<number> = [];
    // Pairs of rows, an earlier copy and the latest copy of the same object, whose digests are equal.
    const earlier: Array<number> = [];
    const latest: Array<number> = [];
    const order = this.copies.byObject();
    for (let first = 0; first < order.length;) {
      const objectNumber = this.copies.objectNumber(order[first] ?? 0);
      let end = first + 1;
      while (end < order.length && this.copies.objectNumber(order[end] ?? 0) === objectNumber) {
        end++;
      }
      const rows = order.subarray(first, end);
      first = end;
      // The latest copy is the one at the greatest position, and the one found first among copies at that position.
      let latestRow = rows[0] ?? 0;
      let newest = this.copies.get(latestRow);
      for (const row of rows) {
        const copy = this.copies.get(row);
        if (this.position(copy) > this.position(newest)) {
          latestRow = row;
          newest = copy;
        }
      }
      ranked.push({ objectNumber, type: newest.carrier === TOP_LEVEL ? 'file' : 'compressed', location: newest.location, generation: newest.generation });
      if (this.unreadable.has(objectNumber)) {
        ambiguous.push(objectNumber);
        continue;
      }
      const waiting: Array<number> = [];
      let differs = false;
      for (const row of rows) {
        const copy = this.copies.get(row);
        // A value is read from its span alone, and members that share a span share it, so one span is one value.
        if (row === latestRow || (copy.carrier === newest.carrier && copy.start === newest.start)) {
          continue;
        }
        // Top-level copies are compared by their bytes in the file first, which the scan keeps.
        if (
          copy.carrier === TOP_LEVEL &&
          newest.carrier === TOP_LEVEL &&
          sameBytes(this.bytes.subarray(copy.start, copy.end), this.bytes.subarray(newest.start, newest.end), meter)
        ) {
          continue;
        }
        if (copy.digest !== newest.digest) {
          differs = true;
          break;
        }
        waiting.push(row);
      }
      if (differs) {
        ambiguous.push(objectNumber);
      } else {
        for (const row of waiting) {
          earlier.push(row);
          latest.push(latestRow);
        }
      }
    }
    for (const objectNumber of this.confirm(earlier, latest)) {
      ambiguous.push(objectNumber);
    }
    return { ranked, ambiguous: ambiguous.toSorted((left, right) => left - right) };
  }

  /**
   * The objects with a pair of copies, `earlier[i]` and `latest[i]`, whose values differ although their digests are equal.
   * The spans of object-stream members that the pairs name are kept as bytes, in blocks of object streams whose spans total at most maxDecodedBytes, and each stream is decoded once for each block that needs it. When the spans fit in one block, every stream is decoded once more in all.
   * Pairs are taken in order of their blocks, then of their streams and spans, so that each block stays kept for every pair that needs it, and a pair of spans recurring across objects is compared once.
   */
  private confirm(earlier: ReadonlyArray<number>, latest: ReadonlyArray<number>): Set<number> {
    const { copies } = this;
    const sides = Int32Array.from({ length: earlier.length * 2 }, (_, index) => (index < earlier.length ? earlier[index] : latest[index - earlier.length]) ?? 0)
      .filter(row => copies.carrier(row) !== TOP_LEVEL)
      .sort((left, right) => copies.carrier(left) - copies.carrier(right) || copies.start(left) - copies.start(right));
    const blocks = this.blocks(sides);
    const blockOf = (row: number): number => (copies.carrier(row) === TOP_LEVEL ? TOP_LEVEL : (blocks.of.get(copies.carrier(row)) ?? TOP_LEVEL));
    const order = Array.from(earlier, (_, index) => index).toSorted((left, right) => {
      const [leftEarlier, leftLatest, rightEarlier, rightLatest] = [earlier[left] ?? 0, latest[left] ?? 0, earlier[right] ?? 0, latest[right] ?? 0];
      return (
        Math.min(blockOf(leftEarlier), blockOf(leftLatest)) - Math.min(blockOf(rightEarlier), blockOf(rightLatest)) ||
        Math.max(blockOf(leftEarlier), blockOf(leftLatest)) - Math.max(blockOf(rightEarlier), blockOf(rightLatest)) ||
        copies.carrier(leftLatest) - copies.carrier(rightLatest) ||
        copies.carrier(leftEarlier) - copies.carrier(rightEarlier) ||
        copies.start(leftLatest) - copies.start(rightLatest) ||
        copies.start(leftEarlier) - copies.start(rightEarlier)
      );
    });
    const replay = new Replay(this, blocks, sides);
    const differing = new Set<number>();
    let previous: { earlier: Copy; latest: Copy; equal: boolean } | undefined;
    for (const index of order) {
      const copy = copies.get(earlier[index] ?? 0);
      const newest = copies.get(latest[index] ?? 0);
      if (differing.has(copy.objectNumber)) {
        continue;
      }
      const repeated =
        previous !== undefined &&
        previous.earlier.carrier === copy.carrier &&
        previous.earlier.start === copy.start &&
        previous.latest.carrier === newest.carrier &&
        previous.latest.start === newest.start;
      const equal = repeated ? previous?.equal === true : replay.equal(copy, newest, Math.min(blockOf(earlier[index] ?? 0), blockOf(latest[index] ?? 0)));
      previous = { earlier: copy, latest: newest, equal };
      if (!equal) {
        differing.add(copy.objectNumber);
      }
    }
    return differing;
  }

  // Groups the object streams that `sides`, rows sorted by stream and start, name into blocks in stream order, each holding spans of at most maxDecodedBytes in all unless one stream's spans alone are more.
  private blocks(sides: Int32Array): SpanBlocks {
    const of = new Map<number, number>();
    const ranges = new Map<number, { readonly from: number; readonly to: number }>();
    const members: Array<Array<number>> = [];
    let size = 0;
    for (let from = 0; from < sides.length;) {
      const carrier = this.copies.carrier(sides[from] ?? 0);
      let to = from;
      let bytes = 0;
      let lastStart = -1;
      while (to < sides.length && this.copies.carrier(sides[to] ?? 0) === carrier) {
        const copy = this.copies.get(sides[to] ?? 0);
        if (copy.start !== lastStart) {
          bytes += copy.end - copy.start;
          lastStart = copy.start;
        }
        to++;
      }
      if (members.length === 0 || (size > 0 && size + bytes > this.context.maxDecodedBytes)) {
        members.push([]);
        size = 0;
      }
      members.at(-1)?.push(carrier);
      of.set(carrier, members.length - 1);
      ranges.set(carrier, { from, to });
      size += bytes;
      from = to;
    }
    return { of, ranges, members };
  }

  /** Object stream `carrier` parsed again from the file and decoded again as the scan decoded it, without the warnings the scan reported. */
  decodeAgain(carrier: number): DecodedObjectStream {
    const stream = this.objectStreams[carrier];
    const object = stream === undefined ? undefined : this.parseObjectAt(stream.location);
    if (object === undefined) {
      throw new ParseError(`object stream ${String(carrier)} no longer parses`, stream?.location ?? 0);
    }
    return decodeObjectStream(object.objectNumber, object.value, this.quietContext(), currentMeter());
  }

  /** The value of a top-level copy, parsed again as the scan parsed it. */
  parseAgain(copy: Copy): PdfObject {
    const object = this.parseObjectAt(copy.location);
    if (object === undefined) {
      throw new ParseError(`object ${String(copy.objectNumber)} no longer parses`, copy.location);
    }
    return object.value;
  }

  /** The value of a member's span, parsed from its bytes alone as the scan parsed it. */
  parseSpan(bytes: Uint8Array): PdfObject {
    const lexer = new Lexer({ bytes, base: 0, final: true }, 0, quiet(this.context.maxTokenBytes));
    try {
      return parseObject(lexer, this.context.maxNesting, fileValueLimit(this.context));
    } finally {
      chargeLexer(currentMeter(), lexer);
    }
  }

  /** A copy's span in the file. */
  fileSpan(copy: Copy): Uint8Array {
    return this.bytes.subarray(copy.start, copy.end);
  }

  private quietContext(): RecoveryContext {
    return { ...this.context, ...quiet(this.context.maxTokenBytes) };
  }
}

/** The object streams whose Extends links, given as each stream's object number and the stream it extends, lead back to the stream itself. */
export const extendsCycles = (extending: ReadonlyMap<number, number | undefined>): ReadonlySet<number> => {
  const cycles = new Set<number>();
  // Each stream is walked once: a walk stops at a stream an earlier walk finished, whose place on or off a cycle is already known.
  const finished = new Set<number>();
  for (const start of extending.keys()) {
    const walk: Array<number> = [];
    const onWalk = new Set<number>();
    let current: number | undefined = start;
    while (current !== undefined && !finished.has(current) && !onWalk.has(current)) {
      walk.push(current);
      onWalk.add(current);
      current = extending.get(current);
    }
    // ISO 32000-1:2008, 7.5.7, Table 16, Extends: "A given collection consists of a set of streams whose Extends links form a directed acyclic graph."
    // A walk that returns to one of its own streams closed a cycle from that stream on; the streams before it only lead into the cycle.
    if (current !== undefined && onWalk.has(current)) {
      for (const number of walk.slice(walk.indexOf(current))) {
        cycles.add(number);
      }
    }
    for (const number of walk) {
      finished.add(number);
    }
  }
  return cycles;
};

const reportExtendsCycles = (streams: ReadonlyArray<ExtendsLink>, context: ObjectStreamContext): void => {
  const cycles = extendsCycles(new Map(streams.map(stream => [stream.objectNumber, stream.extends])));
  for (const stream of streams) {
    if (cycles.has(stream.objectNumber)) {
      context.warn({
        code: 'objstm-extends-cycle',
        detail: `the Extends links of object stream ${String(stream.objectNumber)} form a cycle`,
        objectNumber: stream.objectNumber,
      });
    }
  }
};

// Whether `entries`, in increasing order of object number, hold one for `objectNumber`.
const hasEntry = (entries: ReadonlyArray<XrefEntry>, objectNumber: number): boolean => {
  let low = 0;
  let high = entries.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if ((entries[middle]?.objectNumber ?? 0) < objectNumber) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return entries[low]?.objectNumber === objectNumber;
};

/**
 * Rebuilds the cross-reference information by scanning the file for "n g obj" headers, trailers and object streams.
 * A later copy of an object outranks an earlier one; pdfwright reports differing copies as ambiguous and uses the latest only when recovery: 'latest' is selected.
 * Each copy is kept as the digest of its value and where its span is, so a reconstruction holds neither parsed values nor decoded object streams beyond the one it reads; copies with equal digests are read again to compare them, keeping the bytes of their spans in object streams.
 */
export const reconstructIndex = (input: ByteSource, context: RecoveryContext): Reconstruction => {
  const scanner = new Scanner(input, context);
  scanner.scan();
  // ISO 32000-1:2008, 7.6.1: an Encrypt entry makes the document encrypted, and its object streams cannot be decoded without decrypting them, so encryption is checked first.
  refuseEncryption(scanner.trailers);
  const links = scanner.members();
  reportExtendsCycles(links, context);
  const { ranked, ambiguous } = scanner.rank();
  const unreadable = [...scanner.unreadable].filter(objectNumber => !hasEntry(ranked, objectNumber));
  return {
    index: ObjectIndex.fromEntries(ranked),
    trailers: scanner.trailers,
    catalogs: scanner.catalogs,
    ambiguous,
    unreadable: unreadable.toSorted((left, right) => left - right),
    objects: ranked.length,
    objectStreams: links.length,
  };
};
