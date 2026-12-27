import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { DEFAULT_MAX_TOKEN_BYTES, Lexer } from '../parse/lexer.ts';

import { decimalRational, formatRational } from './decimal.ts';
import { DEFAULT_FRACTION_DIGITS, DEFAULT_FRACTION_SCALE, formatInteger, formatNumber, formatShortestReal } from './formatNumber.ts';

// The exact rational of the shortest round-trip text, rounded with BigInt arithmetic: the result and the refusal formatNumber must match for every input.
const reference = (value: number, fractionDigits: number): string => formatRational(decimalRational(value), fractionDigits);

const outcome = (format: () => string): readonly [string, string] => {
  try {
    return ['value', format()];
  } catch (error) {
    return error instanceof InvalidArgumentError ? ['InvalidArgumentError', error.message] : ['other', String(error)];
  }
};

describe('number formatting', () => {
  it('preserves the integers either side of zero while normalizing negative zero', () => {
    expect([-1, -0, 0, 1].map(formatInteger)).toStrictEqual(['-1', '0', '0', '1']);
  });

  it.each([
    [1.2345678901, 0, '1'],
    [1.2345678901, 1, '1.2'],
    [1.2345678901, 2, '1.23'],
    [1.2345678901, 3, '1.235'],
    [1.2345678901, 4, '1.2346'],
    [1.2345678901, 5, '1.23457'],
    [1.2345678901, 6, '1.234568'],
    [1.2345678901, 7, '1.2345679'],
    [1.2345678901, 8, '1.23456789'],
    [1.2345678901, 9, '1.23456789'],
    [1.2345678901, 10, '1.2345678901'],
    [0, 5, '0'],
    [-0, 5, '0'],
    [0.5, 0, '0'],
    [-0.5, 0, '0'],
    [1.5, 0, '2'],
    [-1.5, 0, '-2'],
    [2.5, 0, '2'],
    [-2.5, 0, '-2'],
    [3.5, 0, '4'],
    [-3.5, 0, '-4'],
    [1.25, 1, '1.2'],
    [1.35, 1, '1.4'],
    [-1.25, 1, '-1.2'],
    [-1.35, 1, '-1.4'],
    [9.999995, 5, '10'],
    [-9.999995, 5, '-10'],
    [0.000005, 5, '0'],
    [0.000015, 5, '0.00002'],
    [-0.000015, 5, '-0.00002'],
    [2.5e-6, 6, '0.000002'],
    [1e-7, 5, '0'],
    [1e-7, 10, '0.0000001'],
    [1.23456789e-5, 10, '0.0000123457'],
    [0.1 + 0.2, 10, '0.3'],
    [Number('123456789.123456789'), 5, '123456789.12346'],
    [Number.MAX_SAFE_INTEGER, 5, '9007199254740991'],
    [Number('9007199254740993'), 5, '9007199254740992'],
    [1e21, 0, '1000000000000000000000'],
    [1e21, 10, '1000000000000000000000'],
    [1.5e21, 0, '1500000000000000000000'],
    [-1e21, 5, '-1000000000000000000000'],
    [3.403e38, 5, '340300000000000000000000000000000000000'],
    [-3.403e38, 5, '-340300000000000000000000000000000000000'],
  ])('formats %s at %i fractional digits as %s', (value, fractionDigits, expected) => {
    expect(formatNumber(value, fractionDigits)).toBe(expected);
  });

  it('rejects invalid values and integer tokens outside the PDF range', () => {
    expect([DEFAULT_FRACTION_DIGITS, DEFAULT_FRACTION_SCALE]).toStrictEqual([5, 100_000]);
    for (const value of [Number.NaN, Infinity, -Infinity]) {
      expect(() => formatNumber(value, 5)).toThrow(InvalidArgumentError);
    }
    for (const digits of [-1, 11, 0.5, Number.NaN]) {
      expect(() => formatNumber(1, digits)).toThrow(InvalidArgumentError);
    }
    expect(() => formatNumber(3.404e38, 5)).toThrow(InvalidArgumentError);
    expect(() => formatNumber(-3.404e38, 5)).toThrow(InvalidArgumentError);
    expect([formatInteger(0), formatInteger(-0)]).toStrictEqual(['0', '0']);
    expect(formatInteger(2_147_483_647)).toBe('2147483647');
    expect(formatInteger(-2_147_483_647)).toBe('-2147483647');
    for (const value of [2_147_483_648, -2_147_483_648, 1.5, Number.MAX_SAFE_INTEGER, Infinity]) {
      expect(() => formatInteger(value)).toThrow(InvalidArgumentError);
    }
  });

  // ECMA-262 Number::toString switches to exponent text below 1e-6 and from 1e21 in magnitude, which the first four pairs straddle; the rest reach the range check, the extremes, zero, the refusals, ties and a carry.
  it.each([
    [1e-6, 9.999999999999997e-7],
    [-1e-6, -9.999999999999997e-7],
    [999_999_999_999_999_900_000, 1e21],
    [-999_999_999_999_999_900_000, -1e21],
    [3.403e38, 3.404e38],
    [5e-324, -5e-324],
    [Number.MAX_VALUE, -Number.MAX_VALUE],
    [0, -0],
    [Number.NaN, Infinity],
    [-Infinity, 0.5],
    [9.5, -99.5],
    [-0.000005, 0.99999999995],
  ])('matches the BigInt rounding of %s and %s at every digit count, valid or not', (...values) => {
    for (const value of values) {
      for (const digits of [-1, 0, 0.5, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, Number.NaN]) {
        expect(outcome(() => formatNumber(value, digits))).toStrictEqual(outcome(() => reference(value, digits)));
      }
    }
  });
});

// The token the lexer reads from the whole of `text`, with no warning expected.
const lexedToken = (text: string): ReturnType<Lexer['next']> =>
  new Lexer({ bytes: new TextEncoder().encode(text), base: 0, final: true }, 0, {
    maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
    maxObjectBytes: Number.POSITIVE_INFINITY,
    names: new Map(),
    warn: warning => expect.unreachable(warning.detail),
  }).next();

describe('shortest real formatting', () => {
  it.each([
    [1, '1.0'],
    [-1, '-1.0'],
    [1.5, '1.5'],
    [0.12345678901, '0.12345678901'],
    [0.1 + 0.2, '0.30000000000000004'],
    [0.000001, '0.000001'],
    [1.234e-7, '0.0000001234'],
    [-1.234e-7, '-0.0000001234'],
    [123_456_789_012_345_680_000, '123456789012345680000.0'],
    [1e21, '1000000000000000000000.0'],
    [-1e21, '-1000000000000000000000.0'],
    [1.2345678901234568e21, '1234567890123456800000.0'],
    [3.5e38, '350000000000000000000000000000000000000.0'],
    [5e-324, `0.${'0'.repeat(323)}5`],
    [Number.MAX_VALUE, `17976931348623157${'0'.repeat(292)}.0`],
    [0, '0.0'],
    [-0, '0.0'],
  ])('writes %s as %s', (value, expected) => {
    expect(formatShortestReal(value)).toBe(expected);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])('refuses %s', value => {
    expect(() => formatShortestReal(value)).toThrow(InvalidArgumentError);
  });
});

describe('properties', () => {
  it('writes every finite double as a real the lexer reads back as the same number', async () => {
    // The lexer reads −0 as 0, which toStrictEqual tells apart, so negative zero is left to the unit case.
    const finite = fc.double({ noNaN: true, noDefaultInfinity: true }).filter(value => !Object.is(value, -0));
    await fc.assert(
      fc.property(finite, value => {
        const text = formatShortestReal(value);
        expect(lexedToken(text)).toStrictEqual({ kind: 'real', value, start: 0, end: text.length });
      }),
      { numRuns: 1000 },
    );
  });

  const value = fc.double({ min: -3.4e38, max: 3.4e38, noNaN: true });
  const fractionDigits = fc.integer({ min: 0, max: 10 });

  // ISO 32000-1:2008, 7.3.3 allows an optional sign, digits and one period, and no exponent.
  it('writes plain decimal syntax with at most the requested fraction digits, no trailing zeros and no negative zero', async () => {
    await fc.assert(
      fc.property(value, fractionDigits, (number, digits) => {
        const fraction = digits === 0 ? '' : String.raw`(?:\.\d{0,${String(digits - 1)}}[1-9])?`;
        expect(formatNumber(number, digits)).toMatch(new RegExp(String.raw`^(?!-0$)-?(?:0|[1-9]\d*)${fraction}$`, 'u'));
      }),
    );
  });

  // A number with at most the requested fraction digits needs no rounding, so JavaScript's own shortest decimal string is an independent expected value.
  it("agrees with JavaScript's decimal string wherever no rounding is needed", async () => {
    const exact = fc
      .tuple(fc.integer({ min: -1_000_000_000, max: 1_000_000_000 }), fractionDigits)
      .chain(([integer, digits]) => fc.tuple(fc.constant(integer), fc.integer({ min: 0, max: digits }), fc.constant(digits)))
      .map(([integer, scale, digits]) => [integer / 10 ** scale, digits] as const)
      .filter(([number]) => !String(number).includes('e'));
    await fc.assert(
      fc.property(exact, ([number, digits]) => {
        expect(formatNumber(number, digits)).toBe(Object.is(number, -0) ? '0' : String(number));
      }),
    );
  });

  const digitCount = fc.integer({ min: -1, max: 11 });

  it('matches the BigInt rounding of the shortest decimal text for magnitudes from 1e-40 to 1e12', async () => {
    const scaled = fc
      .tuple(fc.integer({ min: -999_999_999, max: 999_999_999 }), fc.integer({ min: 0, max: 40 }))
      .map(([integer, scale]) => integer / 10 ** scale);
    const wide = fc.double({ min: -1e12, max: 1e12, noNaN: true });
    await fc.assert(
      fc.property(fc.oneof(scaled, wide), digitCount, (number, digits) => {
        expect(outcome(() => formatNumber(number, digits))).toStrictEqual(outcome(() => reference(number, digits)));
      }),
      { numRuns: 1000 },
    );
  });

  // Digits biased to 0, 4, 5 and 9 put exact ties, odd and even kept digits and runs of 9s that carry into the integer part right at the cut.
  it('matches the BigInt rounding at the cut: ties to even, carries through 9s and results that round to zero', async () => {
    const digit = fc.oneof(fc.constantFrom(0, 4, 5, 9), fc.integer({ min: 0, max: 9 }));
    const digitText = (length: number) => fc.array(digit, { minLength: length, maxLength: length }).map(list => list.join(''));
    const whole = fc.oneof(fc.constantFrom('0', '1', '9', '99', '999999'), fc.nat({ max: 999_999_999 }).map(String));
    const cut = fractionDigits.chain(digits =>
      fc
        .tuple(fc.boolean(), whole, digitText(digits), digit, fc.integer({ min: 0, max: 4 }).chain(digitText))
        .map(([negative, integer, kept, next, tail]) => [Number(`${negative ? '-' : ''}${integer}.${kept}${String(next)}${tail}`), digits] as const),
    );
    await fc.assert(
      fc.property(cut, ([number, digits]) => {
        expect(formatNumber(number, digits)).toBe(reference(number, digits));
      }),
      { numRuns: 1000 },
    );
  });
});
