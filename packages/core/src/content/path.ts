import type { Matrix } from './matrix.ts';

import { vectorLength } from '../number/vectorLength.ts';
import { currentMeter } from '../operation/operation.ts';

import { transformPoint } from './matrix.ts';
import { PATH_POINT_BYTES } from './rawPath.ts';

export type Point = readonly [number, number];

/** Curves are replaced by chords no farther than this from the curve, in page space units. */
const FLATNESS = 0.05;

/** Past this many vertices in all its paths together a clip is not evaluated; a path keeps no more points than that, so that its memory is bounded, and counts the rest. */
export const MAX_CLIP_VERTICES = 10_000;

// Bounds the chords of one curve, so that a huge curve costs bounded work; such a curve counts towards the clip vertex limit anyway.
const MAX_CHORDS = 4096;

/** [left bottom right top] in page space. */
export type Rectangle = readonly [number, number, number, number];

/** A fill of more subpaths than this is not read as rectangles, so that checking them for overlaps costs bounded work. */
export const MAX_RECTANGLES = 64;

/** The corners of a polygon that is a rectangle with sides parallel to the page axes and positive area, closed implicitly or by a last point equal to the first. */
export const rectangleOf = (polygon: ReadonlyArray<Point>): Rectangle | undefined => {
  const [a, b, c, d, last] = polygon;
  if (a === undefined || b === undefined || c === undefined || d === undefined || polygon.length > 5) {
    return undefined;
  }
  if (last !== undefined && (a[0] !== last[0] || a[1] !== last[1])) {
    return undefined;
  }
  // Each side is horizontal or vertical, and they alternate. Opposite corners span the rectangle.
  const aligned = (a[1] === b[1] && b[0] === c[0] && c[1] === d[1] && d[0] === a[0]) || (a[0] === b[0] && b[1] === c[1] && c[0] === d[0] && d[1] === a[1]);
  if (!aligned || a[0] === c[0] || a[1] === c[1]) {
    return undefined;
  }
  // Zero coordinates in rectangle bounds are positive zero.
  return [Math.min(a[0], c[0]) + 0, Math.min(a[1], c[1]) + 0, Math.max(a[0], c[0]) + 0, Math.max(a[1], c[1]) + 0];
};

// Whether the interiors of two rectangles meet; rectangles that only touch do not.
const overlap = (a: Rectangle, b: Rectangle): boolean => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];

/** Collects a path's subpaths in page space as polygons, with the points, which ISO 32000-1:2008, 8.5.2.1, Table 59 gives in user space, transformed by the CTM in force when the path is built, and curves flattened, each point of one charged PATH_POINT_BYTES to the running operation. */
export class PathBuilder {
  private readonly matrix: Matrix;
  private readonly subpaths: Array<Array<Point>> = [];
  private count = 0;
  private current: Array<Point> | undefined = undefined;
  // The current point in user space, which v uses as a control point (Table 59: "using the current point and (x2 , y2 ) as the Bézier control points"), and the start of the current subpath, which h returns to.
  private user: Point | undefined = undefined;
  private start: Point = [0, 0];

  constructor(matrix: Matrix) {
    this.matrix = matrix;
  }

  private point(x: number, y: number): Point {
    return transformPoint(this.matrix, x, y);
  }

  // Adds a point to a subpath while the path is within the vertex limit.
  private keep(points: Array<Point>, point: Point): void {
    this.count++;
    if (this.count <= MAX_CLIP_VERTICES + 1) {
      points.push(point);
    }
  }

  /** The number of vertices the path has, including those past the limit that it does not keep. */
  get vertices(): number {
    return this.count;
  }

  moveTo(x: number, y: number): void {
    this.beginSubpath(x, y);
  }

  private beginSubpath(x: number, y: number): Array<Point> {
    // Table 59, m: "If the previous path construction operator in the current path was also m, the new m overrides it; no vestige of the previous m operation remains in the path", and re begins with an m. Only an m leaves an open subpath of one point.
    if (this.current?.length === 1) {
      this.subpaths.pop();
      this.count--;
    }
    const points: Array<Point> = [];
    this.keep(points, this.point(x, y));
    if (this.count <= MAX_CLIP_VERTICES + 1) {
      this.subpaths.push(points);
    }
    this.current = points;
    this.user = this.start = [x, y];
    return points;
  }

  // The subpath a segment extends: after h, Table 59 says "Appending another segment to the current path shall begin a new subpath", at the closed subpath's start; with no current point at all, the segment's own first point starts one.
  private extended(x: number, y: number): Array<Point> {
    return this.current ?? this.beginSubpath(this.user?.[0] ?? x, this.user?.[1] ?? y);
  }

  lineTo(x: number, y: number): void {
    this.keep(this.extended(x, y), this.point(x, y));
    this.user = [x, y];
  }

  /** The c operator's operands x1 y1 x2 y2 x3 y3; v and y pass the current point or the end point as the control point they omit. */
  curveTo([x1, y1, x2, y2, x3, y3]: readonly [number, number, number, number, number, number]): void {
    const points = this.extended(x1, y1);
    const c1 = this.point(x1, y1);
    const c2 = this.point(x2, y2);
    const end = this.point(x3, y3);
    const start = points.at(-1) ?? c1;
    // Wang's bound: n chords of a cubic Bézier curve stay within tolerance t of it when n ≥ √(3/4 × M / t), where M is the largest second difference of the control points.
    const first = vectorLength(start[0] - 2 * c1[0] + c2[0], start[1] - 2 * c1[1] + c2[1]);
    const second = Math.max(first, vectorLength(c1[0] - 2 * c2[0] + end[0], c1[1] - 2 * c2[1] + end[1]));
    const needed = Math.ceil(Math.sqrt((0.75 * second) / FLATNESS));
    // A second difference that overflows to NaN asks for as many chords as an infinite one.
    const chords = needed < MAX_CHORDS ? Math.max(1, needed) : MAX_CHORDS;
    // Past the limit the points would not be kept, so they are only counted.
    const computed = this.count > MAX_CLIP_VERTICES ? 0 : chords;
    // One curve of a few bytes can make thousands of points, each charged as a point the content writes out is.
    currentMeter().charge(computed * PATH_POINT_BYTES);
    this.count += chords - computed;
    for (let step = 1; step <= computed; step++) {
      const t = step / chords;
      const u = 1 - t;
      const a = u * u * u;
      const b = 3 * u * u * t;
      const c = 3 * u * t * t;
      const d = t * t * t;
      this.keep(points, [a * start[0] + b * c1[0] + c * c2[0] + d * end[0], a * start[1] + b * c1[1] + c * c2[1] + d * end[1]]);
    }
    this.user = [x3, y3];
  }

  /** The current point in user space, or undefined before the first segment. */
  currentPoint(): Point | undefined {
    return this.user;
  }

  /** h: closes the current subpath. Its polygon is closed implicitly, so no point is added. */
  close(): void {
    if (this.current === undefined) {
      return;
    }
    this.current = undefined;
    this.user = this.start;
  }

  /** re appends "a rectangle to the current path as a complete subpath" (Table 59). */
  rectangle([x, y, width, height]: readonly [number, number, number, number]): void {
    const points = this.beginSubpath(x, y);
    this.keep(points, this.point(x + width, y));
    this.keep(points, this.point(x + width, y + height));
    this.keep(points, this.point(x, y + height));
    this.close();
  }

  /**
   * The subpaths of two or more points. One of a single point has no edge and encloses no area in page space: a trailing m "shall produce no output" (Table 59), and m h paints only "the single device pixel lying under that point", which is "device-dependent" (8.5.3.3.1), as is the clip it makes (8.5.4).
   * A subpath of two points stays: its boundary is inside, as a filled region meets every pixel its boundary passes through "even if the interior of the filling region is empty" (10.6.4, NOTE 1).
   */
  polygons(): ReadonlyArray<ReadonlyArray<Point>> {
    return this.subpaths.filter(points => points.length > 1);
  }

  /**
   * The corners [left bottom right top] of each subpath when every one is a rectangle with sides parallel to the page axes and positive area, as re draws it under a CTM without rotation or skew, and no two overlap; otherwise undefined.
   * Rectangles that do not overlap are each filled entirely by both fill rules, while overlapping ones can cancel by the nonzero rule when drawn in opposite directions and leave a hole by the even-odd rule (ISO 32000-1:2008, 8.5.3.3.2 and 8.5.3.3.3). A path of more than MAX_RECTANGLES subpaths gives undefined.
   */
  axisAlignedRectangles(): ReadonlyArray<Rectangle> | undefined {
    const polygons = this.polygons();
    if (polygons.length === 0 || polygons.length > MAX_RECTANGLES || this.count > MAX_CLIP_VERTICES) {
      return undefined;
    }
    const rectangles: Array<Rectangle> = [];
    for (const polygon of polygons) {
      const rectangle = rectangleOf(polygon);
      if (rectangle === undefined || rectangles.some(other => overlap(rectangle, other))) {
        return undefined;
      }
      rectangles.push(rectangle);
    }
    return rectangles;
  }
}
