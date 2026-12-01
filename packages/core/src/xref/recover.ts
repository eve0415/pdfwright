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
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { deepEqual } from '../object/deepEqual.ts';
import { pdfName } from '../object/pdfObject.ts';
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

interface Candidate {
  readonly entry: XrefEntry;
  /** File position that ranks copies: later wins. Object-stream members rank at their stream's position. */
  readonly position: number;
  readonly bytes: Uint8Array;
  /** The parsed value, for comparing copies whose bytes differ. */
  readonly value: () => PdfObject;
}

const OBJ = [0x6f, 0x62, 0x6a];
const TRAILER = [0x74, 0x72, 0x61, 0x69, 0x6c, 0x65, 0x72];
const TYPE = pdfName('Type').bytes;
const PAGES = pdfName('Pages').bytes;

// A context per use, so that interned names do not outlive it.
const quiet = (maxTokenBytes: number): LexContext => ({
  maxTokenBytes,
  warn: (): void => {
    // The scan only locates objects; they are parsed again, with warnings, when used.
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

// Compares two copies' bytes, charging each byte compared to `meter`. Members that share a span share one view of it, and views of one range compare equal without a walk.
const sameBytes = (left: Uint8Array, right: Uint8Array, meter: WorkBudget): boolean => {
  if (left === right || (left.buffer === right.buffer && left.byteOffset === right.byteOffset && left.length === right.length)) {
    return true;
  }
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

/** A member span of one object stream as recovery read it: its bytes, its value or undefined when it does not parse, and the warnings its parse gave. */
interface SpanReading {
  readonly bytes: Uint8Array;
  readonly value: PdfObject | undefined;
  readonly warnings: ReadonlyArray<LoadWarning>;
  /** What the parse charged to the operation. */
  readonly charged: number;
}

class Scanner {
  private readonly source: ByteSource;
  private readonly bytes: Uint8Array;
  private readonly context: ObjectStreamContext;
  readonly candidates = new Map<number, Array<Candidate>>();
  readonly trailers: Array<PdfDictionaryEntries> = [];
  readonly catalogs: Array<number> = [];
  readonly objectStreams: Array<{ object: ParsedIndirectObject; candidate: Candidate }> = [];
  /** Object numbers with copies that cannot be parsed or decoded, including object-stream members. */
  readonly unreadable = new Set<number>();

  private readonly endstreams: ReadonlyArray<IndexedEndstream>;

  constructor(source: ByteSource, context: ObjectStreamContext) {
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

  private add(candidate: Candidate): void {
    const list = this.candidates.get(candidate.entry.objectNumber);
    if (list === undefined) {
      this.candidates.set(candidate.entry.objectNumber, [candidate]);
    } else {
      list.push(candidate);
    }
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
    const candidate: Candidate = {
      entry: { objectNumber, type: 'file', location: header, generation },
      position: header,
      bytes: this.bytes.subarray(source.valueStart, source.valueEnd),
      value: () => value,
    };
    const type = typeName(value);
    if (type === 'XRef' && value.kind === 'stream') {
      this.trailers.push(value.dictionary);
    }
    if (type === 'ObjStm') {
      this.objectStreams.push({ object, candidate });
    } else {
      this.add(candidate);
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

  // Parses the span of member `index`, reporting its warnings as parseMember does and keeping them for the other members that share the span.
  private readSpan(stream: DecodedObjectStream, objectNumber: number, index: number): SpanReading {
    const member = stream.members[index];
    const bytes = stream.data.subarray(member?.start ?? 0, member?.end ?? 0);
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
    try {
      const value = parseMember(stream, { objectNumber, index }, context, meter);
      return { bytes, value, warnings, charged: meter.used - before };
    } catch (error: unknown) {
      if (!(error instanceof ParseError)) {
        throw error;
      }
      return { bytes, value: undefined, warnings, charged: meter.used - before };
    }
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

  // Members of every object stream found rank at the stream's position. Members that share a span hold the value of one parse of it.
  members(): Array<DecodedObjectStream> {
    const decoded: Array<DecodedObjectStream> = [];
    for (const { object, candidate } of this.objectStreams) {
      const stream = this.decode(object);
      if (stream === undefined) {
        continue;
      }
      this.add(candidate);
      decoded.push(stream);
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
        const { value } = reading;
        if (value === undefined) {
          this.unreadable.add(member.objectNumber);
        } else {
          const entry: XrefEntry = { objectNumber: member.objectNumber, type: 'compressed', location: object.objectNumber, generation: index };
          this.add({ entry, position: candidate.position, bytes: reading.bytes, value: () => value });
        }
      }
    }
    return decoded;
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

const reportExtendsCycles = (streams: ReadonlyArray<DecodedObjectStream>, context: ObjectStreamContext): void => {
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
 * A later copy of an object outranks an earlier one; pdfwright reports differing copies as ambiguous and uses the latest only when recovery: 'latest' is selected.
 */
export const reconstructIndex = (input: ByteSource, context: ObjectStreamContext): Reconstruction => {
  const scanner = new Scanner(input, context);
  scanner.scan();
  // ISO 32000-1:2008, 7.6.1: an Encrypt entry makes the document encrypted, and its object streams cannot be decoded without decrypting them, so encryption is checked first.
  refuseEncryption(scanner.trailers);
  const streams = scanner.members();
  reportExtendsCycles(streams, context);
  const meter = currentMeter();
  // Whether a copy differs from the latest, by the views of their bytes. A value is read from its view alone, and members sharing a span share its view, so one pair of views recurs across members and object numbers and is compared once.
  const compared = new Map<Uint8Array, Map<Uint8Array, boolean>>();
  const differs = (candidate: Candidate, latest: Candidate): boolean => {
    if (candidate.bytes === latest.bytes) {
      return false;
    }
    let row = compared.get(candidate.bytes);
    if (row === undefined) {
      row = new Map();
      compared.set(candidate.bytes, row);
    }
    let result = row.get(latest.bytes);
    if (result === undefined) {
      result = !sameBytes(candidate.bytes, latest.bytes, meter) && !deepEqual(candidate.value(), latest.value(), 'strict', meter);
      row.set(latest.bytes, result);
    }
    return result;
  };
  const ranked: Array<XrefEntry> = [];
  const ambiguous: Array<number> = [];
  for (const [objectNumber, list] of scanner.candidates) {
    const ordered = list.toSorted((left, right) => right.position - left.position);
    const [latest] = ordered;
    if (latest === undefined) {
      continue;
    }
    ranked.push(latest.entry);
    if (ordered.some(candidate => differs(candidate, latest)) || scanner.unreadable.has(objectNumber)) {
      ambiguous.push(objectNumber);
    }
  }
  const unreadable = [...scanner.unreadable].filter(objectNumber => !scanner.candidates.has(objectNumber));
  return {
    index: ObjectIndex.fromEntries(ranked),
    trailers: scanner.trailers,
    catalogs: scanner.catalogs,
    ambiguous: ambiguous.toSorted((left, right) => left - right),
    unreadable: unreadable.toSorted((left, right) => left - right),
    objects: ranked.length,
    objectStreams: streams.length,
  };
};
