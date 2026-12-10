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
    const before = [set.membership, held(set, [0, 2, 3, 4, 5, 6, 7, 8, 16, 17, 18, 29, 30, 31, 32])];
    set.add(6);
    expect([before, [set.membership, held(set, [2, 3, 6, 8])]]).toStrictEqual([
      [
        [3, 5, 7, 7, 17, 17, 30, 31],
        [3, 4, 5, 7, 17, 30, 31],
      ],
      [
        [3, 7, 17, 17, 30, 31],
        [3, 6],
      ],
    ]);
  });

  it('keeps 16 ranges, and joins the two neighbouring ranges with the smallest gap when a 17th is added, the lowest pair when gaps are equal', () => {
    const tens = Array.from({ length: 16 }, (_, index) => 10 * index);
    const sixteen = setOf(tens);
    const atLimit = [sixteen.membership, held(sixteen, [5, 145, 150])];
    sixteen.add(156);
    const equalGaps = setOf([...tens, 160]);
    expect([
      atLimit,
      [sixteen.membership, held(sixteen, [5, 145, 150, 153, 156, 157])],
      [equalGaps.membership, held(equalGaps, [0, 5, 10, 15, 155, 160])],
    ]).toStrictEqual([
      [tens.flatMap(number => [number, number]), [150]],
      [
        [...tens.slice(0, 15).flatMap(number => [number, number]), 150, 156],
        [150, 153, 156],
      ],
      [
        [0, 10, ...tens.slice(2).flatMap(number => [number, number]), 160, 160],
        [0, 5, 10, 160],
      ],
    ]);
  });

  it('holds a number past MAX_OBJECT_NUMBER up to Number.MAX_SAFE_INTEGER, which an added object can take, leaves out one past that or below 0, and holds every number once it holds everything', () => {
    const outside = setOf([Number.MAX_SAFE_INTEGER + 1, -1, MAX_OBJECT_NUMBER + 1, Number.MAX_SAFE_INTEGER]);
    const everything = setOf([4]);
    everything.everything();
    everything.add(9);
    const numbers = [-1, 0, 9, MAX_OBJECT_NUMBER, MAX_OBJECT_NUMBER + 1, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1];
    expect([
      [outside.membership, held(outside, numbers)],
      [everything.membership, held(everything, numbers)],
    ]).toStrictEqual([
      [
        [MAX_OBJECT_NUMBER + 1, MAX_OBJECT_NUMBER + 1, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER],
        [MAX_OBJECT_NUMBER + 1, Number.MAX_SAFE_INTEGER],
      ],
      [
        [0, Number.MAX_SAFE_INTEGER],
        [0, 9, MAX_OBJECT_NUMBER, MAX_OBJECT_NUMBER + 1, Number.MAX_SAFE_INTEGER],
      ],
    ]);
  });
});
