import type { WorkBudget } from '../error/workBudget.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { IndirectObjectContext, ParsedIndirectObject } from './indirectObject.ts';
import type { LexContext } from './lexer.ts';
import type { LoadWarning } from './loadWarning.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { isUint8Array } from '../bytes/isUint8Array.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { processedBytesBudget } from '../error/workBudget.ts';
import { PdfDictionaryEntries, pdfInteger, pdfName } from '../object/pdfObject.ts';
import { heldContiguousBytes } from '../object/streamBytes.ts';
import { comparison } from '../testing/byteComparison.ts';

import { ByteSource } from './byteSource.ts';
import { EndstreamIndex } from './endstreamIndex.ts';
import { parseIndirectObject } from './indirectObject.ts';
import { DEFAULT_MAX_TOKEN_BYTES } from './lexer.ts';
import { DEFAULT_MAX_OBJECT_VALUES } from './parseObject.ts';

const unlimited = (): WorkBudget => processedBytesBudget(Number.MAX_SAFE_INTEGER);

const encode = (text: string): Uint8Array => Uint8Array.from(text, character => character.codePointAt(0) ?? 0);

const ignore = (): void => {
  // Warnings are not under test here.
};

interface Result {
  object: ParsedIndirectObject;
  warnings: Array<LoadWarning>;
}

const lexContext = (warn: (warning: LoadWarning) => void = ignore): LexContext => ({
  warn,
  maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
  maxObjectBytes: Number.POSITIVE_INFINITY,
  names: new Map(),
});

// The context of a parse of `source`, with `endstreams` as the index of its endstream keywords.
const objectContext = (context: LexContext, source: ByteSource, endstreams = new EndstreamIndex(source)): IndirectObjectContext => ({
  ...context,
  maxNesting: 256,
  maxObjectValues: DEFAULT_MAX_OBJECT_VALUES,
  source,
  endstreams,
});

// Parses the object at `offset` of one array, charging `meter`.
const parseBytes = (bytes: Uint8Array, offset: number, meter: WorkBudget, maxObjectValues = DEFAULT_MAX_OBJECT_VALUES): ParsedIndirectObject => {
  const source = new ByteSource(bytes);
  return parseIndirectObject(source.window(offset), offset, { ...objectContext(lexContext(), source), maxObjectValues }, meter);
};

it('counts the stream dictionary as the object and leaves the raw stream data outside the count', () => {
  const bytes = encode('7 0 obj\n<</Length 3>>\nstream\nabc\nendstream\nendobj');
  const read = (maxObjectValues: number): ParsedIndirectObject => parseBytes(bytes, 0, unlimited(), maxObjectValues);
  expect(read(3).value).toStrictEqual({
    kind: 'stream',
    dictionary: new PdfDictionaryEntries([[pdfName('Length').bytes, pdfInteger(3)]]),
    data: encode('abc'),
  });
  expect(() => read(2)).toThrow(ResourceLimitError);
  expect(() => read(2)).toThrow(expect.objectContaining({ reason: 'max-object-values' }));
});

// Parses the object at `offset` of `text`, which starts `base` bytes into its file.
const parse = (text: string, offset = 0, base = 0, warnings: Array<LoadWarning> = []): Result => {
  const source = new ByteSource([new Uint8Array(base), encode(text)]);
  const window = source.window(base + offset);
  const context = lexContext(warning => {
    warnings.push(warning);
  });
  const object = parseIndirectObject(window, base + offset - window.base, objectContext(context, source), unlimited());
  return { object, warnings };
};

const data = (result: Result): string =>
  result.object.value.kind === 'stream' ? new TextDecoder('latin1').decode(heldContiguousBytes(result.object.value.data)) : '';

const parseInSource = (
  source: ByteSource,
  offset: number,
  { meter = unlimited(), endstreams = new EndstreamIndex(source), context = lexContext() } = {},
): ParsedIndirectObject =>
  source.parseAt(offset, context, meter, (window, local, parseContext, parseMeter) =>
    parseIndirectObject(window, local, objectContext(parseContext, source, endstreams), parseMeter),
  );

// Parses the object after the comment that starts the file, collecting its warnings.
const parseCollecting = (source: ByteSource): Result => {
  const warnings: Array<LoadWarning> = [];
  const context = lexContext(warning => {
    warnings.push(warning);
  });
  return { object: parseInSource(source, 7, { context }), warnings };
};

const dataOf = (object: ParsedIndirectObject): Uint8Array => (object.value.kind === 'stream' ? heldContiguousBytes(object.value.data) : new Uint8Array());

const splitStreamData = (result: Result) => {
  const { object } = result;
  if (object.value.kind !== 'stream') {
    throw new Error('missing stream');
  }
  const { data, ...stream } = object.value;
  return { data: heldContiguousBytes(data), rest: { ...result, object: { ...object, value: stream } } };
};

const lengthEntry = (result: Result): PdfDirectObject | undefined =>
  result.object.value.kind === 'stream' ? result.object.value.dictionary.get(pdfName('Length').bytes) : undefined;

// White space longer than the segment that `splitAround` cuts out of it.
const SPACES = 65_536;

// What a parse of the object at the start of `segments` charges.
const readCounting = (segments: ReadonlyArray<Uint8Array>, budget = Number.MAX_SAFE_INTEGER): number => {
  const meter = processedBytesBudget(budget);
  parseInSource(new ByteSource(segments), 0, { meter });
  return meter.used;
};

// Cuts at `at` and 4,096 bytes later, so that the white space runs through a segment of its own.
const splitAround = (whole: Uint8Array, at: number): Array<Uint8Array> => [whole.subarray(0, at), whole.subarray(at, at + 4096), whole.subarray(at + 4096)];

// Whether a read succeeds with `charged` bytes of budget, and with one byte fewer.
const underBudgets = (segments: ReadonlyArray<Uint8Array>, charged: number): ReadonlyArray<string> =>
  [charged, charged - 1].map(budget => {
    try {
      readCounting(segments, budget);
      return 'read';
    } catch (error: unknown) {
      return error instanceof ResourceLimitError ? error.reason : 'other';
    }
  });

// A one-byte stream with `spaces` spaces before endobj.
const endobjAfterSpaces = (spaces: number): Uint8Array => encode(`1 0 obj <</Length 1>> stream\nx\nendstream${' '.repeat(spaces)}endobj\n`);

// A one-byte stream with `spaces` spaces before endstream.
const endstreamAfterSpaces = (spaces: number): Uint8Array => encode(`1 0 obj <</Length 1>> stream\nx\n${' '.repeat(spaces)}endstream\nendobj\n`);

// A stream with `blanks` spaces and tabs between the keyword stream and its end-of-line marker, and `ending` after its data.
const afterBlanks = (blanks: number, ending: string): string => `1 0 obj <</Length 3>> stream${' \t'.repeat(blanks / 2)}\nq Q\n${ending}`;

// How a parse of `afterBlanks` ends, and what it charges.
const chargedAfterBlanks = (blanks: number, ending: string): readonly [string, number] => {
  const meter = unlimited();
  try {
    parseBytes(encode(afterBlanks(blanks, ending)), 0, meter);
    return ['read', meter.used];
  } catch (error: unknown) {
    return [error instanceof ParseError ? 'refused' : 'other', meter.used];
  }
};

// Reads the stream `value` with `after` behind its endstream: the value's kind, where the object ends past the keyword, and the missing-endobj warnings.
const readFollowed = (value: string, after: string) => {
  const { object, warnings } = parseCollecting(new ByteSource(encode(`%head\n\n1 0 obj ${value}${after}`)));
  const start = '%head\n\n1 0 obj '.length + value.length;
  return [
    object.value.kind,
    object.source.objectEnd - start,
    object.source.clean,
    warnings.filter(({ code }) => code === 'missing-endobj').map(({ offset = 0, objectNumber }) => [offset - start, objectNumber]),
  ];
};

// What a parse of the object at the start of `text` is charged, with `endstreams` as its index when given.
const chargedFor = (text: string, endstreams?: EndstreamIndex): number => {
  const source = new ByteSource(encode(text));
  const meter = unlimited();
  parseInSource(source, 0, endstreams === undefined ? { meter } : { meter, endstreams });
  return meter.used;
};

describe('indirect object parser', () => {
  it('reads the header, the value and the extent of an object', () => {
    const result = parse('xx 12 3 obj\n<</A 1>>\nendobj\n', 3, 100);
    expect([result.object.objectNumber, result.object.generation, result.object.value.kind]).toStrictEqual([12, 3, 'dictionary']);
    expect(result.object.source).toStrictEqual({ kind: 'file', objectStart: 103, valueStart: 112, valueEnd: 120, objectEnd: 127, clean: true });
    expect(result.warnings).toStrictEqual([]);
  });

  it('reads stream data after CR LF or LF using a direct Length', () => {
    const crlf = parse('1 0 obj <</Length 5>> stream\r\nab\ncd\r\nendstream endobj');
    expect([data(crlf), lengthEntry(crlf), crlf.object.source.clean]).toStrictEqual(['ab\ncd', { kind: 'integer', value: 5 }, true]);
    expect(crlf.object.source).toMatchObject({ valueStart: 8, valueEnd: 46, objectEnd: 53, stream: { dictionaryEnd: 21, dataStart: 30, dataEnd: 35 } });
    expect(data(parse('1 0 obj <</Length 3>> stream\nabcendstream\nendobj'))).toBe('abc');
  });

  it('keeps data that contains the bytes endstream when Length says so', () => {
    expect(data(parse('1 0 obj <</Length 13>> stream\nendstream abc\nendstream endobj'))).toBe('endstream abc');
  });

  it('accepts a lone CR after stream with a warning', () => {
    const result = parse('1 0 obj <</Length 2>> stream\r\nx\nendstream endobj'.replace('\r\n', '\r'));
    expect([data(result), result.object.source.clean]).toStrictEqual(['x\n', false]);
    expect(result.warnings.map(warning => [warning.code, warning.objectNumber])).toStrictEqual([['stream-keyword-cr', 1]]);
  });

  it('skips spaces between the keyword stream and its end-of-line marker with a warning', () => {
    const spaced = parse('1 0 obj <</Length 3>> stream \t\r\nq Q\nendstream endobj');
    const bare = parse('1 0 obj <</Length 5>> stream[1 2]\nendstream endobj');
    expect([data(spaced), spaced.warnings.map(warning => warning.code), data(bare), bare.warnings.map(warning => warning.code)]).toStrictEqual([
      'q Q',
      ['stream-keyword-eol'],
      '[1 2]',
      ['stream-keyword-eol'],
    ]);
  });

  it('reads at most 1,024 spaces and tabs between the keyword stream and its end-of-line marker', () => {
    const atLimit = parse(afterBlanks(1024, 'endstream endobj'));
    // Past the limit the keyword has no end-of-line marker, so the data starts right after it, where the Length does not hold.
    const past = parse(afterBlanks(1026, 'endstream endobj'));
    expect([
      [data(atLimit), atLimit.warnings.map(warning => warning.code)],
      [data(past), past.warnings.map(warning => warning.code)],
    ]).toStrictEqual([
      ['q Q', ['stream-keyword-eol']],
      [`${' \t'.repeat(513)}\nq Q`, ['stream-keyword-eol', 'stream-length-recovered']],
    ]);
  });

  it('charges the spaces and tabs read after the keyword stream, also when the parse then fails', () => {
    const [read, bare] = [chargedAfterBlanks(1024, 'endstream endobj'), chargedAfterBlanks(0, 'endstream endobj')];
    const [failed, bareFailed] = [chargedAfterBlanks(1024, 'nope'), chargedAfterBlanks(0, 'nope')];
    // The parse that fails fails only once the search for endstream has read, and charged, the whole source, the blanks among it.
    expect([read[0], read[1] - bare[1], failed[0], failed[1] - bareFailed[1]]).toStrictEqual(['read', 1024, 'refused', 2048]);
  });

  it('accepts a missing endobj before another object or the end of the file', () => {
    const next = parse('1 0 obj 5\n2 0 obj 6 endobj');
    expect([next.object.value, next.object.source.objectEnd, next.warnings.map(warning => warning.code)]).toStrictEqual([
      { kind: 'integer', value: 5 },
      9,
      ['missing-endobj'],
    ]);
    expect(next.warnings.map(warning => warning.offset)).toStrictEqual([10]);
    const texts = ['1 0 obj 5 xref', '1 0 obj 5 trailer', '1 0 obj 5 startxref', '1 0 obj 5 '];
    expect(texts.map(text => parse(text).object.source.clean)).toStrictEqual([false, false, false, false]);
  });

  // Ghostscript 10.05.1, MuPDF 1.25.1 and Poppler 25.03 read a stream whatever follows its endstream.
  it('reads a stream with anything where endobj belongs', () => {
    const values = ['<</Length 3>>stream\nabc\nendstream', '<<>>stream\nabc\nendstream'];
    for (const value of values) {
      expect([' endxxx\n', '\n>>\nendobj', '\n12 endobj', '\n2 0 obj', '\n(abc', '\n'].map(after => readFollowed(value, after))).toStrictEqual(
        Array.from({ length: 6 }, () => ['stream', 0, false, [[1, 1]]]),
      );
      // The object ends with the keyword, so that a scan goes on from the header that follows it.
      expect(readFollowed(value, '\nendobj5 0 obj')).toStrictEqual(['stream', 7, false, [[1, 1]]]);
    }
  });

  it('reads an integer whose endobj runs into the next object', () => {
    const { object, warnings } = parse('1 0 obj 5 endobj2 0 obj');
    expect([object.value, object.source.objectEnd, warnings.map(({ code, offset }) => [code, offset])]).toStrictEqual([
      { kind: 'integer', value: 5 },
      16,
      [['missing-endobj', 10]],
    ]);
  });

  // ParseError carries no reason for PDF syntax, so the words that name the failing construct stand in for one.
  it.each([
    ['a header without the keyword obj', '1 0 5', 0, /header/],
    ['a header with one number', ' 1 obj', 1, /header/],
    ['a negative object number', '-1 0 obj 5 endobj', 0, /header/],
    ['a negative generation', '1 -1 obj 5 endobj', 0, /header/],
    ['a stream after something other than a dictionary', '1 0 obj [1] stream\nx endstream endobj', 12, /dictionary/],
    ['stray content before endobj', '1 0 obj 5 6 endobj', 10, /endobj/],
    ['stray content after a dictionary', '1 0 obj <</A 1>> 6 endobj', 17, /endobj/],
    ['stream data with no endstream', '1 0 obj <<>> stream\nabc', 20, /endstream/],
  ] as const)('rejects %s at its offset', (_, text, offset, words) => {
    expect(() => parse(text)).toThrow(ParseError);
    expect(() => parse(text)).toThrow(expect.objectContaining({ offset }));
    expect(() => parse(text)).toThrow(words);
  });

  it('reads an empty stream with Length 0 cleanly', () => {
    const result = parse('1 0 obj <</Length 0>> stream\nendstream endobj');
    expect([data(result), result.object.source.clean, result.warnings]).toStrictEqual(['', true, []]);
  });

  it('warns about a stream keyword at the end of the file before rejecting it', () => {
    const warnings: Array<LoadWarning> = [];
    const run = (): void => {
      warnings.length = 0;
      parse('1 0 obj <<>> stream', 0, 0, warnings);
    };
    expect(run).toThrow(ParseError);
    expect(run).toThrow(expect.objectContaining({ offset: 19 }));
    expect(warnings.map(warning => warning.code)).toStrictEqual(['stream-keyword-eol']);
  });

  it('numbers warnings only once the header has been read', () => {
    const before: Array<LoadWarning> = [];
    expect(() => parse('/A#zz 0 obj 5 endobj', 0, 0, before)).toThrow(ParseError);
    const after = parse('1 0 obj /A#zz endobj').warnings;
    expect([before.map(warning => [warning.code, 'objectNumber' in warning]), after.map(warning => [warning.code, warning.objectNumber])]).toStrictEqual([
      [['malformed-name-escape', false]],
      [['malformed-name-escape', 1]],
    ]);
  });

  it('rejects stream data with no endstream at the start of the data', () => {
    const source = new ByteSource(encode('1 0 obj <<>> stream\nabc'));
    const parseUnended = (): ParsedIndirectObject => parseInSource(source, 0);
    expect(parseUnended).toThrow(ParseError);
    expect(parseUnended).toThrow(expect.objectContaining({ offset: 20 }));
  });

  it('parses an object whose stream crosses segment boundaries', () => {
    const bytes = encode('1 0 obj <</Length 10>> stream\n0123456789\nendstream\nendobj\n');
    const chunks = [bytes.subarray(0, 12), bytes.subarray(12, 35), bytes.subarray(35)];
    const object = parseInSource(new ByteSource(chunks), 0);
    expect([data({ object, warnings: [] }), object.source.objectEnd]).toStrictEqual(['0123456789', bytes.length - 1]);
  });

  it('recovers the extent from endstream when Length is missing or wrong', () => {
    for (const [dictionary, declared] of [
      ['<</Length 3>>', '3'],
      ['<</Length 40>>', '40'],
      ['<<>>', 'missing or unresolvable'],
      ['<</Length -1>>', 'missing or unresolvable'],
      ['<</Length 9 0 R>>', 'missing or unresolvable'],
      ['<</Length --5>>', 'missing or unresolvable'],
    ] as const satisfies Array<[string, string]>) {
      const result = parse(`1 0 obj ${dictionary} stream\r\nabc\ndef\r\nendstream\nendobj`);
      expect([data(result), result.object.source.clean]).toStrictEqual(['abc\ndef', false]);
      // The warning names the declared Length and the byte count found; the rest of its wording is not part of the contract.
      const warning = result.warnings.at(-1);
      expect([warning?.code, warning?.detail.includes(`Length ${declared},`), warning?.detail.includes(' 7 bytes')]).toStrictEqual([
        'stream-length-recovered',
        true,
        true,
      ]);
    }
  });

  it('prefers an endstream followed by endobj and strips one end-of-line marker', () => {
    expect(data(parse('1 0 obj <<>> stream\nx endstream y\nendstream endobj'))).toBe('x endstream y');
    expect(data(parse('1 0 obj <<>> stream\nx\n\nendstream'))).toBe('x\n');
    expect(data(parse('1 0 obj <<>> stream\nx\rendstream 2 0 obj'))).toBe('x');
    const missingEndobj = '1 0 obj <<>> stream\nx\nendstream\n2 0 obj <<>> stream\ny\nendstream\n3 0 obj <<>> stream\nz\nendstream endobj';
    expect(data(parse(missingEndobj))).toBe('x');
  });

  it('reads a Length past the end of the source in the segment itself, and takes data across segments as views of them', () => {
    const first = encode('1 0 obj <</Length 999999>> stream\nabc\nendstream endobj\n');
    const second = encode('2 0 obj <</Length 10>> stream\n0123');
    const third = encode('456789\nendstream endobj\n');
    const source = new ByteSource([first, second, third]);
    const inSegment = dataOf(parseInSource(source, 0));
    const across = parseInSource(source, first.length).value;
    const spans = across.kind === 'stream' && !isUint8Array(across.data) && 'spans' in across.data ? across.data.spans : [];
    expect([
      inSegment.buffer === first.buffer,
      spans.map(span => [new TextDecoder('latin1').decode(span), span.buffer === second.buffer, span.buffer === third.buffer]),
    ]).toStrictEqual([
      true,
      [
        ['0123', true, false],
        ['456789', false, true],
      ],
    ]);
  });

  it('takes data that one segment holds as a view of it', () => {
    const data = Uint8Array.from({ length: 20_000 }, (_, index) => index % 251);
    const head = encode(`1 0 obj <</Length ${String(data.length)}>> stream\n`);
    const tail = encode('\nendstream\nendobj\n');
    // The dictionary and the endstream keyword both cross a segment boundary, and the data has a segment of its own.
    const segments = [head.subarray(0, 10), head.subarray(10), data, tail.subarray(0, 4), tail.subarray(4)];
    const source = new ByteSource(segments);
    const object = parseInSource(source, 0);
    const read = dataOf(object);
    expect([read.buffer === data.buffer, read.byteOffset, read.length, object.source.objectEnd, object.source.clean]).toStrictEqual([
      true,
      0,
      data.length,
      head.length + data.length + tail.length - 1,
      true,
    ]);
  });

  it('charges an ending that runs out of the segment that holds the data as one segment does', () => {
    const whole = encode(`1 0 obj <</Length 5>> stream\nhello\nendstream${' '.repeat(3000)}endobj\n`);
    // The cut falls in the white space before endobj, so the segment holds the data but not the ending.
    const segments = [whole.subarray(0, whole.length - 10), whole.subarray(whole.length - 10)];
    expect(readCounting(segments)).toBe(readCounting([whole]));
  });

  describe('reading an ending split across segments', () => {
    it('charges white space before endobj once, as one segment does', () => {
      const whole = endobjAfterSpaces(SPACES);
      const segments = splitAround(whole, whole.length - SPACES - 'endobj\n'.length - 'endstream'.length);
      const charged = readCounting(segments);
      expect([charged, charged - readCounting([endobjAfterSpaces(0)])]).toStrictEqual([readCounting([whole]), SPACES]);
      expect(underBudgets(segments, charged)).toStrictEqual(['read', 'max-processed-bytes']);
    });

    it('charges white space before endstream once', () => {
      const whole = endstreamAfterSpaces(SPACES);
      const segments = splitAround(whole, whole.indexOf(0x78) + 1);
      const charged = readCounting(segments);
      expect([charged, charged - readCounting([endstreamAfterSpaces(0)])]).toStrictEqual([readCounting([whole]), SPACES]);
      expect(underBudgets(segments, charged)).toStrictEqual(['read', 'max-processed-bytes']);
    });
  });

  it('keeps the backing buffers of split stream data even when Length needs repair', () => {
    const first = Uint8Array.of(91, 5, 10, 170);
    const second = Uint8Array.of(231, 1, 92);
    const third = Uint8Array.of(4, 71, 22);
    for (const length of [8, 7]) {
      const head = encode(`1 0 obj <</Length ${String(length)}>> stream\n`);
      const tail = encode('\nendstream\nendobj\n');
      const source = new ByteSource([head, first.subarray(1), second, third.subarray(0, 2), tail]);
      const { value, source: extent } = parseInSource(source, 0);
      const data = value.kind === 'stream' ? value.data : undefined;
      expect(data).toStrictEqual({ byteLength: 8, spans: [Uint8Array.of(5, 10, 170), second, Uint8Array.of(4, 71)] });
      if (data === undefined || isUint8Array(data) || !('spans' in data)) {
        throw new Error('missing stream spans');
      }
      const buffers = [first.buffer, second.buffer, third.buffer];
      for (const [index, span] of data.spans.entries()) {
        expect(span.buffer === buffers[index]).toBe(true);
      }
      expect(extent.clean).toBe(length === 8);
    }
  });

  it('charges 128 bytes and 256 per view for split payload descriptors at the work limit', () => {
    const head = encode('1 0 obj <</Length 6>> stream\n');
    const first = encode('1234');
    const second = encode('56');
    const tail = encode('\nendstream\nendobj\n');
    const read = (segments: ReadonlyArray<Uint8Array>, budget: number): number => {
      const source = new ByteSource([head, ...segments, tail]);
      const meter = processedBytesBudget(budget);
      const window = source.window(0);
      parseIndirectObject(window, 0, objectContext(lexContext(), source), meter);
      return meter.used;
    };
    const contiguous = read([encode('123456')], Number.MAX_SAFE_INTEGER);
    const limit = contiguous + 128 + 2 * 256;
    const segments = [first, second];
    expect(read(segments, limit)).toBe(limit);
    expect(() => read(segments, limit - 1)).toThrow(ResourceLimitError);
    expect(() => read(segments, limit - 1)).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
  });
});

describe('properties', () => {
  // The data repeats a short pattern to a drawn length, so that objects both smaller and larger than a segment occur.
  const object = fc
    .tuple(fc.integer({ min: 0, max: 10_000 }), fc.uint8Array({ minLength: 1, maxLength: 16 }), fc.constantFrom('exact', 'missing', 'wrong'))
    .map(([length, pattern, declared]) => {
      const bytes = Uint8Array.from({ length }, (_, index) => pattern[index % pattern.length] ?? 0);
      const entry = declared === 'exact' ? `/Length ${String(length)}` : declared === 'wrong' ? `/Length ${String(length + 3)}` : '';
      const head = encode(`% junk\n1 0 obj <</A#zz 1 /A#zz 2 ${entry}>> stream\n`);
      const tail = encode('\nendstream\nendobj\n');
      const whole = new Uint8Array(head.length + bytes.length + tail.length);
      whole.set(head);
      whole.set(bytes, head.length);
      whole.set(tail, head.length + bytes.length);
      return whole;
    });

  it('parses an object the same way however the file is split, warning once', async () => {
    await fc.assert(
      fc.property(object, fc.array(fc.nat(), { maxLength: 6 }), (whole, cuts) => {
        const points = [...new Set(cuts.map(cut => cut % (whole.length + 1)))].toSorted((left, right) => left - right);
        const segments = [0, ...points].map((start, index) => whole.subarray(start, points[index] ?? whole.length));
        const actual = splitStreamData(parseCollecting(new ByteSource(segments)));
        const expected = splitStreamData(parseCollecting(new ByteSource(whole)));
        expect(actual.rest).toStrictEqual(expected.rest);
        expect(comparison(actual.data, expected.data)).toStrictEqual([expected.data.byteLength, -1]);
      }),
    );
  });
});

describe('processed bytes', () => {
  it('charges a parse that fails, up to where it failed: an unclosed string lexed to the end of the bytes', () => {
    const bytes = encode('1 0 obj ('.repeat(3));
    const used = [0, 9, 18].map(start => {
      const meter = unlimited();
      expect(() => parseBytes(bytes, start, meter)).toThrow(ParseError);
      return meter.used;
    });
    expect(used).toStrictEqual([27, 18, 9]);
  });

  it('charges the white space and comments skipped before the object header', () => {
    const text = '% a comment before the header\n 1 0 obj\nnull\nendobj';
    const meter = unlimited();
    parseBytes(encode(text), 0, meter);
    expect(meter.used).toBe(128 + text.length);
  });

  it('charges the bytes searched for endstream when the Length is missing', () => {
    const [longer, shorter] = ['abcdfghi', 'abc'].map(data => chargedFor(`1 0 obj <<>> stream\n${data}\nendstream\nendobj\n`));
    expect((longer ?? 0) - (shorter ?? 0)).toBe(5);
  });

  it('charges the white space where a wrong Length points that the index had not read', () => {
    // The Length points at 59, inside 3,000 spaces that a letter ends; the stream's own endstream is at 33.
    const text = `1 0 obj <</Length 30>> stream\nabc\nendstream\nendobj\n${' '.repeat(3000)}x\n`;
    const warm = new EndstreamIndex(new ByteSource(encode(text)));
    const { read } = warm.blankEnd(59, unlimited());
    expect([read > 0, chargedFor(text) - chargedFor(text, warm)]).toStrictEqual([true, read]);
  });

  it('charges a Length that holds the white space before endstream, or the blocks of it the index reads when they are more', () => {
    // The Length holds; the 64 spaces before endstream send the index to the blocks, and it reads the second block from 1,024 to the a of abc at 1,632, 609 bytes.
    const head = `1 0 obj <</Length 1603>>\nstream\n${'x'.repeat(700)}${' '.repeat(900)}abc`;
    const tail = 'endstream\nendobj\n';
    const text = `${head}${' '.repeat(64)}${tail}`;
    const warm = new EndstreamIndex(new ByteSource(encode(text)));
    const { read } = warm.blankEnd(head.length, unlimited());
    // What the same object is charged with no white space before endstream.
    const bare = chargedFor(`${head}${tail}`);
    // Read by a fresh index, the blocks cost more than the 64 spaces and are charged instead of them; read by an index that has read them, the 64 spaces are charged.
    expect([read, chargedFor(text) - bare, chargedFor(text, warm) - bare]).toStrictEqual([609, 609, 64]);
  });

  it('charges each value and key, and the bytes lexed, but not the stream data the Length skips', () => {
    const text = '7 0 obj\n<</Length 3/A[1 2]>>\nstream\nabc\nendstream\nendobj';
    const meter = unlimited();
    parseBytes(encode(text), 0, meter);
    // The dictionary, two keys, the integer 3, the array and its two items; every byte but the data line, its end-of-line markers and endstream, which the lexer skips.
    const skipped = '\nabc\nendstream'.length;
    expect(meter.used).toBe(7 * 128 + text.length - skipped);
  });
});
