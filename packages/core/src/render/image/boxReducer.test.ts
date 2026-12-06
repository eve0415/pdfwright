import type { CellGrid } from './boxReducer.ts';

import fc from 'fast-check';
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

  it('gives the bytes of three rows of cells of channels + 1 doubles and one row of codes and alpha bytes', () => {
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

    it('returns every sample unchanged, with its alpha, onto a grid of one cell a sample', () => {
      fc.assert(
        fc.property(image, ({ width, height, channels, codes, alpha }) => {
          const rows = codes.map((row, index) => ({ codes: row, alpha: alpha[index] ?? [] }));
          expect(reduce(width, height, wholeGrid(width, height), channels, rows)).toStrictEqual(rows.map((row, index) => ({ row: index, ...row })));
        }),
      );
    });

    it('reduces or enlarges an opaque constant image to the same constant in every cell', () => {
      fc.assert(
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
  });
});
