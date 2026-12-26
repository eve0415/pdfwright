import type { LineStyle } from '../../content/interpreter.ts';
import type { Matrix } from '../../content/matrix.ts';
import type { RawPath } from '../../content/rawPath.ts';
import type { Clip } from '../clip.ts';
import type { StrokeRun } from '../dash.ts';
import type { Bounds, DevicePath, FillRule, FlatPath, GeometryWork, PathSegment, PathSubpath, Point } from '../path.ts';
import type { CoverageMode } from '../scan.ts';
import type { FillSurface, FlatPart, FlatSource, PartCoverage } from './pageRender.ts';

import { multiply } from '../../content/matrix.ts';
import { PATH_CLOSE, PATH_CURVE, PATH_LINE, PATH_MOVE } from '../../content/rawPath.ts';
import { allocateBytes } from '../../error/allocation.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { vectorLength } from '../../number/vectorLength.ts';
import { clipCoverage } from '../clip.ts';
import { Flattener, flattenPath } from '../flatten.ts';
import { guardBandFlat } from '../guardBand.ts';
import {
  bandPixels,
  geometryWork,
  HeldTally,
  intersectBounds,
  MAX_PATH_SEGMENTS,
  pixelBounds,
  SUBPATH_POINT_BYTES,
  SUBPATH_RECORD_BYTES,
  subpathBytes,
} from '../path.ts';
import { strokePath } from '../stroke.ts';

import { flatDevicePart, geometry, withPartCoverage, withWork } from './pageRender.ts';

type Colour = readonly [red: number, green: number, blue: number];

/** The bytes the subpaths mapRawPath makes of a recorded path hold, counted from its verbs and points before any is made: SUBPATH_POINT_BYTES a point and SUBPATH_RECORD_BYTES a verb. */
export const rawPathBytes = ({ verbs, points }: RawPath): number => (points.length / 2) * SUBPATH_POINT_BYTES + verbs.length * SUBPATH_RECORD_BYTES;

/**
 * The subpaths of a recorded path, lines and cubics as the content built them, each closed where h, s, b or b* closed it, with every point and control point mapped by `matrix` (ISO 32000-1:2008, 8.3.4) as it is read from the path's typed arrays.
 * The array of subpaths and each subpath's array of segments are made at their final length, one per move and one per line or curve, so that none holds the spare slots an array grown one element at a time keeps.
 */
export const mapRawPath = ({ verbs, points }: RawPath, [a, b, c, d, e, f]: Matrix): ReadonlyArray<PathSubpath> => {
  const verbLen = verbs.length;
  let moves = 0;
  for (let i = 0; i < verbLen; i++) {
    if (verbs[i] === PATH_MOVE) {
      moves++;
    }
  }
  const subpaths = Array.from<PathSubpath>({ length: moves });
  let subpath = 0;
  let point = 0;
  let index = 0;
  while (index < verbLen) {
    const firstVerb = verbs[index];
    if (firstVerb !== PATH_MOVE) {
      point += firstVerb === PATH_LINE ? 2 : firstVerb === PATH_CURVE ? 6 : 0;
      index++;
      continue;
    }
    let end = index + 1;
    let segmentCount = 0;
    let closed = false;
    for (; end < verbLen && verbs[end] !== PATH_MOVE; end++) {
      const verb = verbs[end];
      if (verb === PATH_LINE || verb === PATH_CURVE) {
        segmentCount++;
      } else if (verb === PATH_CLOSE) {
        closed = true;
      }
    }
    const sx = points[point] ?? 0;
    const sy = points[point + 1] ?? 0;
    point += 2;
    const segments = Array.from<PathSegment>({ length: segmentCount });
    let segIdx = 0;
    for (let s = index + 1; s < end; s++) {
      const verb = verbs[s];
      if (verb === PATH_LINE) {
        const x = points[point] ?? 0;
        const y = points[point + 1] ?? 0;
        point += 2;
        segments[segIdx++] = { kind: 'line', end: { x: a * x + c * y + e, y: b * x + d * y + f } };
      } else if (verb === PATH_CURVE) {
        const x1 = points[point] ?? 0;
        const y1 = points[point + 1] ?? 0;
        const x2 = points[point + 2] ?? 0;
        const y2 = points[point + 3] ?? 0;
        const x3 = points[point + 4] ?? 0;
        const y3 = points[point + 5] ?? 0;
        point += 6;
        segments[segIdx++] = {
          kind: 'cubic',
          first: { x: a * x1 + c * y1 + e, y: b * x1 + d * y1 + f },
          second: { x: a * x2 + c * y2 + e, y: b * x2 + d * y2 + f },
          end: { x: a * x3 + c * y3 + e, y: b * x3 + d * y3 + f },
        };
      }
    }
    subpaths[subpath++] = { start: { x: a * sx + c * sy + e, y: b * sx + d * sy + f }, segments, closed };
    index = end;
  }
  return subpaths;
};

/**
 * Throws ResourceLimitError `render-path-segments` for a recorded path of more segments than a flattened path holds, 65,536, before any of its points is mapped: each line and curve flattens to at least one segment, and each closed subpath adds its closing segment.
 * The count is of the recorded segments, so a path past it is refused even where the guard band would merge its lines far outside the page.
 */
export const checkRecordedSegments = (path: RawPath): void => {
  let segments = 0;
  for (const verb of path.verbs) {
    if (verb === PATH_LINE || verb === PATH_CURVE || verb === PATH_CLOSE) {
      segments++;
    }
  }
  if (segments > MAX_PATH_SEGMENTS) {
    throw new ResourceLimitError(
      'render-path-segments',
      `A path of ${String(segments)} lines, curves and closing lines exceeds ${String(MAX_PATH_SEGMENTS)} segments.`,
    );
  }
};

const mapPoint = ([a, b, c, d, e, f]: Matrix, { x, y }: Point): Point => ({ x: a * x + c * y + e, y: b * x + d * y + f });

/** The subpaths with every point and control point mapped by `matrix` (ISO 32000-1:2008, 8.3.4). */
export const mapSubpaths = (subpaths: ReadonlyArray<PathSubpath>, matrix: Matrix): ReadonlyArray<PathSubpath> =>
  subpaths.map(({ start, segments, closed }) => ({
    start: mapPoint(matrix, start),
    segments: segments.map(segment =>
      segment.kind === 'line'
        ? { kind: 'line', end: mapPoint(matrix, segment.end) }
        : { kind: 'cubic', first: mapPoint(matrix, segment.first), second: mapPoint(matrix, segment.second), end: mapPoint(matrix, segment.end) },
    ),
    closed,
  }));

// ISO 32000-1:2008, 8.4.3.3, Table 54 and 8.4.3.4, Table 55.
const CAPS = ['butt', 'round', 'square'] as const;
const JOINS = ['miter', 'round', 'bevel'] as const;
const SQRT2 = Math.sqrt(2);
// The singular values are computed through a difference that cancels for a similarity, so a pen exactly a pixel across can come out up to about 1e-8 short of it; a pen within a millionth of a pixel of one pixel is taken as one pixel.
const PIXEL_SLACK = 1e-6;

// The unit vector along a nonzero vector, scaled by its largest coordinate first so that neither square overflows or underflows.
const unitOf = ({ x, y }: Point): Point => {
  const scale = Math.max(Math.abs(x), Math.abs(y));
  const u = x / scale;
  const v = y / scale;
  const length = vectorLength(u, v);
  return { x: u / length, y: v / length };
};

// The box of the points it is given one at a time, as Math.min and Math.max fold them, undefined for none or where a coordinate is NaN.
class PointBox {
  private left = Infinity;
  private top = Infinity;
  private right = -Infinity;
  private bottom = -Infinity;

  include(x: number, y: number): void {
    this.left = Math.min(this.left, x);
    this.top = Math.min(this.top, y);
    this.right = Math.max(this.right, x);
    this.bottom = Math.max(this.bottom, y);
  }

  // The box, throwing RangeError where a side is not finite.
  finiteBounds(): Bounds | undefined {
    const { left, top, right, bottom } = this;
    if (left <= right) {
      if (![left, top, right, bottom].every(value => Number.isFinite(value))) {
        throw new RangeError('Device coordinates must be finite.');
      }
      return { left, top, right, bottom };
    }
    return undefined;
  }
}

// A path to stroke, given in user space: the bytes of records it was given in, its control box and its flattened path under a matrix, made without mapping it into records of its own where it can be.
interface StrokeSource {
  readonly bytes: number;
  /** The box of every point and control point mapped by `matrix`, undefined for a path of none or one with a NaN coordinate; throws RangeError for another coordinate that is not finite. */
  box(matrix: Matrix): Bounds | undefined;
  /** The path mapped by `matrix` and flattened as flattenPath flattens it, marking the vertices inside each curve when `curveVertices` is set, the records it makes taken through `work.held`. */
  flatten(matrix: Matrix, work: GeometryWork, curveVertices: boolean): FlatPath;
}

// Subpaths as they were given, mapped into records of their own, taken at subpathBytes, to be flattened.
const subpathSource = (subpaths: ReadonlyArray<PathSubpath>): StrokeSource => ({
  bytes: subpathBytes(subpaths),
  box: matrix => {
    const box = new PointBox();
    const include = (point: Point): void => {
      const { x, y } = mapPoint(matrix, point);
      box.include(x, y);
    };
    for (const { start, segments } of subpaths) {
      include(start);
      for (const segment of segments) {
        if (segment.kind === 'cubic') {
          include(segment.first);
          include(segment.second);
        }
        include(segment.end);
      }
    }
    return box.finiteBounds();
  },
  flatten: (matrix, work, curveVertices) => {
    work.held?.reserve(subpathBytes(subpaths));
    return flattenPath({ subpaths: mapSubpaths(subpaths, matrix), fillRule: 'nonzero' }, { curveVertices }, work);
  },
});

/** Flattens a recorded path's points mapped by `matrix` as flattenPath flattens the subpaths mapRawPath makes of it, marking the vertices inside each curve when `curveVertices` is set, reading each point from the path's typed arrays as it is needed, so that only the flattened points are made; they are taken through `work.held` as they are emitted. */
export const flattenRawPath = ({ verbs, points }: RawPath, [a, b, c, d, e, f]: Matrix, rule: FillRule, work: GeometryWork, curveVertices = false): FlatPath => {
  const flattener = new Flattener({ curveVertices }, work);
  const verbLen = verbs.length;
  let point = 0;
  let index = 0;
  while (index < verbLen) {
    const firstVerb = verbs[index];
    if (firstVerb !== PATH_MOVE) {
      point += firstVerb === PATH_LINE ? 2 : firstVerb === PATH_CURVE ? 6 : 0;
      index++;
      continue;
    }
    let end = index + 1;
    let segments = 0;
    let closed = false;
    for (; end < verbLen && verbs[end] !== PATH_MOVE; end++) {
      const verb = verbs[end];
      if (verb === PATH_LINE || verb === PATH_CURVE) {
        segments++;
      } else if (verb === PATH_CLOSE) {
        closed = true;
      }
    }
    const sx = points[point] ?? 0;
    const sy = points[point + 1] ?? 0;
    point += 2;
    flattener.subpath({ x: a * sx + c * sy + e, y: b * sx + d * sy + f }, closed, segments);
    for (let s = index + 1; s < end; s++) {
      const verb = verbs[s];
      if (verb === PATH_LINE) {
        const x = points[point] ?? 0;
        const y = points[point + 1] ?? 0;
        point += 2;
        flattener.line({ x: a * x + c * y + e, y: b * x + d * y + f });
      } else if (verb === PATH_CURVE) {
        const x1 = points[point] ?? 0;
        const y1 = points[point + 1] ?? 0;
        const x2 = points[point + 2] ?? 0;
        const y2 = points[point + 3] ?? 0;
        const x3 = points[point + 4] ?? 0;
        const y3 = points[point + 5] ?? 0;
        point += 6;
        flattener.cubic(
          { x: a * x1 + c * y1 + e, y: b * x1 + d * y1 + f },
          { x: a * x2 + c * y2 + e, y: b * x2 + d * y2 + f },
          { x: a * x3 + c * y3 + e, y: b * x3 + d * y3 + f },
        );
      }
    }
    index = end;
  }
  return flattener.path(rule);
};

// A recorded path, read from its typed arrays: the interpreter keeps it, so it brings no records of the paint's own.
const rawSource = (path: RawPath): StrokeSource => ({
  bytes: 0,
  box: ([a, b, c, d, e, f]) => {
    const { verbs, points } = path;
    const verbLen = verbs.length;
    let point = 0;
    let index = 0;
    while (index < verbLen && verbs[index] !== PATH_MOVE) {
      const verb = verbs[index];
      point += verb === PATH_LINE ? 2 : verb === PATH_CURVE ? 6 : 0;
      index++;
    }
    if (index >= verbLen) {
      return undefined;
    }
    let left = Infinity;
    let top = Infinity;
    let right = -Infinity;
    let bottom = -Infinity;
    for (; index < verbLen; index++) {
      const verb = verbs[index];
      const count = verb === PATH_MOVE || verb === PATH_LINE ? 1 : verb === PATH_CURVE ? 3 : 0;
      for (let k = 0; k < count; k++) {
        const x = points[point] ?? 0;
        const y = points[point + 1] ?? 0;
        point += 2;
        const px = a * x + c * y + e;
        const py = b * x + d * y + f;
        left = Math.min(left, px);
        top = Math.min(top, py);
        right = Math.max(right, px);
        bottom = Math.max(bottom, py);
      }
    }
    if (left <= right) {
      if (!(Number.isFinite(left) && Number.isFinite(top) && Number.isFinite(right) && Number.isFinite(bottom))) {
        throw new RangeError('Device coordinates must be finite.');
      }
      return { left, top, right, bottom };
    }
    return undefined;
  },
  flatten: (matrix, work, curveVertices) => flattenRawPath(path, matrix, 'nonzero', work, curveVertices),
});

// A stroke outline in device space, with the coverage mode its overlaps need.
interface DeviceOutline {
  readonly path: FlatPath;
  readonly mode: CoverageMode;
}

/**
 * The device-space outline of a stroke of a path given in user space, mapped to device space by `toDevice`, with the line parameters of the graphics state (ISO 32000-1:2008, 8.4.3), and the coverage mode its overlaps need, or undefined when it draws nothing.
 * The pen is round in user space (8.4.3.2), so in device space it is an ellipse whose diameters are w × s and w × t, where s ≥ t are the singular values of the matrix's 2 × 2 part A. A pen whose smaller diameter w × t is at least one pixel, less a millionth (PIXEL_SLACK), is used as it is: the path is stroked in user space scaled by s, and the outline mapped by A / s and the translation as each of its points is kept; A / s stretches nothing, so the tenth-of-a-pixel tolerance holds in device space. Dash lengths and phase are in user space (8.4.3.6) and scale by s too.
 * Any thinner pen, a width of 0 included, which is the thinnest line the device can render (8.4.3.2), has each diameter raised to at least one pixel on the same axes, max(w × s, 1) along the larger and 1 along the smaller, a deliberate departure from the true width of every other such pen, and the stroke is otherwise not adjusted (10.6.5): its centre line keeps its position. When w × s is at most 1, plus a millionth, the pen is a circle one pixel across in device space, and the path, or for a dashed line the dash runs cut in scaled user space and mapped by A / s, is stroked in device space at width 1. Otherwise, with A = U Σ Vᵀ, the path is stroked at width k = w × s in the space that x ↦ (s V₁·x, k t V₂·x) maps user space into, a dashed line's runs being cut in scaled user space and mapped there, and the outline is mapped back by p ↦ U₁ p.x + U₂ p.y / k, which stretches nothing, and the translation.
 * A singular A draws nothing. A stroke whose control box, widened by its reach in device space, (max(w × s, 1) / 2) × max(miter limit, √2) for miter joins and (max(w × s, 1) / 2) × √2 otherwise, misses the guard box draws and charges nothing; the control box is read from the path without mapping it into records.
 * A miter limit below 1 reads as 1, which changes no join, since the miter ratio is never below 1.
 * The segments flattening and stroking emit and the dash steps taken are added to `work`, which the caller charges at 16 bytes each, a throw of a limit included; the flattened path, the lines and dash runs of the subpath being stroked and the outline are taken through `work.held` as strokePath and the source make them.
 */
const strokeOutline = (surface: FillSurface, source: StrokeSource, toDevice: Matrix, line: LineStyle, work: GeometryWork): DeviceOutline | undefined => {
  const [a, b, c, d] = toDevice;
  if (!toDevice.every(value => Number.isFinite(value))) {
    throw new RangeError('The stroke matrix must be finite.');
  }
  // The 2 × 2 part divided by its largest entry has entries of at most 1, so neither its squares overflow nor its determinant underflows to 0 for a matrix whose scale is a double.
  const largest = Math.max(Math.abs(a), Math.abs(b), Math.abs(c), Math.abs(d));
  if (largest === 0) {
    return undefined;
  }
  const normalised: Matrix = [a / largest, b / largest, c / largest, d / largest, 0, 0];
  const [na, nb, nc, nd] = normalised;
  const determinant = na * nd - nb * nc;
  const sum = na * na + nb * nb + nc * nc + nd * nd;
  const major = Math.sqrt((sum + Math.sqrt(Math.max(0, sum * sum - 4 * determinant * determinant))) / 2);
  const s = largest * major;
  if (determinant === 0 || s === 0) {
    return undefined;
  }
  if (!Number.isFinite(s)) {
    throw new RangeError('The stroke matrix must have a finite scale.');
  }
  // The product of the singular values is the determinant's magnitude.
  const t = largest * (Math.abs(determinant) / major);
  const box = source.box(toDevice);
  const { width, miterLimit } = line;
  const join = JOINS[line.join] ?? 'miter';
  const cap = CAPS[line.cap] ?? 'butt';
  const reach = (Math.max(width * s, 1) / 2) * (join === 'miter' ? Math.max(miterLimit, SQRT2) : SQRT2);
  const { guard } = surface;
  if (
    box === undefined ||
    box.right + reach < guard.left ||
    box.left - reach > guard.right ||
    box.bottom + reach < guard.top ||
    box.top - reach > guard.bottom
  ) {
    return undefined;
  }
  const limit = Math.max(1, miterLimit);
  const dashed = line.dash.length > 0;
  // The flattened centre line is unreachable once its outline is made, so it is taken through a tally of its own and given back then; its segments are added to `work`, a throw included.
  const centre = new HeldTally(work.held);
  // A round join already connects a curve's vertices as the stroke does inside a curve, so only other joins need them marked.
  const curveVertices = join !== 'round';
  const flatten = (matrix: Matrix): FlatPath => {
    const centreWork = geometryWork(centre);
    try {
      return source.flatten(matrix, centreWork, curveVertices);
    } finally {
      work.segments += centreWork.segments;
    }
  };
  const outline = strokeCentre(flatten, toDevice, normalised, { s, t }, line, { width, cap, join, miterLimit: limit, dashed }, work);
  centre.releaseAll();
  return { path: outline, mode: outline.coverageMode };
};

/**
 * The unit user-space direction along which the matrix whose 2 × 2 part `normalised` holds shrinks most, its right singular vector of the smaller singular value.
 * With Aᵀ A = [[p, q], [q, r]] and its eigenvalues λ₁ ≥ λ₂, the projection onto it is v vᵀ = (λ₁ I − Aᵀ A) / (λ₁ − λ₂); each diagonal entry is taken in whichever of its two forms subtracts nothing of like sign, so that neither cancels, and v is read from the larger.
 */
const minorDirection = ([a, b, c, d]: Matrix): Point => {
  const p = a * a + b * b;
  const r = c * c + d * d;
  const q = a * c + b * d;
  const difference = p - r;
  const spread = Math.sqrt(difference * difference + 4 * q * q);
  if (spread === 0) {
    // A similarity shrinks every direction alike.
    return { x: 0, y: 1 };
  }
  if (difference >= 0) {
    const yy = (spread + difference) / (2 * spread);
    const y = Math.sqrt(yy);
    return { x: -q / spread / y, y };
  }
  const xx = (spread - difference) / (2 * spread);
  const x = Math.sqrt(xx);
  return { x, y: -q / spread / x };
};

// A mapped run keeps the marks of the vertices inside a curve of the run it was mapped from, which index its points alike.
const withSmooth = (run: StrokeRun, smooth: StrokeRun['smooth']): StrokeRun => (smooth === undefined ? run : { ...run, smooth });

// The outline strokeOutline makes of the centre line `flatten` gives, under the matrix `toDevice`, whose 2 × 2 part divided by its largest entry is `normalised` and whose singular values are s ≥ t.
const strokeCentre = (
  flatten: (matrix: Matrix) => FlatPath,
  toDevice: Matrix,
  normalised: Matrix,
  { s, t }: { readonly s: number; readonly t: number },
  line: LineStyle,
  {
    width,
    cap,
    join,
    miterLimit: limit,
    dashed,
  }: {
    readonly width: number;
    readonly cap: (typeof CAPS)[number];
    readonly join: (typeof JOINS)[number];
    readonly miterLimit: number;
    readonly dashed: boolean;
  },
  work: GeometryWork,
): ReturnType<typeof strokePath> => {
  const [a, b, c, d, e, f] = toDevice;
  if (width * t >= 1 - PIXEL_SLACK) {
    const scaled = flatten([s, 0, 0, s, 0, 0]);
    const unscale: Matrix = [a / s, b / s, c / s, d / s, e, f];
    const toPixels = ({ x, y }: Point): Point => mapPoint(unscale, { x, y });
    const dash = line.dash.map(length => length * s);
    return strokePath(scaled, { width: width * s, cap, join, miterLimit: limit, dash, phase: line.dashPhase * s, pointMap: toPixels }, work);
  }
  // A pen less than a pixel across is widened to a pixel across, a deliberate departure from true widths for every width but 0, which ISO 32000-1:2008, 8.4.3.2 makes the thinnest line the device can render.
  const k = width * s;
  if (k <= 1 + PIXEL_SLACK) {
    if (!dashed) {
      return strokePath(flatten(toDevice), { width: 1, cap, join, miterLimit: limit }, work);
    }
    const scaled = flatten([s, 0, 0, s, 0, 0]);
    const unscale: Matrix = [a / s, b / s, c / s, d / s, e, f];
    const dash = line.dash.map(length => length * s);
    // The runs are cut in scaled user space and stroked in device space, each zero-length run keeping its direction, so that a square cap orients its dot along the path (8.4.3.6 and 8.5.3.2).
    const linear: Matrix = [unscale[0], unscale[1], unscale[2], unscale[3], 0, 0];
    const mapRun = ({ points, closed, direction, smooth }: StrokeRun): StrokeRun =>
      withSmooth(
        direction === undefined
          ? { points: points.map(point => mapPoint(unscale, point)), closed }
          : { points: points.map(point => mapPoint(unscale, point)), closed, direction: unitOf(mapPoint(linear, direction)) },
        smooth,
      );
    return strokePath(scaled, { width: 1, cap, join, miterLimit: limit, dash, phase: line.dashPhase * s, runMap: mapRun }, work);
  }
  if (!Number.isFinite(k)) {
    throw new RangeError('Invalid stroke width or miter limit.');
  }
  // The pen is a circle of diameter k in a space whose axes are the singular directions: user space goes there by x ↦ (s V₁·x, k t V₂·x) and comes back by p ↦ U₁ p.x + U₂ p.y / k, so that k multiplies only what t has made small, and the pen comes back k across along U₁ and 1 across along U₂.
  const minor = minorDirection(normalised);
  const major = { x: minor.y, y: -minor.x };
  const [na, nb, nc, nd] = normalised;
  const along = unitOf({ x: na * major.x + nc * major.y, y: nb * major.x + nd * major.y });
  const turn = na * nd - nb * nc > 0 ? 1 : -1;
  const across = { x: -along.y * turn, y: along.x * turn };
  const toPen: Matrix = [s * major.x, k * t * minor.x, s * major.y, k * t * minor.y, 0, 0];
  const fromPen: Matrix = [along.x, along.y, across.x / k, across.y / k, e, f];
  const pointMap = (point: Point): Point => mapPoint(fromPen, point);
  if (!dashed) {
    return strokePath(flatten(toPen), { width: k, cap, join, miterLimit: limit, pointMap }, work);
  }
  const scaled = flatten([s, 0, 0, s, 0, 0]);
  const dash = line.dash.map(length => length * s);
  const runToPen: Matrix = [major.x, width * t * minor.x, major.y, width * t * minor.y, 0, 0];
  const runMap = ({ points, closed, direction, smooth }: StrokeRun): StrokeRun =>
    withSmooth(
      direction === undefined
        ? { points: points.map(point => mapPoint(runToPen, point)), closed }
        : { points: points.map(point => mapPoint(runToPen, point)), closed, direction: unitOf(mapPoint(runToPen, direction)) },
      smooth,
    );
  return strokePath(scaled, { width: k, cap, join, miterLimit: limit, dash, phase: line.dashPhase * s, runMap, pointMap }, work);
};

/** The fill of one paint: a device-space path, the coverage mode its winding allows or undefined to decide it, and an sRGB colour with an alpha from 0 to 255. */
export interface FillPart {
  readonly path: DevicePath;
  readonly mode: CoverageMode | undefined;
  readonly colour: Colour;
  readonly alpha: number;
}

/** The stroke of one paint: subpaths in user space, the matrix that maps them to device space, the line parameters of the graphics state, and an sRGB colour with an alpha from 0 to 255. */
export interface StrokePart {
  readonly subpaths: ReadonlyArray<PathSubpath>;
  readonly toDevice: Matrix;
  readonly line: LineStyle;
  readonly colour: Colour;
  readonly alpha: number;
}

const roundByte = (value: number): number => Math.floor(value + 0.5);

// The stroke coverage fs at a pixel the clip covers by k, both of 255, cut by the clip: k × fs.
const clippedStroke = (k: number, fs: number): number => {
  const product = k * fs + 128;
  return (product + (product >> 8)) >> 8;
};

/**
 * Cuts the unclipped coverages of a fill and a stroke by the clip once, in place, so that the knockout of the two cut coverages is the knockout of the unclipped ones cut by the clip (ISO 32000-1:2008, 8.5.4 and 11.7.4.4).
 * With the clip's coverage k at a pixel, found over the union of the two bands as clipCoverage multiplies in a rectangle's area, as a share of the page box's while a soft mask's group is drawn (CompositeTarget.partialPage), and a mask, the stroke becomes fs' = k × fs and the fill ff' = k × ff × (1 − fs) / (1 − fs'), which leaves k × (1 − fs) × ff of the fill beside k × fs of the stroke, each rounded to a byte; where k is 255 both are unchanged.
 * The clip's coverage, one byte per pixel of the union, is reserved with the memory while it is held, and its pixels are charged as cells.
 */
const clipKnockout = (surface: FillSurface, clip: Clip, fill: PartCoverage, stroke: PartCoverage): void => {
  const union: Bounds = {
    left: Math.min(fill.band.left, stroke.band.left),
    top: Math.min(fill.band.top, stroke.band.top),
    right: Math.max(fill.band.right, stroke.band.right),
    bottom: Math.max(fill.band.bottom, stroke.band.bottom),
  };
  const pixels = bandPixels(union);
  surface.charges.cells(pixels);
  if (
    clip.mask === undefined &&
    union.left >= clip.rect.left &&
    union.top >= clip.rect.top &&
    union.right <= clip.rect.right &&
    union.bottom <= clip.rect.bottom
  ) {
    surface.memory.withBytes(pixels, () => undefined);
    return;
  }
  surface.memory.withBytes(pixels, () => {
    const clipped = allocateBytes(pixels, "a knockout's clip").fill(255);
    clipCoverage(clip, union, clipped, 'unclipped', surface.target.partialPage);
    const stride = union.right - union.left;
    const fillBand = fill.band;
    const strokeBand = stroke.band;
    const fillWidth = fillBand.right - fillBand.left;
    const strokeWidth = strokeBand.right - strokeBand.left;
    // The fill first, while the stroke coverage is still unclipped.
    for (let y = fillBand.top; y < fillBand.bottom; y++) {
      let index = (y - fillBand.top) * fillWidth;
      let kIndex = (y - union.top) * stride + fillBand.left - union.left;
      const strokeRow = y >= strokeBand.top && y < strokeBand.bottom ? (y - strokeBand.top) * strokeWidth - strokeBand.left : undefined;
      for (let x = fillBand.left; x < fillBand.right; x++, index++, kIndex++) {
        const k = clipped[kIndex] ?? 0;
        if (k === 255) {
          continue;
        }
        if (k === 0) {
          fill.coverage[index] = 0;
          continue;
        }
        const ff = fill.coverage[index] ?? 0;
        if (ff === 0) {
          continue;
        }
        const fs = strokeRow !== undefined && x >= strokeBand.left && x < strokeBand.right ? (stroke.coverage[strokeRow + x] ?? 0) : 0;
        const cut = clippedStroke(k, fs);
        fill.coverage[index] = cut === 255 ? ff : Math.min(255, roundByte((k * ff * (255 - fs)) / (255 * (255 - cut))));
      }
    }
    for (let y = strokeBand.top; y < strokeBand.bottom; y++) {
      let index = (y - strokeBand.top) * strokeWidth;
      let kIndex = (y - union.top) * stride + strokeBand.left - union.left;
      for (let x = strokeBand.left; x < strokeBand.right; x++, index++, kIndex++) {
        const k = clipped[kIndex] ?? 0;
        if (k === 255) {
          continue;
        }
        stroke.coverage[index] = k === 0 ? 0 : clippedStroke(k, stroke.coverage[index] ?? 0);
      }
    }
  });
};

// The fill of one paint as a source of its flat path, and its colour and alpha.
interface FillSource {
  readonly source: FlatSource;
  readonly colour: Colour;
  readonly alpha: number;
}

// The stroke of one paint as a source of the path it strokes, with the matrix that maps the path to device space, the line parameters, and its colour and alpha.
interface StrokeSourcePart {
  readonly source: StrokeSource;
  readonly toDevice: Matrix;
  readonly line: LineStyle;
  readonly colour: Colour;
  readonly alpha: number;
}

// The flat part of a stroke: its outline, guarded as a fill of its lines would be, the bytes of the records the stroke was given taken first.
const strokePart = (surface: FillSurface, stroke: StrokeSourcePart, held: HeldTally): FlatPart | undefined => {
  held.reserve(stroke.source.bytes);
  const outline = withWork(surface.charges, work => strokeOutline(surface, stroke.source, stroke.toDevice, stroke.line, work), held);
  if (outline === undefined) {
    return undefined;
  }
  return { flat: withWork(surface.charges, work => guardBandFlat(outline.path, surface.guard, work), held), mode: outline.mode };
};

/**
 * Fills and strokes one paint under `clip` as one object (ISO 32000-1:2008, 11.7.4.4): B, B*, b and b*, and a glyph in text render mode 2 or 6, are a knockout of the fill and the stroke over the backdrop, so the stroke replaces the fill where it covers it, a partial stroke coverage weighting the replacement; with only one part, it is composited Normal source-over.
 * The clip cuts the knockout once (8.5.4): both parts are scanned over the clip's whole-pixel box without the clip, cut to the page box while a soft mask's group is drawn (CompositeTarget.partialPage), then cut by it together (clipKnockout), so a pixel the clip covers in part shows the knockout at that part, and its rectangle's fractional sides and its mask are multiplied in; a paint that only fills or only strokes is clipped as withPartCoverage clips it.
 * The fill's coverage is computed first, then the stroke's outline and coverage, both held until they are composited once, so that when either part meets a limit or a coordinate that is not finite nothing of the paint is written; a part that draws nothing, such as a stroke under a singular matrix or culled beyond the guard box, leaves the other part drawn alone, cut by the clip.
 * A fill at alpha 0 draws nothing; a stroke at alpha 0 draws nothing alone and, beside a fill, still knocks the fill out where it covers it.
 * Each part's paths are built, charged and taken from the memory as withPartCoverage describes, and given back once its coverage is scanned: the fill's flat path while its coverage is scanned, and the stroke's flattened path, the lines and dash runs of the subpath being stroked and its outline while its outline and coverage are made, the fill's coverage held meanwhile.
 * The stroke's outline is built as strokeOutline describes, charging 16 bytes per segment and dash step, then guarded and counted as guardBandFlat describes; both coverage buffers are reserved together while the paint is composited, and with them the clip's coverage of a knockout.
 */
const paintSources = (surface: FillSurface, clip: Clip, fill: FillSource | undefined, stroke: StrokeSourcePart | undefined): void => {
  const filled = fill !== undefined && fill.alpha > 0 ? fill : undefined;
  const stroked = stroke !== undefined && (stroke.alpha > 0 || filled !== undefined) ? stroke : undefined;
  if (filled === undefined && stroked === undefined) {
    return;
  }
  const knockout = filled !== undefined && stroked !== undefined;
  const { target } = surface;
  const page = target.partialPage;
  // A knockout's parts are scanned within the pixels the clip can reach and cut by the clip afterwards; while a soft mask's group is drawn, within the page box too, so that they take the part of the page's last pixels on the page as the clip's other paints do (CompositeTarget.partialPage).
  let box = pixelBounds(clip.rect);
  if (clip.mask !== undefined) {
    box = intersectBounds(box, clip.mask.bounds);
  }
  if (page !== undefined) {
    box = intersectBounds(box, page);
  }
  const scanClip: Clip = knockout ? { rect: box } : clip;
  // One part of a knockout that the other leaves alone is cut by the clip as a single part.
  const alone = (part: PartCoverage, colour: readonly [number, number, number, number]): void => {
    if (knockout) {
      clipCoverage(clip, part.band, part.coverage, 'unclipped', page);
    }
    target.composite(part.band, part.coverage, colour);
  };
  const strokeSource: FlatSource | undefined = stroked === undefined ? undefined : held => strokePart(surface, stroked, held);
  geometry(() => {
    withPartCoverage(surface, scanClip, filled?.source, fillCoverage => {
      withPartCoverage(surface, scanClip, strokeSource, strokeCoverage => {
        if (filled !== undefined && fillCoverage !== undefined && stroked !== undefined && strokeCoverage !== undefined) {
          clipKnockout(surface, clip, fillCoverage, strokeCoverage);
          target.knockout({ ...fillCoverage, colour: [...filled.colour, filled.alpha] }, { ...strokeCoverage, colour: [...stroked.colour, stroked.alpha] });
        } else if (filled !== undefined && fillCoverage !== undefined) {
          alone(fillCoverage, [...filled.colour, filled.alpha]);
        } else if (stroked !== undefined && strokeCoverage !== undefined && stroked.alpha > 0) {
          alone(strokeCoverage, [...stroked.colour, stroked.alpha]);
        }
      });
    });
  });
};

/**
 * Fills and strokes one paint, given as a device-space fill path and user-space stroke subpaths, as paintSources paints it.
 * The records it is given are taken from the memory while each part is made: the fill path at subpathBytes while its coverage is scanned, and the stroke's subpaths at subpathBytes, with the copy mapped to stroke them, while the stroke's outline and coverage are made.
 */
export const paintParts = (surface: FillSurface, clip: Clip, fill: FillPart | undefined, stroke: StrokePart | undefined): void => {
  paintSources(
    surface,
    clip,
    fill === undefined
      ? undefined
      : {
          source: held => {
            held.reserve(subpathBytes(fill.path.subpaths));
            return flatDevicePart(surface, fill.path, fill.mode, held);
          },
          colour: fill.colour,
          alpha: fill.alpha,
        },
    stroke === undefined
      ? undefined
      : { source: subpathSource(stroke.subpaths), toDevice: stroke.toDevice, line: stroke.line, colour: stroke.colour, alpha: stroke.alpha },
  );
};

/** What a recorded path is filled with: its fill rule, an sRGB colour and an alpha from 0 to 255. */
export interface RawFill {
  readonly rule: FillRule;
  readonly colour: Colour;
  readonly alpha: number;
}

/** What a recorded path is stroked with: the line parameters of the state, an sRGB colour and an alpha from 0 to 255. */
export interface RawStroke {
  readonly line: LineStyle;
  readonly colour: Colour;
  readonly alpha: number;
}

// The paths coverageModeOf decides overlapping without reading their segments: more than this many, implicit closing lines included.
const MODE_TEST_SEGMENTS = 1024;

// Whether a recorded path's points mapped by `matrix` can be flattened straight from its typed arrays: the coverage mode test would decide its mapped subpaths overlapping without reading them, for more than MODE_TEST_SEGMENTS segments counted as coverageModeOf counts them, and every point and control point lies inside the guard box, where the guard band keeps every subpath as it is.
const flatWithoutRecords = (path: RawPath, [a, b, c, d, e, f]: Matrix, guard: Bounds): boolean => {
  const { verbs, points } = path;
  // Each move adds at most one implicit close and each line or curve one segment, so `segments` never exceeds `verbs.length`.
  if (verbs.length <= MODE_TEST_SEGMENTS) {
    return false;
  }
  const { left, top, right, bottom } = guard;
  let segments = 0;
  let startX = 0;
  let startY = 0;
  let endX = 0;
  let endY = 0;
  let open = false;
  let pt = 0;
  let index = 0;
  while (index < verbs.length) {
    if (verbs[index] !== PATH_MOVE) {
      const verb = verbs[index];
      pt += verb === PATH_LINE ? 2 : verb === PATH_CURVE ? 6 : 0;
      index++;
      continue;
    }
    if (open && (endX !== startX || endY !== startY)) {
      segments++;
    }
    const mx = points[pt] ?? 0;
    const my = points[pt + 1] ?? 0;
    pt += 2;
    const dx0 = a * mx + c * my + e;
    const dy0 = b * mx + d * my + f;
    if (!(dx0 >= left && dx0 <= right && dy0 >= top && dy0 <= bottom)) {
      return false;
    }
    startX = dx0;
    startY = dy0;
    endX = dx0;
    endY = dy0;
    open = true;
    index++;
    for (; index < verbs.length && verbs[index] !== PATH_MOVE; index++) {
      const verb = verbs[index];
      if (verb === PATH_LINE) {
        segments++;
        const x = points[pt] ?? 0;
        const y = points[pt + 1] ?? 0;
        pt += 2;
        endX = a * x + c * y + e;
        endY = b * x + d * y + f;
        if (!(endX >= left && endX <= right && endY >= top && endY <= bottom)) {
          return false;
        }
      } else if (verb === PATH_CURVE) {
        segments++;
        for (let k = 0; k < 3; k++) {
          const x = points[pt] ?? 0;
          const y = points[pt + 1] ?? 0;
          pt += 2;
          endX = a * x + c * y + e;
          endY = b * x + d * y + f;
          if (!(endX >= left && endX <= right && endY >= top && endY <= bottom)) {
            return false;
          }
        }
      }
    }
  }
  if (open && (endX !== startX || endY !== startY)) {
    segments++;
  }
  return segments > MODE_TEST_SEGMENTS;
};

/**
 * The flat part of a recorded path, its points mapped by `matrix`, flattened straight from its typed arrays (flattenRawPath), so that only its flattened points are made, taken through `held`, when the coverage mode test would decide its mapped subpaths overlapping without reading them and every point lies inside the guard box; else undefined.
 * The flat path, its mode and the charges are then those flatDevicePart makes of the mapped subpaths, the mode test charging nothing, as coverageModeOf charges nothing for such a path.
 */
export const rawFlatPart = (surface: FillSurface, path: RawPath, matrix: Matrix, rule: FillRule, held: HeldTally): FlatPart | undefined =>
  flatWithoutRecords(path, matrix, surface.guard)
    ? { flat: withWork(surface.charges, work => flattenRawPath(path, matrix, rule, work), held), mode: 'overlapping' }
    : undefined;

/** The flat part of a recorded path's fill, its points mapped by `matrix`: rawFlatPart's where it gives one, else the path mapped into subpaths (mapRawPath), taken at rawPathBytes before they are made, and made flat as flatDevicePart makes it. */
const rawFillPart = (surface: FillSurface, path: RawPath, matrix: Matrix, rule: FillRule, held: HeldTally): FlatPart => {
  const flat = rawFlatPart(surface, path, matrix, rule, held);
  if (flat !== undefined) {
    return flat;
  }
  // The mapped subpaths are unreachable once the part is made, so they are given back then.
  const mapped = new HeldTally(held);
  mapped.reserve(rawPathBytes(path));
  const part = flatDevicePart(surface, { subpaths: mapRawPath(path, matrix), fillRule: rule }, undefined, held);
  mapped.releaseAll();
  return part;
};

/**
 * Paints a recorded path (ISO 32000-1:2008, 8.5.3) with its user-space points mapped by the path's matrix and then `device`: filled by its rule (8.5.3.3), stroked with the line parameters (8.5.3.2), or both as one object, as paintSources paints them.
 * checkRecordedSegments refuses a path of too many segments from its verbs, before any point is read, unless nothing would be drawn, so that a path the interpreter gives without its points past `maxDrawnPathSegments` is refused as it would be with them.
 * The path's points are read from its typed arrays as each part needs them: the fill as rawFillPart makes it, and the stroke's control box and flattened path straight from the arrays, so that no subpath records of the stroke are made.
 * What one paint takes from the memory beside its coverage buffers, each record taken before it is made, is then, for a path of p points and n verbs: the fill's mapped subpaths, SUBPATH_POINT_BYTES × p + SUBPATH_RECORD_BYTES × n, given back once flattened, unless rawFillPart flattens it straight from the arrays; the guard band's copies, given back once flattened; FLAT_SUBPATH_BYTES for each flattened subpath and outline contour and HELD_SEGMENT_BYTES for each point it keeps, held until the part is scanned; the stroke's flattened centre line, with SMOOTH_RANGE_BYTES for each curve whose inside vertices it marks for a join that is not round, given back once its outline is made, and STROKE_LINE_BYTES for each segment and SMOOTH_LINE_BYTES for each vertex inside a curve, and the dash runs, of the subpath being stroked; and CROSSING_BYTES for each edge an overlapping scan keeps.
 * Measured on Node 26, at the peak of a page of 1238 × 1650 pixels, what is taken is at least what is held, by 1.01 to 2.33 times over fills, strokes and dashed strokes of up to 65,530 segments, once a paint of the same kind has run, since the first holds up to 0.18 MiB more of the code compiled for it whatever the path's size: a fill of 65,000 subpaths of one line each, mostly beyond the page, holds 30.09 MiB when 31.85 MiB is taken, each subpath's mapped records about 296 bytes against 304 taken and its guard band copy about 670 against 775, and a dashed stroke that passes 65,536 dash steps holds about 8.1 MiB when 9 MiB is taken. Beside a full-page rectangle on a page of 2,041,050 pixels, whose coverage takes 2 MiB, a fill of one subpath of 65,530 cubics inside the page takes 16 MiB at its peak and one mostly beyond the page 27 MiB, a fill of 5,040 subpaths of 12 lines 16 MiB, and a fill and stroke of 32,760 cubics 21 MiB, each within the default 32 MiB, so that a path the segment limit admits is drawn unless its subpaths are mostly of one segment each.
 */
export const paintRawPath = (
  surface: FillSurface,
  clip: Clip,
  path: RawPath,
  device: Matrix,
  fill: RawFill | undefined,
  stroke: RawStroke | undefined,
): void => {
  const filled = fill !== undefined && fill.alpha > 0;
  if (!filled && (stroke === undefined || stroke.alpha === 0)) {
    return;
  }
  checkRecordedSegments(path);
  const toDevice = multiply(path.matrix, device);
  paintSources(
    surface,
    clip,
    fill === undefined ? undefined : { source: held => rawFillPart(surface, path, toDevice, fill.rule, held), colour: fill.colour, alpha: fill.alpha },
    stroke === undefined ? undefined : { source: rawSource(path), toDevice, line: stroke.line, colour: stroke.colour, alpha: stroke.alpha },
  );
};
