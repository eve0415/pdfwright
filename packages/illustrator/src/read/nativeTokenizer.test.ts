import type { RasterItem } from '../model/illustratorDocument.ts';
import type { NativeRecord } from './nativeTokenizer.ts';

import { ParseError, ResourceLimitError, UnsupportedFeatureError } from '@pdfwright/core';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { escapeNativeString } from '../native/nativeString.ts';
import { createNativeWriter } from '../native/nativeWriter.ts';
import { writeRaster } from '../native/writeRaster.ts';

import { NativeScanner, matchLiteralLine, parseNativeLiteral, tokenizeNative } from './nativeTokenizer.ts';
import { NativeWork } from './nativeWork.ts';

const lines = (records: ReadonlyArray<NativeRecord>): Array<string> => records.flatMap(record => (record.kind === 'line' ? [record.text] : []));
const encoder = new TextEncoder();

const thrown = (action: () => void): Error | undefined => {
  try {
    action();
  } catch (error: unknown) {
    if (error instanceof Error) {
      return error;
    }
    throw error;
  }
  return undefined;
};

describe('native tokenizer', () => {
  it('keeps binary raster bytes out of CR-delimited text lines', () => {
    const raster: RasterItem = {
      kind: 'raster',
      width: 1,
      height: 1,
      bounds: { x: 0, y: 0, width: 1, height: 1 },
      color: { space: 'cmyk', samples: new Uint8Array([13, 10, 37, 41]) },
      alpha: new Uint8Array([13]),
    };
    const writer = createNativeWriter();
    writeRaster(writer, raster, { itemPath: '0/0' });
    const native = writer.finish();
    const records = tokenizeNative(native);
    const data = records.find(record => record.kind === 'rasterData');
    expect(data).toStrictEqual({
      kind: 'rasterData',
      color: new Uint8Array([13, 10, 37, 41]),
      alpha: new Uint8Array([13]),
      offset: new TextDecoder().decode(native).indexOf('XI\n'),
    });
    expect(lines(records)).toContain('%%EndData');
    expect(lines(records)).toContain('XH');
  });

  it('records the byte offset of each line', () => {
    expect(tokenizeNative(encoder.encode('%!PS\r%%EndComments\r')).map(record => record.offset)).toStrictEqual([0, 5]);
  });

  // PostScript Language Reference, 3.2.2: inside a literal string a backslash before an end-of-line marker is dropped with it, so the record runs on past that CR.
  it.each([
    {
      case: 'a CR',
      native: '(a\\\rb) Ln\r%%EOF\r',
      expected: [
        { kind: 'line', text: '(ab) Ln', offset: 0 },
        { kind: 'line', text: '%%EOF', offset: 10 },
      ],
    },
    {
      case: 'a CR and LF',
      native: '(a\\\r\nb) Ln\r%%EOF\r',
      expected: [
        { kind: 'line', text: '(ab) Ln', offset: 0 },
        { kind: 'line', text: '%%EOF', offset: 11 },
      ],
    },
    { case: 'a CR inside a nested parenthesis', native: '(a(b\\\rc)) Ln\r', expected: [{ kind: 'line', text: '(a(bc)) Ln', offset: 0 }] },
    { case: 'a CR after an escaped closing parenthesis', native: '(a\\)\\\rb) Ln\r', expected: [{ kind: 'line', text: String.raw`(a\)b) Ln`, offset: 0 }] },
  ])('joins a record whose literal string continues after $case', ({ native, expected }) => {
    expect(tokenizeNative(encoder.encode(native))).toStrictEqual(expected);
  });

  it.each([
    { case: 'outside a literal string', native: 'a\\\rb\r', expected: ['a\\', 'b'] },
    { case: 'after a literal string closes', native: '(a)\\\rb\r', expected: ['(a)\\', 'b'] },
    { case: 'after an escaped backslash', native: '(a\\\\\rb)\r', expected: [String.raw`(a\\`, 'b)'] },
  ])('ends a record at a CR after a backslash $case', ({ native, expected }) => {
    expect(lines(tokenizeNative(encoder.encode(native)))).toStrictEqual(expected);
  });

  // A % outside a literal string starts a PostScript comment that runs to the end of the line, so a parenthesis in it opens no string and a backslash before its CR continues nothing.
  it.each([
    {
      case: 'a header comment',
      native: '%%For: (x\\\r%%EndComments\r',
      expected: [
        { kind: 'line', text: '%%For: (x\\', offset: 0 },
        { kind: 'line', text: '%%EndComments', offset: 11 },
      ],
    },
    {
      case: 'a comment after other tokens',
      native: 'a %(x\\\rb\r',
      expected: [
        { kind: 'line', text: 'a %(x\\', offset: 0 },
        { kind: 'line', text: 'b', offset: 7 },
      ],
    },
    {
      case: 'a commented dictionary entry',
      native: '%_(x\\\r%_/Document\r',
      expected: [
        { kind: 'line', text: '%_(x\\', offset: 0 },
        { kind: 'line', text: '%_/Document', offset: 6 },
      ],
    },
    {
      case: 'a comment on a continued line',
      native: '(a\\\rb) %(c\\\rd\r',
      expected: [
        { kind: 'line', text: '(ab) %(c\\', offset: 0 },
        { kind: 'line', text: 'd', offset: 12 },
      ],
    },
  ])('ends a record at a CR after a backslash in $case', ({ native, expected }) => {
    expect(tokenizeNative(encoder.encode(native))).toStrictEqual(expected);
  });

  it.each([
    { case: 'a literal string', native: '(50%\\\r) Ln\r', expected: [{ kind: 'line', text: '(50%) Ln', offset: 0 }] },
    { case: 'an earlier literal string on the line', native: '(a%) (b\\\rc) x\r', expected: [{ kind: 'line', text: '(a%) (bc) x', offset: 0 }] },
  ])('joins a record whose literal string continues after a % inside $case', ({ native, expected }) => {
    expect(tokenizeNative(encoder.encode(native))).toStrictEqual(expected);
  });

  it('reads escaped PostScript literal strings', () => {
    expect(parseNativeLiteral(String.raw`(Die \(outer\) \\ White)`, 0)).toBe(String.raw`Die (outer) \ White`);
    expect(parseNativeLiteral('(非表示)', 0)).toBe('非表示');
  });

  it('reads a literal string that ends in an escaped backslash', () => {
    expect(parseNativeLiteral(String.raw`(abc\\)`, 0)).toBe('abc\\');
  });

  // PostScript Language Reference, 3.2.2: one to three octal digits code a byte with high-order overflow ignored, five letters code control characters, a backslash before a line feed continues the line, and a backslash before any other character is dropped.
  it.each([
    { case: 'a three-digit octal escape', literal: String.raw`(a\101)`, expected: 'aA' },
    { case: 'a two-digit octal escape', literal: String.raw`(\12x)`, expected: '\nx' },
    { case: 'a one-digit octal escape', literal: String.raw`(a\7b)`, expected: 'a\u0007b' },
    { case: 'an octal escape that stops after three digits', literal: String.raw`(\0053)`, expected: '\u00053' },
    { case: 'an octal escape that stops at a digit that is not octal', literal: String.raw`(\18)`, expected: '\u00018' },
    { case: 'an octal escape beyond 255', literal: String.raw`(\501)`, expected: 'A' },
    { case: 'octal escapes of UTF-8 bytes', literal: String.raw`(caf\303\251)`, expected: 'café' },
    { case: 'the letter escapes', literal: String.raw`(\n\r\t\b\f)`, expected: '\n\r\t\b\f' },
    { case: 'a backslash before a line feed', literal: '(ab\\\ncd)', expected: 'abcd' },
    { case: 'a byte order mark at the start of an escaped name', literal: String.raw`(${'﻿'}\(a)`, expected: '﻿(a' },
    { case: 'a backslash before a character without an escape', literal: String.raw`(\q\8)`, expected: 'q8' },
  ])('reads $case', ({ literal, expected }) => {
    expect(parseNativeLiteral(literal, 0)).toBe(expected);
  });

  it('reads an empty literal string', () => {
    expect(parseNativeLiteral('()', 0)).toBe('');
  });

  it('gives each raster the alpha length of the size line before it', () => {
    // Two pixels and then three, so a reader that keeps the first size would take the wrong alpha plane for the second raster.
    const native = encoder.encode(
      `[ 1 0 0 1 0 0 ] 0 0 2 1 2 1 8 4 1 18 1 0 4 4 0 0\r%%BeginData: 5\rXI\nab12\r[ 1 0 0 1 0 0 ] 0 0 3 1 3 1 8 4 1 18 1 0 4 4 0 0\r%%BeginData: 4\rXI\nc345\r`,
    );
    expect(tokenizeNative(native).filter(record => record.kind === 'rasterData')).toStrictEqual([
      { kind: 'rasterData', color: encoder.encode('ab'), alpha: encoder.encode('12'), offset: 64 },
      { kind: 'rasterData', color: encoder.encode('c'), alpha: encoder.encode('345'), offset: 136 },
    ]);
  });

  it('reads a data count of 3 as an empty colour plane', () => {
    const native = encoder.encode('[ 1 0 0 1 0 0 ] 0 0 2 1 2 1 8 4 1 18 1 0 4 4 0 0\r%%BeginData: 3\rXI\n12\r');
    expect(tokenizeNative(native).find(record => record.kind === 'rasterData')).toStrictEqual({
      kind: 'rasterData',
      color: new Uint8Array(),
      alpha: encoder.encode('12'),
      offset: 64,
    });
  });

  // Files saved by Illustrator on Windows end most lines with CR LF and some with CR alone.
  it('ends a line at CR LF as at CR, without the LF in either line', () => {
    const records = tokenizeNative(encoder.encode('%!PS\r\n(a)\r%%EndComments\r\n%%EOF\r'));
    expect(records).toStrictEqual([
      { kind: 'line', text: '%!PS', offset: 0 },
      { kind: 'line', text: '(a)', offset: 6 },
      { kind: 'line', text: '%%EndComments', offset: 10 },
      { kind: 'line', text: '%%EOF', offset: 25 },
    ]);
  });

  // The data count runs from the byte after the CR, so after CR LF it covers the LF, XI LF and the colour plane.
  it('counts raster data from the LF that follows the CR of %%BeginData', () => {
    const native = encoder.encode('[ 1 0 0 1 0 0 ] 0 0 2 1 2 1 8 4 1 18 1 0 4 4 0 0\r\n%%BeginData: 7\r\nXI\nabc12\r\n%%EndData\r\n');
    const records = tokenizeNative(native);
    expect(records.find(record => record.kind === 'rasterData')).toStrictEqual({
      kind: 'rasterData',
      color: encoder.encode('abc'),
      alpha: encoder.encode('12'),
      offset: 66,
    });
    expect(lines(records).at(-1)).toBe('%%EndData');
  });

  // A size line whose alpha field is 0 has no alpha plane after the colour plane; the raster before it has one, so a tokenizer that keeps the earlier size would take two alpha bytes.
  it('reads no alpha plane for a raster whose size line has none', () => {
    const native = encoder.encode(
      `[ 1 0 0 1 0 0 ] 0 0 2 1 2 1 8 4 1 18 1 0 4 4 0 0\r%%BeginData: 5\rXI\nab12\r[ 1 0 0 1 0 0 ] 0 0 3 1 3 1 8 4 0 2 1 0 4 4 0 0\r%%BeginData: 6\rXI\ncde\r%%EndData\r`,
    );
    const records = tokenizeNative(native);
    expect(records.filter(record => record.kind === 'rasterData')).toStrictEqual([
      { kind: 'rasterData', color: encoder.encode('ab'), alpha: encoder.encode('12'), offset: 64 },
      { kind: 'rasterData', color: encoder.encode('cde'), alpha: undefined, offset: 135 },
    ]);
    expect(lines(records).at(-1)).toBe('%%EndData');
  });

  it.each([
    { name: 'parentheses nested one level', text: '(a(b)c) *', literal: '(a(b)c)' },
    { name: 'an escaped parenthesis', text: String.raw`(a\)b) *`, literal: String.raw`(a\)b)` },
    { name: 'a raw line feed', text: '(a\nb) *', literal: '(a\nb)' },
    { name: 'parentheses nested two levels', text: '(a((b))c) *', literal: undefined },
    { name: 'a backslash before a line feed', text: '(a\\\nb) *', literal: undefined },
    { name: 'a backslash before a paragraph separator', text: '(a\\\u2029b) *', literal: undefined },
    { name: 'a second string on the line', text: '(a) * (b) *', literal: undefined },
    { name: 'no closing parenthesis', text: String.raw`(a\) *`, literal: undefined },
  ])('splits off a literal string with $name only where it ends the string', ({ text, literal }) => {
    expect(matchLiteralLine(text, /^/u, /^ \*$/u)).toStrictEqual(literal === undefined ? undefined : [text, literal]);
  });
});

const literalOf = (length: number): string => `(${'a'.repeat(length - 2)})`;
const lineUnder =
  (line: string, { maxProcessedBytes = Number.POSITIVE_INFINITY, maxHeldBytes = Number.POSITIVE_INFINITY }) =>
  (): string => {
    const work = new NativeWork({ maxProcessedBytes, maxHeldBytes, stop: undefined });
    const scanner = new NativeScanner(encoder.encode(`${line}\r`), work);
    scanner.advance();
    return scanner.text;
  };

describe('the limits of one line', () => {
  // A line without a backslash is decoded as it is, for two bytes a character, one with a backslash is rewritten through buffers of 64 bytes and more, and the length of one that runs on past its first CR is known only at its end.
  it.each(
    [10, 65_536, 65_537].flatMap(length => [
      { name: 'without a backslash', length, line: literalOf(length), text: literalOf(length), room: 2 * length },
      {
        name: 'with a backslash',
        length,
        line: String.raw`(\(` + literalOf(length - 2).slice(1),
        text: String.raw`(\(` + literalOf(length - 2).slice(1),
        room: 18 * length + 192,
      },
      { name: 'continued past a CR', length, line: `(\\\r${literalOf(length - 2).slice(1)}`, text: literalOf(length - 2), room: 18 * length + 192 },
    ]),
  )('needs room for the copies of a line $name of $length bytes', ({ line, length, text, room }) => {
    expect(encoder.encode(line)).toHaveLength(length);
    expect(lineUnder(line, { maxHeldBytes: room })()).toBe(text);
    expect(lineUnder(line, { maxHeldBytes: room - 1 })).toThrow(ResourceLimitError);
    expect(lineUnder(line, { maxHeldBytes: room - 1 })).toThrow(expect.objectContaining({ reason: 'max-held-bytes' }));
  });

  it('counts each byte of a line and 16 more', () => {
    for (const line of [literalOf(10), '(\\\r\nabc\\\rd)']) {
      const bytes = line.length + 17;
      expect(lineUnder(line, { maxProcessedBytes: bytes })()).toBe(line.replaceAll(/\\\r\n?/gu, ''));
      expect(lineUnder(line, { maxProcessedBytes: bytes - 1 })).toThrow(
        expect.objectContaining({ constructor: ResourceLimitError, reason: 'max-processed-bytes' }),
      );
    }
  });

  it('counts the bytes of a line that runs on past its first CR up to each CR before it reads them', () => {
    // The string is continued past its last CR and never closes, which only reading its bytes shows: 3 before the first CR and 105 before the second.
    const unclosed = `(a\\\r${'b'.repeat(100)}\\`;
    expect(lineUnder(unclosed, { maxProcessedBytes: 16 + 104 })).toThrow(
      expect.objectContaining({ constructor: ResourceLimitError, reason: 'max-processed-bytes' }),
    );
    expect(lineUnder(unclosed, { maxProcessedBytes: 16 + 105 })).toThrow(expect.objectContaining({ constructor: ParseError, offset: 0 }));
  });
});

describe('native data the tokenizer cannot size', () => {
  it.each([
    { case: 'a raster of 16 bits per component', text: '[ 1 0 0 1 0 0 ] 0 0 2 1 2 1 16 4 1 18 1 0 4 4 0 0\r%%BeginData: 19\rXI\n0123456789abcdef1122\r' },
    { case: 'binary data after no raster size line', text: '%!PS\r%%BeginData: 5\rXI\nab\r' },
    // Only the line just before %%BeginData sizes the data, so a size written in an earlier comment does not.
    {
      case: 'binary data after a line other than a size line',
      text: '%[ 1 0 0 1 0 0 ] 0 0 1 1 1 1 8 4 0 2 1 0 4 4 0 0\r% unrelated\r%%BeginData: 7\rXI\nabcd\r',
    },
  ])('refuses $case with UnsupportedFeatureError', ({ text }) => {
    const error = thrown(() => {
      tokenizeNative(encoder.encode(text));
    });
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toMatchObject({ illustratorReason: 'native-raster-format' });
  });
});

describe('malformed native bytes', () => {
  it('reports a line without its CR at the line start', () => {
    const error = thrown(() => {
      tokenizeNative(encoder.encode('%!PS\r%%Title'));
    });
    expect(error).toBeInstanceOf(ParseError);
    expect(error).toMatchObject({ offset: 5 });
  });

  it('reports a literal string continued past the end of the data at the line start', () => {
    const error = thrown(() => {
      tokenizeNative(encoder.encode('%!PS\r(a\\\r\n'));
    });
    expect(error).toBeInstanceOf(ParseError);
    expect(error).toMatchObject({ offset: 5 });
  });

  it('reports a comment on a continued line that has no closing CR at the line start', () => {
    const error = thrown(() => {
      tokenizeNative(encoder.encode('%!PS\r(a\\\rb) %c'));
    });
    expect(error).toBeInstanceOf(ParseError);
    expect(error).toMatchObject({ offset: 5 });
  });

  it('reports raster data that ends early at the end of the data', () => {
    const native = encoder.encode('[ 1 0 0 1 0 0 ] 0 0 2 2 2 2 8 4 1 18 1 0 4 4 0 0\r%%BeginData: 7\rXI\n1234');
    const error = thrown(() => {
      tokenizeNative(native);
    });
    expect(error).toBeInstanceOf(ParseError);
    expect(error).toMatchObject({ offset: native.length });
  });

  // 32 MiB is 33,554,432 bytes. The tokenizer rewrites the second line as it reads, which runs on past a CR well within the limit.
  it.each([
    { case: 'plain line', start: '%', kept: '%' },
    { case: 'continued line', start: '(\\\r', kept: '(' },
  ])('reads a $case of 32 MiB and refuses one of a byte more at its start', { timeout: 60_000 }, ({ start, kept }) => {
    const prefix = encoder.encode(`%!PS\r${start}`);
    const native = new Uint8Array(5 + 33_554_432 + 2).fill(97);
    native.set(prefix);
    native[5 + 33_554_432] = 13;
    const [, line] = tokenizeNative(native.subarray(0, -1));
    expect(line).toMatchObject({ kind: 'line', offset: 5 });
    expect(line?.kind === 'line' && line.text === `${kept}${'a'.repeat(33_554_432 - start.length)}`).toBe(true);
    native[5 + 33_554_432] = 97;
    native[5 + 33_554_433] = 13;
    const error = thrown(() => {
      tokenizeNative(native);
    });
    expect(error).toBeInstanceOf(ResourceLimitError);
    expect(error).toMatchObject({ illustratorReason: 'native-line-length', offset: 5 });
  });

  it('reports a literal string that is not closed', () => {
    const error = thrown(() => {
      parseNativeLiteral('(open', 12);
    });
    expect(error).toBeInstanceOf(ParseError);
    expect(error).toMatchObject({ offset: 12 });
  });

  it.each([
    { case: 'an escaped closing parenthesis', literal: String.raw`(abc\)` },
    { case: 'an escaped backslash and an escaped closing parenthesis', literal: String.raw`(abc\\\)` },
  ])('reports a literal string whose last character is $case', ({ literal }) => {
    const error = thrown(() => {
      parseNativeLiteral(literal, 12);
    });
    expect(error).toBeInstanceOf(ParseError);
    expect(error).toMatchObject({ offset: 12 });
  });

  it('reports a literal string that is not opened', () => {
    const error = thrown(() => {
      parseNativeLiteral('abc)', 7);
    });
    expect(error).toBeInstanceOf(ParseError);
    expect(error).toMatchObject({ offset: 7 });
  });

  // The %%BeginData line starts at byte 49 in each input; the raster size line before it gives two pixels.
  const sizeLine = '[ 1 0 0 1 0 0 ] 0 0 2 1 2 1 8 4 1 18 1 0 4 4 0 0\r';
  it.each([
    { name: 'a data count below 3', native: `${sizeLine}%%BeginData: 2\rXI\n12\r`, offset: 49 },
    { name: 'raster data that does not start with XI LF', native: `${sizeLine}%%BeginData: 3\rXJ\n12\r`, offset: 64 },
    // A width past the largest double times a height of 0 gives no number of pixels, which must not let the data run past its end unchecked.
    {
      name: 'a raster size whose pixel count is not a number',
      native: `[ 1 0 0 1 0 0 ] 0 0 ${'9'.repeat(309)} 0 ${'9'.repeat(309)} 0 8 4 1 18 1 0 4 4 0 0\r%%BeginData: 4\rXI\na\r%AI5_BeginLayer\r`,
      offset: 0,
    },
    {
      name: 'a raster size of more than 2^53 pixels',
      native: `[ 1 0 0 1 0 0 ] 0 0 99999999999 99999 99999999999 99999 8 4 1 18 1 0 4 4 0 0\r%%BeginData: 3\rXI\n\r`,
      offset: 0,
    },
  ])('reports $name at its offset', ({ native, offset }) => {
    const error = thrown(() => {
      tokenizeNative(encoder.encode(native));
    });
    expect(error).toBeInstanceOf(ParseError);
    expect(error).toMatchObject({ offset });
  });
});

// No line can spell a raster size or %%BeginData line, which need digits; multi-byte characters make byte and character offsets differ.
// A backslash comes only as an escape pair, since one before an end-of-line marker inside a literal string continues the line.
const lineText = fc.string({
  unit: fc.constantFrom('a', ' ', '%', ':', '(', ')', String.raw`\(`, String.raw`\)`, String.raw`\\`, String.raw`\a`, 'é', '非', '😀', '\n'),
  maxLength: 12,
});
const nameText = fc.string({ unit: fc.constantFrom('a', ' ', '(', ')', '\\', 'é', '非', '😀'), maxLength: 12 });

// A line that starts with LF after a CR would make that CR a CR LF.
const ruledLine = fc.record({ text: lineText.filter(text => !text.startsWith('\n')), end: fc.constantFrom('\r', '\r\n') });

describe('properties', () => {
  it('splits text ended by CR or CR LF back into its lines at their byte offsets', async () => {
    await fc.assert(
      fc.property(fc.array(ruledLine, { maxLength: 8 }), lineList => {
        const records = tokenizeNative(encoder.encode(lineList.map(({ text, end }) => `${text}${end}`).join('')));
        const offsets = lineList.map((_, index) => lineList.slice(0, index).reduce((sum, { text, end }) => sum + encoder.encode(text).length + end.length, 0));
        expect(records).toStrictEqual(lineList.map(({ text }, index) => ({ kind: 'line', text, offset: offsets[index] })));
      }),
    );
  });

  // One expression over the whole line is the independent reading of a literal string whose parentheses balance one level deep. It backtracks once for each character of the string, so it only runs on short lines here.
  const LITERAL = String.raw`(\((?:\\.|[^\\()]|\((?:\\.|[^\\()])*\))*\))`;
  const linePiece = fc.constantFrom(
    '(',
    ')',
    '((',
    '))',
    '\\',
    String.raw`\(`,
    String.raw`\)`,
    '\\\n',
    '\\\r',
    '\\\u2028',
    String.raw`\😀`,
    'a',
    ' ',
    '*',
    'X',
    '\n',
    '\r',
    '\u2028',
    '\u2029',
    '😀',
  );
  const lineText = fc.string({ unit: linePiece, maxLength: 8 });
  const literalLine = fc.oneof(
    lineText,
    fc.tuple(lineText, lineText, lineText).map(([before, inside, after]) => `${before} (${inside}) ${after} X`),
    lineText.map(inside => `(${inside}) *`),
  );
  it.each([
    { name: 'at its start', before: /^/u, after: /^ \*$/u, whole: new RegExp(String.raw`^${LITERAL} \*$`, 'u') },
    { name: 'between operands', before: /^(\S+) /u, after: /^ (\S+) X$/u, whole: new RegExp(String.raw`^(\S+) ${LITERAL} (\S+) X$`, 'u') },
  ])('splits a line with a literal string $name as one expression over the whole line does', async ({ before, after, whole }) => {
    await fc.assert(
      fc.property(literalLine, text => {
        const expected = whole.exec(text);
        expect(matchLiteralLine(text, before, after)).toStrictEqual(expected === null ? undefined : [...expected]);
      }),
    );
  });

  it('reads back every name the native writer escapes', async () => {
    await fc.assert(
      fc.property(nameText, name => {
        expect(parseNativeLiteral(new TextDecoder().decode(escapeNativeString(name)), 0)).toBe(name);
      }),
    );
  });
});
