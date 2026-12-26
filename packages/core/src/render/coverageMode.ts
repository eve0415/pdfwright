import type { PathSubpath, Point } from './path.ts';
import type { CoverageMode } from './scan.ts';

import { samePoint } from './path.ts';

/** Paths with more segments, implicit closing lines included, are decided overlapping without their segments being read. */
export const MODE_TEST_SEGMENTS = 1024;
/** The test stops and decides overlapping after this many steps. */
const MAX_STEPS = 32_768;
/** A cubic is split into at most 2^6 pieces. */
const MAX_DEPTH = 6;
// Cross products of differences of coordinates up to 1e150 stay below 1e301, so no product overflows.
const MAX_COORDINATE = 1e150;

/** A line has two control points (p0, p1, with p2 and p3 repeating p1) and a cubic four, in path order. */
interface Piece {
  readonly count: 2 | 4;
  readonly p0: Point;
  readonly p1: Point;
  readonly p2: Point;
  readonly p3: Point;
  readonly depth: number;
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  marked: boolean;
}

interface Placed {
  readonly piece: Piece;
  readonly subpath: number;
  readonly position: number;
}

const linePiece = (a: Point, b: Point): Piece => ({
  count: 2,
  p0: a,
  p1: b,
  p2: b,
  p3: b,
  depth: 0,
  left: Math.min(a.x, b.x),
  top: Math.min(a.y, b.y),
  right: Math.max(a.x, b.x),
  bottom: Math.max(a.y, b.y),
  marked: false,
});

const cubicPiece = (a: Point, b: Point, c: Point, d: Point, depth: number): Piece => ({
  count: 4,
  p0: a,
  p1: b,
  p2: c,
  p3: d,
  depth,
  left: Math.min(Math.min(Math.min(a.x, b.x), c.x), d.x),
  top: Math.min(Math.min(Math.min(a.y, b.y), c.y), d.y),
  right: Math.max(Math.max(Math.max(a.x, b.x), c.x), d.x),
  bottom: Math.max(Math.max(Math.max(a.y, b.y), c.y), d.y),
  marked: false,
});

const midpoint = (a: Point, b: Point): Point => ({ x: a.x / 2 + b.x / 2, y: a.y / 2 + b.y / 2 });

const pushHalves = (piece: Piece, into: Array<Piece>): void => {
  const { p0: a, p1: b, p2: c, p3: d, depth } = piece;
  const ab = midpoint(a, b);
  const bc = midpoint(b, c);
  const cd = midpoint(c, d);
  const abc = midpoint(ab, bc);
  const bcd = midpoint(bc, cd);
  const middle = midpoint(abc, bcd);
  const nextDepth = depth + 1;
  into.push(cubicPiece(a, ab, abc, middle, nextDepth), cubicPiece(middle, bcd, cd, d, nextDepth));
};

// Scratch buffer for at most six unit control-polygon difference vectors (x, y) in joinOnly.
const JOIN_VECTORS = new Float64Array(12);

const pushDirection = (from: Point, to: Point, at: number): number => {
  if (samePoint(from, to)) {
    return at;
  }
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const scale = Math.max(Math.abs(dx), Math.abs(dy));
  const u = dx / scale;
  const v = dy / scale;
  const length = Math.sqrt(u * u + v * v);
  JOIN_VECTORS[at] = u / length;
  JOIN_VECTORS[at + 1] = v / length;
  return at + 2;
};

const pieceDirections = (piece: Piece, startAt: number): number => {
  let at = pushDirection(piece.p0, piece.p1, startAt);
  if (piece.count === 4) {
    at = pushDirection(piece.p1, piece.p2, at);
    at = pushDirection(piece.p2, piece.p3, at);
  }
  return at;
};

/**
 * Proves that consecutive pieces meet only where the first ends and the second starts.
 * A direction d with d·w > 0 for every nonzero control polygon difference w makes the position along d strictly increase over both pieces, so every other point of the first lies before the join and every other point of the second after it.
 * When such a d exists, the sum of the unit vectors at the two extremes of the differences' angular range is one.
 */
const joinOnly = (first: Piece, second: Piece): boolean => {
  const end = pieceDirections(second, pieceDirections(first, 0));
  for (let i = 0; i < end; i += 2) {
    const ax = JOIN_VECTORS[i] ?? 0;
    const ay = JOIN_VECTORS[i + 1] ?? 0;
    for (let j = i; j < end; j += 2) {
      const sx = ax + (JOIN_VECTORS[j] ?? 0);
      const sy = ay + (JOIN_VECTORS[j + 1] ?? 0);
      let allPositive = true;
      for (let k = 0; k < end; k += 2) {
        if (!(sx * (JOIN_VECTORS[k] ?? 0) + sy * (JOIN_VECTORS[k + 1] ?? 0) > 0)) {
          allPositive = false;
          break;
        }
      }
      if (allPositive) {
        return true;
      }
    }
  }
  return false;
};

const separatedOn = (axisX: number, axisY: number, first: Piece, second: Piece): boolean => {
  const f0 = axisX * first.p0.x + axisY * first.p0.y;
  const f1 = axisX * first.p1.x + axisY * first.p1.y;
  let firstLow = Math.min(f0, f1);
  let firstHigh = Math.max(f0, f1);
  if (first.count === 4) {
    const f2 = axisX * first.p2.x + axisY * first.p2.y;
    const f3 = axisX * first.p3.x + axisY * first.p3.y;
    firstLow = Math.min(Math.min(firstLow, f2), f3);
    firstHigh = Math.max(Math.max(firstHigh, f2), f3);
  }
  const s0 = axisX * second.p0.x + axisY * second.p0.y;
  const s1 = axisX * second.p1.x + axisY * second.p1.y;
  let secondLow = Math.min(s0, s1);
  let secondHigh = Math.max(s0, s1);
  if (second.count === 4) {
    const s2 = axisX * second.p2.x + axisY * second.p2.y;
    const s3 = axisX * second.p3.x + axisY * second.p3.y;
    secondLow = Math.min(Math.min(secondLow, s2), s3);
    secondHigh = Math.max(Math.max(secondHigh, s2), s3);
  }
  return firstHigh < secondLow || secondHigh < firstLow;
};

const pointAt = (piece: Piece, index: number): Point => (index === 0 ? piece.p0 : index === 1 ? piece.p1 : index === 2 ? piece.p2 : piece.p3);

const separatedByEdgesOf = (piece: Piece, first: Piece, second: Piece): boolean => {
  const { count } = piece;
  for (let i = 0; i < count; i++) {
    const a = pointAt(piece, i);
    for (let j = i + 1; j < count; j++) {
      const b = pointAt(piece, j);
      if (!samePoint(a, b)) {
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const scale = Math.max(Math.abs(dx), Math.abs(dy));
        const u = dx / scale;
        const v = dy / scale;
        const length = Math.sqrt(u * u + v * v);
        if (separatedOn(-(v / length), u / length, first, second)) {
          return true;
        }
      }
    }
  }
  return false;
};

/**
 * Proves that the convex hulls of two pieces' control points are disjoint, which keeps the pieces apart because each lies in its hull.
 * Disjoint convex polygons are separated along the normal of one of their edges, so the normals between every two control points of either piece suffice.
 * Two segments on one line are separated along that line only when their boxes are disjoint, and only pieces with intersecting boxes are compared.
 */
const hullsApart = (first: Piece, second: Piece): boolean => separatedByEdgesOf(first, first, second) || separatedByEdgesOf(second, first, second);

/**
 * Returns the orientation of a simple closed curve, the sign of its area, or 0 when rounding could have flipped the sign.
 * Green's theorem gives twice the signed area as the sum over the pieces of the integral of B(t) × B'(t).
 * Coordinates are taken relative to the first point, so that the error scales with the curve's size rather than with its distance from the origin, and each term's magnitude bounds its error.
 */
const orientationOf = (pieces: ReadonlyArray<Piece>): number => {
  const origin = pieces[0]?.p0;
  if (origin === undefined) {
    return 0;
  }
  let sum = 0;
  let magnitude = 0;
  const ox = origin.x;
  const oy = origin.y;
  const term = (weight: number, a: Point, b: Point): void => {
    const ax = a.x - ox;
    const ay = a.y - oy;
    const bx = b.x - ox;
    const by = b.y - oy;
    sum += weight * (ax * by - ay * bx);
    magnitude += weight * (Math.abs(ax * by) + Math.abs(ay * bx));
  };
  for (let i = 0; i < pieces.length; i++) {
    const piece = pieces[i];
    if (piece === undefined) {
      continue;
    }
    if (piece.count === 2) {
      term(1, piece.p0, piece.p1);
    } else {
      const { p0: a, p1: b, p2: c, p3: d } = piece;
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

const edgeWinding = (from: Point, to: Point, point: Point): -1 | 0 | 1 | undefined => {
  const upward = from.y <= point.y && to.y > point.y;
  const downward = from.y > point.y && to.y <= point.y;
  if (!upward && !downward) {
    return 0;
  }
  const side = (to.x - from.x) * (point.y - from.y) - (point.x - from.x) * (to.y - from.y);
  if (side === 0) {
    return undefined;
  }
  if (upward && side > 0) {
    return 1;
  }
  return downward && side < 0 ? -1 : 0;
};

/** The winding number of the closed control polygon around a point off every edge, or undefined when the point lies on an edge's line within its height. */
const windingAround = (pieces: ReadonlyArray<Piece>, point: Point): number | undefined => {
  let winding = 0;
  for (let i = 0; i < pieces.length; i++) {
    const piece = pieces[i];
    if (piece === undefined) {
      continue;
    }
    const w0 = edgeWinding(piece.p0, piece.p1, point);
    if (w0 === undefined) {
      return undefined;
    }
    winding += w0;
    if (piece.count === 4) {
      const w1 = edgeWinding(piece.p1, piece.p2, point);
      if (w1 === undefined) {
        return undefined;
      }
      const w2 = edgeWinding(piece.p2, piece.p3, point);
      if (w2 === undefined) {
        return undefined;
      }
      winding += w1 + w2;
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

const withinMaxCoordinate = ({ x, y }: Point): boolean => Math.abs(x) <= MAX_COORDINATE && Math.abs(y) <= MAX_COORDINATE;

const contoursOf = (subpaths: ReadonlyArray<PathSubpath>): Array<Contour> | undefined => {
  const contours: Array<Contour> = [];
  for (let s = 0; s < subpaths.length; s++) {
    const subpath = subpaths[s];
    if (subpath === undefined) {
      continue;
    }
    const { start, segments } = subpath;
    if (!withinMaxCoordinate(start)) {
      return undefined;
    }
    let second: Point | undefined;
    let hasThird = false;
    for (let i = 0; i < segments.length; i++) {
      const segment = segments[i];
      if (segment === undefined) {
        continue;
      }
      if (segment.kind === 'line') {
        const { end } = segment;
        if (!withinMaxCoordinate(end)) {
          return undefined;
        }
        if (!samePoint(end, start)) {
          if (second === undefined) {
            second = end;
          } else if (!samePoint(end, second)) {
            hasThird = true;
          }
        }
      } else {
        const { first, second: control2, end } = segment;
        if (!withinMaxCoordinate(first) || !withinMaxCoordinate(control2) || !withinMaxCoordinate(end)) {
          return undefined;
        }
        if (!samePoint(first, start)) {
          if (second === undefined) {
            second = first;
          } else if (!samePoint(first, second)) {
            hasThird = true;
          }
        }
        if (!samePoint(control2, start)) {
          if (second === undefined) {
            second = control2;
          } else if (!samePoint(control2, second)) {
            hasThird = true;
          }
        }
        if (!samePoint(end, start)) {
          if (second === undefined) {
            second = end;
          } else if (!samePoint(end, second)) {
            hasThird = true;
          }
        }
      }
    }
    // A subpath with at most two distinct points lies on one segment: it winds zero times around every point off it, and its edges cancel in the scan.
    if (second === undefined || !hasThird) {
      continue;
    }
    const pieces: Array<Piece> = [];
    let from = start;
    for (let i = 0; i < segments.length; i++) {
      const segment = segments[i];
      if (segment === undefined) {
        continue;
      }
      if (segment.kind === 'line') {
        if (!samePoint(segment.end, from)) {
          pieces.push(linePiece(from, segment.end));
        }
      } else if (!samePoint(segment.first, from) || !samePoint(segment.second, from) || !samePoint(segment.end, from)) {
        pieces.push(cubicPiece(from, segment.first, segment.second, segment.end, 0));
      }
      from = segment.end;
    }
    // ISO 32000-1:2008, 8.5.3.3.1.
    if (!samePoint(from, start)) {
      pieces.push(linePiece(from, start));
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

const comparePlaced = (a: Placed, b: Placed): number => a.piece.left - b.piece.left || a.subpath - b.subpath || a.position - b.position;

/** Splits pieces until every pair is proven apart, returning false when a pair cannot be or the steps run out. */
const separate = (contours: ReadonlyArray<Contour>, budget: Budget): boolean => {
  const placed: Array<Placed> = [];
  const active: Array<Placed> = [];
  for (;;) {
    let markedCount = 0;
    placed.length = 0;
    // Two pieces of one subpath share both end points, so their hulls meet and both are split.
    // A lone piece is a cubic whose end points coincide, which is its one double point, so it is a simple closed curve.
    for (let subpath = 0; subpath < contours.length; subpath++) {
      const pieces = contours[subpath]?.pieces;
      if (pieces === undefined) {
        continue;
      }
      for (let position = 0; position < pieces.length; position++) {
        const piece = pieces[position];
        if (piece !== undefined) {
          placed.push({ piece, subpath, position });
        }
      }
    }
    budget.placed += placed.length;
    placed.sort(comparePlaced);
    active.length = 0;
    for (let idx = 0; idx < placed.length; idx++) {
      const current = placed[idx];
      if (current === undefined) {
        continue;
      }
      const currentLeft = current.piece.left;
      let keep = 0;
      for (let k = 0; k < active.length; k++) {
        const item = active[k];
        if (item !== undefined && item.piece.right >= currentLeft) {
          active[keep++] = item;
        }
      }
      active.length = keep;

      const b = current.piece;
      const currentSubpath = current.subpath;
      const currentPos = current.position;
      const count = contours[currentSubpath]?.pieces.length ?? 0;
      for (let k = 0; k < active.length; k++) {
        const other = active[k];
        if (other === undefined) {
          continue;
        }
        budget.steps--;
        if (budget.steps < 0) {
          return false;
        }
        const a = other.piece;
        if (a.top > b.bottom || b.top > a.bottom) {
          continue;
        }
        let apart: boolean;
        if (other.subpath === currentSubpath && count >= 3) {
          const nextOfOther = other.position + 1 === count ? 0 : other.position + 1;
          const nextOfCurrent = currentPos + 1 === count ? 0 : currentPos + 1;
          if (nextOfOther === currentPos) {
            apart = joinOnly(a, b);
          } else if (nextOfCurrent === other.position) {
            apart = joinOnly(b, a);
          } else {
            apart = hullsApart(a, b);
          }
        } else {
          apart = hullsApart(a, b);
        }
        if (!apart) {
          const splitA = a.count === 4 && a.depth < MAX_DEPTH;
          const splitB = b.count === 4 && b.depth < MAX_DEPTH;
          if (!splitA && !splitB) {
            return false;
          }
          if (splitA && !a.marked) {
            a.marked = true;
            markedCount++;
          }
          if (splitB && !b.marked) {
            b.marked = true;
            markedCount++;
          }
        }
      }
      active.push(current);
    }
    if (markedCount === 0) {
      return true;
    }
    for (let c = 0; c < contours.length; c++) {
      const contour = contours[c];
      if (contour === undefined) {
        continue;
      }
      const oldPieces = contour.pieces;
      let hasMarked = false;
      for (let i = 0; i < oldPieces.length; i++) {
        if (oldPieces[i]?.marked === true) {
          hasMarked = true;
          break;
        }
      }
      if (!hasMarked) {
        continue;
      }
      const nextPieces: Array<Piece> = [];
      for (let i = 0; i < oldPieces.length; i++) {
        const piece = oldPieces[i];
        if (piece === undefined) {
          continue;
        }
        if (piece.marked) {
          pushHalves(piece, nextPieces);
        } else {
          nextPieces.push(piece);
        }
      }
      contour.pieces = nextPieces;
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
 * `charge` is called once with the work the test did, unless it did none: the steps it took, plus one for each piece placed in each sweep, since a sweep sorts and walks every piece even where it takes no step.
 */
export const coverageModeOf = (subpaths: ReadonlyArray<PathSubpath>, charge: (steps: number) => void): CoverageMode => {
  const budget: Budget = { steps: MAX_STEPS, placed: 0 };
  const mode = decide(subpaths, budget);
  const work = MAX_STEPS - Math.max(0, budget.steps) + budget.placed;
  if (work > 0) {
    charge(work);
  }
  return mode;
};

const decide = (subpaths: ReadonlyArray<PathSubpath>, budget: Budget): CoverageMode => {
  let segments = 0;
  for (let i = 0; i < subpaths.length; i++) {
    const subpath = subpaths[i];
    if (subpath === undefined) {
      continue;
    }
    const { start, segments: list } = subpath;
    const lastEnd = list.at(-1)?.end ?? start;
    segments += list.length + (samePoint(lastEnd, start) ? 0 : 1);
    if (segments > MODE_TEST_SEGMENTS) {
      return 'overlapping';
    }
  }
  const contours = contoursOf(subpaths);
  if (contours === undefined) {
    return 'overlapping';
  }
  if (!separate(contours, budget)) {
    return 'overlapping';
  }
  const orientations: Array<number> = [];
  for (let c = 0; c < contours.length; c++) {
    const contour = contours[c];
    if (contour === undefined) {
      continue;
    }
    const orientation = orientationOf(contour.pieces);
    if (orientation === 0) {
      return 'overlapping';
    }
    orientations.push(orientation);
    let left = Infinity;
    let top = Infinity;
    let right = -Infinity;
    let bottom = -Infinity;
    for (let i = 0; i < contour.pieces.length; i++) {
      const piece = contour.pieces[i];
      if (piece !== undefined) {
        left = Math.min(left, piece.left);
        top = Math.min(top, piece.top);
        right = Math.max(right, piece.right);
        bottom = Math.max(bottom, piece.bottom);
      }
    }
    contour.left = left;
    contour.top = top;
    contour.right = right;
    contour.bottom = bottom;
  }
  // Each piece of an inner subpath lies in its hull, which meets no hull of the outer subpath and so lies wholly inside it, and so does the inner subpath's control box.
  // Moving each piece of the outer subpath straight to its control polygon stays within its hull, away from the inner subpath's start, so the control polygon winds around that point as the curve does.
  let outermost = 0;
  for (let index = 0; index < contours.length; index++) {
    const contour = contours[index];
    const start = contour?.pieces[0]?.p0;
    if (contour === undefined || start === undefined) {
      return 'overlapping';
    }
    let depth = 0;
    for (let other = 0; other < contours.length; other++) {
      if (other === index) {
        continue;
      }
      const outer = contours[other];
      if (outer === undefined || contour.left < outer.left || contour.right > outer.right || contour.top < outer.top || contour.bottom > outer.bottom) {
        continue;
      }
      budget.steps -= outer.pieces.length;
      if (budget.steps < 0) {
        return 'overlapping';
      }
      const winding = windingAround(outer.pieces, start);
      // A simple closed curve winds at most once around a point, so a winding past one is a shape the separation above has not proven, and is decided overlapping rather than counted as one level of nesting.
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
