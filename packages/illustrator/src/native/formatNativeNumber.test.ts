import type { Length } from '@pdfwright/core';

import { InvalidArgumentError, formatLength, formatNumber, mm, pt } from '@pdfwright/core';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { formatNativeNumber } from './formatNativeNumber.ts';

const length = (numerator: bigint, denominator: bigint): Length => ({ numerator, denominator });

describe('native number formatting', () => {
  it('rounds numbers and exact lengths with core formatting', () => {
    expect(formatNativeNumber(-0)).toBe('0');
    expect(formatNativeNumber(99_999.99999999999)).toBe('100000');
    expect(formatNativeNumber(1e-12)).toBe('0');
    expect(formatNativeNumber(mm(100))).toBe('283.4645669291');
    expect(formatNativeNumber(pt(0.5))).toBe('0.5');
  });

  it.each([
    ['the largest accepted number', 999_999_999_999_999, '999999999999999'],
    ['the most negative accepted number', -999_999_999_999_999, '-999999999999999'],
    ['a number with a 12-digit integer part', 123_456_789_012.1234, '123456789012.123'],
    ['the largest accepted length', length(10n ** 15n - 1n, 1n), '999999999999999'],
    ['a length with a 12-digit integer part', length(123_456_789_012_123_456n, 1_000_000n), '123456789012.123'],
    ['a negative length', mm(-100), '-283.4645669291'],
  ] as const)('keeps 15 significant digits for %s', (_name, value, expected) => {
    expect(formatNativeNumber(value)).toBe(expected);
  });

  // Recorded from the formatting that counts the whole digits of every value; 99999.99999999999 is the largest number below 1e5 and carries to 100000, and 100000.33333333333 takes nine fractional digits.
  it.each([
    ['0', 0, '0'],
    ['-0', -0, '0'],
    ['-1.5', -1.5, '-1.5'],
    ['-12.3456789012345', -12.3456789012345, '-12.3456789012'],
    ['99999.99999999994', 99_999.99999999994, '99999.9999999999'],
    ['99999.99999999999', 99_999.99999999999, '100000'],
    ['-99999.99999999999', -99_999.99999999999, '-100000'],
    ['1e5', 1e5, '100000'],
    ['-1e5', -1e5, '-100000'],
    ['100000 + 1/3', 100_000 + 1 / 3, '100000.333333333'],
    ['-(100000 + 1/3)', -(100_000 + 1 / 3), '-100000.333333333'],
    ['999999.1234567891', 999_999.1234567891, '999999.123456789'],
    ['12345678901234.56', 12_345_678_901_234.56, '12345678901234.6'],
    ['299999/3', length(299_999n, 3n), '99999.6666666667'],
    ['300000/3', length(300_000n, 3n), '100000'],
    ['300001/3', length(300_001n, 3n), '100000.333333333'],
    ['-299999/3', length(-299_999n, 3n), '-99999.6666666667'],
    ['-300000/3', length(-300_000n, 3n), '-100000'],
    ['-300001/3', length(-300_001n, 3n), '-100000.333333333'],
    ['1/3', length(1n, 3n), '0.3333333333'],
    ['-1/3', length(-1n, 3n), '-0.3333333333'],
    ['0/3', length(0n, 3n), '0'],
    ['719999999/7200', length(719_999_999n, 7200n), '99999.9998611111'],
    ['720000000/7200', length(720_000_000n, 7200n), '100000'],
    ['720000001/7200', length(720_000_001n, 7200n), '100000.000138889'],
    ['-719999999/7200', length(-719_999_999n, 7200n), '-99999.9998611111'],
    ['-720000001/7200', length(-720_000_001n, 7200n), '-100000.000138889'],
  ] as const)('formats %s', (_name, value, expected) => {
    expect(formatNativeNumber(value)).toBe(expected);
  });

  it('rejects non-finite and over-budget values', () => {
    for (const value of [Number.NaN, Infinity, -Infinity, 1e15, 999_999_999_999_999.6, 999_999_999_999_999.9]) {
      expect(() => formatNativeNumber(value)).toThrow(InvalidArgumentError);
    }
  });

  it.each([
    ['a zero denominator', length(1n, 0n)],
    ['a negative denominator', length(1n, -1n)],
    ['a 16-digit integer part', length(10n ** 15n, 1n)],
    ['a value that rounds up to 16 digits', length(2n * 10n ** 15n - 1n, 2n)],
  ] as const)('rejects a length with %s', (_name, value) => {
    expect(() => formatNativeNumber(value)).toThrow(InvalidArgumentError);
  });
});

// The formatting that counts the whole digits of every value, takes ten fractional digits or fewer where the whole part would pass 15 significant digits, and then counts the digits written, as an independent implementation to agree with.
const countedWholeDigits = (value: number | Length): number => {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || Math.abs(value) >= 1e15) {
      throw new InvalidArgumentError('over budget');
    }
    const integer = Math.floor(Math.abs(value));
    return integer === 0 ? 0 : String(integer).length;
  }
  if (value.denominator <= 0n) {
    throw new InvalidArgumentError('denominator');
  }
  const integer = (value.numerator < 0n ? -value.numerator : value.numerator) / value.denominator;
  if (integer >= 10n ** 15n) {
    throw new InvalidArgumentError('over budget');
  }
  return integer === 0n ? 0 : String(integer).length;
};

const countedFormat = (value: number | Length): string => {
  const digits = Math.min(10, 15 - countedWholeDigits(value));
  const token = typeof value === 'number' ? formatNumber(value, digits) : formatLength(value, digits);
  const [integerPart = '', fraction = ''] = token.replace('-', '').split('.');
  if (integerPart.replace(/^0$/u, '').length + fraction.length > 15) {
    throw new InvalidArgumentError('over budget');
  }
  return token;
};

const outcome = (format: (value: number | Length) => string, value: number | Length): string => {
  try {
    return format(value);
  } catch (error) {
    return error instanceof InvalidArgumentError ? 'InvalidArgumentError' : 'another error';
  }
};

describe('properties', () => {
  // An integer part of 0 to 15 digits plus a fraction, so every digit count the budget allows is reached.
  // Half-even rounding of 999999999999999.5 carries to 16 digits, so it is the first rejected magnitude.
  const accepted = fc
    .tuple(
      fc
        .integer({ min: 0, max: 15 })
        .chain(digits => (digits === 0 ? fc.constant(0n) : fc.bigInt({ min: 10n ** BigInt(digits - 1), max: 10n ** BigInt(digits) - 1n }))),
      fc.integer({ min: 0, max: 2 ** 30 }),
      fc.boolean(),
    )
    .map(([whole, fraction, negative]) => (negative ? -1 : 1) * (Number(whole) + fraction / 2 ** 30))
    .filter(input => Math.abs(input) < 999_999_999_999_999.5);

  it('rounds to the fraction digits the 15-digit budget leaves', async () => {
    await fc.assert(
      fc.property(accepted, input => {
        const output = formatNativeNumber(input);
        const [integer = '', fraction = ''] = output.replace('-', '').split('.');
        const integerDigits = Math.trunc(Math.abs(input)) === 0 ? 0 : String(Math.trunc(Math.abs(input))).length;
        const fractionDigits = Math.min(10, 15 - integerDigits);
        expect(output).toMatch(/^-?\d+(?:\.\d+)?$/u);
        expect(integer.replace(/^0$/u, '').length + fraction.length).toBeLessThanOrEqual(15);
        expect(fraction.length).toBeLessThanOrEqual(fractionDigits);
        expect(Math.abs(Number(output) - input)).toBeLessThanOrEqual(0.5 * 10 ** -fractionDigits + Number.EPSILON * Math.abs(input));
        expect(formatNativeNumber(Number(output))).toBe(output);
      }),
    );
  });

  // A whole part of 0 to 16 digits, so both sides of 1e5 and of the 15-digit budget are reached.
  const wholePart = fc
    .integer({ min: 0, max: 16 })
    .chain(digits => (digits === 0 ? fc.constant(0n) : fc.bigInt({ min: 10n ** BigInt(digits - 1), max: 10n ** BigInt(digits) - 1n })));
  const generatedNumber = fc.oneof(
    fc
      .tuple(wholePart, fc.integer({ min: 0, max: 2 ** 30 }), fc.boolean())
      .map(([whole, fraction, negative]) => (negative ? -1 : 1) * (Number(whole) + fraction / 2 ** 30)),
    fc.constantFrom(Number.NaN, Infinity, -Infinity, 99_999.99999999999, 1e5),
  );
  const generatedLength = fc
    .tuple(
      wholePart,
      fc.oneof(fc.constantFrom(1n, 3n, 7n, 7200n, 10n ** 11n, 0n, -3n), fc.bigInt({ min: 1n, max: 100_000n })),
      fc.bigInt({ min: 0n, max: 10n ** 12n }),
      fc.boolean(),
    )
    .map(([whole, denominator, rest, negative]) => {
      const numerator = whole * (denominator > 0n ? denominator : 1n) + (denominator > 0n ? rest % denominator : rest);
      return length(negative ? -numerator : numerator, denominator);
    });

  it('agrees with the formatting that counts the digits of every value', async () => {
    await fc.assert(
      fc.property(fc.array(fc.oneof(generatedNumber, generatedLength), { minLength: 10, maxLength: 10 }), values => {
        expect(values.map(value => outcome(formatNativeNumber, value))).toStrictEqual(values.map(value => outcome(countedFormat, value)));
      }),
    );
  });
});
