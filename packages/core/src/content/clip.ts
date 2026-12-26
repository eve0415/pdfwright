import type { Intervals } from './bands.ts';
import type { Matrix } from './matrix.ts';
import type { Point } from './path.ts';

import { vectorLength } from '../number/vectorLength.ts';
import { currentMeter } from '../operation/operation.ts';

import { Bands } from './bands.ts';
import { MAX_CLIP_VERTICES, PathBuilder, rectangleOf } from './path.ts';

/** Four corners in page space, as x y pairs, in order around the quadrilateral. */
export type Quad = readonly [number, number, number, number, number, number, number, number];

/** ISO 32000-1:2008, 8.5.4, Table 61: W uses the nonzero winding number rule and W* the even-odd rule. */
export type FillRule = 'nonzero' | 'even-odd';

export type ClipClass = 'inside' | 'outside' | 'partial' | 'unknown';

// A point closer than this to a clip boundary counts as on it, and so as inside: a glyph set flush against a clip edge is not clipped.
const ON_EDGE = 1e-6;

/** A rectangle [llx lly urx ury] transformed into page space as a closed path, such as a form's BBox (8.10.1). */
export const rectanglePath = ([left, bottom, right, top]: readonly [number, number, number, number], matrix: Matrix): PathBuilder => {
  const path = new PathBuilder(matrix);
  path.rectangle([left, bottom, right - left, top - bottom]);
  return path;
};

interface Bounds {
  readonly left: number;
  readonly bottom: number;
  readonly right: number;
  readonly top: number;
}

interface ClipPath {
  /** The path's subpaths of two or more points. */
  readonly polygons: ReadonlyArray<ReadonlyArray<Point>>;
  readonly rule: FillRule;
  readonly bounds: Bounds;
  /** The edges a test against the path walks: one for each point of every polygon. */
  readonly edges: number;
  /** Whether the path is one rectangle with sides parallel to the page axes, positive area and coordinates within RECTANGLE_LIMIT, so that a point well inside its bounds is inside it without walking its edges. */
  readonly rectangle: boolean;
  /** The path's edges listed by band, built at the first test that walks them; null when the path is not indexed. */
  index: EdgeIndex | null | undefined;
}

interface EdgeIndex {
  readonly edges: ReadonlyArray<readonly [Point, Point]>;
  /** Edges by the horizontal bands their y spans, widened by the margin, meet. */
  readonly rows: Bands;
  /** For each edge, the last query that listed it, so that a quad test takes each edge once. */
  readonly seen: Int32Array;
  query: number;
}

// Bytes charged to the operation's processed-bytes budget for each step of classifying against a clip. A step is one path visited, one edge or band entry indexed or read, or one edge a test walks, which costs about as much as inflating eight bytes of page content.
const STEP_BYTES = 8;
// Steps charged for each edge that classifying a quad against a path walks, which tests the edge against every side of the quad.
const QUAD_EDGE_STEPS = 4;
// Steps charged for sampling a quad and setting up its sides against a path whose bounds it overlaps, which costs about as much as walking that many edges.
const QUAD_SETUP_STEPS = 16;

const charge = (steps: number): void => {
  currentMeter().charge(STEP_BYTES * steps);
};

// Coordinates of at most this magnitude have finite differences, so the turns that test a point against a rectangle's sides have exact signs.
const RECTANGLE_LIMIT = 2 ** 1020;

const isRectangle = (polygons: ReadonlyArray<ReadonlyArray<Point>>): boolean => {
  const [polygon] = polygons;
  return (
    polygons.length === 1 &&
    polygon !== undefined &&
    rectangleOf(polygon) !== undefined &&
    polygon.every(([x, y]) => Math.abs(x) <= RECTANGLE_LIMIT && Math.abs(y) <= RECTANGLE_LIMIT)
  );
};

const edgeCount = (polygons: ReadonlyArray<ReadonlyArray<Point>>): number => polygons.reduce((total, polygon) => total + polygon.length, 0);

// A path of fewer edges is walked whole: its walk costs no more than a lookup in an index.
const INDEXED_EDGES = 16;
// The entries an index of a path of E edges may hold, as a multiple of E: past it the bands are halved, so that edges spanning many bands cannot make the index quadratic in E.
const ENTRIES_PER_EDGE = 8;

// The edges of a path listed by horizontal band, or null when the path has too few edges or a coordinate past RECTANGLE_LIMIT or not finite.
// The margin around each edge's spans covers how far onSegment's nearest point can land outside them by rounding, about 6 × 2^-53 times the largest coordinate, and how far rounding moves the length and the differences it takes, with room to spare.
const buildIndex = (path: ClipPath): EdgeIndex | null => {
  if (path.edges < INDEXED_EDGES) {
    return null;
  }
  const edges = [...edgesOf(path.polygons)];
  let largest = 0;
  for (const [[ax, ay], [bx, by]] of edges) {
    largest = Math.max(largest, Math.abs(ax), Math.abs(ay), Math.abs(bx), Math.abs(by));
  }
  // Math.max gives NaN for a NaN coordinate, which fails this test too.
  if (!(largest <= RECTANGLE_LIMIT)) {
    charge(edges.length);
    return null;
  }
  const margin = ON_EDGE * (1 + 2 ** -40) + 2 ** -44 * largest;
  const spans: Intervals = {
    lows: Float64Array.from(edges, ([a, b]) => Math.min(a[1], b[1]) - margin),
    highs: Float64Array.from(edges, ([a, b]) => Math.max(a[1], b[1]) + margin),
  };
  const { bounds } = path;
  const rows = Bands.build(spans, [bounds.bottom - margin, bounds.top + margin], ENTRIES_PER_EDGE * edges.length);
  charge(edges.length + rows.steps);
  return rows.bands === undefined ? null : { edges, rows: rows.bands, seen: new Int32Array(edges.length), query: 0 };
};

const listedEdges = (index: EdgeIndex, items: Int32Array): Array<readonly [Point, Point]> => {
  const edges: Array<readonly [Point, Point]> = [];
  for (const item of items) {
    const edge = index.edges[item];
    if (edge !== undefined) {
      edges.push(edge);
    }
  }
  return edges;
};

const indexOf = (path: ClipPath): EdgeIndex | null => {
  if (path.index === undefined) {
    path.index = buildIndex(path);
  }
  return path.index;
};

const boundsOf = (points: Iterable<Point>): Bounds => {
  let [left, bottom, right, top] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, y] of points) {
    left = Math.min(left, x);
    bottom = Math.min(bottom, y);
    right = Math.max(right, x);
    top = Math.max(top, y);
  }
  return { left, bottom, right, top };
};

const EVERYWHERE: Bounds = { left: -Infinity, bottom: -Infinity, right: Infinity, top: Infinity };

// The intersection of two bounds; NaN in either stays NaN, so that no comparison with the result holds.
const meet = (a: Bounds, b: Bounds): Bounds => ({
  left: Math.max(a.left, b.left),
  bottom: Math.max(a.bottom, b.bottom),
  right: Math.min(a.right, b.right),
  top: Math.min(a.top, b.top),
});

const overlaps = (a: Bounds, b: Bounds): boolean => a.left <= b.right && b.left <= a.right && a.bottom <= b.top && b.bottom <= a.top;

// The sign of the turn from a→b to a→p: positive when p lies to the left of the line through a and b.
const cross = (a: Point, b: Point, p: Point): number => (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);

const onSegment = (a: Point, b: Point, p: Point): boolean => {
  const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
  const length = dx * dx + dy * dy;
  const t = length === 0 ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / length));
  return vectorLength(a[0] + t * dx - p[0], a[1] + t * dy - p[1]) <= ON_EDGE;
};

// Every edge of the polygons, each closed implicitly: 8.5.3.3.1, "Any subpaths that are open shall be implicitly closed before being filled".
const edgesOf = function* (polygons: ReadonlyArray<ReadonlyArray<Point>>): Generator<readonly [Point, Point]> {
  for (const polygon of polygons) {
    for (const [index, point] of polygon.entries()) {
      const next = polygon[(index + 1) % polygon.length];
      if (next !== undefined) {
        yield [point, next];
      }
    }
  }
};

// 8.5.3.3.2 and 8.5.3.3.3: the winding number counts signed crossings of a ray from the point, and the even-odd rule takes its parity; a point on the boundary is inside.
const insidePath = (path: ClipPath, p: Point): boolean => {
  const { bounds } = path;
  if (p[0] < bounds.left - ON_EDGE || p[0] > bounds.right + ON_EDGE || p[1] < bounds.bottom - ON_EDGE || p[1] > bounds.top + ON_EDGE) {
    charge(1);
    return false;
  }
  // A point farther than ON_EDGE inside a rectangle's sides lies between its two vertical sides, exactly one of which the ray from it crosses, so the walk below would find it inside by either rule (8.5.3.3.2 and 8.5.3.3.3). The signs of the turns are exact, since each horizontal side has ends of equal y and coordinates within RECTANGLE_LIMIT have finite differences.
  if (path.rectangle && p[0] > bounds.left + ON_EDGE && p[0] < bounds.right - ON_EDGE && p[1] > bounds.bottom + ON_EDGE && p[1] < bounds.top - ON_EDGE) {
    charge(1);
    return true;
  }
  // An edge whose y span, widened by the margin, leaves out p.y neither crosses the ray from p, which needs p.y within the span, nor passes within ON_EDGE of p, so the walk gives the same answer without it.
  const index = Number.isFinite(p[0]) && Number.isFinite(p[1]) ? indexOf(path) : null;
  const listed = index === null ? undefined : listedEdges(index, index.rows.itemsOf(index.rows.band(p[1])));
  charge(1 + (listed === undefined ? path.edges : listed.length));
  const walked = listed ?? edgesOf(path.polygons);
  let winding = 0;
  for (const [a, b] of walked) {
    if (onSegment(a, b, p)) {
      return true;
    }
    if (a[1] <= p[1]) {
      if (b[1] > p[1] && cross(a, b, p) > 0) {
        winding++;
      }
    } else if (b[1] <= p[1] && cross(a, b, p) < 0) {
      winding--;
    }
  }
  return path.rule === 'nonzero' ? winding !== 0 : Math.abs(winding) % 2 === 1;
};

// Whether the segments cross at a point inside both, not merely touching.
const crosses = ([a, b]: readonly [Point, Point], [c, d]: readonly [Point, Point]): boolean => {
  const [d1, d2, d3, d4] = [cross(c, d, a), cross(c, d, b), cross(a, b, c), cross(a, b, d)];
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
};

// Whether a point lies strictly inside a convex quadrilateral.
const strictlyInsideQuad = (corners: ReadonlyArray<Point>, p: Point): boolean => {
  const signs = corners.map((corner, index) => Math.sign(cross(corner, corners[(index + 1) % corners.length] ?? corner, p)));
  return signs.every(sign => sign > 0) || signs.every(sign => sign < 0);
};

interface Candidates {
  readonly edges: ReadonlyArray<readonly [Point, Point]>;
  /** The bands and band entries read to find them. */
  readonly scanned: number;
}

/**
 * The only edges that can make the loop of classifyAgainst find the boundary in a quad whose sides are horizontal and vertical, or undefined to walk them all: the path is not indexed, the quad is not such a rectangle within RECTANGLE_LIMIT, or finding them would read more band entries than the path has edges.
 * Each side of such a quad has two ends of equal y or of equal x, so one product of each turn of an edge's ends against it is exactly zero and the turn has the sign of the other product, or none when that product underflows. Then crosses against a horizontal side needs the edge's y span to hold the side's y strictly inside it, and strictlyInsideQuad needs a point's y strictly between the quad's, which a vertex or midpoint of an edge has only when the edge's y span meets the quad's.
 * Against a vertical side at x, crosses also needs the side's ends on either side of the edge's line. When the edge's y span, widened by the margin, misses the quad's, both ends lie farther than the margin from where the edge crosses x, so each turn of an end against the edge exceeds the rounding of its computation, under 2^-49 times the edge's width and the largest coordinate, and has its exact sign, which is the same for both ends.
 * So the edges listed in the rows the quad's y range meets include every edge that can find the boundary.
 */
const boxCandidates = (path: ClipPath, corners: ReadonlyArray<Point>): Candidates | undefined => {
  const box = rectangleOf(corners);
  if (box === undefined || box.some(value => !(Math.abs(value) <= RECTANGLE_LIMIT))) {
    return undefined;
  }
  const index = indexOf(path);
  if (index === null) {
    return undefined;
  }
  const [, bottom, , top] = box;
  const { rows, seen } = index;
  const query = ++index.query;
  const lists = Array.from({ length: rows.band(top) - rows.band(bottom) + 1 }, (_, offset) => rows.itemsOf(rows.band(bottom) + offset));
  const scanned = lists.reduce((total, list) => total + list.length, lists.length);
  if (scanned > path.edges) {
    charge(lists.length);
    return undefined;
  }
  const edges: Array<readonly [Point, Point]> = [];
  for (const list of lists) {
    for (const item of list) {
      const edge = index.edges[item];
      if (seen[item] !== query && edge !== undefined) {
        seen[item] = query;
        edges.push(edge);
      }
    }
  }
  return { edges, scanned };
};

const classifyAgainst = (path: ClipPath, corners: ReadonlyArray<Point>, quadBounds: Bounds): 'inside' | 'outside' | 'partial' => {
  charge(1);
  if (!overlaps(path.bounds, quadBounds)) {
    return 'outside';
  }
  charge(QUAD_SETUP_STEPS);
  const [x0, y0] = corners[0] ?? [0, 0];
  const [x2, y2] = corners[2] ?? [0, 0];
  const samples = [...corners, [(x0 + x2) / 2, (y0 + y2) / 2] as const];
  const inside = samples.filter(sample => insidePath(path, sample)).length;
  if (inside !== 0 && inside !== samples.length) {
    return 'partial';
  }
  // All samples agree, but the boundary may still pass through the quad: an edge crossing one of its sides, a vertex within it, or an edge between two points of its boundary, whose midpoint is then within it.
  const sides = corners.map((corner, index) => [corner, corners[(index + 1) % corners.length] ?? corner] as const);
  const near = boxCandidates(path, corners);
  charge(near === undefined ? QUAD_EDGE_STEPS * path.edges : near.scanned + QUAD_EDGE_STEPS * near.edges.length);
  for (const edge of near?.edges ?? edgesOf(path.polygons)) {
    const [[ax, ay], [bx, by]] = edge;
    const midpoint = [(ax + bx) / 2, (ay + by) / 2] as const;
    if (sides.some(side => crosses(side, edge)) || strictlyInsideQuad(corners, edge[0]) || strictlyInsideQuad(corners, midpoint)) {
      return 'partial';
    }
  }
  return inside === 0 ? 'outside' : 'inside';
};

// The quad is sampled on a grid of this many points per side where paths must be tested together.
const GRID = 9;

// Points spread evenly over a quadrilateral, corners and edges included.
const gridPoints = (corners: ReadonlyArray<Point>): Array<Point> => {
  const [[x0, y0] = [0, 0], [x1, y1] = [0, 0], [x2, y2] = [0, 0], [x3, y3] = [0, 0]] = corners;
  const points: Array<Point> = [];
  for (let row = 0; row < GRID; row++) {
    for (let column = 0; column < GRID; column++) {
      const [u, v] = [column / (GRID - 1), row / (GRID - 1)];
      const [bottomX, bottomY] = [x0 + (x1 - x0) * u, y0 + (y1 - y0) * u];
      const [topX, topY] = [x3 + (x2 - x3) * u, y3 + (y2 - y3) * u];
      points.push([bottomX + (topX - bottomX) * v, bottomY + (topY - bottomY) * v]);
    }
  }
  return points;
};

/**
 * The current clipping path (8.5.4), as the intersection of paths in page space flattened to polygons, each with its fill rule.
 * A clip is immutable: intersecting it makes a new one that shares the paths already there, so each event can keep the clip it was painted under.
 */
export class Clip {
  /** 8.5.4: "The initial clipping path shall include the entire page." */
  static readonly NONE: Clip = new Clip(undefined, undefined, 0);

  private readonly parent: Clip | undefined;
  private readonly path: ClipPath | undefined;
  /** The number of vertices of all the clip's paths. */
  readonly vertices: number;
  // The number of the clip's paths.
  private readonly count: number;
  // The intersection of every path's bounds widened by ON_EDGE: a point outside it is outside some path.
  private readonly widened: Bounds;
  // When every path is a rectangle, the intersection of their bounds narrowed by ON_EDGE: a point inside it is inside every path.
  private readonly narrowed: Bounds | undefined;

  private constructor(parent: Clip | undefined, path: ClipPath | undefined, vertices: number) {
    this.parent = parent;
    this.path = path;
    this.vertices = vertices;
    this.count = (parent?.count ?? 0) + (path === undefined ? 0 : 1);
    const widened = parent?.widened ?? EVERYWHERE;
    const narrowed = parent === undefined ? EVERYWHERE : parent.narrowed;
    if (path === undefined) {
      this.widened = widened;
      this.narrowed = narrowed;
      return;
    }
    const { left, bottom, right, top } = path.bounds;
    this.widened = meet(widened, { left: left - ON_EDGE, bottom: bottom - ON_EDGE, right: right + ON_EDGE, top: top + ON_EDGE });
    this.narrowed =
      narrowed === undefined || !path.rectangle
        ? undefined
        : meet(narrowed, { left: left + ON_EDGE, bottom: bottom + ON_EDGE, right: right - ON_EDGE, top: top - ON_EDGE });
  }

  /** This clip intersected with a path, as W or W* followed by a painting operator make it. */
  intersect(path: PathBuilder, rule: FillRule): Clip {
    const vertices = this.vertices + path.vertices;
    // Past the limit the clip is only ever classified `unknown`, so no path of it is kept.
    if (vertices > MAX_CLIP_VERTICES) {
      return new Clip(undefined, undefined, vertices);
    }
    // A subpath of one point has no edge and encloses no area in page space, so no test walks it or reads its bounds: an m that another m follows leaves "no vestige" (ISO 32000-1:2008, 8.5.2.1, Table 59), a trailing m "shall produce no output", and m h paints only "the single device pixel lying under that point", which is "device-dependent" (8.5.3.3.1), as is the clip it makes (8.5.4). A subpath of two points stays: its boundary is inside, as a filled region meets every pixel its boundary passes through "even if the interior of the filling region is empty" (10.6.4, NOTE 1).
    const polygons = path.polygons().filter(polygon => polygon.length > 1);
    return new Clip(
      this,
      { polygons, rule, bounds: boundsOf(polygons.flat()), edges: edgeCount(polygons), rectangle: isRectangle(polygons), index: undefined },
      vertices,
    );
  }

  /** This clip intersected with a path whose shape is not known, such as glyph outlines, which makes every later classification `unknown`. */
  intersectUnknown(): Clip {
    return new Clip(undefined, undefined, Math.max(this.vertices, MAX_CLIP_VERTICES + 1));
  }

  private *paths(): Generator<ClipPath> {
    if (this.path !== undefined) {
      yield this.path;
    }
    for (let clip = this.parent; clip !== undefined; clip = clip.parent) {
      if (clip.path !== undefined) {
        yield clip.path;
      }
    }
  }

  /** Whether a point in page space is inside the clip; `unknown` past MAX_CLIP_VERTICES. Charges the running operation for the paths and edges it visits. */
  classifyPoint(x: number, y: number): 'inside' | 'outside' | 'unknown' {
    if (this === Clip.NONE) {
      return 'inside';
    }
    if (this.vertices > MAX_CLIP_VERTICES) {
      return 'unknown';
    }
    // These bounds answer as the paths' own tests would: a point outside `widened` fails the bounds check of some path, and one inside `narrowed` passes the rectangle check of every path.
    const { widened, narrowed } = this;
    if (x < widened.left || x > widened.right || y < widened.bottom || y > widened.top) {
      charge(1);
      return 'outside';
    }
    if (narrowed !== undefined && x > narrowed.left && x < narrowed.right && y > narrowed.bottom && y < narrowed.top) {
      charge(1);
      return 'inside';
    }
    for (const path of this.paths()) {
      if (!insidePath(path, [x, y])) {
        return 'outside';
      }
    }
    return 'inside';
  }

  /**
   * Whether a quad in page space lies inside the clip, outside it, or across its boundary; `unknown` past MAX_CLIP_VERTICES.
   * A quad that crosses two or more of the clip's paths is classified against their intersection by a grid of points over it: when none lies inside every path, it is outside, so a sliver of the intersection narrower than the grid's spacing reads as outside.
   * Charges the running operation for the paths and edges it visits.
   */
  classifyQuad(quad: Quad): ClipClass {
    if (this === Clip.NONE) {
      return 'inside';
    }
    if (this.vertices > MAX_CLIP_VERTICES) {
      return 'unknown';
    }
    const [x0, y0, x1, y1, x2, y2, x3, y3] = quad;
    const corners: Array<Point> = [
      [x0, y0],
      [x1, y1],
      [x2, y2],
      [x3, y3],
    ];
    const quadBounds = boundsOf(corners);
    let result: ClipClass = 'inside';
    for (const path of this.paths()) {
      const found = classifyAgainst(path, corners, quadBounds);
      if (found === 'outside') {
        return 'outside';
      }
      if (found === 'partial') {
        result = 'partial';
      }
    }
    const crossed = result === 'partial' && this.count > 1;
    if (crossed && !gridPoints(corners).some(([x, y]) => this.classifyPoint(x, y) === 'inside')) {
      return 'outside';
    }
    return result;
  }
}
