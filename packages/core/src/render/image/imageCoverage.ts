import type { Matrix } from '../../content/matrix.ts';
import type { CompositeTarget, PageRender, PartCoverage } from '../page/pageRender.ts';
import type { Bounds, Point } from '../path.ts';

import { allocate } from '../../error/allocation.ts';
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
 * Returns a function giving the columns of each device row whose pixel centres lie within the unit square mapped by `toDevice` (ISO 32000-1:2008, 10.6.4: "only those pixels whose centres lie within the region shall be painted"), or undefined when the row's centre line misses it.
 * A centre on the region's boundary belongs to the side the device grid puts after it: one on a left or top edge is inside, one on a right or bottom edge outside, device y growing downwards. The rule is decided in device space, whatever the orientation of the image, so two images that share an edge share each centre on it between them, the one to the right or below taking it, even when one of them is mirrored.
 * Each edge crosses the centre line from its upper end, so that the crossing an edge gives is the same whichever image's square it bounds, and a crossing or a corner within `tolerance` device pixels of a pixel centre (gridTolerance) is moved onto it, so that the same holds when the two squares reach the edge through different arithmetic.
 */
export const coveredColumns = (toDevice: Matrix, tolerance: number): ((row: number) => CoveredColumns | undefined) => {
  const corners = halfCorners(toDevice, tolerance);
  // Every row crosses the same edges. Order each once from the upper end, ignoring horizontal edges.
  const edges: Array<{ upper: Point; lower: Point }> = [];
  for (let index = 0; index < 4; index++) {
    const p = corners[index];
    const q = corners[(index + 1) % 4];
    if (p === undefined || q === undefined || p.y === q.y) {
      continue;
    }
    edges.push(p.y < q.y ? { upper: p, lower: q } : { upper: q, lower: p });
  }
  return row => {
    const centre = (row + 0.5) * 0.5;
    let from = Number.POSITIVE_INFINITY;
    let to = Number.NEGATIVE_INFINITY;
    for (const { upper, lower } of edges) {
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
};

/**
 * Whether the device pixel centre `centre` lies on the side of the line through `p` and `q` towards which a coordinate grows that changes by `gx` for each device pixel along x and by `gy` along y, the line placed as coveredColumns places a side of the square: each end's y within `tolerance` of a pixel centre moved onto it, a line whose ends then lie at one y running along device x, and the line's crossing with the centre's row within `tolerance` of the centre moved onto it, from the line's upper end. A centre on the line lies on the side to its device right, or below it where it runs along device x, as a centre on a side of the square lies in the image to its right or below.
 * A line between two corners of the square placed so is that side of it, so that a boundary between an image's samples decides a centre near it as the image's edges decide one, whatever arithmetic reached the centre's coordinate.
 */
export const pastLine = (p: Point, q: Point, centre: Point, gx: number, gy: number, tolerance: number): boolean => {
  // Halved, as halfCorners halves the corners, so that the differences never overflow.
  const first = { x: p.x * 0.5, y: onCentre(p.y, tolerance) * 0.5 };
  const second = { x: q.x * 0.5, y: onCentre(q.y, tolerance) * 0.5 };
  const at = centre.y * 0.5;
  const grows = gy > 0;
  if (first.y === second.y) {
    return at === first.y ? grows : at > first.y === grows;
  }
  const [upper, lower] = first.y < second.y ? [first, second] : [second, first];
  if (at < upper.y || at > lower.y) {
    return at > lower.y === grows;
  }
  const along = upper.x + ((at - upper.y) / (lower.y - upper.y)) * (lower.x - upper.x);
  return centre.x >= onCentre(2 * along, tolerance) === gx > 0;
};

const clamp = (value: number, size: number): number => Math.min(size, Math.max(0, value));

/**
 * The pixels an image whose unit square `toDevice` maps may cover under the clip of the paint being drawn: the pixel box of the square's corners within the clip's rectangle, its mask's bounds and the box of the buffer it is drawn into (CompositeTarget.box), empty when the image lies wholly outside that box or under an empty clip. It charges and reserves nothing. A corner of the square that is not finite throws GeometryError.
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
  return intersectBounds(band, target.box);
};

// The relative rounding a projection of a corner onto a side's normal may carry, far above the few units in the last place its products and sums lose.
const PROJECTION_ROUNDING = 1 / 1_099_511_627_776;

/**
 * Whether the unit square `toDevice` maps may cover a pixel of `band`, the pixels imageBand gives, which bounds the square's box: false only when the line along one of the square's sides separates the square from the band by more than `tolerance` device pixels (gridTolerance), the separating axis test of two convex shapes, whose other axes, the band's sides, imageBand has tested. Each side is compared with a margin of the tolerance, by which coverage moves a position onto a grid line, and of the rounding of the projections, so that a square that may reach the band counts as meeting it.
 * While building a soft mask, when the page box `page` cuts into the band, the square must overlap the visible part of the band. In that case all four axes are tested for positive overlap without expanding the box.
 * The corners are divided by the largest of their coordinates and each side's normal by its larger entry before they are projected, which keeps every comparison, since both are positive, and keeps each projection within a few units, so that none overflows however large the matrix's entries.
 */
export const squareMeetsBand = ([a, b, c, d, e, f]: Matrix, band: Bounds, tolerance: number, page?: Bounds): boolean => {
  const corners = [
    [e, f],
    [a + e, b + f],
    [a + c + e, b + d + f],
    [c + e, d + f],
  ] as const;
  const right = Math.min(band.right, page?.right ?? band.right);
  const bottom = Math.min(band.bottom, page?.bottom ?? band.bottom);
  const partial = right < band.right || bottom < band.bottom;
  if (partial && (corners.every(([x]) => x >= right) || corners.every(([, y]) => y >= bottom))) {
    return false;
  }
  const bandCorners = [
    [band.left, band.top],
    [right, band.top],
    [right, bottom],
    [band.left, bottom],
  ] as const;
  const size = Math.max(...[...corners, ...bandCorners].map(([x, y]) => Math.max(Math.abs(x), Math.abs(y))));
  const scaled = (points: ReadonlyArray<readonly [number, number]>): ReadonlyArray<readonly [number, number]> =>
    points.map(([x, y]) => [x / size, y / size] as const);
  const [square, pixels] = [scaled(corners), scaled(bandCorners)];
  for (const [bx, by] of [
    [-b, a],
    [-d, c],
  ] as const) {
    const larger = Math.max(Math.abs(bx), Math.abs(by));
    // A side of no length separates nothing.
    if (larger === 0) {
      continue;
    }
    const [nx, ny] = [bx / larger, by / larger];
    const along = (points: ReadonlyArray<readonly [number, number]>): ReadonlyArray<number> => points.map(([x, y]) => nx * x + ny * y);
    const [squareAlong, pixelsAlong] = [along(square), along(pixels)];
    const squareMin = Math.min(...squareAlong);
    const squareMax = Math.max(...squareAlong);
    const bandMin = Math.min(...pixelsAlong);
    const bandMax = Math.max(...pixelsAlong);
    const margin = (Math.abs(nx) + Math.abs(ny)) * (tolerance / size + 2 * PROJECTION_ROUNDING);
    if (partial ? squareMax <= bandMin || squareMin >= bandMax : squareMax + margin < bandMin || squareMin - margin > bandMax) {
      return false;
    }
  }
  return true;
};

/** The centre line of an image's square less than one device pixel across: it runs from `start` by `direction`, along the square's longer side, through the middle of its shorter one. */
export interface Hairline {
  readonly start: Point;
  readonly direction: Point;
}

/**
 * The centre line of the square `toDevice` maps when the square is less than one device pixel across, or undefined when it is not, so that it is covered by the centre rule (coveredColumns). The square is measured across each pair of its sides along the device axis that pair runs along least, its area over the larger component of the side, since that is how far the centre line of a device column, or row, crosses it: a square less than one pixel across there can leave its pixel centres uncovered along its length, so that the centre rule draws a broken line or nothing. A square within GRID_TOLERANCE of one pixel across counts as one pixel across. When both pairs of sides are less than a pixel apart, the line runs along the longer.
 */
export const hairlineOf = ([a, b, c, d, e, f]: Matrix): Hairline | undefined => {
  const area = Math.abs(a * d - b * c);
  const alongU = Math.max(Math.abs(a), Math.abs(b));
  const alongV = Math.max(Math.abs(c), Math.abs(d));
  const thinAcrossU = area < alongU * (1 - GRID_TOLERANCE);
  const thinAcrossV = area < alongV * (1 - GRID_TOLERANCE);
  if (thinAcrossU && (!thinAcrossV || alongU >= alongV)) {
    return { start: { x: e + c * 0.5, y: f + d * 0.5 }, direction: { x: a, y: b } };
  }
  if (thinAcrossV) {
    return { start: { x: e + a * 0.5, y: f + b * 0.5 }, direction: { x: c, y: d } };
  }
  return undefined;
};

// Sets each pixel of `band` whose centre the square `toDevice` maps covers (coveredColumns) to 255 in `coverage`, and returns whether it set any.
const coverCentres = (toDevice: Matrix, band: Bounds, coverage: Uint8Array, tolerance: number): boolean => {
  const width = band.right - band.left;
  const columnsAt = coveredColumns(toDevice, tolerance);
  let covered = false;
  for (let y = band.top; y < band.bottom; y++) {
    const columns = columnsAt(y);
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
  return covered;
};

/**
 * Sets each pixel of `band` that a hairline covers to 255 in `coverage`, and returns whether it set any. The line covers one pixel in each device column it spans, or each device row where it runs more down than across: the columns whose centres lie on its span by the centre rule, a centre at its left or top end in and one at its right or bottom end out, an end within `tolerance` of a centre moved onto it; in each, the pixel its centre line passes through at the column's centre, the one below or to the right where it passes along a pixel edge within `tolerance`, or the one above or to the left where that edge is the bottom or right edge of `page`, the target `width` by `height` pixels, which holds no pixel after it. A line whose span holds no centre covers the pixel holding its midpoint.
 */
export const coverHairline = (
  line: Hairline,
  band: Bounds,
  coverage: Uint8Array,
  tolerance: number,
  page: Pick<CompositeTarget, 'width' | 'height'>,
): boolean => {
  const { start, direction } = line;
  const across = Math.abs(direction.x) >= Math.abs(direction.y);
  // The line's coordinate along its long device axis, and across it.
  const [along, alongStep, side, sideStep] = across ? [start.x, direction.x, start.y, direction.y] : [start.y, direction.y, start.x, direction.x];
  const [low, high] = across ? [band.left, band.right] : [band.top, band.bottom];
  const width = band.right - band.left;
  let covered = false;
  const cover = (major: number, minorCoordinate: number): void => {
    const edge = gridLine(minorCoordinate, tolerance);
    const minor = edge !== undefined && edge === (across ? page.height : page.width) ? edge - 1 : Math.floor(edge ?? minorCoordinate);
    const [x, y] = across ? [major, minor] : [minor, major];
    if (x >= band.left && x < band.right && y >= band.top && y < band.bottom) {
      coverage[(y - band.top) * width + x - band.left] = 255;
      covered = true;
    }
  };
  const from = onCentre(Math.min(along, along + alongStep), tolerance);
  const to = onCentre(Math.max(along, along + alongStep), tolerance);
  // Column k's centre is k + 0.5, so the columns with from ≤ k + 0.5 < to are those from ⌈from − 0.5⌉ up to, not including, ⌈to − 0.5⌉.
  const first = Math.ceil(from - 0.5);
  const end = Math.ceil(to - 0.5);
  if (first === end) {
    cover(Math.floor(along + alongStep * 0.5), side + sideStep * 0.5);
    return covered;
  }
  for (let k = Math.max(low, first); k < Math.min(high, end); k++) {
    cover(k, side + ((k + 0.5 - along) / alongStep) * sideStep);
  }
  return covered;
};

/**
 * Calls `use` with the coverage of an image whose unit square `toDevice` maps, under the clip of the paint being drawn, or with undefined when it covers no pixel: 255 for each pixel of its band (imageBand) whose centre the square covers (coveredColumns) and 0 for every other, with no averaging over the pixel's area (ISO 32000-1:2008, 10.6.4), or for a square less than one device pixel across, which that rule would leave broken or undrawn, 255 for each pixel its centre line covers one pixel wide (hairlineOf, coverHairline), a deliberate departure from 10.6.4 that draws a hairline image as a line; then multiplied by the clip's rectangle's area in each pixel, as a share of the page box's while a soft mask's group is drawn (CompositeTarget.partialPage), and by its mask, so the clip's edges stay anti-aliased while images that abut leave no seam between them.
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
    const coverage = allocate(Uint8Array, pixels, "an image's coverage");
    const tolerance = gridTolerance(page);
    const line = hairlineOf(toDevice);
    const covered = line === undefined ? coverCentres(toDevice, band, coverage, tolerance) : coverHairline(line, band, coverage, tolerance, page.target);
    if (!covered) {
      return use(undefined);
    }
    clipCoverage(page.clip, band, coverage, 'unclipped', page.target.partialPage);
    return use({ band, coverage });
  });
};
