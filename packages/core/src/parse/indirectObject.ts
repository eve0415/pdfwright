import type { WorkBudget } from '../error/workBudget.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfObject } from '../object/pdfObject.ts';
import type { StreamBytes } from '../object/streamBytes.ts';
import type { ByteSource } from './byteSource.ts';
import type { EndstreamIndex } from './endstreamIndex.ts';
import type { LexContext, LexWindow, Token } from './lexer.ts';
import type { LoadWarning } from './loadWarning.ts';
import type { FileParseLimits } from './parseObject.ts';

import { ParseError } from '../error/parseError.ts';

import { isWhitespace } from './characterClass.ts';
import { Lexer } from './lexer.ts';
import { HeldWarnings } from './loadWarning.ts';
import { chargeLexer, fileValueLimit, parseObject } from './parseObject.ts';
import { WindowEndError } from './windowEndError.ts';

/** Where an indirect object's bytes are: absolute offsets in the file. `clean` is false when parsing it raised a warning. */
export interface FileSource {
  readonly kind: 'file';
  readonly objectStart: number;
  readonly valueStart: number;
  readonly valueEnd: number;
  readonly objectEnd: number;
  readonly stream?: { readonly dictionaryEnd: number; readonly dataStart: number; readonly dataEnd: number };
  readonly clean: boolean;
}

export interface ParsedIndirectObject {
  readonly objectNumber: number;
  readonly generation: number;
  readonly value: PdfObject;
  readonly source: FileSource;
}

export interface IndirectObjectContext extends LexContext, FileParseLimits {
  /** Resolves an indirect stream Length (ISO 32000-1:2008, 7.3.10, EXAMPLE 3); undefined when it cannot be resolved. */
  readonly resolveLength?: (objectNumber: number, generation: number) => number | undefined;
  /** An index of the whole source's endstream keywords and runs of white space, for finding where a stream whose Length does not hold ends and reusing what earlier searches kept; without it, the parse searches its window. */
  readonly endstreams?: EndstreamIndex;
  /**
   * The source the window was taken from. Stream data is then taken from it rather than from the window, as a view of the segment that holds it or as one copy when it spans segments.
   * With a Length that holds, the bytes after the data are read from the source at their own offset, each once however the segments split them, so that no window has to hold the data or the white space after it.
   */
  readonly source?: ByteSource;
  /** 'skip' leaves a stream's data empty, for a reader that needs only the dictionary and where the data is; 'read', the default, reads it. */
  readonly data?: 'read' | 'skip';
}

const ENDSTREAM = [0x65, 0x6e, 0x64, 0x73, 0x74, 0x72, 0x65, 0x61, 0x6d];

const isKeyword = (token: Token, keyword: string): boolean => token.kind === 'keyword' && token.keyword === keyword;

const matchesAt = (lexer: Lexer, position: number, pattern: ReadonlyArray<number>): boolean => {
  for (let index = 0; index < pattern.length; index++) {
    if (lexer.atEnd(position + index) || lexer.bytes[position + index] !== pattern[index]) {
      return false;
    }
  }
  return true;
};

// ISO 32000-1:2008, 7.3.10: "The definition of an indirect object in a PDF file shall consist of its object number and generation number (separated by white space), followed by the value of the object bracketed between the keywords obj and endobj."
interface ObjectHeader {
  objectNumber: number;
  generation: number;
}

const readHeader = (lexer: Lexer): ObjectHeader => {
  const { start } = lexer.peek();
  const number = lexer.next();
  const generation = lexer.next();
  const keyword = lexer.next();
  if (number.kind !== 'integer' || generation.kind !== 'integer' || !isKeyword(keyword, 'obj') || number.value < 0 || generation.value < 0) {
    throw new ParseError('expected an object header', lexer.base + start);
  }
  return { objectNumber: number.value, generation: generation.value };
};

// ISO 32000-1:2008, 7.3.8.1: "The keyword stream that follows the stream dictionary shall be followed by an end-of-line marker consisting of either a CARRIAGE RETURN and a LINE FEED or just a LINE FEED, and not by a CARRIAGE RETURN alone."
const dataStartAfter = (lexer: Lexer, keywordEnd: number): number => {
  let position = keywordEnd;
  // Readers skip spaces and tabs a writer put between the keyword and the end-of-line marker.
  while (!lexer.atEnd(position) && (lexer.bytes[position] === 0x20 || lexer.bytes[position] === 0x09)) {
    position++;
  }
  const first = lexer.atEnd(position) ? undefined : lexer.bytes[position];
  if (first !== 0x0a && first !== 0x0d) {
    lexer.warn({ code: 'stream-keyword-eol', detail: 'the keyword stream is not followed by an end-of-line marker' }, keywordEnd);
    return keywordEnd;
  }
  if (position > keywordEnd) {
    lexer.warn({ code: 'stream-keyword-eol', detail: 'white space separates the keyword stream from its end-of-line marker' }, keywordEnd);
  }
  if (first === 0x0a) {
    return position + 1;
  }
  if (!lexer.atEnd(position + 1) && lexer.bytes[position + 1] === 0x0a) {
    return position + 2;
  }
  lexer.warn({ code: 'stream-keyword-cr', detail: 'the keyword stream is followed by a CARRIAGE RETURN alone' }, position);
  return position + 1;
};

// ISO 32000-1:2008, 7.3.8.2, Table 5, Length: "The number of bytes from the beginning of the line following the keyword stream to the last byte just before the keyword endstream. (There may be an additional EOL marker, preceding endstream, that is not included in the count".
// Where the white space after the data ends, whether endstream starts there, and the bytes of white space read to find out that are left to charge: none with an index, which charges what it reads.
interface DataEnding {
  readonly position: number;
  readonly found: boolean;
  readonly read: number;
}

const endstreamAfterData = (lexer: Lexer, dataEnd: number, endstreams: EndstreamIndex | undefined, meter: WorkBudget): DataEnding => {
  if (endstreams !== undefined) {
    // The bytes where the Length points are read from the index's source, so that a window grows to hold them only once endstream is known to start there.
    const { source } = endstreams;
    let at = lexer.base + dataEnd;
    if (source.byteAt(at) === 0x0d) {
      at++;
    }
    if (source.byteAt(at) === 0x0a) {
      at++;
    }
    const keyword = endstreams.blankEnd(at, meter).end;
    const found = ENDSTREAM.every((byte, index) => source.byteAt(keyword + index) === byte) && matchesAt(lexer, keyword - lexer.base, ENDSTREAM);
    return { position: keyword - lexer.base, found, read: 0 };
  }
  let position = dataEnd;
  if (!lexer.atEnd(position) && lexer.bytes[position] === 0x0d) {
    position++;
  }
  if (!lexer.atEnd(position) && lexer.bytes[position] === 0x0a) {
    position++;
  }
  while (!lexer.atEnd(position) && isWhitespace(lexer.bytes[position] ?? 0)) {
    position++;
  }
  return { position, found: matchesAt(lexer, position, ENDSTREAM), read: position - dataEnd };
};

const declaredLength = (dictionary: PdfDictionaryEntries, context: IndirectObjectContext): number | undefined => {
  const length = dictionary.get(Uint8Array.of(0x4c, 0x65, 0x6e, 0x67, 0x74, 0x68));
  if (length?.kind === 'reference') {
    return context.resolveLength?.(length.objectNumber, length.generation);
  }
  return length?.kind === 'integer' && length.value >= 0 ? length.value : undefined;
};

interface StreamExtent {
  dataStart: number;
  dataEnd: number;
  endstreamEnd: number;
}

const ENDOBJ = [0x65, 0x6e, 0x64, 0x6f, 0x62, 0x6a];

const followedByEndobj = (lexer: Lexer, endstream: number): boolean => {
  let position = endstream + ENDSTREAM.length;
  while (!lexer.atEnd(position) && isWhitespace(lexer.bytes[position] ?? 0)) {
    position++;
  }
  return matchesAt(lexer, position, ENDOBJ);
};

const noEndstream = (dataStart: number): ParseError => new ParseError('stream data has no endstream keyword', dataStart);

// Readers recover a stream whose Length is missing or wrong by searching for endstream. Data can contain the bytes "endstream", so of the first two occurrences the one followed by endobj is preferred, else the first.
// Without an index of the source, the window is searched forward from the data, and each byte the search reads is charged.
const searchEndstream = (lexer: Lexer, dataStart: number, context: IndirectObjectContext, meter: WorkBudget): number => {
  if (context.endstreams !== undefined) {
    const found = context.endstreams.search(lexer.base + dataStart, meter);
    if (found === undefined || lexer.atEnd(found - lexer.base + ENDSTREAM.length - 1)) {
      throw noEndstream(lexer.base + dataStart);
    }
    return found - lexer.base;
  }
  const { bytes } = lexer;
  const found: Array<number> = [];
  let searched = dataStart;
  for (let position = bytes.indexOf(ENDSTREAM[0] ?? 0, dataStart); found.length < 2; position = bytes.indexOf(ENDSTREAM[0] ?? 0, position + 1)) {
    if (position < 0) {
      lexer.atEnd(bytes.length);
      searched = bytes.length;
      break;
    }
    if (matchesAt(lexer, position, ENDSTREAM)) {
      searched = position + ENDSTREAM.length;
      if (followedByEndobj(lexer, position)) {
        meter.charge(searched - dataStart);
        return position;
      }
      found.push(position);
    }
  }
  meter.charge(searched - dataStart);
  const [first] = found;
  if (first === undefined) {
    throw noEndstream(lexer.base + dataStart);
  }
  return first;
};

// The end of the data before the endstream keyword at `keyword`: one end-of-line marker before endstream is not part of the data (Table 5, Length).
const dataEndBefore = (byteAt: (offset: number) => number | undefined, dataStart: number, keyword: number): number => {
  let dataEnd = keyword;
  if (dataEnd > dataStart && byteAt(dataEnd - 1) === 0x0a) {
    dataEnd--;
  }
  if (dataEnd > dataStart && byteAt(dataEnd - 1) === 0x0d) {
    dataEnd--;
  }
  return dataEnd;
};

const warnRecovered = (lexer: Lexer, length: number | undefined, dataStart: number, found: number): void => {
  const declared = length === undefined ? 'missing or unresolvable' : String(length);
  lexer.warn({ code: 'stream-length-recovered', detail: `stream Length ${declared}, found ${String(found)} bytes before endstream` }, dataStart);
};

const streamExtent = (
  lexer: Lexer,
  { dataStart, length }: { readonly dataStart: number; readonly length: number | undefined },
  context: IndirectObjectContext,
  meter: WorkBudget,
): StreamExtent => {
  if (length !== undefined) {
    const endstream = endstreamAfterData(lexer, dataStart + length, context.endstreams, meter);
    if (endstream.found) {
      return { dataStart, dataEnd: dataStart + length, endstreamEnd: endstream.position + ENDSTREAM.length };
    }
    // The white space read where the Length points, which does not end the data there, is charged; an index charges for blocks it reads and skips the blocks it kept.
    meter.charge(endstream.read);
  }
  const found = searchEndstream(lexer, dataStart, context, meter);
  const dataEnd = dataEndBefore(offset => lexer.bytes[offset], dataStart, found);
  warnRecovered(lexer, length, dataStart, dataEnd - dataStart);
  return { dataStart, dataEnd, endstreamEnd: found + ENDSTREAM.length };
};

// Readers accept an object whose endobj is missing when the next thing is another object, a cross-reference section, a trailer or the end of the file.
const startsNextStructure = (lexer: Lexer, token: Token): boolean => {
  if (token.kind === 'eof' || isKeyword(token, 'xref') || isKeyword(token, 'trailer') || isKeyword(token, 'startxref')) {
    return true;
  }
  if (token.kind !== 'integer') {
    return false;
  }
  const resume = lexer.position;
  lexer.next();
  const generation = lexer.next();
  const keyword = lexer.next();
  lexer.seek(resume);
  return generation.kind === 'integer' && isKeyword(keyword, 'obj');
};

// ISO 32000-1:2008, 7.3.10: endobj closes the object; the end of the object, local to the lexer's window, is returned.
const closeObject = (lexer: Lexer, valueEnd: number): number => {
  const closing = lexer.peek();
  if (isKeyword(closing, 'endobj')) {
    return lexer.next().end;
  }
  if (startsNextStructure(lexer, closing)) {
    lexer.warn({ code: 'missing-endobj', detail: 'the object has no endobj keyword' }, closing.start);
    return valueEnd;
  }
  throw new ParseError('expected endobj', lexer.base + closing.start);
};

interface Ending {
  readonly endstreamEnd: number;
  readonly objectEnd: number;
}

// A token read from the source, with its offsets in the source.
type SourceToken = Pick<Token, 'kind'> & { readonly keyword: string | undefined; readonly start: number; readonly end: number };

// Reads the token at `offset`, which white space and comments do not precede: in `window` while it is a copy that holds it, and otherwise from the source.
// A read that runs out of a window is charged only by the read that succeeds, so each byte of the token is charged once however many windows it took.
const tokenAt = (source: ByteSource, window: LexWindow, offset: number, context: LexContext, meter: WorkBudget): SourceToken => {
  const read = (bytes: LexWindow, local: number, readContext: LexContext): SourceToken => {
    const lexer = new Lexer(bytes, local, readContext);
    let charged = true;
    try {
      const token = lexer.next();
      return { kind: token.kind, keyword: token.kind === 'keyword' ? token.keyword : undefined, start: lexer.base + token.start, end: lexer.base + token.end };
    } catch (error: unknown) {
      charged = !(error instanceof WindowEndError);
      throw error;
    } finally {
      if (charged) {
        chargeLexer(meter, lexer);
      }
    }
  };
  const local = offset - window.base;
  if (window.copied === true && local >= 0 && local < window.bytes.length) {
    const warnings = new HeldWarnings();
    try {
      const token = read(window, local, {
        ...context,
        warn: warning => {
          warnings.add(warning);
        },
      });
      warnings.replay(warning => {
        context.warn(warning);
      });
      return token;
    } catch (error: unknown) {
      if (!(error instanceof WindowEndError)) {
        throw error;
      }
    }
  }
  return source.parseAt(offset, context, meter, read);
};

// The end of the white space and comments from `offset` on, each byte of which is read once and charged once.
const blankEnd = (source: ByteSource, offset: number, meter: WorkBudget): number => {
  const end = source.blankEnd(offset, true);
  meter.charge(end - offset);
  return end;
};

/**
 * Reads the ending of stream data that ends at `dataEnd` in `window` from the source, scanning each byte once across segments, so that no window has to hold the ending; undefined when endstream does not follow the data there.
 * It reads what a parse of one window reads and charges what that parse charges, and charges as well the white space after the end-of-line marker before endstream; `endstreams` charges the blocks of a long run of it as it reads them, and when endstream does not follow it, only those are charged.
 */
const endingInSource = (
  source: ByteSource,
  window: LexWindow,
  dataEnd: number,
  { context, meter, endstreams }: { readonly context: LexContext; readonly meter: WorkBudget; readonly endstreams: EndstreamIndex | undefined },
): Ending | undefined => {
  // ISO 32000-1:2008, 7.3.8.1: an end-of-line marker may follow the data before endstream, and Table 5 leaves it out of Length.
  let position = window.base + dataEnd;
  if (source.byteAt(position) === 0x0d) {
    position++;
  }
  if (source.byteAt(position) === 0x0a) {
    position++;
  }
  const reach = endstreams?.blankEnd(position, meter);
  const keyword = reach?.end ?? source.blankEnd(position, false);
  const found = ENDSTREAM.every((byte, index) => source.byteAt(keyword + index) === byte);
  if (reach === undefined || found) {
    // A Length that holds is charged its white space as a parse without the index charges it, less what the index charged for it.
    meter.charge(Math.max(0, keyword - position - (reach?.read ?? 0)));
  }
  if (!found) {
    return undefined;
  }
  return endingAfter(source, window, keyword + ENDSTREAM.length, { context, meter, endstreams: undefined });
};

/**
 * Reads from the source what follows the endstream keyword that ends at `endstreamEnd`.
 * With `endstreams`, the white space and comments before each token can be shared by streams that search their way to the same keyword.
 */
const endingAfter = (
  source: ByteSource,
  window: LexWindow,
  endstreamEnd: number,
  { context, meter, endstreams }: { readonly context: LexContext; readonly meter: WorkBudget; readonly endstreams: EndstreamIndex | undefined },
): Ending => {
  const blank = (offset: number): number => {
    if (endstreams === undefined) {
      return blankEnd(source, offset, meter);
    }
    return endstreams.commentEnd(offset, meter).end;
  };
  // ISO 32000-1:2008, 7.3.10: endobj closes the object, and a missing one is repaired where the next structure starts.
  const closing = tokenAt(source, window, blank(endstreamEnd), context, meter);
  if (closing.kind === 'keyword' && closing.keyword === 'endobj') {
    return { endstreamEnd, objectEnd: closing.end };
  }
  let next = closing.kind === 'eof' || (closing.kind === 'keyword' && ['xref', 'trailer', 'startxref'].includes(closing.keyword ?? ''));
  if (closing.kind === 'integer') {
    const generation = tokenAt(source, window, blank(closing.end), context, meter);
    const obj = tokenAt(source, window, blank(generation.end), context, meter);
    next = generation.kind === 'integer' && obj.kind === 'keyword' && obj.keyword === 'obj';
  }
  if (!next) {
    throw new ParseError('expected endobj', closing.start);
  }
  context.warn({ code: 'missing-endobj', detail: 'the object has no endobj keyword', offset: closing.start });
  return { endstreamEnd, objectEnd: endstreamEnd };
};

// The object number once its header is read, for warnings, and whether any warning was reported.
interface ParseState {
  objectNumber: number | undefined;
  clean: boolean;
}

/**
 * Parses the indirect object whose header starts at `local` in `window`, charging the parse to `meter` also when it fails, with the bytes read searching for the endstream keyword of a stream whose Length does not hold.
 * Without `source`, the white space before an endstream keyword that the Length finds is not charged.
 */
export const parseIndirectObject = (window: LexWindow, local: number, context: IndirectObjectContext, meter: WorkBudget): ParsedIndirectObject => {
  const state: ParseState = { objectNumber: undefined, clean: true };
  const lexer = new Lexer(window, local, {
    ...context,
    warn: (warning: LoadWarning): void => {
      state.clean = false;
      context.warn(state.objectNumber === undefined ? warning : { ...warning, objectNumber: state.objectNumber });
    },
  });
  try {
    return parseFrom(lexer, window, { context, state, meter });
  } finally {
    chargeLexer(meter, lexer);
  }
};

const parseFrom = (
  lexer: Lexer,
  window: LexWindow,
  { context, state, meter }: { readonly context: IndirectObjectContext; readonly state: ParseState; readonly meter: WorkBudget },
): ParsedIndirectObject => {
  lexer.skipWhitespace();
  const objectStart = lexer.position;
  const header = readHeader(lexer);
  state.objectNumber = header.objectNumber;
  const { start: valueStart } = lexer.peek();
  const direct = parseObject(lexer, context.maxNesting, fileValueLimit(context));
  let value: PdfObject = direct;
  let valueEnd = lexer.position;
  let stream: FileSource['stream'];
  const afterValue = lexer.peek();
  const { base } = lexer;
  if (isKeyword(afterValue, 'stream')) {
    if (direct.kind !== 'dictionary') {
      throw new ParseError('a stream must follow a dictionary', base + afterValue.start);
    }
    const dataStart = dataStartAfter(lexer, afterValue.end);
    const length = declaredLength(direct.entries, context);
    const { source: whole, endstreams } = context;
    // The object read from the source, its data ending at the absolute offset `dataEnd`.
    const fromSource = (source: ByteSource, dataEnd: number, ending: Ending): ParsedIndirectObject => {
      const read: FileSource['stream'] = { dictionaryEnd: base + valueEnd, dataStart: base + dataStart, dataEnd };
      const span = {
        kind: 'file',
        objectStart: base + objectStart,
        valueStart: base + valueStart,
        valueEnd: ending.endstreamEnd,
        objectEnd: ending.objectEnd,
      } as const;
      return {
        ...header,
        value: {
          kind: 'stream',
          dictionary: direct.entries,
          data: context.data === 'skip' ? new Uint8Array() : source.streamBytes(read.dataStart, dataEnd, meter),
        },
        source: { ...span, stream: read, clean: state.clean },
      };
    };
    const ending =
      whole === undefined || length === undefined
        ? undefined
        : endingInSource(whole, window, dataStart + length, { context: lexer.context, meter, endstreams });
    if (whole !== undefined && length !== undefined && ending !== undefined) {
      return fromSource(whole, base + dataStart + length, ending);
    }
    // With an index, a stream whose Length does not hold is read from the source too, so that no window has to grow to its endstream.
    if (whole !== undefined && endstreams !== undefined) {
      const keyword = endstreams.search(base + dataStart, meter);
      if (keyword === undefined) {
        throw noEndstream(base + dataStart);
      }
      const dataEnd = dataEndBefore(offset => whole.byteAt(offset), base + dataStart, keyword);
      warnRecovered(lexer, length, dataStart, dataEnd - base - dataStart);
      return fromSource(whole, dataEnd, endingAfter(whole, window, keyword + ENDSTREAM.length, { context: lexer.context, meter, endstreams }));
    }
    const extent = streamExtent(lexer, { dataStart, length }, context, meter);
    let data: StreamBytes;
    if (context.data === 'skip') {
      data = new Uint8Array();
    } else if (whole !== undefined) {
      data = whole.streamBytes(base + extent.dataStart, base + extent.dataEnd, meter);
    } else {
      // Data from a copied window is copied out, so that keeping the object does not keep the whole window alive.
      if (lexer.copied) {
        meter.charge(extent.dataEnd - extent.dataStart);
      }
      data = lexer.copied ? lexer.bytes.slice(extent.dataStart, extent.dataEnd) : lexer.bytes.subarray(extent.dataStart, extent.dataEnd);
    }
    value = { kind: 'stream', dictionary: direct.entries, data };
    stream = { dictionaryEnd: base + valueEnd, dataStart: base + extent.dataStart, dataEnd: base + extent.dataEnd };
    lexer.seek(extent.endstreamEnd);
    valueEnd = extent.endstreamEnd;
  }
  const objectEnd = closeObject(lexer, valueEnd);
  const extent = {
    kind: 'file',
    objectStart: base + objectStart,
    valueStart: base + valueStart,
    valueEnd: base + valueEnd,
    objectEnd: base + objectEnd,
  } as const;
  const { clean } = state;
  const source: FileSource = stream === undefined ? { ...extent, clean } : { ...extent, stream, clean };
  return { ...header, value, source };
};
