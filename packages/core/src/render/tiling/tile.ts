import type { Matrix } from '../../content/matrix.ts';
import type { Bounds } from '../path.ts';

import { multiply } from '../../content/matrix.ts';
import { inverse } from '../inverseMatrix.ts';

/** A tiling pattern's cell as its dictionary gives it: the BBox [left bottom right top], ordered, XStep and YStep, each a finite number that is not 0, and the TilingType where it is a number (ISO 32000-1:2008, 8.7.3.1, Table 75). */
export interface TilingCell {
  readonly box: readonly [left: number, bottom: number, right: number, top: number];
  readonly xStep: number;
  readonly yStep: number;
  readonly tilingType?: number | undefined;
}

/**
 * Where a tiling pattern's cell is drawn and how it is repeated across the page.
 * The cell is drawn once into a tile of `width` by `height` pixels whose pixel (s, t) lies at pattern space ((s / kx) + left, (t / ky) + bottom), so that the BBox fills the tile from its first pixel. XStep and YStep become `columns` and `rows` whole pixels, at least 1, the nearest to the lengths the pattern matrix and the CTM give them on the page, and the tile is placed on the page by that matrix with its two axes stretched so, which keeps their directions; where the axes lie along the page's, the cells are spaced by whole device pixels and a tile pixel is a device pixel (ISO 32000-1:2008, Table 75, TilingType 1: "Pattern cells shall be spaced consistently—that is, by a multiple of a device pixel. To achieve this, the conforming reader may need to distort the pattern cell slightly").
 */
export interface TileLayout {
  readonly width: number;
  readonly height: number;
  readonly columns: number;
  readonly rows: number;
  /** Whether XStep or YStep is not a whole number of pixels, to single precision, so that the cell is stretched to make it one; single precision keeps a length that is whole but for the rounding of its arithmetic, such as 7.2 at 150 / 72 pixels a unit, from counting. */
  readonly stretched: boolean;
  /** The matrix that maps the page's default space to tile pixels, which the cell's content is drawn through in place of the page's device matrix. */
  readonly cellDevice: Matrix;
  /** The matrix that maps page device pixel positions to tile pixel positions, through the stretched placement. */
  readonly fromDevice: Matrix;
}

/** Why a cell cannot be tiled: a pattern matrix that, with the CTM, has no inverse, or XStep or YStep longer than the safe integers in tile pixels. */
export type TileRefusal = 'singular' | 'step';

// The length of a vector.
const length = (x: number, y: number): number => Math.sqrt(x * x + y * y);

/**
 * The layout of a cell whose content is drawn under `cellCtm`, the pattern matrix followed by the CTM at the start of the pattern's parent content stream (ISO 32000-1:2008, 8.7.3.1), on a page whose default space `device` maps to pixels; or why it cannot be tiled.
 */
export const tileLayout = (cell: TilingCell, cellCtm: Matrix, device: Matrix): TileLayout | TileRefusal => {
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
  return {
    width: Math.ceil((right - left) * kx),
    height: Math.ceil((top - bottom) * ky),
    columns,
    rows,
    stretched: Math.fround(xLength) !== columns || Math.fround(yLength) !== rows,
    cellDevice: multiply(fromPage, toTile),
    fromDevice: multiply(fromDevice, toTile),
  };
};

/** A cell drawn into straight-alpha sRGB pixels, `width` by `height`, and the period it repeats at in its pixels; an uncoloured pattern's tile gives its pixels' alpha alone, in `colour`. */
export interface Tile {
  readonly rgba: Uint8ClampedArray;
  readonly colour?: readonly [red: number, green: number, blue: number] | undefined;
  readonly width: number;
  readonly height: number;
  readonly columns: number;
  readonly rows: number;
  readonly fromDevice: Matrix;
}

/** Whether a tile is wider than its period or taller, so that copies of its cell overlap and `foldTile` must lay them over one another first. */
export const overlaps = ({ width, height, columns, rows }: Pick<Tile, 'width' | 'height' | 'columns' | 'rows'>): boolean => width > columns || height > rows;

/**
 * The tile `tile`'s copies laid over one another within one period, `min(width, columns)` by `min(height, rows)` pixels: each pixel of `tile` composited Normal source-over (ISO 32000-1:2008, 11.3.6) onto the pixel its column and row fall on modulo the period, into `into`, which must be zeroed and four bytes for each of those pixels. ISO 32000-1:2008, 8.7.3.1 does not say in which order overlapping cells are painted; here the cells are painted in rows from bottom to top of pattern space and each row from left to right, so a later cell's copy lies over an earlier one's.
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
  const { rgba, width, height, columns, rows, fromDevice, colour } = tile;
  const [a, b, c, d, e, f] = fromDevice;
  let at = 0;
  for (let y = band.top; y < band.bottom; y++) {
    const cy = y + 0.5;
    for (let x = band.left; x < band.right; x++) {
      const cx = x + 0.5;
      const s = Math.floor(a * cx + c * cy + e);
      const t = Math.floor(b * cx + d * cy + f);
      const column = s - columns * Math.floor(s / columns);
      const row = t - rows * Math.floor(t / rows);
      if (column < width && row < height) {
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
