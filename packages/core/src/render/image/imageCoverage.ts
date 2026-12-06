import type { Matrix } from '../../content/matrix.ts';
import type { PageRender, PartCoverage } from '../page/pageRender.ts';
import type { Bounds, Point } from '../path.ts';

import { clipCoverage } from '../clip.ts';
import { GeometryError } from '../page/pageRender.ts';
import { bandPixels, intersectBounds, pixelBounds } from '../path.ts';

/** The pixels of one device row whose centres an image covers: columns `first` up to, not including, `end`. */
export interface CoveredColumns {
  readonly first: number;
  readonly end: number;
}

/** How far a position may lie from a line of the device grid, or from a boundary between an image's cells, and still count as on it, in device pixels for each device pixel of the target's larger side and never less than this: an edge or a pixel centre that lies on such a line is computed some units in the last place to either side of it, by arithmetic that differs between two images that share an edge and between an image's coverage and its sampling. */
export const GRID_TOLERANCE = 1e-9;

/** The one tolerance, in device pixels, by which every position on the page is decided to lie on a grid line: GRID_TOLERANCE times the target's larger side, so that the decision is the same at both edges of an image and at every cell boundary between them. */
export const gridTolerance = (page: PageRender): number => GRID_TOLERANCE * Math.max(1, page.target.width, page.target.height);

/** The integer nearest `value` when `value` lies within `tolerance` of it, else undefined. An image's coverage and its sampling both decide whether a position lies on a line through it, each with the page's one tolerance in device pixels (gridTolerance), so that the two put a pixel centre on the same side of the image's edge. */
export const gridLine = (value: number, tolerance: number): number | undefined => {
  const line = Math.round(value);
  return Math.abs(value - line) <= tolerance ? line + 0 : undefined;
};

// A device coordinate within `tolerance` of a pixel centre, k + 0.5, moved onto it, else the coordinate itself.
const onCentre = (coordinate: number, tolerance: number): number => {
  const line = gridLine(coordinate - 0.5, tolerance);
  return line === undefined ? coordinate : line + 0.5;
};

// The corners of the unit square through `toDevice`, in order round the square, each y coordinate within `tolerance` of a pixel centre moved onto it and each coordinate then halved so that the difference of two of them never overflows; halving is exact, so an edge two images share on a row's centre line gives both the same halves, whatever arithmetic reached it.
const halfCorners = ([a, b, c, d, e, f]: Matrix, tolerance: number): ReadonlyArray<Point> =>
  [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1],
  ].map(([u = 0, v = 0]) => ({ x: (a * u + c * v + e) * 0.5, y: onCentre(b * u + d * v + f, tolerance) * 0.5 }));

/**
 * The columns of device row `row` whose pixel centres lie within the unit square mapped by `toDevice` (ISO 32000-1:2008, 10.6.4: "only those pixels whose centres lie within the region shall be painted"), or undefined when the row's centre line misses it.
 * A centre on the region's boundary belongs to the side the device grid puts after it: one on a left or top edge is inside, one on a right or bottom edge outside, device y growing downwards. The rule is decided in device space, whatever the orientation of the image, so two images that share an edge share each centre on it between them, the one to the right or below taking it, even when one of them is mirrored.
 * Each edge crosses the centre line from its upper end, so that the crossing an edge gives is the same whichever image's square it bounds, and a crossing or a corner within `tolerance` device pixels of a pixel centre (gridTolerance) is moved onto it, so that the same holds when the two squares reach the edge through different arithmetic.
 */
export const coveredColumns = (toDevice: Matrix, row: number, tolerance: number): CoveredColumns | undefined => {
  const corners = halfCorners(toDevice, tolerance);
  const centre = (row + 0.5) * 0.5;
  let from = Number.POSITIVE_INFINITY;
  let to = Number.NEGATIVE_INFINITY;
  for (let index = 0; index < 4; index++) {
    const p = corners[index];
    const q = corners[(index + 1) % 4];
    if (p === undefined || q === undefined || p.y === q.y) {
      continue;
    }
    const [upper, lower] = p.y < q.y ? [p, q] : [q, p];
    // A centre line through the upper end of an edge crosses it, and one through the lower end does not, so each vertex is crossed once.
    if (upper.y <= centre && centre < lower.y) {
      const x = onCentre(2 * (upper.x + ((centre - upper.y) / (lower.y - upper.y)) * (lower.x - upper.x)), tolerance);
      from = Math.min(from, x);
      to = Math.max(to, x);
    }
  }
  if (!(from < to)) {
    return undefined;
  }
  // Column k's centre is k + 0.5, so the columns with from ≤ k + 0.5 < to are those from ⌈from − 0.5⌉ up to, not including, ⌈to − 0.5⌉; adding 0 turns the −0 that ⌈−0.5⌉ gives into 0.
  return { first: Math.ceil(from - 0.5) + 0, end: Math.ceil(to - 0.5) + 0 };
};

const clamp = (value: number, size: number): number => Math.min(size, Math.max(0, value));

/**
 * The pixels an image whose unit square `toDevice` maps may cover under the clip of the paint being drawn: the pixel box of the square's corners within the clip's rectangle, its mask's bounds and the target, empty when the image lies wholly off the page or under an empty clip. It charges and reserves nothing. A corner of the square that is not finite throws GeometryError.
 */
export const imageBand = (page: PageRender, toDevice: Matrix): Bounds => {
  const [a, b, c, d, e, f] = toDevice;
  const xs = [e, a + e, a + c + e, c + e];
  const ys = [f, b + f, b + d + f, d + f];
  if (![...xs, ...ys].every(value => Number.isFinite(value))) {
    throw new GeometryError(new RangeError('The image matrix must be finite and invertible.'));
  }
  const { clip, target } = page;
  // The square's box is clamped to the target before it is rounded to pixels, so that a corner far off the page, past 2^53 pixels, gives an empty band rather than bounds that are not safe integers; clamping to integers changes nothing the target keeps.
  let band = intersectBounds(
    pixelBounds({
      left: clamp(Math.min(...xs), target.width),
      top: clamp(Math.min(...ys), target.height),
      right: clamp(Math.max(...xs), target.width),
      bottom: clamp(Math.max(...ys), target.height),
    }),
    pixelBounds(clip.rect),
  );
  if (clip.mask !== undefined) {
    band = intersectBounds(band, clip.mask.bounds);
  }
  return intersectBounds(band, { left: 0, top: 0, right: target.width, bottom: target.height });
};

/**
 * Calls `use` with the coverage of an image whose unit square `toDevice` maps, under the clip of the paint being drawn, or with undefined when it covers no pixel: 255 for each pixel of its band (imageBand) whose centre the square covers (coveredColumns) and 0 for every other, with no averaging over the pixel's area (ISO 32000-1:2008, 10.6.4), then multiplied by the clip's rectangle's area in each pixel and by its mask, so the clip's edges stay anti-aliased while images that abut leave no seam between them.
 * It charges the band's cells twice before computing it, once for the centres tested and once for the clip multiplied in, and reserves its buffer, one byte a band pixel, with the memory until `use` returns, a throw included. A corner of the square that is not finite throws GeometryError.
 */
export const withImageCoverage = <T>(page: PageRender, toDevice: Matrix, use: (part: PartCoverage | undefined) => T): T => {
  const band = imageBand(page, toDevice);
  const pixels = bandPixels(band);
  if (pixels === 0) {
    return use(undefined);
  }
  page.charges.cells(2 * pixels);
  return page.memory.withBytes(pixels, () => {
    const coverage = new Uint8Array(pixels);
    const width = band.right - band.left;
    const tolerance = gridTolerance(page);
    let covered = false;
    for (let y = band.top; y < band.bottom; y++) {
      const columns = coveredColumns(toDevice, y, tolerance);
      if (columns === undefined) {
        continue;
      }
      const first = Math.max(band.left, columns.first);
      const end = Math.min(band.right, columns.end);
      if (first < end) {
        const row = (y - band.top) * width - band.left;
        coverage.fill(255, row + first, row + end);
        covered = true;
      }
    }
    if (!covered) {
      return use(undefined);
    }
    clipCoverage(page.clip, band, coverage, 'unclipped');
    return use({ band, coverage });
  });
};
