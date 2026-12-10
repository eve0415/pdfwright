import { describe, expect, it } from 'vitest';

import { MAX_OBJECT_NUMBER } from '../xref/xrefSection.ts';

import { ReadSet } from './readSet.ts';

const setOf = (numbers: Iterable<number>): ReadSet => {
  const set = new ReadSet();
  for (const number of numbers) {
    set.add(number);
  }
  return set;
};

// Which of `numbers` the set holds.
const held = (set: ReadSet, numbers: ReadonlyArray<number>): Array<number> => numbers.filter(number => set.has(number));

describe('read sets', () => {
  it('holds each number added, in any order, and no other, extending a range by a number next to it and joining two ranges a number fills the gap between', () => {
    const set = setOf([30, 4, 30, 17, 5, 3, 31, 7]);
    const before = [set.ranges, held(set, [0, 2, 3, 4, 5, 6, 7, 8, 16, 17, 18, 29, 30, 31, 32])];
    set.add(6);
    expect([before, [set.ranges, held(set, [2, 3, 6, 8])]]).toStrictEqual([
      [4, [3, 4, 5, 7, 17, 30, 31]],
      [3, [3, 6]],
    ]);
  });

  it('keeps 16 ranges, and joins the two neighbouring ranges with the smallest gap when a 17th is added, the lowest pair when gaps are equal', () => {
    const sixteen = setOf(Array.from({ length: 16 }, (_, index) => 10 * index));
    const atLimit = [sixteen.ranges, held(sixteen, [5, 145, 150])];
    sixteen.add(156);
    const equalGaps = setOf(Array.from({ length: 17 }, (_, index) => 10 * index));
    expect([
      atLimit,
      [sixteen.ranges, held(sixteen, [5, 145, 150, 153, 156, 157])],
      [equalGaps.ranges, held(equalGaps, [0, 5, 10, 15, 155, 160])],
    ]).toStrictEqual([
      [16, [150]],
      [16, [150, 153, 156]],
      [16, [0, 5, 10, 160]],
    ]);
  });

  it('leaves out a number past MAX_OBJECT_NUMBER or below 0, and holds every number once it holds everything', () => {
    const outside = setOf([MAX_OBJECT_NUMBER + 1, -1, MAX_OBJECT_NUMBER]);
    const everything = setOf([4]);
    everything.everything();
    everything.add(9);
    expect([
      [outside.ranges, held(outside, [-1, MAX_OBJECT_NUMBER, MAX_OBJECT_NUMBER + 1])],
      [everything.ranges, held(everything, [-1, 0, 9, 1000, MAX_OBJECT_NUMBER, MAX_OBJECT_NUMBER + 1])],
    ]).toStrictEqual([
      [1, [MAX_OBJECT_NUMBER]],
      [1, [0, 9, 1000, MAX_OBJECT_NUMBER]],
    ]);
  });
});
