import type { LineStyle } from '../../content/interpreter.ts';
import type { Matrix } from '../../content/matrix.ts';
import type { RawPath } from '../../content/rawPath.ts';
import type { Clip } from '../clip.ts';
import type { StrokeLine } from '../dash.ts';
import type { Bounds, DevicePath, FillRule, FlatPath, FlatSubpath, PathSegment, PathSubpath, Point } from '../path.ts';
import type { FillSurface } from './pageRender.ts';

import { multiply } from '../../content/matrix.ts';
import { PATH_CLOSE, PATH_CURVE, PATH_LINE, PATH_MOVE } from '../../content/rawPath.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { DashPattern } from '../dash.ts';
import { flattenPath } from '../flatten.ts';
import { MAX_PATH_SEGMENTS } from '../path.ts';
import { strokePath } from '../stroke.ts';

import { fillDevicePath, geometry } from './pageRender.ts';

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

/** Fills a recorded path by `rule` (ISO 32000-1:2008, 8.5.3.3), its user-space points mapped by the path's matrix and then `device`; checkRecordedSegments refuses a path of too many segments first. */
export const fillRawPath = (surface: FillSurface, clip: Clip, path: RawPath, rule: FillRule, device: Matrix, colour: Colour, alpha: number): void => {
  if (alpha === 0) {
    return;
  }
  checkRecordedSegments(path);
  const fillPath: DevicePath = { subpaths: mapSubpaths(rawSubpaths(path), multiply(path.matrix, device)), fillRule: rule };
  fillDevicePath(surface, fillPath, undefined, clip, colour, alpha);
};

// ISO 32000-1:2008, 8.4.3.3, Table 54 and 8.4.3.4, Table 55.
const CAPS = ['butt', 'round', 'square'] as const;
const JOINS = ['miter', 'round', 'bevel'] as const;
const SQRT2 = Math.sqrt(2);

// The lines of a flat subpath, closing line included, without lines of no length, as the stroker reads them.
const linesOf = ({ start, points, closed }: FlatSubpath): ReadonlyArray<StrokeLine> => {
  const lines: Array<StrokeLine> = [];
  const add = (from: Point, to: Point): void => {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const scale = Math.max(Math.abs(dx), Math.abs(dy));
    if (scale === 0) {
      return;
    }
    const x = dx / scale;
    const y = dy / scale;
    const length = Math.sqrt(x * x + y * y);
    const distance = scale * length;
    if (!Number.isFinite(distance)) {
      throw new RangeError('The stroke segment length must be finite.');
    }
    lines.push({ from, to, direction: { x: x / length, y: y / length }, length: distance });
  };
  let from = start;
  for (const to of points) {
    add(from, to);
    from = to;
  }
  if (closed) {
    add(from, start);
  }
  return lines;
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

/**
 * Strokes subpaths given in user space, mapped to device space by `toDevice`, with the line parameters of the graphics state (ISO 32000-1:2008, 8.4.3), at an sRGB colour and an alpha from 0 to 255.
 * The pen is round in user space (8.4.3.2), so under a matrix that is not a similarity the path is stroked in user space scaled by s, the largest singular value of the matrix's 2 × 2 part A, and the outline mapped by A / s and the translation; A / s stretches nothing, so the tenth-of-a-pixel tolerance holds in device space. Dash lengths and phase are in user space (8.4.3.6) and scale by s too.
 * A width of 0 is the thinnest line the device can render, one pixel wide (8.4.3.2): the path, or for a dashed line the dash runs cut in scaled user space and mapped by A / s, is stroked in device space at the stroker's hairline width.
 * A singular A draws nothing. A stroke whose control box, widened by its reach in device space, (w × s / 2) × max(miter limit, √2) for miter joins and (w × s / 2) × √2 otherwise, or half a pixel for a hairline, misses the guard box draws and charges nothing.
 * A miter limit below 1 reads as 1, which changes no join, since the miter ratio is never below 1.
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
  if (alpha === 0) {
    return;
  }
  geometry(() => {
    const [a, b, c, d, e, f] = toDevice;
    if (!toDevice.every(value => Number.isFinite(value))) {
      throw new RangeError('The stroke matrix must be finite.');
    }
    // The 2 × 2 part divided by its largest entry has entries of at most 1, so neither its squares overflow nor its determinant underflows to 0 for a matrix whose scale is a double.
    const largest = Math.max(Math.abs(a), Math.abs(b), Math.abs(c), Math.abs(d));
    if (largest === 0) {
      return;
    }
    const [na, nb, nc, nd] = [a / largest, b / largest, c / largest, d / largest];
    const determinant = na * nd - nb * nc;
    const sum = na * na + nb * nb + nc * nc + nd * nd;
    const s = largest * Math.sqrt((sum + Math.sqrt(Math.max(0, sum * sum - 4 * determinant * determinant))) / 2);
    if (determinant === 0 || s === 0) {
      return;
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
      return;
    }
    const limit = Math.max(1, miterLimit);
    const dashed = line.dash.length > 0;
    if (width === 0 && !dashed) {
      const outline = strokePath(flattenPath({ subpaths: device, fillRule: 'nonzero' }), { width: 0, cap, join, miterLimit: limit });
      fillDevicePath(surface, flatToDevice(outline), outline.coverageMode, clip, colour, alpha);
      return;
    }
    const scaled = flattenPath({ subpaths: mapSubpaths(subpaths, [s, 0, 0, s, 0, 0]), fillRule: 'nonzero' });
    const unscale: Matrix = [a / s, b / s, c / s, d / s, e, f];
    const toPixels = ({ x, y }: Point): Point => mapPoint(unscale, { x, y });
    if (width === 0) {
      const pattern = new DashPattern(
        line.dash.map(length => length * s),
        line.dashPhase * s,
      );
      const runs: Array<FlatSubpath> = [];
      for (const subpath of scaled.subpaths) {
        for (const run of pattern.runs(linesOf(subpath), subpath.closed)) {
          const [first, ...rest] = run.points.map(toPixels);
          if (first !== undefined) {
            // A run of one point is a zero-length dash, which the stroker caps as a dot.
            runs.push({ start: first, points: rest.length === 0 ? [first] : rest, closed: run.closed });
          }
        }
      }
      const outline = strokePath({ subpaths: runs, fillRule: 'nonzero' }, { width: 0, cap, join, miterLimit: limit });
      fillDevicePath(surface, flatToDevice(outline), outline.coverageMode, clip, colour, alpha);
      return;
    }
    const outline = strokePath(scaled, {
      width: width * s,
      cap,
      join,
      miterLimit: limit,
      dash: line.dash.map(length => length * s),
      phase: line.dashPhase * s,
    });
    const mapped: FlatPath = {
      fillRule: 'nonzero',
      subpaths: outline.subpaths.map(({ start, points, closed }) => ({ start: toPixels(start), points: points.map(toPixels), closed })),
    };
    fillDevicePath(surface, flatToDevice(mapped), outline.coverageMode, clip, colour, alpha);
  });
};

/** Strokes a recorded path (ISO 32000-1:2008, 8.5.3.2) with its user-space points and the line parameters of the state, as strokeUserPath does under the path's matrix followed by `device`; checkRecordedSegments refuses a path of too many segments first. */
export const strokeRawPath = (surface: FillSurface, clip: Clip, path: RawPath, device: Matrix, line: LineStyle, colour: Colour, alpha: number): void => {
  if (alpha === 0) {
    return;
  }
  checkRecordedSegments(path);
  strokeUserPath(surface, clip, rawSubpaths(path), multiply(path.matrix, device), line, colour, alpha);
};
