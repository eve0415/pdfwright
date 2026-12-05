import type { PathSubpath, Point } from './path.ts';
import type { CoverageMode } from './scan.ts';

import { samePoint } from './path.ts';

/** Paths with more segments, implicit closing lines included, are decided overlapping without a test. */
const MAX_SEGMENTS = 1024;
/** The test stops and decides overlapping after this many steps. */
const MAX_STEPS = 32_768;
/** A cubic is split into at most 2^6 pieces. */
const MAX_DEPTH = 6;
// Cross products of differences of coordinates up to 1e150 stay below 1e301, so no product overflows.
const MAX_COORDINATE = 1e150;

/** A line has two control points and a cubic four, in path order. */
interface Piece {
  readonly points: ReadonlyArray<Point>;
  readonly depth: number;
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

interface Placed {
  readonly piece: Piece;
  readonly subpath: number;
  readonly position: number;
}

const pieceOf = (points: ReadonlyArray<Point>, depth: number): Piece => {
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const { x, y } of points) {
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x);
    bottom = Math.max(bottom, y);
  }
  return { points, depth, left, top, right, bottom };
};

const midpoint = (a: Point, b: Point): Point => ({ x: a.x / 2 + b.x / 2, y: a.y / 2 + b.y / 2 });

const halves = (piece: Piece): ReadonlyArray<Piece> => {
  const [a, b, c, d] = piece.points;
  if (a === undefined || b === undefined || c === undefined || d === undefined) {
    return [piece];
  }
  const ab = midpoint(a, b);
  const bc = midpoint(b, c);
  const cd = midpoint(c, d);
  const abc = midpoint(ab, bc);
  const bcd = midpoint(bc, cd);
  const middle = midpoint(abc, bcd);
  return [pieceOf([a, ab, abc, middle], piece.depth + 1), pieceOf([middle, bcd, cd, d], piece.depth + 1)];
};

const splittable = (piece: Piece): boolean => piece.points.length === 4 && piece.depth < MAX_DEPTH;

const unit = (x: number, y: number): Point => {
  const scale = Math.max(Math.abs(x), Math.abs(y));
  const u = x / scale;
  const v = y / scale;
  const length = Math.sqrt(u * u + v * v);
  return { x: u / length, y: v / length };
};

const directions = (piece: Piece, into: Array<Point>): void => {
  for (let index = 1; index < piece.points.length; index++) {
    const from = piece.points[index - 1];
    const to = piece.points[index];
    if (from !== undefined && to !== undefined && !samePoint(from, to)) {
      into.push(unit(to.x - from.x, to.y - from.y));
    }
  }
};

/**
 * Proves that consecutive pieces meet only where the first ends and the second starts.
 * A direction d with d·w > 0 for every nonzero control polygon difference w makes the position along d strictly increase over both pieces, so every other point of the first lies before the join and every other point of the second after it.
 * When such a d exists, the sum of the unit vectors at the two extremes of the differences' angular range is one.
 */
const joinOnly = (first: Piece, second: Piece): boolean => {
  const vectors: Array<Point> = [];
  directions(first, vectors);
  directions(second, vectors);
  for (let i = 0; i < vectors.length; i++) {
    for (let j = i; j < vectors.length; j++) {
      const a = vectors[i];
      const b = vectors[j];
      if (a !== undefined && b !== undefined && vectors.every(({ x, y }) => (a.x + b.x) * x + (a.y + b.y) * y > 0)) {
        return true;
      }
    }
  }
  return false;
};

const separatedOn = (axis: Point, first: Piece, second: Piece): boolean => {
  let firstLow = Infinity;
  let firstHigh = -Infinity;
  let secondLow = Infinity;
  let secondHigh = -Infinity;
  for (const { x, y } of first.points) {
    const value = axis.x * x + axis.y * y;
    firstLow = Math.min(firstLow, value);
    firstHigh = Math.max(firstHigh, value);
  }
  for (const { x, y } of second.points) {
    const value = axis.x * x + axis.y * y;
    secondLow = Math.min(secondLow, value);
    secondHigh = Math.max(secondHigh, value);
  }
  return firstHigh < secondLow || secondHigh < firstLow;
};

/**
 * Proves that the convex hulls of two pieces' control points are disjoint, which keeps the pieces apart because each lies in its hull.
 * Disjoint convex polygons are separated along the normal of one of their edges, so the normals between every two control points of either piece suffice.
 * Two segments on one line are separated along that line only when their boxes are disjoint, and only pieces with intersecting boxes are compared.
 */
const hullsApart = (first: Piece, second: Piece): boolean => {
  for (const piece of [first, second]) {
    for (let i = 0; i < piece.points.length; i++) {
      for (let j = i + 1; j < piece.points.length; j++) {
        const a = piece.points[i];
        const b = piece.points[j];
        if (a !== undefined && b !== undefined && !samePoint(a, b)) {
          const direction = unit(b.x - a.x, b.y - a.y);
          if (separatedOn({ x: -direction.y, y: direction.x }, first, second)) {
            return true;
          }
        }
      }
    }
  }
  return false;
};

/**
 * Returns the orientation of a simple closed curve, the sign of its area, or 0 when rounding could have flipped the sign.
 * Green's theorem gives twice the signed area as the sum over the pieces of the integral of B(t) × B'(t).
 * Coordinates are taken relative to the first point, so that the error scales with the curve's size rather than with its distance from the origin, and each term's magnitude bounds its error.
 */
const orientationOf = (pieces: ReadonlyArray<Piece>): number => {
  const origin = pieces[0]?.points[0];
  if (origin === undefined) {
    return 0;
  }
  let sum = 0;
  let magnitude = 0;
  const term = (weight: number, a: Point, b: Point): void => {
    const ax = a.x - origin.x;
    const ay = a.y - origin.y;
    const bx = b.x - origin.x;
    const by = b.y - origin.y;
    sum += weight * (ax * by - ay * bx);
    magnitude += weight * (Math.abs(ax * by) + Math.abs(ay * bx));
  };
  for (const { points } of pieces) {
    const [a, b, c, d] = points;
    if (a === undefined || b === undefined) {
      continue;
    }
    if (c === undefined || d === undefined) {
      term(1, a, b);
    } else {
      term(0.6, a, b);
      term(0.3, a, c);
      term(0.1, a, d);
      term(0.3, b, c);
      term(0.3, b, d);
      term(0.6, c, d);
    }
  }
  const bound = 8 * (pieces.length + 1) * Number.EPSILON * magnitude;
  if (sum > bound) {
    return 1;
  }
  return sum < -bound ? -1 : 0;
};

/** The winding number of the closed control polygon around a point off every edge, or undefined when the point lies on an edge's line within its height. */
const windingAround = (pieces: ReadonlyArray<Piece>, point: Point): number | undefined => {
  let winding = 0;
  for (const { points } of pieces) {
    for (let index = 1; index < points.length; index++) {
      const from = points[index - 1];
      const to = points[index];
      if (from === undefined || to === undefined) {
        continue;
      }
      const upward = from.y <= point.y && to.y > point.y;
      const downward = from.y > point.y && to.y <= point.y;
      if (!upward && !downward) {
        continue;
      }
      const side = (to.x - from.x) * (point.y - from.y) - (point.x - from.x) * (to.y - from.y);
      if (side === 0) {
        return undefined;
      }
      if (upward && side > 0) {
        winding++;
      } else if (downward && side < 0) {
        winding--;
      }
    }
  }
  return winding;
};

interface Contour {
  pieces: Array<Piece>;
  left: number;
  top: number;
  right: number;
  bottom: number;
}

const contoursOf = (subpaths: ReadonlyArray<PathSubpath>): Array<Contour> | undefined => {
  const contours: Array<Contour> = [];
  for (const { start, segments } of subpaths) {
    const pieces: Array<Piece> = [];
    const all = [start, ...segments.flatMap(segment => (segment.kind === 'line' ? [segment.end] : [segment.first, segment.second, segment.end]))];
    if (!all.every(({ x, y }) => Math.abs(x) <= MAX_COORDINATE && Math.abs(y) <= MAX_COORDINATE)) {
      return undefined;
    }
    const second = all.find(point => !samePoint(point, start));
    // A subpath with at most two distinct points lies on one segment: it winds zero times around every point off it, and its edges cancel in the scan.
    if (second === undefined || all.every(point => samePoint(point, start) || samePoint(point, second))) {
      continue;
    }
    let from = start;
    for (const segment of segments) {
      const points = segment.kind === 'line' ? [from, segment.end] : [from, segment.first, segment.second, segment.end];
      if (points.some(point => !samePoint(point, from))) {
        pieces.push(pieceOf(points, 0));
      }
      from = segment.end;
    }
    // ISO 32000-1:2008, 8.5.3.3.1.
    if (!samePoint(from, start)) {
      pieces.push(pieceOf([from, start], 0));
    }
    contours.push({ pieces, left: 0, top: 0, right: 0, bottom: 0 });
  }
  return contours;
};

// The steps left of the test, and the pieces placed in the sweeps so far, which the test does not count against its steps.
interface Budget {
  steps: number;
  placed: number;
}

/** Splits pieces until every pair is proven apart, returning false when a pair cannot be or the steps run out. */
const separate = (contours: ReadonlyArray<Contour>, budget: Budget): boolean => {
  for (;;) {
    const marked = new Set<Piece>();
    // Marks the pieces that can still be split, returning false when neither can.
    const mark = (pieces: ReadonlyArray<Piece>): boolean => {
      const open = pieces.filter(splittable);
      for (const piece of open) {
        marked.add(piece);
      }
      return open.length > 0;
    };
    // Two pieces of one subpath share both end points, so their hulls meet and both are split.
    // A lone piece is a cubic whose end points coincide, which is its one double point, so it is a simple closed curve.
    const placed: Array<Placed> = [];
    contours.forEach(({ pieces }, subpath) => {
      pieces.forEach((piece, position) => placed.push({ piece, subpath, position }));
    });
    budget.placed += placed.length;
    placed.sort((a, b) => a.piece.left - b.piece.left || a.subpath - b.subpath || a.position - b.position);
    let active: Array<Placed> = [];
    for (const current of placed) {
      active = active.filter(({ piece }) => piece.right >= current.piece.left);
      for (const other of active) {
        budget.steps--;
        if (budget.steps < 0) {
          return false;
        }
        const a = other.piece;
        const b = current.piece;
        if (a.top > b.bottom || b.top > a.bottom) {
          continue;
        }
        const count = contours[current.subpath]?.pieces.length ?? 0;
        let apart: boolean;
        if (other.subpath === current.subpath && count >= 3 && (other.position + 1) % count === current.position) {
          apart = joinOnly(a, b);
        } else if (other.subpath === current.subpath && count >= 3 && (current.position + 1) % count === other.position) {
          apart = joinOnly(b, a);
        } else {
          apart = hullsApart(a, b);
        }
        if (!apart && !mark([a, b])) {
          return false;
        }
      }
      active.push(current);
    }
    if (marked.size === 0) {
      return true;
    }
    for (const contour of contours) {
      contour.pieces = contour.pieces.flatMap(piece => (marked.has(piece) ? halves(piece) : [piece]));
    }
  }
};

/**
 * Decides the coverage mode for filling a path of lines and cubics, each subpath implicitly closed, under either fill rule.
 * The accumulate mode is chosen only when the path's winding number takes only the values 0 and +1, or only 0 and −1, everywhere, so that windings inside a pixel differ by at most one; otherwise the overlapping mode is chosen.
 * The test is sufficient, not necessary: it proves that no two segments meet except consecutive ones at their shared point, so that every subpath is a simple closed curve and no two subpaths touch, and then that the subpaths nest with alternating orientation and every outermost subpath has the same orientation.
 * A contour traced twice, crossing or touching subpaths, and opposite outermost subpaths are decided overlapping.
 * Cubics are separated through the convex hulls of their control points, split in halves up to six times, and anything not proven apart is decided overlapping.
 * Orientation is the sign of the exact area of each curve, and an area within its rounding bound of zero is decided overlapping.
 * The separation, monotonicity and winding comparisons are made on rounded values and on rounded halves of cubics, so the proof does not resolve features about one unit in the last place of the coordinates.
 * A subpath with at most two distinct points, control points included, is ignored, since it lies on one segment and changes the winding of no point off it.
 * An affine map preserves the condition, a reflection flipping every orientation together, so a glyph outline can be decided once in glyph space.
 * A path of more than 1,024 segments, implicit closing lines included, a coordinate beyond 1e150 in magnitude or a non-finite one is decided overlapping without the test.
 * The test is decided overlapping after 32,768 steps, where a step is a pair of pieces whose horizontal extents overlap in a sweep, and checking whether a subpath lies inside another costs one step per piece of the other.
 * `charge`, when given, is called once with the work the test did, unless it did none: the steps it took, plus one for each piece placed in each sweep, since a sweep sorts and walks every piece even where it takes no step.
 */
export const coverageModeOf = (subpaths: ReadonlyArray<PathSubpath>, charge?: (steps: number) => void): CoverageMode => {
  const budget: Budget = { steps: MAX_STEPS, placed: 0 };
  const mode = decide(subpaths, budget);
  const work = MAX_STEPS - Math.max(0, budget.steps) + budget.placed;
  if (charge !== undefined && work > 0) {
    charge(work);
  }
  return mode;
};

const decide = (subpaths: ReadonlyArray<PathSubpath>, budget: Budget): CoverageMode => {
  let segments = 0;
  for (const { start, segments: list } of subpaths) {
    segments += list.length + (samePoint(list.at(-1)?.end ?? start, start) ? 0 : 1);
  }
  if (segments > MAX_SEGMENTS) {
    return 'overlapping';
  }
  const contours = contoursOf(subpaths);
  if (contours === undefined) {
    return 'overlapping';
  }
  if (!separate(contours, budget)) {
    return 'overlapping';
  }
  const orientations: Array<number> = [];
  for (const contour of contours) {
    const orientation = orientationOf(contour.pieces);
    if (orientation === 0) {
      return 'overlapping';
    }
    orientations.push(orientation);
    const bounds = pieceOf(
      contour.pieces.flatMap(({ points }) => points),
      0,
    );
    contour.left = bounds.left;
    contour.top = bounds.top;
    contour.right = bounds.right;
    contour.bottom = bounds.bottom;
  }
  // Each piece of an inner subpath lies in its hull, which meets no hull of the outer subpath and so lies wholly inside it, and so does the inner subpath's control box.
  // Moving each piece of the outer subpath straight to its control polygon stays within its hull, away from the inner subpath's start, so the control polygon winds around that point as the curve does.
  let outermost = 0;
  for (const [index, contour] of contours.entries()) {
    const start = contour.pieces[0]?.points[0];
    if (start === undefined) {
      return 'overlapping';
    }
    let depth = 0;
    for (const [other, outer] of contours.entries()) {
      if (other === index || contour.left < outer.left || contour.right > outer.right || contour.top < outer.top || contour.bottom > outer.bottom) {
        continue;
      }
      budget.steps -= outer.pieces.length;
      if (budget.steps < 0) {
        return 'overlapping';
      }
      const winding = windingAround(outer.pieces, start);
      if (winding === undefined || winding < -1 || winding > 1) {
        return 'overlapping';
      }
      depth += winding === 0 ? 0 : 1;
    }
    const orientation = orientations[index] ?? 0;
    const expected = depth % 2 === 0 ? orientation : -orientation;
    if (outermost === 0) {
      outermost = expected;
    } else if (expected !== outermost) {
      return 'overlapping';
    }
  }
  return 'accumulate';
};
