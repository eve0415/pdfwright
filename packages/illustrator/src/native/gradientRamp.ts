import type { Coordinate, Point, Subpath } from '../model/illustratorDocument.ts';
import type { Outline, XY } from '../model/rampExtent.ts';

import { deterministicAtanDegrees } from '@pdfwright/core';

import { coordinateNumber } from '../model/coordinateNumber.ts';
import { cubicSegments } from '../model/cubicSegments.ts';
import { rampExtent } from '../model/rampExtent.ts';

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

/** A ramp's numbers in the native copy: the extent of the path along it, the operands of its `Bg` line and its `Xm` line. */
export interface GradientRamp {
  /** The extent of the path's outline along the ramp, in points. */
  readonly extent: number;
  /** What follows the gradient's name on the `Bg` line. */
  readonly bg: string;
  /** The whole `Xm` line. */
  readonly xm: string;
}

/**
 * The `Bg` and `Xm` numbers of a linear gradient from `start` to `end` on a path of one subpath, from the numbers the native copy stores for its points and ends, or undefined when the ends coincide or the path has no extent along the ramp.
 *
 * With d the unit direction from S to E and [lo, hi] the range of P·d over the outline, the extent is L = hi − lo, and the `Bg` line gives the ramp from x = (S·d − lo) / L to x + |E − S| / L, in units of L along a frame whose x axis is the ramp, at the angle of E − S in (−180, 180] degrees. The `Xm` matrix [L·dx, L·dy, −L·dy, L·dx, Ox, Oy] maps that frame onto native coordinates, with its origin O = S − x·L·d taken with x as written, so that it maps (x, 0) back onto S and (x + length, 0) onto E. The Adobe Illustrator File Format Specification (1998) defines `Bb`, `Bg` and `BB` but not `Xm`, whose reading here is not confirmed by a save.
 *
 * Read back, the ends are off by what the written digits lose. With ε = 5e-11, half a unit of the ten fractional digits written, every written number is off by at most ε; the ends recovered as Xm·(x, 0) and Xm·(x + length, 0) are then off by at most ε·(|x| + 1) and ε·(L + |x + length| + 1), beyond the binary rounding of the products, under 1e-11 at these magnitudes. On the canvas of 16,383 pt per axis the outline's extent and the distance between two points are at most D = 16,383·√2 ≈ 23,170 pt, so with an extent L of at least 1 pt, |x| ≤ D and |x + length| ≤ 2D, and both errors stay below 5e-11 × 69,511 ≈ 3.5e-6 pt; turning the native end into a model one rounds once more, by at most ε. Ends on a grid of 0.0001 pt, whose half unit is 5e-5 pt, more than 14 times that, are therefore recovered exactly by rounding to the grid, and read then write gives the same lines.
 */
export const gradientRamp = (subpath: Subpath, start: Point, end: Point, offset: NativeOffset): GradientRamp | undefined => {
  const [sx, sy] = storedPoint(start, offset);
  const [ex, ey] = storedPoint(end, offset);
  const vx = ex - sx;
  const vy = ey - sy;
  const distance = Math.sqrt(vx * vx + vy * vy);
  if (!(distance > 0)) {
    return undefined;
  }
  const dx = vx / distance;
  const dy = vy / distance;
  const [low, high] = rampExtent(storedOutline(subpath, offset), dx, dy);
  const extent = high - low;
  if (!(extent > 0)) {
    return undefined;
  }
  const origin = formatNativeNumber((sx * dx + sy * dy - low) / extent);
  const length = formatNativeNumber(distance / extent);
  // The kernel gives [0, 360), which subtracting 360 above 180 takes into (−180, 180] exactly (Sterbenz's lemma).
  const degrees = deterministicAtanDegrees(vy, vx);
  const angle = formatNativeNumber(degrees > 180 ? degrees - 360 : degrees);
  const scale = Number(origin) * extent;
  const matrix = [extent * dx, extent * dy, -extent * dy, extent * dx, sx - scale * dx, sy - scale * dy].map(value => formatNativeNumber(value));
  return { extent, bg: `${origin} 0 ${angle} ${length} 1 0 0 1 0 0 1 Bg`, xm: `${matrix.join(' ')} Xm` };
};
