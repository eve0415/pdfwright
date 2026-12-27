import type { Quad } from '../../content/clip.ts';
import type { CoverEvent } from '../../content/contentEvents.ts';
import type { PlateGroup } from '../../content/graphicsState.ts';
import type { PlateSet } from '../../content/plates.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { Clip, rectanglePath } from '../../content/clip.ts';
import { ALL_PLATES, THE_PAGE } from '../../content/plates.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { IDENTITY } from '../../number/matrix.ts';
import { inOperationOf } from '../../testing/inOperation.ts';

import { CoverIndex, quadBounds } from './coverIndex.ts';

const fill = (
  rectangle: CoverEvent['rectangle'],
  sequence = 0,
  clip = Clip.NONE,
  { replaces = ALL_PLATES, group }: Partial<Pick<CoverEvent, 'replaces' | 'group'>> = {},
): CoverEvent => ({
  rectangle,
  clip,
  inks: 0,
  replaces,
  group,
  sequence,
  context: { sources: [{ kind: 'page' }], colour: 'used' },
});

const [C, M, Y, K] = [0b0001, 0b0010, 0b0100, 0b1000];

// An isolated group in which the events from `begin` lie.
const isolated = (begin: number, parent?: PlateGroup): PlateGroup => ({
  parent,
  begin,
  isolated: true,
  knockout: false,
  blendMode: 'Normal',
  additive: false,
  converted: false,
});

// Whether the fills added to an index replace every one of the plates at a point.
const hides = (index: CoverIndex, x: number, y: number, plates: PlateSet = ALL_PLATES): boolean => index.replaced(x, y, plates) !== 0;

const BOUNDS = { left: 0, bottom: 0, right: 100, top: 100 };

// Queries a point repeatedly; the index refuses more than 4,000,000 comparisons over its life.
const queries = (index: CoverIndex, [x, y]: readonly [number, number], count: number): Array<boolean> =>
  Array.from({ length: count }, () => hides(index, x, y));

// Whether one fill added to an index over BOUNDS hides the point.
const hiddenByOne = (rectangle: CoverEvent['rectangle'], [x, y]: readonly [number, number]): boolean => {
  const index = new CoverIndex(BOUNDS, 1);
  index.add(fill(rectangle));
  return hides(index, x, y);
};

// 10,000 glyphs over BOUNDS give one-unit cells. Each fill shares the cell of (12.5, 12.5), but starts right of the point, so that a query there compares it and finds it does not paint the point.
const missesInCell = (index: CoverIndex, count: number, replaces = ALL_PLATES): void => {
  for (let sequence = 0; sequence < count; sequence++) {
    index.add(fill([12.75 + sequence / 1_000_000, 10.25, 17.75, 17.75], sequence, Clip.NONE, { replaces }));
  }
};

describe('cover index', () => {
  it('takes the plates that fills over a point replace together, though another fill of the same rectangle was added first', () => {
    const index = new CoverIndex(BOUNDS, 1);
    index.add(fill([0, 0, 50, 50], 3, Clip.NONE, { replaces: C }));
    index.add(fill([0, 0, 50, 50], 2, Clip.NONE, { replaces: M }));
    index.add(fill([0, 0, 90, 20], 1, Clip.NONE, { replaces: Y }));
    const left = (): Array<PlateSet> => [index.left(25, 10, 0b1111), index.left(25, 30, 0b1111), index.left(75, 10, 0b1111), index.left(75, 30, 0b1111)];
    expect(left()).toStrictEqual([K, Y | K, C | M | K, 0b1111]);
    // What the fills replace is the plates asked about where some do so together, and none where one of them is left.
    expect([index.replaced(25, 10, C | Y), index.replaced(25, 30, C | Y), index.replaced(25, 10, C | K)]).toStrictEqual([C | Y, 0, 0]);
    index.add(fill([0, 0, 100, 25], 0));
    expect(left()).toStrictEqual([0, Y | K, 0, 0b1111]);
    expect([index.replaced(25, 10, C | Y), index.replaced(25, 10, C | K)]).toStrictEqual([C | Y, ALL_PLATES]);
  });

  describe('of fills that replace only some plates', () => {
    // 17,000,000 comparisons if each query compared each fill, past the 16,000,000 after which such fills hide nothing more.
    const [FILLS, QUERIES] = [10_000, 1700];

    it('compares a point with one fill of those over it that replace the same plates', () => {
      const index = new CoverIndex(BOUNDS, 10_000);
      for (let sequence = 0; sequence < FILLS; sequence++) {
        index.add(fill([sequence / 1_000_000, 0, 100, 100], sequence, Clip.NONE, { replaces: C }));
      }
      expect(Array.from({ length: QUERIES }, () => index.left(50, 50, C | K))).toStrictEqual(Array.from({ length: QUERIES }, () => K));
      expect(hides(index, 50, 50, C)).toBe(true);
    });

    it('does not compare a point with fills that replace none of the plates asked about, nor with any where they cannot replace all of them together', () => {
      const index = new CoverIndex(BOUNDS, 10_000);
      missesInCell(index, FILLS, C);
      index.add(fill([10, 10, 20, 20], FILLS, Clip.NONE, { replaces: K }));
      const asked = Array.from({ length: QUERIES }, () => [index.left(12.5, 12.5, K), index.replaced(12.5, 12.5, K), index.replaced(12.5, 12.5, C | M)]);
      expect(asked).toStrictEqual(Array.from({ length: QUERIES }, () => [0, K, 0]));
    });

    it('takes them to hide nothing more once they have been compared 16,000,000 times, and still finds a fill that replaces every plate', () => {
      const index = new CoverIndex(BOUNDS, 10_000);
      missesInCell(index, 2000, C);
      index.add(fill([50, 50, 60, 60], 2000, Clip.NONE, { replaces: C }));
      index.add(fill([70, 70, 80, 80], 2001));
      // Each query compares the 2000 misses, so that 7,999 of them leave room for one comparison more, and 8,000 do not.
      const missed = Array.from({ length: 7999 }, () => index.replaced(12.5, 12.5, C));
      expect([new Set(missed), hides(index, 55, 55, C)]).toStrictEqual([new Set([0]), true]);
      expect([hides(index, 12.5, 12.5, C), hides(index, 55, 55, C), index.left(55, 55, C), hides(index, 75, 75, C)]).toStrictEqual([false, false, C, true]);
    });

    it('takes a fill of a 65th set of plates to hide nothing', () => {
      const index = new CoverIndex(BOUNDS, 1);
      // Every plate, which is the first set, and 62 others before the last two.
      index.add(fill([0, 0, 100, 100], 0));
      for (let set = 1; set <= 62; set++) {
        index.add(fill([0, 0, 1, 1], set, Clip.NONE, { replaces: set << 5 }));
      }
      const [last, past] = [1 << 12, 1 << 13];
      index.add(fill([0, 0, 200, 200], 63, Clip.NONE, { replaces: last }));
      index.add(fill([0, 0, 200, 200], 64, Clip.NONE, { replaces: past }));
      const alone = new CoverIndex(BOUNDS, 1);
      alone.add(fill([0, 0, 200, 200], 64, Clip.NONE, { replaces: past }));
      expect([index.replaced(50, 50, last), index.replaced(50, 50, past), alone.replaced(50, 50, past)]).toStrictEqual([last, ALL_PLATES, past]);
    });
  });

  // ISO 32000-1:2008, 11.4.5: an isolated group is composited as one object, whatever its content overprints.
  it('takes a fill in an isolated group to replace every plate of what comes before the group, and its own of what is in it', () => {
    const [outer, second] = [isolated(20), isolated(60)];
    const inner = isolated(30, outer);
    const index = new CoverIndex(BOUNDS, 1);
    const at = (sequence: number, x: number): PlateSet => {
      index.enter(sequence);
      return index.left(x, 50, 0b1111);
    };
    index.add(fill([60, 0, 100, 100], 65, Clip.NONE, { replaces: Y, group: second }));
    const inSecond = at(62, 80);
    index.add(fill([0, 0, 40, 100], 50, Clip.NONE, { replaces: C, group: outer }));
    const inOuter = [at(45, 80), at(45, 20)];
    index.add(fill([0, 0, 20, 100], 40, Clip.NONE, { replaces: M, group: inner }));
    const inInner = [at(35, 80), at(35, 30), at(35, 10)];
    const beforeInner = [at(25, 30), at(25, 10)];
    const beforeOuter = [at(10, 80), at(10, 50), at(10, 30), at(10, 10)];
    expect([inSecond, inOuter, inInner, beforeInner, beforeOuter]).toStrictEqual([
      C | M | K,
      [0, M | Y | K],
      [0, M | Y | K, Y | K],
      [M | Y | K, 0],
      [0, 0b1111, 0, 0],
    ]);
  });

  it('counts the fills in a group alone where it is asked about one', () => {
    const outer = isolated(20);
    const inner = isolated(30, outer);
    const index = new CoverIndex(BOUNDS, 1);
    index.add(fill([0, 0, 100, 100], 60, Clip.NONE, { replaces: C }));
    index.add(fill([0, 0, 60, 100], 50, Clip.NONE, { replaces: C, group: outer }));
    index.add(fill([0, 0, 30, 100], 40, Clip.NONE, { replaces: C, group: inner }));
    index.enter(35);
    expect([10, 50, 90].map(x => [undefined, outer, inner].map(group => index.left(x, 50, THE_PAGE | C, group)))).toStrictEqual([
      [0, 0, 0],
      [0, 0, THE_PAGE | C],
      [0, THE_PAGE | C, THE_PAGE | C],
    ]);
  });

  it(
    'does not repeat comparisons for identical fills',
    inOperationOf(() => {
      const index = new CoverIndex(BOUNDS, 4000);
      const clip = Clip.NONE.intersect(rectanglePath([10, 10, 20, 20], IDENTITY), 'nonzero');
      for (let sequence = 0; sequence < 40_000; sequence++) {
        index.add(fill([0, 0, 100, 100], sequence, clip));
      }
      const hidden = Array.from({ length: 200 }, () => hides(index, 50, 50));
      expect([hidden.every(value => !value)]).toStrictEqual([true]);
    }),
  );

  it('omits wide fills from queries outside their coarse bands', () => {
    // 2001 distinct fills read by each of 2001 queries would be 4,004,001 comparisons, past the limit, so a query must not read the bands it lies outside.
    const index = new CoverIndex(BOUNDS, 4000);
    for (let sequence = 0; sequence < 2001; sequence++) {
      index.add(fill([10, 10, 90 + sequence / 1_000_000, 90], sequence));
    }
    expect([queries(index, [0, 0], 2001).every(value => !value), hides(index, 50, 50)]).toStrictEqual([true, true]);
  });

  it('keeps a tall narrow fill in the column bands, away from queries beside it in its rows', () => {
    // [40, 0, 45, 100] spans 4 of 64 columns and every row, too many cells for the grid; read by queries in its rows it would pass the comparison limit.
    const index = new CoverIndex(BOUNDS, 4000);
    for (let sequence = 0; sequence < 2001; sequence++) {
      index.add(fill([40, 0, 45 + sequence / 1_000_000, 100], sequence));
    }
    expect([queries(index, [60, 50], 2001).every(value => !value), hides(index, 42, 50)]).toStrictEqual([true, true]);
  });

  it('finds a wide or a tall fill from queries in its first and last bands', () => {
    // Each fill spans every column or row and bands 0 to 6 of 64 the other way; the bands are 100 / 64 = 1.5625 wide.
    const index = new CoverIndex(BOUNDS, 4000);
    index.add(fill([0, 0, 100, 10]));
    index.add(fill([90, 0, 100, 100]));
    expect([
      hides(index, 50, 0.5),
      hides(index, 50, 9.9),
      hides(index, 50, 10.5),
      hides(index, 99.9, 50),
      hides(index, 90.1, 50),
      hides(index, 89.5, 50),
    ]).toStrictEqual([true, true, false, true, true, false]);
  });

  it(
    'bounds comparisons when many large fills overlap a query but their clips exclude it',
    inOperationOf(() => {
      const index = new CoverIndex(BOUNDS, 4000);
      const clip = Clip.NONE.intersect(rectanglePath([10, 10, 80, 80], IDENTITY), 'nonzero');
      for (let sequence = 0; sequence < 2001; sequence++) {
        index.add(fill([0, 0, 100 + sequence / 1_000_000, 100], sequence, clip));
      }
      expect(() => {
        for (let query = 0; query < 2001; query++) {
          hides(index, 0, 0);
        }
      }).toThrow(ResourceLimitError);
      expect(() => {
        for (let query = 0; query < 2001; query++) {
          hides(index, 0, 0);
        }
      }).toThrow(expect.objectContaining({ reason: 'cover-comparisons' }));
    }),
  );

  it('keeps fills spanning 64 cells in the grid and charges band queries up to the comparison limit', () => {
    // 10,000 glyphs in these bounds give one-unit cells. The short fills span 8 × 8 cells and the wide fills span 65 × 1 cells.
    const grid = new CoverIndex(BOUNDS, 10_000);
    const band = new CoverIndex(BOUNDS, 10_000);
    for (let sequence = 0; sequence < 2000; sequence++) {
      const offset = sequence / 1_000_000;
      grid.add(fill([10.25 + offset, 10.25, 17.75, 17.75], sequence));
      band.add(fill([10.25 + offset, 12.25, 74.75, 12.75], sequence));
    }
    // The point is outside all the fills, but each band query tests all 2,000 wide fills. The grid queries test none.
    expect(queries(grid, [90, 12.5], 2001)).toStrictEqual(Array.from({ length: 2001 }, () => false));
    expect(queries(band, [90, 12.5], 2000)).toStrictEqual(Array.from({ length: 2000 }, () => false));
    expect(() => hides(band, 90, 12.5)).toThrow(ResourceLimitError);
    expect(() => hides(band, 90, 12.5)).toThrow(expect.objectContaining({ reason: 'cover-comparisons' }));
  });

  it('ends a query at the first fill that paints the point, having compared the fills before it', () => {
    // A query compares the 1999 misses and then the first of the two fills over the point, 2000 comparisons, so that 2000 queries reach the limit exactly. Comparing the second fill too would pass the limit before the 2000th query.
    const index = new CoverIndex(BOUNDS, 10_000);
    missesInCell(index, 1999);
    index.add(fill([10.25, 10.25, 17.75, 17.75], 1999));
    index.add(fill([10.25 + 1 / 1_000_000, 10.25, 17.75, 17.75], 2000));
    expect(queries(index, [12.5, 12.5], 2000)).toStrictEqual(Array.from({ length: 2000 }, () => true));
    expect(() => hides(index, 12.5, 12.5)).toThrow(expect.objectContaining({ reason: 'cover-comparisons' }));
  });

  it('reads no band when a fill in the point’s cell paints it', () => {
    // The wide fill lies in the row bands and the tall fill in the column bands, both over the point; reading either after the cell's 2000 fills would pass the limit before the 2000th query.
    const index = new CoverIndex(BOUNDS, 10_000);
    missesInCell(index, 1999);
    index.add(fill([10.25, 10.25, 17.75, 17.75], 1999));
    index.add(fill([10.25, 12.25, 74.75, 12.75], 2000));
    index.add(fill([12.25, 10.25, 12.75, 74.75], 2001));
    expect(queries(index, [12.5, 12.5], 2000)).toStrictEqual(Array.from({ length: 2000 }, () => true));
    expect(() => hides(index, 12.5, 12.5)).toThrow(expect.objectContaining({ reason: 'cover-comparisons' }));
  });

  it(
    'counts a fill only where its clip is known to contain the point',
    inOperationOf(() => {
      const clips = [Clip.NONE, Clip.NONE.intersect(rectanglePath([0, 0, 5, 5], IDENTITY), 'nonzero'), Clip.NONE.intersectUnknown()];
      expect(
        clips.map(clip => {
          const index = new CoverIndex(BOUNDS, 1);
          index.add(fill([10, 10, 20, 20], 0, clip));
          return hides(index, 15, 15);
        }),
      ).toStrictEqual([true, false, false]);
    }),
  );

  it('counts a point within 10⁻⁶ of a fill’s edge as covered, and one further out as not', () => {
    // 100 glyphs over 100 by 100 give cells 10 wide, so the fill's edges lie on cell edges and a point just past them lies in the next cell.
    const index = new CoverIndex(BOUNDS, 100);
    index.add(fill([10, 10, 20, 20]));
    expect([hides(index, 20 + 5e-7, 15), hides(index, 20 + 2e-6, 15), hides(index, 10 - 5e-7, 15), hides(index, 15, 10 - 2e-6)]).toStrictEqual([
      true,
      false,
      true,
      false,
    ]);
  });

  it('keeps a fill that starts within 10⁻⁶ outside the bounds', () => {
    const index = new CoverIndex(BOUNDS, 1);
    index.add(fill([100 + 5e-7, 10, 120, 20]));
    expect(hides(index, 100, 15)).toBe(true);
  });

  it('keeps a fill that starts exactly 10⁻⁶ outside the bounds on any side, for a point on that edge of the bounds', () => {
    expect([
      hiddenByOne([100 + 1e-6, 10, 120, 20], [100, 15]),
      hiddenByOne([-20, 10, -1e-6, 20], [0, 15]),
      hiddenByOne([10, 100 + 1e-6, 20, 120], [15, 100]),
      hiddenByOne([10, -20, 20, -1e-6], [15, 0]),
    ]).toStrictEqual([true, true, true, true]);
  });

  it('skips a fill that starts further outside the bounds, even for a point inside its rectangle', () => {
    // Callers bound the index by every box they will query, so a fill wholly outside the bounds can hide nothing they ask about.
    const index = new CoverIndex(BOUNDS, 1);
    index.add(fill([100.01, 10, 120, 20]));
    expect(hides(index, 110, 15)).toBe(false);
  });

  it.each([
    ['across', { left: -1e308, bottom: 0, right: 1e308, top: 100 }],
    ['up', { left: 0, bottom: -1e308, right: 100, top: 1e308 }],
  ])(
    'keeps fills when the bounds span more %s than a number can hold',
    inOperationOf((_, bounds) => {
      // The width or height of these bounds overflows to Infinity, which no cell size divides into a count of cells.
      const index = new CoverIndex(bounds, 3);
      index.add(fill([10, 10, 20, 20]));
      index.add(fill([-1e308, -1e308, 1e308, 1e308], 1, Clip.NONE.intersect(rectanglePath([50, 50, 60, 60], IDENTITY), 'nonzero')));
      expect([hides(index, 15, 15), hides(index, 30, 15), hides(index, 55, 55), hides(index, 70, 70)]).toStrictEqual([true, false, true, false]);
    }),
  );

  it('keeps a fill whose edges lie at the extremes of bounds that overflow, for points at those extremes too', () => {
    const index = new CoverIndex({ left: -1e308, bottom: 0, right: 1e308, top: 100 }, 3);
    index.add(fill([-1e308, 0, 1e308, 50]));
    expect([hides(index, -1e308, 25), hides(index, 0, 25), hides(index, 1e308, 25), hides(index, 1e308, 75)]).toStrictEqual([true, true, true, false]);
  });

  it(
    'keeps the same rectangle again when it is painted under another clip',
    inOperationOf(() => {
      // The first fill's clip excludes the query point; the second, under no clip, covers it.
      const index = new CoverIndex(BOUNDS, 1);
      const clip = Clip.NONE.intersect(rectanglePath([60, 60, 70, 70], IDENTITY), 'nonzero');
      index.add(fill([10, 10, 50, 50], 0, clip));
      index.add(fill([10, 10, 50, 50], 1));
      expect(hides(index, 20, 20)).toBe(true);
    }),
  );

  it('builds one cell over bounds without area and finds the fill covering them', () => {
    const point = new CoverIndex({ left: 5, bottom: 5, right: 5, top: 5 }, 10);
    point.add(fill([0, 0, 10, 10]));
    const line = new CoverIndex({ left: 0, bottom: 5, right: 100, top: 5 }, 10);
    line.add(fill([40, 0, 50, 10]));
    expect([hides(point, 5, 5), hides(line, 45, 5), hides(line, 60, 5)]).toStrictEqual([true, true, false]);
  });

  it('bounds the quads whose coordinates are all finite, or gives undefined when none are', () => {
    const square: Quad = [10, 20, 30, 20, 30, 40, 10, 40];
    // The square gives the left and top edges, and the turned quad's third corner the right edge and its second corner the bottom edge.
    const turned: Quad = [52, 3, 58, -5, 60, 9, 45, 2];
    // A quad with one coordinate that is not finite is skipped whole, so its finite coordinates (x 50, y 0) do not widen the bounds either.
    expect([
      quadBounds([]),
      quadBounds([square, turned]),
      quadBounds([square, [50, 0, Number.NaN, 20, 30, 40, 10, 40]]),
      quadBounds([square, [50, 0, 30, 20, 30, Infinity, 10, 40]]),
      quadBounds([[Number.NaN, 0, 1, 0, 1, 1, 0, 1]]),
    ]).toStrictEqual([
      undefined,
      { left: 10, bottom: -5, right: 60, top: 40 },
      { left: 10, bottom: 20, right: 30, top: 40 },
      { left: 10, bottom: 20, right: 30, top: 40 },
      undefined,
    ]);
  });
});

const TOLERANCE = 1e-6;

const inside = ([left, bottom, right, top]: CoverEvent['rectangle'], x: number, y: number): boolean =>
  x >= left - TOLERANCE && x <= right + TOLERANCE && y >= bottom - TOLERANCE && y <= top + TOLERANCE;

// Integer coordinates, so that points often fall on edges and cell boundaries; small rectangles go to the grid's cells, wide ones to its row bands and tall ones to its column bands, and any may reach past the bounds or lie outside them. fast-check keeps an array to about ten items unless its size is raised.
const rectangleOf = (maxWidth: number, maxHeight: number): fc.Arbitrary<CoverEvent['rectangle']> =>
  fc
    .tuple(
      fc.integer({ min: -20, max: 120 }),
      fc.integer({ min: -20, max: 120 }),
      fc.integer({ min: 0, max: maxWidth }),
      fc.integer({ min: 0, max: maxHeight }),
    )
    .map(([left, bottom, width, height]) => [left, bottom, left + width, bottom + height] as const);

describe('properties', () => {
  const rectangle = fc.oneof(
    { arbitrary: rectangleOf(12, 12), weight: 4 },
    { arbitrary: rectangleOf(120, 12), weight: 1 },
    { arbitrary: rectangleOf(12, 120), weight: 1 },
    { arbitrary: rectangleOf(120, 120), weight: 1 },
  );
  const scene = fc.record({
    width: fc.integer({ min: 0, max: 100 }),
    height: fc.integer({ min: 0, max: 100 }),
    count: fc.integer({ min: 1, max: 400 }),
    rectangles: fc.array(rectangle, { maxLength: 30, size: 'max' }),
    points: fc.array(fc.tuple(fc.double({ min: 0, max: 1, noNaN: true }), fc.double({ min: 0, max: 1, noNaN: true })), {
      minLength: 1,
      maxLength: 40,
      size: 'max',
    }),
  });

  it('hides a point inside the bounds exactly when some fill’s rectangle contains it', async () => {
    await fc.assert(
      fc.property(scene, ({ width, height, count, rectangles, points }) => {
        const index = new CoverIndex({ left: 0, bottom: 0, right: width, top: height }, count);
        for (const [sequence, rectangle] of rectangles.entries()) {
          index.add(fill(rectangle, sequence));
        }
        const at = points.map(([u, v]) => [Math.round(u * width * 4) / 4, Math.round(v * height * 4) / 4] as const);
        expect(at.map(([x, y]) => hides(index, x, y))).toStrictEqual(at.map(([x, y]) => rectangles.some(rectangle => inside(rectangle, x, y))));
      }),
    );
  });
});
