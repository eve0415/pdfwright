import type { Bounds, FillRule, FlatPath, Point } from './path.ts';
import type { CoverageMode } from './scan.ts';

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { ResourceLimitError } from '../error/resourceLimitError.ts';

import { RenderMemory } from './renderMemory.ts';
import { rectangleCoverage, scanCoverage } from './scan.ts';

const polygon = (start: Point, ...points: ReadonlyArray<Point>): FlatPath['subpaths'][number] => ({ start, points, closed: false });
const point = (x: number, y: number): Point => ({ x, y });
const rectangle = (l: number, t: number, r: number, b: number): FlatPath['subpaths'][number] => polygon(point(l, t), point(r, t), point(r, b), point(l, b));

const draw = (subpaths: FlatPath['subpaths'], band: Bounds, fillRule: FillRule = 'nonzero', mode: CoverageMode = 'accumulate'): Array<number> => {
  const output = new Uint8Array((band.right - band.left) * (band.bottom - band.top)).fill(77);
  scanCoverage({ fillRule, subpaths }, band, output, new RenderMemory(), mode);
  return [...output];
};

it('integrates fractional edges into an offset band and clears unwritten pixels', () => {
  expect(draw([rectangle(10.25, 2, 12.5, 3.5)], { left: 10, top: 1, right: 13, bottom: 5 })).toStrictEqual([0, 0, 0, 191, 255, 128, 96, 128, 64, 0, 0, 0]);
});

it('includes winding from edges left of the band and integrates a diagonal across cells', () => {
  const triangle = polygon(point(-2, 0), point(2, 0), point(2, 2));
  expect(draw([triangle], { left: 0, top: 0, right: 3, bottom: 2 })).toStrictEqual([255, 255, 0, 64, 191, 0]);
});

it('distinguishes nonzero and even-odd for equally oriented nested contours', () => {
  const nested = [rectangle(0, 0, 3, 3), rectangle(1, 1, 2, 2)];
  const band = { left: 0, top: 0, right: 3, bottom: 3 };
  expect(draw(nested, band)).toStrictEqual([255, 255, 255, 255, 255, 255, 255, 255, 255]);
  expect(draw(nested, band, 'even-odd')).toStrictEqual([255, 255, 255, 255, 0, 255, 255, 255, 255]);
});

it('distinguishes the fill rules where a self-intersecting contour winds twice', () => {
  const contour = polygon(point(0, 0), point(3, 0), point(3, 3), point(0, 3), point(0, 0), point(1, 1), point(4, 1), point(4, 4), point(1, 4), point(1, 1));
  const band = { left: 0, top: 0, right: 4, bottom: 4 };
  expect(draw([contour], band)).toStrictEqual([255, 255, 255, 0, 255, 255, 255, 255, 255, 255, 255, 255, 0, 255, 255, 255]);
  expect(draw([contour], band, 'even-odd')).toStrictEqual([255, 255, 255, 0, 255, 0, 0, 255, 255, 0, 0, 255, 0, 255, 255, 255]);
});

it('fills a crossing with opposite winding on the two sides', () => {
  const contour = polygon(point(0, 0), point(2, 2), point(0, 2), point(2, 0));
  const band = { left: 0, top: 0, right: 2, bottom: 2 };
  expect(draw([contour], band)).toStrictEqual([128, 128, 128, 128]);
  expect(draw([contour], band, 'even-odd')).toStrictEqual([128, 128, 128, 128]);
});

// Pixels are covered by the area the path encloses, so a path that encloses none covers nothing. This is a known difference from ISO 32000-1:2008, 10.6.4, whose scan conversion rule marks every pixel the boundary of a filled region passes through, so that a region of zero width or height still paints a line one pixel wide.
it('gives zero area to coincident and horizontal geometry, a known difference from the scan conversion rule of ISO 32000-1:2008, 10.6.4', () => {
  expect(draw([polygon(point(1, 0), point(1, 0), point(2, 0))], { left: 0, top: 0, right: 3, bottom: 1 })).toStrictEqual([0, 0, 0]);
});

it('preserves diagonal coverage when the band crops the left and right ends', () => {
  const shape = [polygon(point(-1, 0), point(3, 0), point(3, 1))];
  const reverseSlope = [polygon(point(-1, 0), point(3, 0), point(-1, 1))];
  const band = { left: 0, top: 0, right: 2, bottom: 1 };
  expect(draw(shape, band)).toStrictEqual([96, 159]);
  expect(draw(reverseSlope, band)).toStrictEqual([159, 96]);
});

it('folds even-odd coverage where windings one and two share pixels', () => {
  const nested = [rectangle(0, 0, 3, 1), rectangle(0.25, 0, 1.75, 1)];
  const band = { left: 0, top: 0, right: 3, bottom: 1 };
  expect(draw(nested, band, 'even-odd')).toStrictEqual([64, 64, 255]);
  expect(draw(nested, band, 'even-odd', 'overlapping')).toStrictEqual([64, 64, 255]);
});

it('applies the fill rule before integrating overlapping intervals', () => {
  const first = rectangle(0.125, 0.25, 0.625, 0.75);
  const second = rectangle(0.375, 0.25, 0.875, 0.75);
  const reversed = polygon(second.start, ...second.points.toReversed());
  const band = { left: 0, top: 0, right: 1, bottom: 1 };
  expect(draw([first, second], band, 'nonzero', 'overlapping')).toStrictEqual([96]);
  expect(draw([first, second], band, 'even-odd', 'overlapping')).toStrictEqual([64]);
  expect(draw([first, reversed], band, 'nonzero', 'overlapping')).toStrictEqual([64]);
  expect(draw([first, reversed], band, 'even-odd', 'overlapping')).toStrictEqual([64]);
});

const turn = (a: Point, b: Point, c: Point): number => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);

const chain = (ordered: ReadonlyArray<Point>): Array<Point> => {
  const result: Array<Point> = [];
  for (const p of ordered) {
    let a = result.at(-2);
    let b = result.at(-1);
    while (a !== undefined && b !== undefined && turn(a, b, p) <= 0) {
      result.pop();
      a = result.at(-2);
      b = result.at(-1);
    }
    result.push(p);
  }
  return result.slice(0, -1);
};

const hull = (points: ReadonlyArray<Point>): Array<Point> => {
  const sorted = points.toSorted((a, b) => a.x - b.x || a.y - b.y);
  return [...chain(sorted), ...chain(sorted.toReversed())];
};

const convex = fc
  .uniqueArray(
    fc.tuple(fc.integer({ min: -43, max: 78 }), fc.integer({ min: -43, max: 78 })).map(([x, y]) => point(x / 16, y / 16)),
    { minLength: 6, maxLength: 16, selector: ({ x, y }) => `${String(x)},${String(y)}` },
  )
  .map(hull)
  .filter(points => points.length >= 4);

// Clip the polygon against the four sides of one pixel, then integrate the resulting polygon by the shoelace formula.
const cut = (input: ReadonlyArray<Point>, distance: (p: Point) => number): Array<Point> => {
  const clipped: Array<Point> = [];
  for (const [i, a] of input.entries()) {
    const b = input[i + 1] ?? input[0];
    if (b === undefined) {
      continue;
    }
    const da = distance(a);
    const db = distance(b);
    if (da >= 0) {
      clipped.push(a);
    }
    if (da < 0 !== db < 0) {
      const t = da / (da - db);
      clipped.push(point(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t));
    }
  }
  return clipped;
};

const areaInPixel = (points: ReadonlyArray<Point>, x: number, y: number): number => {
  let clipped: ReadonlyArray<Point> = points;
  for (const side of [(p: Point) => p.x - x, (p: Point) => x + 1 - p.x, (p: Point) => p.y - y, (p: Point) => y + 1 - p.y]) {
    clipped = cut(clipped, side);
  }
  let twiceArea = 0;
  for (const [i, a] of clipped.entries()) {
    const b = clipped[i + 1] ?? clipped[0];
    if (b !== undefined) {
      twiceArea += a.x * b.y - a.y * b.x;
    }
  }
  return Math.abs(twiceArea) / 2;
};

describe('properties', () => {
  // rectangleCoverage gives the byte the scan gives a pixel of a fill of the rectangle from the origin in each mode, without scanning it; 10 + 0.5 / 255 puts the right side where rounding the part of the height right of it decides the byte, 1 rather than 0; a bottom of 3.52 puts 33 of a row's 64 sample midpoints above it, which overlapping mode counts as 131 where the row's height gives 133; 1.0078125 puts the bottom on the row's first midpoint, which lies outside it.
  it.each(['accumulate', 'overlapping'] as const)('gives each pixel a rectangle from the origin reaches the coverage the %s scan gives it', mode => {
    fc.assert(
      fc.property(fc.double({ min: 0.001, max: 40, noNaN: true }), fc.double({ min: 0.001, max: 40, noNaN: true }), (right, bottom) => {
        const columns = Math.ceil(right);
        const rows = Math.ceil(bottom);
        const each = Array.from({ length: columns * rows }, (_, index) => rectangleCoverage(right, bottom, index % columns, Math.floor(index / columns), mode));
        expect(each).toStrictEqual(draw([rectangle(0, 0, right, bottom)], { left: 0, top: 0, right: columns, bottom: rows }, 'nonzero', mode));
      }),
      {
        examples: [
          [10.001960784313725, 5],
          [10.71, 11.899999999999999],
          [2.6, 1.5],
          [10, 3.52],
          [2.6, 1.0078125],
        ],
      },
    );
  });

  it('gives the last row of a rectangle from the origin the coverage of the mode it is scanned in', () => {
    expect([rectangleCoverage(10, 3.52, 4, 3, 'accumulate'), rectangleCoverage(10, 3.52, 4, 3, 'overlapping')]).toStrictEqual([133, 131]);
  });

  const band = { left: -2, top: -2, right: 5, bottom: 5 };
  const width = band.right - band.left;
  const height = band.bottom - band.top;

  it('matches the clipped area in every pixel of a convex polygon', () => {
    fc.assert(
      fc.property(convex, points => {
        const [start, ...rest] = points;
        if (start === undefined) {
          throw new Error('Expected a convex polygon.');
        }
        const coverage = draw([polygon(start, ...rest)], band);
        const errors = coverage.map((level, i) => {
          const area = areaInPixel(points, band.left + i - width * Math.floor(i / width), band.top + Math.floor(i / width));
          // A byte rounds by half a level, plus at most one fixed-point unit per polygon edge.
          return Math.max(0, Math.abs(level - 255 * area) - (0.5 + (255 * points.length) / 4_294_967_296));
        });
        expect(errors).toStrictEqual(Array.from({ length: width * height }, () => 0));
      }),
    );
  });

  it.each<CoverageMode>(['accumulate', 'overlapping'])('keeps tile and band coverage invariant for a crossing contour in %s mode', mode => {
    fc.assert(
      fc.property(convex, fc.integer({ min: 0, max: 2 }), (points, inset) => {
        const [a, b, c, ...rest] = points;
        if (a === undefined || b === undefined || c === undefined) {
          throw new Error('Expected vertices for a crossing.');
        }
        // Swapping two neighbours of a convex polygon makes a pair of its diagonals cross.
        const shape = [polygon(a, c, b, ...rest), rectangle(-0.625, -0.375, 3.125, 2.625)];
        const full = draw(shape, band, 'even-odd', mode);
        const reversed = shape.map(({ start, points: vertices }) => polygon(start, ...vertices.toReversed()));
        expect(draw(reversed, band, 'even-odd', mode)).toStrictEqual(full);
        for (let step = 1; step <= height; step++) {
          const strips: Array<number> = [];
          for (let top = band.top; top < band.bottom; top += step) {
            strips.push(...draw(shape, { ...band, top, bottom: Math.min(top + step, band.bottom) }, 'even-odd', mode));
          }
          expect(strips).toStrictEqual(full);
        }
        const tile = { left: band.left + inset, top: band.top + 1, right: band.right - 1, bottom: band.bottom - 1 };
        const cropped: Array<number> = [];
        for (let row = tile.top; row < tile.bottom; row++) {
          const start = (row - band.top) * width + tile.left - band.left;
          cropped.push(...full.slice(start, start + tile.right - tile.left));
        }
        expect(draw(shape, tile, 'even-odd', mode)).toStrictEqual(cropped);
      }),
    );
  });
});

it('counts explicit closes toward the scan segment limit', () => {
  const band = { left: 0, top: 0, right: 1, bottom: 1 };
  const closed = { ...rectangle(0, 0, 1, 1), closed: true };
  const single = { start: point(0, 0), points: [], closed: true };
  const at = [closed, ...Array.from({ length: 65_532 }, () => single)];
  expect(draw(at, band)).toStrictEqual([255]);
  const beyond = () => draw([...at, single], band);
  expect(beyond).toThrow(ResourceLimitError);
  expect(beyond).toThrow(expect.objectContaining({ reason: 'render-path-segments' }));
});

it('orders crossing positions on both sides of zero in a dense sub-scanline', () => {
  const strip = rectangle(-1.75, -0.5, 0.875, 0.5);
  const opposite = polygon(strip.start, ...strip.points.toReversed());
  const subpaths = [rectangle(-1.25, -0.25, 1.25, 0.25)];
  for (let i = 0; i < 160; i++) {
    subpaths.push(strip, opposite);
  }
  const band = { left: -2, top: -1, right: 2, bottom: 1 };
  expect(draw(subpaths, band, 'nonzero', 'overlapping')).toStrictEqual([16, 64, 64, 16, 16, 64, 64, 16]);
});

it('preserves an endpoint close to a fixed-point rounding boundary', () => {
  const unit = 4_294_967_296;
  const x = 1 - 1 / unit;
  const y = (0.5 - Number.EPSILON) / unit;
  const shape = [polygon(point(0, 0), point(x, 0), point(x, y), point(0, 1))];
  expect(draw(shape, { left: 0, top: 0, right: 1, bottom: 1 })).toStrictEqual([127]);
});

it('keeps the exact endpoint of an edge that finishes at the left crop', () => {
  const y = (0.5 - Number.EPSILON) / 4_294_967_296;
  const shape = [polygon(point(-1, 1), point(0, y), point(1, 1))];
  expect(draw(shape, { left: 0, top: 0, right: 1, bottom: 1 })).toStrictEqual([128]);
});

// The vertex lies exactly on the first sub-scanline midpoint of row 1, where one edge ends and the next begins.
const vertexOnSample = polygon(point(0.5, 0.25), point(3.5, 1 + 0.5 / 64), point(0.5, 3.5));

it.each<FillRule>(['nonzero', 'even-odd'])('counts an edge that ends or begins on a sub-scanline once beside another subpath under %s', fillRule => {
  const band = { left: 0, top: 0, right: 6, bottom: 4 };
  const right = rectangle(4.25, 0.5, 5.75, 2.5);
  const reversed = polygon(right.start, ...right.points.toReversed());
  const alone = draw([vertexOnSample], band, fillRule, 'overlapping');
  // The subpaths share no pixel column, so each column keeps the coverage of the subpath in it.
  for (const second of [right, reversed]) {
    const separate = draw([second], band, fillRule, 'overlapping');
    const expected = alone.map((level, i) => (i % 6 < 4 ? level : (separate[i] ?? 0)));
    expect(draw([vertexOnSample, second], band, fillRule, 'overlapping')).toStrictEqual(expected);
  }
  expect(alone).toStrictEqual([88, 127, 62, 7, 0, 0, 128, 255, 204, 27, 0, 0, 128, 170, 10, 0, 0, 0, 37, 1, 0, 0, 0, 0]);
});

// The overlapping scan of `subpaths` over the 4 by 2 band at a gauge of `maxRenderBytes`.
const overlappingScan = (subpaths: FlatPath['subpaths'], maxRenderBytes: number): Array<number> => {
  const output = new Uint8Array(8);
  scanCoverage({ fillRule: 'nonzero', subpaths }, { left: 0, top: 0, right: 4, bottom: 2 }, output, new RenderMemory({ maxRenderBytes }), 'overlapping');
  return [...output];
};

// The rectangle alone, and with a second rectangle below the band, whose two vertical edges reach none of the band's rows.
const scanAlone = (maxRenderBytes: number): Array<number> => overlappingScan([rectangle(0.5, 0.25, 3.5, 1.75)], maxRenderBytes);
const scanWithBelow = (maxRenderBytes: number): Array<number> => overlappingScan([rectangle(0.5, 0.25, 3.5, 1.75), rectangle(0.5, 5, 3.5, 6)], maxRenderBytes);

it('reserves the overlapping scan columns, its crossing order buckets and a crossing record for each nonhorizontal edge', () => {
  // Four columns of eight bytes, 257 four-byte bucket starts and one eight-byte key, and 128 bytes for each of the rectangle's two vertical edges.
  expect(scanAlone(4 * 8 + 1036 + 2 * 128)).toStrictEqual([96, 191, 191, 96, 96, 191, 191, 96]);
  const under = (): Array<number> => scanAlone(4 * 8 + 1036 + 2 * 128 - 1);
  expect(under).toThrow(ResourceLimitError);
  expect(under).toThrow(expect.objectContaining({ reason: 'max-render-bytes' }));
});

it('reserves no crossing record for an edge outside the rows the path covers in the band', () => {
  expect(scanWithBelow(4 * 8 + 1036 + 2 * 128)).toStrictEqual([96, 191, 191, 96, 96, 191, 191, 96]);
  expect(() => scanWithBelow(4 * 8 + 1036 + 2 * 128 - 1)).toThrow(expect.objectContaining({ reason: 'max-render-bytes' }));
});

// One subpath of ten vertical edges from y = 0 to 1 at the given x in turn, joined by horizontal edges: all ten begin on the first sample and are taken in this order.
const comb = (xs: ReadonlyArray<number>): FlatPath['subpaths'] => {
  const points = xs.flatMap((x, i) => (i % 2 === 0 ? [point(x, 0), point(x, 1)] : [point(x, 1), point(x, 0)]));
  const [start = point(0, 0), ...rest] = points;
  return [polygon(start, ...rest)];
};

interface SortedScan {
  readonly sorts: Array<number>;
  readonly coverage: Array<number>;
}

// The full sorts the overlapping scan reports, with the number of crossings each sorts, and the coverage it writes.
const scanSorting = (subpaths: FlatPath['subpaths'], band: Bounds): SortedScan => {
  const sorts: Array<number> = [];
  const output = new Uint8Array((band.right - band.left) * (band.bottom - band.top));
  scanCoverage({ fillRule: 'nonzero', subpaths }, band, output, new RenderMemory(), 'overlapping', crossings => {
    sorts.push(crossings);
  });
  return { sorts, coverage: [...output] };
};

describe('ordering the crossings of the overlapping scan', () => {
  const band = { left: 0, top: 0, right: 10, bottom: 1 };
  const columns = [255, 0, 255, 0, 255, 0, 255, 0, 255, 0];

  it('sorts in full once insertion has made four moves per crossing, and reports the crossings it sorts', () => {
    // 40 inversions among ten crossings.
    expect(scanSorting(comb([4, 9, 8, 7, 6, 5, 3, 2, 1, 0]), band)).toStrictEqual({ sorts: [10], coverage: columns });
  });

  it('keeps the crossings in order by insertion one move under the allowance', () => {
    // 39 inversions among ten crossings.
    expect(scanSorting(comb([4, 9, 8, 7, 6, 5, 2, 3, 1, 0]), band)).toStrictEqual({ sorts: [], coverage: columns });
  });

  it('does not reorder coincident vertical edges whose interpolated x would round differently', () => {
    // 64 rectangles between x = 0.1 and 0.7, all from y = 0 and each ending at its own y below 2: the 128 edges enter in subpath order and are sorted once.
    const strips = Array.from({ length: 64 }, (_, i) => rectangle(0.1, 0, 0.7, 2 - (0.05 * i) / 64));
    expect(scanSorting(strips, { left: 0, top: 0, right: 1, bottom: 2 })).toStrictEqual({ sorts: [128], coverage: [153, 153] });
  });

  // Whether the scan skips the rows between the shapes or samples them is not seen here: both write the same coverage and sort nothing.
  it('writes no coverage on the rows between two shapes and the coverage of the next shape from the row where its edges begin', () => {
    const shapes = [rectangle(0.5, 0.25, 1, 0.75), rectangle(0, 2.5, 1, 3.25)];
    expect(scanSorting(shapes, { left: 0, top: 0, right: 1, bottom: 5 })).toStrictEqual({ sorts: [], coverage: [64, 0, 128, 64, 0] });
  });
});
