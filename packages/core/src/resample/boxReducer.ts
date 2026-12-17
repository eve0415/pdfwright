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

/**
 * Resamples rows of samples onto a grid of cells with box-filter weights: each sample covers 1 / width of the unit square across and 1 / height down, each cell 1 / columns and 1 / rows, and a cell takes each sample weighted by the area they share, so a grid smaller than the samples averages them and a larger one repeats them.
 * The weights are integers, in units of 1 / (width × columns) across and 1 / (height × rows) down, so a cell lying over whole samples takes their exact mean.
 * Each sample has `channels` 8-bit codes and an alpha from 0 to 255: a cell's alpha is its samples' alpha weighted by area, over the whole cell, so that a cell some rows never reached is that much transparent, and its codes are its samples' codes weighted by area and alpha, so that a transparent sample adds nothing to the colour.
 * Means are rounded half up to whole codes. Only the cells of the grid's window are kept: rows of samples it does not reach are skipped, and only the columns of samples it reaches are read.
 * While it has no more cell rows than sample rows, as a grid that reduces or keeps its samples, it holds three rows of the window's cells, each cell channels + 1 doubles, and one row of codes and alpha bytes: `bytes` gives the total, which a caller reserves before making it. A grid with more cell rows than sample rows opens more rows at once, one more for each cell row a sample row spans past two.
 */
export class BoxReducer {
  readonly #width: number;
  readonly #height: number;
  readonly #grid: CellGrid;
  readonly #channels: number;
  readonly #sink: CellRowSink;
  readonly #stride: number;
  // The sums of the horizontal pass over the current sample row, and the two cell rows open across sample rows, each cell `channels` colour sums and an alpha sum.
  readonly #across: Float64Array;
  #open: Array<{ row: number; sums: Float64Array }> = [];
  readonly #spare: Array<Float64Array>;
  readonly #codes: Uint8Array;
  readonly #alpha: Uint8Array;
  // The cell rows of the window emitted so far, from its first.
  #emitted: number;
  /** The columns of samples the window reaches. */
  readonly columns: Span;
  /** The rows of samples the window reaches. */
  readonly rows: Span;

  /** The bytes a reducer of a window `cells` cells wide with `channels` channels holds. */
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
    this.#spare = [
      allocate(Float64Array, cells * this.#stride, 'the sums of a row of cells'),
      allocate(Float64Array, cells * this.#stride, 'the sums of a row of cells'),
    ];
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
    across.fill(0);
    const first = window.columns.start;
    const last = window.columns.end;
    // The horizontal pass: each sample of a row of Width samples (ISO 32000-1:2008, 8.9.5, Table 89) into the cells it overlaps, weighted by the length they share times its alpha. A sample spans [sample × columns, (sample + 1) × columns) and a cell [cell × width, (cell + 1) × width) in units where a sample is `columns` long and a cell `width` long, and only the window's cells, `first` up to `last`, are kept.
    // Both passes keep two things the codes depend on: each cell takes its samples in their order, and each weight is (length × alpha) × code. The sums are integers, but those of the vertical pass are not bounded below 2^53 for every grid the renderer draws (render/image/drawImage.ts, `exact`), so regrouping them could round them differently.
    const count = this.columns.end - this.columns.start;
    if (cellColumns <= width) {
      // A grid that reduces or keeps its samples across: a sample is no longer than a cell, so it lies in the cell it starts in or across that cell's end into the next. The pass tracks that cell and its end by addition from the first sample read.
      let start = this.columns.start * cellColumns;
      let cell = Math.floor(start / width);
      let edge = (cell + 1) * width;
      for (let at = 0; at < count; at++) {
        // The previous sample started before `edge` and is no longer than a cell, so this one starts before the next edge: at most one step. A transparent sample takes it too.
        if (start >= edge) {
          cell++;
          edge += width;
        }
        const end = start + cellColumns;
        const opacity = alpha === undefined ? 255 : (alpha[at] ?? 0);
        if (opacity !== 0) {
          const source = at * channels;
          const offset = (cell - first) * stride;
          if (end <= edge) {
            // `columns` is the floor and ceiling of the window's edges, so a sample lying wholly inside one cell lies inside the window.
            const weight = cellColumns * opacity;
            if (channels === 3) {
              across[offset] = (across[offset] ?? 0) + weight * (codes[source] ?? 0);
              across[offset + 1] = (across[offset + 1] ?? 0) + weight * (codes[source + 1] ?? 0);
              across[offset + 2] = (across[offset + 2] ?? 0) + weight * (codes[source + 2] ?? 0);
              across[offset + 3] = (across[offset + 3] ?? 0) + weight;
            } else if (channels === 1) {
              across[offset] = (across[offset] ?? 0) + weight * (codes[source] ?? 0);
              across[offset + 1] = (across[offset + 1] ?? 0) + weight;
            } else if (channels === 4) {
              across[offset] = (across[offset] ?? 0) + weight * (codes[source] ?? 0);
              across[offset + 1] = (across[offset + 1] ?? 0) + weight * (codes[source + 1] ?? 0);
              across[offset + 2] = (across[offset + 2] ?? 0) + weight * (codes[source + 2] ?? 0);
              across[offset + 3] = (across[offset + 3] ?? 0) + weight * (codes[source + 3] ?? 0);
              across[offset + 4] = (across[offset + 4] ?? 0) + weight;
            } else {
              for (let channel = 0; channel < channels; channel++) {
                across[offset + channel] = (across[offset + channel] ?? 0) + weight * (codes[source + channel] ?? 0);
              }
              across[offset + channels] = (across[offset + channels] ?? 0) + weight;
            }
          } else {
            const before = (edge - start) * opacity;
            const after = (end - edge) * opacity;
            const next = offset + stride;
            const inside = cell >= first && cell < last;
            const nextInside = cell + 1 >= first && cell + 1 < last;
            if (inside && nextInside) {
              if (channels === 3) {
                const c0 = codes[source] ?? 0;
                const c1 = codes[source + 1] ?? 0;
                const c2 = codes[source + 2] ?? 0;
                across[offset] = (across[offset] ?? 0) + before * c0;
                across[offset + 1] = (across[offset + 1] ?? 0) + before * c1;
                across[offset + 2] = (across[offset + 2] ?? 0) + before * c2;
                across[offset + 3] = (across[offset + 3] ?? 0) + before;
                across[next] = (across[next] ?? 0) + after * c0;
                across[next + 1] = (across[next + 1] ?? 0) + after * c1;
                across[next + 2] = (across[next + 2] ?? 0) + after * c2;
                across[next + 3] = (across[next + 3] ?? 0) + after;
              } else if (channels === 1) {
                const code = codes[source] ?? 0;
                across[offset] = (across[offset] ?? 0) + before * code;
                across[offset + 1] = (across[offset + 1] ?? 0) + before;
                across[next] = (across[next] ?? 0) + after * code;
                across[next + 1] = (across[next + 1] ?? 0) + after;
              } else if (channels === 4) {
                const c0 = codes[source] ?? 0;
                const c1 = codes[source + 1] ?? 0;
                const c2 = codes[source + 2] ?? 0;
                const c3 = codes[source + 3] ?? 0;
                across[offset] = (across[offset] ?? 0) + before * c0;
                across[offset + 1] = (across[offset + 1] ?? 0) + before * c1;
                across[offset + 2] = (across[offset + 2] ?? 0) + before * c2;
                across[offset + 3] = (across[offset + 3] ?? 0) + before * c3;
                across[offset + 4] = (across[offset + 4] ?? 0) + before;
                across[next] = (across[next] ?? 0) + after * c0;
                across[next + 1] = (across[next + 1] ?? 0) + after * c1;
                across[next + 2] = (across[next + 2] ?? 0) + after * c2;
                across[next + 3] = (across[next + 3] ?? 0) + after * c3;
                across[next + 4] = (across[next + 4] ?? 0) + after;
              } else {
                for (let channel = 0; channel < channels; channel++) {
                  const code = codes[source + channel] ?? 0;
                  across[offset + channel] = (across[offset + channel] ?? 0) + before * code;
                  across[next + channel] = (across[next + channel] ?? 0) + after * code;
                }
                across[offset + channels] = (across[offset + channels] ?? 0) + before;
                across[next + channels] = (across[next + channels] ?? 0) + after;
              }
            } else {
              // A sample across the window's first or last edge: only the part inside the window is kept.
              for (let channel = 0; channel < channels; channel++) {
                const code = codes[source + channel] ?? 0;
                if (inside) {
                  across[offset + channel] = (across[offset + channel] ?? 0) + before * code;
                }
                if (nextInside) {
                  across[next + channel] = (across[next + channel] ?? 0) + after * code;
                }
              }
              if (inside) {
                across[offset + channels] = (across[offset + channels] ?? 0) + before;
              }
              if (nextInside) {
                across[next + channels] = (across[next + channels] ?? 0) + after;
              }
            }
          }
        }
        start = end;
      }
    } else {
      // A grid that enlarges across: a sample spans one cell or more, from floor(sample × columns / width) up to ceil((sample + 1) × columns / width).
      for (let sample = this.columns.start; sample < this.columns.end; sample++) {
        const at = sample - this.columns.start;
        const opacity = alpha === undefined ? 255 : (alpha[at] ?? 0);
        if (opacity === 0) {
          continue;
        }
        const sampleStart = sample * cellColumns;
        const sampleEnd = (sample + 1) * cellColumns;
        const from = Math.max(Math.floor(sampleStart / width), first);
        const to = Math.min(Math.ceil(sampleEnd / width), last);
        const source = at * channels;
        for (let cell = from; cell < to; cell++) {
          const weight = (Math.min(sampleEnd, (cell + 1) * width) - Math.max(sampleStart, cell * width)) * opacity;
          const offset = (cell - first) * stride;
          if (channels === 1) {
            across[offset] = (across[offset] ?? 0) + weight * (codes[source] ?? 0);
          } else if (channels === 3) {
            across[offset] = (across[offset] ?? 0) + weight * (codes[source] ?? 0);
            across[offset + 1] = (across[offset + 1] ?? 0) + weight * (codes[source + 1] ?? 0);
            across[offset + 2] = (across[offset + 2] ?? 0) + weight * (codes[source + 2] ?? 0);
          } else if (channels === 4) {
            across[offset] = (across[offset] ?? 0) + weight * (codes[source] ?? 0);
            across[offset + 1] = (across[offset + 1] ?? 0) + weight * (codes[source + 1] ?? 0);
            across[offset + 2] = (across[offset + 2] ?? 0) + weight * (codes[source + 2] ?? 0);
            across[offset + 3] = (across[offset + 3] ?? 0) + weight * (codes[source + 3] ?? 0);
          } else {
            for (let channel = 0; channel < channels; channel++) {
              across[offset + channel] = (across[offset + channel] ?? 0) + weight * (codes[source + channel] ?? 0);
            }
          }
          across[offset + channels] = (across[offset + channels] ?? 0) + weight;
        }
      }
    }
    // The vertical pass: the row's sums into each cell row it overlaps, weighted by the height they share.
    const rowStart = row * cellRows;
    const rowEnd = (row + 1) * cellRows;
    const from = Math.max(Math.floor(rowStart / height), window.rows.start);
    const to = Math.min(Math.ceil(rowEnd / height), window.rows.end);
    for (let cellRow = from; cellRow < to; cellRow++) {
      const weight = Math.min(rowEnd, (cellRow + 1) * height) - Math.max(rowStart, cellRow * height);
      const sums = this.#sums(cellRow);
      for (let index = 0; index < sums.length; index++) {
        sums[index] = (sums[index] ?? 0) + weight * (across[index] ?? 0);
      }
    }
    // Every cell row that ends within this sample row is finished.
    const finished = Math.min(Math.floor(((row + 1) * cellRows) / height), window.rows.end);
    while (this.#emitted < finished) {
      this.#emit(this.#emitted);
    }
  }

  /** Emits every cell row of the window not emitted yet, with what its samples gave so far, so that the rows samples never reached are transparent. */
  finish(): void {
    while (this.#emitted < this.#grid.window.rows.end) {
      this.#emit(this.#emitted);
    }
  }

  #sums(cellRow: number): Float64Array {
    for (const open of this.#open) {
      if (open.row === cellRow) {
        return open.sums;
      }
    }
    const sums = this.#spare.pop() ?? allocate(Float64Array, this.#across.length, 'the sums of a row of cells');
    sums.fill(0);
    this.#open.push({ row: cellRow, sums });
    return sums;
  }

  #emit(cellRow: number): void {
    const channels = this.#channels;
    const stride = this.#stride;
    let index = 0;
    while (index < this.#open.length && this.#open[index]?.row !== cellRow) {
      index++;
    }
    const sums = this.#open[index]?.sums;
    // A whole cell weighs width × height units of the horizontal pass times the 255 of an opaque sample.
    const whole = this.#width * this.#height * 255;
    const codes = this.#codes;
    const alpha = this.#alpha;
    for (let cell = 0; cell < alpha.length; cell++) {
      const weight = sums === undefined ? 0 : (sums[cell * stride + channels] ?? 0);
      alpha[cell] = Math.min(255, Math.floor((weight * 255) / whole + 0.5));
      for (let channel = 0; channel < channels; channel++) {
        codes[cell * channels + channel] =
          weight > 0 && sums !== undefined ? Math.min(255, Math.floor((sums[cell * stride + channel] ?? 0) / weight + 0.5)) : 0;
      }
    }
    if (sums !== undefined) {
      this.#open.splice(index, 1);
      this.#spare.push(sums);
    }
    this.#emitted = cellRow + 1;
    this.#sink(cellRow, codes, alpha);
  }
}
