import type { Matrix } from '../number/matrix.ts';
import type { CurveOperands } from './pathConstruction.ts';

import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { currentMeter } from '../operation/operation.ts';

import { PathConstruction } from './pathConstruction.ts';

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
  /** One code for each segment: PATH_MOVE, PATH_LINE, PATH_CURVE or PATH_CLOSE; the first is PATH_MOVE, since a path begins a subpath before it adds to one. */
  readonly verbs: Uint8Array;
  /** The points of the segments in order, x then y: one for a move or a line, three for a curve, none for a close. */
  readonly points: Float64Array;
}

/**
 * Records a path for drawing as content builds it, keeping every segment, so that what a renderer fills, strokes or clips is exactly the path the content describes.
 * Each point is charged PATH_POINT_BYTES to the running operation's processed-bytes meter, and a path of more than `maxPoints` points throws ResourceLimitError `path-points`, so that what it keeps is bounded.
 */
export class PathRecorder extends PathConstruction {
  private readonly matrix: Matrix;
  private readonly maxPoints: number;
  private verbs = new Uint8Array(8);
  private verbCount = 0;
  private segmentCount = 0;
  private points = new Float64Array(16);
  private pointCount = 0;

  constructor(matrix: Matrix, maxPoints: number = MAX_PATH_POINTS) {
    super();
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

  // A move that replaces one takes its place, so that no point is added or charged.
  protected addMove(x: number, y: number, replaces: boolean): void {
    if (replaces) {
      this.pointCount--;
    } else {
      this.reserve(1);
      this.verb(PATH_MOVE);
    }
    this.point(x, y);
  }

  protected addLine(x: number, y: number): void {
    this.reserve(1);
    this.verb(PATH_LINE);
    this.point(x, y);
  }

  protected addCurve([x1, y1, x2, y2, x3, y3]: CurveOperands): void {
    this.reserve(3);
    this.verb(PATH_CURVE);
    this.point(x1, y1);
    this.point(x2, y2);
    this.point(x3, y3);
  }

  protected addClose(): void {
    this.verb(PATH_CLOSE);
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
