import type { Matrix } from './matrix.ts';

import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { currentMeter } from '../operation/operation.ts';

/** A segment code of `RawPath.verbs`: a move begins a subpath at one point. */
export const PATH_MOVE = 0;
/** A straight line to one point. */
export const PATH_LINE = 1;
/** A cubic Bézier curve through two control points to an end point, three points in all. */
export const PATH_CURVE = 2;
/** Closes the current subpath with a line back to its first point, and takes no point. */
export const PATH_CLOSE = 3;

/** The default for `InterpretOptions.maxPathPoints`: 1,048,576 points, 16 MiB of coordinates. */
export const MAX_PATH_POINTS = 1_048_576;

/** The processed bytes a recorded point is charged: the two 8-byte coordinates it copies. */
export const PATH_POINT_BYTES = 16;

/**
 * A path as the path construction operators built it (ISO 32000-1:2008, 8.5.2.1, Table 59), with curves kept and every point in user space.
 * `v` and `y` are kept as curves with the control point they omit written out, and `re` as a move, three lines and a close.
 */
export interface RawPath {
  /** The CTM when the path's first segment was added, which maps its points to page space; cm may not appear inside a path object (8.2). */
  readonly matrix: Matrix;
  /** One code for each segment: PATH_MOVE, PATH_LINE, PATH_CURVE or PATH_CLOSE. */
  readonly verbs: Uint8Array;
  /** The points of the segments in order, x then y: one for a move or a line, three for a curve, none for a close. */
  readonly points: Float64Array;
}

/**
 * Records a path for drawing as content builds it, keeping every segment, so that what a renderer fills, strokes or clips is exactly the path the content describes.
 * Each point is charged PATH_POINT_BYTES to the running operation's processed-bytes meter, and a path of more than `maxPoints` points throws ResourceLimitError `path-points`, so that what it keeps is bounded.
 */
export class PathRecorder {
  private readonly matrix: Matrix;
  private readonly maxPoints: number;
  private verbs = new Uint8Array(8);
  private verbCount = 0;
  private segmentCount = 0;
  private points = new Float64Array(16);
  private pointCount = 0;
  // Whether a subpath is open, which h closes and a segment extends; the current point and the open subpath's first point, in user space.
  private open = false;
  private current: readonly [number, number] | undefined = undefined;
  private start: readonly [number, number] = [0, 0];

  constructor(matrix: Matrix, maxPoints: number = MAX_PATH_POINTS) {
    this.matrix = matrix;
    this.maxPoints = maxPoints;
  }

  private verb(code: number): void {
    if (this.verbCount === this.verbs.length) {
      const grown = new Uint8Array(this.verbs.length * 2);
      grown.set(this.verbs);
      this.verbs = grown;
    }
    this.verbs[this.verbCount++] = code;
    if (code !== PATH_MOVE) {
      this.segmentCount++;
    }
  }

  // Makes room for `count` more points within the limit, charging them first.
  private reserve(count: number): void {
    if (this.pointCount + count > this.maxPoints) {
      throw new ResourceLimitError('path-points', `a path has more than ${String(this.maxPoints)} points`);
    }
    currentMeter().charge(count * PATH_POINT_BYTES);
    const needed = (this.pointCount + count) * 2;
    if (needed > this.points.length) {
      const grown = new Float64Array(Math.max(needed, this.points.length * 2));
      grown.set(this.points);
      this.points = grown;
    }
  }

  private point(x: number, y: number): void {
    const at = this.pointCount * 2;
    this.points[at] = x;
    this.points[at + 1] = y;
    this.pointCount++;
  }

  /** The current point in user space, or undefined before the first segment. */
  currentPoint(): readonly [number, number] | undefined {
    return this.current;
  }

  /** m. Table 59: "If the previous path construction operator in the current path was also m, the new m overrides it; no vestige of the previous m operation remains in the path." */
  moveTo(x: number, y: number): void {
    if (this.verbCount > 0 && this.verbs[this.verbCount - 1] === PATH_MOVE) {
      this.pointCount--;
    } else {
      this.reserve(1);
      this.verb(PATH_MOVE);
    }
    this.point(x, y);
    this.open = true;
    this.current = this.start = [x, y];
  }

  // A segment extends the open subpath; after h, Table 59 says "Appending another segment to the current path shall begin a new subpath" at the closed subpath's start, and with no current point at all a curve's first control point starts one, as PathBuilder reads it.
  private extend(x: number, y: number): void {
    if (!this.open) {
      const [startX, startY] = this.current ?? [x, y];
      this.moveTo(startX, startY);
    }
  }

  /** l; with no current point it only moves there, rather than adding a line of no length that a stroke would cap. */
  lineTo(x: number, y: number): void {
    if (this.current === undefined) {
      this.moveTo(x, y);
      return;
    }
    this.extend(x, y);
    this.reserve(1);
    this.verb(PATH_LINE);
    this.point(x, y);
    this.current = [x, y];
  }

  /** The c operator's operands x1 y1 x2 y2 x3 y3; v and y pass the current point or the end point as the control point they omit. */
  curveTo([x1, y1, x2, y2, x3, y3]: readonly [number, number, number, number, number, number]): void {
    this.extend(x1, y1);
    this.reserve(3);
    this.verb(PATH_CURVE);
    this.point(x1, y1);
    this.point(x2, y2);
    this.point(x3, y3);
    this.current = [x3, y3];
  }

  /** h, and the closing that s, b and b* begin with (Table 60). Table 59: "If the current subpath is already closed, h shall do nothing", and with no subpath it closes none. */
  close(): void {
    if (!this.open) {
      return;
    }
    this.verb(PATH_CLOSE);
    this.open = false;
    this.current = this.start;
  }

  /** re: Table 59 gives it as "x y m, x+width y l, x+width y+height l, x y+height l, h", a complete subpath, whose m overrides one before it as any m does. */
  rectangle([x, y, width, height]: readonly [number, number, number, number]): void {
    this.open = false;
    if (this.verbCount > 0 && this.verbs[this.verbCount - 1] === PATH_MOVE) {
      this.verbCount--;
      this.pointCount--;
    }
    this.reserve(4);
    this.verb(PATH_MOVE);
    this.point(x, y);
    this.verb(PATH_LINE);
    this.point(x + width, y);
    this.verb(PATH_LINE);
    this.point(x + width, y + height);
    this.verb(PATH_LINE);
    this.point(x, y + height);
    this.verb(PATH_CLOSE);
    this.current = this.start = [x, y];
  }

  /** The lines, curves and closing lines recorded so far, each one segment whatever its points. */
  get segments(): number {
    return this.segmentCount;
  }

  /** The path recorded so far; later segments are not seen by it. */
  path(): RawPath {
    return { matrix: this.matrix, verbs: this.verbs.slice(0, this.verbCount), points: this.points.slice(0, this.pointCount * 2) };
  }

  /** The path recorded so far with its verbs and no points, copying the verbs alone; later segments are not seen by it. */
  verbsOnly(): RawPath {
    return { matrix: this.matrix, verbs: this.verbs.slice(0, this.verbCount), points: new Float64Array(0) };
  }
}
