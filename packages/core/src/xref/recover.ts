import type { WorkBudget } from '../error/workBudget.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfObject } from '../object/pdfObject.ts';
import type { ByteSource } from '../parse/byteSource.ts';
import type { ParsedIndirectObject } from '../parse/indirectObject.ts';
import type { LexContext, LexLimits, LexWindow } from '../parse/lexer.ts';
import type { LoadWarning } from '../parse/loadWarning.ts';
import type { DecodedObjectStream, ObjectStreamContext } from './objectStream.ts';

import { allocate, allocateBytes } from '../error/allocation.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { STOP_POLL_BYTES, VALUE_WEIGHT } from '../error/workBudget.ts';
import { deepEqual } from '../object/deepEqual.ts';
import { pdfName } from '../object/pdfObject.ts';
import { valueDigest } from '../object/valueDigest.ts';
import { currentMeter } from '../operation/operation.ts';
import { isRegular, isWhitespace } from '../parse/characterClass.ts';
import { BLOCK_BYTES, EndstreamIndex } from '../parse/endstreamIndex.ts';
import { parseIndirectObject } from '../parse/indirectObject.ts';
import { Lexer } from '../parse/lexer.ts';
import { HeldWarnings } from '../parse/loadWarning.ts';
import { chargeLexer, fileValueLimit, parseObject } from '../parse/parseObject.ts';

import { refuseEncryption } from './encryption.ts';
import { loadHolders } from './loadHeld.ts';
import { ABSENT, COMPRESSED, IN_FILE, ObjectIndex, grown } from './objectIndex.ts';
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
  /** Object numbers whose only copies cannot be parsed, decoded or named by a cross-reference entry, and 0 when an object has that number; they resolve to null. */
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

// The processed bytes charged for the row of a readable copy whose own read charged less, a member that shares a span another member read.
// Measured in Node 26.15 on generated damaged files of 1,000,000 to 4,000,000 top-level copies, members with spans of their own and members sharing one span: averaged over 1,000,000 or more further copies, the peak resident set rose by at most 66 bytes for each, rounded up; within one growth of the table it rises by more, since growth holds the old columns beside the new. Every other copy parses a value and is charged at least VALUE_WEIGHT, more than this.
const ROW_CHARGE = 72;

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
  private objectNumbers: Uint32Array;
  private generations: Uint32Array;
  private locations: Float64Array;
  private carriers: Int32Array;
  private starts: Float64Array;
  private ends: Float64Array;
  private digests: Uint32Array;

  constructor() {
    // A bounded load counts each row the table has room for at ROW_CHARGE, the figure `maxRecoveredObjects` documents for the row a copy keeps, before the columns are allocated.
    loadHolders()?.copies.reserve(ROW_CHARGE * INITIAL_CAPACITY);
    this.objectNumbers = new Uint32Array(INITIAL_CAPACITY);
    this.generations = new Uint32Array(INITIAL_CAPACITY);
    this.locations = new Float64Array(INITIAL_CAPACITY);
    this.carriers = new Int32Array(INITIAL_CAPACITY);
    this.starts = new Float64Array(INITIAL_CAPACITY);
    this.ends = new Float64Array(INITIAL_CAPACITY);
    this.digests = new Uint32Array(INITIAL_CAPACITY);
  }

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

  // Growth holds the old columns beside the new until the copy ends, so a bounded load counts both rows until then.
  private grow(): void {
    const old = this.capacity;
    const holders = loadHolders();
    holders?.copies.reserve(ROW_CHARGE * 2 * old);
    this.capacity *= 2;
    const what = 'the table of recovered copies';
    this.objectNumbers = grown(this.objectNumbers, allocate(Uint32Array, this.capacity, what));
    this.generations = grown(this.generations, allocate(Uint32Array, this.capacity, what));
    this.locations = grown(this.locations, allocate(Float64Array, this.capacity, what));
    this.carriers = grown(this.carriers, allocate(Int32Array, this.capacity, what));
    this.starts = grown(this.starts, allocate(Float64Array, this.capacity, what));
    this.ends = grown(this.ends, allocate(Float64Array, this.capacity, what));
    this.digests = grown(this.digests, allocate(Uint32Array, this.capacity, what));
    holders?.copies.release(ROW_CHARGE * old);
  }

  /** Every row, in order of object number and, within one object, in the order found: a stable radix sort of the object numbers, which fit in 32 bits, linear in the rows. */
  byObject(): Int32Array {
    let order = allocate(Int32Array, this.count, 'the order of recovered copies');
    for (let row = 0; row < this.count; row++) {
      order[row] = row;
    }
    let sorted = allocate(Int32Array, this.count, 'the order of recovered copies');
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

/** The next occurrence of one keyword at or after a position that only moves forward, searched for no further than the bytes the scan has charged. */
class KeywordCursor {
  private readonly pattern: ReadonlyArray<number>;
  // The first occurrence found at or after the last position asked for, or -1 when none starts before `searched`.
  private found = -1;
  private searched = 0;

  constructor(pattern: ReadonlyArray<number>) {
    this.pattern = pattern;
  }

  /** The first occurrence that starts at `position` or later and before `limit`, or -1; `limit` never decreases between calls. */
  next(source: ByteSource, position: number, limit: number): number {
    if (this.found >= position) {
      return this.found;
    }
    const from = this.found === -1 ? Math.max(position, this.searched) : position;
    this.found = source.indexOf(this.pattern, from, limit);
    this.searched = limit;
    return this.found;
  }
}

const OBJ = [0x6f, 0x62, 0x6a];
const ENDOBJ = [0x65, 0x6e, 0x64, 0x6f, 0x62, 0x6a];
const TRAILER = [0x74, 0x72, 0x61, 0x69, 0x6c, 0x65, 0x72];
const TYPE = pdfName('Type').bytes;
const PAGES = pdfName('Pages').bytes;

// A context per use, so that interned names do not outlive it.
const quiet = ({ maxTokenBytes, maxObjectBytes }: LexLimits): LexContext => ({
  maxTokenBytes,
  maxObjectBytes,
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

const isBoundary = (byte: number | undefined): boolean => byte === undefined || !isRegular(byte);

const isDigit = (byte: number | undefined): boolean => byte !== undefined && byte >= 0x30 && byte <= 0x39;

const skipDigitsForward = (source: ByteSource, start: number): number => {
  let position = start;
  while (isDigit(source.byteAt(position))) {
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

// CWE-834: a walk back from one keyword obj has no length bound of its own, and its bytes lie before the keyword, which the scan has charged already, so it charges nothing; it asks the running operation's stop checks each time it has walked another STOP_POLL_BYTES, counted on its own, so that it moves no ask of the charged work after it.
class WalkBack {
  private readonly source: ByteSource;
  private walked = 0;

  constructor(source: ByteSource) {
    this.source = source;
  }

  // The first offset of the run of bytes that `matches` accepts ending at `end`.
  skip(end: number, matches: (byte: number | undefined) => boolean): number {
    let position = end;
    while (position > 0 && matches(this.source.byteAt(position - 1))) {
      position--;
      this.walked++;
      if (this.walked % STOP_POLL_BYTES === 0) {
        currentMeter().poll();
      }
    }
    return position;
  }
}

const isWhitespaceByte = (byte: number | undefined): boolean => isWhitespace(byte ?? 0);

// ISO 32000-1:2008, 7.3.10: walks back from the keyword obj over white space, the generation, white space and the object number, which must follow a delimiter, white space, the keyword endobj or the start of the file.
const headerStart = (source: ByteSource, keyword: number): number | undefined => {
  if (!isBoundary(source.byteAt(keyword + 3))) {
    return undefined;
  }
  const walk = new WalkBack(source);
  const generationEnd = walk.skip(keyword, isWhitespaceByte);
  if (generationEnd === keyword) {
    return undefined;
  }
  const generationStart = walk.skip(generationEnd, isDigit);
  if (generationStart === generationEnd) {
    return undefined;
  }
  const numberEnd = walk.skip(generationStart, isWhitespaceByte);
  if (numberEnd === generationStart) {
    return undefined;
  }
  const numberStart = walk.skip(numberEnd, isDigit);
  if (numberStart === numberEnd || numberEnd - numberStart > 10) {
    return undefined;
  }
  // Readers take a header that the endobj of the object before runs into, as in `endobj5 0 obj`.
  if (!isBoundary(source.byteAt(numberStart - 1)) && !ENDOBJ.every((byte, index) => source.byteAt(numberStart - ENDOBJ.length + index) === byte)) {
    return undefined;
  }
  return numberStart;
};

// The offset of the first byte at which two runs of chunks differ, or the length of the shorter run, comparing at most STOP_POLL_BYTES at a time and passing the bytes compared so far to the stop checks of `meter`, which is charged them once the comparison ends.
const firstDifference = (left: Iterable<Uint8Array>, right: Iterable<Uint8Array>, meter: WorkBudget): number => {
  const others = right[Symbol.iterator]();
  let other: Uint8Array = new Uint8Array();
  let at = 0;
  let index = 0;
  for (const chunk of left) {
    for (let start = 0; start < chunk.length;) {
      if (at === other.length) {
        const next = others.next();
        if (next.done === true) {
          return index;
        }
        other = next.value;
        at = 0;
        continue;
      }
      const length = Math.min(chunk.length - start, other.length - at, STOP_POLL_BYTES);
      for (let offset = 0; offset < length; offset++) {
        if (chunk[start + offset] !== other[at + offset]) {
          return index + offset;
        }
      }
      start += length;
      at += length;
      index += length;
      meter.pollWhenDue(index);
    }
  }
  return index;
};

// Compares the bytes of two copies, `length` bytes each, a chunk at a time, so that a span of a source read in pages is never copied whole; each byte compared is charged to `meter`.
const sameBytes = (left: Iterable<Uint8Array>, right: Iterable<Uint8Array>, length: number, meter: WorkBudget): boolean => {
  const index = firstDifference(left, right, meter);
  meter.charge(Math.min(index + 1, length));
  return index === length;
};

const spanLength = (copy: Copy): number => copy.end - copy.start;

/** A member span of one object stream as recovery read it: the digest of its value or undefined when it does not parse, and the warnings its parse gave, as HeldWarnings holds them. */
interface SpanReading {
  readonly digest: number | undefined;
  readonly warnings: HeldWarnings;
  /** VALUE_WEIGHT for each warning the parse gave, plus the bytes of each key as it gave it. */
  readonly allocated: number;
  /** What the parse charged to the operation. */
  readonly charged: number;
}

/** The index of each object's latest copy, how many objects it holds, and the objects whose copies differ, in increasing order of object number. */
interface Ranking {
  readonly index: ObjectIndex;
  readonly objects: number;
  readonly ambiguous: Array<number>;
}

/** An object stream's number and the stream its Extends entry names. */
interface ExtendsLink {
  readonly objectNumber: number;
  readonly extends: number | undefined;
}

/** The spans of one object stream that comparisons read after the stream's decoded data is dropped, copied out of it. */
class KeptSpans {
  private readonly starts: Float64Array;
  private readonly offsets: Float64Array;
  private readonly bytes: Uint8Array;

  // `copies` are copies in this stream, sorted by start.
  constructor(data: Uint8Array, copies: ReadonlyArray<Copy>) {
    const distinct = copies.filter((copy, index) => index === 0 || copy.start !== copies[index - 1]?.start);
    this.starts = allocate(Float64Array, distinct.length, 'the starts of kept spans');
    this.offsets = allocate(Float64Array, distinct.length + 1, 'the offsets of kept spans');
    for (const [index, copy] of distinct.entries()) {
      this.starts[index] = copy.start;
      this.offsets[index + 1] = (this.offsets[index] ?? 0) + copy.end - copy.start;
    }
    this.bytes = allocateBytes(this.offsets[distinct.length] ?? 0, 'the kept spans of an object stream');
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

/** Reads copies again to compare them: top-level copies from the file, members of the stream decoded now from its data, and members of earlier streams from their kept spans. */
class Replay {
  private readonly scanner: Scanner;
  private current: { readonly carrier: number; readonly data: Uint8Array } | undefined;
  private readonly kept = new Map<number, KeptSpans>();
  // The value read again last on each side of a comparison, and its span.
  private copyValue: Replayed | undefined;
  private latestValue: Replayed | undefined;

  constructor(scanner: Scanner) {
    this.scanner = scanner;
  }

  /** Makes the decoded data of object stream `carrier` the one read from now on, in place of the one before. */
  decoded(carrier: number, data: Uint8Array): void {
    this.current = { carrier, data };
  }

  keep(carrier: number, spans: KeptSpans): void {
    this.kept.set(carrier, spans);
  }

  release(carrier: number): void {
    this.kept.delete(carrier);
  }

  // Whether two copies hold equal values: equal when their bytes are, and otherwise when their values are.
  equal(copy: Copy, newest: Copy): boolean {
    const meter = currentMeter();
    // Top-level copies had their bytes compared before their digests, and spans of different lengths hold different bytes.
    if (
      (copy.carrier !== TOP_LEVEL || newest.carrier !== TOP_LEVEL) &&
      spanLength(copy) === spanLength(newest) &&
      sameBytes(this.spanChunks(copy), this.spanChunks(newest), spanLength(copy), meter)
    ) {
      return true;
    }
    this.copyValue = this.value(copy, this.copyValue);
    this.latestValue = this.value(newest, this.latestValue);
    return deepEqual(this.copyValue.value, this.latestValue.value, 'strict', meter);
  }

  private spanChunks(copy: Copy): Iterable<Uint8Array> {
    return copy.carrier === TOP_LEVEL ? this.scanner.fileChunks(copy) : [this.memberBytes(copy)];
  }

  private memberBytes(copy: Copy): Uint8Array {
    if (this.current?.carrier === copy.carrier) {
      return this.current.data.subarray(copy.start, copy.end);
    }
    const kept = this.kept.get(copy.carrier);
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
    const value = copy.carrier === TOP_LEVEL ? this.scanner.parseAgain(copy) : this.scanner.parseSpan(this.memberBytes(copy));
    return { carrier: copy.carrier, start: copy.start, value };
  }
}

class Scanner {
  private readonly source: ByteSource;
  private readonly context: RecoveryContext;
  readonly copies = new CopyTable();
  readonly trailers: Array<PdfDictionaryEntries> = [];
  readonly catalogs: Array<number> = [];
  /** The object streams found, as copies of their own objects, recorded once they decode; each is parsed again from the file when it is decoded. */
  readonly objectStreams: Array<Copy> = [];
  /** Object numbers with copies that cannot be parsed or decoded, including object-stream members, and once ranked those with no copy an entry can name. */
  readonly unreadable = new Set<number>();
  // Readable copies found so far.
  private recovered = 0;

  // Where each stream whose Length does not hold ends, from an index of the reconstruction's own, which charges what it reads as the document's index does and keeps every entry until the reconstruction ends, so that it reads each block at most once, unless a bounded load has no room for it (maxLoadHeldBytes), when it keeps what fits and reads the rest again.
  readonly endstreams: EndstreamIndex;

  constructor(source: ByteSource, context: RecoveryContext) {
    // The file is scanned as it is held, one buffer, segments or pages, and stream data is taken from it as a range, so that no copy of the file or of a stream is made.
    this.source = source;
    this.endstreams = new EndstreamIndex(this.source, Number.POSITIVE_INFINITY);
    this.context = context;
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

  /**
   * Runs `parse` at `offset` as ByteSource.parseAt runs it, quietly: stream data is read from the source, so a parse holds an object only up to its data.
   * Only the attempt that completes, or that fails other than by running out of its segment, is charged, as one parse over the whole file would be.
   */
  private parseWhole<T>(offset: number, parse: (window: LexWindow, local: number, context: LexContext, meter: WorkBudget) => T): T {
    return this.source.parseAt(offset, quiet(this.context), currentMeter(), parse);
  }

  private parseObjectAt(offset: number): ParsedIndirectObject | undefined {
    try {
      return this.parseWhole(offset, (window, local, context, meter) =>
        parseIndirectObject(
          window,
          local,
          {
            ...context,
            maxNesting: this.context.maxNesting,
            maxObjectValues: this.context.maxObjectValues,
            endstreams: this.endstreams,
            source: this.source,
          },
          meter,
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
    try {
      return this.parseWhole(keyword + TRAILER.length, (window, local, context, meter) => {
        const lexer = new Lexer(window, local, context);
        try {
          const value = parseObject(lexer, this.context.maxNesting, fileValueLimit(this.context));
          if (value.kind === 'dictionary') {
            this.trailers.push(value.entries);
          }
          return lexer.base + lexer.position;
        } finally {
          chargeLexer(meter, lexer);
        }
      });
    } catch (error: unknown) {
      if (error instanceof ParseError) {
        return keyword + TRAILER.length;
      }
      throw error;
    }
  }

  private object(header: number, keyword: number): number {
    const object = this.parseObjectAt(header);
    if (object === undefined) {
      const digits = this.source.slice(header, skipDigitsForward(this.source, header));
      this.unreadable.add(Number(latin1(digits)));
      return keyword + OBJ.length;
    }
    const { objectNumber, generation, value, source } = object;
    if (objectNumber > MAX_OBJECT_NUMBER || generation > MAX_GENERATION) {
      return keyword + OBJ.length;
    }
    const type = typeName(value);
    if (type === 'XRef' && value.kind === 'stream') {
      this.trailers.push(value.dictionary);
    }
    // ISO 32000-1:2008, 7.3.10: an object number is "a positive integer", and 7.5.4 keeps entry 0 for the head of the free list, so a save cannot keep an object numbered 0.
    if (objectNumber === 0) {
      this.unreadable.add(objectNumber);
      return source.objectEnd;
    }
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
    const isKeyword = isBoundary(this.source.byteAt(keyword - 1)) && isBoundary(this.source.byteAt(keyword + TRAILER.length));
    return isKeyword ? this.trailerAt(keyword) : keyword + 1;
  }

  private afterObject(keyword: number): number {
    const header = headerStart(this.source, keyword);
    return header === undefined ? keyword + 1 : this.object(header, keyword);
  }

  /**
   * Walks the file once for the keywords obj and trailer, charging each block of 1,024 bytes before it is searched, so that the scan is refused at the budget rather than after reading the file (CWE-400).
   * The bytes of an object or trailer that a parse read past the blocks searched so far are not searched or charged again, since the scan resumes after them.
   */
  scan(): void {
    const { source } = this;
    const meter = currentMeter();
    const objects = new KeywordCursor(OBJ);
    const trailers = new KeywordCursor(TRAILER);
    let position = 0;
    let searched = 0;
    while (position < source.length) {
      if (position >= searched) {
        searched = Math.min(position + BLOCK_BYTES, source.length);
        meter.charge(searched - position);
      }
      const nextObj = objects.next(source, position, searched);
      const nextTrailer = trailers.next(source, position, searched);
      if (nextObj < 0 && nextTrailer < 0) {
        position = searched;
      } else {
        position = nextTrailer >= 0 && (nextObj < 0 || nextTrailer < nextObj) ? this.afterTrailer(nextTrailer) : this.afterObject(nextObj);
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
    const warnings = new HeldWarnings();
    let allocated = 0;
    const context = {
      ...this.context,
      warn: (warning: LoadWarning): void => {
        warnings.add(warning);
        allocated += VALUE_WEIGHT + (warning.key?.length ?? 0);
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
      return { digest: undefined, warnings, allocated, charged: meter.used - before };
    }
    const charged = meter.used - before;
    return { digest: valueDigest(value), warnings, allocated, charged };
  }

  // Reports a shared span's warnings again for another member, as HeldWarnings replays them. Each repeat is charged the smaller of what repeating every warning whole would allocate, 128 per warning plus the bytes of each key as the parse gave it, and what the parse charged.
  // That is never more than parsing the span again, and still covers each warning and the bytes of its key, since the parse scanned and counted every key it warned about and scanned at least 1 byte for any other warning.
  private repeatWarnings(reading: SpanReading, objectNumber: number): void {
    if (reading.allocated === 0) {
      return;
    }
    currentMeter().charge(Math.min(reading.allocated, reading.charged));
    reading.warnings.replay(warning => {
      // A repeated key is copied, as a parse of its own would have given it.
      this.context.warn(warning.key === undefined ? { ...warning, objectNumber } : { ...warning, objectNumber, key: warning.key.slice() });
    });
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
        if (member.objectNumber === 0) {
          this.unreadable.add(member.objectNumber);
          continue;
        }
        // A member numbered above what the object model accepts can never be referenced, so it is skipped before it is parsed, as a readable top-level object with such a number is.
        if (member.objectNumber > MAX_OBJECT_NUMBER) {
          continue;
        }
        let reading = spans.get(member.start);
        const repeat = reading !== undefined;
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
          // CWE-770, CWE-400: a member that reuses another member's reading parsed nothing of its own, so the row it keeps is charged before it is kept, and the load allowance bounds the rows of every shape.
          if (repeat) {
            currentMeter().charge(ROW_CHARGE);
          }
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

  // For each object stream found, 1 when an entry that names its object number reaches it: an entry gives a stream's number and not which copy of it (ISO 32000-1:2008, 7.5.8.3), so only the latest copy of that object is reached, and a later copy that is itself a member counts only when its own stream is reached.
  private reachableStreams(): Uint8Array {
    const latest = new Map(this.objectStreams.map(({ objectNumber }) => [objectNumber, -1]));
    // The object streams' numbers that members of each stream take.
    const taken = new Map<number, Array<number>>();
    for (let row = 0; row < this.copies.count; row++) {
      const objectNumber = this.copies.objectNumber(row);
      const known = latest.get(objectNumber);
      if (known === undefined) {
        continue;
      }
      const { carrier, location } = this.copies.get(row);
      if (carrier === TOP_LEVEL) {
        latest.set(objectNumber, Math.max(known, location));
      } else {
        const numbers = taken.get(carrier) ?? [];
        numbers.push(objectNumber);
        taken.set(carrier, numbers);
      }
    }
    // The scan finds the streams in file order, so from the last to the first every later copy is decided before the copies it replaces.
    const reachable = allocate(Uint8Array, this.objectStreams.length, 'the object streams an entry reaches');
    const replaced = new Set<number>();
    for (let carrier = this.objectStreams.length - 1; carrier >= 0; carrier--) {
      const stream = this.objectStreams[carrier];
      if (stream !== undefined && latest.get(stream.objectNumber) === stream.location && !replaced.has(stream.objectNumber)) {
        reachable[carrier] = 1;
        for (const objectNumber of taken.get(carrier) ?? []) {
          replaced.add(objectNumber);
        }
      }
    }
    return reachable;
  }

  /**
   * The cross-reference entry of each object's latest copy that an entry can name, and the objects whose copies differ or that also have unreadable copies.
   * A member of an object stream that a later object of the same number replaced has no entry of its own: an earlier copy of the member is used, or the object is recorded as unreadable when it has no other.
   * A copy differs from the latest when their digests differ. Copies with equal digests are read again and compared, since equal digests do not prove equal values.
   */
  rank(): Ranking {
    const meter = currentMeter();
    const ambiguous: Array<number> = [];
    // Pairs of rows, an earlier copy and the latest copy of the same object, whose digests are equal.
    const earlier: Array<number> = [];
    const latest: Array<number> = [];
    const order = this.copies.byObject();
    const reachable = this.reachableStreams();
    const usable = (row: number): boolean => {
      const carrier = this.copies.carrier(row);
      return carrier === TOP_LEVEL || reachable[carrier] === 1;
    };
    // The rows come in increasing order of object number, so the index is made for the objects counted here and each entry is written into it as its object is ranked.
    let objects = 0;
    let highest = -1;
    for (const row of order) {
      const objectNumber = this.copies.objectNumber(row);
      if (objectNumber !== highest && usable(row)) {
        objects++;
        highest = objectNumber;
      }
    }
    const index = ObjectIndex.ascending(highest + 1, objects);
    for (let first = 0; first < order.length;) {
      const objectNumber = this.copies.objectNumber(order[first] ?? 0);
      let end = first + 1;
      while (end < order.length && this.copies.objectNumber(order[end] ?? 0) === objectNumber) {
        end++;
      }
      const rows = order.subarray(first, end);
      first = end;
      // The latest copy is the one at the greatest position, and the one found first among copies at that position.
      let latestRow = -1;
      let newest: Copy | undefined;
      for (const row of rows) {
        if (!usable(row)) {
          continue;
        }
        const copy = this.copies.get(row);
        if (newest === undefined || this.position(copy) > this.position(newest)) {
          latestRow = row;
          newest = copy;
        }
      }
      if (newest === undefined) {
        this.unreadable.add(objectNumber);
        continue;
      }
      index.append(objectNumber, newest.carrier === TOP_LEVEL ? IN_FILE : COMPRESSED, newest.location, newest.generation);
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
        // Top-level copies are compared by their bytes in the file first, which the scan keeps; spans of different lengths hold different bytes.
        if (
          copy.carrier === TOP_LEVEL &&
          newest.carrier === TOP_LEVEL &&
          spanLength(copy) === spanLength(newest) &&
          sameBytes(this.fileChunks(copy), this.fileChunks(newest), spanLength(copy), meter)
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
    return { index, objects, ambiguous: ambiguous.toSorted((left, right) => left - right) };
  }

  /**
   * The objects with a pair of copies, `earlier[i]` and `latest[i]`, whose values differ although their digests are equal.
   * Each object stream holding a copy in a pair is decoded once more, in the order the scan found them, and a pair is compared when the later of its two streams is decoded. A copy in an earlier stream is read from its span's bytes, kept from that stream's decode until the last pair that reads it is compared.
   * Pairs are taken in order of their later stream, then of their streams and spans, so that a pair of spans recurring across objects is compared once.
   */
  private confirm(earlier: ReadonlyArray<number>, latest: ReadonlyArray<number>): Set<number> {
    const { copies } = this;
    const rowsOf = (index: number): readonly [number, number] => [earlier[index] ?? 0, latest[index] ?? 0];
    // The stream whose decode completes a pair: the later of its two, or TOP_LEVEL when both copies are top-level.
    const laterOf = (index: number): number => Math.max(copies.carrier(earlier[index] ?? 0), copies.carrier(latest[index] ?? 0));
    const order = Array.from(earlier, (_, index) => index).toSorted((left, right) => {
      const [leftEarlier, leftLatest, rightEarlier, rightLatest] = [earlier[left] ?? 0, latest[left] ?? 0, earlier[right] ?? 0, latest[right] ?? 0];
      return (
        laterOf(left) - laterOf(right) ||
        copies.carrier(leftLatest) - copies.carrier(rightLatest) ||
        copies.carrier(leftEarlier) - copies.carrier(rightEarlier) ||
        copies.start(leftLatest) - copies.start(rightLatest) ||
        copies.start(leftEarlier) - copies.start(rightEarlier)
      );
    });
    // The copies in streams before a pair's later one, which are kept, sorted by stream and start, and how many pairs read each stream's kept spans.
    const keptRows: Array<number> = [];
    const readers = new Map<number, number>();
    const streams = new Set<number>();
    for (const index of order) {
      const later = laterOf(index);
      for (const row of rowsOf(index)) {
        const carrier = copies.carrier(row);
        if (carrier !== TOP_LEVEL) {
          streams.add(carrier);
        }
        if (carrier !== TOP_LEVEL && carrier < later) {
          keptRows.push(row);
          readers.set(carrier, (readers.get(carrier) ?? 0) + 1);
        }
      }
    }
    const sortedKept = keptRows.toSorted((left, right) => copies.carrier(left) - copies.carrier(right) || copies.start(left) - copies.start(right));
    const replay = new Replay(this);
    const differing = new Set<number>();
    let previous: { earlier: Copy; latest: Copy; equal: boolean } | undefined;
    let position = 0;
    let keptPosition = 0;
    for (const stream of [TOP_LEVEL, ...[...streams].toSorted((left, right) => left - right)]) {
      if (stream !== TOP_LEVEL) {
        const { data } = this.decodeAgain(stream);
        replay.decoded(stream, data);
        const from = keptPosition;
        while (keptPosition < sortedKept.length && copies.carrier(sortedKept[keptPosition] ?? 0) === stream) {
          keptPosition++;
        }
        if (keptPosition > from) {
          replay.keep(
            stream,
            new KeptSpans(
              data,
              sortedKept.slice(from, keptPosition).map(row => copies.get(row)),
            ),
          );
        }
      }
      for (; position < order.length && laterOf(order[position] ?? 0) === stream; position++) {
        const index = order[position] ?? 0;
        const [copy, newest] = rowsOf(index).map(row => copies.get(row));
        if (copy === undefined || newest === undefined) {
          continue;
        }
        if (!differing.has(copy.objectNumber)) {
          const repeated =
            previous !== undefined &&
            previous.earlier.carrier === copy.carrier &&
            previous.earlier.start === copy.start &&
            previous.latest.carrier === newest.carrier &&
            previous.latest.start === newest.start;
          const equal = repeated ? previous?.equal === true : replay.equal(copy, newest);
          previous = { earlier: copy, latest: newest, equal };
          if (!equal) {
            differing.add(copy.objectNumber);
          }
        }
        // A stream's kept spans are dropped once every pair that reads them is compared.
        for (const side of [copy, newest]) {
          const left = (readers.get(side.carrier) ?? 0) - 1;
          if (side.carrier !== TOP_LEVEL && side.carrier < stream) {
            readers.set(side.carrier, left);
            if (left === 0) {
              replay.release(side.carrier);
            }
          }
        }
      }
    }
    return differing;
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
    const lexer = new Lexer({ bytes, base: 0, final: true }, 0, quiet(this.context));
    try {
      return parseObject(lexer, this.context.maxNesting, fileValueLimit(this.context));
    } finally {
      chargeLexer(currentMeter(), lexer);
    }
  }

  /** A copy's span in the file, a segment or page at a time. */
  fileChunks(copy: Copy): Iterable<Uint8Array> {
    return this.source.chunks(copy.start, copy.end);
  }

  private quietContext(): RecoveryContext {
    return { ...this.context, ...quiet(this.context) };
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

/**
 * Rebuilds the cross-reference information by scanning the file for "n g obj" headers, trailers and object streams.
 * Refuses an encrypted file with EncryptedDocumentError when any trailer the scan finds has an Encrypt entry, so that no trailer it returns has one.
 * A later copy of an object outranks an earlier one; pdfwright reports differing copies as ambiguous and uses the latest only when recovery: 'latest' is selected.
 * Each copy is kept as the digest of its value and where its span is, so a reconstruction holds neither parsed values nor decoded object streams beyond the one it reads; copies with equal digests are read again to compare them, keeping the bytes of their spans in object streams.
 */
export const reconstructIndex = (input: ByteSource, context: RecoveryContext): Reconstruction => {
  const holders = loadHolders();
  const copies = holders?.copies;
  const before = copies?.rawBytes ?? 0;
  const scanner = new Scanner(input, context);
  const detach = holders?.holdScanIndex(scanner.endstreams);
  try {
    return reconstructWith(scanner, context);
  } finally {
    // The copies' rows and the scan's index are let go once the index is built from them.
    detach?.();
    copies?.release(copies.rawBytes - before);
  }
};

const reconstructWith = (scanner: Scanner, context: RecoveryContext): Reconstruction => {
  scanner.scan();
  // ISO 32000-1:2008, 7.6.1: an Encrypt entry makes the document encrypted, and its object streams cannot be decoded without decrypting them, so encryption is checked first.
  refuseEncryption(scanner.trailers);
  const links = scanner.members();
  reportExtendsCycles(links, context);
  const { index, objects, ambiguous } = scanner.rank();
  const unreadable = [...scanner.unreadable].filter(objectNumber => index.get(objectNumber).type === ABSENT);
  return {
    index,
    trailers: scanner.trailers,
    catalogs: scanner.catalogs,
    ambiguous,
    unreadable: unreadable.toSorted((left, right) => left - right),
    objects,
    objectStreams: links.length,
  };
};
