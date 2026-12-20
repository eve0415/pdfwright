import type { Vector } from '../geometry/bounds.ts';
import type { DashPattern, LineJoin, PathGeometry, Point } from '../model/illustratorDocument.ts';
import type { AffineMatrix } from './convertPageToItems.ts';

import { miterTip, subpathCorners } from '../geometry/bounds.ts';
import { coordinateNumber } from '../model/coordinateNumber.ts';

/** The accuracy every conversion keeps at the output, in points. */
export const ACCURACY = 0.01;

/** ISO 32000-1:2008, 8.3.4: the product of two matrices, `first` applied first. */
export const compose = (first: AffineMatrix, second: AffineMatrix): AffineMatrix => {
  const [a, b, c, d, e, f] = first;
  const [p, q, r, s, t, u] = second;
  return [a * p + b * r, a * q + b * s, c * p + d * r, c * q + d * s, e * p + f * r + t, e * q + f * s + u];
};

/** The sum and the difference of the singular values σ1 ≥ σ2 of the matrix's linear part, from (σ1 ± σ2)² = (a ± d)² + (b ∓ c)² where its determinant is positive, and the other way round for a mirror: a matrix that turns, mirrors and scales both axes alike has a difference of 0, or of its own rounding. */
export const singularValues = ([a, b, c, d]: AffineMatrix): { readonly sum: number; readonly difference: number } => {
  const turned = Math.sqrt((a + d) * (a + d) + (b - c) * (b - c));
  const mirrored = Math.sqrt((a - d) * (a - d) + (b + c) * (b + c));
  return { sum: Math.max(turned, mirrored), difference: Math.min(turned, mirrored) };
};

/** The width a stroke of `width` drawn under `matrix` is written at, the mean of its pen's two axes, or undefined where `matrix` makes the pen an ellipse whose edge moves by more than 0.01 pt between those axes (ISO 32000-1:2008, 8.4.3.2). */
export const penWidth = (width: number, matrix: AffineMatrix): number | undefined => {
  const { sum, difference } = singularValues(matrix);
  return (width * difference) / 4 > ACCURACY ? undefined : (width * sum) / 2;
};

/** A dash drawn under `matrix`, its lengths and phase, which the user space measures (ISO 32000-1:2008, 8.4.3.6), multiplied by the mean of the matrix's two scales, as `penWidth` multiplies the width. */
export const scaledDash = ({ array, phase }: DashPattern, matrix: AffineMatrix): DashPattern => {
  const scale = singularValues(matrix).sum / 2;
  return { array: array.map(length => coordinateNumber(length) * scale), phase: coordinateNumber(phase) * scale };
};

// The shortest positive and the longest length of each dash array read so far.
const ranges = new WeakMap<ReadonlyArray<number>, readonly [number, number]>();

/** The shortest positive and the longest length of a dash array, which decide whether the writer takes all of them; each array is read once, since the walk shares one between every stroke it is set for (CWE-407). */
export const dashRange = (array: ReadonlyArray<number>): readonly [number, number] => {
  let range = ranges.get(array);
  if (range === undefined) {
    let [shortest, longest] = [Number.POSITIVE_INFINITY, 0];
    for (const length of array) {
      shortest = length > 0 ? Math.min(shortest, length) : shortest;
      longest = Math.max(longest, length);
    }
    range = [shortest, longest];
    ranges.set(array, range);
  }
  return range;
};

const distance = ([x, y]: Point, [u, v]: Point): number => {
  const dx = coordinateNumber(u) - coordinateNumber(x);
  const dy = coordinateNumber(v) - coordinateNumber(y);
  return Math.sqrt(dx * dx + dy * dy);
};

// Whether `scaledDash` puts every end of every dash within 0.01 pt of where `matrix` draws it along `geometry`, the stroked path as `matrix` maps it.
// Scales σ1 ≥ σ2 stretch a path by between σ2 and σ1 depending on its direction, so an end that lies t along a subpath in user space, at each of which the pattern starts anew (ISO 32000-1:2008, 8.4.3.6), moves by at most t(σ1 − σ2)/2 from the mean's, and a subpath T long as mapped has t at most T/σ2. T is taken as the length of the control polygon, which is never shorter than the curve.
const keepsDashes = (geometry: PathGeometry, { sum, difference }: ReturnType<typeof singularValues>): boolean =>
  geometry.subpaths.every(({ start, segments, closed }) => {
    let length = 0;
    let at = start;
    const go = (...points: ReadonlyArray<Point>): void => {
      for (const point of points) {
        length += distance(at, point);
        at = point;
      }
    };
    for (const segment of segments) {
      if (segment.kind === 'curve') {
        go(segment.control1, segment.control2);
      } else if (segment.kind === 'quadratic') {
        go(segment.control);
      }
      go(segment.to);
    }
    if (closed !== false) {
      go(start);
    }
    return length * difference <= ACCURACY * (sum - difference);
  });

const unit = ([x, y]: Vector): Vector => {
  const length = Math.sqrt(x * x + y * y);
  return [x / length, y / length];
};

const dot = ([x, y]: Vector, [u, v]: Vector): number => x * u + y * v;

// A line that bounds a stroke: a point on it, and its normal, which points out of the stroke.
type Edge = readonly [point: Vector, normal: Vector];

// The line through `point` along `direction`, its normal pointing away from the corner at 0 0.
const edge = (point: Vector, [x, y]: Vector): Edge => [point, dot([-y, x], point) < 0 ? [y, -x] : [-y, x]];

// The outer side of a stroke near a corner at 0 0: its miter tip, or undefined where the join bevels, and the lines that bound it there.
interface OuterSide {
  readonly tip: Vector | undefined;
  readonly edges: ReadonlyArray<Edge>;
}

// The outer side of a stroke `radius` wide on each side of a corner at 0 0 turning from `incoming` to `outgoing`, as `map` takes it to model space, or undefined where the path goes straight on. ISO 32000-1:2008, 8.4.3.2: near the corner the outline follows the edge of each segment, `radius` from it; 8.4.3.5: the miter join extends the two edges to the tip where they meet, or bevels across their ends where the miter ratio passes `limit`.
const outerSide = (incoming: Vector, outgoing: Vector, radius: number, limit: number, map: (vector: Vector) => Vector): OuterSide | undefined => {
  const miter = miterTip({ incoming, outgoing }, radius);
  if (miter === undefined) {
    return undefined;
  }
  // Where the edge of the segment along a direction ends at the corner, on the side of the tip.
  const end = ([x, y]: Vector): Vector => {
    const toward = -y * miter.tip[0] + x * miter.tip[1] < 0 ? -radius : radius;
    return map([-y * toward, x * toward]);
  };
  const [first, second] = [end(incoming), end(outgoing)];
  const edges = [edge(first, map(incoming)), edge(second, map(outgoing))];
  return miter.ratio > limit
    ? { tip: undefined, edges: [...edges, edge(first, [second[0] - first[0], second[1] - first[1]])] }
    : { tip: map(miter.tip), edges };
};

// How far `tip` lies from where the line from the corner through it leaves `other`: it crosses each edge whose normal n faces it at (n · p) / (n · tip) times the tip, and leaves at the nearest crossing.
const alongMiter = (tip: Vector, other: OuterSide): number => {
  const length = Math.sqrt(dot(tip, tip));
  let exit = Number.POSITIVE_INFINITY;
  for (const [point, normal] of other.edges) {
    const toward = dot(normal, tip);
    if (toward > 0) {
      exit = Math.min(exit, (dot(normal, point) * length) / toward);
    }
  }
  return Math.abs(length - exit);
};

// Whether a pen of one scale joins every corner of `geometry`, the stroked path as `matrix` maps it, as the pen `matrix` maps does, within 0.01 pt. A corner is kept where both miters reach at most 0.01 pt past their bevels, where both strokes miter and their tips lie within 0.01 pt of each other, or where each mitered tip lies within 0.01 pt of the other stroke's outline along the line from the corner through it, so that a tip sliding along the stroke's own edge does not count as moved; a beveled stroke has no tip there, and its bevel bounds its outline. The distance is taken along the miter because a right angle 1 pt wide at 1 by 0.97 has each tip 0.0075 pt from the other outline at the nearest point, as near as its straight edges, while its tips lie 0.0106 pt apart, and the tip-to-tip test stays because the distance along the miter overstates the painted move at sharp corners, where a sideways offset of the tip is multiplied along a narrow wedge. ISO 32000-1:2008, 8.4.3.5: a corner is mitered or beveled by the angle between its segments in user space, where the source measures it, while the written stroke measures it as mapped.
const keepsMiters = (geometry: PathGeometry, width: number, limit: number, matrix: AffineMatrix): boolean => {
  const [a, b, c, d] = matrix;
  const determinant = a * d - b * c;
  const toUser = ([x, y]: Vector): Vector => unit([(d * x - c * y) / determinant, (a * y - b * x) / determinant]);
  const radius = (width * singularValues(matrix).sum) / 4;
  const map = ([x, y]: Vector): Vector => [a * x + c * y, b * x + d * y];
  // How far a join reaches past the bevel, which lies half the width over the ratio from the corner: nothing where the path goes straight on or is beveled.
  const spike = (miter: ReturnType<typeof miterTip>): number => (miter === undefined || miter.ratio > limit ? 0 : radius * (miter.ratio - 1 / miter.ratio));
  return geometry.subpaths.every(subpath =>
    subpathCorners(subpath).every(({ incoming, outgoing }) => {
      const [userIncoming, userOutgoing] = [toUser(incoming), toUser(outgoing)];
      const source = miterTip({ incoming: userIncoming, outgoing: userOutgoing }, width / 2);
      const written = miterTip({ incoming, outgoing }, radius);
      if (spike(source) <= ACCURACY && spike(written) <= ACCURACY) {
        return true;
      }
      if (
        source !== undefined &&
        written !== undefined &&
        source.ratio <= limit &&
        written.ratio <= limit &&
        distance(map(source.tip), written.tip) <= ACCURACY
      ) {
        return true;
      }
      const sourceSide = outerSide(userIncoming, userOutgoing, width / 2, limit, map);
      const writtenSide = outerSide(incoming, outgoing, radius, limit, vector => vector);
      return (
        sourceSide !== undefined &&
        writtenSide !== undefined &&
        (sourceSide.tip === undefined || alongMiter(sourceSide.tip, writtenSide) <= ACCURACY) &&
        (writtenSide.tip === undefined || alongMiter(writtenSide.tip, sourceSide) <= ACCURACY)
      );
    }),
  );
};

// The unevenness, as a part of a matrix's scale, that rounding in composing matrices leaves in one that scales both axes alike.
const ROUNDING = 2 ** -40;

interface StrokeLine {
  readonly width: number;
  readonly join: LineJoin;
  readonly miterLimit: number;
  readonly dash: ReadonlyArray<unknown>;
}

/** Whether the path a stroke is drawn along decides if `matrix` moves its joins or dashes: not under a matrix that scales both axes alike, nor for a solid line without miter joins of some width. */
export const dependsOnPath = ({ width, join, dash }: StrokeLine, matrix: AffineMatrix): boolean => {
  const { sum, difference } = singularValues(matrix);
  return difference > sum * ROUNDING && (dash.length > 0 || (join === 'miter' && width > 0));
};

/** Whether a stroke of one scale, `penWidth` wide and dashed by `scaledDash`, keeps every dash end within 0.01 pt of where the pen of `matrix` draws it along `geometry`, the stroked path as `matrix` maps it, and every miter join by one of three tests: both miters reach at most 0.01 pt past their bevels, both strokes miter and their tips lie within 0.01 pt of each other, or each mitered tip lies within 0.01 pt of the other stroke's outline along the line from the corner through it (ISO 32000-1:2008, 8.4.3.5); `line` is in user space. */
export const keepsStroke = (geometry: PathGeometry, line: StrokeLine, matrix: AffineMatrix): boolean =>
  !dependsOnPath(line, matrix) ||
  ((line.dash.length === 0 || keepsDashes(geometry, singularValues(matrix))) &&
    (line.join !== 'miter' || line.width === 0 || keepsMiters(geometry, line.width, line.miterLimit, matrix)));
