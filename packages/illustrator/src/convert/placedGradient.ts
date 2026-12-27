import type { Bounds } from '../geometry/bounds.ts';
import type { AffineMatrix } from '../geometry/transform.ts';
import type { ClipGroup, Gradient, GradientStop, PathGeometry, PathItem, Point, Segment, Subpath } from '../model/illustratorDocument.ts';
import type { RefusedConstruct } from './pageItems.ts';
import type { PageShading } from './pageShadings.ts';

import { DEFAULT_FRACTION_DIGITS } from '@pdfwright/core';

import { pathBounds } from '../geometry/bounds.ts';
import { writtenNumber } from '../geometry/coordinateNumber.ts';
import { ACCURACY, singularValues } from '../geometry/transform.ts';
import { clipVanishes } from '../page/pageRamp.ts';
import { gradientRamp, radialRamp } from '../syntax/gradientRamp.ts';

import { onCanvas, ontoCanvas, widened } from './outlineBounds.ts';

/** A gradient-filled path of a placement, in the clipping groups that bound it, and the outlines all of them hold. */
export interface PlacedGradient {
  readonly item: PathItem | ClipGroup;
  readonly outlines: ReadonlyArray<PathGeometry>;
  /** The clipping groups around the path. */
  readonly clips: number;
}

type XY = readonly [x: number, y: number];

// A value that changes evenly over the page, a·x + b·y + c, whose half plane at 0 and above a shading paints.
interface Plane {
  readonly a: number;
  readonly b: number;
  readonly c: number;
}

const valueAt = ({ a, b, c }: Plane, [x, y]: XY): number => a * x + b * y + c;

// How far outside a half plane, in points, a corner still counts as inside it.
const outside = (plane: Plane, corner: XY): boolean => valueAt(plane, corner) < -1e-6 * Math.sqrt(plane.a * plane.a + plane.b * plane.b);

// The part of a convex polygon inside a half plane.
const cut = (corners: ReadonlyArray<XY>, plane: Plane): ReadonlyArray<XY> =>
  corners.flatMap((corner, index): ReadonlyArray<XY> => {
    const before = corners.at(index - 1) ?? corner;
    const [from, to] = [valueAt(plane, before), valueAt(plane, corner)];
    const part = from / (from - to);
    const crossing: ReadonlyArray<XY> = from < 0 === to < 0 ? [] : [[before[0] + (corner[0] - before[0]) * part, before[1] + (corner[1] - before[1]) * part]];
    return to < 0 ? crossing : [...crossing, corner];
  });

const polygon = ([first, ...rest]: ReadonlyArray<XY>): PathGeometry => ({
  subpaths: first === undefined ? [] : [{ start: first, segments: rest.map(to => ({ kind: 'line', to })) }],
});

const rectangle = ({ minX, minY, maxX, maxY }: Bounds): ReadonlyArray<XY> => [
  [minX, minY],
  [maxX, minY],
  [maxX, maxY],
  [minX, maxY],
];

// The area and a point around it, so that the clip around the path alone draws its edge.
const around = ({ minX, minY, maxX, maxY }: Bounds): ReadonlyArray<XY> => {
  const [[left, right], [bottom, top]] = [widened(minX, maxX, 1), widened(minY, maxY, 1)];
  return rectangle({ minX: left, minY: bottom, maxX: right, maxY: top });
};

// The value of x·p + y·q + r in the shading's space, p and q its coordinates, as one over model coordinates, by the inverse of `matrix`.
const planeIn = ([a, b, c, d, e, f]: AffineMatrix, x: number, y: number, r: number): Plane => {
  const determinant = a * d - b * c;
  const [u, v] = [(x * d - y * b) / determinant, (y * a - x * c) / determinant];
  return { a: u, b: v, c: r - u * e - v * f };
};

const boxPlanes = (box: PageShading['box'], matrix: AffineMatrix): ReadonlyArray<Plane> =>
  box === undefined ? [] : [planeIn(matrix, 1, 0, -box[0]), planeIn(matrix, 0, 1, -box[1]), planeIn(matrix, -1, 0, box[2]), planeIn(matrix, 0, -1, box[3])];

// √½, and the length of the control arms of a cubic that follows an eighth of a circle of radius 1, 4/3·tan(π/16), within 5 millionths of its radius.
const HALF_ROOT = Math.sqrt(0.5);
// A radius no page needs, in points, well inside the numbers the native copy holds.
const LARGEST_RADIUS = 1e9;
const ARM = 0.265216489839544;

const circle = ([cx, cy]: XY, radius: number): Subpath => {
  const directions: ReadonlyArray<XY> = [
    [1, 0],
    [HALF_ROOT, HALF_ROOT],
    [0, 1],
    [-HALF_ROOT, HALF_ROOT],
    [-1, 0],
    [-HALF_ROOT, -HALF_ROOT],
    [0, -1],
    [HALF_ROOT, -HALF_ROOT],
  ];
  const place = (x: number, y: number): Point => [cx + radius * x, cy + radius * y];
  const segments = directions.map(([x0, y0], index): Segment => {
    const [x1, y1] = directions[(index + 1) % directions.length] ?? [1, 0];
    return { kind: 'curve', control1: place(x0 - ARM * y0, y0 + ARM * x0), control2: place(x1 + ARM * y1, y1 - ARM * x1), to: place(x1, y1) };
  });
  return { start: place(1, 0), segments };
};

const written = (value: number): number => writtenNumber(value, DEFAULT_FRACTION_DIGITS);

// The least width and height, in points, of a path both writers find an extent of the ramp over, from either corner of the artboard.
const LEAST_EXTENT = 1e-4;

// The path filled with the gradient, inside the clipping groups of `clips`, outermost first, or its refusal where the path, or the extent of the ramp over it, rounds to nothing and a writer would refuse it.
const placed = (geometry: PathGeometry, gradient: Gradient, clips: ReadonlyArray<PathGeometry>): PlacedGradient | RefusedConstruct => {
  const path: PathItem = { kind: 'path', geometry, fill: { paint: { kind: 'gradient', gradient } } };
  const { shape } = gradient;
  const [subpath] = geometry.subpaths;
  // Before any number is formatted, since those far off the canvas have more digits than a writer takes.
  if (subpath !== undefined && !onCanvas(geometry)) {
    return 'off-canvas';
  }
  const { minX, minY, maxX, maxY } = pathBounds(geometry);
  if (
    subpath === undefined ||
    maxX - minX < LEAST_EXTENT ||
    maxY - minY < LEAST_EXTENT ||
    clipVanishes(path, DEFAULT_FRACTION_DIGITS) ||
    (shape.kind === 'linear' ? gradientRamp(subpath, shape.start, shape.end, [0, 0]) : radialRamp(subpath, shape, [0, 0])) === undefined
  ) {
    return 'shading';
  }
  return {
    item: clips.reduceRight<PathItem | ClipGroup>((item, clip) => ({ kind: 'clipGroup', clip, items: [item] }), path),
    outlines: [...clips, geometry],
    clips: clips.length,
  };
};

// ISO 32000-1:2008, 8.7.4.5.3: the colour depends on t alone, the place along the axis of the point's projection on it, which stays an even function of the point under any matrix, so its gradient there gives the ramp, square to the lines of one colour whatever the matrix skews.
const placeAxial = (
  { extend, stops, box, background }: PageShading,
  { start, end }: Extract<PageShading['coords'], { readonly kind: 'axial' }>,
  { matrix, fill, area }: { readonly matrix: AffineMatrix; readonly fill: PathGeometry | undefined; readonly area: Bounds },
): PlacedGradient | RefusedConstruct | undefined => {
  const [dx, dy] = [end[0] - start[0], end[1] - start[1]];
  const square = dx * dx + dy * dy;
  const along = planeIn(matrix, dx / square, dy / square, -(start[0] * dx + start[1] * dy) / square);
  const steepness = along.a * along.a + along.b * along.b;
  const ramp: XY = [along.a / steepness, along.b / steepness];
  if (!(square > 0) || !(Math.sqrt(1 / steepness) >= ACCURACY)) {
    return 'shading';
  }
  const planes = [...(extend[0] ? [] : [along]), ...(extend[1] ? [] : [{ a: -along.a, b: -along.b, c: 1 - along.c }]), ...boxPlanes(box, matrix)];
  const covered = !rectangle(area).some(corner => planes.some(plane => outside(plane, corner)));
  if (background && !covered) {
    return 'shading';
  }
  // A ramp moved along its lines of one colour is the same ramp, so it goes through the centre of the area, where rounding moves it least, or as near to it as lies on the canvas.
  const centre: XY = [(area.minX + area.maxX) / 2, (area.minY + area.maxY) / 2];
  const t = valueAt(along, centre);
  const through: XY = [centre[0] - t * ramp[0], centre[1] - t * ramp[1]];
  const moved = ontoCanvas([through, [through[0] + ramp[0], through[1] + ramp[1]]], [-ramp[1], ramp[0]]);
  if (moved === undefined) {
    return 'off-canvas';
  }
  const from: XY = [through[0] - moved * ramp[1], through[1] + moved * ramp[0]];
  const to: XY = [from[0] + ramp[0], from[1] + ramp[1]];
  // The page rounds the ends, which turns the lines of one colour about the ramp: by the part of the ramp's length its ends move aside, over the way to the farthest corner.
  const [writtenX, writtenY] = [written(to[0]) - written(from[0]), written(to[1]) - written(from[1])];
  const length = Math.sqrt(1 / steepness);
  const farthest = Math.max(...rectangle(area).map(([x, y]) => Math.abs((x - from[0]) * -ramp[1] + (y - from[1]) * ramp[0]) / length));
  if ((Math.abs(writtenX * ramp[1] - writtenY * ramp[0]) / (length * length)) * farthest > ACCURACY) {
    return 'shading';
  }
  const gradient: Gradient = { shape: { kind: 'linear', start: from, end: to }, stops };
  if (fill?.subpaths.length === 1 && covered) {
    return placed(fill, gradient, []);
  }
  const corners = planes.reduce((rest, plane) => cut(rest, plane), around(area));
  return corners.length < 3 ? undefined : placed(polygon(corners), gradient, fill === undefined ? [] : [fill]);
};

// ISO 32000-1:2008, 8.7.4.5.4: between two circles around one centre the colour depends on the distance from it, which the model holds where the matrix keeps the circles round.
const placeRadial = (
  { extend, stops, box, background }: PageShading,
  { start, end }: Extract<PageShading['coords'], { readonly kind: 'radial' }>,
  { matrix, fill, area }: { readonly matrix: AffineMatrix; readonly fill: PathGeometry | undefined; readonly area: Bounds },
): PlacedGradient | RefusedConstruct | undefined => {
  const { sum, difference } = singularValues(matrix);
  const outward = start[2] < end[2];
  const [inner, outer] = outward ? [start, end] : [end, start];
  const [innerExtends, outerExtends] = outward ? extend : [extend[1], extend[0]];
  const [dx, dy] = [inner[0] - outer[0], inner[1] - outer[1]];
  const radius = (outer[2] * sum) / 2;
  if (
    inner[2] === outer[2] ||
    // The shorter axis of the outer circle, which a matrix without area makes 0.
    !((outer[2] * (sum - difference)) / 2 >= ACCURACY && radius <= LARGEST_RADIUS) ||
    (outer[2] * difference) / 2 > ACCURACY ||
    // Each circle then lies inside the next with room to spare, so that past them the shading paints the whole plane as circles around one centre do.
    (Math.sqrt(dx * dx + dy * dy) * sum) / 2 > ACCURACY ||
    Math.sqrt(dx * dx + dy * dy) > (outer[2] - inner[2]) / 2 ||
    (!innerExtends && (inner[2] * sum) / 2 > ACCURACY)
  ) {
    return 'shading';
  }
  const [a, b, c, d, e, f] = matrix;
  const centre: XY = [a * outer[0] + c * outer[1] + e, b * outer[0] + d * outer[1] + f];
  const planes = boxPlanes(box, matrix);
  const boxed = rectangle(area).some(corner => planes.some(plane => outside(plane, corner)));
  const encircled = outerExtends || rectangle(area).every(([x, y]) => (x - centre[0]) * (x - centre[0]) + (y - centre[1]) * (y - centre[1]) <= radius * radius);
  if (background && (boxed || !encircled)) {
    return 'shading';
  }
  const corners = planes.reduce((rest, plane) => cut(rest, plane), around(area));
  if (corners.length < 3) {
    return undefined;
  }
  const part = inner[2] / outer[2];
  const placedStops = (outward ? stops : stops.map((stop): GradientStop => ({ ...stop, offset: 1 - stop.offset })).toReversed()).map((stop): GradientStop => ({
    ...stop,
    offset: Math.min(1, part + stop.offset * (1 - part)),
  }));
  // The writer needs the path centred on the gradient, so past the outer circle it is the square around the centre that covers the area, and the point around it where the canvas has room for that.
  const [wide, narrow] = [corners, rectangle(area)].map(covered => {
    const reach = Math.max(...covered.map(([x, y]) => Math.max(Math.abs(x - centre[0]), Math.abs(y - centre[1]))));
    return polygon(rectangle({ minX: centre[0] - reach, minY: centre[1] - reach, maxX: centre[0] + reach, maxY: centre[1] + reach }));
  });
  const square = wide !== undefined && onCanvas(wide) ? wide : narrow;
  const geometry: PathGeometry = outerExtends && square !== undefined ? square : { subpaths: [circle(centre, radius)] };
  return placed(geometry, { shape: { kind: 'radial', center: centre, radius }, stops: placedStops }, [
    ...(fill === undefined ? [] : [fill]),
    ...(boxed ? [polygon(corners)] : []),
  ]);
};

/**
 * The gradient-filled path that paints what a shading paints of `area` in model coordinates, `matrix` mapping the shading's space there: of the area `fill` encloses, or where that is undefined of what is clipped to within `area`.
 * It is `fill` itself where that is one subpath the ramp covers, and else a path over the area inside a clipping group of `fill`; undefined where the shading paints nothing of the area, and otherwise the construct that refuses it.
 */
export const placeGradient = (
  shading: PageShading,
  matrix: AffineMatrix,
  fill: PathGeometry | undefined,
  area: Bounds,
): PlacedGradient | RefusedConstruct | undefined => {
  const { coords } = shading;
  if (fill !== undefined && !onCanvas(fill)) {
    return 'off-canvas';
  }
  return coords.kind === 'axial' ? placeAxial(shading, coords, { matrix, fill, area }) : placeRadial(shading, coords, { matrix, fill, area });
};
