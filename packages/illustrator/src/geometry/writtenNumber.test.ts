import { InvalidArgumentError, formatNumber } from '@pdfwright/core';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { writtenNumber } from './writtenNumber.ts';

// The double `steps` places in the last binary digit away from `value`.
const nudged = (value: number, steps: number): number => {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  view.setBigInt64(0, view.getBigInt64(0) + BigInt(steps));
  return view.getFloat64(0);
};

describe('writtenNumber', () => {
  // Each value's shortest decimal ends in 5 one digit beyond the written ones, where rounding that decimal half to even and rounding the scaled double give different numbers.
  it.each([
    { value: 1.015, fractionDigits: 2, written: 1.02 },
    { value: 0.125, fractionDigits: 2, written: 0.12 },
    { value: 2.5, fractionDigits: 0, written: 2 },
    { value: -2.5, fractionDigits: 0, written: -2 },
    { value: 10.00000000005, fractionDigits: 10, written: 10 },
  ])('writes $value with $fractionDigits digits as the formatter does', ({ value, fractionDigits, written }) => {
    expect(writtenNumber(value, fractionDigits)).toBe(written);
  });

  it('writes a negative value that rounds to zero as 0, not -0', () => {
    expect(writtenNumber(-0.3, 0)).toBe(0);
    expect(writtenNumber(-0, 5)).toBe(0);
  });

  it('formats only a value near a midpoint', () => {
    const calls: Array<number> = [];
    const exact = (value: number, fractionDigits: number): number => {
      calls.push(value);
      return Number(formatNumber(value, fractionDigits));
    };
    expect([writtenNumber(10.123456789, 5, exact), writtenNumber(-41.37, 1, exact), writtenNumber(16_383.000000000002, 10, exact)]).toStrictEqual([
      10.12346, -41.4, 16_383,
    ]);
    expect(calls).toStrictEqual([]);
    expect(writtenNumber(0.125, 2, exact)).toBe(0.12);
    expect(calls).toStrictEqual([0.125]);
  });

  it('refuses through the formatter what the formatter refuses', () => {
    expect(() => writtenNumber(Number.NaN, 5)).toThrow(InvalidArgumentError);
    expect(() => writtenNumber(1, 11)).toThrow(InvalidArgumentError);
  });

  it('writes the number the formatter writes, at and near midpoints', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: -200_000_000_000_000, max: 200_000_000_000_000 }),
        fc.integer({ min: 0, max: 10 }),
        fc.integer({ min: -4, max: 4 }),
        (units, fractionDigits, steps) => {
          const value = nudged((units + 0.5) / Number(`1e${String(fractionDigits)}`), steps);
          expect(Object.is(writtenNumber(value, fractionDigits), Number(formatNumber(value, fractionDigits)))).toBe(true);
        },
      ),
    );
  });

  it('writes the number the formatter writes for any coordinate', () => {
    fc.assert(
      fc.property(fc.double({ min: -20_000, max: 20_000, noNaN: true }), fc.integer({ min: 0, max: 10 }), (value, fractionDigits) => {
        expect(Object.is(writtenNumber(value, fractionDigits), Number(formatNumber(value, fractionDigits)))).toBe(true);
      }),
    );
  });
});
