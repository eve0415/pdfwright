import type { WorkBudget } from '../error/workBudget.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { LoadWarning } from './loadWarning.ts';
import type { RandomAccessSource } from './sourcePages.ts';

import * as fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';

import { isUint8Array } from '../bytes/isUint8Array.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { processedBytesBudget } from '../error/workBudget.ts';
import { byteRange, byteView } from '../object/spanView.ts';
import { contiguousStreamBytes } from '../object/streamBytes.ts';
import { allocatedLengths } from '../testing/allocatedLengths.ts';
import { segmentReads } from '../testing/segmentReads.ts';

import { ByteSource } from './byteSource.ts';
import { DEFAULT_MAX_TOKEN_BYTES, Lexer } from './lexer.ts';
import { chargeLexer, parseObject } from './parseObject.ts';
import { WindowEndError } from './windowEndError.ts';

const encode = (text: string): Uint8Array => Uint8Array.from(text, character => character.codePointAt(0) ?? 0);

// A meter that never runs out, for parses that charge nothing.
const unlimitedMeter = (): WorkBudget => processedBytesBudget(Number.POSITIVE_INFINITY);

const chunked = (bytes: Uint8Array, size: number): Array<Uint8Array> => {
  const chunks: Array<Uint8Array> = [];
  for (let offset = 0; offset < bytes.length; offset += size) {
    chunks.push(bytes.subarray(offset, offset + size));
  }
  return chunks;
};

const parsed = (source: ByteSource, offset: number, warnings: Array<LoadWarning>): PdfDirectObject => {
  const warn = (warning: LoadWarning): void => {
    warnings.push(warning);
  };
  return source.parseAt(
    offset,
    { warn, maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES, maxObjectBytes: Number.POSITIVE_INFINITY, names: new Map() },
    unlimitedMeter(),
    (window, local, context) => parseObject(new Lexer(window, local, context), 256),
  );
};

const collect =
  (warnings: Array<LoadWarning>) =>
  (warning: LoadWarning): void => {
    warnings.push(warning);
  };

// Escape warnings numbered by their detail, with a duplicate key and two more escapes after the first 1,024 warnings when there are more.
const given = (count: number): Array<LoadWarning> => {
  const escapes = Array.from({ length: Math.min(count, 1024) }, (_, index): LoadWarning => ({
    code: 'malformed-name-escape',
    detail: String(index),
    offset: index,
  }));
  return count <= 1024
    ? escapes
    : [
        ...escapes,
        { code: 'malformed-name-escape', detail: 'first further', offset: 1024 },
        { code: 'duplicate-key', detail: 'repeated', offset: 1025, key: Uint8Array.of(65) },
        { code: 'malformed-name-escape', detail: 'second further', offset: 1026 },
      ];
};

const ignore = (): void => {
  // Warnings are not under test here.
};

// A source of 20,000 bytes in segments of 10, so that the segment that holds offset 5 has 5 bytes from it.
const longSource = (): ByteSource => new ByteSource(chunked(new Uint8Array(20_000).fill(0x41), 10));

// How a parse at offset 5 ends under a budget of `limit`, the reason of a ResourceLimitError or 'parsed', and the bytes from the offset each attempt sees, for a parse that reads a token of `needed` - 1 bytes and the byte that ends it and charges the token only when it reads it whole, as a token read after endstream is charged only by the read that succeeds.
const unchargedAttempts = (limit: number, needed: number) => {
  const meter = processedBytesBudget(limit);
  const seen: Array<number> = [];
  const parse = (): string => {
    try {
      longSource().parseAt(
        5,
        { warn: ignore, maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES, maxObjectBytes: Number.POSITIVE_INFINITY },
        meter,
        (window, local, _context, parseMeter) => {
          const length = (window.spans?.length ?? window.bytes.length) - local;
          seen.push(length);
          if (seen.length > 5) {
            throw new Error('retried past a refusal');
          }
          if (length < needed) {
            throw new WindowEndError();
          }
          parseMeter.charge(needed - 1);
        },
      );
      return 'parsed';
    } catch (error: unknown) {
      return error instanceof ResourceLimitError ? error.reason : String(error);
    }
  };
  return { outcome: parse(), seen };
};

// The bytes and end of the string token a parse at 20 reads, and what it charges.
const stringAt20 = (source: ByteSource) => {
  const meter = processedBytesBudget(Number.MAX_SAFE_INTEGER);
  const token = source.parseAt(
    20,
    { warn: ignore, maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES, maxObjectBytes: Number.POSITIVE_INFINITY },
    meter,
    (window, local, context, parseMeter) => {
      const lexer = new Lexer(window, local, context);
      try {
        const next = lexer.next();
        return next.kind === 'string' ? [[...next.bytes], window.base + next.end] : [];
      } finally {
        chargeLexer(parseMeter, lexer);
      }
    },
  );
  return [token, meter.used];
};

// A parse at 0 of a string of 65,536 bytes in its parentheses and 10,000 spaces after it, held as one segment or cut 70,000 bytes in, so that the parse is a first attempt charged to a StagedBudget, under a budget of `limit`: the reason of its refusal, what the budget is charged, and the arrays the parse allocates.
const refusedString = (limit: number, segmented: boolean) => {
  const bytes = encode(`(${'a'.repeat(65_536)})${' '.repeat(10_000)}`);
  const source = new ByteSource(segmented ? [bytes.subarray(0, 70_000), bytes.subarray(70_000)] : bytes);
  const meter = processedBytesBudget(limit);
  const { result, lengths } = allocatedLengths(() => {
    try {
      source.parseAt(
        0,
        { warn: ignore, maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES, maxObjectBytes: Number.POSITIVE_INFINITY },
        meter,
        (window, local, context, parseMeter) => {
          const lexer = new Lexer(window, local, context);
          try {
            lexer.next();
          } finally {
            chargeLexer(parseMeter, lexer);
          }
        },
      );
      return 'parsed';
    } catch (error: unknown) {
      return error instanceof ResourceLimitError ? error.reason : String(error);
    }
  });
  return { reason: result, used: meter.used, lengths };
};

it.each([false, true])(
  'refuses a string once its first 65,536 bytes pass what the budget has left, before allocating it, and at that limit when the string is charged: segmented %s',
  segmented => {
    expect([refusedString(65_536, segmented), refusedString(65_535, segmented)]).toStrictEqual([
      { reason: 'max-processed-bytes', used: 65_538, lengths: [65_536] },
      { reason: 'max-processed-bytes', used: 65_536, lengths: [] },
    ]);
  },
);

const joined = (views: ReadonlyArray<Uint8Array>): string => views.map(view => new TextDecoder('latin1').decode(view)).join('');

it.each(['detach', 'shrink'] as const)('refuses a retained segment changed by %s before returning a parsing window', change => {
  const buffer = new ArrayBuffer(3, { maxByteLength: 4 });
  const middle = new Uint8Array(buffer);
  middle.set([17, 29, 43]);
  const source = new ByteSource([Uint8Array.of(5), middle, Uint8Array.of(71)]);
  expect(source.window(2)).toStrictEqual({ bytes: Uint8Array.of(17, 29, 43), base: 1, final: false, sourceLength: 5 });
  if (change === 'detach') {
    buffer.transfer();
  } else {
    buffer.resize(2);
  }
  const read = () => source.window(2);
  expect(read).toThrow(InvalidArgumentError);
  expect(read).toThrow(expect.objectContaining({ reason: 'detached-input' }));
});

describe('segmented byte source', () => {
  const text = '%PDF-1.7 <</Key/Value/Duplicate 1/Duplicate 2/Array[1 2 3 0 R (string)]>> trailing';
  const bytes = encode(text);

  it('parses an object the same way however the input is split, warning once', () => {
    const expected: Array<LoadWarning> = [];
    const whole = parsed(new ByteSource(bytes), 9, expected);
    for (const size of [1, 2, 3, 7, 16, 64]) {
      const warnings: Array<LoadWarning> = [];
      const source = new ByteSource(chunked(bytes, size));
      expect([size, parsed(source, 9, warnings), warnings]).toStrictEqual([size, whole, expected]);
    }
    expect(expected.map(warning => warning.offset)).toStrictEqual([33]);
  });

  it('reads bytes and returns views of the original segments without copying', () => {
    const segments = chunked(bytes, 10);
    const source = new ByteSource([...segments, new Uint8Array()]);
    expect([source.length, source.byteAt(0), source.byteAt(bytes.length - 1), source.byteAt(bytes.length)]).toStrictEqual([
      bytes.length,
      0x25,
      0x67,
      undefined,
    ]);
    const views = source.views(5, 25);
    expect(joined(views)).toBe(text.slice(5, 25));
    expect(views.map(view => view.buffer === bytes.buffer)).toStrictEqual([true, true, true]);
    expect(joined(source.views(0, source.length))).toBe(text);
  });

  it.each([4, 16, 64])('reading subranges needs no view registrations across %i segments', count => {
    const data = Uint8Array.from({ length: count * 7 }, (_, offset) => offset % 251);
    const segments = chunked(data, 7);
    using registrations = vi.spyOn(WeakMap.prototype, 'set');
    const source = new ByteSource(segments);
    const stream = byteView(source.streamBytes(1, data.length - 1, processedBytesBudget(Number.MAX_SAFE_INTEGER)));
    const ranges = Array.from({ length: stream.length - 1 }, (_, offset) => [...contiguousStreamBytes(byteRange(stream, offset, offset + 2))]);
    const registered = registrations.mock.calls.filter(([key]) => isUint8Array(key)).length;
    expect(ranges).toStrictEqual(Array.from({ length: data.length - 3 }, (_, offset) => [...data.subarray(offset + 1, offset + 3)]));
    expect(registered).toBe(0);
  });

  it('counts the segments a range of the source spans as views returns them, empty ranges and the whole source included', () => {
    const source = new ByteSource(chunked(encode(text), 10));
    const all: Array<readonly [number, number]> = [];
    for (let start = 0; start <= text.length; start++) {
      for (let end = start - 1; end <= text.length; end++) {
        all.push([start, end]);
      }
    }
    expect(all.map(([start, end]) => source.segmentsSpanned(start, end))).toStrictEqual(all.map(([start, end]) => source.views(start, end).length));
  });

  it('serves the segment that contains an offset and copies a range across segments', () => {
    const source = new ByteSource(chunked(bytes, 10));
    const window = source.window(15);
    expect([window.base, window.bytes.length, window.final]).toStrictEqual([10, 10, false]);
    const last = source.window(bytes.length - 1);
    expect([last.base, last.final]).toStrictEqual([80, true]);
    expect([joined([source.slice(5, 30)]), source.slice(70, 1000).length, joined([source.slice(70)])]).toStrictEqual([
      text.slice(5, 30),
      text.length - 70,
      text.slice(70),
    ]);
  });

  it('finds the last pattern across segment boundaries', () => {
    const source = new ByteSource(chunked(encode('endstream abc endstream'), 3));
    expect(source.lastIndexOf([...encode('endstream')])).toBe(14);
    expect([source.lastIndexOf([]), source.lastIndexOf([...encode('obj')])]).toStrictEqual([source.length, -1]);
  });

  it('looks past a later first byte that does not start the pattern', () => {
    // In both sources the last 'a' does not begin a match, so the search has to step back to an earlier 'a' in the same segment.
    expect(new ByteSource([encode('abac')]).lastIndexOf([...encode('ab')])).toBe(0);
    expect(new ByteSource([encode('xaa'), encode('b')]).lastIndexOf([...encode('aab')])).toBe(1);
  });

  it('examines each byte of a segment once when the segment is searched backwards a block at a time', () => {
    // Eight blocks of 1,024 bytes, with a pattern that starts 4 bytes before the end of the first block and ends in the second.
    const segment = new Uint8Array(8 * 1024);
    segment.set(encode('startxref'), 1020);
    const source = new ByteSource([segment]);
    const searches = vi.spyOn(Uint8Array.prototype, 'lastIndexOf');
    const found = Array.from({ length: 8 }, (_, block) => source.lastIndexOf([...encode('startxref')], (7 - block) * 1024, (8 - block) * 1024));
    // A lastIndexOf examines the bytes from `fromIndex`, or the last byte, down to the match or the first byte.
    const examined = searches.mock.calls.reduce((sum, [, fromIndex], call) => {
      const bytes: unknown = searches.mock.contexts[call];
      const result = searches.mock.results[call];
      return isUint8Array(bytes) && bytes.buffer === segment.buffer && result?.type === 'return'
        ? sum + (fromIndex ?? bytes.length - 1) - Math.max(result.value, 0) + 1
        : sum;
    }, 0);
    expect([found, examined]).toStrictEqual([[-1, -1, -1, -1, -1, -1, -1, 1020], 7 * 1024 + 4]);
  });

  it('finds every pattern, overlapping ones and ones crossing two boundaries included', () => {
    const source = new ByteSource([encode('aaab'), encode('c'), encode('dab')]);
    expect([source.indexesOf([...encode('aa')]), source.indexesOf([...encode('bcda')]), source.indexesOf([])]).toStrictEqual([[0, 1], [3], []]);
  });

  it('finds the first pattern that starts from an offset and before a bound, completing it past the bound and across segments', () => {
    const source = new ByteSource(chunked(encode('ab endstream endstream'), 4));
    const keyword = [...encode('endstream')];
    expect([3, 4].map(to => source.indexOf(keyword, 0, to))).toStrictEqual([-1, 3]);
    expect([3, 4, 13, 14].map(from => source.indexOf(keyword, from))).toStrictEqual([3, 13, 13, -1]);
  });

  it('ends white space at a bound', () => {
    const source = new ByteSource(chunked(encode('endstream   x endstream'), 4));
    expect([10, 12, 13].map(to => source.blankEnd(9, false, to))).toStrictEqual([10, 12, 12]);
  });

  it('reads white space up to a bound without looking at a segment that starts at or past it', () => {
    // 64 segments of four spaces, each in a buffer of its own; bounds at the start of the third segment and one byte into it.
    const segments = Array.from({ length: 64 }, () => encode('    '));
    const source = new ByteSource(segments);
    const visited = (to: number): readonly [number, number] => {
      let end = -1;
      const reads = segmentReads(segments, () => {
        end = source.blankEnd(1, false, to);
      });
      return [end, reads.filter(count => count > 0).length];
    };
    expect([visited(8), visited(9)]).toStrictEqual([
      [8, 2],
      [9, 3],
    ]);
  });

  it('clamps offsets outside the source', () => {
    const source = new ByteSource(chunked(bytes, 10));
    const last = source.window(bytes.length + 10);
    expect([source.byteAt(-1), joined([source.slice(-5, 10)]), last.base, last.final]).toStrictEqual([undefined, text.slice(0, 10), 80, true]);
  });

  it('serves an empty source', () => {
    const source = new ByteSource([]);
    const window = source.window(0);
    expect([source.length, source.byteAt(0), source.views(0, 1), window.bytes.length, window.final]).toStrictEqual([0, undefined, [], 0, true]);
  });

  it('parses an object larger than a segment once more over a view of the segments, warning once', () => {
    // The duplicate key comes first, so that every attempt that runs out of bytes reads it again.
    const large = encode(`<</D 1 /D 2 /S (${'x'.repeat(10_000)})>>`);
    const expected: Array<LoadWarning> = [];
    const whole = parsed(new ByteSource(large), 0, expected);
    const warnings: Array<LoadWarning> = [];
    expect([parsed(new ByteSource(chunked(large, 1000)), 0, warnings), warnings]).toStrictEqual([whole, expected]);
    expect(expected.map(warning => warning.code)).toStrictEqual(['duplicate-key']);
  });

  // ISO 32000-1:2008, 7.3.4.2, Table 3: an escape, an octal code, a REVERSE SOLIDUS before an end-of-line marker and an end-of-line marker alone each decode the same when a segment ends inside them.
  it.each([
    { name: 'a REVERSE SOLIDUS ending the segment before n', head: '(ab\\', tail: 'ncd)', decoded: 'ab\ncd' },
    { name: 'an octal code split after its first digit', head: String.raw`(a\1`, tail: '01b)', decoded: 'aAb' },
    { name: 'a REVERSE SOLIDUS ending the segment before CR LF', head: '(a\\', tail: '\r\nb)', decoded: 'ab' },
    { name: 'a CR ending the segment after a REVERSE SOLIDUS before LF', head: '(a\\\r', tail: '\nb)', decoded: 'ab' },
    { name: 'a CR ending the segment before LF', head: '(a\r', tail: '\nb)', decoded: 'a\nb' },
  ])('decodes a literal string across segments on $name, charged as in one segment', ({ head, tail, decoded }) => {
    const bytes = encode(`${' '.repeat(20)}${head}${tail} `);
    const cut = 20 + head.length;
    expect(stringAt20(new ByteSource([bytes.subarray(0, cut), bytes.subarray(cut)]))).toStrictEqual(stringAt20(new ByteSource(bytes)));
    expect(stringAt20(new ByteSource(bytes))[0]).toStrictEqual([[...encode(decoded)], cut + tail.length]);
  });

  it.each([true, false])('gives the parse a context that keeps keyword spellings when the caller asks: %s', keywordSpelling => {
    const source = new ByteSource(chunked(encode('true '), 2));
    const token = source.parseAt(
      0,
      { warn: ignore, maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES, maxObjectBytes: Number.POSITIVE_INFINITY, keywordSpelling },
      unlimitedMeter(),
      (window, local, context) => new Lexer(window, local, context).next(),
    );
    expect(token).toStrictEqual(
      keywordSpelling ? { kind: 'keyword', keyword: 'true', start: 0, end: 4, spelling: 'true' } : { kind: 'keyword', keyword: 'true', start: 0, end: 4 },
    );
  });

  it.each([
    { count: 1024, further: [] },
    {
      count: 1027,
      further: [
        { code: 'malformed-name-escape', detail: 'first further', offset: 1024 },
        { code: 'malformed-name-escape', detail: 'first further', offset: 1024 },
        { code: 'duplicate-key', detail: 'repeated', offset: 1025, key: Uint8Array.of(65) },
      ],
    },
  ])(
    'passes on the first 1,024 warnings of a parse in order, then for each further code its first warning once for each of that code ($count warnings)',
    ({ count, further }) => {
      const warnings: Array<LoadWarning> = [];
      const source = new ByteSource(chunked(bytes, 10));
      const pending = given(count);
      // The first attempt runs out of bytes after giving every warning, so that only the second attempt's are passed on.
      let attempts = 0;
      source.parseAt(
        0,
        { warn: collect(warnings), maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES, maxObjectBytes: Number.POSITIVE_INFINITY },
        unlimitedMeter(),
        (_window, _local, context) => {
          attempts++;
          for (const warning of pending) {
            context.warn(warning);
          }
          if (attempts === 1) {
            throw new WindowEndError();
          }
        },
      );
      expect([attempts, warnings]).toStrictEqual([2, [...given(1024), ...further]]);
    },
  );

  it('passes on a warning past the first 1,024 with its detail and key as a loaded document keeps them', () => {
    const warnings: Array<LoadWarning> = [];
    const long = { code: 'duplicate-key', detail: 'k'.repeat(600), key: new Uint8Array(257) } as const;
    new ByteSource(bytes).parseAt(
      0,
      { warn: collect(warnings), maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES, maxObjectBytes: Number.POSITIVE_INFINITY },
      unlimitedMeter(),
      (_window, _local, context) => {
        for (const warning of [...given(1024), long]) {
          context.warn(warning);
        }
      },
    );
    expect(warnings.at(-1)).toStrictEqual({ code: 'duplicate-key', detail: `${'k'.repeat(511)}…` });
  });

  it('passes on an error other than running out of bytes without retrying', () => {
    let calls = 0;
    const source = new ByteSource(chunked(bytes, 10));
    const run = (): void => {
      source.parseAt(
        0,
        { warn: ignore, maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES, maxObjectBytes: Number.POSITIVE_INFINITY, names: new Map() },
        unlimitedMeter(),
        () => {
          calls++;
          throw new ParseError('refused', 0);
        },
      );
    };
    expect(run).toThrow(ParseError);
    expect(calls).toBe(1);
  });

  it('passes on running out of bytes once the window reaches the end of the source', () => {
    let calls = 0;
    const source = new ByteSource(chunked(bytes, 10));
    const run = (): void => {
      source.parseAt(
        0,
        { warn: ignore, maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES, maxObjectBytes: Number.POSITIVE_INFINITY, names: new Map() },
        unlimitedMeter(),
        () => {
          calls++;
          // A cap keeps a parseAt that retries forever from hanging the run.
          throw calls > 5 ? new Error('retried past the end of the source') : new WindowEndError();
        },
      );
    };
    expect(run).toThrow(WindowEndError);
    expect(calls).toBe(2);
  });

  it.each([
    { needed: 101, seen: [5, 101], outcome: 'parsed' },
    { needed: 102, seen: [5, 101], outcome: 'max-processed-bytes' },
  ])(
    'parses over a view of one byte more than the budget has left, and refuses a parse that runs out of it: $needed bytes needed of 100 left',
    ({ needed, seen, outcome }) => {
      expect(unchargedAttempts(100, needed)).toStrictEqual({ outcome, seen });
    },
  );

  it.each([
    { left: 4, seen: [5] },
    { left: 5, seen: [5, 6] },
  ])('refuses without a second attempt when the parse ran out of more bytes than the budget has left: $left left', ({ left, seen }) => {
    expect(unchargedAttempts(left, 1000)).toStrictEqual({ outcome: 'max-processed-bytes', seen });
  });

  it('charges nothing for the attempt cut short at the end of its segment, and ends the view by what the budget has left', () => {
    const meter = processedBytesBudget(10_000);
    const seen: Array<number> = [];
    const run = (): void => {
      longSource().parseAt(
        5,
        { warn: ignore, maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES, maxObjectBytes: Number.POSITIVE_INFINITY },
        meter,
        (window, local, _context, parseMeter) => {
          const length = (window.spans?.length ?? window.bytes.length) - local;
          seen.push(length);
          // Each attempt is charged the bytes it read, as a parse of an indirect object is charged when it ends.
          parseMeter.charge(length);
          throw new WindowEndError();
        },
      );
    };
    expect(run).toThrow(ResourceLimitError);
    expect([seen, meter.used]).toStrictEqual([[5, 10_001], 10_001]);
    expect(run).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
  });
});

const matchesAt = (data: Uint8Array, at: number, wanted: Uint8Array): boolean => wanted.every((byte, index) => data[at + index] === byte);

const naiveIndexes = (data: Uint8Array, wanted: Uint8Array): Array<number> =>
  wanted.length === 0 ? [] : Array.from({ length: Math.max(data.length - wanted.length + 1, 0) }, (_, at) => at).filter(at => matchesAt(data, at, wanted));

describe('properties', () => {
  // Four byte values make patterns recur, and cut points split the input into segments, empty ones included.
  const input = fc.tuple(fc.uint8Array({ max: 3, maxLength: 64, size: 'max' }), fc.array(fc.nat(), { maxLength: 6 })).map(([data, cuts]) => {
    const points = [...new Set(cuts.map(cut => cut % (data.length + 1)))].toSorted((left, right) => left - right);
    const segments = [0, ...points].map((start, index) => data.subarray(start, points[index] ?? data.length));
    return { data, segments };
  });
  const pattern = fc.uint8Array({ max: 3, maxLength: 4 });

  it('reads the same bytes and finds the same patterns however the input is split', async () => {
    await fc.assert(
      fc.property(input, pattern, fc.integer({ min: -2, max: 70 }), fc.integer({ min: -2, max: 70 }), ({ data, segments }, wanted, start, end) => {
        const source = new ByteSource(segments);
        const indexes = naiveIndexes(data, wanted);
        const slice = [...data.subarray(Math.max(start, 0), Math.max(Math.min(end, data.length), 0))];
        expect({
          bytes: Array.from({ length: data.length + 2 }, (_, offset) => source.byteAt(offset - 1)),
          views: source.views(start, end).flatMap(view => [...view]),
          copy: Array.from(source.slice(start, end)),
          chunks: [...source.chunks(start, end)].flatMap(chunk => [...chunk]),
          indexes: source.indexesOf([...wanted]),
          last: source.lastIndexOf([...wanted]),
          lastBetween: source.lastIndexOf([...wanted], start, end),
          first: source.indexOf([...wanted], start, end),
        }).toStrictEqual({
          bytes: [undefined, ...data, undefined],
          views: start < end ? slice : [],
          copy: slice,
          chunks: slice,
          indexes,
          last: wanted.length === 0 ? data.length : (indexes.at(-1) ?? -1),
          lastBetween: wanted.length === 0 ? Math.min(end, data.length) : (indexes.findLast(index => index >= start && index < end) ?? -1),
          first: indexes.find(index => index >= start && index < end) ?? -1,
        });
      }),
    );
  });

  it('ends white space and comments where a lexer of the whole input ends them, however the input is split', async () => {
    // White space, comments ended by either end-of-line byte or by the end of the input, and regular characters.
    const text = fc.tuple(
      fc.array(fc.constantFrom(' ', '\0', '\n', '\r', '%', '%x', 'A')).map(parts => encode(parts.join(''))),
      fc.array(fc.nat(), { maxLength: 6 }),
    );
    await fc.assert(
      fc.property(text, fc.nat({ max: 3 }), ([data, cuts], from) => {
        const points = [...new Set(cuts.map(cut => cut % (data.length + 1)))].toSorted((left, right) => left - right);
        const source = new ByteSource([0, ...points].map((start, index) => data.subarray(start, points[index] ?? data.length)));
        const start = from % (data.length + 1);
        const lexer = new Lexer({ bytes: data, base: 0, final: true }, start, {
          warn: () => undefined,
          maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
          maxObjectBytes: Number.POSITIVE_INFINITY,
          names: new Map(),
        });
        lexer.skipWhitespace();
        let whitespaceEnd = start;
        while (data[whitespaceEnd] === 0x00 || data[whitespaceEnd] === 0x20 || data[whitespaceEnd] === 0x0a || data[whitespaceEnd] === 0x0d) {
          whitespaceEnd++;
        }
        const bound = start + (from % 5);
        expect([source.blankEnd(start, true), source.blankEnd(start, false), source.blankEnd(start, false, bound)]).toStrictEqual([
          lexer.position,
          whitespaceEnd,
          Math.min(whitespaceEnd, bound),
        ]);
      }),
    );
  });
});

describe('a copy of a range of a source read in pages too long to hold', () => {
  it('throws ResourceLimitError allocation-failed with the bytes of the copy, before reading any of the range', () => {
    // 2^50 bytes, past the memory any engine maps for one array (ECMA-262 16th edition (ES2025), 6.2.9.1), from offset 1 of a source that claims them.
    const reads: Array<readonly [number, number]> = [];
    const source: RandomAccessSource = {
      byteLength: 2 ** 50 + 1,
      read(offset, target) {
        reads.push([offset, target.length]);
        return target.length;
      },
    };
    const bytes = new ByteSource(source, { pageBytes: 8, cacheBytes: 16 });
    const copy = () => bytes.slice(1);
    expect(copy).toThrow(ResourceLimitError);
    expect(copy).toThrow(expect.objectContaining({ reason: 'allocation-failed', length: 2 ** 50 }));
    expect(reads).toStrictEqual([]);
  });
});
