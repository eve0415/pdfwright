import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfObject } from '../object/pdfObject.ts';
import type { ByteSource } from '../parse/byteSource.ts';
import type { ParsedIndirectObject } from '../parse/indirectObject.ts';
import type { LexWindow } from '../parse/lexer.ts';
import type { LexContext } from '../parse/lexer.ts';
import type { LoadWarning } from '../parse/loadWarning.ts';
import type { DecodedObjectStream, ObjectStreamContext } from './objectStream.ts';
import type { XrefEntry } from './xrefSection.ts';

import { currentMeter } from '../document/operation.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { STOP_POLL_BYTES, WorkBudget } from '../error/workBudget.ts';
import { deepEqual } from '../object/deepEqual.ts';
import { pdfName } from '../object/pdfObject.ts';
import { valueDigest } from '../object/valueDigest.ts';
import { isRegular, isWhitespace } from '../parse/characterClass.ts';
import { BLOCK_BYTES, EndstreamIndex } from '../parse/endstreamIndex.ts';
import { parseIndirectObject } from '../parse/indirectObject.ts';
import { Lexer } from '../parse/lexer.ts';
import { HeldWarnings } from '../parse/loadWarning.ts';
import { VALUE_WEIGHT, chargeLexer, fileValueLimit, parseObject } from '../parse/parseObject.ts';
import { WindowEndError } from '../parse/windowEndError.ts';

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

// ISO 32000-1:2008, 7.3.10: walks back from the keyword obj over white space, the generation, white space and the object number, which must follow a delimiter, white space or the start of the file.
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
  if (numberStart === numberEnd || !isBoundary(source.byteAt(numberStart - 1)) || numberEnd - numberStart > 10) {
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

/** The spans of one object stream that comparisons read after the stream's decoded data is dropped, copied out of it. */
class KeptSpans {
  private readonly starts: Float64Array;
  private readonly offsets: Float64Array;
  private readonly bytes: Uint8Array;

  // `copies` are copies in this stream, sorted by start.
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

// The bytes a window read from the source first holds when a parse runs out of the segment it started in, as ByteSource.parseAt copies.
const MIN_WINDOW = 4096;

/**
 * A budget that holds what one attempt at a parse charges until the attempt is kept, so that an attempt a window cut short is not charged, and charges `outer` once its charges pass what `outer` has left, so that `outer` throws its own error then.
 */
class StagedBudget extends WorkBudget {
  private readonly outer: WorkBudget;
  private charged = 0;

  constructor(outer: WorkBudget) {
    super(outer.remaining, 'max-processed-bytes', 'a staged parse passed its budget');
    this.outer = outer;
  }

  override charge(steps: number): void {
    this.used += steps;
    if (this.used > this.limit) {
      this.commit();
    }
    this.pollWhenDue();
  }

  // The stop checks of `outer` run as its charges would reach each multiple with what the attempt holds, so that a long parse is asked as it goes, and not again when the attempt is charged.
  override pollWhenDue(pending = 0): void {
    this.outer.pollWhenDue(this.used - this.charged + pending);
  }

  override poll(): void {
    this.outer.poll();
  }

  override refuse(): never {
    this.commit();
    return this.outer.refuse();
  }

  override error(): ResourceLimitError {
    return this.outer.error();
  }

  /** Charges `outer` what the attempt has charged since the last commit. */
  commit(): void {
    const steps = this.used - this.charged;
    this.charged = this.used;
    if (steps > 0) {
      this.outer.charge(steps);
    }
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
  /** Object numbers with copies that cannot be parsed or decoded, including object-stream members. */
  readonly unreadable = new Set<number>();
  // Readable copies found so far.
  private recovered = 0;

  // Where each stream whose Length does not hold ends, from an index of the reconstruction's own, which charges what it reads as the document's index does and keeps every entry until the reconstruction ends, so that it reads each block at most once.
  private readonly endstreams: EndstreamIndex;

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
   * Runs `parse` at `offset` in the segment or page that holds it, and, while it reaches the end of a window before the end of the file, again over larger windows copied from the source; stream data is read from the source, so a window holds an object only up to its data.
   * Only the attempt that completes, or that fails other than by running out of bytes, is charged, as one parse over the whole file would be; an attempt is cut short at the end of its window only after reading what that parse reads up to there, so a budget it passes that parse passes too.
   * Each copied window ends where ByteSource.nextWindowEnd says for the running operation's meter, which the attempts cut short leave as it was.
   */
  private parseWhole<T>(offset: number, parse: (window: LexWindow, local: number, context: LexContext, meter: WorkBudget) => T): T {
    const meter = currentMeter();
    let window = this.source.window(offset);
    let size = Math.max(MIN_WINDOW, 2 * (window.base + window.bytes.length - offset));
    for (;;) {
      const staged = new StagedBudget(meter);
      try {
        const result = parse(window, offset - window.base, quiet(this.context.maxTokenBytes), staged);
        staged.commit();
        return result;
      } catch (error: unknown) {
        if (!(error instanceof WindowEndError) || window.final) {
          staged.commit();
          throw error;
        }
      }
      const { bytes, base, final } = this.source.copy(offset, this.source.nextWindowEnd(offset, size, window, meter));
      window = { bytes, base, final, sourceLength: this.source.length };
      size *= 2;
    }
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
      const digits = this.source.copy(header, skipDigitsForward(this.source, header)).bytes;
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
    return { ranked, ambiguous: ambiguous.toSorted((left, right) => left - right) };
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
    const lexer = new Lexer({ bytes, base: 0, final: true }, 0, quiet(this.context.maxTokenBytes));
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
