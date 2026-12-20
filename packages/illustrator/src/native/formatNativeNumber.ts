import type { Length } from '@pdfwright/core';

import { InvalidArgumentError, formatLength, formatNumber } from '@pdfwright/core';

const integerDigits = (value: number | Length): number => {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || Math.abs(value) >= 1e15) {
      throw new InvalidArgumentError('native number exceeds the 15-digit budget');
    }
    const whole = Math.floor(Math.abs(value));
    return whole === 0 ? 0 : String(whole).length;
  }
  if (value.denominator <= 0n) {
    throw new InvalidArgumentError('length denominator must be positive');
  }
  const absolute = value.numerator < 0n ? -value.numerator : value.numerator;
  const whole = absolute / value.denominator;
  if (whole >= 1_000_000_000_000_000n) {
    throw new InvalidArgumentError('native number exceeds the 15-digit budget');
  }
  return whole === 0n ? 0 : String(whole).length;
};

/** Returns the fractional digits a native number is written with: 10, or fewer where its whole part would exceed 15 significant digits. */
export const nativeFractionDigits = (value: number | Length): number => Math.min(10, 15 - integerDigits(value));

/** Formats a native number without exponent form, using at most 15 significant and 10 fractional digits. */
export const formatNativeNumber = (value: number | Length): string => {
  // Below 100000 in magnitude the whole part has at most five digits, so ten fractional digits are always used and the result stays within 15 significant digits, even where rounding carries it to 100000.
  // NaN fails the comparison, and so does a length with a denominator that is not positive, which the checks below reject.
  if (typeof value === 'number') {
    if (Math.abs(value) < 1e5) {
      return formatNumber(value, 10);
    }
  } else if ((value.numerator < 0n ? -value.numerator : value.numerator) < 100_000n * value.denominator) {
    return formatLength(value, 10);
  }
  const digits = nativeFractionDigits(value);
  const token = typeof value === 'number' ? formatNumber(value, digits) : formatLength(value, digits);
  const [whole = '', fraction = ''] = token.replace('-', '').split('.');
  if (whole.replace(/^0$/u, '').length + fraction.length > 15) {
    throw new InvalidArgumentError('native number exceeds the 15-digit budget');
  }
  return token;
};
