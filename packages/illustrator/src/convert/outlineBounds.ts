import type { AffineMatrix } from '../geometry/transform.ts';
import type { PathGeometry, Point } from '../model/illustratorDocument.ts';

import { coordinateNumber } from '../geometry/coordinateNumber.ts';
import { ACCURACY, singularValues } from '../geometry/transform.ts';
import { ARTBOARD_SIZE_LIMIT } from '../model/documentLimits.ts';
import { canvasRange } from '../model/validateDocument.ts';

// The canvas window narrows from below as the artboard grows and from above as it shrinks, so the largest artboard gives the lowest coordinate every artboard admits and the smallest the highest; every size up to 1 point gives the same window as 0.
const [CANVAS_LOWEST] = canvasRange(ARTBOARD_SIZE_LIMIT);
const [, CANVAS_HIGHEST] = canvasRange(0);

// Whether every control point of a geometry passes `test`.
const everyPoint = (geometry: PathGeometry, test: (point: Point) => boolean): boolean =>
  geometry.subpaths.every(
    subpath =>
      test(subpath.start) &&
      subpath.segments.every(segment =>
        segment.kind === 'line'
          ? test(segment.to)
          : segment.kind === 'curve'
            ? test(segment.control1) && test(segment.control2) && test(segment.to)
            : test(segment.control) && test(segment.to),
      ),
  );

/** An interval on either axis, reaching `margin` past `low` and `high` as far as the canvas of every artboard size does. */
export const widened = (low: number, high: number, margin: number): readonly [low: number, high: number] => [
  Math.min(low, Math.max(low - margin, CANVAS_LOWEST)),
  Math.max(high, Math.min(high + margin, CANVAS_HIGHEST)),
];

/** How many times `direction` points are to be moved, the fewest either way, for all of them to lie on the canvas of every artboard size, or undefined where they never do. */
export const ontoCanvas = (points: ReadonlyArray<readonly [number, number]>, direction: readonly [number, number]): number | undefined => {
  let [least, most] = [Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY];
  // A place a hair inside, so that the rounding of the sum leaves none of them outside.
  const [low, high] = [CANVAS_LOWEST + 1e-6, CANVAS_HIGHEST - 1e-6];
  for (const point of points) {
    for (const axis of [0, 1] as const) {
      const [place, step] = [point[axis], direction[axis]];
      if (step === 0) {
        if (place < CANVAS_LOWEST || place > CANVAS_HIGHEST) {
          return undefined;
        }
        continue;
      }
      const [first, second] = [(low - place) / step, (high - place) / step];
      least = Math.max(least, Math.min(first, second));
      most = Math.min(most, Math.max(first, second));
    }
  }
  return least > most ? undefined : Math.min(most, Math.max(least, 0));
};

/** Whether every control point of a geometry lies on the canvas of every artboard size. */
export const onCanvas = (geometry: PathGeometry): boolean =>
  everyPoint(geometry, ([x, y]) => {
    const u = coordinateNumber(x);
    const v = coordinateNumber(y);
    return u >= CANVAS_LOWEST && u <= CANVAS_HIGHEST && v >= CANVAS_LOWEST && v <= CANVAS_HIGHEST;
  });

/** Whether a control point of the outline lies outside the box mapped by the placement by more than 0.01 pt: a step of t = 0.01 / (2·σ1) along both axes of the box's space moves a point by at most σ1·t·√2, less than 0.01, so a point within t of the box is taken as inside. */
export const leavesBox = (clip: PathGeometry, [a, b, c, d, e, f]: AffineMatrix, width: number, height: number): boolean => {
  const determinant = a * d - b * c;
  const { sum, difference } = singularValues([a, b, c, d, e, f]);
  const tolerance = ACCURACY / (sum + difference);
  return !everyPoint(clip, ([x, y]) => {
    const u = coordinateNumber(x) - e;
    const v = coordinateNumber(y) - f;
    const boxX = (d * u - c * v) / determinant;
    const boxY = (a * v - b * u) / determinant;
    return boxX >= -tolerance && boxX <= width + tolerance && boxY >= -tolerance && boxY <= height + tolerance;
  });
};
