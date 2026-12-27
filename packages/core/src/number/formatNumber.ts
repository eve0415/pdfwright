import { InvalidArgumentError } from '../error/invalidArgumentError.ts';

import { decimalRational, formatRational } from './decimal.ts';

// ISO 32000-1:2008, Annex C, Table C.1 gives about five fractional decimal digits of precision.
/** The default of five digits after the decimal point for newly written PDF reals. */
export const DEFAULT_FRACTION_DIGITS = 5;

/** The steps of the last default fraction digit in 1, ten to the power DEFAULT_FRACTION_DIGITS, written out because geometry uses no `**`. */
export const DEFAULT_FRACTION_SCALE = 100_000;

// ISO 32000-1:2008, Annex C, Table C.1 gives the integer range; this writer uses the symmetric bound.
export const MAX_INTEGER = 2_147_483_647;

// ISO 32000-1:2008, 7.3.3 prohibits exponential syntax in numeric objects.
/** Formats a finite number without exponential notation, rounded to 0–10 fractional digits with ties to even. Invalid precision or a rounded magnitude above 3.403 × 10^38 throws InvalidArgumentError; object serialization adds a decimal point for whole values outside the supported integer range. */
export const formatNumber = (value: number, fractionDigits: number): string => {
  if (Number.isFinite(value) && Number.isInteger(fractionDigits) && fractionDigits >= 0 && fractionDigits <= 10) {
    const text = String(value);
    // ECMA-262, Number::toString writes an exponent only below 1e-6 or from 1e21 in magnitude, so plain text is far inside the 3.403 × 10^38 range check.
    if (!text.includes('e')) {
      return roundDecimalText(text, fractionDigits);
    }
  }
  return formatRational(decimalRational(value), fractionDigits);
};

const ZERO = 48;
const FIVE = 53;
const NINE = 57;

// Rounds the plain shortest round-trip text of a number to `fractionDigits` fractional digits with ties to even, exactly as formatRational rounds the value decimalRational reads from the same text. The text has no trailing fractional zeros and String(-0) is '0', so text that needs no rounding is already the result.
const roundDecimalText = (text: string, fractionDigits: number): string => {
  const point = text.indexOf('.');
  if (point === -1 || text.length - point - 1 <= fractionDigits) {
    return text;
  }
  const start = text.startsWith('-') ? 1 : 0;
  // The first dropped digit, and the last kept one, which is in the integer part when no fractional digit is kept.
  const cut = point + 1 + fractionDigits;
  const last = fractionDigits === 0 ? point - 1 : cut - 1;
  const next = text.charCodeAt(cut);
  // A dropped 5 is exactly half only when it is the final digit, since the text ends in a nonzero digit.
  const up = next > FIVE || (next === FIVE && (text.length > cut + 1 || (text.charCodeAt(last) & 1) === 1));
  if (!up) {
    let end = cut;
    while (end > point + 1 && text.charCodeAt(end - 1) === ZERO) {
      end--;
    }
    if (end === point + 1) {
      end = point;
    }
    return end === point && text.slice(start, point) === '0' ? '0' : text.slice(0, end);
  }
  let index = last;
  while (index >= start && (index === point || text.charCodeAt(index) === NINE)) {
    index--;
  }
  // Every digit after the incremented one becomes 0: fractional zeros are dropped and integer zeros are kept.
  const zeros = '0'.repeat(Math.max(point - index - 1, 0));
  if (index < start) {
    return `${text.slice(0, start)}1${zeros}`;
  }
  return `${text.slice(0, index)}${String.fromCharCode(text.charCodeAt(index) + 1)}${zeros}`;
};

// ISO 32000-2:2020, 7.3.3 prohibits exponential syntax, and Annex C, Table C.1 bounds a real only by the IEEE 754 format that holds it.
/** Formats a finite number as the shortest decimal that reads back as the same double, written without an exponent and with `.0` after a whole value so that it reads back as a real; negative zero is written `0.0`. A value that is not finite throws InvalidArgumentError. Internal: not exported from the package. */
export const formatShortestReal = (value: number): string => {
  if (!Number.isFinite(value)) {
    throw new InvalidArgumentError('number must be finite');
  }
  // ECMA-262, Number::toString gives the shortest digits that read back as the value, with an exponent only below 1e-6 or from 1e21 in magnitude, and then one digit before the point.
  const text = String(value);
  const exponentAt = text.indexOf('e');
  if (exponentAt === -1) {
    return text.includes('.') ? text : `${text}.0`;
  }
  const sign = text.startsWith('-') ? '-' : '';
  const digits = text.slice(sign.length, exponentAt).replace('.', '');
  const exponent = Number(text.slice(exponentAt + 1));
  // An exponent of 21 or more leaves at most 17 digits, all before the point; a negative one puts every digit after it.
  return exponent > 0 ? `${sign}${digits.padEnd(exponent + 1, '0')}.0` : `${sign}0.${'0'.repeat(-exponent - 1)}${digits}`;
};

/** Formats a PDF integer from −2,147,483,647 through 2,147,483,647; values outside that symmetric range throw InvalidArgumentError. */
export const formatInteger = (value: number): string => {
  if (!Number.isSafeInteger(value) || Math.abs(value) > MAX_INTEGER) {
    throw new InvalidArgumentError('integer out of range');
  }
  return Object.is(value, -0) ? '0' : String(value);
};
