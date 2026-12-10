import { describe, expect, it } from 'vitest';

import { compareBytes, sameBytes } from './compareBytes.ts';

describe('sameBytes', () => {
  it('finds arrays the same only when every byte and the length agree', () => {
    const bytes = Uint8Array.of(1, 2, 3);
    expect([
      sameBytes(bytes, Uint8Array.of(1, 2, 3)),
      sameBytes(new Uint8Array(), new Uint8Array()),
      sameBytes(bytes, Uint8Array.of(1, 2, 4)),
      sameBytes(Uint8Array.of(1, 2), bytes),
      sameBytes(bytes, Uint8Array.of(1, 2)),
    ]).toStrictEqual([true, true, false, false, false]);
  });
});

describe('compareBytes', () => {
  it('orders by the first differing byte before length, and a prefix before the arrays it starts', () => {
    const sorted = [Uint8Array.of(2), Uint8Array.of(1, 0), new Uint8Array(), Uint8Array.of(1)].toSorted(compareBytes);
    expect(sorted.map(bytes => [...bytes])).toStrictEqual([[], [1], [1, 0], [2]]);
  });

  it('gives a negative number when the left array comes first, a positive one when the right does, and 0 for the same bytes', () => {
    expect([
      Math.sign(compareBytes(Uint8Array.of(1, 0), Uint8Array.of(2))),
      Math.sign(compareBytes(Uint8Array.of(2), Uint8Array.of(1, 0))),
      Math.sign(compareBytes(Uint8Array.of(1), Uint8Array.of(1, 0))),
      Math.sign(compareBytes(Uint8Array.of(1, 0), Uint8Array.of(1))),
      compareBytes(Uint8Array.of(1, 0), Uint8Array.of(1, 0)),
    ]).toStrictEqual([-1, 1, -1, 1, 0]);
  });
});
