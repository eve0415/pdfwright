import type { DevicePath, FlatPath, FlatSubpath, GeometryWork, Point } from './path.ts';

import { ResourceLimitError } from '../error/resourceLimitError.ts';

import { MAX_PATH_SEGMENTS, PATH_TOLERANCE, PathSegments, checkPoint } from './path.ts';

const MAX_DEPTH = 16;

interface FlattenLimits {
  /** Maximum bisections along a branch of a cubic, at most 16 by default. */
  readonly maxDepth?: number;
  /** Maximum emitted line and close segments in a path, at most 65,536 by default. */
  readonly maxSegments?: number;
}

const midpoint = (a: Point, b: Point): Point => ({ x: a.x / 2 + b.x / 2, y: a.y / 2 + b.y / 2 });

const nearChord = (point: Point, from: Point, length: number, ux: number, uy: number): boolean => {
  const dx = point.x - from.x;
  const dy = point.y - from.y;
  const projection = Math.max(0, Math.min(length, dx * ux + dy * uy));
  const x = dx - projection * ux;
  const y = dy - projection * uy;
  return x * x + y * y <= PATH_TOLERANCE * PATH_TOLERANCE;
};

const flatEnough = (a: Point, b: Point, c: Point, d: Point): boolean => {
  const dx = d.x - a.x;
  const dy = d.y - a.y;
  const scale = Math.max(Math.abs(dx), Math.abs(dy));
  const x = scale === 0 ? 0 : dx / scale;
  const y = scale === 0 ? 0 : dy / scale;
  const length = Math.sqrt(x * x + y * y) || 1;
  return nearChord(b, a, scale * length, x / length, y / length) && nearChord(c, a, scale * length, x / length, y / length);
};

// Distance to the finite chord is convex, so the control points bound the whole cubic's deviation.
const cubic = (emit: (end: Point) => void, a: Point, b: Point, c: Point, d: Point, remaining: number): void => {
  if (flatEnough(a, b, c, d)) {
    emit(d);
    return;
  }
  if (remaining === 0) {
    throw new ResourceLimitError('flatten-depth', 'A cubic exceeds the flattening depth at a tolerance of one tenth of a pixel.');
  }
  const ab = midpoint(a, b);
  const bc = midpoint(b, c);
  const cd = midpoint(c, d);
  const abc = midpoint(ab, bc);
  const bcd = midpoint(bc, cd);
  const middle = midpoint(abc, bcd);
  cubic(emit, a, ab, abc, middle, remaining - 1);
  cubic(emit, middle, bcd, cd, d, remaining - 1);
};

/** Bisects cubics to within one tenth of a device pixel, retaining one point per emitted line and one stack frame per subdivision level, and adding each emitted segment to `work` as it is emitted. */
export const flattenPath = (path: DevicePath, { maxDepth = MAX_DEPTH, maxSegments = MAX_PATH_SEGMENTS }: FlattenLimits = {}, work?: GeometryWork): FlatPath => {
  if (
    !Number.isInteger(maxDepth) ||
    maxDepth < 0 ||
    maxDepth > MAX_DEPTH ||
    !Number.isInteger(maxSegments) ||
    maxSegments < 0 ||
    maxSegments > MAX_PATH_SEGMENTS
  ) {
    throw new RangeError('Invalid flattening limits.');
  }
  const subpaths: Array<FlatSubpath> = [];
  const budget = new PathSegments(maxSegments, work);
  for (const { start, segments, closed } of path.subpaths) {
    if (segments.length === 0 && !closed) {
      continue;
    }
    checkPoint(start);
    if (closed) {
      budget.add();
    }
    const points: Array<Point> = [];
    const emit = (end: Point): void => {
      budget.add();
      points.push(end);
    };
    let from = start;
    for (const segment of segments) {
      checkPoint(segment.end);
      if (segment.kind === 'line') {
        emit(segment.end);
      } else {
        checkPoint(segment.first);
        checkPoint(segment.second);
        cubic(emit, from, segment.first, segment.second, segment.end, maxDepth);
      }
      from = segment.end;
    }
    subpaths.push({ start, points, closed });
  }
  return { fillRule: path.fillRule, subpaths };
};
