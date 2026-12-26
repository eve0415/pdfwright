import type { Bounds, FillRule, FlatPath, Point } from './path.ts';
import type { CoverageMode } from './scan.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { ResourceLimitError } from '../error/resourceLimitError.ts';

import { RenderMemory } from './renderMemory.ts';
import { rectangleCoverage, scanCoverage, thinRowMidpoint } from './scan.ts';

const polygon = (start: Point, ...points: ReadonlyArray<Point>): FlatPath['subpaths'][number] => ({ start, points, closed: false });
const point = (x: number, y: number): Point => ({ x, y });
const rectangle = (l: number, t: number, r: number, b: number): FlatPath['subpaths'][number] => polygon(point(l, t), point(r, t), point(r, b), point(l, b));

const draw = (subpaths: FlatPath['subpaths'], band: Bounds, fillRule: FillRule = 'nonzero', mode: CoverageMode = 'accumulate'): Array<number> => {
  const output = new Uint8Array((band.right - band.left) * (band.bottom - band.top));
  scanCoverage({ fillRule, subpaths }, band, output, new RenderMemory(), mode);
  return [...output];
};

it('integrates fractional edges into an offset band', () => {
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

// The coordinates from `min` to `max` sixteenths of a pixel.
const sixteenths = (min: number, max: number): fc.Arbitrary<number> => fc.integer({ min, max }).map(value => value / 16);

describe('properties', () => {
  // Sides drawn from a grid of sixteenths, so that they are spread over the pixels: fast-check draws doubles spread over their representations, almost all of them a hair from 0.
  // rectangleCoverage gives the byte the scan gives a pixel of a fill of the rectangle from the origin in each mode, without scanning it; 10 + 0.5 / 255 puts the right side where rounding the part of the height right of it decides the byte, 1 rather than 0; a bottom of 3.52 puts 33 of a row's 64 sample midpoints above it, which overlapping mode counts as 131 where the row's height gives 133; 1.0078125 puts the bottom on the row's first midpoint, which lies outside it.
  it.each(['accumulate', 'overlapping'] as const)('gives each pixel a rectangle from the origin reaches the coverage the %s scan gives it', async mode => {
    await fc.assert(
      fc.property(sixteenths(1, 640), sixteenths(1, 640), (right, bottom) => {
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

  it('matches the clipped area in every pixel of a convex polygon', async () => {
    await fc.assert(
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

  it.each<CoverageMode>(['accumulate', 'overlapping'])('keeps tile and band coverage invariant for a crossing contour in %s mode', async mode => {
    await fc.assert(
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

  it.each<CoverageMode>(['accumulate', 'overlapping'])('fills any axis-aligned rectangle identically to the general %s edge scan', async mode => {
    const coord = sixteenths(-64, 128);
    await fc.assert(
      fc.property(coord, coord, coord, coord, fc.constantFrom<FillRule>('nonzero', 'even-odd'), (x0, y0, x1, y1, fillRule) => {
        const left = Math.min(x0, x1);
        const right = Math.max(x0, x1);
        const top = Math.min(y0, y1);
        const bottom = Math.max(y0, y1);
        const fast = [rectangle(left, top, right, bottom)];
        // Five vertices make rectangle() decline, forcing the general edge scan over the same horizontal and vertical edges.
        const general = [polygon(point(left, top), point(left / 2 + right / 2, top), point(right, top), point(right, bottom), point(left, bottom))];
        const thin = thinRowMidpoint(bottom);
        const fastOut = new Uint8Array(width * height);
        const generalOut = new Uint8Array(width * height);
        scanCoverage({ fillRule, subpaths: fast }, band, fastOut, new RenderMemory(), mode, undefined, thin);
        scanCoverage({ fillRule, subpaths: general }, band, generalOut, new RenderMemory(), mode, undefined, thin);
        expect([...fastOut]).toStrictEqual([...generalOut]);
      }),
      {
        examples: [
          [0.125, 0.25, 0.625, 0.75, 'nonzero'],
          [-3, -3, 10, 10, 'even-odd'],
          [1, 1, 2, 1.005, 'nonzero'],
          // Interpolation at the row boundaries rounds the left side, which decides the byte.
          [1.5000000001164153, 0, 2, 7, 'nonzero'],
        ],
      },
    );
  });
});

it('refuses a band past the pixel limit and a buffer that does not match its band, before it writes anything', () => {
  const band = { left: 0, top: 0, right: 2, bottom: 2 };
  const path: FlatPath = { fillRule: 'nonzero', subpaths: [rectangle(0, 0, 2, 2)] };
  const output = new Uint8Array(5);
  const past = (): void => {
    scanCoverage(path, band, new Uint8Array(4), new RenderMemory({ maxPixels: 3 }), 'accumulate');
  };
  const short = (): void => {
    scanCoverage(path, band, new Uint8Array(3), new RenderMemory(), 'accumulate');
  };
  const long = (): void => {
    scanCoverage(path, band, output, new RenderMemory({ maxPixels: 4 }), 'accumulate');
  };
  expect(past).toThrow(expect.objectContaining({ reason: 'max-render-pixels' }));
  expect(short).toThrow(RangeError);
  expect(long).toThrow(RangeError);
  expect([...output]).toStrictEqual([0, 0, 0, 0, 0]);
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
  scanCoverage({ fillRule: 'nonzero', subpaths }, band, output, new RenderMemory(), 'overlapping', {
    sort: crossings => {
      sorts.push(crossings);
    },
    edges: () => undefined,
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

describe('the pieces of edges a scan reports before it cuts them', () => {
  const small = { left: 0, top: 0, right: 4, bottom: 4 };
  // More than 16,384 cells, which accumulate mode scans one row at a time.
  const large = { left: 0, top: 0, right: 200, bottom: 100 };
  const triangle = polygon(point(0.5, 0.5), point(3.5, 2.5), point(0.5, 2.5));

  it.each<{
    readonly path: string;
    readonly subpaths: FlatPath['subpaths'];
    readonly band: Bounds;
    readonly mode: CoverageMode;
    readonly edges: Array<number>;
  }>([
    // The slanted side reaches 3 rows and 4 columns, the upright one 3 rows and 1 column, and the level one takes no piece.
    { path: 'a triangle', subpaths: [triangle], band: small, mode: 'accumulate', edges: [3 + 3 + 3] },
    { path: 'the triangle in overlapping mode', subpaths: [triangle], band: small, mode: 'overlapping', edges: [] },
    // Within the band the slanted side reaches rows 1 to 3 and columns 2 and 3, of the 6 rows and 6 columns it crosses, and the upright one, left of the band, rows 1 to 3.
    {
      path: 'a triangle that leaves the band',
      subpaths: [polygon(point(-1, 1), point(5, 1), point(-1, 7))],
      band: { left: 2, top: 0, right: 4, bottom: 4 },
      mode: 'accumulate',
      edges: [3 + 1 + 3],
    },
    { path: 'a rectangle on whole pixels, filled without its edges', subpaths: [rectangle(1, 1, 3, 4)], band: small, mode: 'accumulate', edges: [] },
    { path: 'a rectangle with sides inside a pixel', subpaths: [rectangle(1.5, 1, 3, 4)], band: small, mode: 'accumulate', edges: [2 * 3] },
    // Two slanted sides over 100 rows and 199 or 200 columns: from 0 to 199.5, and back to 1.
    {
      path: 'a triangle scanned one row at a time',
      subpaths: [polygon(point(0, 0), point(199.5, 100), point(1, 0))],
      band: large,
      mode: 'accumulate',
      edges: [100 + 199 + (100 + 198)],
    },
  ])('are those of $path', ({ subpaths, band, mode, edges }) => {
    const reported: Array<number> = [];
    const output = new Uint8Array((band.right - band.left) * (band.bottom - band.top));
    scanCoverage({ fillRule: 'nonzero', subpaths }, band, output, new RenderMemory(), mode, {
      sort: () => undefined,
      edges: steps => {
        reported.push(steps);
      },
    });
    expect(reported).toStrictEqual(edges);
  });
});

// The accumulate scan as it integrates a whole box of cells at once, kept here as the reference for boxes of any size: each edge adds its pieces to the box's cells, and each row sums its cells from the left.
const UNIT = 4_294_967_296;
const nearest = (value: number): number => Math.floor(value + 0.5);
const fixedHeight = (a: number, b: number): number => Math.abs(nearest(b * UNIT) - nearest(a * UNIT));

const interpolatedX = (top: Point, bottom: Point, y: number): number => {
  const t = (y - top.y) / (bottom.y - top.y);
  return top.x * (1 - t) + bottom.x * t;
};

const referenceAccumulate = (path: FlatPath, band: Bounds): Array<number> => {
  const xs = path.subpaths.flatMap(({ start, points }) => [start.x, ...points.map(p => p.x)]);
  const ys = path.subpaths.flatMap(({ start, points }) => [start.y, ...points.map(p => p.y)]);
  const box = {
    left: Math.max(band.left, Math.floor(Math.min(...xs))),
    top: Math.max(band.top, Math.floor(Math.min(...ys))),
    right: Math.min(band.right, Math.ceil(Math.max(...xs))),
    bottom: Math.min(band.bottom, Math.ceil(Math.max(...ys))),
  };
  const stride = band.right - band.left;
  const output = Array.from({ length: stride * (band.bottom - band.top) }, () => 0);
  const width = box.right - box.left;
  if (width <= 0 || box.bottom <= box.top) {
    return output;
  }
  const cells = new Float64Array(width * (box.bottom - box.top));
  const add = (index: number, delta: number): void => {
    cells[index] = (cells[index] ?? 0) + delta;
  };
  const addCell = (row: number, column: number, area: number, cover: number): void => {
    add(row + column, area);
    if (column + 1 < width) {
      add(row + column + 1, cover - area);
    }
  };
  const addRow = (row: number, leftX: number, leftY: number, rightX: number, rightY: number, sign: number): void => {
    if (leftX >= box.right) {
      return;
    }
    if (rightX <= box.left) {
      add(row, sign * fixedHeight(leftY, rightY));
      return;
    }
    if (leftX === rightX) {
      const x = Math.floor(leftX);
      const cover = fixedHeight(leftY, rightY);
      addCell(row, x - box.left, sign * nearest(cover * (x + 1 - leftX)), sign * cover);
      return;
    }
    const yAt = (x: number): number => leftY + (rightY - leftY) * ((x - leftX) / (rightX - leftX));
    let x = Math.max(box.left, leftX);
    let y = leftX < box.left ? yAt(box.left) : leftY;
    if (leftX < box.left) {
      add(row, sign * fixedHeight(leftY, y));
    }
    for (let column = Math.floor(x); column < Math.min(box.right, Math.ceil(rightX)); column++) {
      const endX = Math.min(column + 1, rightX);
      const endY = endX === rightX ? rightY : yAt(endX);
      const cover = fixedHeight(y, endY);
      addCell(row, column - box.left, sign * nearest(cover * ((column + 1 - x + (column + 1 - endX)) / 2)), sign * cover);
      x = endX;
      y = endY;
    }
  };
  const addEdge = (top: Point, bottom: Point, sign: number): void => {
    for (let y = Math.max(box.top, Math.floor(top.y)); y < Math.min(box.bottom, Math.ceil(bottom.y)); y++) {
      const y0 = Math.max(y, top.y);
      const y1 = Math.min(y + 1, bottom.y);
      const x0 = y0 === top.y ? top.x : interpolatedX(top, bottom, y0);
      const x1 = y1 === bottom.y ? bottom.x : interpolatedX(top, bottom, y1);
      const row = (y - box.top) * width;
      if (x0 <= x1) {
        addRow(row, x0, y0 - y, x1, y1 - y, sign);
      } else {
        addRow(row, x1, y1 - y, x0, y0 - y, sign);
      }
    }
  };
  for (const { start, points } of path.subpaths) {
    for (const [i, from] of [start, ...points].entries()) {
      const to = points[i] ?? start;
      if (from.y < to.y) {
        addEdge(from, to, 1);
      } else if (from.y > to.y) {
        addEdge(to, from, -1);
      }
    }
  }
  for (let row = 0; row < box.bottom - box.top; row++) {
    let sum = 0;
    for (let x = 0; x < width; x++) {
      sum += cells[row * width + x] ?? 0;
      const area = Math.abs(sum) / UNIT;
      const parity = area - 2 * Math.floor(area / 2);
      output[(row + box.top - band.top) * stride + x + box.left - band.left] = nearest(
        255 * (path.fillRule === 'even-odd' ? Math.min(parity, 2 - parity) : Math.min(area, 1)),
      );
    }
  }
  return output;
};

// Coordinates from beyond every side of the band, either whole, which repeats them so that edges are vertical or meet a cell side, or fractional.
const coordinate = (low: number, high: number): fc.Arbitrary<number> =>
  fc.oneof(
    fc.integer({ min: low - 6, max: high + 6 }),
    fc.double({ min: low - 6, max: high + 6, noNaN: true }),
    fc.constantFrom(low, high, low - 0.5, high + 0.25),
  );

// The accumulate scan of `subpaths` over `band` at a gauge of `maxRenderBytes`.
const gauged = (subpaths: FlatPath['subpaths'], band: Bounds, maxRenderBytes: number): Array<number> => {
  const output = new Uint8Array((band.right - band.left) * (band.bottom - band.top));
  scanCoverage({ fillRule: 'nonzero', subpaths }, band, output, new RenderMemory({ maxRenderBytes }), 'accumulate');
  return [...output];
};

describe('the accumulate scan of a box of more than 16,384 cells, which it scans one row at a time', () => {
  // A line from beyond the band's top left corner to beyond its bottom right and back, which encloses nothing but makes the box the whole band.
  const across = (band: Bounds): FlatPath['subpaths'][number] => polygon(point(band.left - 1.5, band.top - 1.25), point(band.right + 1.75, band.bottom + 1.5));
  // 16,384 cells, 128 by 128, are scanned as one box; 16,385, 145 by 113, one row at a time. The examples below reach every row and column of each band, as does the line across it, so their box is the band.
  const square = { left: 0, top: 0, right: 128, bottom: 128 };
  const wide = { left: -17, top: 9, right: 128, bottom: 122 };
  const bands = [square, wide];
  const contours = (band: Bounds): fc.Arbitrary<FlatPath['subpaths']> =>
    fc.array(
      fc
        .array(
          fc.tuple(coordinate(band.left, band.right), coordinate(band.top, band.bottom)).map(([x, y]) => point(x, y)),
          { minLength: 2, maxLength: 9 },
        )
        .map(([start = point(0, 0), ...rest]) => polygon(start, ...rest)),
      { minLength: 1, maxLength: 5 },
    );

  // Two shapes with rows that no edge reaches between them, the second wound twice by a third, and a fourth cut by the band's right side, so that its rows keep their coverage to the band's last column.
  const separated = [
    rectangle(-20, 0.5, 40.75, 20.5),
    rectangle(10, 60.125, 90.5, 70),
    rectangle(12, 61, 95, 71.875),
    polygon(point(100.5, 80.25), point(200, 85), point(110, 130.5)),
  ];
  // A sliver across the band's top rows, which makes the box as wide as the band; a shape from left of the band to right of it, whose rows only its left side, outside the band, adds to; and a shape wholly right of the band, which adds nothing.
  const beside = [
    polygon(point(-40, 0.25), point(200, 0.5), point(-40, 1)),
    polygon(point(-40, 30.5), point(300, 40), point(310, 150.25), point(-45, 140)),
    rectangle(300, 5, 310, 50),
  ];

  it.each(bands)('gives every pixel of the band $left $top $right $bottom the coverage of the whole-box integration under both fill rules', async band => {
    await fc.assert(
      fc.property(contours(band), fc.boolean(), fc.constantFrom<FillRule>('nonzero', 'even-odd'), (subpaths, spanned, fillRule) => {
        const path = { fillRule, subpaths: spanned ? [across(band), ...subpaths] : subpaths };
        expect(draw(path.subpaths, band, fillRule)).toStrictEqual(referenceAccumulate(path, band));
      }),
      {
        examples: [
          [separated, false, 'nonzero'],
          [separated, false, 'even-odd'],
          [separated, true, 'nonzero'],
          [beside, false, 'nonzero'],
        ],
      },
    );
  });

  it('reserves eight bytes per cell for a box of 16,384 cells, which it integrates at once', () => {
    const subpaths = [across(square), rectangle(10.5, 20.25, 40.75, 90.5)];
    expect(gauged(subpaths, square, 128 * 128 * 8)).toStrictEqual(referenceAccumulate({ fillRule: 'nonzero', subpaths }, square));
    expect(() => gauged(subpaths, square, 128 * 128 * 8 - 1)).toThrow(expect.objectContaining({ reason: 'max-render-bytes' }));
  });

  it('reserves a row of cells and 128 bytes for each nonhorizontal edge for a box of 16,385 cells, which it scans one row at a time', () => {
    // The line across and the rectangle's two vertical sides: four edges.
    const subpaths = [across(wide), rectangle(10.5, 20.25, 40.75, 90.5)];
    expect(gauged(subpaths, wide, 145 * 8 + 4 * 128)).toStrictEqual(referenceAccumulate({ fillRule: 'nonzero', subpaths }, wide));
    const under = (): Array<number> => gauged(subpaths, wide, 145 * 8 + 4 * 128 - 1);
    expect(under).toThrow(ResourceLimitError);
    expect(under).toThrow(expect.objectContaining({ reason: 'max-render-bytes' }));
  });

  it("reserves 128 bytes for each edge that reaches the box's rows, left or right of its columns, and none for an edge that ends at its top or starts at its bottom", () => {
    // Ten edges reach the box's rows: the line across, the sides of a rectangle ending a quarter into row 9, one starting a quarter above row 122, one left of the box and one right of it. Eight do not: the sides of a rectangle wholly above the band, one ending exactly at its top, one starting exactly at its bottom and one wholly below it.
    const subpaths = [
      across(wide),
      rectangle(30, 0, 40, 5),
      rectangle(45, 2, 55, 9),
      rectangle(60, 2, 70, 9.25),
      rectangle(30, 122, 40, 130),
      rectangle(45, 121.75, 55, 130),
      rectangle(60, 125, 70, 135),
      rectangle(-30, 20.5, -20, 100.25),
      rectangle(135, 20.5, 140, 100.25),
    ];
    expect(gauged(subpaths, wide, 145 * 8 + 10 * 128)).toStrictEqual(referenceAccumulate({ fillRule: 'nonzero', subpaths }, wide));
    expect(() => gauged(subpaths, wide, 145 * 8 + 10 * 128 - 1)).toThrow(expect.objectContaining({ reason: 'max-render-bytes' }));
  });

  it('reserves eight bytes per cell for a box of more than 16,384 cells whose edges would take more in rows', () => {
    // The line across and 507 rectangles of two vertical sides each: 1,016 edges, whose 145 × 8 + 1,016 × 128 = 131,208 bytes are more than the 145 × 113 × 8 = 131,080 of the box's cells.
    const subpaths = [across(wide), ...Array.from({ length: 507 }, (_, i) => rectangle((i % 140) - 16.75, 20 + (i % 9), (i % 140) - 16.25, 100.5))];
    expect(gauged(subpaths, wide, 145 * 113 * 8)).toStrictEqual(referenceAccumulate({ fillRule: 'nonzero', subpaths }, wide));
    expect(() => gauged(subpaths, wide, 145 * 113 * 8 - 1)).toThrow(expect.objectContaining({ reason: 'max-render-bytes' }));
  });
});

it('keeps the order two crossings had before they met, which decides how far a later sort has to move them', () => {
  // The first two edges swap within row 1 and meet at its last midpoint. Four rectangles then enter in reverse order, and ordering the ten crossings takes 39 moves, or the 40 at which insertion gives way to a full sort when the first two are in the wrong order.
  const sides = polygon(point(1.5000000000000002, 0), point(1.4999999999999991, 0), point(1.5000000000000009, 3), point(1.5000000000000002, 3));
  const entering = [rectangle(0.7, 2, 0.8, 3), rectangle(0.6, 2, 0.1, 3), rectangle(0.4, 2, 0.5, 3), rectangle(0.2, 2, 0.3, 3)];
  const sorts: Array<number> = [];
  const band = { left: 0, top: 0, right: 2, bottom: 3 };
  scanCoverage({ fillRule: 'nonzero', subpaths: [sides, ...entering] }, band, new Uint8Array(6), new RenderMemory(), 'overlapping', {
    sort: crossings => {
      sorts.push(crossings);
    },
    edges: () => undefined,
  });
  expect(sorts).toStrictEqual([]);
});

it('scans rows whose numbers a signed 32-bit integer does not hold', () => {
  const height = 16_385;
  const bottom = 2 ** 31;
  const top = bottom - height;
  const triangle = [polygon(point(0, top), point(1, top), point(0, bottom))];
  const coverage = draw(triangle, { left: 0, top, right: 1, bottom });
  expect(coverage).toStrictEqual(referenceAccumulate({ fillRule: 'nonzero', subpaths: triangle }, { left: 0, top, right: 1, bottom }));
});

it('counts the sample midpoints of a full row of a rectangle one by one where the last rounds onto its bottom', () => {
  const top = 2 ** 46;
  expect(draw([rectangle(0, top, 1, top + 1)], { left: 0, top, right: 1, bottom: top + 1 }, 'nonzero', 'overlapping')).toStrictEqual([251]);
});

it.each<CoverageMode>(['accumulate', 'overlapping'])('writes a rectangle at the largest columns whole in %s mode', mode => {
  const right = Number.MAX_SAFE_INTEGER;
  const band = { left: right - 2, top: 0, right, bottom: 2 };
  expect(draw([rectangle(band.left, 0, right, 2)], band, 'nonzero', mode)).toStrictEqual([255, 255, 255, 255]);
});
