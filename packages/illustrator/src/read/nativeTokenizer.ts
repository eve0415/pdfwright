import type { NativeWork } from './nativeWork.ts';

import { ParseError } from '@pdfwright/core';
import { allocateBytes } from '@pdfwright/core/codec';

import { IllustratorResourceLimitError } from '../error/illustratorResourceLimitError.ts';
import { IllustratorUnsupportedFeatureError } from '../error/illustratorUnsupportedFeatureError.ts';
import { isUtf8 } from '../native/nativeString.ts';

import { unboundedWork } from './nativeWork.ts';

/** One text line ended by CR or CR LF, which runs on past a line end that continues a literal string outside a comment and drops that continuation from its text. */
export interface NativeLine {
  readonly kind: 'line';
  readonly text: string;
  /** The byte offset in the native data where the line starts. */
  readonly offset: number;
}

/** The binary colour and alpha planes of a raster as views of the native data, with the byte offset where they start in it; `alpha` is `undefined` for a raster without an alpha plane. */
export interface RasterPlanes {
  readonly kind: 'rasterData';
  readonly color: Uint8Array;
  readonly alpha: Uint8Array | undefined;
  readonly offset: number;
}

export type NativeRecord = NativeLine | RasterPlanes;

/** The most bytes one native line may span, 32 MiB, far more than any line this package writes or files saved by Illustrator hold. A line rewritten with octal escapes is at most four times as long, which every engine holds in one string. */
export const NATIVE_LINE_LIMIT = 33_554_432;

// The charge of finding one line, beside its bytes.
const LINE_WEIGHT = 16;
// A line is checked against what the read may hold before it is decoded, at the most bytes its copies can take at once for each byte it spans: 2 for its text, and in continuedLine, which text decoded first may precede, 4 more for the runs it compares and 12 for the line it writes, with four bytes for one and the buffer copied into one of twice its size.
const TEXT_WEIGHT = 2;
const REWRITTEN_WEIGHT = 18;
// The bytes each ByteSink starts with, and the three of them continuedLine makes, however short the line.
const SINK_BYTES = 64;
const SINKS = 3;
const BACKSLASH_WINDOW = 4096;

const decoder = new TextDecoder();
// The raster size line: width and height, bits per component, component count and whether an alpha plane follows the colour plane, as observed in files saved by Illustrator 28 to 31 and in this package's output.
const RASTER_SIZE = /^\[[^\]]*\]\s+0 0\s+(\d+)\s+(\d+)\s+\d+\s+\d+\s+(\d+)\s+\d+\s+([01])\s+/u;
const BEGIN_DATA = /^%%BeginData: (\d+)$/u;
const PERCENT = 37;

const octalDigit = (code: number | undefined): number | undefined => (code !== undefined && code >= 48 && code <= 55 ? code - 48 : undefined);

// Bytes appended to one buffer, which doubles as it fills.
class ByteSink {
  private buffer: Uint8Array<ArrayBuffer> = new Uint8Array(SINK_BYTES);
  private used = 0;

  get length(): number {
    return this.used;
  }

  private reserve(count: number): void {
    const needed = this.used + count;
    if (needed > this.buffer.length) {
      const grown = allocateBytes(Math.max(needed, 2 * this.buffer.length), 'a native line');
      grown.set(this.buffer.subarray(0, this.used));
      this.buffer = grown;
    }
  }

  put(byte: number): void {
    this.reserve(1);
    this.buffer[this.used++] = byte;
  }

  append(bytes: Uint8Array): void {
    this.reserve(bytes.length);
    this.buffer.set(bytes, this.used);
    this.used += bytes.length;
  }

  view(): Uint8Array {
    return this.buffer.subarray(0, this.used);
  }

  clear(): void {
    this.used = 0;
  }
}

const checkLineLength = (length: number, start: number): void => {
  if (length > NATIVE_LINE_LIMIT) {
    throw new IllustratorResourceLimitError(
      'native-line-length',
      `native line at native byte ${String(start)} is longer than ${String(NATIVE_LINE_LIMIT)} bytes`,
      start,
    );
  }
};

const unclosedLine = (start: number): ParseError => new ParseError('native line is missing its closing CR', start);

interface Line {
  readonly text: string;
  /** The offset of the CR that ends the line. */
  readonly end: number;
}

// PostScript Language Reference, 3.2.2: inside a literal string, a backslash before an end-of-line marker (CR, LF or CR LF) is dropped with it, so a string may run on past the CR that would end a native line.
// Inside a string, keep UTF-8 runs and octal runs as written. Express mixed runs and invalid raw UTF-8 as octal so the literal parser can recover their bytes.
// Where a continued line ends is known only once it is read, but it runs at least to the next CR, so its length and the room it needs are checked up to each CR, and `reach` told of that CR, before the bytes ahead of it are read.
const continuedLine = (bytes: Uint8Array, start: number, work: NativeWork, reach?: (cr: number) => void): Line => {
  const readTo = (from: number): void => {
    const cr = bytes.indexOf(13, from);
    if (cr === -1) {
      throw unclosedLine(start);
    }
    checkLineLength(cr - start, start);
    work.checkRoom((cr - start) * REWRITTEN_WEIGHT + SINKS * SINK_BYTES);
    reach?.(cr);
  };
  readTo(start);
  const kept = new ByteSink();
  const run = new ByteSink();
  const written = new ByteSink();
  let raw = 0;
  let octal = 0;
  const flush = (): void => {
    if (run.length === 0) {
      return;
    }
    if (octal === run.length || (raw === run.length && isUtf8(run.view()))) {
      kept.append((raw === run.length ? run : written).view());
    } else {
      for (const value of run.view()) {
        kept.put(92);
        kept.put(48 + (value >> 6));
        kept.put(48 + ((value >> 3) & 7));
        kept.put(48 + (value & 7));
      }
    }
    run.clear();
    written.clear();
    raw = 0;
    octal = 0;
  };
  let depth = 0;
  let position = start;
  let byte = bytes[position];
  while (byte !== undefined && byte !== 13) {
    if (depth > 0 && byte === 92) {
      const next = bytes[position + 1];
      let code = 0;
      let digits = 0;
      let digit = octalDigit(next);
      while (digit !== undefined && digits < 3) {
        code = code * 8 + digit;
        digits++;
        digit = octalDigit(bytes[position + 1 + digits]);
      }
      if (next === 13 || next === 10) {
        position += next === 13 && bytes[position + 2] === 10 ? 3 : 2;
        if (next === 13) {
          readTo(position);
        }
      } else if (code % 256 > 127) {
        run.put(code % 256);
        written.append(bytes.subarray(position, position + 1 + digits));
        octal++;
        position += 1 + digits;
      } else if (next !== undefined && next > 127) {
        // A backslash before a character without an escape is dropped.
        run.put(next);
        written.put(byte);
        written.put(next);
        position += 2;
      } else {
        flush();
        // An escape is kept whole, so an escaped parenthesis or backslash neither opens nor closes the string.
        kept.put(byte);
        if (next !== undefined) {
          kept.put(next);
        }
        position += 2;
      }
    } else if (depth > 0 && byte > 127) {
      run.put(byte);
      written.put(byte);
      raw++;
      position++;
    } else if (depth === 0 && byte === 37) {
      // A % outside a literal string starts a PostScript comment, which runs to the end of the line with no string syntax, so its bytes are kept as written and its CR ends the line.
      const cr = bytes.indexOf(13, position);
      if (cr === -1) {
        throw unclosedLine(start);
      }
      kept.append(bytes.subarray(position, cr));
      position = cr;
    } else {
      flush();
      if (byte === 40) {
        depth++;
      } else if (byte === 41 && depth > 0) {
        depth--;
      }
      kept.put(byte);
      position++;
    }
    byte = bytes[position];
  }
  if (byte === undefined) {
    throw unclosedLine(start);
  }
  flush();
  return { text: decoder.decode(kept.view()), end: position };
};

/** The length of the alpha plane after the colour plane, `undefined` when the raster has none, read from the line just before `%%BeginData`. */
const alphaLength = (sizeLine: { readonly text: string; readonly offset: number } | undefined, dataLine: number): number | undefined => {
  const dimensions = sizeLine === undefined ? null : RASTER_SIZE.exec(sizeLine.text);
  if (sizeLine === undefined || dimensions === null || dimensions[3] !== '8') {
    throw new IllustratorUnsupportedFeatureError(
      `binary data at native byte ${String(dataLine)} does not follow the size line of an 8-bit raster`,
      'native-raster-format',
    );
  }
  const pixels = Number(dimensions[1]) * Number(dimensions[2]);
  if (!Number.isSafeInteger(pixels)) {
    throw new ParseError('invalid raster size', sizeLine.offset);
  }
  return dimensions[4] === '1' ? pixels : undefined;
};

/**
 * Reads the records of native data from one line's start to another, one at a time, holding only the record it stands on.
 * Records end with CR or CR LF. One whose literal string, outside a comment, a backslash continues past its line end is joined, and the colour and alpha planes following `XI\n` are binary. Reading a range again gives the same records.
 */
export class NativeScanner {
  /** Whether the record the scanner stands on is a raster's data, which has no text. */
  binary = false;
  /** The byte offset where the record starts. */
  offset = 0;
  /** The byte offset where the next record starts. */
  position: number;

  private readonly bytes: Uint8Array;
  private readonly limit: number;
  private readonly work: NativeWork;
  private lineEnd = 0;
  private decoded: string | undefined;
  private data: RasterPlanes | undefined;
  // The last backslash found, and where the search for the next one goes on: no other lies between them.
  private backslash = -1;
  private searched = 0;
  // Only the line just before %%BeginData sizes the data, so a raster never takes the size of an earlier raster or of a comment.
  private previous = -1;
  private previousEnd = -1;

  constructor(bytes: Uint8Array, work: NativeWork, start = 0, end: number = bytes.length) {
    this.bytes = bytes;
    this.work = work;
    this.position = start;
    this.limit = end;
  }

  /** The text of the line the scanner stands on, decoded when first asked for. */
  get text(): string {
    this.decoded ??= this.textOf(this.offset, this.lineEnd);
    return this.decoded;
  }

  /** Whether the line can end in a comma and white space, told from its bytes so that no other line is decoded to find out. */
  get mayEndInComma(): boolean {
    const last = this.bytes[this.lineEnd - 1] ?? 0;
    return last === 44 || last <= 32 || last > 127;
  }

  /** The first byte of the line. */
  get first(): number | undefined {
    return this.bytes[this.offset];
  }

  // Text whose bytes are not UTF-8 is read again as continuedLine writes it.
  private textOf(start: number, end: number): string {
    this.work.checkRoom((end - start) * TEXT_WEIGHT);
    const text = decoder.decode(this.bytes.subarray(start, end));
    return text.includes('\\') || text.includes('\uFFFD') ? continuedLine(this.bytes, start, this.work).text : text;
  }

  // Whether the line from `start` to `cr` holds a backslash. The search runs a short way past the line, for the lines after it, and no further, so that a scanner of a few lines does not search the rest of the data.
  private holdsBackslash(start: number, cr: number): boolean {
    while (this.backslash < start) {
      const from = Math.max(this.searched, start);
      if (from >= cr) {
        return false;
      }
      const window = this.bytes.subarray(from, Math.max(cr, from + BACKSLASH_WINDOW));
      const found = window.indexOf(92);
      this.searched = from + (found === -1 ? window.length : found + 1);
      this.backslash = found === -1 ? this.backslash : from + found;
    }
    return this.backslash < cr;
  }

  /** Moves to the next record and returns whether there is one. */
  advance(): boolean {
    const { bytes } = this;
    const pending = this.data;
    if (pending !== undefined && !this.binary) {
      this.binary = true;
      this.offset = pending.offset;
      return true;
    }
    this.binary = false;
    this.data = undefined;
    const start = this.position;
    if (start >= this.limit) {
      return false;
    }
    const cr = bytes.indexOf(13, start);
    if (cr === -1) {
      throw unclosedLine(start);
    }
    checkLineLength(cr - start, start);
    // Each byte is counted before it is decoded, those past a continuation as the line is found to run on to the next CR.
    this.work.charge(cr - start + LINE_WEIGHT);
    let counted = cr;
    let end = cr;
    this.decoded = undefined;
    if (this.holdsBackslash(start, cr)) {
      const line = continuedLine(bytes, start, this.work, reached => {
        this.work.charge(reached - counted);
        counted = reached;
      });
      end = line.end;
      this.decoded = line.text;
    }
    this.offset = start;
    this.lineEnd = end;
    // Files saved by Illustrator on Windows end most lines with CR LF and some with CR alone.
    const afterCr = end + 1;
    this.position = bytes[afterCr] === 10 ? afterCr + 1 : afterCr;
    this.work.charge(this.position - counted);
    // Only a line that starts with %%B can be %%BeginData.
    const data = bytes[start] === PERCENT && bytes[start + 1] === PERCENT && bytes[start + 2] === 66 ? this.planesAfter(start, afterCr) : undefined;
    this.previous = start;
    this.previousEnd = end;
    if (data !== undefined) {
      this.data = data.record;
      this.position = data.end;
      this.previous = -1;
    }
    return true;
  }

  // Finds the planes that follow a %%BeginData line, which starts at `start` and whose CR ends at `afterCr`, and where they end; undefined for another line.
  private planesAfter(start: number, afterCr: number): { readonly record: RasterPlanes; readonly end: number } | undefined {
    const begin = BEGIN_DATA.exec(this.text);
    if (begin === null) {
      return undefined;
    }
    const { bytes, position, previous } = this;
    const alphaPixels = alphaLength(previous === -1 ? undefined : { text: this.textOf(previous, this.previousEnd), offset: previous }, start);
    // The count runs from the byte after the CR, so after CR LF it covers the LF, and then XI LF and the colour plane.
    const count = Number(begin[1]);
    const colorStart = position + 3;
    const alphaStart = afterCr + count;
    if (!Number.isSafeInteger(count) || alphaStart < colorStart) {
      throw new ParseError('invalid raster data count', start);
    }
    if (bytes[position] !== 88 || bytes[position + 1] !== 73 || bytes[position + 2] !== 10) {
      throw new ParseError('raster data must start with XI LF', position);
    }
    const end = alphaStart + (alphaPixels ?? 0);
    if (end > bytes.length) {
      throw new ParseError('truncated raster data', bytes.length);
    }
    const alpha = alphaPixels === undefined ? undefined : bytes.subarray(alphaStart, end);
    return { record: { kind: 'rasterData', color: bytes.subarray(colorStart, alphaStart), alpha, offset: position }, end };
  }

  /** Moves to the next record and returns it, or undefined after the last. */
  next(): NativeRecord | undefined {
    if (!this.advance()) {
      return undefined;
    }
    return this.binary && this.data !== undefined ? this.data : { kind: 'line', text: this.text, offset: this.offset };
  }
}

/** Every record of the native data, as `NativeScanner` reads them. */
export const tokenizeNative = (bytes: Uint8Array): Array<NativeRecord> => {
  const scanner = new NativeScanner(bytes, unboundedWork());
  const records: Array<NativeRecord> = [];
  for (let record = scanner.next(); record !== undefined; record = scanner.next()) {
    records.push(record);
  }
  return records;
};

// PostScript Language Reference, 3.2.2: the escapes that stand for a control character.
const LETTER_ESCAPES: ReadonlyMap<number, number> = new Map([
  [110, 10],
  [114, 13],
  [116, 9],
  [98, 8],
  [102, 12],
]);
const encoder = new TextEncoder();
// A name's bytes are UTF-8, and a byte order mark at their start is part of the name.
const nameDecoder = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true });

/** Unescapes a PostScript literal string into its bytes; `offset` locates the line holding it for a `ParseError`. */
export const parseNativeLiteralBytes = (literal: string, offset: number): Uint8Array => {
  if (!literal.startsWith('(') || !literal.endsWith(')')) {
    throw new ParseError('expected a PostScript literal string', offset);
  }
  const bytes = encoder.encode(literal.slice(1, -1));
  let index = bytes.indexOf(92);
  if (index === -1) {
    return bytes;
  }
  // An octal escape codes one byte of the name rather than a character, so the name is rebuilt as bytes. No byte of a longer UTF-8 sequence is a backslash, and no escape stands for more bytes than it takes, so the string is unescaped in place.
  let used = index;
  while (index < bytes.length) {
    const byte = bytes[index++] ?? 0;
    if (byte !== 92) {
      bytes[used++] = byte;
      continue;
    }
    // A backslash before the final parenthesis escapes it, so nothing closes the string.
    if (index === bytes.length) {
      throw new ParseError('unterminated PostScript literal string', offset);
    }
    // PostScript Language Reference, 3.2.2: \ddd is one to three octal digits with high-order overflow ignored, \n, \r, \t, \b and \f are control characters, a backslash before a line feed is dropped with it, and a backslash before any other character is dropped.
    let code = 0;
    let digits = 0;
    let digit = octalDigit(bytes[index]);
    while (digit !== undefined && digits < 3) {
      code = code * 8 + digit;
      digits++;
      index++;
      digit = octalDigit(bytes[index]);
    }
    if (digits > 0) {
      bytes[used++] = code % 256;
      continue;
    }
    const escaped = bytes[index++] ?? 0;
    if (escaped !== 10) {
      bytes[used++] = LETTER_ESCAPES.get(escaped) ?? escaped;
    }
  }
  return bytes.slice(0, used);
};

/** Decodes a UTF-8 name from a PostScript literal string. */
export const parseNativeLiteral = (literal: string, offset: number): string => nameDecoder.decode(parseNativeLiteralBytes(literal, offset));

const LINE_TERMINATORS: ReadonlySet<string> = new Set(['\n', '\r', '\u2028', '\u2029']);

// The index just past the PostScript literal string that starts at `start`, or undefined when none starts there. Its unescaped parentheses balance (PostScript Language Reference, 3.2.2), nested at most one level deep, and a backslash escapes the character after it unless that is a line terminator. The first parenthesis that closes the string ends it, so one pass finds the end with no backtracking, whatever the string's length.
const literalEnd = (text: string, start: number): number | undefined => {
  if (text.charAt(start) !== '(') {
    return undefined;
  }
  let depth = 1;
  for (let index = start + 1; index < text.length; index++) {
    const char = text.charAt(index);
    if (char === '\\') {
      index++;
      if (LINE_TERMINATORS.has(text.charAt(index))) {
        return undefined;
      }
    } else if (char === '(') {
      if (depth === 2) {
        return undefined;
      }
      depth++;
    } else if (char === ')') {
      depth--;
      if (depth === 0) {
        return index + 1;
      }
    }
  }
  return undefined;
};

/** Splits a line made of what `before` matches from its start, one PostScript literal string, then what `after` matches to its end, into the line, the groups of `before`, the string and the groups of `after`; undefined for any other line. `before` is anchored with `^`, and `after` with `^` and `$`. */
export const matchLiteralLine = (text: string, before: RegExp, after: RegExp): ReadonlyArray<string> | undefined => {
  const head = before.exec(text);
  if (head === null) {
    return undefined;
  }
  const start = head[0].length;
  const end = literalEnd(text, start);
  if (end === undefined) {
    return undefined;
  }
  const tail = after.exec(text.slice(end));
  return tail === null ? undefined : [text, ...head.slice(1), text.slice(start, end), ...tail.slice(1)];
};
