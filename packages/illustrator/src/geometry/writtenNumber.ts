import { formatNumber } from '@pdfwright/core';

const formatted = (value: number, fractionDigits: number): number => Number(formatNumber(value, fractionDigits));

// The powers of ten for the fractional digits the formatter accepts, each read from its decimal so that it is exact.
const SCALES: ReadonlyArray<number> = Array.from({ length: 11 }, (_, digits) => Number(`1e${String(digits)}`));

// Beyond 2^52 a scaled value has no fractional part left to round.
const LARGEST_SCALED = 2 ** 52;

/**
 * Returns the number that `formatNumber(value, fractionDigits)` writes, without formatting it where arithmetic gives the same result.
 * The formatter rounds the shortest decimal that reads back as `value`, which lies within half a unit in the last place of it, so the scaled value is rounded directly when it lies further than a few units in its last place from a midpoint, and is passed to `exact` otherwise.
 */
export const writtenNumber = (value: number, fractionDigits: number, exact: (value: number, fractionDigits: number) => number = formatted): number => {
  const scale = SCALES[fractionDigits];
  if (scale === undefined) {
    return exact(value, fractionDigits);
  }
  const scaled = value * scale;
  if (!(Math.abs(scaled) < LARGEST_SCALED) || Math.abs(scaled - Math.floor(scaled) - 0.5) <= Math.abs(scaled) * 2 ** -50) {
    return exact(value, fractionDigits);
  }
  const units = Math.round(scaled);
  // The formatter writes 0 for a value that rounds to zero, never -0.
  return units === 0 ? 0 : units / scale;
};
