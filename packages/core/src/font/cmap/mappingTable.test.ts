import type { CMapCode } from './mappingTable.ts';

import fc from 'fast-check';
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

describe('mapping tables', () => {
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

  it.each([128, 1024, 8192])('bounds each lookup with a covering range and %i narrow ranges', count => {
    const wide = range('wide', 0, 4 * count, 2);
    const narrow = Array.from({ length: count }, (_, index) => range(String(index), 3 * index + 1, 3 * index + 2, 2));
    const find = lookupOf([wide, ...narrow]);
    // The binary search for the last range starting at or before the code, the ranges of its block of 8, the tree's two paths to the start cutoff and to the winner, and the 8 ranges of the winner's block.
    const maxSteps = 2 * 8 + 4 * Math.ceil(Math.log2(count + 1)) + 1;
    for (let index = 0; index <= count; index += count / 16) {
      const work = { steps: 0 };
      expect(find({ length: 2, value: 3 * index }, work)).toBe(wide);
      expect(work.steps).toBeGreaterThan(0);
      expect(work.steps).toBeLessThanOrEqual(maxSteps);
    }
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

  it('finds what a linear scan finds', () => {
    fc.assert(
      fc.property(mappings, everyCode, (items, codes) => {
        const find = lookupOf(items);
        expect(codes.map(code => find(code)?.id)).toStrictEqual(codes.map(code => reference(items, code)));
      }),
    );
  });
});
