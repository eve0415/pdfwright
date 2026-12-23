import type { CellGrid } from './boxReducer.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { BoxReducer } from './boxReducer.ts';

interface CellRow {
  readonly row: number;
  readonly codes: ReadonlyArray<number>;
  readonly alpha: ReadonlyArray<number>;
}

interface SampleRow {
  readonly codes: ReadonlyArray<number>;
  readonly alpha?: ReadonlyArray<number>;
}

// A grid whose window is every cell.
const wholeGrid = (columns: number, rows: number): CellGrid => ({
  columns,
  rows,
  window: { columns: { start: 0, end: columns }, rows: { start: 0, end: rows } },
});

// A grid of four by three cells with the window given.
const windowed = (columns: { start: number; end: number }, rows: { start: number; end: number }): CellGrid => ({
  columns: 4,
  rows: 3,
  window: { columns, rows },
});

const sink = (): void => undefined;

// Sample (x, y), channel c, of the images the literal-code tests reduce: away from a plane, so that a misplaced weight moves a mean.
const sampleValue = (x: number, y: number, channel: number): number => (x * x * 7 + y * y * 13 + x * y * 3 + channel * 89 + x * 5) % 256;

// The cell rows a reducer emits for an image of sampleValue, every row given in order with only the columns the reducer reads, and the alpha of sample (x, y) from `alphaAt` when given.
const reduceImage = (width: number, height: number, grid: CellGrid, channels: number, alphaAt?: (x: number, y: number) => number): Array<CellRow> => {
  const emitted: Array<CellRow> = [];
  const reducer = new BoxReducer(width, height, grid, channels, (row, codes, alpha) => {
    emitted.push({ row, codes: [...codes], alpha: [...alpha] });
  });
  const columns = Array.from({ length: reducer.columns.end - reducer.columns.start }, (_, at) => reducer.columns.start + at);
  for (let row = 0; row < height; row++) {
    reducer.add(
      row,
      Uint8Array.from(columns.flatMap(x => Array.from({ length: channels }, (_, channel) => sampleValue(x, row, channel)))),
      alphaAt === undefined ? undefined : Uint8Array.from(columns.map(x => alphaAt(x, row))),
    );
  }
  reducer.finish();
  return emitted;
};

// The cell rows a reducer emits for `rows`, each copied as it arrives; `finish` is called after the rows given, which need not be all of them.
const reduce = (width: number, height: number, grid: CellGrid, channels: number, rows: ReadonlyArray<SampleRow | undefined>): Array<CellRow> => {
  const emitted: Array<CellRow> = [];
  const reducer = new BoxReducer(width, height, grid, channels, (row, codes, alpha) => {
    emitted.push({ row, codes: [...codes], alpha: [...alpha] });
  });
  for (const [index, row] of rows.entries()) {
    if (row !== undefined) {
      reducer.add(index, Uint8Array.from(row.codes), row.alpha === undefined ? undefined : Uint8Array.from(row.alpha));
    }
  }
  reducer.finish();
  return emitted;
};

// The length two spans share, each from its start up to but not including its end.
const shared = (start: number, end: number, otherStart: number, otherEnd: number): bigint =>
  BigInt(Math.max(0, Math.min(end, otherEnd) - Math.max(start, otherStart)));

// An independent area-weighted mean of every cell of the window, in exact integers: in units where a sample is columns × rows in area and a cell width × height, a cell's alpha is Σ area × alpha / (width × height) and its codes Σ area × alpha × code / Σ area × alpha, each rounded half up, and codes 0 where no sample shows.
const areaMean = (
  width: number,
  height: number,
  grid: CellGrid,
  channels: number,
  codes: ReadonlyArray<ReadonlyArray<number>>,
  alpha: ReadonlyArray<ReadonlyArray<number>>,
): Array<CellRow> => {
  const { window } = grid;
  const cellArea = BigInt(width * height);
  return Array.from({ length: window.rows.end - window.rows.start }, (_, rowAt) => {
    const row = window.rows.start + rowAt;
    const cellCodes: Array<number> = [];
    const cellAlpha: Array<number> = [];
    for (let cell = window.columns.start; cell < window.columns.end; cell++) {
      let shown = 0n;
      const sums = Array.from({ length: channels }, () => 0n);
      for (let y = 0; y < height; y++) {
        const down = shared(y * grid.rows, (y + 1) * grid.rows, row * height, (row + 1) * height);
        for (let x = 0; x < width; x++) {
          const weight = down * shared(x * grid.columns, (x + 1) * grid.columns, cell * width, (cell + 1) * width) * BigInt(alpha[y]?.[x] ?? 0);
          shown += weight;
          for (let channel = 0; channel < channels; channel++) {
            sums[channel] = (sums[channel] ?? 0n) + weight * BigInt(codes[y]?.[x * channels + channel] ?? 0);
          }
        }
      }
      cellAlpha.push(Number((2n * shown + cellArea) / (2n * cellArea)));
      cellCodes.push(...sums.map(sum => (shown > 0n ? Number((2n * sum + shown) / (2n * shown)) : 0)));
    }
    return { row, codes: cellCodes, alpha: cellAlpha };
  });
};

// A span of `count` cells, not empty.
const span = (count: number): fc.Arbitrary<{ start: number; end: number }> =>
  fc
    .tuple(fc.integer({ min: 0, max: count - 1 }), fc.integer({ min: 0, max: count - 1 }))
    .map(([one, other]) => ({ start: Math.min(one, other), end: Math.max(one, other) + 1 }));

describe('BoxReducer', () => {
  it('averages two by two samples into each cell', () => {
    // Cell 0 is (10 + 30 + 50 + 70) / 4 = 40 and cell 1 is (100 + 200 + 0 + 255) / 4 = 138.75.
    expect(reduce(4, 2, wholeGrid(2, 1), 1, [{ codes: [10, 30, 100, 200] }, { codes: [50, 70, 0, 255] }])).toStrictEqual([
      { row: 0, codes: [40, 139], alpha: [255, 255] },
    ]);
  });

  it('averages three by three samples of two channels into each cell', () => {
    // Channel 0: (0 + … + 80) / 9 = 40 and (200 + … + 255) / 9 = 235; channel 1 is each sample's channel 0 plus 1, so its means are 41 and 235.67.
    const rows = [
      [0, 10, 20, 200, 210, 220],
      [30, 40, 50, 230, 240, 250],
      [60, 70, 80, 255, 255, 255],
    ].map(values => ({ codes: values.flatMap(value => [value, Math.min(255, value + 1)]) }));
    expect(reduce(6, 3, wholeGrid(2, 1), 2, rows)).toStrictEqual([{ row: 0, codes: [40, 41, 235, 236], alpha: [255, 255] }]);
  });

  it('rounds a mean of exactly half a code up', () => {
    expect(reduce(2, 1, wholeGrid(1, 1), 1, [{ codes: [10, 11] }])).toStrictEqual([{ row: 0, codes: [11], alpha: [255] }]);
  });

  it('weights a sample split between two cells by the share of it each covers, across', () => {
    // Five samples onto two cells: each cell takes two whole samples and half of sample 2, weights 2, 2 and 1 in fifths of a cell.
    // Cell 0 is (2 × 10 + 2 × 20 + 91) / 5 = 30.2 and cell 1 is (91 + 2 × 200 + 2 × 100) / 5 = 138.2; equal weights would give 40.33 and 130.33.
    expect(reduce(5, 1, wholeGrid(2, 1), 1, [{ codes: [10, 20, 91, 200, 100] }])).toStrictEqual([{ row: 0, codes: [30, 138], alpha: [255, 255] }]);
  });

  it('weights a sample row split between two cell rows by the share of it each covers, down', () => {
    const rows = [10, 20, 91, 200, 100].map(value => ({ codes: [value] }));
    expect(reduce(1, 5, wholeGrid(1, 2), 1, rows)).toStrictEqual([
      { row: 0, codes: [30], alpha: [255] },
      { row: 1, codes: [138], alpha: [255] },
    ]);
  });

  it('repeats samples onto a larger grid, a cell over two samples taking each by its share, across', () => {
    // Two samples onto five cells: cell 2 lies half over each, (10 + 201) / 2 = 105.5.
    expect(reduce(2, 1, wholeGrid(5, 1), 1, [{ codes: [10, 201] }])).toStrictEqual([
      { row: 0, codes: [10, 10, 106, 201, 201], alpha: [255, 255, 255, 255, 255] },
    ]);
  });

  it('repeats sample rows onto a larger grid, down', () => {
    expect(reduce(1, 2, wholeGrid(1, 5), 1, [{ codes: [10] }, { codes: [201] }])).toStrictEqual([
      { row: 0, codes: [10], alpha: [255] },
      { row: 1, codes: [10], alpha: [255] },
      { row: 2, codes: [106], alpha: [255] },
      { row: 3, codes: [201], alpha: [255] },
      { row: 4, codes: [201], alpha: [255] },
    ]);
  });

  it("weights each sample's codes by its alpha, so a transparent sample adds nothing to the colour, and gives the cell its samples' mean alpha", () => {
    // Colour (51 × 100 + 204 × 250) / (51 + 204) = 220, where the plain mean of the visible samples is 175 and of all three 120; alpha (0 + 51 + 204) / 3 = 85.
    expect(reduce(3, 1, wholeGrid(1, 1), 1, [{ codes: [10, 100, 250], alpha: [0, 51, 204] }])).toStrictEqual([{ row: 0, codes: [220], alpha: [85] }]);
  });

  it('spreads the alpha of the rows given over the whole cell when finished early, and emits the rows never reached transparent', () => {
    // Six rows onto three cell rows, finished after three: cell row 1 has half its samples, alpha 255 / 2 = 127.5, and cell row 2 none.
    const rows = [{ codes: [40] }, { codes: [80] }, { codes: [120] }];
    expect(reduce(1, 6, wholeGrid(1, 3), 1, rows)).toStrictEqual([
      { row: 0, codes: [60], alpha: [255] },
      { row: 1, codes: [120], alpha: [128] },
      { row: 2, codes: [0], alpha: [0] },
    ]);
  });

  it('finishes a partial row and clears the sums for entirely skipped rows before the next sample', () => {
    const rows = [{ codes: [91] }, undefined, undefined, undefined, { codes: [207] }];
    expect(reduce(1, 5, wholeGrid(1, 3), 1, rows)).toStrictEqual([
      { row: 0, codes: [91], alpha: [153] },
      { row: 1, codes: [0], alpha: [0] },
      { row: 2, codes: [207], alpha: [153] },
    ]);
  });

  it("reads only the samples of the window's columns and emits only the window's rows", () => {
    // Eight by eight samples onto four by four cells, of which the window keeps columns 1 and 2 of row 2: sample columns 2 to 5 and rows 4 and 5.
    const grid: CellGrid = { columns: 4, rows: 4, window: { columns: { start: 1, end: 3 }, rows: { start: 2, end: 3 } } };
    const emitted: Array<CellRow> = [];
    const reducer = new BoxReducer(8, 8, grid, 1, (row, codes, alpha) => {
      emitted.push({ row, codes: [...codes], alpha: [...alpha] });
    });
    expect([reducer.columns, reducer.rows]).toStrictEqual([
      { start: 2, end: 6 },
      { start: 4, end: 6 },
    ]);
    // Sample (r, c) is 10r + c, given for columns 2 to 5 only; every row is given, in order, and the rows outside the window are 255.
    for (let row = 0; row < 8; row++) {
      const inside = row >= 4 && row < 6;
      reducer.add(
        row,
        Uint8Array.from([2, 3, 4, 5], column => (inside ? 10 * row + column : 255)),
        undefined,
      );
    }
    reducer.finish();
    // Cell (2, 1) is (42 + 43 + 52 + 53) / 4 = 47.5 and cell (2, 2) is (44 + 45 + 54 + 55) / 4 = 49.5.
    expect(emitted).toStrictEqual([{ row: 2, codes: [48, 50], alpha: [255, 255] }]);
  });

  it("reads the sample that partly covers the window's first cell when the window starts inside a sample, across", () => {
    // Nine samples onto five cells, of which the window keeps cells 2 and 3: in units where a sample is 5 long and a cell 9, the window spans 18 to 36, which starts inside sample 3 (15 to 20) and ends inside sample 7 (35 to 40), so it reads samples 3 to 7, floor(2 × 9 / 5) = 3 up to ceil(4 × 9 / 5) = 8.
    const grid: CellGrid = { columns: 5, rows: 1, window: { columns: { start: 2, end: 4 }, rows: { start: 0, end: 1 } } };
    const emitted: Array<CellRow> = [];
    const reducer = new BoxReducer(9, 1, grid, 1, (row, codes, alpha) => {
      emitted.push({ row, codes: [...codes], alpha: [...alpha] });
    });
    expect([reducer.columns, reducer.rows]).toStrictEqual([
      { start: 3, end: 8 },
      { start: 0, end: 1 },
    ]);
    // Samples 3 to 7 are 30, 90, 160, 220 and 60. Cell 2 (18 to 27) takes 2 units of sample 3, 5 of sample 4 and 2 of sample 5: (2 × 30 + 5 × 90 + 2 × 160) / 9 = 830 / 9 = 92.2.
    // Cell 3 (27 to 36) takes 3 units of sample 5, 5 of sample 6 and 1 of sample 7: (3 × 160 + 5 × 220 + 60) / 9 = 1,640 / 9 = 182.2. Without sample 3, cell 2 would be (5 × 90 + 2 × 160) / 7 = 110 at alpha 255 × 7 / 9 = 198.
    reducer.add(0, Uint8Array.of(30, 90, 160, 220, 60), undefined);
    reducer.finish();
    expect(emitted).toStrictEqual([{ row: 0, codes: [92, 182], alpha: [255, 255] }]);
  });

  it("reads the sample row that partly covers the window's last cell row when the window ends inside a sample row, down", () => {
    // Nine sample rows onto five cell rows, of which the window keeps rows 1 and 2: in units where a sample row is 5 long and a cell row 9, the window spans 9 to 27, which starts inside sample row 1 (5 to 10) and ends inside sample row 5 (25 to 30), so it reads sample rows 1 to 5, floor(9 / 5) = 1 up to ceil(3 × 9 / 5) = 6.
    const grid: CellGrid = { columns: 1, rows: 5, window: { columns: { start: 0, end: 1 }, rows: { start: 1, end: 3 } } };
    const emitted: Array<CellRow> = [];
    const reducer = new BoxReducer(1, 9, grid, 1, (row, codes, alpha) => {
      emitted.push({ row, codes: [...codes], alpha: [...alpha] });
    });
    expect([reducer.columns, reducer.rows]).toStrictEqual([
      { start: 0, end: 1 },
      { start: 1, end: 6 },
    ]);
    // Every row is given, in order; rows 1 to 5 are 20, 70, 130, 180 and 240, and the rows outside the window are 250 and 10.
    for (const [row, code] of [250, 20, 70, 130, 180, 240, 10, 10, 10].entries()) {
      reducer.add(row, Uint8Array.of(code), undefined);
    }
    reducer.finish();
    // Cell row 1 (9 to 18) takes 1 unit of row 1, 5 of row 2 and 3 of row 3: (20 + 5 × 70 + 3 × 130) / 9 = 760 / 9 = 84.4.
    // Cell row 2 (18 to 27) takes 2 units of row 3, 5 of row 4 and 2 of row 5: (2 × 130 + 5 × 180 + 2 × 240) / 9 = 1,640 / 9 = 182.2. Without row 5, cell row 2 would be (2 × 130 + 5 × 180) / 7 = 165.7 at alpha 255 × 7 / 9 = 198.
    expect(emitted).toStrictEqual([
      { row: 1, codes: [84], alpha: [255] },
      { row: 2, codes: [182], alpha: [255] },
    ]);
  });

  // The codes of these shapes were recorded from the reducer that looked up each sample's cells by division, so that its horizontal pass can change without the comparison becoming one with itself.
  describe('codes of reductions across', () => {
    it('reduces 8 samples of 3 channels onto 2 cells, each sample ending on or before a cell edge', () => {
      expect(reduceImage(8, 2, wholeGrid(2, 1), 3)).toStrictEqual([{ row: 0, codes: [41, 130, 155, 135, 160, 121], alpha: [255, 255] }]);
    });

    it('reduces 13 by 3 samples of 4 channels onto 5 by 2 cells, samples split across cell edges', () => {
      expect(reduceImage(13, 3, wholeGrid(5, 2), 4)).toStrictEqual([
        { row: 0, codes: [19, 108, 197, 30, 110, 179, 71, 121, 119, 130, 140, 130, 141, 138, 109, 152, 119, 136, 127, 130], alpha: [255, 255, 255, 255, 255] },
        { row: 1, codes: [57, 146, 195, 68, 145, 162, 93, 156, 126, 136, 133, 137, 118, 128, 152, 129, 159, 84, 101, 104], alpha: [255, 255, 255, 255, 255] },
      ]);
    });

    it('reduces 11 samples onto 10 cells, where nearly every sample starts in the cell after the one before', () => {
      expect(reduceImage(11, 1, wholeGrid(10, 1), 1)).toStrictEqual([
        { row: 0, codes: [1, 17, 49, 98, 163, 105, 87, 202, 124, 225], alpha: [255, 255, 255, 255, 255, 255, 255, 255, 255, 255] },
      ]);
    });

    it('reduces 7 by 2 samples of 5 channels onto 3 cells', () => {
      expect(reduceImage(7, 2, wholeGrid(3, 1), 5)).toStrictEqual([
        { row: 0, codes: [18, 107, 196, 29, 118, 93, 182, 88, 104, 156, 130, 109, 162, 141, 102], alpha: [255, 255, 255] },
      ]);
    });

    it('places the opaque samples after a transparent one in their own cells when the transparent one starts past a cell edge', () => {
      // Seven samples onto six cells: in units where a sample is 6 long and a cell 7, sample 3 (alpha 0) spans 18 to 24 and starts past the edge at 14, and sample 4 starts past the edge at 21.
      const alpha = [200, 90, 255, 0, 255, 255, 40];
      expect(reduceImage(7, 1, wholeGrid(6, 1), 3, x => alpha[x] ?? 0)).toStrictEqual([
        { row: 0, codes: [1, 90, 179, 26, 115, 204, 38, 127, 216, 132, 221, 54, 181, 87, 103, 116, 73, 162], alpha: [184, 137, 146, 146, 255, 71] },
      ]);
    });

    it('reads the samples that partly cover a window starting and ending inside a sample', () => {
      // Thirteen samples onto five cells, of which the window keeps cells 1 to 3: in units where a sample is 5 long and a cell 13, the window spans 13 to 52, inside sample 2 (10 to 15) and sample 10 (50 to 55).
      const grid: CellGrid = { columns: 5, rows: 3, window: { columns: { start: 1, end: 4 }, rows: { start: 1, end: 2 } } };
      expect(reduceImage(13, 4, grid, 3)).toStrictEqual([{ row: 1, codes: [140, 170, 91, 129, 139, 140, 107, 137, 147], alpha: [255, 255, 255] }]);
    });

    it('reduces 7 by 2 samples of 4 channels, some transparent, onto one cell', () => {
      const alpha = [0, 255, 30, 0, 255, 120, 0];
      expect(reduceImage(7, 2, wholeGrid(1, 1), 4, (x, y) => alpha[(x + y) % 7] ?? 0)).toStrictEqual([{ row: 0, codes: [84, 149, 116, 95], alpha: [94] }]);
    });

    it('enlarges 3 by 2 samples onto 8 by 3 cells, each sample spanning cells, in a window starting and ending inside a sample', () => {
      // In units where a sample is 8 long and a cell 3, the window's cells 1 to 6 span 3 to 21, inside sample 0 (0 to 8) and sample 2 (16 to 24).
      const grid: CellGrid = { columns: 8, rows: 3, window: { columns: { start: 1, end: 7 }, rows: { start: 0, end: 3 } } };
      const alpha = [
        [255, 0, 160],
        [90, 255, 255],
      ];
      expect(reduceImage(3, 2, grid, 1, (x, y) => alpha[y]?.[x] ?? 0)).toStrictEqual([
        { row: 0, codes: [0, 0, 0, 0, 38, 38], alpha: [255, 170, 0, 0, 107, 160] },
        { row: 1, codes: [3, 10, 28, 28, 45, 50], alpha: [173, 158, 128, 128, 181, 208] },
        { row: 2, codes: [13, 22, 28, 28, 47, 57], alpha: [90, 145, 255, 255, 255, 255] },
      ]);
    });
  });

  it('splits equal four-channel runs at changes in alpha and at the edges of a cropped grid', () => {
    const grid: CellGrid = { columns: 5, rows: 1, window: { columns: { start: 1, end: 4 }, rows: { start: 0, end: 1 } } };
    const codes = Array.from({ length: 17 }, (_, x) => [20, 180, 73, x < 9 ? 5 : 251]).flat();
    const alpha = [0, 0, 0, 90, 90, 90, 90, 90, 255, 255, 255, 255, 0, 0, 0, 0, 0];
    const expected = areaMean(17, 1, grid, 4, [codes], [alpha]);
    for (const offset of [0, 1]) {
      const emitted: Array<CellRow> = [];
      const reducer = new BoxReducer(17, 1, grid, 4, (row, samples, opacity) => {
        emitted.push({ row, codes: [...samples], alpha: [...opacity] });
      });
      const { start, end } = reducer.columns;
      const samples = new Uint8Array(offset + (end - start) * 4).subarray(offset);
      samples.set(codes.slice(start * 4, end * 4));
      reducer.add(0, samples, Uint8Array.from(alpha.slice(start, end)));
      reducer.finish();
      expect(emitted).toStrictEqual(expected);
    }
  });

  it('reserves the bytes of three rows of cells of channels + 1 doubles and one row of codes and alpha bytes', () => {
    // 3 × 5 × 4 × 8 + 5 × 4 and 3 × 1 × 2 × 8 + 1 × 2.
    expect([BoxReducer.bytes(5, 3), BoxReducer.bytes(1, 1)]).toStrictEqual([500, 50]);
  });

  describe('the constructor', () => {
    it('accepts a window reaching the last cell of the grid', () => {
      const reducer = new BoxReducer(8, 6, windowed({ start: 0, end: 4 }, { start: 0, end: 3 }), 1, sink);
      expect([reducer.columns, reducer.rows]).toStrictEqual([
        { start: 0, end: 8 },
        { start: 0, end: 6 },
      ]);
    });

    it.each([
      ['a window one column past the grid', windowed({ start: 0, end: 5 }, { start: 0, end: 3 })],
      ['a window one row past the grid', windowed({ start: 0, end: 4 }, { start: 0, end: 4 })],
      ['a window starting before the grid', windowed({ start: -1, end: 4 }, { start: 0, end: 3 })],
      ['an empty window', windowed({ start: 2, end: 2 }, { start: 0, end: 3 })],
    ])('throws RangeError for %s', (_, grid) => {
      expect(() => new BoxReducer(8, 6, grid, 1, sink)).toThrow(RangeError);
    });

    it('throws RangeError for no samples or no channels', () => {
      const grid = windowed({ start: 0, end: 4 }, { start: 0, end: 3 });
      expect(() => new BoxReducer(0, 6, grid, 1, sink)).toThrow(RangeError);
      expect(() => new BoxReducer(8, 6, grid, 0, sink)).toThrow(RangeError);
    });
  });

  describe('properties', () => {
    const image = fc
      .record({ width: fc.integer({ min: 1, max: 6 }), height: fc.integer({ min: 1, max: 6 }), channels: fc.integer({ min: 1, max: 4 }) })
      .chain(({ width, height, channels }) =>
        fc.record({
          width: fc.constant(width),
          height: fc.constant(height),
          channels: fc.constant(channels),
          codes: fc.array(fc.array(fc.integer({ min: 0, max: 255 }), { minLength: width * channels, maxLength: width * channels }), {
            minLength: height,
            maxLength: height,
          }),
          alpha: fc.array(fc.array(fc.integer({ min: 1, max: 255 }), { minLength: width, maxLength: width }), { minLength: height, maxLength: height }),
        }),
      );

    it('returns every sample unchanged, with its alpha, onto a grid of one cell a sample', async () => {
      await fc.assert(
        fc.property(image, ({ width, height, channels, codes, alpha }) => {
          const rows = codes.map((row, index) => ({ codes: row, alpha: alpha[index] ?? [] }));
          expect(reduce(width, height, wholeGrid(width, height), channels, rows)).toStrictEqual(rows.map((row, index) => ({ row: index, ...row })));
        }),
      );
    });

    it('reduces or enlarges an opaque constant image to the same constant in every cell', async () => {
      await fc.assert(
        fc.property(
          fc.integer({ min: 1, max: 12 }),
          fc.integer({ min: 1, max: 12 }),
          fc.integer({ min: 1, max: 12 }),
          fc.integer({ min: 1, max: 12 }),
          fc.array(fc.integer({ min: 0, max: 255 }), { minLength: 1, maxLength: 3 }),
          (width, height, columns, cellRows, constant) => {
            const channels = constant.length;
            const rows = Array.from({ length: height }, () => ({ codes: Array.from({ length: width }, () => constant).flat() }));
            expect(reduce(width, height, wholeGrid(columns, cellRows), channels, rows)).toStrictEqual(
              Array.from({ length: cellRows }, (_, row) => ({
                row,
                codes: Array.from({ length: columns }, () => constant).flat(),
                alpha: Array.from({ length: columns }, () => 255),
              })),
            );
          },
        ),
      );
    });

    it('gives the area-weighted mean of the samples, rounded half up, over sizes, grids that reduce or enlarge, alpha and windows', async () => {
      const reduction = fc
        .record({
          width: fc.integer({ min: 1, max: 14 }),
          height: fc.integer({ min: 1, max: 5 }),
          columns: fc.integer({ min: 1, max: 14 }),
          rows: fc.integer({ min: 1, max: 5 }),
          channels: fc.integer({ min: 1, max: 5 }),
          opaque: fc.boolean(),
        })
        .chain(({ width, height, columns, rows, channels, opaque }) =>
          fc.record({
            width: fc.constant(width),
            height: fc.constant(height),
            channels: fc.constant(channels),
            opaque: fc.constant(opaque),
            grid: fc.record({ columns: fc.constant(columns), rows: fc.constant(rows), window: fc.record({ columns: span(columns), rows: span(rows) }) }),
            codes: fc.array(fc.array(fc.integer({ min: 0, max: 255 }), { minLength: width * channels, maxLength: width * channels }), {
              minLength: height,
              maxLength: height,
            }),
            // Alpha 0 and 255 as often as any other value, so that transparent samples land on every kind of position.
            alpha: fc.array(fc.array(fc.oneof(fc.constant(0), fc.constant(255), fc.integer({ min: 0, max: 255 })), { minLength: width, maxLength: width }), {
              minLength: height,
              maxLength: height,
            }),
          }),
        );
      await fc.assert(
        fc.property(reduction, ({ width, height, channels, opaque, grid, codes, alpha }) => {
          const emitted: Array<CellRow> = [];
          const reducer = new BoxReducer(width, height, grid, channels, (row, cellCodes, cellAlpha) => {
            emitted.push({ row, codes: [...cellCodes], alpha: [...cellAlpha] });
          });
          const { start, end } = reducer.columns;
          for (const [row, values] of codes.entries()) {
            reducer.add(
              row,
              Uint8Array.from(values.slice(start * channels, end * channels)),
              opaque ? undefined : Uint8Array.from((alpha[row] ?? []).slice(start, end)),
            );
          }
          reducer.finish();
          const used = opaque ? codes.map(() => Array.from({ length: width }, () => 255)) : alpha;
          expect(emitted).toStrictEqual(areaMean(width, height, grid, channels, codes, used));
        }),
      );
    });
  });
});
