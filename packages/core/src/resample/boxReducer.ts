import { allocate } from '../error/allocation.ts';

/** A range of cells or samples, from `start` up to but not including `end`. */
export interface Span {
  readonly start: number;
  readonly end: number;
}

/** A grid of cells laid over the unit square: `columns` by `rows` cells, of which only those in `window` are kept. */
export interface CellGrid {
  readonly columns: number;
  readonly rows: number;
  readonly window: { readonly columns: Span; readonly rows: Span };
}

/** Receives one finished row of cells: `codes`, `channels` bytes for each cell of the window's columns, and `alpha`, one byte for each. The arrays are reused for the next row. */
export type CellRowSink = (row: number, codes: Uint8Array, alpha: Uint8Array) => void;

// A cell's sums reach width × height units of area, times the 255 of an opaque alpha, times the 255 of the largest code.
const WHOLE_CELL = 255 * 255;

/** Whether what BoxReducer counts for `width` by `height` samples onto `columns` by `rows` cells stays exact integers: the units along each axis, samples × cells, and a cell's sums, which reach width × height × 255 × 255 whatever the grid. */
export const exactWeights = (width: number, height: number, columns: number, rows: number): boolean =>
  Number.isSafeInteger(width * height * WHOLE_CELL) && Number.isSafeInteger(width * columns) && Number.isSafeInteger(height * rows);

/**
 * Resamples rows of samples onto a grid of cells with box-filter weights: each sample covers 1 / width of the unit square across and 1 / height down, each cell 1 / columns and 1 / rows, and a cell takes each sample weighted by the area they share, so a grid smaller than the samples averages them and a larger one repeats them.
 * The weights are integers, in units of 1 / (width × columns) across and 1 / (height × rows) down, so a cell lying over whole samples takes their exact mean.
 * Each sample has `channels` 8-bit codes and an alpha from 0 to 255: a cell's alpha is its samples' alpha weighted by area, over the whole cell, so that a cell some rows never reached is that much transparent, and its codes are its samples' codes weighted by area and alpha, so that a transparent sample adds nothing to the colour.
 * Means are rounded half up to whole codes. Only the cells of the grid's window are kept: rows of samples it does not reach are skipped, and only the columns of samples it reaches are read.
 * It holds the horizontal sums of a sample row and the accumulated sums of one cell row, each cell channels + 1 doubles, and one row of codes and alpha bytes. The reservation (`bytes`) still allows for three rows of sums.
 */
export class BoxReducer {
  readonly #width: number;
  readonly #height: number;
  readonly #grid: CellGrid;
  readonly #channels: number;
  readonly #sink: CellRowSink;
  readonly #stride: number;
  // The sums of the horizontal pass over the current sample row, and the current cell row, each cell `channels` colour sums and an alpha sum.
  readonly #across: Float64Array;
  readonly #sums: Float64Array;
  readonly #codes: Uint8Array;
  readonly #alpha: Uint8Array;
  // The cell rows of the window emitted so far, from its first.
  #emitted: number;
  /** The columns of samples the window reaches. */
  readonly columns: Span;
  /** The rows of samples the window reaches. */
  readonly rows: Span;

  /** The bytes reserved for a reducer of a window `cells` cells wide with `channels` channels, unchanged for callers that set a memory limit. */
  static bytes(cells: number, channels: number): number {
    return 3 * cells * (channels + 1) * 8 + cells * (channels + 1);
  }

  constructor(width: number, height: number, grid: CellGrid, channels: number, sink: CellRowSink) {
    const { window } = grid;
    if (
      ![width, height, grid.columns, grid.rows, channels].every(value => Number.isSafeInteger(value) && value > 0) ||
      !Number.isSafeInteger(width * grid.columns) ||
      !Number.isSafeInteger(height * grid.rows) ||
      !(window.columns.start >= 0 && window.columns.start < window.columns.end && window.columns.end <= grid.columns) ||
      !(window.rows.start >= 0 && window.rows.start < window.rows.end && window.rows.end <= grid.rows)
    ) {
      throw new RangeError('The box reducer needs a positive size and a window inside its grid.');
    }
    this.#width = width;
    this.#height = height;
    this.#grid = grid;
    this.#channels = channels;
    this.#sink = sink;
    const cells = window.columns.end - window.columns.start;
    this.#stride = channels + 1;
    this.#across = allocate(Float64Array, cells * this.#stride, 'the sums of a row of cells');
    this.#sums = allocate(Float64Array, cells * this.#stride, 'the sums of a row of cells');
    this.#codes = allocate(Uint8Array, cells * channels, 'the codes of a row of cells');
    this.#alpha = allocate(Uint8Array, cells, 'the alpha of a row of cells');
    this.#emitted = window.rows.start;
    this.columns = {
      start: Math.floor((window.columns.start * width) / grid.columns),
      end: Math.ceil((window.columns.end * width) / grid.columns),
    };
    this.rows = {
      start: Math.floor((window.rows.start * height) / grid.rows),
      end: Math.ceil((window.rows.end * height) / grid.rows),
    };
  }

  /**
   * Takes sample row `row`, rows arriving in order: `codes` holds `channels` bytes for each sample of `columns`, and `alpha`, when given, one byte for each, else every sample is opaque.
   * A row outside `rows` is ignored.
   */
  add(row: number, codes: Uint8Array, alpha: Uint8Array | undefined): void {
    if (row < this.rows.start || row >= this.rows.end) {
      return;
    }
    const width = this.#width;
    const height = this.#height;
    const { columns: cellColumns, rows: cellRows, window } = this.#grid;
    const channels = this.#channels;
    const stride = this.#stride;
    const across = this.#across;
    // A cell is width units long and a sample cellColumns units long. The window may start partway through a sample.
    const first = cellColumns - (window.columns.start * width - this.columns.start * cellColumns);
    // With at least two samples per cell, coalesce runs before weighting all four components and their mask.
    if (
      channels === 4 &&
      alpha !== undefined &&
      width >= cellColumns * 2 &&
      width * 65_025 <= Number.MAX_SAFE_INTEGER &&
      codes.byteOffset % 4 === 0 &&
      codes.length === (this.columns.end - this.columns.start) * 4
    ) {
      sumRuns(codes, alpha, width, cellColumns, first, across);
    } else {
      // Accumulate each channel in sample order, multiplying the overlap by alpha before the code, even where sums can pass 2^53.
      let left = first;
      let sample = 0;
      const rgbOrCmyk = channels === 3 || channels === 4;
      if (!rgbOrCmyk && channels !== 1) {
        across.fill(0);
      }
      for (let offset = 0; offset < across.length; offset += stride) {
        let needed = width;
        let c0 = 0;
        let c1 = 0;
        let c2 = 0;
        let c3 = 0;
        let total = 0;
        do {
          const length = Math.min(needed, left);
          const weight = length * (alpha === undefined ? 255 : (alpha[sample] ?? 0));
          const source = sample * channels;
          c0 += weight * (codes[source] ?? 0);
          if (rgbOrCmyk) {
            c1 += weight * (codes[source + 1] ?? 0);
            c2 += weight * (codes[source + 2] ?? 0);
            if (channels === 4) {
              c3 += weight * (codes[source + 3] ?? 0);
            }
          } else {
            for (let channel = 1; channel < channels; channel++) {
              across[offset + channel] = (across[offset + channel] ?? 0) + weight * (codes[source + channel] ?? 0);
            }
          }
          total += weight;
          needed -= length;
          left -= length;
          if (left === 0) {
            sample++;
            left = cellColumns;
          }
        } while (needed > 0);
        across[offset] = c0;
        if (rgbOrCmyk) {
          across[offset + 1] = c1;
          across[offset + 2] = c2;
          if (channels === 4) {
            across[offset + 3] = c3;
          }
        }
        across[offset + channels] = total;
      }
    }
    // The vertical pass: the row's sums into each cell row it overlaps, weighted by the height they share.
    const rowStart = row * cellRows;
    const rowEnd = (row + 1) * cellRows;
    const from = Math.max(Math.floor(rowStart / height), window.rows.start);
    const to = Math.min(Math.ceil(rowEnd / height), window.rows.end);
    // Finish a row before starting the next, including rows skipped by the source.
    while (this.#emitted < from) {
      this.#emit();
    }
    const sums = this.#sums;
    for (let cellRow = from; cellRow < to; cellRow++) {
      const weight = Math.min(rowEnd, (cellRow + 1) * height) - Math.max(rowStart, cellRow * height);
      for (let index = 0; index < sums.length; index++) {
        sums[index] = (sums[index] ?? 0) + weight * (across[index] ?? 0);
      }
      if ((cellRow + 1) * height <= rowEnd) {
        this.#emit();
      }
    }
  }

  /** Emits every cell row of the window not emitted yet, with what its samples gave so far, so that the rows samples never reached are transparent. */
  finish(): void {
    while (this.#emitted < this.#grid.window.rows.end) {
      this.#emit();
    }
  }

  #emit(): void {
    const channels = this.#channels;
    const stride = this.#stride;
    const sums = this.#sums;
    // A whole cell weighs width × height units of the horizontal pass times the 255 of an opaque sample.
    const whole = this.#width * this.#height * 255;
    const codes = this.#codes;
    const alpha = this.#alpha;
    for (let cell = 0; cell < alpha.length; cell++) {
      const weight = sums[cell * stride + channels] ?? 0;
      alpha[cell] = Math.min(255, Math.floor((weight * 255) / whole + 0.5));
      for (let channel = 0; channel < channels; channel++) {
        codes[cell * channels + channel] = weight > 0 ? Math.min(255, Math.floor((sums[cell * stride + channel] ?? 0) / weight + 0.5)) : 0;
      }
    }
    sums.fill(0);
    this.#sink(this.#emitted++, codes, alpha);
  }
}

// Combine adjacent four-channel samples of equal colour and alpha into one span before distributing it over the cells.
// Reading the codes as words for equality works in either byte order. Each horizontal sum must be exact even after grouping.
const sumRuns = (codes: Uint8Array, alpha: Uint8Array, width: number, cellColumns: number, first: number, across: Float64Array): void => {
  const words = new Uint32Array(codes.buffer, codes.byteOffset, codes.length / 4);
  let left = first - cellColumns;
  let next = 0;
  let source = 0;
  let opacity = 0;
  for (let offset = 0; offset < across.length; offset += 5) {
    let needed = width;
    let c0 = 0;
    let c1 = 0;
    let c2 = 0;
    let c3 = 0;
    let total = 0;
    do {
      if (left <= 0) {
        const start = next;
        const colour = words[start];
        source = start * 4;
        opacity = alpha[start] ?? 0;
        next++;
        while (next < words.length && words[next] === colour && alpha[next] === opacity) {
          next++;
        }
        left += (next - start) * cellColumns;
      }
      const length = Math.min(needed, left);
      const weight = length * opacity;
      c0 += weight * (codes[source] ?? 0);
      c1 += weight * (codes[source + 1] ?? 0);
      c2 += weight * (codes[source + 2] ?? 0);
      c3 += weight * (codes[source + 3] ?? 0);
      total += weight;
      needed -= length;
      left -= length;
    } while (needed > 0);
    across[offset] = c0;
    across[offset + 1] = c1;
    across[offset + 2] = c2;
    across[offset + 3] = c3;
    across[offset + 4] = total;
  }
};
