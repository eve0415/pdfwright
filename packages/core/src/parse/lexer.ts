import type { HeldCount } from '../error/heldCount.ts';
import type { InvalidObjectReason } from '../object/pdfObject.ts';
import type { ByteView, LocatedSpan } from '../object/spanView.ts';
import type { LoadWarning } from './loadWarning.ts';

import { allocateBytes } from '../error/allocation.ts';
import { parseStringsCount } from '../error/heldCount.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { STOP_POLL_BYTES, VALUE_WEIGHT } from '../error/workBudget.ts';
import { HASHED_CHARACTERS } from '../object/longNameKeys.ts';
import { byteAt, SpanView } from '../object/spanView.ts';

import { isRegular, isWhitespace } from './characterClass.ts';
import { REGULAR_NUMBER_LENGTH } from './numberSpelling.ts';
import { WindowEndError } from './windowEndError.ts';

export type Keyword = 'true' | 'false' | 'null' | 'obj' | 'endobj' | 'stream' | 'endstream' | 'R' | 'xref' | 'trailer' | 'startxref' | 'other';

export type InvalidTokenReason = Exclude<InvalidObjectReason, 'unknown-keyword'> | 'stray-delimiter';

export type Token =
  | { kind: 'integer'; value: number; start: number; end: number }
  | { kind: 'real'; value: number; start: number; end: number }
  | { kind: 'invalid'; reason: InvalidTokenReason; start: number; end: number }
  | { kind: 'name'; bytes: Uint8Array; start: number; end: number; spelling?: string }
  | { kind: 'string'; bytes: Uint8Array; encoding: 'literal' | 'hex'; start: number; end: number }
  | { kind: 'arrayOpen' | 'arrayClose' | 'dictionaryOpen' | 'dictionaryClose'; start: number; end: number }
  | { kind: 'keyword'; keyword: Keyword; start: number; end: number; spelling?: string }
  | { kind: 'eof'; start: number; end: number };

/** Bytes a lexer reads: `base` is the offset of `bytes[0]` in the source, and `final` says whether the source ends where `bytes` ends. */
export interface LexWindow {
  readonly bytes: Uint8Array;
  readonly base: number;
  readonly final: boolean;
  /** Length of the whole source, so that a position past it ends a non-final window without asking for more bytes. */
  readonly sourceLength?: number;
  /** The bytes as spans, such as the segments or pages of a source a parse crosses, which the lexer reads in place of `bytes`. */
  readonly spans?: SpanView;
}

/** Default source bytes per name, number or keyword token. */
export const DEFAULT_MAX_TOKEN_BYTES: number = 65_536;

/** The limits a lexer of file syntax takes from the document. */
export type LexLimits = Pick<LexContext, 'maxTokenBytes' | 'maxObjectBytes'>;

/** The default limits of a lexer of file syntax: the default maxTokenBytes, and no bound on maxObjectBytes. */
export const DEFAULT_LEX_LIMITS: LexLimits = { maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES, maxObjectBytes: Number.POSITIVE_INFINITY };

/** Whether an error is a token longer than maxTokenBytes or a string or name past maxObjectBytes, which a probe for an object header or a startxref offset reads as no match. */
export const isTokenLimit = (error: unknown): boolean =>
  error instanceof ResourceLimitError && (error.reason === 'max-token-bytes' || error.reason === 'max-object-bytes');

export interface LexContext {
  readonly maxTokenBytes: number;
  /** Most decoded bytes of literal strings, hexadecimal strings and names one lexer allocates, counted before each is allocated; `Infinity` for no bound. */
  readonly maxObjectBytes: number;
  readonly warn: (warning: LoadWarning) => void;
  /** Keeps the original spelling of keywords that a content reader can treat as operators. */
  readonly keywordSpelling?: boolean;
  /** Decoded name bytes by their latin1 spelling, so that equal names share one array; absent, every name is an array of its own. */
  readonly names?: Map<string, Uint8Array> | undefined;
  /** With `names`, the most names it holds, each of at most 127 bytes (ISO 32000-1:2008, Annex C, Table C.1), so that what it holds is bounded: a name not yet in it once it is full, or a longer name, is an array of its own. Absent, every name of at most 16,383 bytes, the most an engine hashes whole, is added. */
  readonly maxNames?: number | undefined;
  /**
   * Called, for a reader that asks, with the source offset of each token that renderers have been seen to read differently, each time the token is read, and with what it is:
   * a `number`, a token that begins as one, of more than 32 characters, where Ghostscript 10.05.1 and MuPDF 1.25.1 read a number into 256 characters and cut a longer one;
   * a `name` with a null byte, where Ghostscript and Poppler 25.03 end it, a NUMBER SIGN that two hexadecimal digits do not follow, where Poppler reads a delimiter as a digit, or more than 127 bytes, of which MuPDF keeps 127;
   * a literal `string` with a CARRIAGE RETURN, which ISO 32000-1:2008, 7.3.4.2 reads as a LINE FEED, alone or with one, and the renderers each otherwise.
   */
  readonly irregularToken?: ((offset: number, kind: IrregularToken) => void) | undefined;
  /**
   * Called each time one run of white space and comments between two tokens, or one string, reaches another STOP_POLL_BYTES bytes, with the lexer's work not yet charged: what chargeLexer would charge for the tokens read so far plus the run or the token so far.
   * A parser that charges its lexer only once it ends sets it to its budget's `pollWhenDue`, so that a long run or string is asked as it is read (CWE-834).
   */
  readonly poll?: ((pending: number) => void) | undefined;
  /**
   * Called each time one string reaches another STOP_POLL_BYTES source bytes, before `poll` and with the same work, which it throws to refuse once that is more than the parse may still charge, so that a string longer than the work left is refused before its bytes are allocated (CWE-770).
   * A parser that charges its lexer only once it ends sets it from the same budget as `poll`; absent, a string is bounded only by what its parser charges once it ends.
   */
  readonly checkPending?: ((pending: number) => void) | undefined;
}

// What the count pass over a string found: the position after it, its decoded length, and whether its source holds a CARRIAGE RETURN.
interface StringCount {
  readonly end: number;
  readonly length: number;
  readonly cr: boolean;
}

// The states of the decoder of a literal string between two of its bytes (ISO 32000-1:2008, 7.3.4.2): bytes that stand for themselves, after a REVERSE SOLIDUS, after one and two digits of an octal escape, after a CARRIAGE RETURN that a LINE FEED may follow in the same end-of-line marker, and after a REVERSE SOLIDUS and a CARRIAGE RETURN.
const TEXT = 0;
const ESCAPE = 1;
const OCTAL_ONE = 2;
const OCTAL_TWO = 3;
const LINE_END = 4;
const CONTINUED = 5;

/** What a token a lexer reports as irregular is. */
export type IrregularToken = 'number' | 'name' | 'string';

const KEYWORD_LIST = ['true', 'false', 'null', 'obj', 'endobj', 'stream', 'endstream', 'R', 'xref', 'trailer', 'startxref'] as const;

const KEYWORDS: ReadonlyMap<string, Keyword> = new Map(KEYWORD_LIST.map(keyword => [keyword, keyword]));

const KEYWORD_BYTES: ReadonlyArray<readonly [Keyword, Uint8Array]> = KEYWORD_LIST.map((keyword): readonly [Keyword, Uint8Array] => [
  keyword,
  Uint8Array.from(keyword, character => character.codePointAt(0) ?? 0),
]);

// The keyword whose bytes are bytes[from, to), compared byte by byte so that no string is built; 'other' when there is none.
const keywordAt = (bytes: Uint8Array, from: number, to: number): Keyword => {
  for (const [keyword, spelling] of KEYWORD_BYTES) {
    if (spelling.length === to - from) {
      let index = 0;
      while (index < spelling.length && spelling[index] === bytes[from + index]) {
        index++;
      }
      if (index === spelling.length) {
        return keyword;
      }
    }
  }
  return 'other';
};

// ISO 32000-1:2008, 7.3.4.2, Table 3: \n \r \t \b \f \( \) \\.
const ESCAPES: ReadonlyMap<number, number> = new Map([
  [0x6e, 0x0a],
  [0x72, 0x0d],
  [0x74, 0x09],
  [0x62, 0x08],
  [0x66, 0x0c],
  [0x28, 0x28],
  [0x29, 0x29],
  [0x5c, 0x5c],
]);

const latin1 = (bytes: Uint8Array, start: number, end: number): string => {
  let text = '';
  for (let index = start; index < end; index++) {
    text += String.fromCodePoint(bytes[index] ?? 0);
  }
  return text;
};

const hexValue = (byte: number | undefined): number => {
  if (byte === undefined) {
    return -1;
  }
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

// Whether the bytes of a name hold a NUMBER SIGN that two hexadecimal digits do not follow (7.3.5).
const malformed = (bytes: Uint8Array, start: number, end: number): boolean => {
  for (let index = start; index < end; index++) {
    if (bytes[index] === 0x23 && (index + 2 >= end || hexValue(bytes[index + 1]) < 0 || hexValue(bytes[index + 2]) < 0)) {
      return true;
    }
  }
  return false;
};

// Whether the spelling bytes[from, to) of a name decodes to itself and raises no warning: at most 127 bytes (ISO 32000-1:2008, Annex C, Table C.1) and no NUMBER SIGN, which starts an escape (7.3.5, rule a). A null byte is white space (7.2.2, Table 1) and ends the spelling, so only an escape can put one in a name.
const plainName = (bytes: Uint8Array, from: number, to: number): boolean => {
  if (to - from > 127) {
    return false;
  }
  for (let index = from; index < to; index++) {
    if (bytes[index] === 0x23) {
      return false;
    }
  }
  return true;
};

// An owned copy of bytes[from, to), whatever subclass of Uint8Array `bytes` is.
const copyBytes = (bytes: Uint8Array, from: number, to: number): Uint8Array => {
  const copy = allocateBytes(to - from, 'the bytes of a name');
  for (let offset = 0; offset < copy.length; offset++) {
    copy[offset] = bytes[from + offset] ?? 0;
  }
  return copy;
};

const isDigit = (byte: number | undefined): boolean => byte !== undefined && byte >= 0x30 && byte <= 0x39;

const startsNumber = (byte: number): boolean => isDigit(byte) || byte === 0x2b || byte === 0x2d || byte === 0x2e;

// Every power of ten up to 10^15 is an exact double, written out so that no engine rounds it.
const POWERS_OF_TEN = [1, 1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10, 1e11, 1e12, 1e13, 1e14, 1e15] as const;

// A real of at most this many digits has an integer mantissa below 2^53, an exact double.
const EXACT_REAL_DIGITS = 15;

type NumberToken = Extract<Token, { kind: 'integer' | 'real' | 'invalid' }>;

// ISO 32000-1:2008, 7.3.3: "An integer shall be written as one or more decimal digits optionally preceded by a sign." and "A real value shall be written as one or more decimal digits with an optional sign and a leading, trailing, or embedded PERIOD (2Eh) (decimal point)."
const numberToken = (bytes: Uint8Array, from: number, to: number, base = 0): NumberToken => {
  const start = from + base;
  const end = to + base;
  let index = from;
  if (bytes[index] === 0x2b || bytes[index] === 0x2d) {
    index++;
  }
  let digits = 0;
  let integer = 0;
  while (index < to && isDigit(bytes[index])) {
    integer = integer * 10 + ((bytes[index] ?? 0) - 0x30);
    digits++;
    index++;
  }
  let period = false;
  // All the digits read as one integer, and how many of them follow the period.
  let mantissa = integer;
  let fraction = 0;
  if (index < to && bytes[index] === 0x2e) {
    period = true;
    index++;
    while (index < to && isDigit(bytes[index])) {
      mantissa = mantissa * 10 + ((bytes[index] ?? 0) - 0x30);
      fraction++;
      digits++;
      index++;
    }
  }
  if (index !== to || digits === 0) {
    return { kind: 'invalid', reason: 'malformed-number', start, end };
  }
  if (period) {
    // An exact mantissa over an exact power of ten is one correctly rounded division, which equals the decimal spelling rounded to the nearest double as Number() rounds it (Clinger's fast path).
    const power = POWERS_OF_TEN[fraction];
    const value = digits <= EXACT_REAL_DIGITS && power !== undefined ? (bytes[from] === 0x2d ? -mantissa : mantissa) / power : Number(latin1(bytes, from, to));
    if (!Number.isFinite(value)) {
      return { kind: 'invalid', reason: 'real-out-of-range', start, end };
    }
    return { kind: 'real', value: value === 0 ? 0 : value, start, end };
  }
  if (integer > Number.MAX_SAFE_INTEGER) {
    return { kind: 'invalid', reason: 'integer-out-of-range', start, end };
  }
  const value = bytes[from] === 0x2d ? -integer : integer;
  return { kind: 'integer', value: value === 0 ? 0 : value, start, end };
};

interface TokenRange {
  readonly bytes: Uint8Array;
  readonly base: number;
}

// Regular tokens have a fixed source-length cap. Borrow their spelling when it lies in one span.
const tokenRange = (spans: SpanView, start: number, end: number): TokenRange => {
  const { bytes, start: base } = spans.containing(start);
  return end <= base + bytes.length ? { bytes, base } : { bytes: spans.slice(start, end), base: start };
};

export class Lexer {
  readonly bytes: Uint8Array;
  readonly source: ByteView;
  readonly base: number;
  readonly final: boolean;
  private readonly sourceLength: number;
  private readonly spans: SpanView | undefined;
  readonly context: LexContext;
  position: number;
  /** Bytes read by the tokens read so far, counting a byte again each time it is read, and up to where a token failed; parsers charge it as work. */
  scanned = 0;
  /** Values and dictionary keys that parsers have read from this lexer. */
  values = 0;
  // Decoded bytes of the strings and names read so far, which maxObjectBytes bounds.
  private allocated = 0;
  // The count of a bounded load the strings read so far take through, and what they have taken.
  private heldIn: HeldCount | undefined = undefined;
  private heldBytes = 0;
  // Where the token being read started, or -1 between tokens.
  private scanFrom = -1;
  private peeked: Token | undefined = undefined;
  private second: Token | undefined = undefined;

  constructor(window: LexWindow, start: number, context: LexContext, spans: SpanView | undefined = window.spans) {
    this.bytes = window.bytes;
    this.source = spans ?? window.bytes;
    this.spans = spans;
    this.base = window.base;
    this.final = window.final;
    this.sourceLength = window.sourceLength ?? Number.POSITIVE_INFINITY;
    this.position = start;
    this.context = context;
  }

  /** Returns true at the end of the source and throws WindowEndError at the end of a window that is not. */
  atEnd(position: number): boolean {
    if (position < this.source.length) {
      return false;
    }
    if (!this.final && this.base + position < this.sourceLength) {
      this.stopAt(position);
      throw new WindowEndError();
    }
    return true;
  }

  // Counts the bytes of a token that failed at `position`.
  private stopAt(position: number): void {
    if (this.scanFrom >= 0) {
      this.scanned += Math.max(0, position - this.scanFrom);
      this.scanFrom = -1;
    }
  }

  // ISO 32000-1:2008, 7.3.4.2, 7.3.4.3 and 7.3.5 set no length for a string or a name in file syntax, and Annex C, Table C.1's 32,767 bytes binds strings only in content streams, so maxObjectBytes bounds what one parse allocates for them (CWE-770). Refuses at `position`, counting the bytes read up to it.
  private refuseObjectBytes(position: number): never {
    this.stopAt(position);
    throw new ResourceLimitError(
      'max-object-bytes',
      `a parse allocates more than maxObjectBytes (${String(this.context.maxObjectBytes)}) decoded bytes of strings and names`,
    );
  }

  // The decoded bytes this lexer may still allocate for strings and names.
  private room(): number {
    return this.context.maxObjectBytes - this.allocated;
  }

  // Counts `length` decoded bytes about to be allocated, refusing at `position` when they pass the room left.
  private take(length: number, position: number): void {
    if (length > this.room()) {
      this.refuseObjectBytes(position);
    }
    this.allocated += length;
  }

  /** The byte at `position`, or undefined past the window. */
  byte(position: number): number | undefined {
    return this.spans === undefined ? this.bytes[position] : this.spans.at(position);
  }

  /** The first position from `from` on in the window that holds `byte`, or -1. */
  indexOf(byte: number, from: number): number {
    const { spans } = this;
    if (spans === undefined) {
      return this.bytes.indexOf(byte, from);
    }
    return from < spans.length ? spans.indexOf(byte, Math.max(from, 0), spans.length) : -1;
  }

  /** Copies the spelling of a token. */
  slice(start: number, end: number): Uint8Array {
    if (this.spans !== undefined) {
      return this.spans.slice(start, end);
    }
    const copy = allocateBytes(end - start, 'the bytes of a token');
    copy.set(this.bytes.subarray(start, end));
    return copy;
  }

  warn(warning: Omit<LoadWarning, 'offset'>, position: number): void {
    this.context.warn({ ...warning, offset: this.base + position });
  }

  seek(position: number): void {
    this.position = position;
    this.peeked = undefined;
    this.second = undefined;
  }

  /** The next token, without consuming it; `position` stays where it is. */
  peek(): Token {
    if (this.peeked === undefined) {
      const { position } = this;
      this.peeked = this.read();
      this.position = position;
    }
    return this.peeked;
  }

  /** The token after the next one, without consuming either; each token is read once, so its warnings are reported once. */
  peekSecond(): Token {
    const first = this.peek();
    if (this.second === undefined) {
      const { position } = this;
      this.position = first.end;
      this.second = this.read();
      this.position = position;
    }
    return this.second;
  }

  next(): Token {
    const token = this.peek();
    this.peeked = this.second;
    this.second = undefined;
    this.position = token.end;
    return token;
  }

  /** Skips white space and comments; ISO 32000-1:2008, 7.2.3: "A conforming reader shall ignore comments, and treat them as single white-space characters." The bytes skipped count as scanned. */
  skipWhitespace(): void {
    const from = this.position;
    this.scanFrom = from;
    this.skipBlank();
    this.scanned += this.position - from;
    this.scanFrom = -1;
  }

  // Skips white space and comments before a token; the token's read counts them.
  // ISO 32000-1:2008, 7.2.2, Table 1 and 7.2.3: the run is white space and comments, which a parser can be given at any length, so it calls context.poll each STOP_POLL_BYTES of it; each inner loop stops at the next poll point, which keeps the check out of the per-byte loop.
  private skipBlank(): void {
    if (this.spans !== undefined) {
      this.skipSpanBlank(this.spans);
      return;
    }
    const { bytes } = this;
    const from = this.position;
    let pollAt = from + STOP_POLL_BYTES;
    let position = from;
    let comment = false;
    for (;;) {
      const limit = Math.min(bytes.length, pollAt);
      if (comment) {
        // ISO 32000-1:2008, 7.2.3: a comment ends at the end-of-line marker.
        while (position < limit && bytes[position] !== 0x0a && bytes[position] !== 0x0d) {
          position++;
        }
        comment = position === limit;
      }
      if (!comment) {
        while (position < limit) {
          const byte = bytes[position] ?? 0;
          if (byte === 0x25) {
            comment = true;
            position++;
            break;
          }
          if (!isWhitespace(byte)) {
            this.position = position;
            return;
          }
          position++;
        }
      }
      if (position === pollAt) {
        this.pollRun(from, position);
        pollAt += STOP_POLL_BYTES;
      } else if (position === bytes.length) {
        this.position = position;
        this.atEnd(position);
        return;
      }
    }
  }

  private skipSpanBlank(bytes: SpanView): void {
    const from = this.position;
    let pollAt = from + STOP_POLL_BYTES;
    let position = from;
    let comment = false;
    while (position < bytes.length) {
      const { bytes: span, start } = bytes.containing(position);
      let offset = position - start;
      const end = Math.min(span.length, pollAt - start);
      while (offset < end) {
        if (comment) {
          // ISO 32000-1:2008, 7.2.3: a comment ends at the end-of-line marker.
          while (offset < end && span[offset] !== 0x0a && span[offset] !== 0x0d) {
            offset++;
          }
          if (offset === end) {
            break;
          }
          comment = false;
        }
        const byte = span[offset] ?? 0;
        if (byte === 0x25) {
          comment = true;
        } else if (!isWhitespace(byte)) {
          this.position = start + offset;
          return;
        }
        offset++;
      }
      position = start + offset;
      if (position === pollAt) {
        this.pollRun(from, position);
        pollAt += STOP_POLL_BYTES;
      }
    }
    this.position = position;
    this.atEnd(position);
  }

  // Passes context.poll the work this lexer has done and not had charged, with the run being skipped read from `from` to `position`; a poll that throws stops the read there, and the run so far counts as scanned.
  private pollRun(from: number, position: number): void {
    const { poll } = this.context;
    if (poll === undefined) {
      return;
    }
    try {
      poll(VALUE_WEIGHT * this.values + this.scanned + position - from);
    } catch (error: unknown) {
      this.stopAt(position);
      throw error;
    }
  }

  // The first byte has already been identified as a regular character or the slash of a name.
  private regularEnd(start: number): number {
    const { bytes, context, spans } = this;
    const length = this.source.length;
    const end = Math.min(length, start + context.maxTokenBytes);
    let index = start + 1;
    if (spans === undefined) {
      while (index < end && isRegular(bytes[index] ?? 0)) {
        index++;
      }
    } else {
      const { bytes: span, start: base } = spans.containing(start);
      const localEnd = Math.min(end, base + span.length);
      while (index < localEnd && isRegular(span[index - base] ?? 0)) {
        index++;
      }
      if (index === localEnd) {
        while (index < end && isRegular(spans.at(index) ?? 0)) {
          index++;
        }
      }
    }
    if (index > end || (index === end && index < length && isRegular(byteAt(this.source, index) ?? 0))) {
      this.stopAt(index);
      throw new ResourceLimitError('max-token-bytes', `a token occupies more than maxTokenBytes (${String(context.maxTokenBytes)}) source bytes`);
    }
    this.atEnd(index);
    return index;
  }

  private read(): Token {
    const from = this.position;
    this.scanFrom = from;
    const token = this.readToken();
    this.scanned += token.end - from;
    this.scanFrom = -1;
    return token;
  }

  private readToken(): Token {
    this.skipBlank();
    const start = this.position;
    const byte = this.spans === undefined ? this.bytes[start] : this.spans.at(start);
    if (byte === undefined) {
      return { kind: 'eof', start, end: start };
    }
    if (isRegular(byte)) {
      const end = this.regularEnd(start);
      if (startsNumber(byte)) {
        if (end - start > REGULAR_NUMBER_LENGTH) {
          this.context.irregularToken?.(this.base + start, 'number');
        }
        if (this.spans === undefined) {
          return numberToken(this.bytes, start, end);
        }
        const token = tokenRange(this.spans, start, end);
        return numberToken(token.bytes, start - token.base, end - token.base, token.base);
      }
      const { bytes, base } = this.spans === undefined ? { bytes: this.bytes, base: 0 } : tokenRange(this.spans, start, end);
      if (this.context.keywordSpelling !== true) {
        return { kind: 'keyword', keyword: keywordAt(bytes, start - base, end - base), start, end };
      }
      const text = latin1(bytes, start - base, end - base);
      return { kind: 'keyword', keyword: KEYWORDS.get(text) ?? 'other', start, end, spelling: text };
    }
    switch (byte) {
      case 0x2f: {
        return this.readName(start);
      }
      case 0x5b: {
        return { kind: 'arrayOpen', start, end: start + 1 };
      }
      case 0x5d: {
        return { kind: 'arrayClose', start, end: start + 1 };
      }
      case 0x28: {
        return this.readLiteralString(start);
      }
      case 0x3c: {
        if (!this.atEnd(start + 1) && byteAt(this.source, start + 1) === 0x3c) {
          return { kind: 'dictionaryOpen', start, end: start + 2 };
        }
        return this.readHexString(start);
      }
      case 0x3e: {
        if (!this.atEnd(start + 1) && byteAt(this.source, start + 1) === 0x3e) {
          return { kind: 'dictionaryClose', start, end: start + 2 };
        }
        break;
      }
      default: {
        break;
      }
    }
    return { kind: 'invalid', reason: 'stray-delimiter', start, end: start + 1 };
  }

  // ISO 32000-1:2008, 7.3.5, rule a): "A NUMBER SIGN (23h) (#) in a name shall be written by using its 2-digit hexadecimal code (23), preceded by the NUMBER SIGN."
  private readName(start: number): Token {
    const end = this.regularEnd(start);
    const { bytes, base } = this.spans === undefined ? { bytes: this.bytes, base: 0 } : tokenRange(this.spans, start, end);
    if (plainName(bytes, start + 1 - base, end - base)) {
      return this.plainNameToken(bytes, start + 1 - base, end - base, start, end);
    }
    const decoded: Array<number> = [];
    for (let index = start + 1; index < end; index++) {
      const byte = bytes[index - base] ?? 0;
      const high = byte === 0x23 && index + 1 < end ? hexValue(bytes[index + 1 - base]) : -1;
      const low = high >= 0 && index + 2 < end ? hexValue(bytes[index + 2 - base]) : -1;
      if (byte !== 0x23) {
        decoded.push(byte);
      } else if (low >= 0) {
        decoded.push(high * 16 + low);
        index += 2;
      } else {
        this.warn({ code: 'malformed-name-escape', detail: 'a NUMBER SIGN in a name is not followed by two hexadecimal digits' }, index);
        decoded.push(byte);
      }
    }
    this.take(decoded.length, end);
    // ISO 32000-1:2008, 7.3.5 excludes the null character from names, and Annex C, Table C.1 limits a name to 127 bytes; both are kept as read.
    if (decoded.includes(0)) {
      this.warn({ code: 'name-contains-null', detail: 'a name contains a null byte' }, start);
    }
    if (decoded.length > 127) {
      this.warn({ code: 'name-too-long', detail: `a name has ${String(decoded.length)} bytes` }, start);
    }
    const { names, maxNames, irregularToken } = this.context;
    if (irregularToken !== undefined && (decoded.includes(0) || decoded.length > 127 || malformed(bytes, start + 1 - base, end - base))) {
      irregularToken(this.base + start, 'name');
    }
    const candidate = allocateBytes(decoded.length, 'the bytes of a name');
    candidate.set(decoded);
    if (names === undefined) {
      return { kind: 'name', bytes: candidate, start, end };
    }
    const key = latin1(candidate, 0, candidate.length);
    // The table never holds a longer name, and looking one up would cost as much as holding it.
    if (candidate.length > (maxNames === undefined ? HASHED_CHARACTERS : 127)) {
      return { kind: 'name', bytes: candidate, start, end, spelling: key };
    }
    let interned = names.get(key);
    if (interned === undefined) {
      interned = candidate;
      if (maxNames === undefined || names.size < maxNames) {
        names.set(key, interned);
      }
    }
    return { kind: 'name', bytes: interned, start, end, spelling: key };
  }

  // A name that plainName accepts: its spelling is its own bytes, looked up before any array is made.
  private plainNameToken(bytes: Uint8Array, from: number, to: number, start: number, end: number): Token {
    // Counted whether or not the table holds the name, so that what a parse may read does not depend on the parses before it.
    this.take(to - from, end);
    const { names, maxNames } = this.context;
    if (names === undefined) {
      return { kind: 'name', bytes: copyBytes(bytes, from, to), start, end };
    }
    const key = latin1(bytes, from, to);
    let interned = names.get(key);
    if (interned === undefined) {
      interned = copyBytes(bytes, from, to);
      // The name has at most 127 bytes, so only maxNames decides whether it is added.
      if (maxNames === undefined || names.size < maxNames) {
        names.set(key, interned);
      }
    }
    return { kind: 'name', bytes: interned, start, end, spelling: key };
  }

  private unterminated(position: number, start: number, what: string): void {
    if (this.atEnd(position)) {
      this.stopAt(position);
      throw new ParseError(`unterminated ${what}`, this.base + start);
    }
  }

  // ISO 32000-1:2008, 7.3.4.2 and 7.3.4.3 set no length for a string in file syntax, so a string is read twice: a count pass finds its end and its decoded length, refusing what passes maxObjectBytes or the work the parse has left before anything is allocated (CWE-770), and a decode pass writes it into one array of that length, so that it is held once.
  private readLiteralString(start: number): Token {
    const counted = this.walkLiteral(start, undefined);
    const bytes = this.decoded(counted, 'the bytes of a literal string', target => this.walkLiteral(start, target));
    if (counted.cr) {
      this.context.irregularToken?.(this.base + start, 'string');
    }
    return { kind: 'string', bytes, encoding: 'literal', start, end: counted.end };
  }

  private readHexString(start: number): Token {
    const counted = this.walkHex(start, undefined);
    return {
      kind: 'string',
      bytes: this.decoded(counted, 'the bytes of a hexadecimal string', target => this.walkHex(start, target)),
      encoding: 'hex',
      start,
      end: counted.end,
    };
  }

  /** Gives back what this lexer's strings took from the holders of a bounded load, once the parse that read them ends, as chargeLexer does. */
  releaseHeld(): void {
    this.heldIn?.release(this.heldBytes);
    this.heldBytes = 0;
  }

  // Allocates the bytes a count pass found and fills them with the decode pass; a decode pass that throws, as a read of the source can, counts the string as scanned.
  // A bounded load counts the string before it is allocated, until the parse ends (releaseHeld), so that the strings of one value in progress count together.
  private decoded(counted: StringCount, what: string, decode: (target: Uint8Array) => void): Uint8Array {
    this.allocated += counted.length;
    const strings = parseStringsCount();
    if (strings !== undefined) {
      try {
        strings.reserve(counted.length);
      } catch (error: unknown) {
        this.stopAt(counted.end);
        throw error;
      }
      this.heldIn = strings;
      this.heldBytes += counted.length;
    }
    const target = allocateBytes(counted.length, what);
    try {
      decode(target);
    } catch (error: unknown) {
      this.stopAt(counted.end);
      throw error;
    }
    return target;
  }

  // Counts one decoded byte of a string, refusing at `position` when it passes `room`, or with `target` writes it; returns the bytes counted so far.
  private written(target: Uint8Array | undefined, length: number, room: number, value: number, position: number): number {
    if (target === undefined) {
      if (length >= room) {
        this.refuseObjectBytes(position);
      }
    } else {
      target[length] = value;
    }
    return length + 1;
  }

  // Asks the context, at `position` in a string, whether the parse may go on, passing what chargeLexer would charge for the tokens read so far plus the token so far to checkPending and then to poll; a hook that throws stops the read there, and the token so far counts as scanned.
  private askPending(position: number): void {
    const { checkPending, poll } = this.context;
    if (checkPending === undefined && poll === undefined) {
      return;
    }
    const pending = VALUE_WEIGHT * this.values + this.scanned + position - this.scanFrom;
    try {
      checkPending?.(pending);
      poll?.(pending);
    } catch (error: unknown) {
      this.stopAt(position);
      throw error;
    }
  }

  // The span that holds `position`, or the whole window when it has no spans.
  private spanAt(position: number): LocatedSpan {
    return this.spans === undefined ? { bytes: this.bytes, start: 0 } : this.spans.containing(position);
  }

  /**
   * Walks the literal string that starts at `start` (ISO 32000-1:2008, 7.3.4.2): balanced parentheses, the escapes of Table 3, line continuation and end-of-line normalisation.
   * Without `target` it is the count pass, which counts the decoded bytes, refuses at the byte that passes the room left, and asks the context's hooks each STOP_POLL_BYTES of the string; with `target` it is the decode pass, which writes them there.
   */
  private walkLiteral(start: number, target: Uint8Array | undefined): StringCount {
    const room = target === undefined ? this.room() : Number.POSITIVE_INFINITY;
    let pollAt = target === undefined ? start + STOP_POLL_BYTES : Number.POSITIVE_INFINITY;
    let state = TEXT;
    let depth = 1;
    let octal = 0;
    let length = 0;
    let cr = false;
    let index = start + 1;
    for (;;) {
      if (index === pollAt) {
        this.askPending(index);
        pollAt += STOP_POLL_BYTES;
      }
      this.unterminated(index, start, 'literal string');
      const { bytes: span, start: base } = this.spanAt(index);
      const stop = Math.min(span.length, pollAt - base);
      let offset = index - base;
      while (offset < stop) {
        if (state === TEXT) {
          // A run of bytes that stand for themselves is counted, or copied, at once.
          let run = offset;
          while (run < stop) {
            const byte = span[run];
            if (byte === 0x5c || byte === 0x28 || byte === 0x29 || byte === 0x0d) {
              break;
            }
            run++;
          }
          if (target === undefined) {
            if (run - offset > room - length) {
              this.refuseObjectBytes(base + offset + room - length + 1);
            }
          } else {
            // Byte by byte, so that no method of the source's arrays, whatever subclass of Uint8Array they are, is called.
            for (let from = offset; from < run; from++) {
              target[length + from - offset] = span[from] ?? 0;
            }
          }
          length += run - offset;
          offset = run;
          if (offset === stop) {
            break;
          }
        }
        const byte = span[offset] ?? 0;
        offset++;
        switch (state) {
          case TEXT: {
            if (byte === 0x5c) {
              state = ESCAPE;
            } else if (byte === 0x0d) {
              cr = true;
              state = LINE_END;
            } else {
              // "Balanced pairs of parentheses within a string require no special treatment."
              depth += byte === 0x28 ? 1 : -1;
              if (depth === 0) {
                return { end: base + offset, length, cr };
              }
              length = this.written(target, length, room, byte, base + offset);
            }
            break;
          }
          case ESCAPE: {
            state = TEXT;
            if (byte >= 0x30 && byte <= 0x37) {
              // "The number ddd may consist of one, two, or three octal digits; high-order overflow shall be ignored."
              octal = byte - 0x30;
              state = OCTAL_ONE;
            } else if (byte === 0x0d) {
              // "The REVERSE SOLIDUS (5Ch) (backslash character) at the end of a line shall be used to indicate that the string continues on the following line. A conforming reader shall disregard the REVERSE SOLIDUS and the end-of-line marker following it"
              cr = true;
              state = CONTINUED;
            } else if (byte !== 0x0a) {
              // "If the character following the REVERSE SOLIDUS is not one of those shown in Table 3, the REVERSE SOLIDUS shall be ignored."
              length = this.written(target, length, room, ESCAPES.get(byte) ?? byte, base + offset);
            }
            break;
          }
          case OCTAL_ONE:
          case OCTAL_TWO: {
            if (byte >= 0x30 && byte <= 0x37) {
              octal = octal * 8 + (byte - 0x30);
              if (state === OCTAL_ONE) {
                state = OCTAL_TWO;
                break;
              }
            } else {
              // A byte that is not an octal digit ends the escape and is read again as itself.
              offset--;
            }
            state = TEXT;
            length = this.written(target, length, room, octal % 256, base + offset);
            break;
          }
          case LINE_END: {
            // "An end-of-line marker appearing within a literal string without a preceding REVERSE SOLIDUS shall be treated as a byte value of (0Ah), irrespective of whether the end-of-line marker was a CARRIAGE RETURN (0Dh), a LINE FEED (0Ah), or both."
            if (byte !== 0x0a) {
              offset--;
            }
            state = TEXT;
            length = this.written(target, length, room, 0x0a, base + offset);
            break;
          }
          default: {
            // The LINE FEED of a CR LF that ends a continued line is disregarded with it; any other byte is read again.
            if (byte !== 0x0a) {
              offset--;
            }
            state = TEXT;
          }
        }
      }
      index = base + offset;
    }
  }

  /** As walkLiteral, for the hexadecimal string that starts at `start` (ISO 32000-1:2008, 7.3.4.3): white space is ignored, and "if there is an odd number of digits—the final digit shall be assumed to be 0." */
  private walkHex(start: number, target: Uint8Array | undefined): StringCount {
    const room = target === undefined ? this.room() : Number.POSITIVE_INFINITY;
    let pollAt = target === undefined ? start + STOP_POLL_BYTES : Number.POSITIVE_INFINITY;
    let high = -1;
    let length = 0;
    let index = start + 1;
    for (;;) {
      if (index === pollAt) {
        this.askPending(index);
        pollAt += STOP_POLL_BYTES;
      }
      this.unterminated(index, start, 'hexadecimal string');
      const { bytes: span, start: base } = this.spanAt(index);
      const stop = Math.min(span.length, pollAt - base);
      let offset = index - base;
      while (offset < stop) {
        const byte = span[offset] ?? 0;
        offset++;
        if (byte === 0x3e) {
          if (high >= 0) {
            length = this.written(target, length, room, high * 16, base + offset);
          }
          return { end: base + offset, length, cr: false };
        }
        if (!isWhitespace(byte)) {
          const value = hexValue(byte);
          if (value < 0) {
            this.stopAt(base + offset);
            throw new ParseError('invalid digit in a hexadecimal string', this.base + base + offset - 1);
          }
          if (high < 0) {
            high = value;
          } else {
            length = this.written(target, length, room, high * 16 + value, base + offset);
            high = -1;
          }
        }
      }
      index = base + offset;
    }
  }
}

const EMPTY = new Uint8Array();

/** Creates a lexer over one contiguous or segmented window. */
export const lexerForView = (bytes: ByteView, base: number, start: number, final: boolean, context: LexContext): Lexer =>
  SpanView.is(bytes) ? new Lexer({ bytes: EMPTY, base, final }, start, context, bytes) : new Lexer({ bytes, base, final }, start, context);
