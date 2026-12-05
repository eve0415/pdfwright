import { ResourceLimitError } from '../error/resourceLimitError.ts';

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
}

export interface FlatPath {
  readonly subpaths: ReadonlyArray<FlatSubpath>;
  readonly fillRule: FillRule;
}

export const PATH_TOLERANCE = 0.1;

/** A flattened path or stroke outline can retain at most 65,536 line and close segments. */
export const MAX_PATH_SEGMENTS = 65_536;

/** The work of render geometry calls, counted as it is done so that a caller can charge it even when a limit ends a call: segments a flattened path or a stroke outline emitted, and dash steps taken. */
export interface GeometryWork {
  segments: number;
  dashSteps: number;
}

export const geometryWork = (): GeometryWork => ({ segments: 0, dashSteps: 0 });

/** Counts segments against `limit`, adding each to `work` when given, the one past the limit included. */
export class PathSegments {
  private readonly limit: number;
  private readonly work: GeometryWork | undefined;
  private used = 0;

  constructor(limit: number = MAX_PATH_SEGMENTS, work?: GeometryWork) {
    this.limit = limit;
    this.work = work;
  }

  add(count = 1): void {
    this.used += count;
    if (this.work !== undefined) {
      this.work.segments += count;
    }
    if (this.used > this.limit) {
      throw new ResourceLimitError('render-path-segments', `A flattened path exceeds ${String(this.limit)} segments.`);
    }
  }
}

export const samePoint = (a: Point, b: Point): boolean => a.x === b.x && a.y === b.y;

export const checkPoint = ({ x, y }: Point): void => {
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new RangeError('Device coordinates must be finite.');
  }
};

export const intersectBounds = (a: Bounds, b: Bounds): Bounds => {
  const left = Math.max(a.left, b.left);
  const top = Math.max(a.top, b.top);
  return { left, top, right: Math.max(left, Math.min(a.right, b.right)), bottom: Math.max(top, Math.min(a.bottom, b.bottom)) };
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
  const segments = new PathSegments();
  for (const { start, points, closed } of path.subpaths) {
    segments.add(points.length + (closed ? 1 : 0));
    checkPoint(start);
    left = Math.min(left, start.x);
    top = Math.min(top, start.y);
    right = Math.max(right, start.x);
    bottom = Math.max(bottom, start.y);
    for (const point of points) {
      checkPoint(point);
      left = Math.min(left, point.x);
      top = Math.min(top, point.y);
      right = Math.max(right, point.x);
      bottom = Math.max(bottom, point.y);
    }
  }
  return right > left && bottom > top ? { left, top, right, bottom } : { left: 0, top: 0, right: 0, bottom: 0 };
};
