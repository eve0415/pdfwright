import { describe, expect, it } from 'vitest';

import { modelReadSetBytes, ReadSet, readSetBytes } from './readSet.ts';

const found = (size: number): [number, boolean, boolean] => {
  const set = new ReadSet();
  set.addAll(Array.from({ length: size }, (_, index) => 2 * (size - index)));
  const all = Array.from({ length: size }, (_, index) => set.has(2 * (index + 1))).every(Boolean);
  const none = Array.from({ length: size + 1 }, (_, index) => set.has(2 * index + 1)).some(Boolean);
  return [set.size, all, none];
};

describe('read sets', () => {
  it('holds each number added once, in any order, and no other', () => {
    const set = new ReadSet();
    set.addAll([30, 4, 30, 17]);
    set.addAll([4, 2]);
    expect([set.size, [0, 2, 3, 4, 5, 17, 18, 29, 30, 31].map(number => set.has(number))]).toStrictEqual([
      4,
      [false, true, false, true, false, true, false, false, true, false],
    ]);
  });

  it('finds every number of a set kept in an array and of one past 16 numbers, and none between them', () => {
    expect([found(16), found(17), found(40_003)]).toStrictEqual([
      [16, true, false],
      [17, true, false],
      [40_003, true, false],
    ]);
  });

  it('counts 104 bytes and 8 a number up to 16 numbers and 320 bytes and 4 a number past them, and a model counts only past 16', () => {
    expect([1, 3, 16, 17, 40_003].map(size => [readSetBytes(size), modelReadSetBytes(size)])).toStrictEqual([
      [112, 0],
      [128, 0],
      [232, 0],
      [388, 388],
      [160_332, 160_332],
    ]);
  });
});
