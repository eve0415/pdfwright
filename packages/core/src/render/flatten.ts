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

const TOLERANCE_SQUARED = PATH_TOLERANCE * PATH_TOLERANCE;

const nearChordCoords = (px: number, py: number, ax: number, ay: number, length: number, ux: number, uy: number): boolean => {
  const dx = px - ax;
  const dy = py - ay;
  const projection = Math.max(0, Math.min(length, dx * ux + dy * uy));
  const x = dx - projection * ux;
  const y = dy - projection * uy;
  return x * x + y * y <= TOLERANCE_SQUARED;
};

const flatEnoughCoords = (ax: number, ay: number, bx: number, by: number, cx: number, cy: number, dx: number, dy: number): boolean => {
  const chordX = dx - ax;
  const chordY = dy - ay;
  const scale = Math.max(Math.abs(chordX), Math.abs(chordY));
  const x = scale === 0 ? 0 : chordX / scale;
  const y = scale === 0 ? 0 : chordY / scale;
  const length = Math.sqrt(x * x + y * y) || 1;
  const fullLength = scale * length;
  const ux = x / length;
  const uy = y / length;
  return nearChordCoords(bx, by, ax, ay, fullLength, ux, uy) && nearChordCoords(cx, cy, ax, ay, fullLength, ux, uy);
};

// Distance to the finite chord is convex, so the control points bound the whole cubic's deviation; internal De Casteljau points stay in registers so only emitted leaf endpoints allocate Point records.
const subdivideCubic = (
  budget: PathSegments,
  points: Array<Point>,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
  endPoint: Point | undefined,
  remaining: number,
): void => {
  if (flatEnoughCoords(ax, ay, bx, by, cx, cy, dx, dy)) {
    budget.add();
    points.push(endPoint ?? { x: dx, y: dy });
    return;
  }
  if (remaining === 0) {
    throw new ResourceLimitError('flatten-depth', 'A cubic exceeds the flattening depth at a tolerance of one tenth of a pixel.');
  }
  const abx = ax / 2 + bx / 2;
  const aby = ay / 2 + by / 2;
  const bcx = bx / 2 + cx / 2;
  const bcy = by / 2 + cy / 2;
  const cdx = cx / 2 + dx / 2;
  const cdy = cy / 2 + dy / 2;
  const abcx = abx / 2 + bcx / 2;
  const abcy = aby / 2 + bcy / 2;
  const bcdx = bcx / 2 + cdx / 2;
  const bcdy = bcy / 2 + cdy / 2;
  const mx = abcx / 2 + bcdx / 2;
  const my = abcy / 2 + bcdy / 2;
  const next = remaining - 1;
  subdivideCubic(budget, points, ax, ay, abx, aby, abcx, abcy, mx, my, undefined, next);
  subdivideCubic(budget, points, mx, my, bcdx, bcdy, cdx, cdy, dx, dy, endPoint, next);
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
  private fromX = 0;
  private fromY = 0;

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
    this.fromX = start.x;
    this.fromY = start.y;
  }

  line(end: Point): void {
    const { points } = this;
    if (points === undefined) {
      return;
    }
    checkPoint(end);
    this.budget.add();
    points.push(end);
    this.fromX = end.x;
    this.fromY = end.y;
  }

  cubic(first: Point, second: Point, end: Point): void {
    const { points } = this;
    if (points === undefined) {
      return;
    }
    checkPoint(end);
    checkPoint(first);
    checkPoint(second);
    const begin = points.length;
    subdivideCubic(this.budget, points, this.fromX, this.fromY, first.x, first.y, second.x, second.y, end.x, end.y, end, this.maxDepth);
    this.fromX = end.x;
    this.fromY = end.y;
    // Every point the cubic emitted but its end lies inside it.
    const last = points.length - 1;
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
