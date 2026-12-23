import type { CMapCode } from './mappingTable.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { MappingTable } from './mappingTable.ts';

interface Tagged {
  readonly id: string;
  readonly length: number;
  readonly low: number;
  readonly high: number;
}

const range = (id: string, low: number, high: number, length = 1): Tagged => ({ id, length, low, high });

// A lookup over `mappings` that gives the mapping found, through the order the table stores them in.
const lookupOf = (mappings: ReadonlyArray<Tagged>): ((code: CMapCode, work?: { steps: number }) => Tagged | undefined) => {
  const { table, order } = MappingTable.build({
    lengths: mappings.map(mapping => mapping.length),
    lows: mappings.map(mapping => mapping.low),
    highs: mappings.map(mapping => mapping.high),
  });
  return (code, work) => {
    const position = table.find(code, work);
    return position < 0 ? undefined : mappings[order[position] ?? -1];
  };
};

// Ranges `[low, high]` named by index, in the order given, overlapping so that the lookup searches the tree over blocks of 8.
const blocked = (bounds: ReadonlyArray<ReadonlyArray<number>>): Array<Tagged> => bounds.map(([low = 0, high = 0], index) => range(String(index), low, high));
const steps = (from: number, to: number, end: (low: number) => number): Array<readonly [number, number]> =>
  Array.from({ length: to - from + 1 }, (_, index) => [from + index, end(from + index)] as const);

// A binary search of the singles, a binary search for the last low bound, two scans of at most eight ranges, and at most one sibling per level on the ascent and one child per level on the descent.
const overlappingBound = (singles: number, ranges: number): number =>
  Math.ceil(Math.log2(singles + 1)) + Math.ceil(Math.log2(ranges + 1)) + 2 * 8 + 2 * Math.ceil(Math.log2(Math.ceil(ranges / 8)));

describe('mapping tables', () => {
  it('shares the table and order of builds with no entries', () => {
    expect(MappingTable.build({ lengths: [], lows: [], highs: [] })).toBe(MappingTable.build({ lengths: [], lows: [], highs: [] }));
  });

  it.each([
    { label: 'a later range ends before the code', ranges: [range('wide', 0, 100), range('inner', 10, 20)], found: 'wide' },
    { label: 'a later range holds the code', ranges: [range('wide', 0, 100), range('inner', 40, 60)], found: 'inner' },
    { label: 'the ranges are given highest first', ranges: [range('inner', 40, 60), range('wide', 0, 100)], found: 'inner' },
    { label: 'no range holds the code', ranges: [range('low', 0, 10), range('high', 60, 100)], found: undefined },
    { label: 'only a range of another length holds the code', ranges: [range('two-byte', 0, 100, 2)], found: undefined },
  ])('finds code 50 when $label', ({ ranges, found }) => {
    expect(lookupOf(ranges)({ value: 50, length: 1 })?.id).toBe(found);
  });

  it('prefers the last single-code mapping of a code to any range that holds it', () => {
    const find = lookupOf([range('first', 50, 50), range('range', 0, 100), range('second', 50, 50)]);
    expect([find({ value: 50, length: 1 })?.id, find({ value: 51, length: 1 })?.id]).toStrictEqual(['second', 'range']);
  });

  it('gives a range repeated with the same bounds to its last definition, and keeps an earlier one with the same low bound that reaches further', () => {
    const find = lookupOf([range('first', 10, 30), range('longer', 10, 40), range('repeat', 10, 30), range('other', 50, 60)]);
    expect([10, 30, 31, 40, 55].map(value => find({ value, length: 1 })?.id)).toStrictEqual(['repeat', 'repeat', 'longer', 'longer', 'other']);
  });

  it('stores no position for a single-code mapping or a range that a later one replaces', () => {
    const { table } = MappingTable.build({ lengths: [1, 1, 1, 1, 1], lows: [5, 10, 5, 10, 10], highs: [5, 20, 5, 20, 30] });
    expect(table.size).toBe(3);
  });

  it.each([
    { length: 1, highest: 0xff },
    { length: 2, highest: 0xff_ff },
    { length: 3, highest: 0xff_ff_ff },
    { length: 4, highest: 0xff_ff_ff_ff },
  ])('keeps the highest $length-byte code, as a single-code mapping and as range bounds, and gives each position its low bound', ({ length, highest }) => {
    const mappings = [range('single', highest, highest, length), range('top', highest - 3, highest, length), range('under', highest - 9, highest - 2, length)];
    const { table, order } = MappingTable.build({
      lengths: mappings.map(mapping => mapping.length),
      lows: mappings.map(mapping => mapping.low),
      highs: mappings.map(mapping => mapping.high),
    });
    const find = lookupOf(mappings);
    expect([
      [highest, highest - 1, highest - 2, highest - 4, highest - 10].map(value => find({ value, length })?.id),
      Array.from(order, (entry, position) => [mappings[entry]?.id, table.low(position)]),
    ]).toStrictEqual([
      ['single', 'top', 'top', 'under', undefined],
      [
        ['single', highest],
        ['under', highest - 9],
        ['top', highest - 3],
      ],
    ]);
  });

  it.each([
    { label: 'one byte', below: 0xff, at: 0x1_00 },
    { label: 'two bytes', below: 0xff_ff, at: 0x1_00_00 },
    { label: 'four bytes', below: 0xff_ff_ff_ff, at: 0x1_00_00_00_00 },
  ])('keeps a value one past what $label hold whole, as a single-code mapping and as range bounds', ({ below, at }) => {
    const singles = lookupOf([range('below', below, below, 2), range('at', at, at, 2)]);
    const ranges = lookupOf([range('low', 0, 1, 2), range('below', below - 1, below, 2), range('at', at, at + 1, 2)]);
    expect([0, below, at].flatMap(value => [singles({ value, length: 2 })?.id, ranges({ value, length: 2 })?.id])).toStrictEqual([
      undefined,
      'low',
      'below',
      'below',
      'at',
      'at',
    ]);
  });

  it.each([
    {
      label: 'the winner shares a block with ranges that end before the code',
      bounds: [[0, 1], [1, 100], ...steps(2, 7, low => low + 1), [10, 11]],
      found: '1',
    },
    { label: 'the winner opens the second block', bounds: [...steps(0, 7, low => low + 1), [10, 100], ...steps(11, 17, low => low + 1), [20, 21]], found: '8' },
    {
      label: 'the winner ends the first block, before the block of the last range starting at or before the code',
      bounds: [...steps(0, 6, low => low + 1), [7, 100], [10, 11]],
      found: '7',
    },
    { label: 'the winner ends exactly at the code', bounds: [...steps(0, 6, low => low + 1), [7, 50], [10, 11]], found: '7' },
    {
      label: 'an earlier block holds a range with a lower low bound that holds the code too',
      bounds: [[0, 100], ...steps(1, 7, low => low + 1), [10, 100], ...steps(11, 17, low => low + 1), [20, 21]],
      found: '8',
    },
  ])('finds code 50 in overlapping ranges over several blocks when $label', ({ bounds, found }) => {
    expect(lookupOf(blocked(bounds))({ value: 50, length: 1 })?.id).toBe(found);
  });

  it.each([128, 1024, 8192])('bounds each lookup in %i sorted disjoint ranges', count => {
    const ranges = Array.from({ length: count }, (_, index) => range(String(index), 3 * index + 1, 3 * index + 2, 2));
    const find = lookupOf(ranges);
    const maxSteps = Math.ceil(Math.log2(count + 1));
    for (let index = 0; index < count; index += count / 16) {
      const hit = { steps: 0 };
      const miss = { steps: 0 };
      expect(find({ length: 2, value: 3 * index + 2 }, hit)).toBe(ranges[index]);
      expect(find({ length: 2, value: 3 * index }, miss)).toBeUndefined();
      expect(hit.steps).toBeGreaterThan(0);
      expect(hit.steps).toBeLessThanOrEqual(maxSteps);
      expect(miss.steps).toBeGreaterThan(0);
      expect(miss.steps).toBeLessThanOrEqual(maxSteps);
    }
  });

  it.each([128, 1024, 8192, 65_535, 65_536, 65_537])('bounds each lookup across %i overlapping ranges', count => {
    const wide = range('wide', 0, 4 * count, 2);
    const narrow = Array.from({ length: count - 1 }, (_, index) => range(String(index), 3 * index + 1, 3 * index + 2, 2));
    const find = lookupOf([wide, ...narrow]);
    const maxSteps = overlappingBound(0, count);
    let most = 0;
    let wrong = 0;
    for (let index = 0; index <= count; index++) {
      const work = { steps: 0 };
      if (find({ length: 2, value: 3 * index }, work) !== wide) {
        wrong++;
      }
      most = Math.max(most, work.steps);
    }
    expect(wrong).toBe(0);
    expect(most).toBeGreaterThan(0);
    expect(most).toBeLessThanOrEqual(maxSteps);
  });

  it.each([
    { singles: 65_535, ranges: 65_535, singleSteps: 16, rangeSteps: 56 },
    { singles: 65_536, ranges: 65_535, singleSteps: 17, rangeSteps: 56 },
    { singles: 65_535, ranges: 65_536, singleSteps: 16, rangeSteps: 57 },
    { singles: 65_535, ranges: 65_537, singleSteps: 16, rangeSteps: 57 },
  ])('bounds a lookup among $singles singles and $ranges overlapping ranges', ({ singles, ranges, singleSteps, rangeSteps }) => {
    const wide = range('wide', 0, 4 * ranges, 3);
    const find = lookupOf([
      wide,
      ...Array.from({ length: ranges - 1 }, (_, index) => range(String(index), 3 * index + 1, 3 * index + 2, 3)),
      ...Array.from({ length: singles }, (_, index) => range('single', 4 * ranges + 1 + index, 4 * ranges + 1 + index, 3)),
    ]);
    const maxSteps = overlappingBound(singles, ranges);
    let most = 0;
    let wrong = 0;
    for (let index = 0; index <= ranges; index++) {
      const work = { steps: 0 };
      if (find({ length: 3, value: 3 * index }, work) !== wide) {
        wrong++;
      }
      most = Math.max(most, work.steps);
    }
    expect([wrong, most]).toStrictEqual([0, singleSteps + rangeSteps]);
    expect(most).toBeLessThanOrEqual(maxSteps);
  });

  it('counts the comparisons of successful and unsuccessful single-code lookups', () => {
    const find = lookupOf([range('first', 1, 1), range('second', 2, 2), range('third', 3, 3)]);
    const hit = { steps: 0 };
    const miss = { steps: 0 };
    expect([find({ length: 1, value: 1 }, hit)?.id, hit.steps, find({ length: 1, value: 4 }, miss), miss.steps]).toStrictEqual(['first', 2, undefined, 2]);
  });

  it('counts the probes of earlier subtrees and takes the nearest range whose end equals the code', () => {
    const ranges = Array.from({ length: 40 }, (_, index) => {
      const low = index === 0 ? 0 : 3 * (index - 1) + 1;
      return range(String(index), low, index === 0 || index === 16 ? 117 : low + 1, 2);
    });
    const find = lookupOf(ranges);
    expect(
      [0, 117, 120].map(value => {
        const work = { steps: 0 };
        return [find({ length: 2, value }, work)?.id, work.steps];
      }),
    ).toStrictEqual([
      ['0', 7],
      ['16', 24],
      [undefined, 14],
    ]);
  });

  it('does not alias a length-two lookup outside 32 bits to a three-byte code', () => {
    const find = lookupOf([range('two', 5, 5, 2), range('three', 5, 5, 3)]);
    expect(
      [
        { length: 2, value: 5 },
        { length: 3, value: 5 },
        { length: 2, value: 0x1_00_00_00_05 },
      ].map(code => find(code)?.id),
    ).toStrictEqual(['two', 'three', undefined]);
  });
});

// The mapping a linear scan finds: the last single-code mapping with the code's length and value, else the range of that length holding the code with the highest low bound, the last defined of those that share it.
const reference = (mappings: ReadonlyArray<Tagged>, code: CMapCode): string | undefined => {
  const single = mappings.findLast(mapping => mapping.low === mapping.high && mapping.length === code.length && mapping.low === code.value);
  if (single !== undefined) {
    return single.id;
  }
  const holding = mappings.filter(
    mapping => mapping.low !== mapping.high && mapping.length === code.length && mapping.low <= code.value && code.value <= mapping.high,
  );
  return holding.reduce<Tagged | undefined>((best, mapping) => (best === undefined || mapping.low >= best.low ? mapping : best), undefined)?.id;
};

describe('properties', () => {
  const length = fc.integer({ min: 1, max: 4 });
  const value = fc.integer({ min: 0, max: 48 });
  const single = fc.record({ length, low: value }).map(({ length: size, low }) => ({ length: size, low, high: low }));
  const spanning = fc
    .record({ length, low: value, span: fc.integer({ min: 1, max: 32 }) })
    .map(({ length: size, low, span }) => ({ length: size, low, high: low + span }));
  // Up to 60 ranges over 49 low bounds, so ranges often share a low bound, and some share both bounds, and the blocks of the tree that finds overlapping ranges fill.
  const mappings = fc
    .tuple(fc.array(single, { maxLength: 12 }), fc.array(spanning, { maxLength: 60 }))
    .chain(([singles, ranges]) => fc.shuffledSubarray([...singles, ...ranges], { minLength: singles.length + ranges.length }))
    .map(items => items.map((item, index): Tagged => ({ ...item, id: String(index) })));

  // Every code of every length from 0 to 84, past the highest range end of 80, so each set of mappings is checked at every code that could tell two lookups apart.
  const everyCode = fc.constant([1, 2, 3, 4].flatMap(size => Array.from({ length: 85 }, (_, code): CMapCode => ({ length: size, value: code }))));

  it('finds what a linear scan finds', async () => {
    await fc.assert(
      fc.property(mappings, everyCode, (items, codes) => {
        const find = lookupOf(items);
        expect(codes.map(code => find(code)?.id)).toStrictEqual(codes.map(code => reference(items, code)));
      }),
    );
  });
});
