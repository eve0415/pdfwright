import type { Outline, XY } from '../geometry/rampExtent.ts';
import type { Coordinate, LinearGradient, RadialGradient, Point, Subpath } from '../model/illustratorDocument.ts';

import { deterministicAtanDegrees } from '@pdfwright/core';

import { IllustratorUnsupportedFeatureError } from '../error/illustratorUnsupportedFeatureError.ts';
import { coordinateNumber } from '../geometry/coordinateNumber.ts';
import { cubicSegments } from '../geometry/cubicSegments.ts';
import { rampExtent } from '../geometry/rampExtent.ts';

import { formatNativeNumber } from './formatNativeNumber.ts';

/** Where the native copy puts the model's origin: a native coordinate is the model's plus `offset` on its axis. */
export type NativeOffset = readonly [x: number, y: number];

// A coordinate as the native copy stores it, as `formatNativePoint` writes it for an offset of 0 on x.
const stored = (value: Coordinate, offset: number): number =>
  Number(offset === 0 ? formatNativeNumber(value) : formatNativeNumber(coordinateNumber(value) + offset));

const storedPoint = (point: Point, [x, y]: NativeOffset): XY => [stored(point[0], x), stored(point[1], y)];

/** A subpath's outline as the native copy stores its points, quadratic segments raised to the cubics it writes. */
export const storedOutline = (subpath: Subpath, offset: NativeOffset): Outline => ({
  start: storedPoint(subpath.start, offset),
  segments: cubicSegments(subpath).map(segment =>
    segment.kind === 'line'
      ? { kind: 'line', to: storedPoint(segment.to, offset) }
      : {
          kind: 'curve',
          control1: storedPoint(segment.control1, offset),
          control2: storedPoint(segment.control2, offset),
          to: storedPoint(segment.to, offset),
        },
  ),
});

/** A ramp's numbers in the native copy: the extent of the path along it, the operands of its `Bg` line and its matrix line. */
export interface GradientRamp {
  /** The extent of the path's outline along the ramp, in points. */
  readonly extent: number;
  /** What follows the gradient's name on the `Bg` line. */
  readonly bg: string;
  /** The whole `Xm` or `Bm` line. */
  readonly xm: string;
}

// Project the start line onto the dominant axis, so the multiplier of the other coordinate is at most one.
// Xm rounds each component of its corner by at most 5e-11 pt, so the intercept loses at most 1e-10 pt plus binary rounding on the canvas, below half a unit of its nine fractional digits.
// An axis-aligned ramp stores the intercept directly and keeps all ten digits.
export const canonicalLinear = ([x, y]: XY, [a, b]: XY): LinearGradient['shape'] => {
  const horizontal = Math.abs(a) >= Math.abs(b);
  const scale = a === 0 || b === 0 ? 1e10 : 1e9;
  const intercept = Math.round((horizontal ? x + y * (b / a) : y + x * (a / b)) * scale) / scale + 0;
  const sx = horizontal ? intercept : 0;
  const sy = horizontal ? 0 : intercept;
  return { kind: 'linear', start: [sx, sy], end: [stored(sx + a, 0), stored(sy + b, 0)] };
};

export const linearVector = (start: Point, end: Point): XY => [
  stored(stored(end[0], 0) - stored(start[0], 0), 0),
  stored(stored(end[1], 0) - stored(start[1], 0), 0),
];

/** The ramp between two points as the native copy gives it back when it is read. */
export const nativeLinear = (start: Point, end: Point): LinearGradient['shape'] => canonicalLinear(storedPoint(start, [0, 0]), linearVector(start, end));

/** Files saved by Illustrator 28 to 31 give the displacement in Xm, so the precision of Bg no longer limits the outline extent. */
export const gradientRamp = (subpath: Subpath, start: Point, end: Point, offset: NativeOffset): GradientRamp | undefined => {
  const [vx, vy] = linearVector(start, end);
  const distance = Math.sqrt(vx * vx + vy * vy);
  if (!(distance > 0)) {
    return undefined;
  }
  const dx = vx / distance;
  const dy = vy / distance;
  const [sx, sy] = storedPoint(canonicalLinear(storedPoint(start, [0, 0]), [vx, vy]).start, offset);
  const outline = storedOutline(subpath, offset);
  const [low, high] = rampExtent(outline, dx, dy);
  const extent = high - low;
  if (formatNativeNumber(extent) === '0') {
    return undefined;
  }
  const along = sx * dx + sy * dy;
  const origin = formatNativeNumber((along - low) / extent);
  const length = formatNativeNumber(distance / extent);
  // The kernel gives [0, 360), which subtracting 360 above 180 takes into (−180, 180] exactly (Sterbenz's lemma).
  const degrees = deterministicAtanDegrees(vy, vx);
  const angle = formatNativeNumber(degrees > 180 ? degrees - 360 : degrees);
  // The band runs from two points beyond the high edge back across the outline in the direction opposite v = (−dy, dx).
  const [crossLow, crossHigh] = rampExtent(outline, -dy, dx);
  const band = crossHigh - crossLow + 4;
  const edge = crossHigh + 2;
  const matrix = [vx, vy, band * dy, -band * dx, along * dx - edge * dy, along * dy + edge * dx].map(value => formatNativeNumber(value));
  return { extent, bg: `${origin} 0 ${angle} ${length} 1 0 0 1 0 0 1 Bg`, xm: `${matrix.join(' ')} Xm` };
};

// Files saved by Illustrator 28 to 31 measure a circular ramp against the diagonal of the curve bounds divided by twice the square root of two.
export const radialRamp = (subpath: Subpath, shape: RadialGradient['shape'], offset: NativeOffset): GradientRamp | undefined => {
  const outline = storedOutline(subpath, offset);
  const [left, right] = rampExtent(outline, 1, 0);
  const [bottom, top] = rampExtent(outline, 0, 1);
  const w = right - left;
  const h = top - bottom;
  const extent = Math.sqrt(w * w + h * h) / (2 * Math.sqrt(2));
  const radius = stored(shape.radius, 0);
  if (!(extent > 0 && radius > 0) || radius / extent >= 1e15) {
    return undefined;
  }
  const [cx, cy] = storedPoint(shape.center, offset);
  // Check the supplied centre before rounding it, since even a displacement smaller than a native unit can cross the limit.
  const moved = (axis: 0 | 1, mid: number): boolean => {
    const value = coordinateNumber(shape.center[axis]);
    const center = mid - offset[axis];
    return value < stored(center - 0.0001, 0) || value > stored(center + 0.0001, 0);
  };
  if (moved(0, (left + right) / 2) || moved(1, (bottom + top) / 2)) {
    throw new IllustratorUnsupportedFeatureError('a radial gradient must be centred on the outline bounds', 'illustrator-gradient');
  }
  const matrix = [radius, 0, 0, -radius, cx, cy].map(value => formatNativeNumber(value));
  return { extent, bg: `0 0 0 ${formatNativeNumber(radius / extent)} 1 0 0 1 0 0 1 Bg`, xm: `${matrix.join(' ')} Bm` };
};
