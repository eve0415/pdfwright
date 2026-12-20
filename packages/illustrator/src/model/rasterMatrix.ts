import type { Coordinate, RasterMatrix } from './illustratorDocument.ts';
import type { Length } from '@pdfwright/core';

import { pt } from '@pdfwright/core';

import { coordinateNumber } from './coordinateNumber.ts';

/** A point or a direction, x and y. */
type Pair = readonly [number, number];

/** The four corners of the parallelogram a raster matrix maps the unit square to, in order around it: (e, f), (e + a, f + b), (e + a + c, f + b + d) and (e + c, f + d) (ISO 32000-1:2008, 8.9.4). */
export const matrixCorners = (matrix: RasterMatrix): readonly [Pair, Pair, Pair, Pair] => {
  const [a, b, c, d, e, f] = [
    coordinateNumber(matrix[0]),
    coordinateNumber(matrix[1]),
    coordinateNumber(matrix[2]),
    coordinateNumber(matrix[3]),
    coordinateNumber(matrix[4]),
    coordinateNumber(matrix[5]),
  ] as const;
  return [
    [e, f],
    [e + a, f + b],
    [e + a + c, f + b + d],
    [e + c, f + d],
  ];
};

const lengthOf = (value: Coordinate): Length => (typeof value === 'number' ? pt(value) : value);

/**
 * Whether the 2×2 part `[a b c d]` of a matrix is singular, so that it maps the unit square to a line or a point (ISO 32000-1:2008, 8.3.4), decided exactly: a number counts as the shortest decimal it prints as, and ad = bc is tested by cross-multiplying the rationals.
 */
export const singularMatrix = (entries: readonly [Coordinate, Coordinate, Coordinate, Coordinate]): boolean => {
  const [a, b, c, d] = [lengthOf(entries[0]), lengthOf(entries[1]), lengthOf(entries[2]), lengthOf(entries[3])] as const;
  return a.numerator * d.numerator * b.denominator * c.denominator === b.numerator * c.numerator * a.denominator * d.denominator;
};
