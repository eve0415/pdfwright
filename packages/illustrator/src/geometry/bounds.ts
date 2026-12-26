import type {
  Coordinate,
  IllustratorDocument,
  Item,
  Layer,
  PathGeometry,
  Point,
  RasterItem,
  RasterPlacement,
  Segment,
  Stroke,
  Subpath,
} from '../model/illustratorDocument.ts';

import { coordinateNumber } from '../model/coordinateNumber.ts';
import { cubicSegments } from '../model/cubicSegments.ts';
import { firstArtboard } from '../model/firstArtboard.ts';
import { matrixCorners } from '../model/rasterMatrix.ts';

export interface Bounds {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

const number = coordinateNumber;
const xy = (point: Point): readonly [number, number] => [number(point[0]), number(point[1])];

const includePoint = (bounds: Bounds, x: number, y: number): Bounds => ({
  minX: Math.min(bounds.minX, x),
  minY: Math.min(bounds.minY, y),
  maxX: Math.max(bounds.maxX, x),
  maxY: Math.max(bounds.maxY, y),
});

const union = (left: Bounds | undefined, right: Bounds): Bounds =>
  left === undefined
    ? right
    : {
        minX: Math.min(left.minX, right.minX),
        minY: Math.min(left.minY, right.minY),
        maxX: Math.max(left.maxX, right.maxX),
        maxY: Math.max(left.maxY, right.maxY),
      };

// A cubic Bézier curve lies within the convex hull of its control points, so the value is clamped to their range, which rounding near a double root at an end could otherwise leave.
const cubic = ([p0, p1, p2, p3]: readonly [number, number, number, number], t: number): number => {
  const reverse = 1 - t;
  // Products rather than `**`, whose last bits differ between engines.
  const value = reverse * reverse * reverse * p0 + 3 * (reverse * reverse) * t * p1 + 3 * reverse * (t * t) * p2 + t * t * t * p3;
  return Math.min(Math.max(p0, p1, p2, p3), Math.max(Math.min(p0, p1, p2, p3), value));
};

// Solves the derivative 3a t² + 2b t + c = 0 in the form that never subtracts nearly equal terms: q = −(b + sgn(b) √(b² − 3ac)), with roots q / 3a and c / q.
// A raised quadratic has a = 0 in exact arithmetic but a rounding residual in floating point that grows with the coordinates, so no fixed threshold on a can tell the cases apart; with this form the residual sends q / 3a far outside (0, 1) and c / q stays the quadratic's own extremum.
const extrema = ([p0, p1, p2, p3]: readonly [number, number, number, number]): Array<number> => {
  const a = -p0 + 3 * p1 - 3 * p2 + p3;
  const b = 3 * p0 - 6 * p1 + 3 * p2;
  const c = -3 * p0 + 3 * p1;
  const discriminant = b * b - 3 * a * c;
  if (discriminant < 0) {
    return [];
  }
  const q = -(b + (b < 0 ? -1 : 1) * Math.sqrt(discriminant));
  // A zero a or q makes its quotient infinite or NaN, which the range test drops.
  return [q / (3 * a), c / q].filter(t => t > 0 && t < 1);
};

const subpathBounds = (subpath: Subpath): Bounds => {
  let [x, y] = xy(subpath.start);
  let bounds: Bounds = { minX: x, minY: y, maxX: x, maxY: y };
  for (const segment of cubicSegments(subpath)) {
    const [nextX, nextY] = xy(segment.to);
    if (segment.kind === 'curve') {
      const [controlX1, controlY1] = xy(segment.control1);
      const [controlX2, controlY2] = xy(segment.control2);
      const curveX: readonly [number, number, number, number] = [x, controlX1, controlX2, nextX];
      const curveY: readonly [number, number, number, number] = [y, controlY1, controlY2, nextY];
      // Each extremum widens only its own axis: the other coordinate there already lies within that axis's range, and evaluating it would only add rounding error.
      // The point (x, y) that starts the segment is already within the bounds, so pairing an extremum with its x or y moves no other side.
      for (const t of extrema(curveX)) {
        bounds = includePoint(bounds, cubic(curveX, t), y);
      }
      for (const t of extrema(curveY)) {
        bounds = includePoint(bounds, x, cubic(curveY, t));
      }
    }
    bounds = includePoint(bounds, nextX, nextY);
    x = nextX;
    y = nextY;
  }
  return bounds;
};

/** The bounds around all of `parts`, or `undefined` for none. */
export const unionBounds = (parts: ReadonlyArray<Bounds>): Bounds | undefined => {
  let bounds: Bounds | undefined;
  for (const part of parts) {
    bounds = union(bounds, part);
  }
  return bounds;
};

/** Returns the exact geometric bounds of every subpath's cubic segments. */
export const pathBounds = (geometry: PathGeometry): Bounds => {
  let bounds: Bounds | undefined;
  for (const subpath of geometry.subpaths) {
    bounds = union(bounds, subpathBounds(subpath));
  }
  if (bounds === undefined) {
    throw new Error('path geometry has no subpath');
  }
  return bounds;
};

/** A displacement or a direction, x and y. */
export type Vector = readonly [number, number];

interface SegmentTangents {
  readonly start: Vector;
  readonly entering: Vector | undefined;
  readonly leaving: Vector | undefined;
}

const direction = (from: Vector, to: Vector): Vector | undefined => {
  const dx = to[0] - from[0];
  const dy = to[1] - from[1];
  const length = Math.sqrt(dx * dx + dy * dy);
  return length === 0 ? undefined : [dx / length, dy / length];
};

const firstDirection = (from: Vector, points: ReadonlyArray<Vector>): Vector | undefined => {
  for (const point of points) {
    const tangent = direction(from, point);
    if (tangent !== undefined) {
      return tangent;
    }
  }
  return undefined;
};

const segmentTangents = (subpath: Subpath): Array<SegmentTangents> => {
  const start = xy(subpath.start);
  let current = start;
  const segments: Array<SegmentTangents> = [];
  for (const segment of cubicSegments(subpath)) {
    const end = xy(segment.to);
    const control1 = segment.kind === 'curve' ? xy(segment.control1) : end;
    const control2 = segment.kind === 'curve' ? xy(segment.control2) : current;
    const reverse = firstDirection(end, [control2, control1, current]);
    segments.push({
      start: current,
      leaving: firstDirection(current, [control1, control2, end]),
      entering: reverse === undefined ? undefined : [-reverse[0], -reverse[1]],
    });
    current = end;
  }
  if (subpath.closed !== false && (current[0] !== start[0] || current[1] !== start[1])) {
    segments.push({ start: current, leaving: direction(current, start), entering: direction(current, start) });
  }
  return segments;
};

/** A corner of a subpath: the unit directions the path enters it and leaves it in. */
export interface Corner {
  readonly at: Vector;
  readonly incoming: Vector;
  readonly outgoing: Vector;
}

/** The corners of a subpath, where a stroke joins its segments: each subpath is stroked as its own outline, so its joins are found without reference to the others; a closed subpath joins its last segment to its first, and an open one has caps there instead (ISO 32000-1:2008, 8.5.3.2). */
export const subpathCorners = (subpath: Subpath): Array<Corner> => {
  const corners: Array<Corner> = [];
  // A segment whose points all coincide has no direction, and ISO 32000-1:2008, 8.5.3.2 speaks only of whole degenerate subpaths, so the join there is taken between the segments with a direction on either side; a renderer that bevels there instead stays inside that miter tip.
  const segments = segmentTangents(subpath).filter(segment => segment.leaving !== undefined);
  for (let index = subpath.closed === false ? 1 : 0; index < segments.length; index++) {
    const previous = segments[(index + segments.length - 1) % segments.length];
    const next = segments[index];
    const incoming = previous?.entering;
    const outgoing = next?.leaving;
    if (incoming !== undefined && outgoing !== undefined && next !== undefined) {
      corners.push({ at: next.start, incoming, outgoing });
    }
  }
  return corners;
};

/** The tip of a miter join from the corner, and the miter length divided by the line width (ISO 32000-1:2008, 8.4.3.5), for a pen of `radius`; undefined where the path goes straight on or turns back, which has no tip. */
export const miterTip = (
  { incoming, outgoing }: Pick<Corner, 'incoming' | 'outgoing'>,
  radius: number,
): { readonly tip: Vector; readonly ratio: number } | undefined => {
  const dot = Math.max(-1, Math.min(1, incoming[0] * outgoing[0] + incoming[1] * outgoing[1]));
  const sinHalf = Math.sqrt((1 + dot) / 2);
  const cross = incoming[0] * outgoing[1] - incoming[1] * outgoing[0];
  if (sinHalf === 0 || cross === 0) {
    return undefined;
  }
  const side = cross < 0 ? 1 : -1;
  const scale = (side * radius) / (1 + dot);
  return { tip: [scale * (-incoming[1] - outgoing[1]), scale * (incoming[0] + outgoing[0])], ratio: 1 / sinHalf };
};

const miterBounds = (subpath: Subpath, radius: number, miterLimit: number): Bounds => {
  const [startX, startY] = xy(subpath.start);
  let stroked: Bounds = { minX: startX, minY: startY, maxX: startX, maxY: startY };
  for (const corner of subpathCorners(subpath)) {
    const miter = miterTip(corner, radius);
    // ISO 32000-1:2008, 8.4.3.4-8.4.3.5: miter joins bevel when the full miter length / line width exceeds the miter limit.
    if (miter !== undefined && miter.ratio <= miterLimit) {
      stroked = includePoint(stroked, corner.at[0] + miter.tip[0], corner.at[1] + miter.tip[1]);
    }
  }
  return stroked;
};

// ISO 32000-1:2008, 8.4.3.3: a projecting cap extends the stroke half its width beyond each end of an open subpath, along the direction the path leaves its start and enters its end, so its outer corners lie that far along the path and that far across it. A subpath whose points all coincide has no direction there and adds nothing beyond half the width.
const capBounds = (subpath: Subpath, radius: number): Bounds | undefined => {
  const segments = segmentTangents(subpath);
  const first = segments.find(segment => segment.leaving !== undefined);
  const last = segments.findLast(segment => segment.entering !== undefined);
  const end = subpath.segments.at(-1)?.to;
  if (first?.leaving === undefined || last?.entering === undefined || end === undefined) {
    return undefined;
  }
  let capped: Bounds | undefined;
  for (const [point, outward] of [
    [first.start, [-first.leaving[0], -first.leaving[1]]],
    [xy(end), last.entering],
  ] as const) {
    const tipX = point[0] + radius * outward[0];
    const tipY = point[1] + radius * outward[1];
    for (const side of [1, -1] as const) {
      const cornerX = tipX - side * radius * outward[1];
      const cornerY = tipY + side * radius * outward[0];
      capped = capped === undefined ? { minX: cornerX, minY: cornerY, maxX: cornerX, maxY: cornerY } : includePoint(capped, cornerX, cornerY);
    }
  }
  return capped;
};

// Every point of a stroke lies within half its width of the path, except at a miter join, which reaches up to the miter limit times that, and at a projecting cap, whose corners lie half the width along the path and half across it (ISO 32000-1:2008, 8.4.3.3 to 8.4.3.5). A closed subpath has caps only at the ends of dashes, and with a dash any point of the path can be one.
const strokedBounds = (geometry: PathGeometry, stroke: Stroke | undefined): Bounds => {
  const bounds = pathBounds(geometry);
  const radius = stroke === undefined ? 0 : number(stroke.width) / 2;
  const dashed = stroke?.dash !== undefined && stroke.dash.array.length > 0;
  const reach = dashed && stroke.cap === 'projecting' ? radius * Math.sqrt(2) : radius;
  let stroked: Bounds = { minX: bounds.minX - reach, minY: bounds.minY - reach, maxX: bounds.maxX + reach, maxY: bounds.maxY + reach };
  if (radius !== 0 && stroke?.cap === 'projecting') {
    for (const subpath of geometry.subpaths) {
      const capped = subpath.closed === false ? capBounds(subpath, radius) : undefined;
      if (capped !== undefined) {
        stroked = union(stroked, capped);
      }
    }
  }
  if (radius === 0 || (stroke?.join ?? 'miter') !== 'miter') {
    return stroked;
  }
  for (const subpath of geometry.subpaths) {
    stroked = union(stroked, miterBounds(subpath, radius, stroke?.miterLimit ?? 10));
  }
  return stroked;
};

/** The bounds of a raster in model coordinates: its bounds, or the four corners of its matrix's parallelogram (ISO 32000-1:2008, 8.9.4). */
export const rasterBounds = (item: RasterItem): Bounds => {
  if (item.matrix !== undefined) {
    const [first, ...rest] = matrixCorners(item.matrix);
    return rest.reduce((bounds, [x, y]) => includePoint(bounds, x, y), { minX: first[0], minY: first[1], maxX: first[0], maxY: first[1] });
  }
  const x = number(item.bounds.x);
  const y = number(item.bounds.y);
  return { minX: x, minY: y, maxX: x + number(item.bounds.width), maxY: y + number(item.bounds.height) };
};

/** The bounds of what an item draws, in model coordinates, or `undefined` for a group that draws nothing; `raster` bounds each raster. */
export const itemBounds = (item: Item, raster: (item: RasterItem) => Bounds = rasterBounds): Bounds | undefined => {
  switch (item.kind) {
    case 'path': {
      return strokedBounds(item.geometry, item.stroke);
    }
    case 'raster': {
      return raster(item);
    }
    case 'clipGroup': {
      return pathBounds(item.clip);
    }
    case 'group': {
      let bounds: Bounds | undefined;
      for (const child of item.items) {
        const next = itemBounds(child, raster);
        if (next !== undefined) {
          bounds = union(bounds, next);
        }
      }
      return bounds;
    }
    default: {
      return undefined;
    }
  }
};

/** The numbers an output writes for a model's points, stroke widths and raster placements, from which the bounds of what it draws are taken. */
export interface WrittenNumbers {
  readonly point: (point: Point) => Point;
  readonly width: (width: Coordinate) => number;
  /** The placement written for a raster, of the same variant as the raster's own. */
  readonly raster: (item: RasterItem) => RasterPlacement;
}

const writtenSubpath = (subpath: Subpath, written: WrittenNumbers): Subpath => ({
  ...(subpath.closed === undefined ? null : { closed: subpath.closed }),
  start: written.point(subpath.start),
  segments: cubicSegments(subpath).map((segment): Segment =>
    segment.kind === 'line'
      ? { kind: 'line', to: written.point(segment.to) }
      : { kind: 'curve', control1: written.point(segment.control1), control2: written.point(segment.control2), to: written.point(segment.to) },
  ),
});

const writtenGeometry = (geometry: PathGeometry, written: WrittenNumbers): PathGeometry => ({
  ...geometry,
  subpaths: geometry.subpaths.map(subpath => writtenSubpath(subpath, written)),
});

/** An item with its points, stroke widths and raster placements replaced by the numbers an output writes for them. */
export const writtenItem = (item: Item, written: WrittenNumbers): Item => {
  switch (item.kind) {
    case 'path': {
      const geometry = writtenGeometry(item.geometry, written);
      return item.stroke === undefined ? { ...item, geometry } : { ...item, geometry, stroke: { ...item.stroke, width: written.width(item.stroke.width) } };
    }
    case 'raster': {
      const placement = written.raster(item);
      if (item.matrix === undefined && placement.bounds !== undefined) {
        return { ...item, bounds: placement.bounds };
      }
      if (item.bounds === undefined && placement.matrix !== undefined) {
        return { ...item, matrix: placement.matrix };
      }
      throw new Error('a written raster placement must keep its variant');
    }
    case 'clipGroup': {
      // A clipping group is bounded by its clipping path alone.
      return { ...item, clip: writtenGeometry(item.clip, written) };
    }
    case 'group': {
      return { ...item, items: item.items.map(child => writtenItem(child, written)) };
    }
    default: {
      return item;
    }
  }
};

/** The union of the bounds of the visible layers' items, or `undefined` when none of them draws anything. */
export const visibleBounds = (layers: ReadonlyArray<Layer>, bound: (item: Item) => Bounds | undefined): Bounds | undefined => {
  let bounds: Bounds | undefined;
  for (const layer of layers) {
    if (layer.visible === false) {
      continue;
    }
    for (const item of layer.items) {
      const next = bound(item);
      if (next !== undefined) {
        bounds = union(bounds, next);
      }
    }
  }
  return bounds;
};

/** Returns the union of the visible layers' art in the numbers an output writes for it, with each raster bounded by `raster`, or `undefined` when no visible object contributes bounds. */
export const writtenArtBounds = (layers: ReadonlyArray<Layer>, written: WrittenNumbers, raster?: (item: RasterItem) => Bounds): Bounds | undefined =>
  visibleBounds(layers, item => itemBounds(writtenItem(item, written), raster));

/** Returns the union of visible art, or the artboard when no visible object contributes bounds. */
export const artBounds = (document: IllustratorDocument): Bounds =>
  visibleBounds(document.layers, itemBounds) ?? { minX: 0, minY: 0, maxX: number(firstArtboard(document).width), maxY: number(firstArtboard(document).height) };

export const integerBounds = (bounds: Bounds): readonly [number, number, number, number] => [
  Math.floor(bounds.minX),
  Math.floor(bounds.minY),
  Math.ceil(bounds.maxX),
  Math.ceil(bounds.maxY),
];
