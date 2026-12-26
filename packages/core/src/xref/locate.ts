import type { ByteSource } from '../parse/byteSource.ts';
import type { LexContext, LexLimits } from '../parse/lexer.ts';
import type { FileParseLimits } from '../parse/parseObject.ts';

import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { STOP_POLL_BYTES } from '../error/workBudget.ts';
import { pdfName } from '../object/pdfObject.ts';
import { currentMeter } from '../operation/operation.ts';
import { isRegular, isWhitespace } from '../parse/characterClass.ts';
import { BLOCK_BYTES } from '../parse/endstreamIndex.ts';
import { DEFAULT_LEX_LIMITS, Lexer, isTokenLimit } from '../parse/lexer.ts';
import { chargeLexer, DEFAULT_MAX_OBJECT_VALUES, fileValueLimit, parseObject } from '../parse/parseObject.ts';

export interface HeaderLocation {
  readonly offset: number;
  readonly version: string;
}

export interface StartxrefLocation {
  /** Offset of the keyword startxref. */
  readonly keyword: number;
  /** The byte offset the keyword gives. */
  readonly offset: number;
}

export interface SectionStart {
  readonly offset: number;
  readonly corrected: boolean;
}

const HEADER = [0x25, 0x50, 0x44, 0x46, 0x2d];
const STARTXREF = [0x73, 0x74, 0x61, 0x72, 0x74, 0x78, 0x72, 0x65, 0x66];
const EOF = [0x25, 0x25, 0x45, 0x4f, 0x46];
const XREF = [0x78, 0x72, 0x65, 0x66];
const XREF_NAME = [0x58, 0x52, 0x65, 0x66];
const HEADER_SEARCH = 1024;
const TRAILER_SEARCH = 4096;
const CORRECTION = 64;

// A context per use, so that interned names do not outlive it.
const quiet = ({ maxTokenBytes, maxObjectBytes }: LexLimits): LexContext => ({
  maxTokenBytes,
  maxObjectBytes,
  warn: (): void => {
    // Probing for structure reports nothing; the parse that follows reports what it finds.
  },
  names: new Map(),
});

const matchesAt = (bytes: Uint8Array, position: number, pattern: ReadonlyArray<number>): boolean =>
  position >= 0 && pattern.every((byte, index) => bytes[position + index] === byte);

const indexOf = (bytes: Uint8Array, pattern: ReadonlyArray<number>, from: number): number => {
  for (let position = bytes.indexOf(pattern[0] ?? 0, from); position >= 0; position = bytes.indexOf(pattern[0] ?? 0, position + 1)) {
    if (matchesAt(bytes, position, pattern)) {
      return position;
    }
  }
  return -1;
};

const lastIndexOf = (bytes: Uint8Array, pattern: ReadonlyArray<number>): number => {
  for (let position = bytes.lastIndexOf(pattern[0] ?? 0); position >= 0; position = position === 0 ? -1 : bytes.lastIndexOf(pattern[0] ?? 0, position - 1)) {
    if (matchesAt(bytes, position, pattern)) {
      return position;
    }
  }
  return -1;
};

const isDigit = (byte: number | undefined): boolean => byte !== undefined && byte >= 0x30 && byte <= 0x39;

// ISO 32000-1:2008, 7.3.3: the bytes a numeric object starts with, a digit, a sign or a period.
const startsNumber = (byte: number | undefined): boolean => isDigit(byte) || byte === 0x2b || byte === 0x2d || byte === 0x2e;

// CWE-400: a search past the fixed head or tail of the file charges each block of 1,024 bytes to the running operation before it reads it, so that it is refused at the budget rather than after reading the file.
// The first occurrence of `pattern` that starts at `from` or later.
const chargedIndexOf = (source: ByteSource, pattern: ReadonlyArray<number>, from: number): number => {
  const meter = currentMeter();
  for (let start = Math.max(from, 0); start < source.length; start += BLOCK_BYTES) {
    const end = Math.min(start + BLOCK_BYTES, source.length);
    meter.charge(end - start);
    const found = source.indexOf(pattern, start, end);
    if (found >= 0) {
      return found;
    }
  }
  return -1;
};

// ISO 32000-1:2008, 7.5.5: startxref gives the offset of the xref keyword of the last cross-reference section (7.5.8.1 for a cross-reference stream, and Table 15 for Prev); white space before the section at that offset is skipped as recovery. CWE-400: the skip has no length bound of its own, so it charges each byte it skips as it reads them a block at a time, and is refused at the budget at most one block past it. The byte that ends the run is read without a charge.
// The first offset from `offset` on that is not white space (7.2.2, Table 1), or the source's length.
const chargedBlankEnd = (source: ByteSource, offset: number): number => {
  if (!isWhitespace(source.byteAt(offset) ?? 1)) {
    return offset;
  }
  const meter = currentMeter();
  for (let start = offset; start < source.length; start += BLOCK_BYTES) {
    const end = Math.min(start + BLOCK_BYTES, source.length);
    const found = source.blankEnd(start, false, end);
    meter.charge(found - start);
    if (found < end) {
      return found;
    }
  }
  return source.length;
};

// The last occurrence of `pattern` that starts before `to`.
const chargedLastIndexOf = (source: ByteSource, pattern: ReadonlyArray<number>, to: number): number => {
  const meter = currentMeter();
  for (let end = Math.min(to, source.length); end > 0; end -= BLOCK_BYTES) {
    const start = Math.max(end - BLOCK_BYTES, 0);
    meter.charge(end - start);
    const found = source.lastIndexOf(pattern, start, end);
    if (found >= 0) {
      return found;
    }
  }
  return -1;
};

// ISO 32000-1:2008, 7.5.2: "The first line of a PDF file shall be a header consisting of the 5 characters %PDF– followed by a version number of the form 1.N, where N is a digit between 0 and 7." PDF 2.0 headers share the form, so any digit.digit version is read.
// Readers also accept a header after leading bytes, so the first 1,024 bytes and then the rest of the file are searched, the rest a block at a time and charged.
export const locateHeader = (source: ByteSource): HeaderLocation | undefined => {
  const head = source.slice(0, HEADER_SEARCH);
  let position = indexOf(head, HEADER, 0);
  if (position < 0) {
    // A header that starts in the head but ends past it is found by the rest of the search.
    position = chargedIndexOf(source, HEADER, HEADER_SEARCH - HEADER.length + 1);
  }
  if (position < 0) {
    return undefined;
  }
  const major = source.byteAt(position + 5);
  const minor = source.byteAt(position + 7);
  const version = isDigit(major) && source.byteAt(position + 6) === 0x2e && isDigit(minor) ? String.fromCodePoint(major ?? 0, 0x2e, minor ?? 0) : '';
  return { offset: position, version };
};

const readStartxref = (source: ByteSource, keyword: number, limits: LexLimits): StartxrefLocation | undefined => {
  const meter = currentMeter();
  try {
    return source.parseAt(keyword, quiet(limits), meter, (window, local, context, parseMeter) => {
      const lexer = new Lexer(window, local, context);
      try {
        lexer.next();
        const offset = lexer.next();
        return offset.kind === 'integer' && offset.value >= 0 ? { keyword, offset: offset.value } : undefined;
      } finally {
        chargeLexer(parseMeter, lexer);
      }
    });
  } catch (error: unknown) {
    if (isTokenLimit(error)) {
      return undefined;
    }
    throw error;
  }
};

// ISO 32000-1:2008, 7.5.5: "Conforming readers should read a PDF file from its end." The last startxref counts, since linearized and updated files contain earlier ones, and bytes after %%EOF are tolerated.
export const locateStartxref = (source: ByteSource, limits: LexLimits = DEFAULT_LEX_LIMITS): StartxrefLocation | undefined => {
  const tailStart = Math.max(source.length - TRAILER_SEARCH, 0);
  const position = lastIndexOf(source.slice(tailStart), STARTXREF);
  // Before the last 4,096 bytes, the rest of the source is searched backward a block at a time and charged, including a keyword that ends in those bytes.
  const keyword = position < 0 ? chargedLastIndexOf(source, STARTXREF, tailStart) : tailStart + position;
  return keyword < 0 ? undefined : readStartxref(source, keyword, limits);
};

/**
 * Whether a byte other than white space lies from `offset` to the end of the source.
 * The search for startxref charged the bytes before the last 4,096 of the source already and reads those 4,096 without a charge, so this charges nothing; CWE-834: it asks the running operation's stop checks each time it has read another STOP_POLL_BYTES, counted on its own, so that it moves no ask of the charged work after it.
 */
export const hasDataAfter = (source: ByteSource, offset: number): boolean => {
  const meter = currentMeter();
  for (let start = offset; start < source.length; start += STOP_POLL_BYTES) {
    const end = Math.min(start + STOP_POLL_BYTES, source.length);
    if (source.blankEnd(start, false, end) < end) {
      return true;
    }
    if (end - start === STOP_POLL_BYTES) {
      meter.poll();
    }
  }
  return false;
};

/** End of the %%EOF marker belonging to the located startxref, if present. */
export const locatedEofEnd = (source: ByteSource, keyword: number): number | undefined => {
  const position = indexOf(source.slice(keyword, keyword + 256), EOF, 0);
  return position < 0 ? undefined : Math.max(keyword, 0) + position + EOF.length;
};

type ProbeLimits = Pick<FileParseLimits, 'maxObjectValues' | 'maxTokenBytes' | 'maxObjectBytes'>;

const DEFAULT_PROBE_LIMITS: ProbeLimits = { maxObjectValues: DEFAULT_MAX_OBJECT_VALUES, ...DEFAULT_LEX_LIMITS };

const TYPE = pdfName('Type').bytes;

// ISO 32000-1:2008, 7.5.8.2, Table 17, Type: "shall be XRef for a cross-reference stream".
const isXrefStreamDictionary = (lexer: Lexer, limits: ProbeLimits): boolean => {
  const value = parseObject(lexer, 64, fileValueLimit(limits));
  const type = value.kind === 'dictionary' ? value.entries.get(TYPE) : undefined;
  return type?.kind === 'name' && type.bytes.length === XREF_NAME.length && matchesAt(type.bytes, 0, XREF_NAME);
};

// ISO 32000-1:2008, 7.3.10: an indirect object begins with its object number, its generation number and the keyword obj.
const objectHeaderAt = (lexer: Lexer, local: number): boolean => {
  try {
    const number = lexer.next();
    // A first token that is not an integer at the candidate rules it out before the generation is lexed, which could read a long run of white space after it.
    if (number.start !== local || number.kind !== 'integer') {
      return false;
    }
    const generation = lexer.next();
    const keyword = lexer.next();
    return generation.kind === 'integer' && keyword.kind === 'keyword' && keyword.keyword === 'obj';
  } catch (error: unknown) {
    if (isTokenLimit(error)) {
      return false;
    }
    throw error;
  }
};

const startsStreamSection = (source: ByteSource, offset: number, limits: ProbeLimits): boolean => {
  const meter = currentMeter();
  try {
    return source.parseAt(offset, quiet(limits), meter, (window, local, context, parseMeter) => {
      const lexer = new Lexer(window, local, context);
      try {
        return objectHeaderAt(lexer, local) && isXrefStreamDictionary(lexer, limits);
      } finally {
        chargeLexer(parseMeter, lexer);
      }
    });
  } catch (error: unknown) {
    // Reaching the probe's own nesting threshold rules out the candidate. Once an object header matches, the caller's token and value limits apply to its dictionary.
    if (error instanceof ParseError || (error instanceof ResourceLimitError && error.reason === 'max-nesting')) {
      return false;
    }
    throw error;
  }
};

// A section starts with the keyword xref or with the header "n g obj" of a cross-reference stream.
const startsSection = (source: ByteSource, offset: number, limits: ProbeLimits): boolean => {
  if (offset < 0 || offset >= source.length || isRegular(source.byteAt(offset - 1) ?? 0)) {
    return false;
  }
  if (XREF.every((byte, index) => source.byteAt(offset + index) === byte)) {
    return !isRegular(source.byteAt(offset + 4) ?? 0);
  }
  // ISO 32000-1:2008, 7.3.10 and 7.3.3: the header of a cross-reference stream starts with an integer, and a number starts with a digit, a sign or a period, so no other byte is lexed from, such as white space or the start of a string, whose token can run to the end of the file.
  return startsNumber(source.byteAt(offset)) && startsStreamSection(source, offset, limits);
};

/** Where the cross-reference section at `offset`, after white space, starts, or undefined when none does. */
export const sectionStartAt = (source: ByteSource, offset: number, limits: ProbeLimits = DEFAULT_PROBE_LIMITS): number | undefined => {
  const start = chargedBlankEnd(source, offset);
  return startsSection(source, start, limits) ? start : undefined;
};

/** Finds the cross-reference section at `offset`, after white space, or else the nearest one within 64 bytes. */
export const sectionStartNear = (source: ByteSource, offset: number, limits: ProbeLimits = DEFAULT_PROBE_LIMITS): SectionStart | undefined => {
  const start = sectionStartAt(source, offset, limits);
  if (start !== undefined) {
    return { offset: start, corrected: false };
  }
  for (let distance = 1; distance <= CORRECTION; distance++) {
    for (const candidate of [offset - distance, offset + distance]) {
      if (startsSection(source, candidate, limits)) {
        return { offset: candidate, corrected: true };
      }
    }
  }
  return undefined;
};
