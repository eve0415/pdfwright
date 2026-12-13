import type { BlankReach } from './endstreamIndex.ts';

import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';

import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { processedBytesBudget } from '../error/workBudget.ts';
import { segmentReads } from '../testing/segmentReads.ts';

import { ByteSource } from './byteSource.ts';
import { BLOCK_BYTES, EndstreamIndex, follow } from './endstreamIndex.ts';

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

// A keyword followed by endobj at `keyword`, and another at 2,000, in the second block.
const keywordsAt = (keyword: number): ByteSource => new ByteSource(encode(`${`${'x'.repeat(keyword)}endstream endobj`.padEnd(2000, 'x')}endstream endobj`));

// A keyword and spaces to 16 bytes into the second block, spaces to the end of the tenth block in a segment of their own, and the last keyword in a third segment; endobj follows neither keyword.
const blankRun = (): [Uint8Array, Uint8Array<ArrayBuffer>, Uint8Array] => [
  encode(`a endstream${' '.repeat(BLOCK_BYTES + 16 - 11)}`),
  new Uint8Array(9 * BLOCK_BYTES - 16).fill(0x20),
  encode(' b endstream'),
];

// A keyword followed by spaces and a comment to 16 bytes into the second block, the rest of the comment in a segment of its own, and endobj in a third.
const commentRun = (): [Uint8Array, Uint8Array<ArrayBuffer>, Uint8Array] => [
  encode(`endstream${' '.repeat(BLOCK_BYTES - 9)}%${'c'.repeat(15)}`),
  new Uint8Array(4096).fill(0x63),
  encode('\nendobj'),
];

const indexedBlankReread = (length: number) => {
  const index = new EndstreamIndex(new ByteSource(encode(`${' '.repeat(length)}x`)));
  index.blankEnd(0, unlimited());
  index.blankEnd(0, unlimited());
  using get = vi.spyOn(Map.prototype, 'get');
  const reach = index.blankEnd(0, processedBytesBudget(0));
  return { reach, lookups: get.mock.calls.length };
};

describe('endstream index', () => {
  it('keeps keyword entries at the byte bound and searches again when an entry would go past it', () => {
    // The first search reads the second block backward, then the first. A bound of 324 bytes, the entries of one block, keeps the second only; one byte below it keeps neither, and a search reads its block again once another block was read in between.
    const source = new ByteSource(encode(`${'endstream x endstream endobj'.padEnd(BLOCK_BYTES, 'x')}endstream x endstream`));
    const at = new EndstreamIndex(source, 'charged', 324);
    const past = new EndstreamIndex(source, 'charged', 323);
    expect([searches(source, [0, 0, BLOCK_BYTES, 0], at), at.keptBytes, searches(source, [0, 0, BLOCK_BYTES, 0], past), past.keptBytes]).toStrictEqual([
      [
        [12, 21 + 1024],
        [12, 0],
        [1024, 0],
        [12, 0],
      ],
      324,
      [
        [12, 21 + 1024],
        [12, 0],
        [1024, 21],
        [12, 1024],
      ],
      0,
    ]);
  });

  it('shares the last unkept block across consecutive stream searches without reusing it for a different block', () => {
    const source = new ByteSource(encode(`${'a endstream endobj b endstream endobj'.padEnd(BLOCK_BYTES, 'x')}c endstream endobj endstream`));
    // The first search reads the second block of 28 bytes backward, then the first block.
    expect([324, 323].map(cap => searches(source, [0, 19, BLOCK_BYTES, 19], new EndstreamIndex(source, 'charged', cap)))).toStrictEqual([
      [
        [2, 28 + 1024],
        [21, 0],
        [1026, 0],
        [21, 0],
      ],
      [
        [2, 28 + 1024],
        [21, 0],
        [1026, 28],
        [21, 1024],
      ],
    ]);
  });

  it('charges an unkept keyword block before reading its bytes again after another block is read', () => {
    const data = encode('a endstream endobj'.padEnd(BLOCK_BYTES, 'x'));
    const tail = encode('endstream');
    const source = new ByteSource([data, tail]);
    const index = new EndstreamIndex(source, 'charged', 0);
    // The first search reads the tail backward, then the first block, which displaces it.
    expect(searches(source, [0, BLOCK_BYTES], index)).toStrictEqual([
      [2, 9 + 1024],
      [1024, 9],
    ]);
    const search = (): number | undefined => index.search(0, processedBytesBudget(BLOCK_BYTES - 1));
    const reads = segmentReads([data, tail], () => {
      expect(search).toThrow(ResourceLimitError);
      expect(search).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
    });
    expect(reads).toStrictEqual([0, 0]);
  });

  it('keeps a page of block links at the byte bound and charges the unkept blocks again one byte below it', () => {
    const source = new ByteSource(encode(`${' '.repeat(2 * BLOCK_BYTES)}x`));
    const at = new EndstreamIndex(source, 'charged', 4416);
    const past = new EndstreamIndex(source, 'charged', 4415);
    expect([[10, 20].map(start => at.blankEnd(start, unlimited())), [10, 20].map(start => past.blankEnd(start, unlimited()))]).toStrictEqual([
      [
        { end: 2048, read: 2049 },
        { end: 2048, read: 0 },
      ],
      [
        { end: 2048, read: 2049 },
        { end: 2048, read: 2049 },
      ],
    ]);
  });

  it('keeps the endobj decision even when the white-space blocks did not fit', () => {
    const source = new ByteSource(encode(`a endstream${' '.repeat(2 * BLOCK_BYTES - 11)}endobj endstream`));
    const index = new EndstreamIndex(source, 'charged', 322);
    // The third block, of 16 bytes, read backward, the first block for keywords, and white space: 1 byte of the first block, the second block and 1 byte of the third.
    expect(searches(source, [0, 0], index)).toStrictEqual([
      [2, 16 + 1024 + 1 + 1024 + 1],
      [2, 0],
    ]);
  });

  it('resumes a refused keyword scan beyond the index bound', () => {
    const source = new ByteSource(encode(`${'x'.repeat(3 * BLOCK_BYTES)}endstream endobj`));
    const index = new EndstreamIndex(source, 'charged', 0);
    const first = processedBytesBudget(2048);
    const retry = processedBytesBudget(2048);
    expect(() => new EndstreamIndex(source, 'charged', 0).search(0, processedBytesBudget(2048))).toThrow(ResourceLimitError);
    expect(() => index.search(0, first)).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
    // The last block, of 16 bytes, read backward, then the first block, and the second is refused; the retry reads on from the second block to the third, and a later search reads the three blocks again, which none of them kept.
    expect([first.used, index.search(0, retry), retry.used, ...searches(source, [0], index)]).toStrictEqual([
      16 + 2 * BLOCK_BYTES,
      3072,
      2 * BLOCK_BYTES,
      [3072, 3072],
    ]);
  });

  it('starts at the requested offset when another keyword search was refused', () => {
    const source = new ByteSource(encode(`${'a endstream endobj'.padEnd(4 * BLOCK_BYTES, 'x')}endstream`));
    const index = new EndstreamIndex(source, 'charged', 0);
    expect(budgeted(index, [1024, 0], 2048)).toStrictEqual(['max-processed-bytes', 2]);
  });

  it('resumes the white-space scan after the second keyword beyond the index bound', () => {
    const source = new ByteSource(encode(`${'a endstream x'.padEnd(BLOCK_BYTES, 'x')}endstream${' '.repeat(3 * BLOCK_BYTES - 9)}endobj`));
    const index = new EndstreamIndex(source, 'charged', 0);
    // The backward read takes the first search and half the second, whose forward read is refused at the first block; the third reads the two keyword blocks and is refused in the white space after the second keyword, which the fourth and fifth read on.
    expect(budgeted(index, [0, 0, 0, 0, 0], 2048)).toStrictEqual([
      'max-processed-bytes',
      'max-processed-bytes',
      'max-processed-bytes',
      'max-processed-bytes',
      1024,
    ]);
  });

  it('resumes a refused white-space scan at its own offset beyond the index bound', () => {
    const source = new ByteSource(encode(`${' '.repeat(3 * BLOCK_BYTES)}x`));
    const index = new EndstreamIndex(source, 'charged', 0);
    const read = (offset: number, target = index): BlankReach => target.blankEnd(offset, processedBytesBudget(2048));
    expect(() => read(0, new EndstreamIndex(source, 'charged', 0))).toThrow(ResourceLimitError);
    expect(() => read(0)).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
    expect(read(0)).toStrictEqual({ end: 3072, read: 1025 });
    expect(() => read(0)).toThrow(ResourceLimitError);
    expect(() => read(1)).toThrow(ResourceLimitError);
    expect(read(1)).toStrictEqual({ end: 3072, read: 1025 });
  });

  it('keeps a refused comment read at the byte bound and charges it again one byte below it', () => {
    const source = new ByteSource(encode('endstream % note\nendobj'));
    const at = new EndstreamIndex(source, 'charged', 128);
    const past = new EndstreamIndex(source, 'charged', 127);
    for (const index of [at, past]) {
      const read = (): BlankReach => index.commentEnd(9, processedBytesBudget(2));
      expect(read).toThrow(ResourceLimitError);
      const fresh = new EndstreamIndex(source, 'charged', index === at ? 128 : 127);
      expect(() => fresh.commentEnd(9, processedBytesBudget(2))).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
    }
    expect([at, past].map(index => [index.commentEnd(9, unlimited()), index.commentEnd(9, unlimited())])).toStrictEqual([
      [
        { end: 17, read: 5 },
        { end: 17, read: 0 },
      ],
      [
        { end: 17, read: 8 },
        { end: 17, read: 8 },
      ],
    ]);
  });

  it('prefers the second of two keywords when endobj follows only it, and else takes the first', () => {
    // Keywords at 2, 15, 33 and 43, and endobj after the second only.
    const source = new ByteSource(encode('x endstream y\n endstream\n endobj endstream endstream'));
    expect(searches(source, [0, 3, 16, 33, 34, 43, 44]).map(([found]) => found)).toStrictEqual([15, 15, 33, 33, 43, 43, undefined]);
  });

  it('takes the first of two keywords that endobj both follow', () => {
    const source = new ByteSource(encode('endstream endobj\nendstream endobj'));
    expect(searches(source, [0, 1]).map(([found]) => found)).toStrictEqual([0, 17]);
  });

  it('reads each block from the one that holds the data to the deciding keyword, once', () => {
    // Three blocks: a keyword at 2 in the first, none in the second, and the last keyword at the start of the third, which is shorter; endobj follows both.
    const text = `a endstream endobj${'x'.repeat(2 * BLOCK_BYTES - 18)}endstream endobj${'x'.repeat(300)}`;
    const last = 2 * BLOCK_BYTES;
    const third = text.length - last;
    const source = new ByteSource(encode(text));
    // The search in the third block reads its own block; the search at 0 reads the first block; the search at 100 reads the second block on to the third, which is read; repeated, it reads nothing.
    expect(searches(source, [last, 0, 100, 100])).toStrictEqual([
      [last, third],
      [2, BLOCK_BYTES],
      [last, BLOCK_BYTES],
      [last, 0],
    ]);
  });

  it('finds a keyword that starts in the last bytes of a block, searched from before it, from it and from one byte past it', () => {
    // A keyword that ends with the first block, and one that starts at its last byte.
    const ending = BLOCK_BYTES - 9;
    const last = BLOCK_BYTES - 1;
    expect([
      searches(keywordsAt(ending), [0, ending, ending + 1]).map(([found]) => found),
      searches(keywordsAt(last), [0, last, last + 1]).map(([found]) => found),
    ]).toStrictEqual([
      [ending, ending, 2000],
      [last, last, 2000],
    ]);
  });

  it('finds the last keyword for data that starts at it, and fails one byte past it without a forward read', () => {
    // The last keyword at 12 is followed by two blocks of x, which an index that keeps nothing would charge again for a forward read.
    const source = new ByteSource(encode(`endstream x endstream${'x'.repeat(2 * BLOCK_BYTES)}`));
    expect(searches(source, [13, 12, 13], new EndstreamIndex(source, 'charged', 0))).toStrictEqual([
      [undefined, 21 + 2 * BLOCK_BYTES],
      [12, 0],
      [undefined, 0],
    ]);
  });

  it('reads no white space after the last keyword, which no second keyword follows', () => {
    // The only keyword is followed by 3,000 spaces: the backward read charges the three blocks once for keywords, and the search reads none of the spaces.
    expect(searches(new ByteSource(encode(`x endstream${' '.repeat(3000)}y`)), [0, 0])).toStrictEqual([
      [2, 3012],
      [2, 0],
    ]);
  });

  it('finds nothing in a source without the keyword, without a forward read', () => {
    expect(searches(new ByteSource(encode('endstrea endobj')), [0, 3])).toStrictEqual([
      [undefined, 15],
      [undefined, 0],
    ]);
  });

  it('reads a search at its charge and refuses it one byte below, keeping the blocks it read, so that retries with the same budget read on and succeed', () => {
    // Five blocks of x, then the only keyword at 5,121 in a sixth block of 17 bytes.
    const source = new ByteSource(encode(`${'x'.repeat(5 * BLOCK_BYTES)} endstream endobj`));
    const charge = 5 * BLOCK_BYTES + 17;
    expect(searches(source, [0])).toStrictEqual([[5121, charge]]);
    const refuse = (): number | undefined => new EndstreamIndex(source).search(0, processedBytesBudget(charge - 1));
    expect(refuse).toThrow(ResourceLimitError);
    expect(refuse).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
    // With 2,058 bytes, each search reads two blocks before the next is refused.
    expect(budgeted(new EndstreamIndex(source), [0, 0, 0], 2 * BLOCK_BYTES + 10)).toStrictEqual(['max-processed-bytes', 'max-processed-bytes', 5121]);
  });

  it('looks for endobj after the second keyword only when endobj does not follow the first', () => {
    // Endobj follows the first keyword, and the second only after 3,000 spaces, which the search need not read for white space; the backward read charges the 3,036 bytes once for keywords.
    const first = new ByteSource(encode(`a endstream endobj b endstream${' '.repeat(3000)}endobj`));
    const firstCharge = 3036;
    // Endobj follows only the second keyword, after 3,000 spaces: the 3,029 bytes for keywords, then 1 byte of the first block, the second block and 976 bytes of the third for white space.
    const second = new ByteSource(encode(`a endstream b endstream${' '.repeat(3000)}endobj`));
    const secondCharge = 3029 + 1 + BLOCK_BYTES + 976;
    expect([...searches(first, [0]), ...searches(second, [0])]).toStrictEqual([
      [2, firstCharge],
      [14, secondCharge],
    ]);
    expect([
      budgeted(new EndstreamIndex(first), [0], firstCharge),
      budgeted(new EndstreamIndex(first), [0], firstCharge - 1),
      budgeted(new EndstreamIndex(second), [0], secondCharge),
      budgeted(new EndstreamIndex(second), [0], secondCharge - 1),
    ]).toStrictEqual([[2], ['max-processed-bytes'], [14], ['max-processed-bytes']]);
  });

  it('reads white space no further than the budget charges, so that a refused search stops in the block it was refused on', () => {
    // The first block for keywords, then the spaces after the first keyword: 1 byte of the first block, nine blocks and 2 bytes of the last; then the nine blocks and 12 bytes after the first block for keywords.
    const charge = BLOCK_BYTES + (1 + 9 * BLOCK_BYTES + 2) + (9 * BLOCK_BYTES + 12);
    expect(searches(new ByteSource(blankRun()), [0])).toStrictEqual([[2, charge]]);
    expect([
      budgeted(new EndstreamIndex(new ByteSource(blankRun())), [0], charge),
      budgeted(new EndstreamIndex(new ByteSource(blankRun())), [0], charge - 1),
    ]).toStrictEqual([[2], ['max-processed-bytes']]);
    // The budget leaves 9 bytes for the second block after the last block of 12 bytes read backward, the first block and 1 byte of it for white space. With the segment of spaces detached, a search that read past the first 16 bytes of the second block would throw for the detached input rather than for the budget.
    const [head, run, tail] = blankRun();
    const index = new EndstreamIndex(new ByteSource([head, run, tail]));
    run.buffer.transfer();
    expect(budgeted(index, [0], 12 + BLOCK_BYTES + 10)).toStrictEqual(['max-processed-bytes']);
  });

  it('charges a read of white space it refuses one byte more than the budget had left, not the rest of the block', () => {
    // The last block of 12 bytes read backward, the first block for keywords and 1 byte of it for white space leave 9 bytes for the spaces of the second block.
    const meter = processedBytesBudget(12 + BLOCK_BYTES + 10);
    expect(() => new EndstreamIndex(new ByteSource(blankRun())).search(0, meter)).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
    expect(meter.used).toBe(12 + BLOCK_BYTES + 11);
  });

  it('charges the backward read to the last keyword once, so that a long end of the file after it is refused at the budget', () => {
    // The only keyword is followed by 5,000 bytes: the backward read reads the last block, of 913 bytes, and four more.
    const source = new ByteSource(encode(`endstream${'x'.repeat(5000)}`));
    const index = new EndstreamIndex(source);
    expect([budgeted(new EndstreamIndex(source), [0], 5008), budgeted(index, [0], 5009), searches(source, [0], index)]).toStrictEqual([
      ['max-processed-bytes'],
      [0],
      [[0, 0]],
    ]);
  });

  it('goes on with a refused backward read from the block it was refused at', () => {
    // Under 2,000 bytes the first search reads the last block, of 913 bytes, and the fourth, and is refused at the third; each later search reads one block and is refused at the next, until the fourth reads the first, which holds the keyword. An index that keeps nothing would start again from the last block each time and never reach it.
    const index = new EndstreamIndex(new ByteSource(encode(`endstream${'x'.repeat(5000)}`)), 'charged', 0);
    expect(budgeted(index, [0, 0, 0, 0], 2000)).toStrictEqual(['max-processed-bytes', 'max-processed-bytes', 'max-processed-bytes', 0]);
  });

  it('keeps the blocks a refused search read and charged, so that a retry is not charged for them again', () => {
    // Keywords at 2 and 3,013 in 3,022 bytes, the first followed by 3,000 spaces.
    const source = new ByteSource(encode(`a endstream${' '.repeat(3000)}b endstream`));
    const [found, fresh] = searches(source, [0]).flat();
    const index = new EndstreamIndex(source);
    expect(() => index.search(0, processedBytesBudget(974 + BLOCK_BYTES + 10))).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
    // A fresh search reads the three blocks for keywords, the last, of 974 bytes, backward, and the white space: 1 byte of the first block, the second block and 964 bytes of the third. The refused search read the last block backward, the first block for keywords and 1 byte of it for white space and was refused on the second block, so the retry reads all but those.
    const [again, retried] = searches(source, [0], index).flat();
    expect([found, fresh, again, retried]).toStrictEqual([2, 3022 + 1 + BLOCK_BYTES + 964, 2, 3022 + 1 + BLOCK_BYTES + 964 - 974 - BLOCK_BYTES - 1]);
  });

  it('reads a run of white space once however many reads start in it, and ends it where a read of the whole text does', () => {
    const text = `x${' '.repeat(5000)}y`;
    const index = new EndstreamIndex(new ByteSource(encode(text)));
    const reads = [4000, 100, 2500, 4900, 10].map(offset => index.blankEnd(offset, unlimited()));
    expect(reads.map(({ end }) => end)).toStrictEqual([5001, 5001, 5001, 5001, 5001]);
    expect(reads.reduce((sum, { read }) => sum + read, 0)).toBeLessThanOrEqual(text.length);
    expect([4000, 100, 2500, 4900, 10].map(offset => index.blankEnd(offset, unlimited()).read)).toStrictEqual([0, 0, 0, 0, 0]);
  });

  it('uses the same number of lookups when rereading a short or long indexed white-space run', () => {
    const short = indexedBlankReread(4096);
    const long = indexedBlankReread(16_384);
    expect([short.reach, long.reach, long.lookups]).toStrictEqual([{ end: 4096, read: 0 }, { end: 16_384, read: 0 }, short.lookups]);
  });

  it('reads white space and comments from an offset once, charging the bytes read the first time', () => {
    const index = new EndstreamIndex(new ByteSource(encode('endstream  % note\n  endobj')));
    expect([index.commentEnd(9, unlimited()), index.commentEnd(9, unlimited())]).toStrictEqual([
      { end: 20, read: 11 },
      { end: 20, read: 0 },
    ]);
  });

  it('reads white space and comments from an offset no further than the budget charges, at its charge and one byte below', () => {
    // Everything from the end of the keyword to endobj, which starts 7 bytes before the end.
    const read = BLOCK_BYTES + 16 + 4096 + 1 - 9;
    const reach = (budget: number, index = new EndstreamIndex(new ByteSource(commentRun()))): number | string => {
      try {
        return index.commentEnd(9, processedBytesBudget(budget)).read;
      } catch (error: unknown) {
        return error instanceof ResourceLimitError ? error.reason : 'other';
      }
    };
    expect([reach(read), reach(read - 1)]).toStrictEqual([read, 'max-processed-bytes']);
    // With the rest of the comment detached, a read that went past the 1,030 bytes the budget leaves and the byte after them would throw for the detached input rather than for the budget.
    const [head, rest, tail] = commentRun();
    const index = new EndstreamIndex(new ByteSource([head, rest, tail]));
    rest.buffer.transfer();
    expect(reach(BLOCK_BYTES + 6, index)).toBe('max-processed-bytes');
  });

  it('goes on from where a refused read of white space and comments stopped, inside the comment or not, charging and reading each byte once', () => {
    // The text of `commentRun` in segments of 64 bytes, each in a buffer of its own, so that the segments a read looks at can be counted.
    const whole = encode(`endstream${' '.repeat(BLOCK_BYTES - 9)}%${'c'.repeat(15 + 4096)}\nendobj`);
    const segments = Array.from({ length: Math.ceil(whole.length / 64) }, (_, index) => whole.slice(index * 64, (index + 1) * 64));
    const index = new EndstreamIndex(new ByteSource(segments));
    // Each read under a budget of 1,000 bytes: what it found or why it was refused, what it charged, and how many segments it looked at.
    const tries: Array<readonly [number | string, number, number]> = [];
    for (let attempt = 0; attempt < 10 && typeof tries.at(-1)?.[0] !== 'number'; attempt++) {
      const meter = processedBytesBudget(1000);
      let outcome: number | string = 'other';
      const looked = segmentReads(segments, () => {
        try {
          outcome = index.commentEnd(9, meter).end;
        } catch (error: unknown) {
          outcome = error instanceof ResourceLimitError ? error.reason : 'other';
        }
      }).filter(count => count > 0).length;
      tries.push([outcome, meter.used, looked]);
    }
    // Five refused reads of 1,001 bytes each, the first ending among the spaces and the others inside the comment, then 123 bytes to endobj at 5,137; 1,001 bytes span at most 17 segments of 64.
    expect(tries).toStrictEqual([...[16, 17, 17, 16, 17].map(looked => ['max-processed-bytes', 1001, looked]), [5137, 123, 3]]);
    expect(index.commentEnd(9, processedBytesBudget(0))).toStrictEqual({ end: 5137, read: 0 });
  });

  it('keeps how far a refused read of white space got when it reaches the end of the source, so that the next read ends there', () => {
    // Four spaces end the source; a budget of 3 bytes cannot charge them, and they and the end are read.
    const index = new EndstreamIndex(new ByteSource(encode('endstream    ')));
    const reach = (): BlankReach | string => {
      try {
        return index.commentEnd(9, processedBytesBudget(3));
      } catch (error: unknown) {
        return error instanceof ResourceLimitError ? error.reason : 'other';
      }
    };
    expect([reach(), reach()]).toStrictEqual(['max-processed-bytes', { end: 13, read: 0 }]);
  });

  it('reads keywords, runs of white space and comments without a charge when it is made to', () => {
    const source = new ByteSource(encode(`a endstream${' '.repeat(3000)}b endstream`));
    const index = new EndstreamIndex(source, 'uncharged');
    const meter = unlimited();
    expect([index.search(0, meter), meter.used, index.blankEnd(100, meter), index.commentEnd(11, meter)]).toStrictEqual([
      2,
      0,
      { end: 3011, read: 0 },
      { end: 3011, read: 0 },
    ]);
  });
});

// `length` blocks that each link to the next, then a block that holds keywords, with a count of the entries read.
const chain = (length: number) => {
  const links = Int32Array.from({ length: length + 1 }, (_, block) => (block < length ? block + 1 : -1));
  let reads = 0;
  const blocks = {
    get: (block: number): number => {
      reads++;
      return links[block] ?? 0;
    },
    set: (block: number, next: number): void => {
      links[block] = next;
    },
  };
  return { blocks, reads: () => reads };
};

// What following a chain of `length` links from 64 blocks spread along it finds once the chain has been followed from its start, and how many entries those follows read.
const followed = (length: number): readonly [ReadonlyArray<number>, number] => {
  const { blocks, reads } = chain(length);
  follow(blocks, 0);
  const before = reads();
  const found = Array.from({ length: 64 }, (_, index) => follow(blocks, Math.floor((index * length) / 64)));
  return [found, reads() - before];
};

describe('block links', () => {
  it('shortens the links it follows, so that following any part of the chain again reads as many entries however long the chain is', () => {
    const [shortFound, shortReads] = followed(2048);
    const [longFound, longReads] = followed(4096);
    expect([shortFound, longFound, longReads]).toStrictEqual([Array.from({ length: 64 }, () => 2048), Array.from({ length: 64 }, () => 4096), shortReads]);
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
        expect(starts.map(start => [index.blankEnd(start, unlimited()).end, index.commentEnd(start, unlimited()).end])).toStrictEqual(
          starts.map(start => [expectedBlankEnd(text, start, false), expectedBlankEnd(text, start, true)]),
        );
      }),
    );
  });

  it('reads white space and comments after a keyword, retried under any budgets, to where a read of the whole text ends, charging each byte once', () => {
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom(' ', '%', 'c', '\n', '\r', 'x'), { maxLength: 6 }),
        fc.boolean(),
        fc.array(fc.nat(4), { minLength: 1, maxLength: 4 }),
        fc.nat(),
        (tail, followed, budgets, cut) => {
          // The tail runs to the end of the source, or a byte follows it.
          const text = `endstream${tail.join('')}${followed ? 'y' : ''}`;
          const bytes = encode(text);
          const at = cut % (bytes.length + 1);
          const index = new EndstreamIndex(new ByteSource([bytes.subarray(0, at), bytes.subarray(at)]));
          const end = expectedBlankEnd(text, 9, true);
          // Each refused read charges at least a byte it has not charged before, so the reads end within as many tries as the tail has bytes, and together charge each byte of it once.
          let found: number | undefined;
          let charged = 0;
          for (let attempt = 0; found === undefined && attempt <= text.length; attempt++) {
            const meter = processedBytesBudget(budgets[attempt % budgets.length] ?? 0);
            try {
              found = index.commentEnd(9, meter).end;
            } catch (error: unknown) {
              if (!(error instanceof ResourceLimitError)) {
                throw error;
              }
            }
            charged += meter.used;
          }
          expect([found, charged]).toStrictEqual([end, end - 9]);
        },
      ),
    );
  });

  it('charges nothing for searches and reads of white space made again, in any order', () => {
    fc.assert(
      fc.property(input, ({ segments, starts }) => {
        const index = new EndstreamIndex(new ByteSource(segments));
        searches(index.source, starts, index);
        for (const start of starts) {
          index.blankEnd(start, unlimited());
          index.commentEnd(start, unlimited());
        }
        const again = [...starts].toReversed();
        expect([
          searches(index.source, again, index).map(([, charged]) => charged),
          again.map(start => index.blankEnd(start, unlimited()).read + index.commentEnd(start, unlimited()).read),
        ]).toStrictEqual([again.map(() => 0), again.map(() => 0)]);
      }),
    );
  });
});
