import type { Bounds, DevicePath, FlatPath, FlatSubpath, GeometryWork, HeldRecords, PathSegment, PathSubpath, Point } from './path.ts';

import { ResourceLimitError } from '../error/resourceLimitError.ts';

import { FLAT_SUBPATH_BYTES, HELD_SEGMENT_BYTES, MAX_PATH_SEGMENTS, SUBPATH_POINT_BYTES, SUBPATH_RECORD_BYTES, checkPoint, samePoint } from './path.ts';

const inside = ({ x, y }: Point, box: Bounds): boolean => x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;

const project = ({ x, y }: Point, box: Bounds): Point => ({
  x: Math.min(box.right, Math.max(box.left, x)),
  y: Math.min(box.bottom, Math.max(box.top, y)),
});

// Every control point strictly beyond one side puts the cubic, its chord and every curve between them in that open half-plane.
const beyondOneSide = (points: ReadonlyArray<Point>, box: Bounds): boolean =>
  points.every(({ x }) => x < box.left) ||
  points.every(({ x }) => x > box.right) ||
  points.every(({ y }) => y < box.top) ||
  points.every(({ y }) => y > box.bottom);

const straddles = (from: number, to: number, side: number): boolean => (from < side && to > side) || (from > side && to < side);

// Below 2^30 in magnitude, the rounding of the interpolation below moves a crossing by less than 1e-5 units.
const EXACT_ABOVE = 1_073_741_824;

const bits = new DataView(new ArrayBuffer(Float64Array.BYTES_PER_ELEMENT));

interface Dyadic {
  readonly mantissa: bigint;
  readonly exponent: number;
}

/** Splits a finite double into an integer and a power of two, exactly: value = mantissa × 2^exponent. */
const dyadic = (value: number): Dyadic => {
  bits.setFloat64(0, value);
  const high = bits.getUint32(0);
  const biased = (high >>> 20) & 0x7_ff;
  const fraction = (BigInt(high & 0xf_ff_ff) << 32n) | BigInt(bits.getUint32(4));
  const magnitude = biased === 0 ? fraction : fraction | (1n << 52n);
  return { mantissa: high >>> 31 === 1 ? -magnitude : magnitude, exponent: (biased === 0 ? 1 : biased) - 1075 };
};

const bitLength = (value: bigint): number => (value < 0n ? -value : value).toString(2).length;

const powerOfTwo = (exponent: number): number => {
  let value = 1;
  for (let step = exponent; step > 0; step--) {
    value *= 2;
  }
  for (let step = exponent; step < 0; step++) {
    value /= 2;
  }
  return value;
};

/**
 * Returns the coordinate, along the other axis, where the line from one point to another crosses the side line, which the points straddle.
 * Interpolating in doubles cancels two terms the size of the end points, so a crossing between end points near 1e17 would move by about 10 units.
 * Beyond 2^30 the crossing (fy × (tx − side) + ty × (side − fx)) / (tx − fx) is computed exactly in integers scaled by a common power of two and rounded once more than a double's precision.
 */
const crossingAt = (fx: number, fy: number, tx: number, ty: number, side: number): number => {
  // The end with the smaller coordinate along the axis comes first, so that a line and its reverse cross at the same rounded point.
  if (fx > tx) {
    return crossingAt(tx, ty, fx, fy, side);
  }
  if (Math.max(Math.abs(fx), Math.abs(fy), Math.abs(tx), Math.abs(ty)) <= EXACT_ABOVE) {
    return fy + ((side - fx) * (ty - fy)) / (tx - fx);
  }
  const values = [fx, fy, tx, ty, side].map(dyadic);
  const scale = Math.min(...values.map(({ exponent }) => exponent));
  const [x0, y0, x1, y1, s] = values.map(({ mantissa, exponent }) => mantissa << BigInt(exponent - scale));
  if (x0 === undefined || y0 === undefined || x1 === undefined || y1 === undefined || s === undefined) {
    return fy;
  }
  const numerator = y0 * (x1 - s) + y1 * (s - x0);
  const denominator = x1 - x0;
  // A quotient of 64 to 66 bits keeps the truncation below the final rounding to 53 bits.
  const shift = 64 + bitLength(denominator) - bitLength(numerator);
  const quotient = shift >= 0 ? (numerator << BigInt(shift)) / denominator : numerator / (denominator << BigInt(-shift));
  return Number(quotient) * powerOfTwo(scale - shift);
};

/**
 * Splits the line where it crosses the lines that extend the box's sides, so that each piece lies in one of the nine closed regions they bound.
 * Projection onto the box is affine on each region, so projecting a piece's end points projects the whole piece.
 */
const clippedLine = (from: Point, to: Point, box: Bounds): ReadonlyArray<Point> => {
  const cuts: Array<Point> = [];
  for (const side of [box.left, box.right]) {
    if (straddles(from.x, to.x, side)) {
      cuts.push({ x: side, y: crossingAt(from.x, from.y, to.x, to.y, side) });
    }
  }
  for (const side of [box.top, box.bottom]) {
    if (straddles(from.y, to.y, side)) {
      cuts.push({ x: crossingAt(from.y, from.x, to.y, to.x, side), y: side });
    }
  }
  // The coordinate that changes more along the line orders its points.
  const axis = Math.abs(to.x / 2 - from.x / 2) >= Math.abs(to.y / 2 - from.y / 2) ? 'x' : 'y';
  const direction = to[axis] > from[axis] ? 1 : -1;
  cuts.sort((a, b) => (a[axis] - b[axis]) * direction);
  return [...cuts.map(point => project(point, box)), project(to, box)];
};

// Projects one subpath of `count` segments, read through `segmentAt`, onto the box as guardBandPath describes, giving each segment it makes to `push` in order, and returns its start point.
const guardSegments = (start: Point, count: number, segmentAt: (index: number) => PathSegment, box: Bounds, push: (segment: PathSegment) => void): Point => {
  const kept = (segment: PathSegment | undefined, from: Point): segment is Extract<PathSegment, { kind: 'cubic' }> =>
    segment?.kind === 'cubic' && !beyondOneSide([from, segment.first, segment.second, segment.end], box);
  // A kept cubic starts at its own start point, and a projected line starts at the projection of it.
  const head = count > 0 && kept(segmentAt(0), start) ? start : project(start, box);
  let pen = head;
  const lineTo = (end: Point): void => {
    if (!samePoint(pen, end)) {
      push({ kind: 'line', end });
      pen = end;
    }
  };
  const line = (from: Point, to: Point): void => {
    lineTo(project(from, box));
    for (const end of clippedLine(from, to, box)) {
      lineTo(end);
    }
  };
  let from = start;
  for (let index = 0; index < count; index++) {
    const segment = segmentAt(index);
    if (kept(segment, from)) {
      lineTo(from);
      push(segment);
      pen = segment.end;
    } else {
      line(from, segment.end);
    }
    from = segment.end;
  }
  // ISO 32000-1:2008, 8.5.3.3.1: filling closes every subpath with a line, which is written out where projection changes it.
  if (!inside(from, box) || !inside(start, box)) {
    line(from, start);
    lineTo(head);
  }
  return head;
};

const subpathInside = ({ start, segments }: PathSubpath, box: Bounds): boolean =>
  inside(start, box) &&
  segments.every(segment => inside(segment.end, box) && (segment.kind === 'line' || (inside(segment.first, box) && inside(segment.second, box))));

// A subpath's guard band copy, each segment it makes taken through `held` before it is kept: a line and its projected end point, or the slot of a kept cubic. The segments are kept in an array of their own number, so that the copy holds none of the spare slots of the array they were gathered in.
const guardSubpath = (subpath: PathSubpath, box: Bounds, held: HeldRecords | undefined): PathSubpath => {
  if (subpathInside(subpath, box)) {
    return subpath;
  }
  const { start, segments, closed } = subpath;
  held?.reserve(SUBPATH_POINT_BYTES + SUBPATH_RECORD_BYTES);
  const output: Array<PathSegment> = [];
  const head = guardSegments(
    start,
    segments.length,
    index => segments[index] ?? { kind: 'line', end: start },
    box,
    segment => {
      held?.reserve(segment.kind === 'line' ? SUBPATH_POINT_BYTES + SUBPATH_RECORD_BYTES : SUBPATH_RECORD_BYTES);
      output.push(segment);
    },
  );
  return { start: head, segments: output.slice(), closed };
};

// A flat subpath projected onto the box as a subpath of its lines would be, taken through `held` at FLAT_SUBPATH_BYTES and each point it keeps at HELD_SEGMENT_BYTES before it is kept.
const guardPoints = (subpath: FlatSubpath, box: Bounds, held: HeldRecords | undefined): FlatSubpath => {
  const { start, points, closed } = subpath;
  held?.reserve(FLAT_SUBPATH_BYTES);
  const output: Array<Point> = [];
  const head = guardSegments(
    start,
    points.length,
    index => ({ kind: 'line', end: points[index] ?? start }),
    box,
    segment => {
      held?.reserve(HELD_SEGMENT_BYTES);
      output.push(segment.end);
    },
  );
  return { start: head, points: output, closed };
};

const flatInside = ({ start, points }: FlatSubpath, box: Bounds): boolean => {
  if (!inside(start, box)) {
    return false;
  }
  for (let i = 0; i < points.length; i++) {
    const point = points[i];
    if (point !== undefined && !inside(point, box)) {
      return false;
    }
  }
  return true;
};

const checkGuard = ({ left, top, right, bottom }: Bounds): void => {
  if (!Number.isFinite(left) || !Number.isFinite(top) || !Number.isFinite(right) || !Number.isFinite(bottom) || right < left || bottom < top) {
    throw new RangeError('A guard box must have finite, ordered sides.');
  }
};

/**
 * Returns a fill or clip path whose coordinates lie within the guard box, except for kept cubics and the lines that join them, with the winding number of every point inside the box unchanged.
 * A cubic whose four control points all lie beyond one side of the box becomes its chord, and every line, the implicit closing line included, is projected onto the box piece by piece; other cubics are kept as they are, joined to the projected lines by lines between a point and its projection.
 * The winding number is kept because each moved point travels along the segment to its projection, which never enters the box's open interior, so the path's deformation never crosses an interior point; a replaced cubic and its chord stay in an open half-plane outside the box while one deforms into the other.
 * A box equal to the page's pixel box would suffice, but one device pixel of margin on every side keeps the projected edges off the pixels the page writes, so that they add only whole-pixel winding.
 * A path whose points all lie inside the box is returned as it is.
 * Projected edges can run back and forth along the box's sides, so the coverage mode is decided on the path before it is guarded; the winding inside the box, and so either mode's coverage there, is unchanged.
 * A line with a coordinate beyond 2^30 in magnitude has its crossings with the side lines computed exactly, in integers of up to about 2,100 bits.
 * Each subpath it changes is taken through `held` before it is kept: SUBPATH_POINT_BYTES and SUBPATH_RECORD_BYTES for the subpath and for each line it makes, and SUBPATH_RECORD_BYTES for each cubic it keeps.
 * Throws RangeError for a non-finite coordinate or a box with non-finite or unordered sides.
 */
export const guardBandPath = (path: DevicePath, guard: Bounds, held?: HeldRecords): DevicePath => {
  checkGuard(guard);
  let allInside = true;
  const { subpaths: input } = path;
  for (let s = 0; s < input.length; s++) {
    const subpath = input[s];
    if (subpath === undefined) {
      continue;
    }
    const { start, segments } = subpath;
    checkPoint(start);
    if (allInside && !inside(start, guard)) {
      allInside = false;
    }
    for (let i = 0; i < segments.length; i++) {
      const segment = segments[i];
      if (segment === undefined) {
        continue;
      }
      checkPoint(segment.end);
      if (allInside && !inside(segment.end, guard)) {
        allInside = false;
      }
      if (segment.kind === 'cubic') {
        checkPoint(segment.first);
        checkPoint(segment.second);
        if (allInside && (!inside(segment.first, guard) || !inside(segment.second, guard))) {
          allInside = false;
        }
      }
    }
  }
  if (allInside) {
    return path;
  }
  const subpaths = input.map(subpath => guardSubpath(subpath, guard, held));
  return { subpaths, fillRule: path.fillRule };
};

const chargeFlatSegments = (subpaths: ReadonlyArray<FlatSubpath>, work: GeometryWork | undefined): void => {
  let used = 0;
  for (let s = 0; s < subpaths.length; s++) {
    const subpath = subpaths[s];
    if (subpath === undefined) {
      continue;
    }
    const { points, closed } = subpath;
    if (points.length === 0 && !closed) {
      continue;
    }
    used += points.length + (closed ? 1 : 0);
    if (used > MAX_PATH_SEGMENTS) {
      if (work !== undefined) {
        work.segments += MAX_PATH_SEGMENTS + 1;
      }
      throw new ResourceLimitError('render-path-segments', `A flattened path exceeds ${String(MAX_PATH_SEGMENTS)} segments.`);
    }
  }
  if (work !== undefined) {
    work.segments += used;
  }
};

/**
 * Projects a flat fill path onto the guard box as guardBandPath projects the path of its lines, and adds to `work` the segments flattenPath would emit flattening that projection, a throw of its 65,536-segment limit included, without making a flattened copy: a subpath whose points all lie inside the box is kept as it is.
 * Each subpath it projects is taken through `work.held` at FLAT_SUBPATH_BYTES, and each point it keeps at HELD_SEGMENT_BYTES, before it is kept.
 * Throws RangeError for a non-finite coordinate or a box with non-finite or unordered sides, and ResourceLimitError `render-path-segments` where flattening the projection would.
 */
export const guardBandFlat = (path: FlatPath, guard: Bounds, work?: GeometryWork): FlatPath => {
  checkGuard(guard);
  let allInside = true;
  const { subpaths: input } = path;
  for (let s = 0; s < input.length; s++) {
    const subpath = input[s];
    if (subpath === undefined) {
      continue;
    }
    const { start, points } = subpath;
    checkPoint(start);
    if (allInside && !inside(start, guard)) {
      allInside = false;
    }
    for (let i = 0; i < points.length; i++) {
      const point = points[i];
      if (point === undefined) {
        continue;
      }
      checkPoint(point);
      if (allInside && !inside(point, guard)) {
        allInside = false;
      }
    }
  }
  if (allInside) {
    chargeFlatSegments(input, work);
    return path;
  }
  const subpaths = input.map(subpath => (flatInside(subpath, guard) ? subpath : guardPoints(subpath, guard, work?.held)));
  chargeFlatSegments(subpaths, work);
  return { subpaths, fillRule: path.fillRule };
};

/**
 * Returns a flat fill path clipped to `box`, which a clip's rectangle gives (ISO 32000-1:2008, 8.5.4): every line, the implicit closing line included, is projected onto the box piece by piece as guardBandPath projects lines, so that the path's winding number is unchanged at every point inside the box and zero at every point outside it.
 * The path then covers exactly the part of its inside that lies in the box, so that a pixel on a fractional side of the box is covered by the area of that part rather than by a product of the path's coverage and the box's.
 * A subpath whose points all lie inside the box is kept as it is, and so is a path all of whose subpaths are.
 * Each line can gain up to four points where it crosses the side lines, so the result is undefined when it would hold more than 65,536 line and close segments, the most a flattened path holds; clipping stops at the subpath that passes them.
 * When clipping changes the path, or stops, the segments of the subpaths it went through, the one that passed the limit included, are added to `work.segments`; a path returned unchanged adds nothing.
 * Each subpath clipping changes is taken through `work.held` at FLAT_SUBPATH_BYTES, and each point it keeps at HELD_SEGMENT_BYTES, before it is kept.
 */
export const clipToBox = (path: FlatPath, box: Bounds, work?: GeometryWork): FlatPath | undefined => {
  const { subpaths: input } = path;
  let unclippedSegments = 0;
  let firstOutside = -1;
  for (let s = 0; s < input.length; s++) {
    const subpath = input[s];
    if (subpath === undefined) {
      continue;
    }
    if (!flatInside(subpath, box)) {
      firstOutside = s;
      break;
    }
    unclippedSegments += subpath.points.length + (subpath.closed ? 1 : 0);
    if (unclippedSegments > MAX_PATH_SEGMENTS) {
      if (work !== undefined) {
        work.segments += unclippedSegments;
      }
      return undefined;
    }
  }
  if (firstOutside < 0) {
    return path;
  }
  const subpaths: Array<FlatSubpath> = input.slice(0, firstOutside);
  let segments = unclippedSegments;
  for (let s = firstOutside; s < input.length; s++) {
    const subpath = input[s];
    if (subpath === undefined) {
      continue;
    }
    const kept = flatInside(subpath, box) ? subpath : guardPoints(subpath, box, work?.held);
    segments += kept.points.length + (kept.closed ? 1 : 0);
    if (segments > MAX_PATH_SEGMENTS) {
      if (work !== undefined) {
        work.segments += segments;
      }
      return undefined;
    }
    subpaths.push(kept);
  }
  if (work !== undefined) {
    work.segments += segments;
  }
  return { subpaths, fillRule: path.fillRule };
};
