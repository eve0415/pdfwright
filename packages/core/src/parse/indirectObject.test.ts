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

type Hooks = Pick<IndirectObjectContext, 'endstreams'>;

it('counts the stream dictionary as the object and leaves the raw stream data outside the count', () => {
  const bytes = encode('7 0 obj\n<</Length 3>>\nstream\nabc\nendstream\nendobj');
  const read = (maxObjectValues: number): ParsedIndirectObject =>
    parseIndirectObject(
      { bytes, base: 0, final: true },
      0,
      {
        warn: () => undefined,
        maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
        maxObjectBytes: Number.POSITIVE_INFINITY,
        names: new Map(),
        maxNesting: 256,
        maxObjectValues,
      },
      unlimited(),
    );
  expect(read(3).value).toStrictEqual({
    kind: 'stream',
    dictionary: new PdfDictionaryEntries([[pdfName('Length').bytes, pdfInteger(3)]]),
    data: encode('abc'),
  });
  expect(() => read(2)).toThrow(ResourceLimitError);
  expect(() => read(2)).toThrow(expect.objectContaining({ reason: 'max-object-values' }));
});

const parse = (text: string, offset = 0, base = 0, hooks: Hooks = {}, warnings: Array<LoadWarning> = []): Result => {
  const warn = (warning: LoadWarning): void => {
    warnings.push(warning);
  };
  const object = parseIndirectObject(
    { bytes: encode(text), base, final: true },
    offset,
    {
      ...hooks,
      warn,
      maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
      maxObjectBytes: Number.POSITIVE_INFINITY,
      names: new Map(),
      maxNesting: 256,
      maxObjectValues: DEFAULT_MAX_OBJECT_VALUES,
    },
    unlimited(),
  );
  return { object, warnings };
};

const data = (result: Result): string =>
  result.object.value.kind === 'stream' ? new TextDecoder('latin1').decode(heldContiguousBytes(result.object.value.data)) : '';

// How a parse reads: from its window alone, from the source, or from the source with an index of its endstream keywords, as a loaded document reads.
// From its window with an index as well, as a reconstruction reads.
type Reading = 'window' | 'source' | 'indexed' | 'window-indexed';

// The context a parse gets for each way of reading, with `endstreams` as its index where it reads with one.
const objectContext = (context: LexContext, source: ByteSource, reading: Reading, endstreams = new EndstreamIndex(source)): IndirectObjectContext => {
  const limits = { ...context, maxNesting: 256, maxObjectValues: DEFAULT_MAX_OBJECT_VALUES };
  switch (reading) {
    case 'window':
      return limits;
    case 'source':
      return { ...limits, source };
    case 'indexed':
      return { ...limits, source, endstreams };
    case 'window-indexed':
      return { ...limits, endstreams };
  }
};

const parseInSource = (source: ByteSource, offset: number, reading: Reading = 'window'): ParsedIndirectObject => {
  const meter = unlimited();
  return source.parseAt(
    offset,
    { warn: ignore, maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES, maxObjectBytes: Number.POSITIVE_INFINITY, names: new Map() },
    meter,
    (window, local, context, parseMeter) => parseIndirectObject(window, local, objectContext(context, source, reading), parseMeter),
  );
};

// Parses the object after the comment that starts the file, collecting its warnings.
const parseCollecting = (source: ByteSource, reading: Reading = 'window'): Result => {
  const warnings: Array<LoadWarning> = [];
  const warn = (warning: LoadWarning): void => {
    warnings.push(warning);
  };
  const meter = unlimited();
  const parsedObject = source.parseAt(
    7,
    { warn, maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES, maxObjectBytes: Number.POSITIVE_INFINITY, names: new Map() },
    meter,
    (window, local, context, parseMeter) => parseIndirectObject(window, local, objectContext(context, source, reading), parseMeter),
  );
  return { object: parsedObject, warnings };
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

// What a parse charged.
const readCounting = (segments: ReadonlyArray<Uint8Array>, reading: 'window' | 'source', budget = Number.MAX_SAFE_INTEGER): number => {
  const source = new ByteSource(segments);
  const meter = processedBytesBudget(budget);
  source.parseAt(
    0,
    { warn: ignore, maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES, maxObjectBytes: Number.POSITIVE_INFINITY, names: new Map() },
    meter,
    (window, local, context, parseMeter) => parseIndirectObject(window, local, objectContext(context, source, reading), parseMeter),
  );
  return meter.used;
};

// Cuts at `at` and 4,096 bytes later, so that the white space runs through a segment of its own.
const splitAround = (whole: Uint8Array, at: number): Array<Uint8Array> => [whole.subarray(0, at), whole.subarray(at, at + 4096), whole.subarray(at + 4096)];

// Whether a read from the source succeeds with `charged` bytes of budget, and with one byte fewer.
const underBudgets = (segments: ReadonlyArray<Uint8Array>, charged: number): ReadonlyArray<string> =>
  [charged, charged - 1].map(budget => {
    try {
      readCounting(segments, 'source', budget);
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
  const bytes = encode(afterBlanks(blanks, ending));
  const context: LexContext = { warn: ignore, maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES, maxObjectBytes: Number.POSITIVE_INFINITY, names: new Map() };
  try {
    parseIndirectObject({ bytes, base: 0, final: true }, 0, { ...context, maxNesting: 256, maxObjectValues: DEFAULT_MAX_OBJECT_VALUES }, meter);
    return ['read', meter.used];
  } catch (error: unknown) {
    return [error instanceof ParseError ? 'refused' : 'other', meter.used];
  }
};

// What a parse of the object at the start of `input` charges, reading as `reading`.
const chargedReading = (input: ReadonlyArray<Uint8Array>, reading: 'window' | 'source'): number => {
  const source = new ByteSource(input);
  const meter = unlimited();
  source.parseAt(
    0,
    { warn: ignore, maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES, maxObjectBytes: Number.POSITIVE_INFINITY, names: new Map() },
    meter,
    (window, local, context, parseMeter) => parseIndirectObject(window, local, objectContext(context, source, reading), parseMeter),
  );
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
    expect([read[0], read[1] - bare[1], failed[0], failed[1] - bareFailed[1]]).toStrictEqual(['read', 1024, 'refused', 1024]);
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
  it.each(['window', 'source', 'indexed', 'window-indexed'] as const)('reading from the %s, reads a stream with anything where endobj belongs', reading => {
    const values = ['<</Length 3>>stream\nabc\nendstream', '<<>>stream\nabc\nendstream'];
    const read = (value: string, after: string) => {
      const { object, warnings } = parseCollecting(new ByteSource(encode(`%head\n\n1 0 obj ${value}${after}`)), reading);
      const start = '%head\n\n1 0 obj '.length + value.length;
      return [
        object.value.kind,
        object.source.objectEnd - start,
        object.source.clean,
        warnings.filter(({ code }) => code === 'missing-endobj').map(({ offset = 0, objectNumber }) => [offset - start, objectNumber]),
      ];
    };
    for (const value of values) {
      expect([' endxxx\n', '\n>>\nendobj', '\n12 endobj', '\n2 0 obj', '\n(abc', '\n'].map(after => read(value, after))).toStrictEqual(
        Array.from({ length: 6 }, () => ['stream', 0, false, [[1, 1]]]),
      );
      // The object ends with the keyword, so that a scan goes on from the header that follows it.
      expect(read(value, '\nendobj5 0 obj')).toStrictEqual(['stream', 7, false, [[1, 1]]]);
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
      parse('1 0 obj <<>> stream', 0, 0, {}, warnings);
    };
    expect(run).toThrow(ParseError);
    expect(run).toThrow(expect.objectContaining({ offset: 19 }));
    expect(warnings.map(warning => warning.code)).toStrictEqual(['stream-keyword-eol']);
  });

  it('numbers warnings only once the header has been read', () => {
    const before: Array<LoadWarning> = [];
    expect(() => parse('/A#zz 0 obj 5 endobj', 0, 0, {}, before)).toThrow(ParseError);
    const after = parse('1 0 obj /A#zz endobj').warnings;
    expect([before.map(warning => [warning.code, 'objectNumber' in warning]), after.map(warning => [warning.code, warning.objectNumber])]).toStrictEqual([
      [['malformed-name-escape', false]],
      [['malformed-name-escape', 1]],
    ]);
  });

  it.each(['window', 'source', 'indexed', 'window-indexed'] as const)(
    'reading from the %s, rejects stream data with no endstream at the start of the data',
    reading => {
      const source = new ByteSource(encode('1 0 obj <<>> stream\nabc'));
      const parse = (): ParsedIndirectObject => {
        const meter = unlimited();
        return source.parseAt(
          0,
          { warn: ignore, maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES, maxObjectBytes: Number.POSITIVE_INFINITY, names: new Map() },
          meter,
          (window, local, lexContext, parseMeter) => parseIndirectObject(window, local, objectContext(lexContext, source, reading), parseMeter),
        );
      };
      expect(parse).toThrow(ParseError);
      expect(parse).toThrow(expect.objectContaining({ offset: 20 }));
    },
  );

  // The data holds an endstream that a scan would find, so the failure shows that the index decided it.
  it('rejects recovery when the index finds no endstream', () => {
    const text = '1 0 obj <<>> stream\nabc\nendstream endobj';
    // An index of other bytes, which hold no endstream.
    const hooks: Hooks = { endstreams: new EndstreamIndex(new ByteSource(encode('no keyword'))) };
    expect(() => parse(text, 0, 0, hooks)).toThrow(ParseError);
    expect(() => parse(text, 0, 0, hooks)).toThrow(expect.objectContaining({ offset: 20 }));
  });

  it('parses an object whose stream crosses segment boundaries', () => {
    const bytes = encode('1 0 obj <</Length 10>> stream\n0123456789\nendstream\nendobj\n');
    const chunks = [bytes.subarray(0, 12), bytes.subarray(12, 35), bytes.subarray(35)];
    const meter = unlimited();
    const object = new ByteSource(chunks).parseAt(
      0,
      { warn: ignore, maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES, maxObjectBytes: Number.POSITIVE_INFINITY, names: new Map() },
      meter,
      (window, local, context, parseMeter) =>
        parseIndirectObject(window, local, { ...context, maxNesting: 256, maxObjectValues: DEFAULT_MAX_OBJECT_VALUES }, parseMeter),
    );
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

  it('reading from the source, takes data that one segment holds as a view of it', () => {
    const data = Uint8Array.from({ length: 20_000 }, (_, index) => index % 251);
    const head = encode(`1 0 obj <</Length ${String(data.length)}>> stream\n`);
    const tail = encode('\nendstream\nendobj\n');
    // The dictionary and the endstream keyword both cross a segment boundary, and the data has a segment of its own.
    const segments = [head.subarray(0, 10), head.subarray(10), data, tail.subarray(0, 4), tail.subarray(4)];
    const source = new ByteSource(segments);
    const object = parseInSource(source, 0, 'source');
    const read = dataOf(object);
    expect([read.buffer === data.buffer, read.byteOffset, read.length, object.source.objectEnd, object.source.clean]).toStrictEqual([
      true,
      0,
      data.length,
      head.length + data.length + tail.length - 1,
      true,
    ]);
  });

  it('charges reading from the source and from the window as one segment when the ending runs out of the segment that holds the data', () => {
    const whole = encode(`1 0 obj <</Length 5>> stream\nhello\nendstream${' '.repeat(3000)}endobj\n`);
    // The cut falls in the white space before endobj, so the segment holds the data but not the ending.
    const segments = [whole.subarray(0, whole.length - 10), whole.subarray(whole.length - 10)];
    const one = chargedReading([whole], 'window');
    expect([chargedReading(segments, 'source'), chargedReading(segments, 'window'), chargedReading([whole], 'source')]).toStrictEqual([one, one, one]);
  });

  describe('reading an ending split across segments from the source', () => {
    it('charges white space before endobj once, as one window does', () => {
      const whole = endobjAfterSpaces(SPACES);
      const segments = splitAround(whole, whole.length - SPACES - 'endobj\n'.length - 'endstream'.length);
      const charged = readCounting(segments, 'source');
      expect([charged, charged - readCounting([endobjAfterSpaces(0)], 'window')]).toStrictEqual([readCounting([whole], 'window'), SPACES]);
      expect(underBudgets(segments, charged)).toStrictEqual(['read', 'max-processed-bytes']);
    });

    it('charges white space before endstream once', () => {
      const whole = endstreamAfterSpaces(SPACES);
      const segments = splitAround(whole, whole.indexOf(0x78) + 1);
      const charged = readCounting(segments, 'source');
      expect([charged, charged - readCounting([endstreamAfterSpaces(0)], 'source')]).toStrictEqual([readCounting([whole], 'source'), SPACES]);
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
      const { value, source: extent } = parseInSource(source, 0, 'source');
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
      parseIndirectObject(
        window,
        0,
        objectContext({ warn: ignore, maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES, maxObjectBytes: Number.POSITIVE_INFINITY, names: new Map() }, source, 'source'),
        meter,
      );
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

  it.each(['source', 'indexed'] as const)('parses an object the same way reading from the %s as from windows, however the file is split', async reading => {
    await fc.assert(
      fc.property(object, fc.array(fc.nat(), { maxLength: 6 }), (whole, cuts) => {
        const points = [...new Set(cuts.map(cut => cut % (whole.length + 1)))].toSorted((left, right) => left - right);
        const segments = [0, ...points].map((start, index) => whole.subarray(start, points[index] ?? whole.length));
        const actual = splitStreamData(parseCollecting(new ByteSource(segments), reading));
        const expected = splitStreamData(parseCollecting(new ByteSource(whole)));
        expect(actual.rest).toStrictEqual(expected.rest);
        expect(comparison(actual.data, expected.data)).toStrictEqual([expected.data.byteLength, -1]);
      }),
    );
  });
});

// A stream without a Length whose data, `pad` letters, is followed by two endstream keywords neither of which endobj follows.
const twoWithoutEndobj = (pad: number): string => `1 0 obj <<>> stream\n${'a'.repeat(pad)}\nendstream\n2 0 obj <<>> stream\nx\nendstream\n3 0 obj 5 endobj`;

describe('processed bytes', () => {
  const context = {
    warn: ignore,
    maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
    maxObjectBytes: Number.POSITIVE_INFINITY,
    names: new Map<string, Uint8Array>(),
    maxNesting: 256,
    maxObjectValues: DEFAULT_MAX_OBJECT_VALUES,
  };

  it('charges a parse that fails, up to where it failed: an unclosed string lexed to the end of the bytes', () => {
    const bytes = encode('1 0 obj ('.repeat(3));
    const used = [0, 9, 18].map(start => {
      const meter = unlimited();
      expect(() => parseIndirectObject({ bytes, base: 0, final: true }, start, context, meter)).toThrow(ParseError);
      return meter.used;
    });
    expect(used).toStrictEqual([27, 18, 9]);
  });

  it('charges the white space and comments skipped before the object header', () => {
    const text = '% a comment before the header\n 1 0 obj\nnull\nendobj';
    const meter = unlimited();
    parseIndirectObject({ bytes: encode(text), base: 0, final: true }, 0, context, meter);
    expect(meter.used).toBe(128 + text.length);
  });

  it.each(['window', 'source', 'indexed'] as const)('reading from the %s, charges the bytes searched for endstream when the Length is missing', reading => {
    const charged = (data: string): number => {
      const source = new ByteSource(encode(`1 0 obj <<>> stream\n${data}\nendstream\nendobj\n`));
      const meter = unlimited();
      source.parseAt(
        0,
        { warn: ignore, maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES, maxObjectBytes: Number.POSITIVE_INFINITY, names: new Map() },
        meter,
        (window, local, lexContext, parseMeter) => parseIndirectObject(window, local, objectContext(lexContext, source, reading), parseMeter),
      );
      return meter.used;
    };
    expect(charged('abcdfghi') - charged('abc')).toBe(5);
  });

  // What a parse of the object at the start of `text` is charged, reading as `reading` with `endstreams` as its index.
  const chargedFor = (text: string, reading: Reading, endstreams?: EndstreamIndex): number => {
    const source = new ByteSource(encode(text));
    const meter = unlimited();
    source.parseAt(
      0,
      { warn: ignore, maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES, maxObjectBytes: Number.POSITIVE_INFINITY, names: new Map() },
      meter,
      (window, local, lexContext, parseMeter) =>
        parseIndirectObject(window, local, objectContext(lexContext, source, reading, endstreams ?? new EndstreamIndex(source)), parseMeter),
    );
    return meter.used;
  };

  it('reading from the window, charges the bytes searched for endstream when no occurrence is followed by endobj', () => {
    // The first of two keywords neither of which endobj follows is taken, and the search reads to the end of the second.
    expect(chargedFor(twoWithoutEndobj(1010), 'window') - chargedFor(twoWithoutEndobj(10), 'window')).toBe(1000);
  });

  it.each(['indexed', 'window-indexed'] as const)('reading %s, charges the white space where a wrong Length points that the index had not read', reading => {
    // The Length points at 59, inside 3,000 spaces that a letter ends; the stream's own endstream is at 33.
    const text = `1 0 obj <</Length 30>> stream\nabc\nendstream\nendobj\n${' '.repeat(3000)}x\n`;
    const warm = new EndstreamIndex(new ByteSource(encode(text)));
    const { read } = warm.blankEnd(59, unlimited());
    expect([read > 0, chargedFor(text, reading) - chargedFor(text, reading, warm)]).toStrictEqual([true, read]);
  });

  it('reading indexed, charges a Length that holds the white space before endstream, or the blocks of it the index reads when they are more', () => {
    // The Length holds; the 64 spaces before endstream send the index to the blocks, and it reads the second block from 1,024 to the a of abc at 1,632, 609 bytes.
    const text = `1 0 obj <</Length 1603>>\nstream\n${'x'.repeat(700)}${' '.repeat(900)}abc${' '.repeat(64)}endstream\nendobj\n`;
    const position = text.indexOf('abc') + 3;
    const warm = new EndstreamIndex(new ByteSource(encode(text)));
    const { read } = warm.blankEnd(position, unlimited());
    // Read by a fresh index, the blocks cost more than the 64 spaces and are charged instead of them; read by an index that has read them, the 64 spaces are charged.
    expect([read, chargedFor(text, 'indexed') - chargedFor(text, 'source'), chargedFor(text, 'indexed', warm) - chargedFor(text, 'source')]).toStrictEqual([
      609,
      609 - 64,
      0,
    ]);
  });

  it('charges each value and key, and the bytes lexed, but not the stream data the Length skips', () => {
    const text = '7 0 obj\n<</Length 3/A[1 2]>>\nstream\nabc\nendstream\nendobj';
    const meter = unlimited();
    parseIndirectObject({ bytes: encode(text), base: 0, final: true }, 0, context, meter);
    // The dictionary, two keys, the integer 3, the array and its two items; every byte but the data line, its end-of-line markers and endstream, which the lexer skips.
    const skipped = '\nabc\nendstream'.length;
    expect(meter.used).toBe(7 * 128 + text.length - skipped);
  });
});
