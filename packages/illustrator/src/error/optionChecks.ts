import type { AffineMatrix } from '../geometry/transform.ts';

import { InvalidArgumentError } from '@pdfwright/core';

/** Throws the InvalidArgumentError with which `caller` refuses `argument`. */
export const refuseIn = (caller: string, argument: string, message: string): never => {
  throw new InvalidArgumentError(`${caller}: ${argument} ${message}`, undefined, argument);
};

/** A limit given, or undefined; anything but a positive safe integer is refused with InvalidArgumentError naming `caller` and `options.<name>`. */
export const limit = (value: unknown, name: string, caller: string): number | undefined => {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    return refuseIn(caller, `options.${name}`, 'must be a positive safe integer');
  }
  return value;
};

/** A matrix copied, with six finite entries and a finite determinant other than 0, so that one whose determinant overflows is refused as well; otherwise InvalidArgumentError naming `caller` and `argument`. */
export const matrixOf = (value: unknown, argument: string, caller: string): AffineMatrix => {
  if (!Array.isArray(value) || value.length !== 6) {
    return refuseIn(caller, argument, 'must be an array of six numbers');
  }
  const entries: ReadonlyArray<unknown> = value;
  const [a, b, c, d, e, f] = entries.map(entry => (typeof entry === 'number' && Number.isFinite(entry) ? entry : Number.NaN));
  if (
    a === undefined ||
    b === undefined ||
    c === undefined ||
    d === undefined ||
    e === undefined ||
    f === undefined ||
    ![a, b, c, d, e, f].every(entry => Number.isFinite(entry))
  ) {
    return refuseIn(caller, argument, 'must be six finite numbers');
  }
  const determinant = a * d - b * c;
  if (!Number.isFinite(determinant) || determinant === 0) {
    return refuseIn(caller, argument, 'must have a finite determinant other than 0');
  }
  return [a, b, c, d, e, f];
};
