import type { Bounds, DevicePath, PathSegment, PathSubpath, Point } from './path.ts';

import { checkPoint, samePoint } from './path.ts';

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

// Halving before subtracting keeps the difference of two finite coordinates finite.
const along = (from: number, to: number, t: number): number => from + (to / 2 - from / 2) * t * 2;

const straddles = (from: number, to: number, side: number): boolean => (from < side && to > side) || (from > side && to < side);

// Halving a bracket from 2^1024 to the smallest subnormal takes 2,098 steps.
const MAX_HALVINGS = 2100;

/**
 * Finds where the line crosses the line through the box side, by halving the bracket until it spans at most the box's size and then interpolating.
 * Interpolating over the whole line would lose the crossing to rounding: a parameter rounded to a unit in the last place moves a point of a line 1e17 long by about 10 units.
 * A midpoint is rounded relative to its own magnitude, so the points that bracket the crossing are as accurate as coordinates of the crossing's size.
 */
const cut = (from: Point, to: Point, axis: 'x' | 'y', side: number, span: number): Point => {
  let near = from;
  let far = to;
  for (let step = 0; step < MAX_HALVINGS && (Math.abs(far.x / 2 - near.x / 2) > span / 2 || Math.abs(far.y / 2 - near.y / 2) > span / 2); step++) {
    const middle = { x: near.x / 2 + far.x / 2, y: near.y / 2 + far.y / 2 };
    if (middle[axis] < side === near[axis] < side) {
      near = middle;
    } else {
      far = middle;
    }
  }
  const t = (side / 2 - near[axis] / 2) / (far[axis] / 2 - near[axis] / 2);
  return axis === 'x' ? { x: side, y: along(near.y, far.y, t) } : { x: along(near.x, far.x, t), y: side };
};

/**
 * Splits the line where it crosses the lines that extend the box's sides, so that each piece lies in one of the nine closed regions they bound.
 * Projection onto the box is affine on each region, so projecting a piece's end points projects the whole piece.
 */
const clippedLine = (from: Point, to: Point, box: Bounds): ReadonlyArray<Point> => {
  const span = Math.max(1, box.right - box.left, box.bottom - box.top);
  const cuts: Array<Point> = [];
  for (const side of [box.left, box.right]) {
    if (straddles(from.x, to.x, side)) {
      cuts.push(cut(from, to, 'x', side, span));
    }
  }
  for (const side of [box.top, box.bottom]) {
    if (straddles(from.y, to.y, side)) {
      cuts.push(cut(from, to, 'y', side, span));
    }
  }
  // The coordinate that changes more along the line orders its points.
  const axis = Math.abs(to.x / 2 - from.x / 2) >= Math.abs(to.y / 2 - from.y / 2) ? 'x' : 'y';
  const direction = to[axis] > from[axis] ? 1 : -1;
  cuts.sort((a, b) => (a[axis] - b[axis]) * direction);
  return [...cuts.map(point => project(point, box)), project(to, box)];
};

const guardSubpath = (subpath: PathSubpath, box: Bounds): PathSubpath => {
  const { start, segments, closed } = subpath;
  const points = [start, ...segments.flatMap(segment => (segment.kind === 'line' ? [segment.end] : [segment.first, segment.second, segment.end]))];
  if (points.every(point => inside(point, box))) {
    return subpath;
  }
  const kept = (segment: PathSegment | undefined, from: Point): segment is Extract<PathSegment, { kind: 'cubic' }> =>
    segment?.kind === 'cubic' && !beyondOneSide([from, segment.first, segment.second, segment.end], box);
  // A kept cubic starts at its own start point, and a projected line starts at the projection of it.
  const head = kept(segments[0], start) ? start : project(start, box);
  const output: Array<PathSegment> = [];
  let pen = head;
  const lineTo = (end: Point): void => {
    if (!samePoint(pen, end)) {
      output.push({ kind: 'line', end });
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
  for (const segment of segments) {
    if (kept(segment, from)) {
      lineTo(from);
      output.push(segment);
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
  return { start: head, segments: output, closed };
};

/**
 * Returns a fill or clip path whose coordinates lie within the guard box, except for kept cubics and the lines that join them, with the winding number of every point inside the box unchanged.
 * A cubic whose four control points all lie beyond one side of the box becomes its chord, and every line, the implicit closing line included, is projected onto the box piece by piece; other cubics are kept as they are, joined to the projected lines by lines between a point and its projection.
 * The winding number is kept because each moved point travels along the segment to its projection, which never enters the box's open interior, so the path's deformation never crosses an interior point; a replaced cubic and its chord stay in an open half-plane outside the box while one deforms into the other.
 * A box equal to the page's pixel box would suffice, but one device pixel of margin on every side keeps the projected edges off the pixels the page writes, so that they add only whole-pixel winding.
 * A path whose points all lie inside the box is returned as it is.
 * Each crossing of a line through a side takes at most 2,100 halvings, and none for a line no longer than the box's larger side.
 * Throws RangeError for a non-finite coordinate or a box with non-finite or unordered sides.
 */
export const guardBandPath = (path: DevicePath, guard: Bounds): DevicePath => {
  const { left, top, right, bottom } = guard;
  if (!Number.isFinite(left) || !Number.isFinite(top) || !Number.isFinite(right) || !Number.isFinite(bottom) || right < left || bottom < top) {
    throw new RangeError('A guard box must have finite, ordered sides.');
  }
  for (const { start, segments } of path.subpaths) {
    checkPoint(start);
    for (const segment of segments) {
      checkPoint(segment.end);
      if (segment.kind === 'cubic') {
        checkPoint(segment.first);
        checkPoint(segment.second);
      }
    }
  }
  const subpaths = path.subpaths.map(subpath => guardSubpath(subpath, guard));
  return subpaths.every((subpath, index) => subpath === path.subpaths[index]) ? path : { subpaths, fillRule: path.fillRule };
};
