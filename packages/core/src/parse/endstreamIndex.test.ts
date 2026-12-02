import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { processedBytesBudget } from '../error/workBudget.ts';

import { ByteSource } from './byteSource.ts';
import { EndstreamIndex } from './endstreamIndex.ts';

const encode = (text: string): Uint8Array => Uint8Array.from(text, character => character.codePointAt(0) ?? 0);

const unlimited = () => processedBytesBudget(Number.MAX_SAFE_INTEGER);

// The rule written out independently over the whole text: of the first two endstream keywords from `dataStart` on, the one that endobj follows after PDF white space (ISO 32000-1:2008, 7.2.3, Table 1), else the first.
const expected = (text: string, dataStart: number): number | undefined => {
  const first = text.indexOf('endstream', dataStart);
  if (first < 0) {
    return undefined;
  }
  const endobjAfter = (keyword: number): boolean => /^[\0\t\n\f\r ]*endobj/u.test(text.slice(keyword + 'endstream'.length));
  if (endobjAfter(first)) {
    return first;
  }
  const second = text.indexOf('endstream', first + 1);
  return second >= 0 && endobjAfter(second) ? second : first;
};

// What each search of `starts`, made in turn on one index, finds, and the bytes each is charged.
const searches = (source: ByteSource, starts: ReadonlyArray<number>): ReadonlyArray<readonly [number | undefined, number]> => {
  const index = new EndstreamIndex(source);
  return starts.map(start => {
    const meter = unlimited();
    return [index.search(start, meter), meter.used] as const;
  });
};

describe('endstream index', () => {
  it('prefers the second of two keywords when endobj follows only it, and else takes the first', () => {
    const text = 'x endstream y\n endstream\n endobj endstream endstream';
    const source = new ByteSource(encode(text));
    // Keywords at 2, 15, 33 and 43, and endobj after the second only.
    expect(searches(source, [0, 3, 16, 33, 34, 43, 44]).map(([found]) => found)).toStrictEqual([15, 15, 33, 33, 43, 43, undefined]);
  });

  it('reads backward to the last keyword first, then forward only as far as a search needs, charging each read once', () => {
    // Keywords at 2, 14 and 32 in 46 bytes; endobj follows the second after two spaces, at 25, and the white space after the third ends at 42.
    const source = new ByteSource(encode('a endstream b endstream  endobj endstream tail'));
    // The first search reads the 14 bytes from the last keyword on, then forward to the end of the white space after the second keyword; the second reads on to the end of the white space after the third; the third reads nothing.
    expect(searches(source, [0, 16, 5])).toStrictEqual([
      [14, 14 + 25],
      [32, 42 - 25],
      [14, 0],
    ]);
  });

  it('finds the last keyword for data that starts at it, and fails one byte past it without a forward read', () => {
    const text = 'endstream x endstream';
    const source = new ByteSource(encode(text));
    expect(searches(source, [13, 12])).toStrictEqual([
      [undefined, 9],
      [12, 21],
    ]);
  });

  it('finds nothing in a source without the keyword, charging its length once', () => {
    expect(searches(new ByteSource(encode('endstrea endobj')), [0, 3])).toStrictEqual([
      [undefined, 15],
      [undefined, 0],
    ]);
  });

  it('reads a search at its charge and refuses it one byte below, keeping what the refused search read', () => {
    // 1,017 bytes: the keyword at 1,001 is the last, 16 bytes from the end, and the white space after it ends at 1,011.
    const source = new ByteSource(encode(`${'e'.repeat(1000)} endstream endobj`));
    expect(searches(source, [0])).toStrictEqual([[1001, 16 + 1011]]);
    const refuse = (): number | undefined => new EndstreamIndex(source).search(0, processedBytesBudget(16 + 1011 - 1));
    expect(refuse).toThrow(ResourceLimitError);
    expect(refuse).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
    const index = new EndstreamIndex(source);
    expect(() => index.search(0, processedBytesBudget(16 + 1011 - 1))).toThrow(ResourceLimitError);
    const meter = unlimited();
    expect([index.search(0, meter), meter.used]).toStrictEqual([1001, 0]);
  });

  it('reads no further forward than the meter allows', () => {
    const source = new ByteSource(encode(`${'e'.repeat(1000)} endstream endobj`));
    const index = new EndstreamIndex(source);
    // After the 16 bytes from the last keyword on, 84 bytes are left, which do not reach the keyword, so nothing read forward is kept and the next search reads it all.
    expect(() => index.search(0, processedBytesBudget(100))).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
    const meter = unlimited();
    expect([index.search(0, meter), meter.used]).toStrictEqual([1001, 1011]);
  });
});

describe('properties', () => {
  // Fragments that make keywords, near misses and white space recur, cut into segments at drawn points.
  const input = fc
    .tuple(
      fc.array(fc.constantFrom('endstream', 'endobj', 'end', 'e', ' ', '\n', '\r', '\0', 'x'), { maxLength: 40 }),
      fc.array(fc.nat(), { maxLength: 6 }),
      fc.array(fc.nat(), { minLength: 1, maxLength: 8 }),
    )
    .map(([fragments, cuts, starts]) => {
      const text = fragments.join('');
      const bytes = encode(text);
      const points = [...new Set(cuts.map(cut => cut % (bytes.length + 1)))].toSorted((left, right) => left - right);
      const segments = [0, ...points].map((start, index) => bytes.subarray(start, points[index] ?? bytes.length));
      return { text, segments, starts: starts.map(start => start % (bytes.length + 2)) };
    });

  it('finds what the rule over the whole text finds, for searches made in any order on one index, however the source is split', () => {
    fc.assert(
      fc.property(input, ({ text, segments, starts }) => {
        expect(searches(new ByteSource(segments), starts).map(([found]) => found)).toStrictEqual(starts.map(start => expected(text, start)));
      }),
    );
  });

  it('charges searches the same in total however they are ordered', () => {
    fc.assert(
      fc.property(input, ({ segments, starts }) => {
        const total = (order: ReadonlyArray<number>): number => searches(new ByteSource(segments), order).reduce((sum, [, charged]) => sum + charged, 0);
        expect(total(starts)).toStrictEqual(total(starts.toReversed()));
      }),
    );
  });
});
