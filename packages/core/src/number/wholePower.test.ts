import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { wholePower } from './wholePower.ts';

describe('wholePower', () => {
  it.each([
    [7, 0, 1],
    [7, 1, 7],
    [3, 4, 81],
    [0, 0, 1],
    [0, 2, 0],
    [2, 52, 4_503_599_627_370_496],
  ])('raises %i to %i', (base, exponent, expected) => {
    expect(wholePower(base, exponent)).toBe(expected);
  });

  describe('properties', () => {
    // Six factors of at most 300 stay within the safe integers.
    it('gives the integer power', async () => {
      await fc.assert(
        fc.property(fc.integer({ min: 0, max: 300 }), fc.integer({ min: 0, max: 6 }), (base, exponent) => {
          expect(wholePower(base, exponent)).toBe(Number(BigInt(base) ** BigInt(exponent)));
        }),
      );
    });
  });
});
