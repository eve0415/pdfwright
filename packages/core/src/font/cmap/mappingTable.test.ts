import type { CMapCode } from './mappingTable.ts';
import type { CodeRange } from './parseCMap.ts';

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { MappingTable } from './mappingTable.ts';

type Tagged = CodeRange & { readonly id: string };

const range = (id: string, low: number, high: number, length = 1): Tagged => ({ id, length, low, high });

describe('mapping tables', () => {
  it.each([
    { label: 'a later range ends before the code', ranges: [range('wide', 0, 100), range('inner', 10, 20)], found: 'wide' },
    { label: 'a later range holds the code', ranges: [range('wide', 0, 100), range('inner', 40, 60)], found: 'inner' },
    { label: 'the ranges are given highest first', ranges: [range('inner', 40, 60), range('wide', 0, 100)], found: 'inner' },
    { label: 'no range holds the code', ranges: [range('low', 0, 10), range('high', 60, 100)], found: undefined },
    { label: 'only a range of another length holds the code', ranges: [range('two-byte', 0, 100, 2)], found: undefined },
  ])('finds code 50 when $label', ({ ranges, found }) => {
    expect(new MappingTable(ranges).find({ value: 50, length: 1 })?.id).toBe(found);
  });

  it('prefers the last single-code mapping of a code to any range that holds it', () => {
    const table = new MappingTable([range('first', 50, 50), range('range', 0, 100), range('second', 50, 50)]);
    expect([table.find({ value: 50, length: 1 })?.id, table.find({ value: 51, length: 1 })?.id]).toStrictEqual(['second', 'range']);
  });

  it.each([128, 1024, 8192])('bounds each lookup in %i sorted disjoint ranges', count => {
    const ranges = Array.from({ length: count }, (_, index) => range(String(index), 3 * index + 1, 3 * index + 2, 2));
    const table = new MappingTable(ranges);
    const maxSteps = 4 * Math.ceil(Math.log2(count)) + 1;
    for (let index = 0; index < count; index += count / 16) {
      const hit = { steps: 0 };
      const miss = { steps: 0 };
      expect(table.find({ length: 2, value: 3 * index + 2 }, hit)).toBe(ranges[index]);
      expect(table.find({ length: 2, value: 3 * index }, miss)).toBeUndefined();
      expect(hit.steps).toBeGreaterThan(0);
      expect(hit.steps).toBeLessThanOrEqual(maxSteps);
      expect(miss.steps).toBeGreaterThan(0);
      expect(miss.steps).toBeLessThanOrEqual(maxSteps);
    }
  });

  it.each([128, 1024, 8192])('bounds each lookup with a covering range and %i narrow ranges', count => {
    const wide = range('wide', 0, 4 * count, 2);
    const narrow = Array.from({ length: count }, (_, index) => range(String(index), 3 * index + 1, 3 * index + 2, 2));
    const table = new MappingTable([wide, ...narrow]);
    // At each depth the search can visit both children on the path to the start cutoff and on the path to the winner.
    const maxSteps = 4 * Math.ceil(Math.log2(count + 1)) + 1;
    for (let index = 0; index <= count; index += count / 16) {
      const work = { steps: 0 };
      expect(table.find({ length: 2, value: 3 * index }, work)).toBe(wide);
      expect(work.steps).toBeGreaterThan(0);
      expect(work.steps).toBeLessThanOrEqual(maxSteps);
    }
  });
});

// The mapping a linear scan finds: the last single-code mapping with the code's length and value, else the range of that length holding the code with the highest low bound.
const reference = (mappings: ReadonlyArray<Tagged>, code: CMapCode): string | undefined => {
  const single = mappings.findLast(mapping => mapping.low === mapping.high && mapping.length === code.length && mapping.low === code.value);
  if (single !== undefined) {
    return single.id;
  }
  const holding = mappings.filter(
    mapping => mapping.low !== mapping.high && mapping.length === code.length && mapping.low <= code.value && code.value <= mapping.high,
  );
  return holding.toSorted((left, right) => right.low - left.low)[0]?.id;
};

describe('properties', () => {
  const length = fc.integer({ min: 1, max: 4 });
  const value = fc.integer({ min: 0, max: 48 });
  const single = fc.record({ length, low: value }).map(({ length: size, low }) => ({ length: size, low, high: low }));
  const spanning = fc
    .record({ length, low: value, span: fc.integer({ min: 1, max: 32 }) })
    .map(({ length: size, low, span }) => ({ length: size, low, high: low + span }));
  // Ranges of one length have distinct low bounds, because the order of ranges that share one is not part of the contract.
  const mappings = fc
    .tuple(
      fc.array(single, { maxLength: 12 }),
      fc.uniqueArray(spanning, { maxLength: 12, selector: mapping => `${String(mapping.length)}:${String(mapping.low)}` }),
    )
    .chain(([singles, ranges]) => fc.shuffledSubarray([...singles, ...ranges], { minLength: singles.length + ranges.length }))
    .map(items => items.map((item, index): Tagged => ({ ...item, id: String(index) })));

  // Every code of every length from 0 to 84, past the highest range end of 80, so each set of mappings is checked at every code that could tell two lookups apart.
  const everyCode = fc.constant([1, 2, 3, 4].flatMap(size => Array.from({ length: 85 }, (_, value): CMapCode => ({ length: size, value }))));

  it('finds what a linear scan finds', () => {
    fc.assert(
      fc.property(mappings, everyCode, (items, codes) => {
        const table = new MappingTable(items);
        expect(codes.map(code => table.find(code)?.id)).toStrictEqual(codes.map(code => reference(items, code)));
      }),
    );
  });
});
