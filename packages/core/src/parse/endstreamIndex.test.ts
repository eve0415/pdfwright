import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { processedBytesBudget } from '../error/workBudget.ts';

import { ByteSource } from './byteSource.ts';
import { BLOCK_BYTES, EndstreamIndex } from './endstreamIndex.ts';

const encode = (text: string): Uint8Array => Uint8Array.from(text, character => character.codePointAt(0) ?? 0);

const unlimited = () => processedBytesBudget(Number.MAX_SAFE_INTEGER);

// PDF white space (ISO 32000-1:2008, 7.2.3, Table 1).
const WHITE = /[\0\t\n\f\r ]/u;

// The rule written out independently over the whole text: of the first two endstream keywords from `dataStart` on, the one that endobj follows after white space, else the first.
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

// The first offset from `offset` on whose character is not white space, written out over the whole text, with comments too when asked.
const expectedBlankEnd = (text: string, offset: number, comments: boolean): number => {
  let position = Math.max(offset, 0);
  while (position < text.length) {
    const character = text[position] ?? '';
    if (comments && character === '%') {
      while (position < text.length && text[position] !== '\n' && text[position] !== '\r') {
        position++;
      }
    } else if (WHITE.test(character)) {
      position++;
    } else {
      return position;
    }
  }
  return Math.max(offset, text.length);
};

// What each search of `starts`, made in turn on one index, finds, and the bytes each is charged.
const searches = (
  source: ByteSource,
  starts: ReadonlyArray<number>,
  index = new EndstreamIndex(source),
): ReadonlyArray<readonly [number | undefined, number]> =>
  starts.map(start => {
    const meter = unlimited();
    return [index.search(start, meter), meter.used] as const;
  });

// Each search of `starts` on one index under a budget of `budget` bytes per search: what it finds, or the reason it is refused.
const budgeted = (index: EndstreamIndex, starts: ReadonlyArray<number>, budget: number): ReadonlyArray<number | string | undefined> =>
  starts.map(start => {
    try {
      return index.search(start, processedBytesBudget(budget));
    } catch (error: unknown) {
      return error instanceof ResourceLimitError ? error.reason : 'other';
    }
  });

describe('endstream index', () => {
  it('prefers the second of two keywords when endobj follows only it, and else takes the first', () => {
    // Keywords at 2, 15, 33 and 43, and endobj after the second only.
    const source = new ByteSource(encode('x endstream y\n endstream\n endobj endstream endstream'));
    expect(searches(source, [0, 3, 16, 33, 34, 43, 44]).map(([found]) => found)).toStrictEqual([15, 15, 33, 33, 43, 43, undefined]);
  });

  it('takes the first of two keywords that endobj both follow', () => {
    const source = new ByteSource(encode('endstream endobj\nendstream endobj'));
    expect(searches(source, [0, 1]).map(([found]) => found)).toStrictEqual([0, 17]);
  });

  it('reads backward to the last keyword, then each block from the one that holds the data to the deciding keyword, once', () => {
    // Three blocks: a keyword at 2 in the first, none in the second, and the last keyword at the start of the third, which is shorter; endobj follows both.
    const text = `a endstream endobj${'x'.repeat(2 * BLOCK_BYTES - 18)}endstream endobj${'x'.repeat(300)}`;
    const last = 2 * BLOCK_BYTES;
    const third = text.length - last;
    const source = new ByteSource(encode(text));
    // The search in the third block reads backward from the end to the last keyword, then its own block; the search at 0 reads the first block; the search at 100 reads the second block on to the third, which is read; repeated, it reads nothing.
    expect(searches(source, [last, 0, 100, 100])).toStrictEqual([
      [last, third + third],
      [2, BLOCK_BYTES],
      [last, BLOCK_BYTES],
      [last, 0],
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

  it('reads a search at its charge and refuses it one byte below, keeping the blocks it read, so that retries with the same budget read on and succeed', () => {
    // Five blocks of x, then the only keyword at 5,121, 16 bytes from the end, in a sixth block of 17 bytes.
    const source = new ByteSource(encode(`${'x'.repeat(5 * BLOCK_BYTES)} endstream endobj`));
    const charge = 16 + 5 * BLOCK_BYTES + 17;
    expect(searches(source, [0])).toStrictEqual([[5121, charge]]);
    const refuse = (): number | undefined => new EndstreamIndex(source).search(0, processedBytesBudget(charge - 1));
    expect(refuse).toThrow(ResourceLimitError);
    expect(refuse).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
    // With 16 bytes for the backward read and 2,058 more, each search reads two blocks before the next is refused.
    expect(budgeted(new EndstreamIndex(source), [0, 0, 0], 16 + 2 * BLOCK_BYTES + 10)).toStrictEqual(['max-processed-bytes', 'max-processed-bytes', 5121]);
  });

  it('reads no further backward than the meter allows', () => {
    // The only keyword is 1,000 bytes from the end, so 100 bytes of budget do not reach it reading backward, and nothing of that read is kept.
    const index = new EndstreamIndex(new ByteSource(encode(`endstream${'x'.repeat(1000)}`)));
    expect(() => index.search(0, processedBytesBudget(100))).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
    expect(searches(index.source, [0], index)).toStrictEqual([[0, 1009 + 1009]]);
  });

  it('keeps the white space after a keyword read when its charge is refused, so that a retry is not charged for it again', () => {
    // Keywords at 2 and 3,013 in 3,022 bytes, the first followed by 3,000 spaces.
    const source = new ByteSource(encode(`a endstream${' '.repeat(3000)}b endstream`));
    const [found, fresh] = searches(source, [0]).flat();
    const index = new EndstreamIndex(source);
    expect(() => index.search(0, processedBytesBudget(9 + BLOCK_BYTES + 10))).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
    // A fresh search reads the 9 bytes from the last keyword on, the three blocks for keywords, and the white space: 1 byte of the first block, the second block and 964 bytes of the third. The retry reads only the blocks for keywords.
    const [again, retried] = searches(source, [0], index).flat();
    expect([found, fresh, again, retried]).toStrictEqual([2, 9 + 3022 + 1 + BLOCK_BYTES + 964, 2, 3022]);
  });

  it('reads a run of white space once however many reads start in it, and ends it where a read of the whole text does', () => {
    const text = `x${' '.repeat(5000)}y`;
    const index = new EndstreamIndex(new ByteSource(encode(text)));
    const reads = [4000, 100, 2500, 4900, 10].map(offset => index.blankEnd(offset));
    expect(reads.map(({ end }) => end)).toStrictEqual([5001, 5001, 5001, 5001, 5001]);
    expect(reads.reduce((sum, { read }) => sum + read, 0)).toBeLessThanOrEqual(text.length);
    expect([4000, 100, 2500, 4900, 10].map(offset => index.blankEnd(offset).read)).toStrictEqual([0, 0, 0, 0, 0]);
  });

  it('reads white space and comments from an offset once, charging the bytes read the first time', () => {
    const index = new EndstreamIndex(new ByteSource(encode('endstream  % note\n  endobj')));
    expect([index.commentEnd(9), index.commentEnd(9)]).toStrictEqual([
      { end: 20, read: 11 },
      { end: 20, read: 0 },
    ]);
  });

  it('reads keywords and runs of white space without a charge when it is made to, and still reports white space and comments read from an offset', () => {
    const source = new ByteSource(encode(`a endstream${' '.repeat(3000)}b endstream`));
    const index = new EndstreamIndex(source, 'uncharged');
    const meter = unlimited();
    expect([index.search(0, meter), meter.used, index.blankEnd(100).read, index.commentEnd(11).read]).toStrictEqual([2, 0, 0, 3000]);
  });
});

describe('properties', () => {
  // Fragments that make keywords, near misses, comments and runs of white space recur, cut into segments at drawn points.
  const input = fc
    .tuple(
      fc.array(fc.constantFrom('endstream', 'endobj', 'end', 'e', ' ', '\n', '\r', '\0', 'x', '%c\n', ' '.repeat(700)), { maxLength: 40 }),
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

  it('ends white space, with or without comments, where a read of the whole text does, in any order, however the source is split', () => {
    fc.assert(
      fc.property(input, ({ text, segments, starts }) => {
        const index = new EndstreamIndex(new ByteSource(segments));
        expect(starts.map(start => [index.blankEnd(start).end, index.commentEnd(start).end])).toStrictEqual(
          starts.map(start => [expectedBlankEnd(text, start, false), expectedBlankEnd(text, start, true)]),
        );
      }),
    );
  });

  it('charges nothing for searches and reads of white space made again, in any order', () => {
    fc.assert(
      fc.property(input, ({ segments, starts }) => {
        const index = new EndstreamIndex(new ByteSource(segments));
        searches(index.source, starts, index);
        for (const start of starts) {
          index.blankEnd(start);
          index.commentEnd(start);
        }
        const again = [...starts].toReversed();
        expect([
          searches(index.source, again, index).map(([, charged]) => charged),
          again.map(start => index.blankEnd(start).read + index.commentEnd(start).read),
        ]).toStrictEqual([again.map(() => 0), again.map(() => 0)]);
      }),
    );
  });
});
