import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { vectorLength } from './vectorLength.ts';

describe('vectorLength', () => {
  it.each([
    ['a right triangle', 3, -4, 5],
    ['a zero vector', 0, -0, 0],
    ['one coordinate', 0, -7.25, 7.25],
    ['squares that overflow', 3 * 2 ** 600, 4 * 2 ** 600, 5 * 2 ** 600],
    ['squares that underflow', 3 * 2 ** -600, 4 * 2 ** -600, 5 * 2 ** -600],
    ['the least coordinates', Number.MIN_VALUE, 0, Number.MIN_VALUE],
    ['a length past the largest number', Number.MAX_VALUE, Number.MAX_VALUE, Infinity],
    ['an infinite coordinate', -Infinity, 1, Infinity],
    ['a coordinate that is not a number', Number.NaN, 1, Number.NaN],
  ])('gives the length of %s', (_, x, y, expected) => {
    expect(vectorLength(x, y)).toBe(expected);
  });

  describe('properties', () => {
    it('is the rounded square root of the rounded sum of squares for coordinates of ordinary size', async () => {
      const coordinate = fc.double({ min: -1e6, max: 1e6, noNaN: true }).filter(value => Math.abs(value) > 1e-6);
      await fc.assert(
        fc.property(coordinate, coordinate, (x, y) => {
          expect(vectorLength(x, y)).toBe(Math.sqrt(x * x + y * y));
        }),
      );
    });

    it('scales with a power of two past the range of a square', async () => {
      const coordinate = fc.integer({ min: 1, max: 1_000_000 });
      await fc.assert(
        fc.property(coordinate, coordinate, (x, y) => {
          const largest = Math.max(x, y);
          const scaled = largest * Math.sqrt((x / largest) * (x / largest) + (y / largest) * (y / largest));
          expect([vectorLength(x * 2 ** 600, y * 2 ** 600), vectorLength(x * 2 ** -600, y * 2 ** -600)]).toStrictEqual([scaled * 2 ** 600, scaled * 2 ** -600]);
        }),
      );
    });
  });
});
