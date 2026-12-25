import { ParseError } from '@pdfwright/core';

import { IllustratorUnsupportedFeatureError } from '../error/illustratorUnsupportedFeatureError.ts';
import { isUtf8 } from '../native/nativeString.ts';

/** One text line ended by CR or CR LF, which runs on past a line end that continues a literal string outside a comment and drops that continuation from its text, or the binary colour and alpha planes of a raster, with the byte offset where it starts in the native data; `alpha` is `undefined` for a raster without an alpha plane. */
export type NativeRecord =
  | { readonly kind: 'line'; readonly text: string; readonly offset: number }
  | { readonly kind: 'rasterData'; readonly color: Uint8Array; readonly alpha: Uint8Array | undefined; readonly offset: number };

const decoder = new TextDecoder();
// The raster size line: width and height, bits per component, component count and whether an alpha plane follows the colour plane, as observed in files saved by Illustrator 28 to 31 and in this package's output.
const RASTER_SIZE = /^\[[^\]]*\]\s+0 0\s+(\d+)\s+(\d+)\s+\d+\s+\d+\s+(\d+)\s+\d+\s+([01])\s+/u;
const BEGIN_DATA = /^%%BeginData: (\d+)$/u;

const octalDigit = (code: number | undefined): number | undefined => (code !== undefined && code >= 48 && code <= 55 ? code - 48 : undefined);

interface Line {
  readonly text: string;
  /** The offset of the CR that ends the line. */
  readonly end: number;
}

// PostScript Language Reference, 3.2.2: inside a literal string, a backslash before an end-of-line marker (CR, LF or CR LF) is dropped with it, so a string may run on past the CR that would end a native line.
// Inside a string, keep UTF-8 runs and octal runs as written. Express mixed runs and invalid raw UTF-8 as octal so the literal parser can recover their bytes.
const continuedLine = (bytes: Uint8Array, start: number): Line => {
  const kept: Array<number> = [];
  const run: Array<number> = [];
  const written: Array<number> = [];
  let raw = 0;
  let octal = 0;
  const flush = (): void => {
    if (run.length === 0) {
      return;
    }
    if (octal === run.length || (raw === run.length && isUtf8(Uint8Array.from(run)))) {
      for (const value of raw === run.length ? run : written) {
        kept.push(value);
      }
    } else {
      for (const value of run) {
        kept.push(92, 48 + (value >> 6), 48 + ((value >> 3) & 7), 48 + (value & 7));
      }
    }
    run.length = 0;
    written.length = 0;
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
      } else if (code % 256 > 127) {
        run.push(code % 256);
        written.push(...bytes.subarray(position, position + 1 + digits));
        octal++;
        position += 1 + digits;
      } else if (next !== undefined && next > 127) {
        // A backslash before a character without an escape is dropped.
        run.push(next);
        written.push(byte, next);
        position += 2;
      } else {
        flush();
        // An escape is kept whole, so an escaped parenthesis or backslash neither opens nor closes the string.
        kept.push(byte);
        if (next !== undefined) {
          kept.push(next);
        }
        position += 2;
      }
    } else if (depth > 0 && byte > 127) {
      run.push(byte);
      written.push(byte);
      raw++;
      position++;
    } else if (depth === 0 && byte === 37) {
      // A % outside a literal string starts a PostScript comment, which runs to the end of the line with no string syntax, so its bytes are kept as written and its CR ends the line.
      const cr = bytes.indexOf(13, position);
      if (cr === -1) {
        throw new ParseError('native line is missing its closing CR', start);
      }
      for (const value of bytes.subarray(position, cr)) {
        kept.push(value);
      }
      position = cr;
    } else {
      flush();
      if (byte === 40) {
        depth++;
      } else if (byte === 41 && depth > 0) {
        depth--;
      }
      kept.push(byte);
      position++;
    }
    byte = bytes[position];
  }
  if (byte === undefined) {
    throw new ParseError('native line is missing its closing CR', start);
  }
  flush();
  return { text: decoder.decode(Uint8Array.from(kept)), end: position };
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

/** Reads records ended by CR or CR LF, joining a record whose literal string, outside a comment, a backslash continues past its line end, while treating the colour and alpha planes following `XI\n` as binary. */
export const tokenizeNative = (bytes: Uint8Array): Array<NativeRecord> => {
  const records: Array<NativeRecord> = [];
  let position = 0;
  // Only the line just before %%BeginData sizes the data, so a raster never takes the size of an earlier raster or of a comment.
  let previous: { readonly text: string; readonly offset: number } | undefined;
  while (position < bytes.length) {
    const start = position;
    const cr = bytes.indexOf(13, start);
    if (cr === -1) {
      throw new ParseError('native line is missing its closing CR', start);
    }
    const plain = bytes.subarray(start, cr);
    const text = plain.includes(92) ? undefined : decoder.decode(plain);
    const { text: line, end: lineEnd } = text === undefined || text.includes('\uFFFD') ? continuedLine(bytes, start) : { text, end: cr };
    records.push({ kind: 'line', text: line, offset: start });
    // Files saved by Illustrator on Windows end most lines with CR LF and some with CR alone.
    const afterCr = lineEnd + 1;
    position = bytes[afterCr] === 10 ? afterCr + 1 : afterCr;
    const sizeLine = previous;
    previous = { text: line, offset: start };
    const begin = BEGIN_DATA.exec(line);
    if (begin === null) {
      continue;
    }
    const alphaPixels = alphaLength(sizeLine, start);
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
    const alpha = alphaPixels === undefined ? undefined : bytes.slice(alphaStart, end);
    records.push({ kind: 'rasterData', color: bytes.slice(colorStart, alphaStart), alpha, offset: position });
    previous = undefined;
    position = end;
  }
  return records;
};

// PostScript Language Reference, 3.2.2: the escapes that stand for a control character.
const LETTER_ESCAPES: ReadonlyMap<string, number> = new Map([
  ['n', 10],
  ['r', 13],
  ['t', 9],
  ['b', 8],
  ['f', 12],
]);
const encoder = new TextEncoder();
// A name's bytes are UTF-8, and a byte order mark at their start is part of the name.
const nameDecoder = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true });

const appendUtf8 = (bytes: Array<number>, text: string): void => {
  for (const byte of encoder.encode(text)) {
    bytes.push(byte);
  }
};

/** Unescapes a PostScript literal string into its bytes; `offset` locates the line holding it for a `ParseError`. */
export const parseNativeLiteralBytes = (literal: string, offset: number): Uint8Array => {
  if (!literal.startsWith('(') || !literal.endsWith(')')) {
    throw new ParseError('expected a PostScript literal string', offset);
  }
  const end = literal.length - 1;
  if (!literal.includes('\\')) {
    return encoder.encode(literal.slice(1, end));
  }
  // An octal escape codes one byte of the name rather than a character, so the name is rebuilt as bytes.
  const bytes: Array<number> = [];
  let run = 1;
  for (let index = 1; index < end; index++) {
    if (literal.charAt(index) !== '\\') {
      continue;
    }
    appendUtf8(bytes, literal.slice(run, index));
    index++;
    // A backslash before the final parenthesis escapes it, so nothing closes the string.
    if (index === end) {
      throw new ParseError('unterminated PostScript literal string', offset);
    }
    // PostScript Language Reference, 3.2.2: \ddd is one to three octal digits with high-order overflow ignored, \n, \r, \t, \b and \f are control characters, a backslash before a line feed is dropped with it, and a backslash before any other character is dropped.
    let code = 0;
    let digits = 0;
    let digit = octalDigit(literal.charCodeAt(index));
    while (digit !== undefined && digits < 3) {
      code = code * 8 + digit;
      digits++;
      index++;
      digit = octalDigit(literal.charCodeAt(index));
    }
    if (digits > 0) {
      bytes.push(code % 256);
      run = index;
      index--;
      continue;
    }
    const escaped = literal.charAt(index);
    const letter = LETTER_ESCAPES.get(escaped);
    if (letter !== undefined) {
      bytes.push(letter);
    }
    run = letter !== undefined || escaped === '\n' ? index + 1 : index;
  }
  appendUtf8(bytes, literal.slice(run, end));
  return Uint8Array.from(bytes);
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
