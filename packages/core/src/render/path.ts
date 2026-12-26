import type { Matrix } from '../content/matrix.ts';

import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { vectorLength } from '../number/vectorLength.ts';

/** What the render geometry modules throw for an argument of one object that cannot be drawn, such as a coordinate that is not finite, so that the object can be skipped, while a RangeError for their own state, such as a band outside its buffer, or from anywhere else, such as a call stack that overflows, ends the call. */
export class GeometryError extends RangeError {
  constructor(message: string) {
    super(message);
    this.name = 'GeometryError';
  }
}

export interface Point {
  readonly x: number;
  readonly y: number;
}

export interface Bounds {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

export type FillRule = 'nonzero' | 'even-odd';

export type PathSegment =
  | { readonly kind: 'line'; readonly end: Point }
  | { readonly kind: 'cubic'; readonly first: Point; readonly second: Point; readonly end: Point };

/** The start is the move operand and closed records an explicit close. */
export interface PathSubpath {
  readonly start: Point;
  readonly segments: ReadonlyArray<PathSegment>;
  readonly closed: boolean;
}

/** All coordinates are in device space. */
export interface DevicePath {
  readonly subpaths: ReadonlyArray<PathSubpath>;
  readonly fillRule: FillRule;
}

export interface FlatSubpath {
  readonly start: Point;
  readonly points: ReadonlyArray<Point>;
  readonly closed: boolean;
  /** Pairs [from, to) of indexes into `points` of the vertices the flattening put inside one curve, present only on a stroke's centre line once a curve puts one there. */
  readonly smooth?: ReadonlyArray<number>;
}

export interface FlatPath {
  readonly subpaths: ReadonlyArray<FlatSubpath>;
  readonly fillRule: FillRule;
}

export const PATH_TOLERANCE = 0.1;

/** A flattened path or stroke outline can retain at most 65,536 line and close segments. */
export const MAX_PATH_SEGMENTS = 65_536;

/** Takes the bytes of records a render geometry call is about to make, before it makes them, so that a caller can reserve them with its render memory; `reserve` throws when they do not fit, and `release` gives back bytes reserved before for records that are dropped. */
export interface HeldRecords {
  reserve(bytes: number): void;
  release(bytes: number): void;
}

/**
 * The bytes a point record of an emitted segment holds, reserved through `GeometryWork.held` as each segment of a flattened path, a guard band copy, a path clipped to a box or a stroke outline is emitted: an object of two numbers, each a number of its own, and its slot in an array, about 80 bytes in V8 and 96 with the slack of a growing array.
 * Where the record is shared with the path it was made from, as a flattened line's end point is, the figure counts the record again.
 */
export const HELD_SEGMENT_BYTES = 96;

/** Takes bytes through a parent's HeldRecords, when there is one, and keeps their total, so that the records one stage made can be given back together when the stage drops them. */
export class HeldTally implements HeldRecords {
  private readonly parent: HeldRecords | undefined;
  private held = 0;

  constructor(parent: HeldRecords | undefined) {
    this.parent = parent;
  }

  /** The bytes taken and not yet given back. */
  get bytes(): number {
    return this.held;
  }

  reserve(bytes: number): void {
    this.parent?.reserve(bytes);
    this.held += bytes;
  }

  release(bytes: number): void {
    this.parent?.release(bytes);
    this.held -= bytes;
  }

  /** Gives back every byte taken and not yet given back. */
  releaseAll(): void {
    this.release(this.held);
  }
}

/** The bytes the record of a flattened subpath holds beside the points it adds as segments: an object of three fields, its start point and its points array, about 162 bytes in V8 while the array is empty and about 314 once its first backing store of 17 slots is made. */
export const FLAT_SUBPATH_BYTES = 320;

/** The bytes a pair of indexes that marks vertices inside a curve holds in the pairs of a flattened subpath or a dash run, with the slack of their array: about 104 bytes in V8 for a subpath's only pair, which also copies the subpath's record to hold the array, about 72 for a dash run's only pair, and about 21 for each pair after the first. */
export const SMOOTH_RANGE_BYTES = 128;

/** The bytes a point record of a path's subpaths holds: an object of two numbers, each a number of its own, about 72 bytes in V8, and the slack of the arrays that hold them. */
export const SUBPATH_POINT_BYTES = 80;

/** The bytes the record of a subpath, a line or a cubic holds beside its points: an object of up to four fields, about 56 bytes in V8, and its slot in an array. */
export const SUBPATH_RECORD_BYTES = 72;

/** The bytes subpaths of lines and cubics hold, counted as SUBPATH_POINT_BYTES for each start point, end point and control point and SUBPATH_RECORD_BYTES for each subpath and segment. */
export const subpathBytes = (subpaths: ReadonlyArray<PathSubpath>): number => {
  let bytes = 0;
  for (const { segments } of subpaths) {
    bytes += SUBPATH_POINT_BYTES + SUBPATH_RECORD_BYTES;
    for (const segment of segments) {
      bytes += (segment.kind === 'line' ? SUBPATH_POINT_BYTES : 3 * SUBPATH_POINT_BYTES) + SUBPATH_RECORD_BYTES;
    }
  }
  return bytes;
};

/** The work of render geometry calls, counted as it is done so that a caller can charge it even when a limit ends a call: segments a flattened path or a stroke outline emitted, and dash steps taken; and, when `held` is given, the records each call makes, taken before it makes them. */
export interface GeometryWork {
  segments: number;
  dashSteps: number;
  readonly held?: HeldRecords | undefined;
}

export const geometryWork = (held?: HeldRecords): GeometryWork => (held === undefined ? { segments: 0, dashSteps: 0 } : { segments: 0, dashSteps: 0, held });

/** Counts segments against `limit`, adding each to `work` when given, the one past the limit included, and taking HELD_SEGMENT_BYTES for each through `work.held` before the limit is checked. */
export class PathSegments {
  private readonly limit: number;
  private readonly work: GeometryWork | undefined;
  private used = 0;

  constructor(limit: number = MAX_PATH_SEGMENTS, work?: GeometryWork) {
    this.limit = limit;
    this.work = work;
  }

  /** Counts `count` segments, taking HELD_SEGMENT_BYTES for each through the work's held records unless `holds` is false, for segments that keep no point record. */
  add(count = 1, holds = true): void {
    this.used += count;
    if (this.work !== undefined) {
      this.work.segments += count;
      if (holds) {
        this.work.held?.reserve(count * HELD_SEGMENT_BYTES);
      }
    }
    if (this.used > this.limit) {
      throw new ResourceLimitError('render-path-segments', `A flattened path exceeds ${String(this.limit)} segments.`);
    }
  }
}

export const samePoint = (a: Point, b: Point): boolean => a.x === b.x && a.y === b.y;

const axis = (a: Point, b: Point): 'x' | 'y' | undefined => {
  if (a.x === b.x && a.y !== b.y) {
    return 'y';
  }
  return a.y === b.y && a.x !== b.x ? 'x' : undefined;
};

/** The axis-aligned rectangle a flat path of one subpath with four corners traces, or undefined for any other path. */
export const rectangle = (path: FlatPath): Bounds | undefined => {
  const [subpath] = path.subpaths;
  if (path.subpaths.length !== 1 || subpath === undefined) {
    return undefined;
  }
  const { start: a, points } = subpath;
  const [b, c, d, end] = points;
  if (b === undefined || c === undefined || d === undefined || points.length > 4 || (end !== undefined && !samePoint(a, end))) {
    return undefined;
  }
  const first = axis(a, b);
  const second = axis(b, c);
  if (first === undefined || second === undefined || first === second || first !== axis(c, d) || second !== axis(d, a)) {
    return undefined;
  }
  return { left: Math.min(a.x, c.x), top: Math.min(a.y, c.y), right: Math.max(a.x, c.x), bottom: Math.max(a.y, c.y) };
};

export const checkPoint = ({ x, y }: Point): void => {
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new GeometryError('Device coordinates must be finite.');
  }
};

/** The box `a` and `b` share, or an empty box inside `a` where they share none, so that whole sides of `a` within the safe integers give such sides however far off `b` lies: `a` is the box known to lie on the page or in its buffer. */
export const intersectBounds = (a: Bounds, b: Bounds): Bounds => {
  const left = Math.min(a.right, Math.max(a.left, b.left));
  const top = Math.min(a.bottom, Math.max(a.top, b.top));
  return { left, top, right: Math.max(left, Math.min(a.right, b.right)), bottom: Math.max(top, Math.min(a.bottom, b.bottom)) };
};

/** The point (x, y) mapped by a matrix, as transformPoint maps it (ISO 32000-1:2008, 8.3.4). */
export const mappedPoint = ([a, b, c, d, e, f]: Matrix, x: number, y: number): Point => ({ x: a * x + c * y + e, y: b * x + d * y + f });

/** The least box that holds `a` and `b`. */
export const unionBounds = (a: Bounds, b: Bounds): Bounds => ({
  left: Math.min(a.left, b.left),
  top: Math.min(a.top, b.top),
  right: Math.max(a.right, b.right),
  bottom: Math.max(a.bottom, b.bottom),
});

/** The unit vector along a nonzero vector, scaled by its largest coordinate first so that neither square overflows or underflows. */
export const unitOf = ({ x, y }: Point): Point => {
  const scale = Math.max(Math.abs(x), Math.abs(y));
  const u = x / scale;
  const v = y / scale;
  const length = vectorLength(u, v);
  return { x: u / length, y: v / length };
};

export const pixelBounds = ({ left, top, right, bottom }: Bounds): Bounds => ({
  left: Math.floor(left),
  top: Math.floor(top),
  right: right > left ? Math.ceil(right) : Math.floor(left),
  bottom: bottom > top ? Math.ceil(bottom) : Math.floor(top),
});

export const bandPixels = ({ left, top, right, bottom }: Bounds): number => {
  if (
    !Number.isSafeInteger(left) ||
    !Number.isSafeInteger(top) ||
    !Number.isSafeInteger(right) ||
    !Number.isSafeInteger(bottom) ||
    right < left ||
    bottom < top
  ) {
    throw new RangeError('A band must have ordered integer bounds.');
  }
  return (right - left) * (bottom - top);
};

export const pathBounds = (path: FlatPath): Bounds => {
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  let used = 0;
  const { subpaths } = path;
  for (let s = 0; s < subpaths.length; s++) {
    const subpath = subpaths[s];
    if (subpath === undefined) {
      continue;
    }
    const { start, points, closed } = subpath;
    used += points.length + (closed ? 1 : 0);
    if (used > MAX_PATH_SEGMENTS) {
      throw new ResourceLimitError('render-path-segments', `A flattened path exceeds ${String(MAX_PATH_SEGMENTS)} segments.`);
    }
    checkPoint(start);
    left = Math.min(left, start.x);
    top = Math.min(top, start.y);
    right = Math.max(right, start.x);
    bottom = Math.max(bottom, start.y);
    for (let i = 0; i < points.length; i++) {
      const point = points[i];
      if (point === undefined) {
        continue;
      }
      checkPoint(point);
      left = Math.min(left, point.x);
      top = Math.min(top, point.y);
      right = Math.max(right, point.x);
      bottom = Math.max(bottom, point.y);
    }
  }
  return right > left && bottom > top ? { left, top, right, bottom } : { left: 0, top: 0, right: 0, bottom: 0 };
};
