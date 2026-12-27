/** A point as two numbers. */
export type XY = readonly [x: number, y: number];

/** One segment of an outline in numbers: a line to a point, or a cubic Bézier curve through two control points to a point. */
export type OutlineSegment =
  | { readonly kind: 'line'; readonly to: XY }
  | { readonly kind: 'curve'; readonly control1: XY; readonly control2: XY; readonly to: XY };

/** A subpath's outline in numbers: its start and its segments, a closing line adding nothing to its extent, since it joins two points already on it. */
export interface Outline {
  readonly start: XY;
  readonly segments: ReadonlyArray<OutlineSegment>;
}

/** The value at t of the cubic Bézier curve with Bernstein coefficients q0 to q3, which lies within their range, so it is clamped to it against rounding near a double root at an end; written in products, as an engine's `**` rounds differently from another's. */
export const cubicAt = (q0: number, q1: number, q2: number, q3: number, t: number): number => {
  const s = 1 - t;
  const value = s * s * s * q0 + 3 * s * s * t * q1 + 3 * s * t * t * q2 + t * t * t * q3;
  return Math.min(Math.max(q0, q1, q2, q3), Math.max(Math.min(q0, q1, q2, q3), value));
};

/**
 * The parameters in (0, 1) where the cubic's derivative 3a t² + 2b t + c vanishes, solved as q = −(b + sgn(b) √(b² − 3ac)) with roots q / 3a and c / q, which never subtracts nearly equal terms; a zero a or q gives an infinite or NaN quotient, which the range test drops.
 * A raised quadratic has a = 0 in exact arithmetic but a rounding residual that grows with the coordinates, so no fixed threshold on a can tell the cases apart; with this form the residual sends q / 3a far outside (0, 1) and c / q stays the quadratic's own extremum.
 */
export const turningPoints = (q0: number, q1: number, q2: number, q3: number): Array<number> => {
  const a = -q0 + 3 * q1 - 3 * q2 + q3;
  const b = 3 * q0 - 6 * q1 + 3 * q2;
  const c = -3 * q0 + 3 * q1;
  const discriminant = b * b - 3 * a * c;
  if (discriminant < 0) {
    return [];
  }
  const q = -(b + (b < 0 ? -1 : 1) * Math.sqrt(discriminant));
  return [q / (3 * a), c / q].filter(t => t > 0 && t < 1);
};

/**
 * The lowest and highest value of P·(dx, dy) over the points P of an outline: on a line at its ends, and on a curve at its ends and where it turns along the direction, measured on the curve and not on its control points, which can reach further.
 * Only `+ - * /` and `Math.sqrt` reach the result, so it is the same in every runtime.
 */
export const rampExtent = (outline: Outline, dx: number, dy: number): readonly [low: number, high: number] => {
  const along = ([x, y]: XY): number => x * dx + y * dy;
  let current = along(outline.start);
  let low = current;
  let high = current;
  for (const segment of outline.segments) {
    const next = along(segment.to);
    if (segment.kind === 'curve') {
      const q1 = along(segment.control1);
      const q2 = along(segment.control2);
      for (const t of turningPoints(current, q1, q2, next)) {
        const value = cubicAt(current, q1, q2, next, t);
        low = Math.min(low, value);
        high = Math.max(high, value);
      }
    }
    low = Math.min(low, next);
    high = Math.max(high, next);
    current = next;
  }
  return [low, high];
};
