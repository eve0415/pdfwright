import type { DevicePath, FillRule, FlatPath, FlatSubpath, GeometryWork, HeldRecords, Point } from './path.ts';

import { ResourceLimitError } from '../error/resourceLimitError.ts';

import { FLAT_SUBPATH_BYTES, MAX_PATH_SEGMENTS, PATH_TOLERANCE, PathSegments, SMOOTH_RANGE_BYTES, checkPoint } from './path.ts';

const MAX_DEPTH = 16;

interface FlattenOptions {
  /** Maximum bisections along a branch of a cubic, at most 16 by default. */
  readonly maxDepth?: number;
  /** Maximum emitted line and close segments in a path, at most 65,536 by default. */
  readonly maxSegments?: number;
  /** Whether each subpath marks, in `smooth`, the points a cubic puts inside itself, for a stroke to connect there without a join; off by default. */
  readonly curveVertices?: boolean;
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

/**
 * Flattens a path given one subpath and one segment at a time, as flattenPath flattens a path it is given whole, so that a caller can feed it points it maps as it reads them without making the path's segment records.
 * Each subpath is begun with its start point, whether it is closed and how many lines and curves it has: one with none that is not closed is skipped, as flattenPath skips it, and its segments, if any are given, are not read.
 */
export class Flattener {
  private readonly subpaths: Array<FlatSubpath> = [];
  private readonly budget: PathSegments;
  private readonly maxDepth: number;
  private readonly held: HeldRecords | undefined;
  private readonly curveVertices: boolean;
  private points: Array<Point> | undefined;
  private smooth: Array<number> | undefined;
  private from: Point = { x: 0, y: 0 };
  private readonly emit = (end: Point): void => {
    this.budget.add();
    this.points?.push(end);
  };

  constructor({ maxDepth = MAX_DEPTH, maxSegments = MAX_PATH_SEGMENTS, curveVertices = false }: FlattenOptions = {}, work?: GeometryWork) {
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
    this.maxDepth = maxDepth;
    this.budget = new PathSegments(maxSegments, work);
    this.held = work?.held;
    this.curveVertices = curveVertices;
  }

  /** Begins a subpath at `start`, closed or not, of `segments` lines and curves. */
  subpath(start: Point, closed: boolean, segments: number): void {
    if (segments === 0 && !closed) {
      this.points = undefined;
      return;
    }
    checkPoint(start);
    // A closing segment keeps no point of its own.
    if (closed) {
      this.budget.add(1, false);
    }
    this.held?.reserve(FLAT_SUBPATH_BYTES);
    const points: Array<Point> = [];
    this.subpaths.push({ start, points, closed });
    this.points = points;
    this.smooth = undefined;
    this.from = start;
  }

  line(end: Point): void {
    if (this.points === undefined) {
      return;
    }
    checkPoint(end);
    this.emit(end);
    this.from = end;
  }

  cubic(first: Point, second: Point, end: Point): void {
    if (this.points === undefined) {
      return;
    }
    checkPoint(end);
    checkPoint(first);
    checkPoint(second);
    const begin = this.points.length;
    cubic(this.emit, this.from, first, second, end, this.maxDepth);
    this.from = end;
    // Every point the cubic emitted but its end lies inside it.
    const last = this.points.length - 1;
    if (this.curveVertices && last > begin) {
      this.held?.reserve(SMOOTH_RANGE_BYTES);
      if (this.smooth === undefined) {
        const index = this.subpaths.length - 1;
        const record = this.subpaths[index];
        if (record !== undefined) {
          this.smooth = [begin, last];
          this.subpaths[index] = { ...record, smooth: this.smooth };
        }
      } else {
        this.smooth.push(begin, last);
      }
    }
  }

  path(fillRule: FillRule): FlatPath {
    return { fillRule, subpaths: this.subpaths };
  }
}

/** Bisects cubics to within one tenth of a device pixel, retaining one point per emitted line and one stack frame per subdivision level, and adding each emitted segment to `work` as it is emitted; through `work.held` it takes FLAT_SUBPATH_BYTES for each subpath and HELD_SEGMENT_BYTES for each point it keeps before keeping them, and under `curveVertices` SMOOTH_RANGE_BYTES for each cubic that puts a point inside itself. */
export const flattenPath = (path: DevicePath, limits: FlattenOptions = {}, work?: GeometryWork): FlatPath => {
  const flattener = new Flattener(limits, work);
  for (const { start, segments, closed } of path.subpaths) {
    flattener.subpath(start, closed, segments.length);
    for (const segment of segments) {
      if (segment.kind === 'line') {
        flattener.line(segment.end);
      } else {
        flattener.cubic(segment.first, segment.second, segment.end);
      }
    }
  }
  return flattener.path(path.fillRule);
};
