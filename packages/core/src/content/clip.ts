import type { HeldCount } from '../error/heldCount.ts';
import type { Matrix } from '../number/matrix.ts';
import type { Intervals } from './bands.ts';
import type { Point } from './path.ts';

import { vectorLength } from '../number/vectorLength.ts';
import { currentMeter } from '../operation/operation.ts';

import { Bands } from './bands.ts';
import { MAX_CLIP_VERTICES, PathBuilder, rectangleOf } from './path.ts';

/** Four corners in page space, as x y pairs, in order around the quadrilateral. */
export type Quad = readonly [number, number, number, number, number, number, number, number];

/** ISO 32000-1:2008, 8.5.4, Table 61: W uses the nonzero winding number rule and W* the even-odd rule. */
export type FillRule = 'nonzero' | 'even-odd';

/** How a quadrilateral lies against a clipping path; `unknown` where the path's shape is not known. */
export type ClipClass = 'inside' | 'outside' | 'partial' | 'unknown';

// A point closer than this to a clip boundary counts as on it, and so as inside: a glyph set flush against a clip edge is not clipped.
const ON_EDGE = 1e-6;

// The bytes a Clip is counted at beside the edges of its path and their index: 768, above the 709 bytes that 50,000 clips of one rectangle each held beside their edges on Node 26, measured as heap used plus ArrayBuffers after a forced collection.
const CLIP_HELD_BYTES = 768;
// The bytes each edge holds: four numbers of 8 bytes.
const EDGE_BYTES = 32;
// The most bytes the index of a path holds for each of its edges: ENTRIES_PER_EDGE band entries, a band's offset and the last query, of 4 bytes each.
const INDEX_EDGE_BYTES = 40;
// The bytes an index is counted at beside its edges: 640, above the 619 bytes more that 20,000 clips of 16 edges held once indexed, measured in the same way.
const INDEX_HELD_BYTES = 640;

/** A rectangle [llx lly urx ury] transformed into page space as a closed path, such as a form's BBox (8.10.1). */
export const rectanglePath = (rectangle: readonly [number, number, number, number], matrix: Matrix): PathBuilder => {
  const path = new PathBuilder(matrix);
  path.box(rectangle);
  return path;
};

interface Bounds {
  readonly left: number;
  readonly bottom: number;
  readonly right: number;
  readonly top: number;
}

interface ClipPath {
  /** The edges of the path's subpaths of two or more points, four numbers each: the x and y of the edge's start and those of its end. A subpath has an edge from each of its points to the next, and one from the last back to the first: 8.5.3.3.1, "Any subpaths that are open shall be implicitly closed before being filled". */
  readonly segments: Float64Array;
  /** The number of those edges, which a test against the path walks. */
  readonly edges: number;
  readonly rule: FillRule;
  readonly bounds: Bounds;
  /** Whether the path is one rectangle with sides parallel to the page axes, positive area and coordinates within RECTANGLE_LIMIT, so that a point well inside its bounds is inside it without walking its edges. */
  readonly rectangle: boolean;
  /** The path's edges listed by band, built at the first test that walks them; null when the path is not indexed. */
  index: EdgeIndex | null | undefined;
}

interface EdgeIndex {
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

// The edges of the polygons, as ClipPath keeps them; `edges` is the number of their points.
const segmentsOf = (polygons: ReadonlyArray<ReadonlyArray<Point>>, edges: number): Float64Array => {
  const segments = new Float64Array(EDGE_NUMBERS * edges);
  let at = 0;
  for (const polygon of polygons) {
    for (const [index, [x, y]] of polygon.entries()) {
      const [nextX, nextY] = polygon[index + 1] ?? polygon[0] ?? [x, y];
      segments[at++] = x;
      segments[at++] = y;
      segments[at++] = nextX;
      segments[at++] = nextY;
    }
  }
  return segments;
};

// The numbers of each edge in ClipPath `segments`.
const EDGE_NUMBERS = 4;
// A path of fewer edges is walked whole: its walk costs no more than a lookup in an index.
const INDEXED_EDGES = 16;
// The entries an index of a path of E edges may hold, as a multiple of E: past it the bands are halved, so that edges spanning many bands cannot make the index quadratic in E.
const ENTRIES_PER_EDGE = 8;

// The edges of a path listed by horizontal band, or null when the path has too few edges or a coordinate past RECTANGLE_LIMIT or not finite.
// The margin around each edge's spans covers how far onSegment's nearest point can land outside them by rounding, about 6 × 2^-53 times the largest coordinate, and how far rounding moves vectorLength and the differences it takes, with room to spare.
const buildIndex = (path: ClipPath): EdgeIndex | null => {
  if (path.edges < INDEXED_EDGES) {
    return null;
  }
  const { segments, edges } = path;
  let largest = 0;
  for (const value of segments) {
    largest = Math.max(largest, Math.abs(value));
  }
  // Math.max gives NaN for a NaN coordinate, which fails this test too.
  if (!(largest <= RECTANGLE_LIMIT)) {
    charge(edges);
    return null;
  }
  const margin = ON_EDGE * (1 + 2 ** -40) + 2 ** -44 * largest;
  const spans: Intervals = { lows: new Float64Array(edges), highs: new Float64Array(edges) };
  for (let edge = 0; edge < edges; edge++) {
    const [ay, by] = [segments[EDGE_NUMBERS * edge + 1] ?? 0, segments[EDGE_NUMBERS * edge + 3] ?? 0];
    spans.lows[edge] = Math.min(ay, by) - margin;
    spans.highs[edge] = Math.max(ay, by) + margin;
  }
  const { bounds } = path;
  const rows = Bands.build(spans, [bounds.bottom - margin, bounds.top + margin], ENTRIES_PER_EDGE * edges);
  charge(edges + rows.steps);
  return rows.bands === undefined ? null : { rows: rows.bands, seen: new Int32Array(edges), query: 0 };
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

// Coordinates of at most this magnitude have finite squares, so that onSegment finds how far a point is from an edge.
const DISTANCE_LIMIT = 2 ** 500;

// Whether every point of `inner` is in `outer`, within DISTANCE_LIMIT.
const holds = (outer: Bounds, inner: Bounds): boolean =>
  outer.left >= -DISTANCE_LIMIT &&
  outer.bottom >= -DISTANCE_LIMIT &&
  outer.right <= DISTANCE_LIMIT &&
  outer.top <= DISTANCE_LIMIT &&
  outer.left <= inner.left &&
  outer.bottom <= inner.bottom &&
  outer.right >= inner.right &&
  outer.top >= inner.top;

// The sign of the turn from a→b to a→p: positive when p lies to the left of the line through a and b.
const cross = (ax: number, ay: number, bx: number, by: number, px: number, py: number): number => (bx - ax) * (py - ay) - (by - ay) * (px - ax);

const onSegment = (ax: number, ay: number, bx: number, by: number, px: number, py: number): boolean => {
  const [dx, dy] = [bx - ax, by - ay];
  const length = dx * dx + dy * dy;
  const t = length === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / length));
  return vectorLength(ax + t * dx - px, ay + t * dy - py) <= ON_EDGE;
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
  const listed = index?.rows.itemsOf(index.rows.band(p[1]));
  const count = listed?.length ?? path.edges;
  charge(1 + count);
  const { segments } = path;
  const [px, py] = p;
  let winding = 0;
  for (let item = 0; item < count; item++) {
    const at = EDGE_NUMBERS * (listed?.[item] ?? item);
    const [ax, ay, bx, by] = [segments[at] ?? 0, segments[at + 1] ?? 0, segments[at + 2] ?? 0, segments[at + 3] ?? 0];
    if (onSegment(ax, ay, bx, by, px, py)) {
      return true;
    }
    if (ay <= py) {
      if (by > py && cross(ax, ay, bx, by, px, py) > 0) {
        winding++;
      }
    } else if (by <= py && cross(ax, ay, bx, by, px, py) < 0) {
      winding--;
    }
  }
  return path.rule === 'nonzero' ? winding !== 0 : Math.abs(winding) % 2 === 1;
};

// Whether the side from (ax, ay) to (bx, by) and the edge from (cx, cy) to (dx, dy) cross at a point inside both, not merely touching.
const crosses = (ax: number, ay: number, bx: number, by: number, cx: number, cy: number, dx: number, dy: number): boolean => {
  const [d1, d2] = [cross(cx, cy, dx, dy, ax, ay), cross(cx, cy, dx, dy, bx, by)];
  if (!((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0))) {
    return false;
  }
  const [d3, d4] = [cross(ax, ay, bx, by, cx, cy), cross(ax, ay, bx, by, dx, dy)];
  return (d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0);
};

// Whether a point lies strictly inside a convex quadrilateral: to the same side of each of its four sides.
const strictlyInsideQuad = ([x0, y0, x1, y1, x2, y2, x3, y3]: Quad, px: number, py: number): boolean => {
  const sign = Math.sign(cross(x0, y0, x1, y1, px, py));
  return (
    Math.abs(sign) === 1 &&
    Math.sign(cross(x1, y1, x2, y2, px, py)) === sign &&
    Math.sign(cross(x2, y2, x3, y3, px, py)) === sign &&
    Math.sign(cross(x3, y3, x0, y0, px, py)) === sign
  );
};

interface Candidates {
  /** The numbers of the edges, each once. */
  readonly edges: ReadonlyArray<number>;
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
  const edges: Array<number> = [];
  for (const list of lists) {
    for (const item of list) {
      if (seen[item] !== query) {
        seen[item] = query;
        edges.push(item);
      }
    }
  }
  return { edges, scanned };
};

const classifyAgainst = (path: ClipPath, quad: Quad, corners: ReadonlyArray<Point>, quadBounds: Bounds): 'inside' | 'outside' | 'partial' => {
  charge(1);
  if (!overlaps(path.bounds, quadBounds)) {
    return 'outside';
  }
  charge(QUAD_SETUP_STEPS);
  const [x0, y0, x1, y1, x2, y2, x3, y3] = quad;
  const samples = [...corners, [(x0 + x2) / 2, (y0 + y2) / 2] as const];
  const inside = samples.filter(sample => insidePath(path, sample)).length;
  if (inside !== 0 && inside !== samples.length) {
    return 'partial';
  }
  // All samples agree, but the boundary may still pass through the quad: an edge crossing one of its sides, a vertex within it, or an edge between two points of its boundary, whose midpoint is then within it.
  const near = boxCandidates(path, corners);
  const count = near?.edges.length ?? path.edges;
  charge(QUAD_EDGE_STEPS * count + (near?.scanned ?? 0));
  const { segments } = path;
  for (let item = 0; item < count; item++) {
    const at = EDGE_NUMBERS * (near?.edges[item] ?? item);
    const [ax, ay, bx, by] = [segments[at] ?? 0, segments[at + 1] ?? 0, segments[at + 2] ?? 0, segments[at + 3] ?? 0];
    if (
      crosses(x0, y0, x1, y1, ax, ay, bx, by) ||
      crosses(x1, y1, x2, y2, ax, ay, bx, by) ||
      crosses(x2, y2, x3, y3, ax, ay, bx, by) ||
      crosses(x3, y3, x0, y0, ax, ay, bx, by) ||
      strictlyInsideQuad(quad, ax, ay) ||
      strictlyInsideQuad(quad, (ax + bx) / 2, (ay + by) / 2)
    ) {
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
  static readonly NONE: Clip = new Clip(undefined, undefined, 0, 0);

  /** The clip this one was made from by intersecting it, undefined where it keeps none of that clip's paths. */
  readonly parent: Clip | undefined;
  private readonly path: ClipPath | undefined;
  /** The number of vertices of all the clip's paths. */
  readonly vertices: number;
  // The number of paths intersected, those left out because another path of the clip lies inside them included.
  private readonly count: number;
  // The intersection of every path's bounds widened by ON_EDGE: a point outside it is outside some path.
  private readonly widened: Bounds;
  // When every path is a rectangle, the intersection of their bounds narrowed by ON_EDGE: a point inside it is inside every path.
  private readonly narrowed: Bounds | undefined;

  private constructor(parent: Clip | undefined, path: ClipPath | undefined, vertices: number, count: number) {
    this.parent = parent;
    this.path = path;
    this.vertices = vertices;
    this.count = count;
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

  // The clip without the rectangles last added to it that hold `bounds`, one step for each.
  private static withoutHolders(clip: Clip, bounds: Bounds): Clip {
    let kept = clip;
    while (kept.path?.rectangle === true && kept.parent !== undefined && holds(kept.path.bounds, bounds)) {
      charge(1);
      kept = kept.parent;
    }
    return kept;
  }

  /** This clip intersected with a path, as W or W* followed by a painting operator make it. Charges the running operation CLIP_HELD_BYTES, and EDGE_BYTES for each edge kept, before it keeps them. */
  intersect(path: PathBuilder, rule: FillRule): Clip {
    const polygons = path.polygons();
    const bounds = boundsOf(polygons.flat());
    const rectangle = isRectangle(polygons);
    const count = this.count + 1;
    // A rectangle that holds the other one adjacent to it in the clip changes no answer, since a point within ON_EDGE of the smaller is within ON_EDGE of the larger, up to the rounding of a distance of about ON_EDGE itself, so only the smaller is kept: a page that narrows its clip again and again without q and Q makes no longer clip (8.5.4).
    if (rectangle && this.path?.rectangle === true && holds(bounds, this.path.bounds)) {
      currentMeter().charge(CLIP_HELD_BYTES);
      return new Clip(this.parent, this.path, this.vertices, count);
    }
    const parent = rectangle ? Clip.withoutHolders(this, bounds) : this;
    const vertices = parent.vertices + path.vertices;
    // Past the limit the clip is only ever classified `unknown`, so no path of it is kept.
    if (vertices > MAX_CLIP_VERTICES) {
      currentMeter().charge(CLIP_HELD_BYTES);
      return new Clip(undefined, undefined, vertices, count);
    }
    const edges = polygons.reduce((total, polygon) => total + polygon.length, 0);
    currentMeter().charge(CLIP_HELD_BYTES + EDGE_BYTES * edges);
    return new Clip(parent, { segments: segmentsOf(polygons, edges), edges, rule, bounds, rectangle, index: undefined }, vertices, count);
  }

  /** This clip intersected with a path whose shape is not known, such as glyph outlines, which makes every later classification `unknown`. */
  intersectUnknown(): Clip {
    return new Clip(undefined, undefined, Math.max(this.vertices, MAX_CLIP_VERTICES + 1), this.count + 1);
  }

  /** The bytes the clip is counted at beside its parent: CLIP_HELD_BYTES and EDGE_BYTES for each edge, with INDEX_HELD_BYTES and INDEX_EDGE_BYTES for each edge more for a path that is indexed at the first test that walks it. */
  get heldBytes(): number {
    const edges = this.path?.edges ?? 0;
    return CLIP_HELD_BYTES + edges * EDGE_BYTES + (edges < INDEXED_EDGES ? 0 : INDEX_HELD_BYTES + edges * INDEX_EDGE_BYTES);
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
    // As for a point: a quad outside `widened` misses the bounds of some path, and no edge of a path reaches one inside `narrowed`.
    const { widened, narrowed } = this;
    if (!overlaps(widened, quadBounds)) {
      charge(1);
      return 'outside';
    }
    if (
      narrowed !== undefined &&
      quadBounds.left > narrowed.left &&
      quadBounds.right < narrowed.right &&
      quadBounds.bottom > narrowed.bottom &&
      quadBounds.top < narrowed.top
    ) {
      charge(1);
      return 'inside';
    }
    let result: ClipClass = 'inside';
    for (const path of this.paths()) {
      const found = classifyAgainst(path, quad, corners, quadBounds);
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

/**
 * Counts through `held` the clips a call keeps after the graphics states that set them are gone, each one, and each it was made from, once, before it is kept, until `releaseHeld` (CWE-770); with no `held` it counts nothing.
 * A clip kept by no more than the graphics states in force is not counted: the paths of each hold at most MAX_CLIP_VERTICES together.
 */
export class KeptClips {
  private readonly held: HeldCount | undefined;
  private readonly counted = new WeakSet<Clip>();
  private bytes = 0;

  constructor(held?: HeldCount) {
    this.held = held;
  }

  keep(clip: Clip): void {
    if (this.held === undefined) {
      return;
    }
    for (let kept: Clip | undefined = clip; kept !== undefined && kept !== Clip.NONE && !this.counted.has(kept); kept = kept.parent) {
      const { heldBytes } = kept;
      this.held.reserve(heldBytes);
      this.bytes += heldBytes;
      this.counted.add(kept);
    }
  }

  releaseHeld(): void {
    this.held?.release(this.bytes);
    this.bytes = 0;
  }
}
