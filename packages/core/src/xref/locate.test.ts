import type { SectionStart } from './locate.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { currentMeter, stopCheck, withOperation } from '../operation/operation.ts';
import { ByteSource } from '../parse/byteSource.ts';
import { inOperationOf } from '../testing/inOperation.ts';

import {
  hasDataAfter,
  locateHeader as locateHeaderRaw,
  locatedEofEnd,
  locateStartxref as locateStartxrefRaw,
  sectionStartNear as sectionStartNearRaw,
} from './locate.ts';

const locateHeader = inOperationOf(locateHeaderRaw);
const locateStartxref = inOperationOf(locateStartxrefRaw);
const sectionStartNear = inOperationOf(sectionStartNearRaw);

const source = (text: string, chunk = 0): ByteSource => {
  const bytes = Uint8Array.from(text, character => character.codePointAt(0) ?? 0);
  if (chunk === 0) {
    return new ByteSource(bytes);
  }
  const chunks: Array<Uint8Array> = [];
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    chunks.push(bytes.subarray(offset, offset + chunk));
  }
  return new ByteSource(chunks);
};

it.each([
  {
    dictionary: '<</Type/XRef/Extra 0>>',
    limits: { maxObjectValues: 4, maxTokenBytes: 10, maxObjectBytes: Number.POSITIVE_INFINITY },
    reason: 'max-object-values',
  },
  {
    dictionary: '<</Type/XRef/Extra /ABCDEFGHIJ>>',
    limits: { maxObjectValues: 5, maxTokenBytes: 10, maxObjectBytes: Number.POSITIVE_INFINITY },
    reason: 'max-token-bytes',
  },
])('propagates $reason from the xref probe even if a classic section is nearby', ({ dictionary, limits, reason }) => {
  const bytes = source(`7 0 obj ${dictionary}\nxref\n`);
  const probe = (): ReturnType<typeof sectionStartNear> => sectionStartNear(bytes, 0, limits);
  expect(probe).toThrow(ResourceLimitError);
  expect(probe).toThrow(expect.objectContaining({ reason }));
});

it('reads a token longer than maxTokenBytes where a startxref offset or an object header should be as no match', () => {
  expect(locateStartxref(source('startxref\n123456789\n%%EOF'), { maxTokenBytes: 9, maxObjectBytes: Number.POSITIVE_INFINITY })).toStrictEqual({
    keyword: 0,
    offset: 123_456_789,
  });
  expect(locateStartxref(source('startxref\n1234567890\n%%EOF'), { maxTokenBytes: 9, maxObjectBytes: Number.POSITIVE_INFINITY })).toBeUndefined();
  const limits = { maxObjectValues: 100, maxTokenBytes: 9, maxObjectBytes: Number.POSITIVE_INFINITY };
  expect(sectionStartNear(source('123456789 0 obj <</Type/XRef>>'), 0, limits)).toStrictEqual({ offset: 0, corrected: false });
  expect(sectionStartNear(source('1234567890 0 obj <</Type/XRef>>\nxref\n'), 0, limits)).toStrictEqual({ offset: 32, corrected: true });
});

it('reads a string past maxObjectBytes where a startxref offset or an object header should be as no match', () => {
  const limits = { maxObjectValues: 100, maxTokenBytes: 9, maxObjectBytes: 3 };
  expect(locateStartxref(source('startxref\n(abcd)\n%%EOF'), limits)).toBeUndefined();
  expect(sectionStartNear(source('7 (abc) obj <</Type/XRef>>\nxref\n'), 0, limits)).toStrictEqual({ offset: 27, corrected: true });
  expect(sectionStartNear(source('7 (abcd) obj <</Type/XRef>>\nxref\n'), 0, limits)).toStrictEqual({ offset: 28, corrected: true });
});

// What `run` charges the operation it runs in, under a budget of `maxProcessedBytes`.
const chargeOf = (run: () => void, maxProcessedBytes = Number.MAX_SAFE_INTEGER): number =>
  withOperation([], { maxProcessedBytes, maxImageBytes: Number.MAX_SAFE_INTEGER }, () => {
    run();
    return currentMeter().used;
  });

// A header after `offset` bytes of junk.
const headerAt = (offset: number): ByteSource => source(`${'x'.repeat(offset)}%PDF-1.7\n`);

// A startxref keyword at 0 followed by 4,096 bytes and `blocks` blocks more.
const startxrefBefore = (blocks: number): ByteSource => source(`startxref\n123\n%%EOF\n${'x'.repeat(4096 + blocks * 1024)}`);

describe('header and startxref location', () => {
  it('charges the search for a header past the first 1,024 bytes a block at a time, from the first header that ends past them', () => {
    // A header at 2,048 or 3,072 in a file of 2,057 or 3,081 bytes: the search charges the blocks from 1,020 to the end of the file.
    expect([2048, 3072].map(offset => chargeOf(() => locateHeaderRaw(headerAt(offset))))).toStrictEqual([2057 - 1020, 3081 - 1020]);
    // A budget that does not hold the second block refuses the search before reading it.
    expect(() => chargeOf(() => locateHeaderRaw(headerAt(2048)), 2057 - 1020 - 1)).toThrow(ResourceLimitError);
    expect(() => chargeOf(() => locateHeaderRaw(headerAt(2048)), 2057 - 1020 - 1)).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
  });

  it('charges the search for startxref before the last 4,096 bytes a block at a time, backward to the keyword', () => {
    // The keyword at 0 is followed by 4,096 bytes and one or two blocks more: the search charges every byte before the last 4,096, and reading the offset lexes the 13 bytes of "startxref\n123".
    expect([1, 2].map(blocks => chargeOf(() => locateStartxrefRaw(startxrefBefore(blocks))))).toStrictEqual([20 + 1024 + 13, 20 + 2 * 1024 + 13]);
    expect(() => chargeOf(() => locateStartxrefRaw(startxrefBefore(1)), 20 + 1024 - 1)).toThrow(ResourceLimitError);
    expect(() => chargeOf(() => locateStartxrefRaw(startxrefBefore(1)), 20 + 1024 - 1)).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
  });

  it('finds the header and its version, also after leading junk', () => {
    expect(locateHeader(source('%PDF-1.7\n%âã\n'))).toStrictEqual({ offset: 0, version: '1.7' });
    const junk = 'junk '.repeat(300);
    expect(locateHeader(source(`${junk}%PDF-2.0\n`))).toStrictEqual({ offset: 1500, version: '2.0' });
    const short = junk.slice(1000);
    expect(locateHeader(source(`${short}%PDF-1.3\n`, 7))).toStrictEqual({ offset: 500, version: '1.3' });
    expect(locateHeader(source('%PDF-x\n'))).toStrictEqual({ offset: 0, version: '' });
    expect(locateHeader(source('no header here'))).toBeUndefined();
  });

  it('finds a displaced header whose own bytes cross a segment boundary', () => {
    // With 7-byte segments, the one at 1498 ends at 1505, so %PDF- at 1502 spans two segments.
    const junk = `${'junk '.repeat(300)}xx`;
    expect(locateHeader(source(`${junk}%PDF-2.0\n`, 7))).toStrictEqual({ offset: 1502, version: '2.0' });
  });

  // The first 1,024 bytes are searched as one copy; a header at 1019 fits in it and one at 1020 ends past it.
  it.each([
    [1019, 0],
    [1019, 1024],
    [1020, 0],
    [1020, 1024],
  ])('finds a header at %i with %i-byte segments', (offset, chunk) => {
    expect(locateHeader(source(`${'x'.repeat(offset)}%PDF-1.6\n`, chunk))).toStrictEqual({ offset, version: '1.6' });
  });

  it('reads the last startxref and its offset, ignoring trailing garbage and earlier ones', () => {
    const text = '%PDF-1.4\nstartxref\n0\n%%EOF\nxref\nstartxref\n  1234\r\n%%EOF\r\n\u0000\u0000garbage';
    expect(locateStartxref(source(text))).toStrictEqual({ keyword: 32, offset: 1234 });
    expect(locateStartxref(source(text, 5))).toStrictEqual({ keyword: 32, offset: 1234 });
    expect(locateStartxref(source('startxref\n%%EOF'))).toBeUndefined();
    expect(locateStartxref(source('%PDF-1.4 no trailer'))).toBeUndefined();
  });

  it('refuses a negative startxref offset', () => {
    expect(locateStartxref(source('startxref\n-5\n%%EOF'))).toBeUndefined();
  });

  // The keyword exactly 4,096 bytes from the end lies in the tail copy, even when the segment holding it is not the last one; one byte further out, the rest of the source is searched, whichever segments hold it.
  it.each([0, 5, 1024])('searches the last 4,096 bytes first and the rest of the source after them, with %i-byte segments', chunk => {
    const atLimit = `${'x'.repeat(100)}\nstartxref\n77\n%%EOF${' '.repeat(4096 - 'startxref\n77\n%%EOF'.length)}`;
    const beyond = `${'x'.repeat(100)}\nstartxref\n77\n%%EOF${' '.repeat(4097 - 'startxref\n77\n%%EOF'.length)}`;
    const padded = `startxref\n99\n%%EOF${' '.repeat(10_000)}`;
    expect([locateStartxref(source(atLimit, chunk)), locateStartxref(source(beyond, chunk)), locateStartxref(source(padded, chunk))]).toStrictEqual([
      { keyword: 101, offset: 77 },
      { keyword: 101, offset: 77 },
      { keyword: 0, offset: 99 },
    ]);
  });

  it('reads the last of two startxref keywords that lie more than 4,096 bytes from the end in different segments', () => {
    const text = `startxref\n11\n%%EOF\n${'x'.repeat(2000)}\nstartxref\n22\n%%EOF${' '.repeat(5000)}`;
    expect(locateStartxref(source(text, 1024))).toStrictEqual({ keyword: 2020, offset: 22 });
  });

  it('finds the %%EOF that follows the located startxref', () => {
    const text = 'startxref\n99\n%%EOF\n';
    expect(locatedEofEnd(source(text), 0)).toBe(18);
    expect(locatedEofEnd(source(`xx${text}`, 3), 2)).toBe(20);
    expect(locatedEofEnd(source('startxref\n99\n'), 0)).toBeUndefined();
    expect(locatedEofEnd(source(`startxref\n99\n${' '.repeat(300)}%%EOF`), 0)).toBeUndefined();
  });

  it('finds a %%EOF that ends 256 bytes after the keyword and not one that ends 257 bytes after it', () => {
    // The keyword sits at 2, so a window measured from the start of the file would end 2 bytes early.
    const head = 'xxstartxref\n99\n';
    const atLimit = `${head}${' '.repeat(2 + 256 - '%%EOF'.length - head.length)}%%EOF\n`;
    const beyond = `${head}${' '.repeat(2 + 257 - '%%EOF'.length - head.length)}%%EOF\n`;
    expect(locatedEofEnd(source(atLimit), 2)).toBe(258);
    expect(locatedEofEnd(source(atLimit, 7), 2)).toBe(258);
    expect(locatedEofEnd(source(beyond), 2)).toBeUndefined();
    expect(locatedEofEnd(source(beyond, 7), 2)).toBeUndefined();
  });

  it('accepts a section start exactly or a few bytes off', () => {
    const text = `${' '.repeat(100)}xref\n0 1\n${' '.repeat(50)}7 0 obj\n<</Type/XRef>>\n8 0 obj\n<</Type/Page>>`;
    expect(sectionStartNear(source(text), 100)).toStrictEqual({ offset: 100, corrected: false });
    expect(sectionStartNear(source(text), 98)).toStrictEqual({ offset: 100, corrected: false });
    expect(sectionStartNear(source(text), 107)).toStrictEqual({ offset: 100, corrected: true });
    expect(sectionStartNear(source(text), 162)).toStrictEqual({ offset: 159, corrected: true });
    expect(sectionStartNear(source('%PDF-1.4 nothing to find'), 5)).toBeUndefined();
  });

  it('corrects only to cross-reference streams, not to other objects', () => {
    const text = `${' '.repeat(100)}xref\n0 1\n${' '.repeat(50)}7 0 obj\n<</Type/XRef>>\n8 0 obj\n<</Type/Page>>`;
    expect(sectionStartNear(source(text), 187)).toStrictEqual({ offset: 159, corrected: true });
  });

  it('corrects by at most 64 bytes, preferring the lower offset at equal distance', () => {
    const lone = `\nxref\n0 1\n${'z'.repeat(200)}`;
    expect(sectionStartNear(source(lone), 65)).toStrictEqual({ offset: 1, corrected: true });
    expect(sectionStartNear(source(lone), 66)).toBeUndefined();
    const two = `\nxref\n${'z'.repeat(34)}\nxref\n0 0\n`;
    expect(sectionStartNear(source(two), 21)).toStrictEqual({ offset: 1, corrected: true });
    expect(sectionStartNear(source(two), 22)).toStrictEqual({ offset: 41, corrected: true });
  });

  it.each([
    ['a regular byte before xref', ' axref\n0 0\n', 2],
    ['a regular byte after xref', ' xrefs\n0 0\n', 1],
  ])('does not read a keyword with %s as a section', (_, text, offset) => {
    expect(sectionStartNear(source(text), offset)).toBeUndefined();
  });

  it('treats a stream dictionary nested deeper than 64 as no section rather than an error', () => {
    // The dictionary is level 1 and each array adds one, so 63 arrays reach level 64 and 64 arrays reach level 65.
    const deep = `7 0 obj\n<</Type/XRef/A${'['.repeat(64)}${']'.repeat(64)}>>`;
    const shallow = `7 0 obj\n<</Type/XRef/A${'['.repeat(63)}${']'.repeat(63)}>>`;
    expect([sectionStartNear(source(deep), 0), sectionStartNear(source(shallow), 0)]).toStrictEqual([undefined, { offset: 0, corrected: false }]);
  });

  it.each([0, 7, 1024])('recognises a large cross-reference stream dictionary with %i-byte chunks', chunk => {
    const index = Array.from({ length: 2400 }, (_, number) => `${String(3 * number)} 1`).join(' ');
    const text = `${' '.repeat(100)}7 0 obj\n<</Index[${index}]/Type/XRef>>`;
    const bytes = source(text, chunk);
    expect(sectionStartNear(bytes, 100)).toStrictEqual({ offset: 100, corrected: false });
    expect(sectionStartNear(bytes, 98)).toStrictEqual({ offset: 100, corrected: false });
    expect(sectionStartNear(bytes, 107)).toStrictEqual({ offset: 100, corrected: true });
    const truncated = source(text.slice(0, -1), chunk);
    const page = source(text.replace('/Type/XRef', '/Type/Page'), chunk);
    expect(sectionStartNear(truncated, 100)).toBeUndefined();
    expect(sectionStartNear(page, 100)).toBeUndefined();
  });
});

// The six white-space bytes of ISO 32000-1:2008, 7.2.2, Table 1, in an order that repeats none next to itself, `length` of them.
const blankRun = (length: number): string => Array.from({ length }, (_, index) => '\u0000\t\n\f\r '[(index * 5) % 6]).join('');

// How many times `run` asks its operation's stop check, counting from the start of `run` in a fresh operation, and the check stopping at its `stopAt`th ask.
const asksOf = (run: () => void, stopAt = Number.POSITIVE_INFINITY): { readonly asks: number; readonly used: number; readonly error: unknown } => {
  let asks = 0;
  return withOperation(
    [],
    { maxProcessedBytes: Number.MAX_SAFE_INTEGER, maxImageBytes: Number.MAX_SAFE_INTEGER, stops: [stopCheck(() => ++asks >= stopAt)] },
    () => {
      // The ask an operation makes when it starts is not the run's.
      asks = 0;
      let thrown: unknown;
      try {
        run();
      } catch (error: unknown) {
        thrown = error;
      }
      return { asks, used: currentMeter().used, error: thrown };
    },
  );
};

// A classic section after `blank` bytes of white space.
const blankBeforeXref = (blank: number): ByteSource => source(`${blankRun(blank)}xref\n0 1\n`);

// `text` after a %%EOF marker.
const afterEof = (text: string, chunk = 0): ByteSource => source(`%%EOF${text}`, chunk);

describe('the white space before a section', () => {
  it('charges each byte of white space it skips before a section, and refuses a skip past the budget', () => {
    expect([0, 1, 3001].map(blank => chargeOf(() => sectionStartNearRaw(blankBeforeXref(blank), 0)))).toStrictEqual([0, 1, 3001]);
    expect(chargeOf(() => sectionStartNearRaw(blankBeforeXref(3001), 0), 3001)).toBe(3001);
    expect(() => chargeOf(() => sectionStartNearRaw(blankBeforeXref(3001), 0), 3000)).toThrow(ResourceLimitError);
    expect(() => chargeOf(() => sectionStartNearRaw(blankBeforeXref(3001), 0), 3000)).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
  });

  it('charges the white space it skips across segments as one run', () => {
    expect([1, 7, 1000, 1024].map(chunk => chargeOf(() => sectionStartNearRaw(source(`${blankRun(3001)}xref\n0 1\n`, chunk), 0)))).toStrictEqual([
      3001, 3001, 3001, 3001,
    ]);
  });

  // The skip starts in a fresh operation and is followed by the keyword xref, which charges nothing, so the asks are those of the skip alone.
  it.each([
    [65_535, 0],
    [65_536, 1],
    [3 * 65_536 - 1, 2],
    [3 * 65_536, 3],
  ])('asks whether to stop during a skip of %i bytes of white space %i times', (blank, asks) => {
    const result = asksOf(() => {
      expect(sectionStartNearRaw(source(`${'\u0000'.repeat(blank)}xref\n0 1\n`), 0)).toStrictEqual({ offset: blank, corrected: false });
    });
    expect(result).toStrictEqual({ asks, used: blank, error: undefined });
  });

  it('stops a skip into a long run of white space at the ask that returns true', () => {
    // startxref points into 1 MiB of NUL bytes that ends at the end of the file; the check stops at its second ask, once 131,072 bytes are charged.
    const result = asksOf(() => sectionStartNearRaw(source(`%PDF-1.7\n${'\u0000'.repeat(1_048_576)}`), 9), 2);
    expect(result.error).toBeInstanceOf(ResourceLimitError);
    expect(result.error).toStrictEqual(expect.objectContaining({ reason: 'stopped' }));
    expect([result.asks, result.used]).toStrictEqual([2, 131_072]);
  });
});

// `middle` between two runs of `blank` NUL bytes, and no section anywhere: every candidate within 64 bytes of the first byte of `middle` lies in a run or in `middle`.
const between = (middle: string, blank: number): ByteSource => source(`${'\u0000'.repeat(blank)}${middle}${'\u0000'.repeat(blank)}`);

describe('correction candidates', () => {
  // ISO 32000-1:2008, 7.3.3 and 7.3.10: an object header starts with an integer, so a candidate whose byte cannot start a number is rejected before anything is lexed from it, and one whose first token is not an integer before the run after it is lexed.
  it.each([
    ['a regular byte', 'z', 0],
    ['a literal string', '(', 0],
    ['a hexadecimal string', '<', 0],
    ['a comment', '%', 0],
    ['a real number', '1.5', 3],
  ])('charges the same for %s between runs of 10,000 and 20,000 NUL bytes', (_, middle, charge) => {
    const probe = (blank: number): [SectionStart | undefined, number] => {
      let found: SectionStart | undefined;
      const used = chargeOf(() => {
        found = sectionStartNearRaw(between(middle, blank), blank);
      });
      return [found, used];
    };
    expect([probe(10_000), probe(20_000)]).toStrictEqual([
      [undefined, charge],
      [undefined, charge],
    ]);
  });

  it('reads a header whose object number starts with a plus sign as a section', () => {
    const text = `+7 0 obj\n<</Type/XRef>>`;
    expect([
      sectionStartNear(source(text), 0),
      sectionStartNear(source(`\u0000\u0000${text}`), 0),
      sectionStartNear(source(`\u0000\u0000${text}`), 4),
    ]).toStrictEqual([
      { offset: 0, corrected: false },
      { offset: 2, corrected: false },
      { offset: 2, corrected: true },
    ]);
  });
});

describe('the bytes after %%EOF', () => {
  it('finds a byte other than white space after an offset', () => {
    expect(
      [afterEof(''), afterEof('\r\n'), afterEof(blankRun(70_000)), afterEof(`${blankRun(70_000)}x`), afterEof(`${blankRun(70_000)}x`, 4096), afterEof('x')].map(
        bytes => inOperationOf(hasDataAfter)(bytes, 5),
      ),
    ).toStrictEqual([false, false, false, true, true, true]);
  });

  it.each([
    [65_535, 0],
    [65_536, 1],
    [3 * 65_536, 3],
  ])('asks whether to stop as it reads %i bytes of white space, charging nothing', (blank, asks) => {
    expect(asksOf(() => hasDataAfter(source(`%%EOF${'\u0000'.repeat(blank)}`), 5))).toStrictEqual({ asks, used: 0, error: undefined });
  });

  it('leaves charged work after it asked at its own multiples of 65,536 bytes', () => {
    // The bytes read were charged already by the search for startxref, so they move no later ask: 65,536 bytes charged after them are asked once.
    const result = asksOf(() => {
      hasDataAfter(source(`%%EOF${'\u0000'.repeat(3 * 65_536)}`), 5);
      currentMeter().charge(65_536);
    });
    expect(result).toStrictEqual({ asks: 4, used: 65_536, error: undefined });
  });
});

describe('properties', () => {
  const chunk = fc.constantFrom(0, 1, 3, 7, 64);

  it('finds a lone section from any offset within 64 bytes, and reports a correction unless only white space lies between', async () => {
    // Padding of white space and one regular letter holds no keyword xref and no "n g obj" header; 80 bytes on each side keep every drawn offset inside the file.
    const padding = fc.array(fc.constantFrom(' ', '\n', '\r', 'z'), { minLength: 80, maxLength: 160 }).map(characters => characters.join(''));
    // A regular byte before the line ending ends the white space there; a long run of white space lets the skip reach past the window.
    const separator = fc.constantFrom('z', ' \r\n'.repeat(30));
    // Half the distances sit on either side of the 64-byte edge of the window.
    const distance = fc.oneof(fc.constantFrom(-65, -64, 64, 65), fc.integer({ min: -80, max: 80 }));
    await fc.assert(
      fc.property(padding, separator, padding, chunk, distance, (before, between, after, size, delta) => {
        const prefix = `${before}${between}\n`;
        const start = prefix.length;
        const text = `${prefix}xref\n0 1\n${after}`;
        const offset = start + delta;
        const blank = offset <= start && /^[ \n\r]*$/u.test(text.slice(offset, start));
        const near = Math.abs(offset - start) <= 64;
        expect(sectionStartNear(source(text, size), offset)).toStrictEqual(blank || near ? { offset: start, corrected: !blank } : undefined);
      }),
    );
  });

  it('locates the same startxref whatever the segment sizes', async () => {
    // Up to 6,000 bytes after %%EOF puts the keyword on either side of the 4,096-byte tail.
    await fc.assert(
      fc.property(fc.nat(6000), fc.nat(6000), fc.constantFrom(5, 1024), (before, after, size) => {
        const text = `${'x'.repeat(before)}\nstartxref\n99\n%%EOF${' '.repeat(after)}`;
        expect(locateStartxref(source(text, size))).toStrictEqual({ keyword: before + 1, offset: 99 });
      }),
    );
  });

  it('locates the same header whatever the segment sizes', async () => {
    await fc.assert(
      fc.property(fc.nat(2100), chunk, fc.constantFrom('1.4', '1.7', '2.0'), (offset, size, version) => {
        expect(locateHeader(source(`${'x'.repeat(offset)}%PDF-${version}\n`, size))).toStrictEqual({ offset, version });
      }),
    );
  });
});
