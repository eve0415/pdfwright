import type { LineStyle } from '../../content/interpreter.ts';
import type { Matrix } from '../../content/matrix.ts';
import type { RawPath } from '../../content/rawPath.ts';
import type { Clip } from '../clip.ts';
import type { StrokeRun } from '../dash.ts';
import type { Bounds, DevicePath, FillRule, FlatPath, GeometryWork, PathSegment, PathSubpath, Point } from '../path.ts';
import type { CoverageMode } from '../scan.ts';
import type { FillSurface, PartCoverage } from './pageRender.ts';

import { multiply } from '../../content/matrix.ts';
import { PATH_CLOSE, PATH_CURVE, PATH_LINE, PATH_MOVE } from '../../content/rawPath.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { flattenPath } from '../flatten.ts';
import { MAX_PATH_SEGMENTS } from '../path.ts';
import { strokePath } from '../stroke.ts';

import { geometry, withCoverage, withWork } from './pageRender.ts';

type Colour = readonly [red: number, green: number, blue: number];

/** The subpaths of a recorded path in user space, lines and cubics as the content built them, each closed where h, s, b or b* closed it. */
export const rawSubpaths = (path: RawPath): ReadonlyArray<PathSubpath> => {
  const subpaths: Array<PathSubpath> = [];
  const { verbs, points } = path;
  let start: Point | undefined;
  let segments: Array<PathSegment> = [];
  let closed = false;
  let at = 0;
  const point = (): Point => {
    const result = { x: points[at] ?? 0, y: points[at + 1] ?? 0 };
    at += 2;
    return result;
  };
  const finish = (): void => {
    if (start !== undefined) {
      subpaths.push({ start, segments, closed });
    }
    start = undefined;
    segments = [];
    closed = false;
  };
  for (const verb of verbs) {
    if (verb === PATH_MOVE) {
      finish();
      start = point();
    } else if (verb === PATH_LINE) {
      segments.push({ kind: 'line', end: point() });
    } else if (verb === PATH_CURVE) {
      segments.push({ kind: 'cubic', first: point(), second: point(), end: point() });
    } else if (verb === PATH_CLOSE) {
      closed = true;
    }
  }
  finish();
  return subpaths;
};

/**
 * Throws ResourceLimitError `render-path-segments` for a recorded path of more lines and curves than a flattened path holds, 65,536, before any of its points is mapped: each line and curve flattens to at least one segment.
 * The count is of the recorded segments, so a path past it is refused even where the guard band would merge its lines far outside the page.
 */
export const checkRecordedSegments = (path: RawPath): void => {
  let segments = 0;
  for (const verb of path.verbs) {
    if (verb === PATH_LINE || verb === PATH_CURVE) {
      segments++;
    }
  }
  if (segments > MAX_PATH_SEGMENTS) {
    throw new ResourceLimitError('render-path-segments', `A path of ${String(segments)} lines and curves exceeds ${String(MAX_PATH_SEGMENTS)} segments.`);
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

// The unit vector along a nonzero vector, scaled by its largest coordinate first so that neither square overflows or underflows.
const unitOf = ({ x, y }: Point): Point => {
  const scale = Math.max(Math.abs(x), Math.abs(y));
  const u = x / scale;
  const v = y / scale;
  const length = Math.sqrt(u * u + v * v);
  return { x: u / length, y: v / length };
};

const controlBox = (subpaths: ReadonlyArray<PathSubpath>): Bounds | undefined => {
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  const include = ({ x, y }: Point): void => {
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x);
    bottom = Math.max(bottom, y);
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
  return left <= right ? { left, top, right, bottom } : undefined;
};

const checkFinite = (subpaths: ReadonlyArray<PathSubpath>): void => {
  const box = controlBox(subpaths);
  if (box !== undefined && ![box.left, box.top, box.right, box.bottom].every(value => Number.isFinite(value))) {
    throw new RangeError('Device coordinates must be finite.');
  }
};

const flatToDevice = (path: FlatPath): DevicePath => ({
  fillRule: path.fillRule,
  subpaths: path.subpaths.map(({ start, points, closed }) => ({ start, segments: points.map(end => ({ kind: 'line', end })), closed })),
});

// A stroke outline in device space, with the coverage mode its overlaps need.
interface DeviceOutline {
  readonly path: DevicePath;
  readonly mode: CoverageMode;
}

// The device-space outline of a stroke, as strokeUserPath describes it, or undefined when it draws nothing; the segments flattening and stroking emit and the dash steps taken are added to `work`.
const strokeOutline = (
  surface: FillSurface,
  subpaths: ReadonlyArray<PathSubpath>,
  toDevice: Matrix,
  line: LineStyle,
  work: GeometryWork,
): DeviceOutline | undefined => {
  const [a, b, c, d, e, f] = toDevice;
  if (!toDevice.every(value => Number.isFinite(value))) {
    throw new RangeError('The stroke matrix must be finite.');
  }
  // The 2 × 2 part divided by its largest entry has entries of at most 1, so neither its squares overflow nor its determinant underflows to 0 for a matrix whose scale is a double.
  const largest = Math.max(Math.abs(a), Math.abs(b), Math.abs(c), Math.abs(d));
  if (largest === 0) {
    return undefined;
  }
  const [na, nb, nc, nd] = [a / largest, b / largest, c / largest, d / largest];
  const determinant = na * nd - nb * nc;
  const sum = na * na + nb * nb + nc * nc + nd * nd;
  const s = largest * Math.sqrt((sum + Math.sqrt(Math.max(0, sum * sum - 4 * determinant * determinant))) / 2);
  if (determinant === 0 || s === 0) {
    return undefined;
  }
  if (!Number.isFinite(s)) {
    throw new RangeError('The stroke matrix must have a finite scale.');
  }
  const device = mapSubpaths(subpaths, toDevice);
  checkFinite(device);
  const box = controlBox(device);
  const { width, miterLimit } = line;
  const join = JOINS[line.join] ?? 'miter';
  const cap = CAPS[line.cap] ?? 'butt';
  const reach = width === 0 ? 0.5 : ((width * s) / 2) * (join === 'miter' ? Math.max(miterLimit, SQRT2) : SQRT2);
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
  if (width === 0 && !dashed) {
    const outline = strokePath(flattenPath({ subpaths: device, fillRule: 'nonzero' }, {}, work), { width: 0, cap, join, miterLimit: limit }, work);
    return { path: flatToDevice(outline), mode: outline.coverageMode };
  }
  const scaled = flattenPath({ subpaths: mapSubpaths(subpaths, [s, 0, 0, s, 0, 0]), fillRule: 'nonzero' }, {}, work);
  const unscale: Matrix = [a / s, b / s, c / s, d / s, e, f];
  const toPixels = ({ x, y }: Point): Point => mapPoint(unscale, { x, y });
  const dash = line.dash.map(length => length * s);
  if (width === 0) {
    // The runs are cut in scaled user space and stroked in device space, each zero-length run keeping its direction, so that a square cap orients its dot along the path (8.4.3.6).
    const linear: Matrix = [unscale[0], unscale[1], unscale[2], unscale[3], 0, 0];
    const mapRun = ({ points, closed, direction }: StrokeRun): StrokeRun =>
      direction === undefined
        ? { points: points.map(toPixels), closed }
        : { points: points.map(toPixels), closed, direction: unitOf(mapPoint(linear, direction)) };
    const outline = strokePath(scaled, { width: 0, cap, join, miterLimit: limit, dash, phase: line.dashPhase * s, runMap: mapRun }, work);
    return { path: flatToDevice(outline), mode: outline.coverageMode };
  }
  const outline = strokePath(scaled, { width: width * s, cap, join, miterLimit: limit, dash, phase: line.dashPhase * s }, work);
  const mapped: FlatPath = {
    fillRule: 'nonzero',
    subpaths: outline.subpaths.map(({ start, points, closed }) => ({ start: toPixels(start), points: points.map(toPixels), closed })),
  };
  return { path: flatToDevice(mapped), mode: outline.coverageMode };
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

// The coverage of a path under the clip as withCoverage computes it, or undefined when there is no path.
const coverageOrNone = (
  surface: FillSurface,
  part: { readonly path: DevicePath; readonly mode: CoverageMode | undefined } | undefined,
  clip: Clip,
  use: (coverage: PartCoverage | undefined) => void,
): void => {
  if (part === undefined) {
    use(undefined);
  } else {
    withCoverage(surface, part.path, part.mode, clip, use);
  }
};

/**
 * Fills and strokes one paint under `clip` as one object (ISO 32000-1:2008, 11.7.4.4): B, B*, b and b*, and a glyph in text render mode 2 or 6, are a knockout of the fill and the stroke over the backdrop, so the stroke replaces the fill where it covers it, a partial stroke coverage weighting the replacement; with only one part, it is composited Normal source-over.
 * The fill's coverage is computed first, then the stroke's outline and coverage, both held until they are composited once, so that when either part meets a limit or a coordinate that is not finite nothing of the paint is written; a part that draws nothing, such as a stroke under a singular matrix or culled beyond the guard box, leaves the other part drawn alone.
 * A fill at alpha 0 draws nothing; a stroke at alpha 0 draws nothing alone and, beside a fill, still knocks the fill out where it covers it.
 * The stroke is drawn as strokeUserPath describes, and each coverage computed and charged as withCoverage describes; both coverage buffers are reserved together while the paint is composited.
 */
export const paintParts = (surface: FillSurface, clip: Clip, fill: FillPart | undefined, stroke: StrokePart | undefined): void => {
  const filled = fill !== undefined && fill.alpha > 0 ? fill : undefined;
  const stroked = stroke !== undefined && (stroke.alpha > 0 || filled !== undefined) ? stroke : undefined;
  if (filled === undefined && stroked === undefined) {
    return;
  }
  geometry(() => {
    coverageOrNone(surface, filled, clip, fillCoverage => {
      const outline =
        stroked === undefined ? undefined : withWork(surface.charges, work => strokeOutline(surface, stroked.subpaths, stroked.toDevice, stroked.line, work));
      coverageOrNone(surface, outline, clip, strokeCoverage => {
        const { target } = surface;
        if (filled !== undefined && fillCoverage !== undefined && stroked !== undefined && strokeCoverage !== undefined) {
          target.knockout({ ...fillCoverage, colour: [...filled.colour, filled.alpha] }, { ...strokeCoverage, colour: [...stroked.colour, stroked.alpha] });
        } else if (filled !== undefined && fillCoverage !== undefined) {
          target.composite(fillCoverage.band, fillCoverage.coverage, [...filled.colour, filled.alpha]);
        } else if (stroked !== undefined && strokeCoverage !== undefined && stroked.alpha > 0) {
          target.composite(strokeCoverage.band, strokeCoverage.coverage, [...stroked.colour, stroked.alpha]);
        }
      });
    });
  });
};

/**
 * Strokes subpaths given in user space, mapped to device space by `toDevice`, with the line parameters of the graphics state (ISO 32000-1:2008, 8.4.3), at an sRGB colour and an alpha from 0 to 255.
 * The pen is round in user space (8.4.3.2), so under a matrix that is not a similarity the path is stroked in user space scaled by s, the largest singular value of the matrix's 2 × 2 part A, and the outline mapped by A / s and the translation; A / s stretches nothing, so the tenth-of-a-pixel tolerance holds in device space. Dash lengths and phase are in user space (8.4.3.6) and scale by s too.
 * A width of 0 is the thinnest line the device can render, one pixel wide (8.4.3.2): the path, or for a dashed line the dash runs cut in scaled user space and mapped by A / s, is stroked in device space at the stroker's hairline width.
 * A singular A draws nothing. A stroke whose control box, widened by its reach in device space, (w × s / 2) × max(miter limit, √2) for miter joins and (w × s / 2) × √2 otherwise, or half a pixel for a hairline, misses the guard box draws and charges nothing.
 * A miter limit below 1 reads as 1, which changes no join, since the miter ratio is never below 1.
 * Building the outline charges 16 bytes per segment flattening the path and stroking it emit and per dash step, a throw of a limit included; the outline is then filled as withCoverage computes and charges a coverage. An alpha of 0 draws and charges nothing.
 */
export const strokeUserPath = (
  surface: FillSurface,
  clip: Clip,
  subpaths: ReadonlyArray<PathSubpath>,
  toDevice: Matrix,
  line: LineStyle,
  colour: Colour,
  alpha: number,
): void => {
  paintParts(surface, clip, undefined, { subpaths, toDevice, line, colour, alpha });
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

/**
 * Paints a recorded path (ISO 32000-1:2008, 8.5.3) with its user-space points mapped by the path's matrix and then `device`: filled by its rule (8.5.3.3), stroked with the line parameters (8.5.3.2), or both as one object, as paintParts paints them.
 * checkRecordedSegments refuses a path of too many segments before any point is mapped, unless nothing would be drawn.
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
  const subpaths = rawSubpaths(path);
  const toDevice = multiply(path.matrix, device);
  paintParts(
    surface,
    clip,
    fill === undefined
      ? undefined
      : { path: { subpaths: mapSubpaths(subpaths, toDevice), fillRule: fill.rule }, mode: undefined, colour: fill.colour, alpha: fill.alpha },
    stroke === undefined ? undefined : { subpaths, toDevice, line: stroke.line, colour: stroke.colour, alpha: stroke.alpha },
  );
};
