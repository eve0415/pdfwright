import type { Matrix } from '../../content/matrix.ts';
import type { Bounds } from '../path.ts';

import { inverse } from '../../content/inverseMatrix.ts';
import { multiply } from '../../content/matrix.ts';

/** A tiling pattern's cell as its dictionary gives it: the BBox [left bottom right top], ordered, XStep and YStep, each a finite number that is not 0, and the TilingType where it is a number (ISO 32000-1:2008, 8.7.3.1, Table 75). */
export interface TilingCell {
  readonly box: readonly [left: number, bottom: number, right: number, top: number];
  readonly xStep: number;
  readonly yStep: number;
  readonly tilingType?: number | undefined;
}

/**
 * Where a tiling pattern's cell is drawn and how it is repeated across the page.
 * The cell is drawn once into a tile whose pixel (s, t) lies at pattern space ((s / kx) + left, (t / ky) + bottom), so that the BBox fills it from its first pixel; of that tile, `width` by `height` pixels from (`offsetS`, `offsetT`) are kept, which is the whole of it but along an axis where the pixels a paint reaches take tile pixels within one period, which the cell's copies do not overlap along, where only those are kept. XStep and YStep become `columns` and `rows` whole pixels, at least 1, the nearest to the lengths the pattern matrix and the CTM give them on the page, and the tile is placed on the page by that matrix with its two axes stretched so, which keeps their directions; where the axes lie along the page's, the cells are spaced by whole device pixels and a tile pixel is a device pixel (ISO 32000-1:2008, Table 75, TilingType 1: "Pattern cells shall be spaced consistently—that is, by a multiple of a device pixel. To achieve this, the conforming reader may need to distort the pattern cell slightly").
 */
export interface TileLayout {
  readonly width: number;
  readonly height: number;
  readonly offsetS: number;
  readonly offsetT: number;
  readonly columns: number;
  readonly rows: number;
  /** Whether XStep or YStep is not a whole number of pixels, to single precision, so that the cell is stretched to make it one; single precision keeps a length that is whole but for the rounding of its arithmetic, such as 7.2 at 150 / 72 pixels a unit, from counting. */
  readonly stretched: boolean;
  /** The matrix that maps the page's default space to the pixels kept, which the cell's content is drawn through in place of the page's device matrix. */
  readonly cellDevice: Matrix;
  /** The matrix that maps page device pixel positions to tile pixel positions, through the stretched placement, before the offset of the pixels kept. */
  readonly fromDevice: Matrix;
}

/** Why a cell cannot be tiled: a pattern matrix that, with the CTM, has no inverse, or XStep or YStep longer than the safe integers in tile pixels. */
export type TileRefusal = 'singular' | 'step';

// The length of a vector.
const length = (x: number, y: number): number => Math.sqrt(x * x + y * y);

// The tile pixel a device position maps to along one axis of `fromDevice`, as sampleTile computes it.
const tileAt = (scale: number, shear: number, shift: number, x: number, y: number): number => Math.floor(scale * x + shear * y + shift);

// The part of a pixel at the end of a BBox that a tile holds no pixel for: at most half a level of 8-bit alpha, and far more than the rounding that can put the length of a BBox as wide as its step just past the whole number of pixels the step takes.
const TILE_SLACK = 1 / 512;

// The whole pixels a BBox `length` pixels long takes along one axis of its tile, at least one unless it has no length.
const tilePixels = (length: number): number => Math.max(length > 0 ? 1 : 0, Math.ceil(length - TILE_SLACK));

// The pixels kept along one axis of a tile `length` pixels long repeated every `period`, `[offset, length)` from `from` to `to`, the least and greatest tile pixel a paint reaches: those reached where they lie within one period and the copies do not overlap along the axis, and else the whole tile.
const kept = (length: number, period: number, from: number, to: number): readonly [offset: number, length: number] => {
  if (length > period || Math.floor(from / period) !== Math.floor(to / period)) {
    return [0, length];
  }
  const first = from - period * Math.floor(from / period);
  return first >= length ? [0, 0] : [first, Math.min(length, first + to - from + 1) - first];
};

/**
 * The layout of a cell whose content is drawn under `cellCtm`, the pattern matrix followed by the CTM at the start of the pattern's parent content stream (ISO 32000-1:2008, 8.7.3.1), on a page whose default space `device` maps to pixels, for a paint that reaches the device pixels `reach`, which is not empty; or why it cannot be tiled. A layout that keeps no pixel draws nothing.
 */
export const tileLayout = (cell: TilingCell, cellCtm: Matrix, device: Matrix, reach: Bounds): TileLayout | TileRefusal => {
  const fromPage = inverse(cellCtm);
  const [a, b, c, d, e, f] = multiply(cellCtm, device);
  const xStep = Math.abs(cell.xStep);
  const yStep = Math.abs(cell.yStep);
  const xLength = xStep * length(a, b);
  const yLength = yStep * length(c, d);
  const columns = Math.max(1, Math.round(xLength));
  const rows = Math.max(1, Math.round(yLength));
  if (!Number.isSafeInteger(columns) || !Number.isSafeInteger(rows)) {
    return 'step';
  }
  // The pattern's axes on the page, stretched so that each step is its whole number of pixels.
  const fromDevice = inverse([(a * columns) / xLength, (b * columns) / xLength, (c * rows) / yLength, (d * rows) / yLength, e, f]);
  if (fromDevice === undefined || fromPage === undefined || !Number.isFinite(xLength) || !Number.isFinite(yLength)) {
    return 'singular';
  }
  const kx = columns / xStep;
  const ky = rows / yStep;
  const [left, bottom, right, top] = cell.box;
  const toTile: Matrix = [kx, 0, 0, ky, -left * kx, -bottom * ky];
  const placed = multiply(fromDevice, toTile);
  // The pixel centres the paint reaches, whose tile positions, each monotonic in x and in y, are least and greatest at the corners.
  const [sa, ta, sc, tc, se, te] = placed;
  const xs = [reach.left + 0.5, reach.right - 0.5];
  const ys = [reach.top + 0.5, reach.bottom - 0.5];
  const corners = xs.flatMap(x => ys.map(y => [tileAt(sa, sc, se, x, y), tileAt(ta, tc, te, x, y)] as const));
  const [offsetS, width] = kept(tilePixels((right - left) * kx), columns, Math.min(...corners.map(([s]) => s)), Math.max(...corners.map(([s]) => s)));
  const [offsetT, height] = kept(tilePixels((top - bottom) * ky), rows, Math.min(...corners.map(([, t]) => t)), Math.max(...corners.map(([, t]) => t)));
  return {
    width,
    height,
    offsetS,
    offsetT,
    columns,
    rows,
    stretched: Math.fround(xLength) !== columns || Math.fround(yLength) !== rows,
    cellDevice: multiply(multiply(fromPage, toTile), [1, 0, 0, 1, -offsetS, -offsetT]),
    fromDevice: placed,
  };
};

/** A cell drawn into straight-alpha sRGB pixels, the `width` by `height` of its tile from (`offsetS`, `offsetT`) that a paint reaches, and the period it repeats at in its pixels; an uncoloured pattern's tile gives its pixels' alpha alone, in `colour`. */
export interface Tile {
  readonly rgba: Uint8ClampedArray;
  readonly colour?: readonly [red: number, green: number, blue: number] | undefined;
  readonly width: number;
  readonly height: number;
  readonly offsetS: number;
  readonly offsetT: number;
  readonly columns: number;
  readonly rows: number;
  readonly fromDevice: Matrix;
}

/** Whether a tile is wider than its period or taller, so that copies of its cell overlap and `foldTile` must lay them over one another first. */
export const overlaps = ({ width, height, columns, rows }: Pick<Tile, 'width' | 'height' | 'columns' | 'rows'>): boolean => width > columns || height > rows;

/**
 * The tile `tile`'s copies laid over one another within one period, `min(width, columns)` by `min(height, rows)` pixels: each pixel of `tile` composited Normal source-over (ISO 32000-1:2008, 11.3.6) onto the pixel its column and row fall on modulo the period, into `into`, which must be zeroed and four bytes for each of those pixels. ISO 32000-1:2008, 8.7.3.1 does not say in which order overlapping cells are painted; here the cells are painted in rows from bottom to top of pattern space and each row from left to right, so a later cell's copy lies over an earlier one's. A tile keeps the whole of an axis its copies overlap along (tileLayout), so that its offset there is 0, and along the other its kept pixels lie within one period, which folding leaves where they are.
 */
export const foldTile = (tile: Tile, into: Uint8ClampedArray): Tile => {
  const { rgba, width, height, columns, rows } = tile;
  const foldedWidth = Math.min(width, columns);
  const foldedHeight = Math.min(height, rows);
  // A pixel at (s, t) comes from the cell k periods to the left of the one at (s mod columns, t mod rows), so walking the tile from its last row and column paints the copies in order.
  for (let t = height - 1; t >= 0; t--) {
    const row = (t % rows) * foldedWidth;
    for (let s = width - 1; s >= 0; s--) {
      const from = (t * width + s) * 4;
      const alpha = rgba[from + 3] ?? 0;
      if (alpha === 0) {
        continue;
      }
      const to = (row + (s % columns)) * 4;
      const below = into[to + 3] ?? 0;
      if (alpha === 255 || below === 0) {
        into[to] = rgba[from] ?? 0;
        into[to + 1] = rgba[from + 1] ?? 0;
        into[to + 2] = rgba[from + 2] ?? 0;
        into[to + 3] = alpha;
        continue;
      }
      // Straight alpha: αr = αs + αb (1 − αs) and Cr = (αs Cs + αb (1 − αs) Cb) / αr, in bytes.
      const kept = (below * (255 - alpha)) / 255;
      const total = alpha + kept;
      into[to] = Math.round(((rgba[from] ?? 0) * alpha + (into[to] ?? 0) * kept) / total);
      into[to + 1] = Math.round(((rgba[from + 1] ?? 0) * alpha + (into[to + 1] ?? 0) * kept) / total);
      into[to + 2] = Math.round(((rgba[from + 2] ?? 0) * alpha + (into[to + 2] ?? 0) * kept) / total);
      into[to + 3] = Math.round(total);
    }
  }
  return { ...tile, rgba: into, width: foldedWidth, height: foldedHeight };
};

/**
 * The colours `tile` gives the pixels of `band`, four bytes a pixel (sRGB and alpha), rows top to bottom, into `colours`: each pixel's centre mapped to tile pixels and taken modulo the period, the tile's pixel there, its colour replaced by the tile's `colour` where it has one, or transparent where that falls in the gap between cells. A tile whose copies overlap is folded first (`foldTile`).
 */
export const sampleTile = (tile: Tile, band: Bounds, colours: Uint8Array): void => {
  const { rgba, width, height, offsetS, offsetT, columns, rows, fromDevice, colour } = tile;
  const [a, b, c, d, e, f] = fromDevice;
  let at = 0;
  for (let y = band.top; y < band.bottom; y++) {
    const cy = y + 0.5;
    for (let x = band.left; x < band.right; x++) {
      const cx = x + 0.5;
      const s = tileAt(a, c, e, cx, cy);
      const t = tileAt(b, d, f, cx, cy);
      const column = s - columns * Math.floor(s / columns) - offsetS;
      const row = t - rows * Math.floor(t / rows) - offsetT;
      if (column >= 0 && column < width && row >= 0 && row < height) {
        const from = (row * width + column) * 4;
        colours[at] = colour === undefined ? (rgba[from] ?? 0) : colour[0];
        colours[at + 1] = colour === undefined ? (rgba[from + 1] ?? 0) : colour[1];
        colours[at + 2] = colour === undefined ? (rgba[from + 2] ?? 0) : colour[2];
        colours[at + 3] = rgba[from + 3] ?? 0;
      } else {
        colours[at] = 0;
        colours[at + 1] = 0;
        colours[at + 2] = 0;
        colours[at + 3] = 0;
      }
      at += 4;
    }
  }
};
