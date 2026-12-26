import type { DrawShape, PaintEvent } from '../../content/interpreter.ts';
import type { Matrix } from '../../content/matrix.ts';
import type { CellGrid, Span } from '../../resample/boxReducer.ts';
import type { ColourConverter, RenderSpace, SampleRowConverter } from '../colour/renderColour.ts';
import type { CompositeTarget, PageRender, PartCoverage } from '../page/pageRender.ts';
import type { Srgb } from '../page/paintColour.ts';
import type { RenderWarningReason } from '../page/renderWarnings.ts';
import type { Bounds, Point } from '../path.ts';
import type { ImageDescription, SampleStream } from './imageDescription.ts';
import type { IgnoredEntry, ImagePlan, MaskPlan } from './imagePlan.ts';
import type { ReducedCells, SampleRows } from './sampleRows.ts';

import { inverse, singular } from '../../content/inverseMatrix.ts';
import { allocate } from '../../error/allocation.ts';
import { isPaintRefusal } from '../../error/heldCount.ts';
import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { ParseError } from '../../error/parseError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../../error/unsupportedFeatureError.ts';
import { isSourceRefusal } from '../../error/workBudget.ts';
import { BoxReducer } from '../../resample/boxReducer.ts';
import { rowBytes, unpackRow } from '../../resample/samples.ts';
import { rowCacheSlots } from '../colour/renderColour.ts';
import { GeometryError } from '../page/pageRender.ts';
import { MIDDLE_GREY, paintStream } from '../page/paintColour.ts';
import { CONVERSION_BYTES } from '../page/renderCharges.ts';
import { errorReason } from '../page/renderWarnings.ts';
import { namedReference, referenceSubject } from '../page/warningSubject.ts';
import { bandPixels } from '../path.ts';

import { gridLine, gridTolerance, imageBand, pastLine, squareMeetsBand, withImageCoverage } from './imageCoverage.ts';
import { describeImage, producerAt } from './imageDescription.ts';
import { isJpeg, maskWords, matteCodes, planOf } from './imagePlan.ts';
import { openSampleRows } from './sampleRows.ts';
import { alphaRow, colourKeyRow, unblendRow } from './samples.ts';

/**
 * An image a paint draws: the paint event, its image or inline image shape, the matrix from the image's unit square to device space (the CTM followed by the device matrix, ISO 32000-1:2008, 8.9.4), the paint's fill alpha folded with the enclosing groups' from 0 to 255, for a stencil mask the fill colour it paints in sRGB (8.9.6.2), a pattern's flat colour included, undefined where the fill paints nothing and for every image that is not a stencil mask, and what readies the frame it is composited into for its blend mode, called once the image is known to draw and before its coverage is reserved.
 */
export interface ImagePaint {
  readonly paint: PaintEvent;
  readonly shape: Extract<DrawShape, { readonly kind: 'image' | 'inline-image' }>;
  readonly toDevice: Matrix;
  readonly alpha: number;
  readonly fill: Srgb | undefined;
  readonly ready: () => void;
}

// The limits that bound one image's decoding and buffers: past one, the image is drawn as the placeholder with `image-over-limit`, as it is when maxHeldBytes refuses its buffers as the paint's own.
const IMAGE_LIMITS: ReadonlySet<string> = new Set([
  'max-decoded-bytes',
  'max-coefficient-bytes',
  'max-row-bytes',
  'max-decode-steps',
  'max-scans',
  'max-render-bytes',
  'render-filter-stages',
  'predictor-row-bytes',
]);

/** The slots of a row converter's cache of two to four components for each processed byte building it is charged, for the cache it allocates and fills: 1,024 bytes for the 65,536 slots of the largest. */
export const ROW_CACHE_SLOTS_PER_BYTE = 64;

/** The processed bytes each row read from an image's or a mask's samples is charged before it is read, beside its samples, for the fixed work of a row. */
export const ROW_BYTES = 8;

const corner = ([a, b, c, d, e, f]: Matrix, x: number, y: number): Point => ({ x: a * x + c * y + e, y: b * x + d * y + f });

// Draws the grey placeholder over the pixels the image covers, at the paint's alpha.
const placeholder = (page: PageRender, { toDevice, alpha, ready }: ImagePaint): void => {
  ready();
  withImageCoverage(page, toDevice, part => {
    if (part !== undefined) {
      page.target.composite(part.band, part.coverage, [MIDDLE_GREY[0], MIDDLE_GREY[1], MIDDLE_GREY[2], alpha]);
    }
  });
};

type ImageWarning = 'image-not-drawn' | 'image-damaged' | 'image-over-limit';

// How a warning's detail begins after the image's name.
const VERDICTS = {
  'image-not-drawn': 'is not drawn',
  'image-damaged': 'is damaged',
  'image-over-limit': 'is not drawn',
  'image-color-ambiguous': 'has an ambiguous colour transform',
} as const satisfies Record<ImageWarning | 'image-color-ambiguous', string>;

// What the warning of an image that is drawn despite damage says of it, before the damage.
const DRAWN_WORDS = {
  partial: 'the rows after its damage are not drawn: ',
  coarse: 'the scans its data lacks are not drawn: ',
  passed: '',
} as const;

// What reading an image's data or its mask's came to where it failed: the placeholder, the rows read before damage (`partial`), every row of a JPEG read from the scans its data holds, short of some that would refine them (`coarse`), or every row read past other damage that a JPEG's decoder passed over (`passed`); `why` names the damage alone, and `mask` marks a failure of its mask's data, which its warning names.
type Failure =
  | {
      readonly kind: 'placeholder';
      readonly warning: ImageWarning;
      readonly why: string;
      readonly reason: RenderWarningReason | undefined;
      readonly mask?: boolean;
    }
  | { readonly kind: keyof typeof DRAWN_WORDS; readonly why: string; readonly reason: RenderWarningReason | undefined; readonly mask?: boolean };

// Whether a failure is a limit that bounds one image, which ends the reading of the image and its mask at once.
const endsAll = (failure: Failure): boolean => failure.kind === 'placeholder' && failure.warning === 'image-over-limit';

// A failure as it is reported beside the placeholder, which draws nothing that was read.
const asPlaceholder = (failure: Failure): Failure => (failure.kind === 'placeholder' ? failure : { ...failure, kind: 'placeholder', warning: 'image-damaged' });

// How one image's error changes what is drawn, or undefined when it does not: a limit that bounds one image gives the placeholder, damage the rows read before it or else the placeholder, a filter or feature that cannot be decoded the placeholder, and every other error, the image budget and the processed-bytes meter among them, propagates.
const outcomeOf = (error: unknown, rowsRead: number): Failure | undefined => {
  if (error instanceof ResourceLimitError) {
    return IMAGE_LIMITS.has(error.reason) || (error.reason === 'max-held-bytes' && isPaintRefusal(error))
      ? { kind: 'placeholder', warning: 'image-over-limit', why: error.message, reason: error.reason }
      : undefined;
  }
  if (error instanceof ParseError || error instanceof UnsupportedFeatureError || (error instanceof InvalidArgumentError && !isSourceRefusal(error))) {
    const reason = errorReason(error);
    if (rowsRead > 0) {
      return { kind: 'partial', why: error.message, reason };
    }
    return { kind: 'placeholder', warning: error instanceof UnsupportedFeatureError ? 'image-not-drawn' : 'image-damaged', why: error.message, reason };
  }
  return undefined;
};

// The damage that decoding the rows of a stream passed over so far, if any.
const passedOver = (source: Extract<SampleRows, { readonly kind: 'rows' }>): ReadonlyArray<Failure> => {
  const error = source.jpeg?.passed.error;
  if (error === undefined) {
    return [];
  }
  const { message, reason } = error;
  return [{ kind: reason === 'image-truncated' ? 'coarse' : 'passed', why: message, reason }];
};

// What a mask's data came to, its detail naming the mask.
const ofMask = (failure: Failure, mask: MaskPlan): Failure => ({ ...failure, why: `${maskWords(mask.image.kind)}: ${failure.why}`, mask: true });

// Opens a mask's stream as open does, or gives what an error opening it, such as a FlateDecode stream inflated whole, came to, its detail naming the mask.
const openMask = (page: PageRender, mask: MaskPlan, fromDevice: Matrix, eighthAllowed = true): SampleRows | Failure => {
  const { image } = mask;
  try {
    return open(page, image.stream, fromDevice, image.width, image.height, 1, image.bitsPerComponent, eighthAllowed);
  } catch (error: unknown) {
    const found = outcomeOf(error, 0);
    if (found === undefined) {
      throw error;
    }
    return ofMask(found, mask);
  }
};

/** How one image's warnings name it: their subject, and the words for the image in their detail. */
interface ImageNaming {
  readonly subject: string;
  readonly name: string;
}

// An image XObject is named by its reference; inline images and image XObjects with no object number by the content stream that holds them, one subject for each stream.
const naming = (page: PageRender, image: ImagePaint): ImageNaming => {
  const { paint, shape } = image;
  if (shape.kind === 'image' && shape.reference !== undefined) {
    return { subject: referenceSubject(shape.reference), name: `image ${namedReference(page.document, paint.resources, 'XObject', shape.reference)}` };
  }
  const stream = paintStream(page.document, paint);
  return {
    subject: `${shape.kind}:${stream.key}`,
    name: `${shape.kind === 'image' ? 'an image with no object number' : 'an inline image'} in ${stream.description}`,
  };
};

// The cells along one axis of `samples` samples: about one a device pixel, where `step` is the most the unit square coordinate changes from one device pixel to the next, and never more than the samples, so a reduced image keeps about one cell a device pixel and an enlarged one its samples.
const cellsFor = (samples: number, step: number): number => Math.min(samples, Math.max(1, Math.ceil(1 / step)));

// The cells of `cells` that sampling reads for coordinates from `from` to `to`: the cell before the first sample position and the one after the last, which bilinear sampling reads and which hold the cells the coordinates fall in too.
const windowSpan = (from: number, to: number, cells: number): Span => {
  const start = Math.min(cells - 1, Math.max(0, Math.floor(from * cells - 0.5)));
  const end = Math.max(start + 1, Math.min(cells, Math.floor(to * cells - 0.5) + 2));
  return { start, end };
};

// The grid of a stream of `width` by `height` samples over the unit square, and the window of its cells the pixel centres of `band` read.
// Cells per axis are taken from the inverse matrix, so that the window holds at most about two cells for each device pixel of the band at any rotation or skew.
const gridOf = (fromDevice: Matrix, band: Bounds, width: number, height: number): CellGrid => {
  const [ia, ib, ic, id] = fromDevice;
  const columns = cellsFor(width, Math.max(Math.abs(ia), Math.abs(ic)));
  const rows = cellsFor(height, Math.max(Math.abs(ib), Math.abs(id)));
  let low = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
  let high = [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY];
  for (const [x, y] of [
    [band.left, band.top],
    [band.right, band.top],
    [band.left, band.bottom],
    [band.right, band.bottom],
  ] as const) {
    const point = corner(fromDevice, x, y);
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) {
      throw new GeometryError(new RangeError('The image matrix must be finite and invertible.'));
    }
    low = [Math.min(low[0] ?? 0, point.x), Math.min(low[1] ?? 0, point.y)];
    high = [Math.max(high[0] ?? 0, point.x), Math.max(high[1] ?? 0, point.y)];
  }
  // Row 0 of an image is at the top of the unit square, v = 1 (ISO 32000-1:2008, 8.9.4).
  return {
    columns,
    rows,
    window: { columns: windowSpan(low[0] ?? 0, high[0] ?? 0, columns), rows: windowSpan(1 - (high[1] ?? 0), 1 - (low[1] ?? 0), rows) },
  };
};

const windowCells = ({ window }: CellGrid): number => (window.columns.end - window.columns.start) * (window.rows.end - window.rows.start);

// Whether the counts of box filtering on `grid` stay exact integers: a cell's weight is samples × cells × 255 along each axis.
const exact = (grid: CellGrid, width: number, height: number): boolean =>
  Number.isSafeInteger(width * grid.columns * height * grid.rows * 255) ||
  (Number.isSafeInteger(width * grid.columns * 255) && Number.isSafeInteger(height * grid.rows * 255));

/** How a plane is sampled along each axis: bilinearly between the cell centres, or from the one cell a pixel centre falls in. */
interface Smoothing {
  readonly columns: boolean;
  readonly rows: boolean;
}

/** The cells of the reduced window, rows top to bottom, and how they are sampled. A separate mask keeps one alpha byte per cell. */
interface Plane {
  readonly grid: CellGrid;
  readonly cells: Uint8Array;
  readonly smooth: Smoothing;
}

interface ColourPlane extends Plane {
  readonly nearest: boolean;
  // Only for one component sampled by nearest selection. Each row then stores its codes followed by its alpha bytes instead of RGBA.
  readonly expand: SampleRowConverter | undefined;
}

// How a plane of `width` by `height` samples on `grid` is sampled: an axis enlarged or drawn at its size, one cell a sample, is interpolated bilinearly only when the image asks for interpolation (ISO 32000-1:2008, 8.9.5.3, which disables it by default) and otherwise takes its nearest sample, the one whose cell the pixel centre falls in (10.6.4); an axis reduced onto fewer cells than samples takes the cell the pixel centre falls in, a box average, whether or not interpolation is asked for, so that a reduced image is not softened a second time.
const smoothingOf = (grid: CellGrid, width: number, height: number, interpolate: boolean): Smoothing => ({
  columns: interpolate && grid.columns >= width,
  rows: interpolate && grid.rows >= height,
});

/** How one axis of a plane meets the device grid: how much its coordinate changes for each device pixel along x and along y, and the device ends of the line across the unit square where the coordinate takes a value, a boundary between its cells. */
interface Axis {
  readonly gx: number;
  readonly gy: number;
  readonly ends: (at: number) => readonly [Point, Point];
}

/** Both axes of a plane. */
interface Axes {
  readonly columns: Axis;
  readonly rows: Axis;
}

// The axes of an image drawn through `toDevice`, whose inverse is `fromDevice`: u is the columns' coordinate and 1 − v the rows', row 0 being at the top of the unit square (ISO 32000-1:2008, 8.9.4). Each boundary's ends are computed as withImageCoverage computes the square's corners, so that the boundaries at 0 and 1 are the square's sides.
const axesOf = (toDevice: Matrix, [ia, ib, ic, id]: Matrix): Axes => ({
  columns: { gx: ia, gy: ic, ends: u => [corner(toDevice, u, 0), corner(toDevice, u, 1)] },
  rows: { gx: -ib, gy: -id, ends: r => [corner(toDevice, 0, 1 - r), corner(toDevice, 1, 1 - r)] },
});

// How many times the tolerance (gridTolerance), in device pixels measured along the axis, a pixel centre may lie from a boundary between cells and still be decided against the boundary placed as the square's sides are placed: moving an end of the boundary and its crossing with the centre's row onto pixel centres moves it by at most twice the tolerance.
const NEAR_BOUNDARY = 4;

// The cell [k / cells, (k + 1) / cells) the pixel centre (x, y) at `coordinate` falls in. A centre near a boundary is decided against the boundary placed as withImageCoverage places the square's sides (pastLine), so that a centre on it takes the cell on its device right, or below it where it runs along device x, as those sides give such a centre to the image to their right or below, and so that each sample keeps its own pixels whatever the image's orientation and however the arithmetic of the coordinate rounds.
const cellOf = (coordinate: number, cells: number, axis: Axis, x: number, y: number, tolerance: number): number => {
  const scaled = coordinate * cells;
  const boundary = gridLine(scaled, NEAR_BOUNDARY * tolerance * cells * (Math.abs(axis.gx) + Math.abs(axis.gy)));
  if (boundary === undefined) {
    return Math.floor(scaled);
  }
  const [p, q] = axis.ends(boundary / cells);
  return pastLine(p, q, { x, y }, axis.gx, axis.gy, tolerance) ? boundary : boundary - 1;
};

// The unit square coordinate of the pixel centre (x, y) as a position among a plane's window cells, clamped at the window's edges: between the cell centres, which lie at (k + 0.5) / cells, when `smooth`, and else the cell it falls in (cellOf).
const position = (coordinate: number, cells: number, span: Span, smooth: boolean, axis: Axis, x: number, y: number, tolerance: number): number =>
  Math.min(
    span.end - span.start - 1,
    Math.max(0, smooth ? coordinate * cells - 0.5 - span.start : cellOf(coordinate, cells, axis, x, y, tolerance) - span.start),
  );

// Writes into `out` from `at` the colour plane sampled at (u, v), the pixel centre (x, y), by its smoothing, its colours weighted by its alpha, and returns the alpha, from 0 to 255 as a real number.
const sampleColour = (plane: Plane, u: number, v: number, axes: Axes, x: number, y: number, tolerance: number, out: Uint8Array, at: number): number => {
  const { grid, cells, smooth } = plane;
  const { window } = grid;
  const columns = window.columns.end - window.columns.start;
  const gx = position(u, grid.columns, window.columns, smooth.columns, axes.columns, x, y, tolerance);
  const gy = position(1 - v, grid.rows, window.rows, smooth.rows, axes.rows, x, y, tolerance);
  const x0 = Math.floor(gx);
  const y0 = Math.floor(gy);
  const x1 = Math.min(x0 + 1, columns - 1);
  const y1 = Math.min(y0 + 1, window.rows.end - window.rows.start - 1);
  const fx = gx - x0;
  const fy = gy - y0;
  // The four cells around the position, each weighted by its share and its alpha, summed in this order.
  const o00 = (y0 * columns + x0) * 4;
  const o10 = (y0 * columns + x1) * 4;
  const o01 = (y1 * columns + x0) * 4;
  const o11 = (y1 * columns + x1) * 4;
  const w00 = (1 - fx) * (1 - fy) * (cells[o00 + 3] ?? 0);
  const w10 = fx * (1 - fy) * (cells[o10 + 3] ?? 0);
  const w01 = (1 - fx) * fy * (cells[o01 + 3] ?? 0);
  const w11 = fx * fy * (cells[o11 + 3] ?? 0);
  let alpha = 0;
  alpha += w00;
  alpha += w10;
  alpha += w01;
  alpha += w11;
  let red = 0;
  red += w00 * (cells[o00] ?? 0);
  red += w10 * (cells[o10] ?? 0);
  red += w01 * (cells[o01] ?? 0);
  red += w11 * (cells[o11] ?? 0);
  let green = 0;
  green += w00 * (cells[o00 + 1] ?? 0);
  green += w10 * (cells[o10 + 1] ?? 0);
  green += w01 * (cells[o01 + 1] ?? 0);
  green += w11 * (cells[o11 + 1] ?? 0);
  let blue = 0;
  blue += w00 * (cells[o00 + 2] ?? 0);
  blue += w10 * (cells[o10 + 2] ?? 0);
  blue += w01 * (cells[o01 + 2] ?? 0);
  blue += w11 * (cells[o11 + 2] ?? 0);
  if (alpha > 0) {
    out[at] = Math.floor(red / alpha + 0.5);
    out[at + 1] = Math.floor(green / alpha + 0.5);
    out[at + 2] = Math.floor(blue / alpha + 0.5);
  }
  return alpha;
};

// The alpha plane sampled at (u, v), the pixel centre (x, y), by its smoothing, from 0 to 255 as a real number.
const sampleAlpha = (plane: Plane, u: number, v: number, axes: Axes, x: number, y: number, tolerance: number): number => {
  const { grid, cells, smooth } = plane;
  const { window } = grid;
  const columns = window.columns.end - window.columns.start;
  const gx = position(u, grid.columns, window.columns, smooth.columns, axes.columns, x, y, tolerance);
  const gy = position(1 - v, grid.rows, window.rows, smooth.rows, axes.rows, x, y, tolerance);
  const x0 = Math.floor(gx);
  const y0 = Math.floor(gy);
  const x1 = Math.min(x0 + 1, columns - 1);
  const y1 = Math.min(y0 + 1, window.rows.end - window.rows.start - 1);
  const fx = gx - x0;
  const fy = gy - y0;
  const at = (column: number, row: number): number => cells[row * columns + column] ?? 0;
  return (1 - fx) * (1 - fy) * at(x0, y0) + fx * (1 - fy) * at(x1, y0) + (1 - fx) * fy * at(x0, y1) + fx * fy * at(x1, y1);
};

/**
 * Whether an image's own mask overrides the soft mask of the graphics state: only an SMask its plan honours, an entry ignored as written not counting (ISO 32000-1:2008, Table 89, SMask: "If present, this entry shall override the current soft mask in the graphics state"). A Mask stream and a colour key Mask are part of the image's shape (11.6.4.2), multiplied with the graphics state's soft mask, through which they, a stencil mask and an image with no mask are composited.
 */
export const ownMaskOverrides = (plan: Pick<ImagePlan, 'mask'>): boolean => plan.mask !== undefined && !plan.mask.stencil;

// Samples the planes at each pixel centre of the coverage band through the inverse of the image matrix and composites each row at the paint's alpha through the coverage, charging the band's pixels first as cells and PLANE_SAMPLE_BYTES for each plane at each of them, into `target`; a stencil mask's colour is `fill`.
const composite = (
  page: PageRender,
  target: CompositeTarget,
  part: PartCoverage,
  toDevice: Matrix,
  fromDevice: Matrix,
  alpha: number,
  colour: ColourPlane,
  mask: Plane | undefined,
  fill: Srgb | undefined,
): void => {
  const { band, coverage } = part;
  const width = band.right - band.left;
  const pixels = width * (band.bottom - band.top);
  page.charges.cells(pixels);
  page.charges.planeSamples(mask === undefined ? pixels : 2 * pixels);
  // Four bytes a pixel of a row of the band for its sampled colours, and four more for the column indices of nearest sampling.
  page.memory.withBytes(width * (colour.nearest ? 8 : 4), () => {
    const colours = allocate(Uint8Array, width * 4, "a row of an image's sampled colours");
    const [a, b, c, d, e, f] = fromDevice;
    const axes = axesOf(toDevice, fromDevice);
    const tolerance = gridTolerance(page);
    const { grid, cells } = colour;
    const columns = grid.window.columns.end - grid.window.columns.start;
    if (colour.nearest) {
      const indices = allocate(Uint32Array, width, "an image's sampled columns");
      for (let i = 0; i < width; i++) {
        const x = band.left + i + 0.5;
        indices[i] = position(a * x + e, grid.columns, grid.window.columns, false, axes.columns, x, band.top + 1.5, tolerance);
      }
      // Expand at most one row of codes at a time, within the four bytes per column reserved alongside the reducer.
      const { expand } = colour;
      const rgba = expand === undefined ? cells : allocate(Uint8Array, columns * 4, "a row of an image's colours");
      const source = new Uint32Array(rgba.buffer, rgba.byteOffset, rgba.length / 4);
      const sampled = new Uint32Array(colours.buffer, colours.byteOffset, colours.length / 4);
      let previous = -1;
      for (let y = band.top; y < band.bottom; y++) {
        const centreY = y + 0.5;
        const row = position(1 - (d * centreY + f), grid.rows, grid.window.rows, false, axes.rows, band.left + 0.5, centreY, tolerance);
        if (row !== previous) {
          let offset = row * columns;
          if (expand !== undefined) {
            const start = offset * 2;
            expand(cells.subarray(start, start + columns), rgba, columns);
            for (let i = 0; i < columns; i++) {
              rgba[i * 4 + 3] = cells[start + columns + i] ?? 0;
            }
            offset = 0;
          }
          // Copy all four bytes together, with the same byte order on both sides. Coverage is applied by the target.
          for (let i = 0; i < width; i++) {
            sampled[i] = source[offset + (indices[i] ?? 0)] ?? 0;
          }
          previous = row;
        }
        const start = (y - band.top) * width;
        target.compositeColours({ left: band.left, top: y, right: band.right, bottom: y + 1 }, coverage.subarray(start, start + width), colours, alpha);
      }
      return;
    }
    for (let y = band.top; y < band.bottom; y++) {
      const centreY = y + 0.5;
      const start = (y - band.top) * width;
      for (let x = band.left; x < band.right; x++) {
        const at = (x - band.left) * 4;
        if ((coverage[start + x - band.left] ?? 0) === 0) {
          colours[at + 3] = 0;
          continue;
        }
        const centreX = x + 0.5;
        const u = a * centreX + c * centreY + e;
        const v = b * centreX + d * centreY + f;
        let opacity = sampleColour(colour, u, v, axes, centreX, centreY, tolerance, colours, at);
        if (mask !== undefined) {
          opacity = (opacity * sampleAlpha(mask, u, v, axes, centreX, centreY, tolerance)) / 255;
        }
        if (fill !== undefined) {
          [colours[at], colours[at + 1], colours[at + 2]] = fill;
        }
        colours[at + 3] = Math.min(255, Math.floor(opacity + 0.5));
      }
      target.compositeColours({ left: band.left, top: y, right: band.right, bottom: y + 1 }, coverage.subarray(start, start + width), colours, alpha);
    }
  });
};

/** What reading the rows of a stream came to: the rows read, and the damage that stopped it, if any. */
interface ReadResult {
  readonly rows: number;
  readonly damage: Failure | undefined;
}

// Pulls the next row of a source, undefined when it has no more.
const next = (rows: Iterator<Uint8Array, unknown>): Uint8Array | undefined => {
  const step = rows.next();
  return step.done === true ? undefined : step.value;
};

// Takes a row and draws nothing of it, for a stream read on only to learn whether it is damaged.
const skip = (): void => undefined;

// Feeds rows from row `from`, the rows of the source read already, through `take` until `last`, the row after the last one the window reads, charging ROW_BYTES before each; damage or a limit that bounds one image ends the reading with what it read, any other error propagates.
const readRows = (
  page: PageRender,
  rows: Iterator<Uint8Array, unknown>,
  last: number,
  take: (row: Uint8Array, index: number) => void,
  from = 0,
): ReadResult => {
  let index = from;
  try {
    while (index < last) {
      page.charge(ROW_BYTES);
      const row = next(rows);
      if (row === undefined) {
        throw new ParseError(`the data ends at row ${String(index)}`, 0, 'image-truncated');
      }
      take(row, index);
      index++;
    }
  } catch (error: unknown) {
    const damage = outcomeOf(error, index);
    if (damage === undefined) {
      throw error;
    }
    return { rows: index, damage };
  }
  return { rows: index, damage: undefined };
};

// The cells a JPEG stream is reduced onto along each axis, by which openSampleRows picks the scale it is decoded at (jpegScaleOf); undefined for any other stream.
const jpegCellsOf = (stream: SampleStream, fromDevice: Matrix, width: number, height: number): ReducedCells | undefined => {
  if (!isJpeg(stream)) {
    return undefined;
  }
  const [ia, ib, ic, id] = fromDevice;
  return { columns: cellsFor(width, Math.max(Math.abs(ia), Math.abs(ic))), rows: cellsFor(height, Math.max(Math.abs(ib), Math.abs(id))) };
};

const open = (
  page: PageRender,
  stream: SampleStream,
  fromDevice: Matrix,
  width: number,
  height: number,
  channels: number,
  bits: number,
  eighthAllowed = true,
): SampleRows =>
  openSampleRows(page.document, stream, {
    width,
    height,
    channels,
    bits,
    maxCoefficientBytes: page.maxCoefficientBytes,
    predictorRows: page.predictorRows,
    cells: eighthAllowed ? jpegCellsOf(stream, fromDevice, width, height) : undefined,
    declared: rowBytes(width, channels, bits) * height,
    memory: page.memory,
  });

// The row converter of an image, built once: at 8 bits on codes, or at its own bits on the samples of one component drawn unreduced or of a space that reads indices. It charges each colour it converts before converting it, at CONVERSION_BYTES, beside what the resolver charges for a tint transform, its build at every build and each evaluation: the 2^n codes of one component as it is built, and each colour two or more components convert as rows are converted; and its cache of two to four components, sized to the cells it converts, one byte for every ROW_CACHE_SLOTS_PER_BYTE slots.
const makeConverter = (page: PageRender, plan: ImagePlan, space: ColourConverter, depth: number, cells: number): SampleRowConverter => {
  if (plan.channels === 1) {
    page.charge(2 ** depth * CONVERSION_BYTES);
  } else if (plan.channels <= 4) {
    page.charge(rowCacheSlots(cells) / ROW_CACHE_SLOTS_PER_BYTE);
  }
  const converter = space.rows(plan.decode, depth, cells);
  page.paints.drain();
  const charge = (): void => {
    page.charge(CONVERSION_BYTES);
  };
  return (samples, output, pixels) => {
    converter(samples, output, pixels, charge);
    page.paints.drain();
  };
};

// The bytes reading one stream onto a window `cells` wide holds beside its plane: its reducer, a row of the samples it reads as codes, sRGB and alpha, and the row being cut and the row yielded.
const readingBytes = (cells: number, channels: number, samples: number, packedRow: number): number =>
  BoxReducer.bytes(cells, channels) + samples * (channels + 8) + 2 * packedRow;

// Whether a soft mask's ColorSpace, resolved as `resolved`, has one component whose samples are values rather than indices into a lookup; a space that paints nothing, such as a Separation space whose colorant is None or a DeviceN space of one None colorant, has its components as every such space does (ISO 32000-1:2008, 8.6.6.4 and 8.6.6.5).
const oneComponent = (resolved: RenderSpace): boolean =>
  (resolved.kind === 'colour' || resolved.kind === 'none') && resolved.components === 1 && !resolved.readsIndices;

/**
 * Draws an image (ISO 32000-1:2008, 8.9), an inline image (8.9.7) or a stencil mask (8.9.6.2) through `toDevice`.
 * An image whose unit square meets no pixel of the buffer it is drawn into under the bounds of the clip, its box tested (imageBand) and then its sides (squareMeetsBand), draws nothing and nothing of it is read. Its dictionary is read through the call's ImageReads, once in a call for an image XObject, and its streams taken from the paint (describeImage).
 * In a soft mask's group the mapped image must overlap the part of those pixels inside the page box.
 * Its coverage is computed first, the pixels whose centres the unit square mapped by `toDevice` covers under the clip (withImageCoverage, ISO 32000-1:2008, 10.6.4), so that images that abut leave no seam and only the image's samples the coverage reaches are read: its rows are decoded as they are read where the filter allows (openSampleRows) and reduced as they arrive onto a grid of about one cell a device pixel (BoxReducer), its 8-bit codes averaged, weighted by alpha where a mask of its own size gives it, and the averages converted through its colour space with its Decode; an image that reads indices is converted through its lookup first and its sRGB averaged. Each device pixel centre then samples the cells through the inverse of `toDevice` (smoothingOf): along an axis drawn at its size or enlarged, the nearest sample, or bilinearly between the samples when the image's Interpolate is true (8.9.5.3); along a reduced axis, the cell it falls in. A mask is sampled by its image's Interpolate. The result is composited at the paint's alpha.
 * A stencil mask paints its fill colour where its decoded sample is 0, and nothing where the fill paints nothing. An SMask (11.6.5.3) gives alpha, a Matte being removed from the colours of an image of its size; a Mask stream is a stencil of its own size (8.9.6.3), and a Mask array a colour key on the raw samples (8.9.6.4); a mask of another size than its image is reduced onto a grid of its own.
 * What cannot be drawn is drawn as a grey placeholder, sRGB 128 128 128 over the same pixels at the paint's alpha, with one warning per image and cause: `image-not-drawn` for a filter or depth that cannot be decoded, `image-over-limit` for a limit that bounds one image, and `image-damaged` for data or a dictionary that is damaged, data damaged after some rows drawing those rows and leaving the rest undrawn, for damage a JPEG's rows pass over (decodeJpegRows), its rows all drawn, and for each entry ignored as written and for damage to its mask's data, which its detail names, each a cause of its own. Damage to the image's data and to its mask's are each reported: after the first damage to either of an image and a mask of its size read row by row together, the other is read on to the last row the window reads, its rows charged and not drawn, to find its own, and a mask of another size is read after the image's rows however they ended. A limit that bounds one image ends the reading at once, beside any damage found before it; an image whose stream cannot be opened draws the placeholder before its mask is opened, and a mask of its size that cannot be opened before the image's rows are read. An image that is not a stencil mask is not drawn in a d1 glyph procedure, with `image-damaged` (9.6.5, Table 113). The image budget, the processed-bytes meter and a limit met resolving the colour space end the page, and a matrix that is singular or not finite, or whose inverse is not finite for an image that meets the page, skips the paint with a GeometryError.
 */
export const drawImage = (page: PageRender, image: ImagePaint): void => {
  const { paint, shape, alpha, fill, toDevice } = image;
  const stencil = paint.kind === 'image-mask' || paint.kind === 'inline-image-mask';
  if (alpha === 0 || (stencil && fill === undefined)) {
    return;
  }
  if (singular(toDevice) || !toDevice.every(value => Number.isFinite(value))) {
    throw new GeometryError(new RangeError('The image matrix must be finite and invertible.'));
  }
  // An image whose square meets no pixel of the buffer under the clip's bounds draws nothing, and nothing of it is read, so that one too thin to have an extent in device space, whose inverse may overflow, raises no warning.
  const band = imageBand(page, toDevice);
  if (bandPixels(band) === 0 || !squareMeetsBand(toDevice, band, gridTolerance(page), page.target.partialPage)) {
    return;
  }
  const fromDevice = inverse(toDevice);
  if (fromDevice === undefined) {
    throw new GeometryError(new RangeError('The image matrix must be finite and invertible.'));
  }
  const named = naming(page, image);
  // An entry ignored as written, and damage to its mask's data, are each their own cause of `image-damaged`, keyed apart from the image's other warnings, so that one hides no other; the subject puts the cause first, so a subject cut to its first code points keeps it. The other kinds keep one subject for each image.
  const warn = (
    kind: keyof typeof VERDICTS,
    why: string,
    reason?: RenderWarningReason,
    entry?: IgnoredEntry | 'mask-data' | 'mask-space' | 'd1-glyph',
  ): void => {
    const subject = entry === undefined || kind !== 'image-damaged' ? named.subject : `${entry}\u0000${named.subject}`;
    page.warn(kind, subject, `${named.name} ${VERDICTS[kind]}: ${why}`, reason);
  };
  // ISO 32000-1:2008, 9.6.5, Table 113: a d1 glyph description "shall not include an image; however, an image mask is acceptable", so an image that is not a stencil mask, in a d1 glyph procedure or a form or glyph procedure it runs, is not drawn, as Ghostscript 10.05.1 and Poppler 25.03 draw nothing for it.
  if (!stencil && paint.context.colour === 'd1-glyph') {
    warn('image-damaged', 'a d1 glyph procedure may paint an image mask but no other image (9.6.5, Table 113)', undefined, 'd1-glyph');
    return;
  }
  const source =
    shape.kind === 'image'
      ? { dictionary: shape.image.dictionary, data: shape.image.data, produce: producerAt(page.document, shape.reference), key: shape.image }
      : { dictionary: shape.parameters, data: shape.image.data, produce: undefined, key: shape.image.data };
  const reading = page.images.read(
    shape.kind === 'image' ? shape.reference : undefined,
    source.dictionary,
    source.data,
    stencil,
    shape.kind === 'inline-image',
  );
  if (reading.kind !== 'entries') {
    if (reading.kind === 'undecodable') {
      warn('image-not-drawn', `its ${reading.filter} filter is not decoded`);
    } else {
      warn(reading.warning, reading.why, reading.reason);
    }
    placeholder(page, image);
    return;
  }
  let description: ImageDescription;
  try {
    description = describeImage(page.document, reading, source);
  } catch (error: unknown) {
    if (!(error instanceof ParseError)) {
      throw error;
    }
    warn('image-damaged', error.message, error.reason);
    placeholder(page, image);
    return;
  }
  // The colour space is resolved outside the image's own limits: a limit met reading it, such as a profile past maxDecodedBytes, ends the page as it does for any paint.
  let space: ColourConverter | undefined;
  if (!stencil) {
    const resolved = page.paints.spaceOf(paint, 0);
    if (resolved === undefined) {
      warn('image-damaged', 'it has no colour space');
      placeholder(page, image);
      return;
    }
    // A space that cannot be read is warned of by the resolver; a None Separation paints nothing (8.6.6.4), nor does a space whose colorants are left out or a Pattern space, which no image may use.
    if (resolved.kind !== 'colour') {
      return;
    }
    space = resolved;
  }
  // ISO 32000-1:2008, 11.6.5.3, Table 145: a soft mask's ColorSpace shall be DeviceGray. Another space of one component is read as grey, its codes through the mask's own Decode and never converted, with a warning; any other gives no alpha to take, so the image draws the placeholder.
  // The entries ignored as written are warned of before either placeholder.
  const maskSpace = description.mask?.kind === 'soft-mask' ? description.mask.space : undefined;
  const maskGrey = maskSpace === undefined || oneComponent(page.paints.givenSpaceOf(paint, maskSpace));
  if (maskSpace !== undefined && maskGrey) {
    warn('image-damaged', "its soft mask's ColorSpace is not DeviceGray, so its samples are read as grey (11.6.5.3)", undefined, 'mask-space');
  }
  const plan = planOf(description, space, (why, entry) => {
    warn('image-damaged', why, undefined, entry);
  });
  if (!maskGrey) {
    warn('image-damaged', "its soft mask's ColorSpace is not DeviceGray or another space of one colour component (11.6.5.3)", 'image-invalid');
    placeholder(page, image);
    return;
  }
  if ('warning' in plan) {
    warn(plan.warning, plan.why);
    placeholder(page, image);
    return;
  }
  image.ready();
  const report = (failure: Failure): void => {
    const entry = failure.mask === true ? 'mask-data' : undefined;
    if (failure.kind === 'placeholder') {
      warn(failure.warning, failure.why, failure.reason, entry);
    } else {
      warn('image-damaged', `${DRAWN_WORDS[failure.kind]}${failure.why}`, failure.reason, entry);
    }
  };
  const ambiguous = (): void => {
    warn(
      'image-color-ambiguous',
      'its components are labelled R, G and B with no Adobe or JFIF segment or ColorTransform, so they are read as YCbCr (7.4.8, Table 13), where libjpeg reads RGB',
    );
  };
  withImageCoverage(page, toDevice, part => {
    if (part === undefined) {
      return;
    }
    let drawn: boolean;
    try {
      drawn = drawCovered(page, image, fromDevice, plan, part, report, ambiguous);
    } catch (error: unknown) {
      const found = outcomeOf(error, 0);
      if (found === undefined) {
        throw error;
      }
      report(asPlaceholder(found));
      drawn = false;
    }
    if (!drawn) {
      page.target.composite(part.band, part.coverage, [MIDDLE_GREY[0], MIDDLE_GREY[1], MIDDLE_GREY[2], alpha]);
    }
  });
};

// Decodes, reduces and composites one image whose coverage is `part`, reserving every buffer it makes while it draws, and gives `report` each failure of its own data and of its mask's, in the order they are found, the placeholder's form of each where the image is not drawn, and calls `ambiguous` for an image drawn under an assumed colour transform; returns whether it was drawn, or else the caller composites the placeholder through the coverage.
const drawCovered = (
  page: PageRender,
  image: ImagePaint,
  fromDevice: Matrix,
  plan: ImagePlan,
  part: PartCoverage,
  report: (failure: Failure) => void,
  ambiguous: () => void,
): boolean => {
  const refuse = (failure: Failure): false => {
    report(failure);
    return false;
  };
  const { description, space, channels, mask } = plan;
  // A Matte is removed only beside a mask read row by row with the image (11.6.5.3), so an image whose soft mask of its size has one is not decoded at an eighth of its size, which would part their rows.
  const matted = mask?.matte !== undefined && mask.image.width === description.width && mask.image.height === description.height;
  // A colour key is compared with the raw samples (8.9.6.4) and an index selects its colour alone (8.6.6.3), so neither takes the mean of a block, which an eighth of the size gives.
  const eighthAllowed = !matted && plan.colourKey === undefined && space?.readsIndices !== true;
  const source = open(page, description.stream, fromDevice, description.width, description.height, channels, description.bitsPerComponent, eighthAllowed);
  if (source.kind === 'undecodable') {
    return refuse({ kind: 'placeholder', warning: 'image-not-drawn', why: `its ${source.filter} filter is not decoded`, reason: undefined });
  }
  let maskSource: Extract<SampleRows, { readonly kind: 'rows' }> | undefined;
  try {
    const grid = gridOf(fromDevice, part.band, source.width, source.height);
    if (!exact(grid, source.width, source.height)) {
      return refuse({
        kind: 'placeholder',
        warning: 'image-over-limit',
        why: `its ${String(source.width)} by ${String(source.height)} samples on a grid of ${String(grid.columns)} by ${String(grid.rows)} cells pass the weights box filtering counts exactly`,
        reason: 'render-image-weights',
      });
    }
    // A mask of the image's size is read row by row with it, so that its alpha weights the colours averaged and its Matte can be removed; a mask of another size, or one a JPEG's eighth scale gives another size, is reduced onto its own grid afterwards. A mask of the image's size that cannot be opened draws the placeholder before any row of the image is read.
    if (mask !== undefined && mask.image.width === description.width && mask.image.height === description.height) {
      const opened = openMask(page, mask, fromDevice, !matted);
      if (opened.kind !== 'rows' && opened.kind !== 'undecodable') {
        return refuse(asPlaceholder(opened));
      }
      if (opened.kind === 'undecodable') {
        return refuse({
          kind: 'placeholder',
          warning: 'image-not-drawn',
          why: `${maskWords(mask.image.kind)}'s ${opened.filter} filter is not decoded`,
          reason: undefined,
        });
      }
      // A mask whose rows part from the image's is reduced onto its own grid afterwards, read from this opening, so that its data is read and charged once. Until then it is held as the lock-step mask is held while the image is read, and has read no row. A JPEG mask opened at full scale for its Matte, which rows that part cannot remove, is closed instead and opened again below, its frame read a second time and charged again, where it may be decoded at an eighth of its size.
      maskSource = matted && isJpeg(mask.image.stream) && (opened.width !== source.width || opened.height !== source.height) ? undefined : opened;
      if (maskSource === undefined) {
        opened.rows.return?.(undefined);
      }
    }
    const lockStep = maskSource !== undefined && maskSource.width === source.width && maskSource.height === source.height ? maskSource : undefined;
    // A mask reduced onto its own grid is read after the image's rows, but a JPEG mask is opened here, which reads its headers alone, since its rows are its frame's, whatever its dictionary says.
    let separate: SampleRows | Failure | undefined = maskSource;
    if (separate === undefined && mask !== undefined && isJpeg(mask.image.stream)) {
      separate = openMask(page, mask, fromDevice);
      maskSource = separate.kind === 'rows' ? separate : undefined;
    }
    const maskSize = maskSource ?? { width: mask?.image.width ?? 0, height: mask?.image.height ?? 0, bits: mask?.image.bitsPerComponent ?? 0 };
    const maskGrid = mask === undefined || lockStep !== undefined ? undefined : gridOf(fromDevice, part.band, maskSize.width, maskSize.height);
    if (maskGrid !== undefined && mask !== undefined && !exact(maskGrid, maskSize.width, maskSize.height)) {
      return refuse({
        kind: 'placeholder',
        warning: 'image-over-limit',
        why: `${maskWords(mask.image.kind)}'s samples pass the weights box filtering counts exactly`,
        reason: 'render-image-weights',
      });
    }
    const { window } = grid;
    const cells = window.columns.end - window.columns.start;
    const indices = space?.readsIndices === true;
    const reduced = grid.columns < source.width || grid.rows < source.height;
    const matte =
      mask?.matte !== undefined && lockStep !== undefined && !indices && space !== undefined
        ? matteCodes(mask.matte, plan.decode ?? space.ranges, channels)
        : undefined;
    // One component of 1, 2 or 4 bits drawn at its size or enlarged converts its 2^n codes rather than 256, its cells being its samples.
    const ownBits = space !== undefined && !indices && channels === 1 && source.bits < 8 && !reduced && matte === undefined;
    const reducerChannels = space === undefined ? 1 : indices ? 3 : channels;
    // The samples the window's columns overlap, as BoxReducer reads them.
    const samples = Math.ceil((window.columns.end * source.width) / grid.columns) - Math.floor((window.columns.start * source.width) / grid.columns);
    const packedRow = rowBytes(source.width, source.channels, source.bits);
    const cacheBytes = space !== undefined && channels >= 2 && channels <= 4 ? rowCacheSlots(windowCells(grid)) * 8 : 0;
    let reserved = windowCells(grid) * 4 + readingBytes(cells, reducerChannels, samples, packedRow) + cacheBytes + cells * 4;
    if (lockStep !== undefined) {
      reserved += samples + 2 * rowBytes(lockStep.width, 1, lockStep.bits);
    }
    if (maskGrid !== undefined && mask !== undefined) {
      const maskCells = maskGrid.window.columns.end - maskGrid.window.columns.start;
      reserved += windowCells(maskGrid) + readingBytes(maskCells, 1, maskSize.width, rowBytes(maskSize.width, 1, maskSize.bits));
    }
    // Buffers whose bytes pass 2^53 pass any reservation, and are refused as one that does not fit.
    if (!Number.isSafeInteger(reserved)) {
      throw new ResourceLimitError('max-render-bytes', 'The live render buffers exceed the render byte limit.');
    }
    page.memory.reserve(reserved);
    try {
      const smooth = smoothingOf(grid, description.width, description.height, description.interpolate);
      const { band } = part;
      // For axis-aligned nearest sampling, each column is the same on every covered row and each row is the same across all columns.
      // An interior row keeps the centre between the two ends of each vertical boundary even after snapping them to pixel centres (pastLine).
      const nearest =
        fromDevice[1] === 0 &&
        fromDevice[2] === 0 &&
        image.toDevice[1] === 0 &&
        image.toDevice[2] === 0 &&
        !smooth.columns &&
        !smooth.rows &&
        maskGrid === undefined &&
        space !== undefined &&
        band.bottom - band.top >= 3;
      // One component converts every possible code when the converter is built. Only its table lookup can wait until sampling.
      const compact = nearest && channels === 1 && !indices;
      const data = allocate(Uint8Array, windowCells(grid) * (compact ? 2 : 4), "an image's cells");
      const converter = space === undefined ? undefined : makeConverter(page, plan, space, indices || ownBits ? source.bits : 8, windowCells(grid));
      const colourPlane: ColourPlane = { grid, cells: data, smooth, nearest, expand: compact ? converter : undefined };
      const failures = [
        ...readColour(page, plan, source, lockStep, colourPlane, { indices, converter, ownBits, matte, reducerChannels }),
        ...passedOver(source),
      ];
      if (lockStep !== undefined && mask !== undefined) {
        failures.push(...passedOver(lockStep).map(failure => ofMask(failure, mask)));
      }
      source.rows.return?.(undefined);
      lockStep?.rows.return?.(undefined);
      // A mask of another size is read after the image's rows, unless a limit that bounds one image ended them; where the image's damage already gives the placeholder, its rows are read only to learn whether it is damaged too.
      let maskPlane: Plane | undefined;
      if (maskGrid !== undefined && mask !== undefined && !failures.some(endsAll)) {
        maskPlane = {
          grid: maskGrid,
          cells: allocate(Uint8Array, windowCells(maskGrid), "an image mask's cells"),
          smooth: smoothingOf(maskGrid, mask.image.width, mask.image.height, description.interpolate),
        };
        failures.push(...readMask(page, fromDevice, mask, maskPlane, separate, !failures.some(failure => failure.kind === 'placeholder')));
      }
      if (failures.some(failure => failure.kind === 'placeholder')) {
        for (const failure of failures) {
          report(asPlaceholder(failure));
        }
        return false;
      }
      const target = ownMaskOverrides(plan) ? page.unmasked : page.target;
      composite(page, target, part, image.toDevice, fromDevice, image.alpha, colourPlane, maskPlane, space === undefined ? image.fill : undefined);
      for (const failure of failures) {
        report(failure);
      }
      if (source.jpeg?.ambiguousTransform === true) {
        ambiguous();
      }
      return true;
    } finally {
      page.memory.release(reserved);
    }
  } finally {
    source.rows.return?.(undefined);
    maskSource?.rows.return?.(undefined);
  }
};

/** How the samples of one image become cells. */
interface ColourReading {
  readonly indices: boolean;
  readonly converter: SampleRowConverter | undefined;
  readonly ownBits: boolean;
  readonly matte: ReadonlyArray<number> | undefined;
  readonly reducerChannels: number;
}

// A row already in bytes can be read in place until the decoder advances. Only a cropped row needs a view.
const byteWindow = (row: Uint8Array, columns: Span, channels: number): Uint8Array =>
  columns.start === 0 && columns.end * channels === row.length ? row : row.subarray(columns.start * channels, columns.end * channels);

// An 8-bit soft mask with the default Decode already holds the alpha bytes (ISO 32000-1:2008, 8.9.5.2 and 11.6.5.3).
const maskReader = (columns: Span, bits: number, mask: MaskPlan, what: string): ((row: Uint8Array) => Uint8Array) => {
  if (bits === 8 && !mask.stencil && mask.decode[0] === 0 && mask.decode[1] === 1) {
    return row => byteWindow(row, columns, 1);
  }
  const alpha = allocate(Uint8Array, columns.end - columns.start, what);
  return row => {
    alphaRow(row, columns, bits, mask.decode, mask.stencil, alpha);
    return alpha;
  };
};

// Reads the image's rows into its colour plane, with a mask of its size read row by row beside them, each image row before the mask's: each row unpacked to codes or indices, masked by its colour key or its mask's alpha, its Matte removed, and an image that reads indices converted to sRGB, then reduced. Each finished row converts to sRGB unless saved for a later table lookup. Charges each row's samples as cells before reducing them.
// Returns the failures that ended the reading, in the order they were found: after damage to the image's data or the mask's, the other stream is read on to the same last row, each row charged as readRows charges it and none drawn, only to learn whether it is damaged too; a limit that bounds one image ends both at once.
const readColour = (
  page: PageRender,
  plan: ImagePlan,
  source: Extract<SampleRows, { readonly kind: 'rows' }>,
  lockStep: Extract<SampleRows, { readonly kind: 'rows' }> | undefined,
  plane: ColourPlane,
  reading: ColourReading,
): ReadonlyArray<Failure> => {
  const { space, channels, mask } = plan;
  const { indices, converter, ownBits, matte, reducerChannels } = reading;
  const { grid, cells } = plane;
  const { window } = grid;
  const width = window.columns.end - window.columns.start;
  const reducer = new BoxReducer(source.width, source.height, grid, reducerChannels, (row, codes, alpha) => {
    if (plane.expand !== undefined) {
      const start = (row - window.rows.start) * width * 2;
      cells.set(codes, start);
      cells.set(alpha, start + width);
      return;
    }
    const offset = (row - window.rows.start) * width * 4;
    const out = cells.subarray(offset, offset + width * 4);
    if (converter !== undefined && !indices) {
      converter(codes, out, width);
    } else if (indices) {
      for (let cell = 0; cell < width; cell++) {
        out[cell * 4] = codes[cell * 3] ?? 0;
        out[cell * 4 + 1] = codes[cell * 3 + 1] ?? 0;
        out[cell * 4 + 2] = codes[cell * 3 + 2] ?? 0;
      }
    }
    for (let cell = 0; cell < width; cell++) {
      out[cell * 4 + 3] = alpha[cell] ?? 0;
    }
  });
  const { columns } = reducer;
  const samples = columns.end - columns.start;
  // Removing a Matte changes the codes, so keep a private row for that even at eight bits.
  const unpacked =
    source.bits === 8 && matte === undefined && space !== undefined ? undefined : allocate(Uint8Array, samples * channels, "a row of an image's codes");
  const srgb = indices ? allocate(Uint8Array, samples * 4, "a row of an image's colours") : undefined;
  const packed = indices ? allocate(Uint8Array, samples * 3, "a row of an image's packed colours") : undefined;
  const readAlpha =
    mask !== undefined && lockStep !== undefined && space !== undefined ? maskReader(columns, lockStep.bits, mask, "a row of an image's alpha") : undefined;
  const ownAlpha = plan.colourKey !== undefined || space === undefined ? allocate(Uint8Array, samples, "a row of an image's alpha") : undefined;
  const mode = indices || ownBits ? 'indices' : 'codes';
  // Whether the error that ended the reading came from the mask's rows, read in step with the image's, and how many of the mask's rows were read.
  const failed = { mask: false, maskRows: 0 };
  const last = reducer.rows.end;
  const read = readRows(page, source.rows, last, (row, index) => {
    let maskRow: Uint8Array | undefined;
    if (lockStep !== undefined) {
      failed.mask = true;
      maskRow = next(lockStep.rows);
      if (maskRow === undefined) {
        throw new ParseError(`the data ends at row ${String(index)}`, 0, 'image-truncated');
      }
      failed.mask = false;
      failed.maskRows = index + 1;
    }
    if (index < reducer.rows.start) {
      return;
    }
    page.charges.cells(samples * channels);
    const codes = unpacked ?? byteWindow(row, columns, channels);
    const alpha = maskRow !== undefined && readAlpha !== undefined ? readAlpha(maskRow) : ownAlpha;
    if (space === undefined && alpha !== undefined) {
      alphaRow(row, columns, 1, plan.stencilDecode, true, alpha);
      reducer.add(index, codes, alpha);
      return;
    }
    if (unpacked !== undefined) {
      unpackRow(row, columns, channels, source.bits, mode, unpacked);
    }
    if (plan.colourKey !== undefined && alpha !== undefined) {
      colourKeyRow(row, columns, channels, source.bits, plan.colourKey, alpha);
    }
    if (matte !== undefined && alpha !== undefined) {
      unblendRow(codes, alpha, channels, matte);
    }
    if (srgb !== undefined && packed !== undefined && converter !== undefined) {
      converter(codes, srgb, samples);
      for (let sample = 0; sample < samples; sample++) {
        packed[sample * 3] = srgb[sample * 4] ?? 0;
        packed[sample * 3 + 1] = srgb[sample * 4 + 1] ?? 0;
        packed[sample * 3 + 2] = srgb[sample * 4 + 2] ?? 0;
      }
      reducer.add(index, packed, alpha);
      return;
    }
    reducer.add(index, codes, alpha);
  });
  if (read.rows > 0) {
    reducer.finish();
  }
  if (read.damage === undefined) {
    return [];
  }
  if (lockStep === undefined || mask === undefined) {
    return [read.damage];
  }
  const first = failed.mask ? ofMask(read.damage, mask) : read.damage;
  if (endsAll(first)) {
    return [first];
  }
  // The image's row at which the mask failed was read already; the mask has read its rows up to the image's damage.
  const other = failed.mask ? readRows(page, source.rows, last, skip, read.rows + 1).damage : readRows(page, lockStep.rows, last, skip, failed.maskRows).damage;
  if (other === undefined) {
    return [first];
  }
  return [first, failed.mask ? other : ofMask(other, mask)];
};

// Reduces a mask of another size than its image's rows onto its own grid, from `opened` when the mask was opened already, else opening it, or only reads its rows, charged as readRows charges them, to learn whether it is damaged when `draw` is false, the image's own damage having given the placeholder; returns the placeholder when its filter cannot be decoded, a limit that bounds one image stops it or damage stops it before its first row, else the damage that stopped it after some rows, if any, and the damage its rows passed over, each naming the mask.
const readMask = (
  page: PageRender,
  fromDevice: Matrix,
  mask: MaskPlan,
  plane: Plane,
  opened: SampleRows | Failure | undefined,
  draw: boolean,
): ReadonlyArray<Failure> => {
  // A mask of another size than its image that is not a JPEG is opened here.
  const source = opened ?? openMask(page, mask, fromDevice);
  if (source.kind === 'undecodable') {
    return [
      {
        kind: 'placeholder',
        warning: 'image-not-drawn',
        why: `${maskWords(mask.image.kind)}'s ${source.filter} filter is not decoded`,
        reason: undefined,
      },
    ];
  }
  if (source.kind !== 'rows') {
    return [asPlaceholder(source)];
  }
  try {
    const { grid, cells } = plane;
    const width = grid.window.columns.end - grid.window.columns.start;
    const reducer = new BoxReducer(source.width, source.height, grid, 1, (row, _codes, alpha) => {
      cells.set(alpha, (row - grid.window.rows.start) * width);
    });
    const samples = reducer.columns.end - reducer.columns.start;
    const zeros = allocate(Uint8Array, samples, "a row of an image mask's codes");
    const readAlpha = maskReader(reducer.columns, source.bits, mask, "a row of an image mask's alpha");
    const read = readRows(page, source.rows, reducer.rows.end, (row, index) => {
      if (!draw || index < reducer.rows.start) {
        return;
      }
      page.charges.cells(samples);
      reducer.add(index, zeros, readAlpha(row));
    });
    // A mask none of whose rows is read gives no alpha anywhere, so nothing of the image could be drawn: the placeholder is drawn, as for an image whose own data is damaged before its first row and as for a mask of its size read row by row with it.
    const damage = read.damage === undefined ? undefined : ofMask(read.damage, mask);
    if (draw && damage?.kind !== 'placeholder') {
      reducer.finish();
    }
    return [...(damage === undefined ? [] : [damage]), ...passedOver(source).map(failure => ofMask(failure, mask))];
  } finally {
    source.rows.return?.(undefined);
  }
};
