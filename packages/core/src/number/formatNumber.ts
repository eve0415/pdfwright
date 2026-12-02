import { InvalidArgumentError } from '../error/invalidArgumentError.ts';

import { decimalRational, formatRational } from './decimal.ts';

// ISO 32000-1:2008, Annex C, Table C.1 gives about five fractional decimal digits of precision.
/** The default of five digits after the decimal point for newly written PDF reals. */
export const DEFAULT_FRACTION_DIGITS = 5;

// ISO 32000-1:2008, Annex C, Table C.1 gives the integer range; this writer uses the symmetric bound.
export const MAX_INTEGER = 2_147_483_647;

// ISO 32000-1:2008, 7.3.3 prohibits exponential syntax in numeric objects.
/** Formats a finite number without exponential notation, rounded to 0–10 fractional digits with ties to even. Invalid precision or a rounded magnitude above 3.403 × 10^38 throws InvalidArgumentError; object serialization adds a decimal point for whole values outside the supported integer range. */
export const formatNumber = (value: number, fractionDigits: number): string => formatRational(decimalRational(value), fractionDigits);

/** Formats a PDF integer from −2,147,483,647 through 2,147,483,647; values outside that symmetric range throw InvalidArgumentError. */
export const formatInteger = (value: number): string => {
  if (!Number.isSafeInteger(value) || Math.abs(value) > MAX_INTEGER) {
    throw new InvalidArgumentError('integer out of range');
  }
  return Object.is(value, -0) ? '0' : String(value);
};
