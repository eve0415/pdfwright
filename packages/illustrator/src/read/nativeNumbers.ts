import { ParseError } from '@pdfwright/core';

import { IllustratorParseError } from '../error/illustratorParseError.ts';

import { clippedMessage } from './nativeMessage.ts';

// A native number: a sign, digits with a decimal point among them, and an exponent, but none of the hexadecimal, octal and binary forms Number reads too.
const DECIMAL = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/u;

export const real = (token: string | undefined, offset: number): number => {
  const value = Number(token);
  if (token === undefined || token === '' || !DECIMAL.test(token) || !Number.isFinite(value)) {
    throw new ParseError(clippedMessage(`expected a native number, got ${token ?? 'nothing'}`), offset);
  }
  return value === 0 ? 0 : value;
};

export const numbers = (tokens: ReadonlyArray<string>, offset: number): Array<number> => tokens.map(token => real(token, offset));

/** A native number as the exact decimal its token writes, 0.`digits` × 10^`point`, so that comparing or rounding it never passes through binary floating point and costs one pass over the token. */
export interface Decimal {
  readonly negative: boolean;
  /** Empty for zero; otherwise without leading or trailing zeros. */
  readonly digits: string;
  readonly point: number;
}

export const decimalOf = (token: string | undefined, offset: number, reason?: 'native-spot-operands'): Decimal => {
  const match = DECIMAL.exec(token ?? '');
  const [, sign = '', whole = '', fraction = '', exponent = '0'] = match ?? [];
  if (match === null || whole.length + fraction.length === 0 || !Number.isFinite(Number(token))) {
    const message = clippedMessage(`expected a finite native decimal number, got ${token ?? 'nothing'}`);
    throw reason === undefined ? new ParseError(message, offset) : new IllustratorParseError(message, offset, reason);
  }
  const all = `${whole}${fraction}`;
  let first = 0;
  while (first < all.length && all.charAt(first) === '0') {
    first++;
  }
  let last = all.length;
  while (last > first && all.charAt(last - 1) === '0') {
    last--;
  }
  const digits = all.slice(first, last);
  return { negative: sign === '-' && digits !== '', digits, point: whole.length - first + Number(exponent) };
};

// Whether the decimal is exactly the small whole number n.
export const equalsInteger = ({ negative, digits, point }: Decimal, n: number): boolean => {
  if (n === 0) {
    return digits === '';
  }
  const text = String(n);
  return !negative && point === text.length && digits === text.replace(/0+$/u, '');
};

export const outsideUnit = (decimal: Decimal): boolean => decimal.negative || (decimal.digits !== '' && decimal.point > 0 && !equalsInteger(decimal, 1));

// A number from 0 to 1. One that reads as 0 or 1 is checked on its decimal digits, so that a value just outside an endpoint cannot round onto it.
export const unitOf = (token: string | undefined, offset: number, what: string): number => {
  const value = real(token, offset);
  if (!(value > 0 && value < 1) && outsideUnit(decimalOf(token, offset))) {
    throw new ParseError(`native ${what} is outside 0 to 1`, offset);
  }
  return value;
};

export const notNegative = (token: string | undefined, offset: number, what: string): number => {
  const value = real(token, offset);
  if (value <= 0 && decimalOf(token, offset).negative) {
    throw new ParseError(`native ${what} is negative`, offset);
  }
  return value;
};
