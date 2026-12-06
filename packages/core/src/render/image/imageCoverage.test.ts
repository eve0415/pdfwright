import type { Matrix } from '../../content/matrix.ts';
import type { Rgba } from '../../testing/imagePage.ts';

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { multiply } from '../../content/matrix.ts';
import { CLEAR, imageObject, renderImagePage, rgbaRows } from '../../testing/imagePage.ts';

import { coveredColumns } from './imageCoverage.ts';

// The grid tolerance of a page 60 pixels square, 10^-9 of its side, which every square here lies within.
const TOLERANCE = 1e-9 * 60;

// The columns coveredColumns gives rows 0 to 3.
const firstRows = (toDevice: Matrix) => [0, 1, 2, 3].map(row => coveredColumns(toDevice, row, TOLERANCE));

// Units of exact device geometry for the properties below: a device pixel is 10 000 units, so that a product of two hundredths and a pixel centre k + 0.5 are both whole numbers of units. Every coordinate stays below 10^6 units in magnitude, so each cross product stays an exact integer far below 2^53.
const UNIT = 10_000;

// The side of the square of pixels the properties check, in device pixels.
const SIDE = 60;

/** A pair of images drawn through an outer matrix on a page: each image's matrix and the outer matrix's 2 × 2 part in hundredths, the outer translation and the page height in units. */
interface PairPlacement {
  readonly first: Matrix;
  readonly second: Matrix;
  readonly outer: readonly [number, number, number, number];
  readonly translation: readonly [number, number];
  readonly height: number;
}

// An image's unit square in device space as the interpreter computes it from the decimals the content holds: `cm` premultiplies the CTM (ISO 32000-1:2008, 8.3.4), whose first value is the page's device matrix, which at 72 pixels per inch is [1 0 0 −1 0 height].
const floatDevice = (image: Matrix, { outer: [a, b, c, d], translation: [e, f], height }: PairPlacement): Matrix =>
  multiply(
    [image[0] / 100, image[1] / 100, image[2] / 100, image[3] / 100, image[4] / 100, image[5] / 100],
    multiply([a / 100, b / 100, c / 100, d / 100, e / UNIT, f / UNIT], [1, 0, 0, -1, 0, height / UNIT]),
  );

// The same square in units, composed in integers.
const exactDevice = ([a, b, c, d, e, f]: Matrix, { outer: [oa, ob, oc, od], translation: [ox, oy], height }: PairPlacement): Matrix => [
  a * oa + b * oc,
  -(a * ob + b * od),
  c * oa + d * oc,
  -(c * ob + d * od),
  e * oa + f * oc + ox,
  height - (e * ob + f * od + oy),
];

// For each pixel of the checked square, row by row, 1 when the pixel's centre lies in the unit square `toDevice` maps under coveredColumns, else 0.
const libraryCover = (toDevice: Matrix): Array<number> =>
  Array.from({ length: SIDE }, (_, row) => {
    const columns = coveredColumns(toDevice, row, TOLERANCE);
    return Array.from({ length: SIDE }, (_, column) => (columns !== undefined && columns.first <= column && column < columns.end ? 1 : 0));
  }).flat();

// The same decided exactly for a square in units by the rule ISO 32000-1:2008, 10.6.4 and coveredColumns state: along each row's centre line, each side crossed from its upper end, a centre on the left crossing in and one on the right crossing out, so a centre is inside when an odd number of crossings lie at or left of it. A crossing at x = num / den, den > 0, lies at or left of the centre cx when num ≤ cx × den.
const exactCover = ([a, b, c, d, e, f]: Matrix): Array<number> => {
  const corners = [
    [e, f],
    [a + e, b + f],
    [a + c + e, b + d + f],
    [c + e, d + f],
  ] as const;
  return Array.from({ length: SIDE }, (_, row) => {
    const centre = row * UNIT + UNIT / 2;
    const crossings: Array<readonly [number, number]> = [];
    for (let index = 0; index < 4; index++) {
      const [px, py] = corners[index] ?? [0, 0];
      const [qx, qy] = corners[(index + 1) % 4] ?? [0, 0];
      const [ux, uy, lx, ly] = py < qy ? [px, py, qx, qy] : [qx, qy, px, py];
      if (uy <= centre && centre < ly) {
        crossings.push([ux * (ly - uy) + (centre - uy) * (lx - ux), ly - uy]);
      }
    }
    return Array.from({ length: SIDE }, (_, column) => {
      const cx = column * UNIT + UNIT / 2;
      return crossings.filter(([num, den]) => num <= cx * den).length % 2;
    });
  }).flat();
};

// The quarter turns and flips [a b c d]: the four turns of the plane, then the four turns of its mirror image.
const ORIENTATIONS = [
  [1, 0, 0, 1],
  [0, 1, -1, 0],
  [-1, 0, 0, -1],
  [0, -1, 1, 0],
  [-1, 0, 0, 1],
  [0, 1, 1, 0],
  [1, 0, 0, -1],
  [0, -1, -1, 0],
] as const;

// Two bands `size` wide stacked in their own space, the first `first` tall from `offset` and the second `second` tall from offset + first, written as its own decimal, all in hundredths, drawn through a quarter turn or flip scaled by `scale` hundredths. The outer translation across the shared edge puts the edge's device line on a pixel centre exactly, and the other places the pair on the page.
const bandPairs = (scale: number) => {
  const thinnest = Math.ceil((150 * 100) / scale);
  const extent = fc.integer({ min: thinnest, max: (1200 * 100) / scale });
  const margin = fc.integer({ min: UNIT / 2, max: 3 * UNIT });
  return fc
    .record({
      orientation: fc.constantFrom(...ORIENTATIONS),
      x: fc.integer({ min: 0, max: 3000 }),
      offset: fc.integer({ min: 0, max: 3000 }),
      size: extent,
      first: extent,
      second: extent,
      extra: fc.integer({ min: 1, max: 4 }),
      before: margin,
      after: margin,
    })
    .map(({ orientation, x, offset, size, first, second, extra, before, after }): PairPlacement => {
      const [p, q, r, t] = orientation;
      const outer = [scale * p, scale * q, scale * r, scale * t] as const;
      const shared = offset + first;
      const points = [x, x + size].flatMap(px => [offset, offset + first + second].map(py => [px, py] as const));
      const across = points.map(([px, py]) => outer[0] * px + outer[2] * py);
      const up = points.map(([px, py]) => outer[1] * px + outer[3] * py);
      // Device x is across + tx, and device y is (height − ty) − up.
      if (r !== 0) {
        const edge = outer[2] * shared;
        const k = Math.ceil((edge - Math.min(...across)) / UNIT - 0.5) + extra;
        const lifted = Math.max(...up) + before;
        const height = lifted - Math.min(...up) + after;
        return {
          first: [size, 0, 0, first, x, offset],
          second: [size, 0, 0, second, x, shared],
          outer,
          translation: [(k + 0.5) * UNIT - edge, height - lifted],
          height,
        };
      }
      const edge = outer[3] * shared;
      const k = Math.ceil((Math.max(...up) - edge) / UNIT - 0.5) + extra;
      const lifted = (k + 0.5) * UNIT + edge;
      const height = lifted - Math.min(...up) + after;
      return {
        first: [size, 0, 0, first, x, offset],
        second: [size, 0, 0, second, x, shared],
        outer,
        translation: [before - Math.min(...across), height - lifted],
        height,
      };
    });
};

// A parallelogram A and the same moved by its second side, B = [a b c d e+c f+d] with e + c and f + d written as their own decimals, in hundredths on a page whose height is in hundredths: B's lower side is A's upper side, which starts at a pixel centre. The first side either runs a whole number of pixels across for each pixel down, so the shared side crosses every row's centre line on a pixel centre, or has any slope. Both are at least 1.5 pixels thick across each pair of sides.
const slantedPairs = fc
  .record({
    down: fc.integer({ min: 100, max: 600 }).chain(magnitude => fc.constantFrom(magnitude, -magnitude)),
    slope: fc.option(fc.constantFrom(-2, -1, 1, 2)),
    across: fc.integer({ min: -800, max: 800 }),
    side: fc.tuple(fc.integer({ min: -800, max: 800 }), fc.integer({ min: -800, max: 800 })),
    corner: fc.tuple(fc.integer({ min: 20, max: 35 }), fc.integer({ min: 20, max: 35 })),
    height: fc.integer({ min: 5000, max: 5999 }),
  })
  .map(({ down, slope, across, side: [c, d], corner: [kx, ky], height }): PairPlacement => {
    const a = slope === null ? across : slope * down;
    const e = kx * 100 + 50 - c;
    const f = height - d - (ky * 100 + 50);
    return { first: [a, down, c, d, e, f], second: [a, down, c, d, e + c, f + d], outer: [100, 0, 0, 100], translation: [0, 0], height: height * 100 };
  })
  .filter(({ first: [a, b, c, d] }) => {
    const det = a * d - b * c;
    return det * det >= 22_500 * (a * a + b * b) && det * det >= 22_500 * (c * c + d * d);
  });

// For each pixel of the checked square, how many of the two images cover it under coveredColumns, and how many the exact rule gives.
const pairCover = (pair: PairPlacement) => {
  const exactFirst = exactCover(exactDevice(pair.first, pair));
  const exactSecond = exactCover(exactDevice(pair.second, pair));
  const first = libraryCover(floatDevice(pair.first, pair));
  const second = libraryCover(floatDevice(pair.second, pair));
  return { library: first.map((value, index) => value + (second[index] ?? 0)), exact: exactFirst.map((value, index) => value + (exactSecond[index] ?? 0)) };
};

// ISO 32000-1:2008, 10.6.4: "only those pixels whose centres lie within the region shall be painted", with no averaging over the pixel's area.
describe('coveredColumns', () => {
  it('takes a centre on a left side in and one on a right side out', () => {
    // A square 10.5 wide from x 0 and one 9.5 wide from x 10.5, each 4 tall: column 10's centre, 10.5, lies on the first square's right side and the second's left side.
    // A closed rule would give it to both, an open rule to neither.
    expect([coveredColumns([10.5, 0, 0, 4, 0, 0], 1, TOLERANCE), coveredColumns([9.5, 0, 0, 4, 10.5, 0], 1, TOLERANCE)]).toStrictEqual([
      { first: 0, end: 10 },
      { first: 10, end: 20 },
    ]);
  });

  it('decides a centre on a side in device space whatever the orientation of the square', () => {
    // The same two squares mirrored, the first running from x 10.5 back to 0 and the second from x 20 back to 10.5, cover the same columns.
    expect([coveredColumns([-10.5, 0, 0, 4, 10.5, 0], 1, TOLERANCE), coveredColumns([-9.5, 0, 0, 4, 20, 0], 1, TOLERANCE)]).toStrictEqual([
      { first: 0, end: 10 },
      { first: 10, end: 20 },
    ]);
  });

  it('takes a row whose centre lies on the top side in and one on the bottom side out, device y growing downwards', () => {
    // The square runs from device y 0.5 to 2.5: row 0's centre lies on its top side, row 2's on its bottom side, and row 3's below it. The square flipped, from 2.5 up to 0.5, covers the same rows.
    const covered = [{ first: 1, end: 4 }, { first: 1, end: 4 }, undefined, undefined];
    expect([firstRows([3, 0, 0, 2, 1, 0.5]), firstRows([3, 0, 0, -2, 1, 2.5])]).toStrictEqual([covered, covered]);
  });

  it('gives no columns to a row whose centre line meets the square only at a corner', () => {
    // A square turned an eighth of a turn with its top corner at (2.5, 0.5): row 0's centre line touches only that corner.
    expect([coveredColumns([1, 1, -1, 1, 2.5, 0.5], 0, TOLERANCE), coveredColumns([1, 1, -1, 1, 2.5, 0.5], 1, TOLERANCE)]).toStrictEqual([
      undefined,
      { first: 1, end: 3 },
    ]);
  });

  describe('properties', () => {
    // Two images that share an edge cover each pixel as many times as the exact rule does, which is at most once.
    it.each([
      ['two bands that share an edge on a pixel centre, through any quarter turn or flip', bandPairs(100)],
      ['two bands in scan pixels that share an edge on a pixel centre, under an outer scale of 0.24', bandPairs(24)],
      ['two parallelograms that share a slanted side through pixel centres', slantedPairs],
    ])('covers each pixel of %s once', (_, pairs) => {
      fc.assert(
        fc.property(pairs, pair => {
          const { library, exact } = pairCover(pair);
          expect({ library, twice: exact.filter(value => value > 1).length }).toStrictEqual({ library: exact, twice: 0 });
        }),
      );
    });
  });
});

// DeviceRGB images of one sample each: A, object 100, is 20 40 160, B, object 101, 200 120 40, C, object 102, 60 190 90, and D, object 103, 230 220 30.
const PAIR = [
  imageObject(100, '/Width 1/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 8', Uint8Array.of(20, 40, 160)),
  imageObject(101, '/Width 1/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 8', Uint8Array.of(200, 120, 40)),
  imageObject(102, '/Width 1/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 8', Uint8Array.of(60, 190, 90)),
  imageObject(103, '/Width 1/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 8', Uint8Array.of(230, 220, 30)),
];
const RESOURCES = '/XObject<</A 100 0 R/B 101 0 R/C 102 0 R/D 103 0 R>>/ExtGState<</Half<</ca 0.5>>>>';

// At ca 0.5, alpha round(127.5) = 128, an image painted once over the transparent background leaves its colour at alpha 128; painted twice, or at a partial coverage, a pixel's alpha differs.
const PAINTED: ReadonlyMap<string, Rgba> = new Map([
  ['A', [20, 40, 160, 128]],
  ['B', [200, 120, 40, 128]],
  ['C', [60, 190, 90, 128]],
  ['D', [230, 220, 30, 128]],
]);

const letters = (...rows: ReadonlyArray<string>): Array<number> => rgbaRows(...rows.map(row => Array.from(row, letter => PAINTED.get(letter) ?? CLEAR)));

// A row of a page 600 wide holding `colour` in columns 18 to 257, which a band 240 wide from x 18 covers, and clear elsewhere.
const bandRow = (colour: Rgba | undefined): Array<Rgba> => [
  ...Array.from({ length: 18 }, () => CLEAR),
  ...Array.from({ length: 240 }, () => colour ?? CLEAR),
  ...Array.from({ length: 342 }, () => CLEAR),
];

describe('images that abut', () => {
  it('leave no seam where they meet at a fractional position on a pixel centre', () => {
    // A is 10.5 wide from x 0, B 9.5 wide from x 10.5, on a page 20 by 4: column 10's centre lies on the boundary, and B, to its right, paints it.
    // Over white paper both opaque, column 10 is B's colour as every other column of B is, with no lighter seam.
    const translucent = renderImagePage({
      width: 20,
      height: 4,
      content: '/Half gs q 10.5 0 0 4 0 0 cm /A Do Q q 9.5 0 0 4 10.5 0 cm /B Do Q',
      resources: RESOURCES,
      objects: PAIR,
    });
    const row = 'AAAAAAAAAABBBBBBBBBB';
    expect([...translucent.rgba]).toStrictEqual(letters(row, row, row, row));
    const opaque = renderImagePage({
      width: 20,
      height: 4,
      content: 'q 10.5 0 0 4 0 0 cm /A Do Q q 9.5 0 0 4 10.5 0 cm /A Do Q',
      resources: RESOURCES,
      objects: PAIR,
      render: { background: 'paper' },
    });
    expect([...opaque.rgba]).toStrictEqual(rgbaRows(...Array.from({ length: 4 }, () => Array.from({ length: 20 }, (): Rgba => [20, 40, 160, 255]))));
  });

  it('leave no seam between four strips 5.15 tall stacked', () => {
    // The strips run from y 0, 5.15, 10.3 and 15.45 to 20.6 on a page 2 by 21: every row's centre, from y 0.5 to 20.5, lies inside exactly one strip, so every pixel is painted once.
    const page = renderImagePage({
      width: 2,
      height: 21,
      content: '/Half gs q 2 0 0 5.15 0 0 cm /A Do Q q 2 0 0 5.15 0 5.15 cm /A Do Q q 2 0 0 5.15 0 10.3 cm /A Do Q q 2 0 0 5.15 0 15.45 cm /A Do Q',
      resources: RESOURCES,
      objects: PAIR,
    });
    expect([...page.rgba]).toStrictEqual(letters(...Array.from({ length: 21 }, () => 'AA')));
  });

  it('leave no seam in a grid of three by three images at fractional positions', () => {
    // Each image is 3.3 by 2.7, the grid running from x 0.4 to 10.3 and from y 0.6 to 8.7 on a page 11 by 9.
    // Columns 0 to 9 have their centres from x 0.5 to 9.5 inside, and column 10's, 10.5, lies outside; device rows 0 to 7 have theirs from y 8.5 down to 1.5 inside, and row 8's, 0.5, lies outside.
    const cells = [0.4, 3.7, 7].flatMap(x => [0.6, 3.3, 6].map(y => `q 3.3 0 0 2.7 ${String(x)} ${String(y)} cm /A Do Q`));
    const page = renderImagePage({ width: 11, height: 9, content: `/Half gs ${cells.join(' ')}`, resources: RESOURCES, objects: PAIR });
    expect([...page.rgba]).toStrictEqual(letters(...Array.from({ length: 8 }, () => 'AAAAAAAAAA.'), '...........'));
  });

  it('leave no seam where a band reaches a row centre that the band above it ends on by other arithmetic', () => {
    // On a page 600 by 792, A is 240 by 7.68 from y 256.82 and B 240 by 7.68 from y 264.5: in device rows, y = 792 − page y, B covers 519.82 to 527.5 and A 527.5 to 535.18.
    // Row 527's centre lies on the edge they share, which B reaches as 792 − 264.5 and A as 792 − 256.82 − 7.68, some units in the last place apart; A, below the edge, paints it.
    // Columns 18 to 257 have their centres between x 18 and 258: rows 520 to 526 are B's, rows 527 to 534 A's, and rows 518, 519, 535 and 536 lie outside both.
    const page = renderImagePage({
      width: 600,
      height: 792,
      content: 'q 240 0 0 7.68 18 256.82 cm /A Do Q q 240 0 0 7.68 18 264.5 cm /B Do Q',
      resources: RESOURCES,
      objects: PAIR,
    });
    const a: Rgba = [20, 40, 160, 255];
    const b: Rgba = [200, 120, 40, 255];
    const expected = rgbaRows(
      ...Array.from({ length: 19 }, (_, index) => {
        const y = 518 + index;
        return bandRow(y >= 520 && y <= 526 ? b : y >= 527 && y <= 534 ? a : undefined);
      }),
    );
    expect([...page.rgba.subarray(518 * 600 * 4, 537 * 600 * 4)]).toStrictEqual(expected);
  });

  it('leave no seam when turned by a rotation that is not a quarter turn', () => {
    // 2 1 -1 2 sends the unit square's sides along (2, 1) and (-1, 2); B is A moved by (2, 1), so they share the side from (6.5, 2.5) to (5.5, 4.5) on a page 10 by 7.
    // In device space, y = 7 - page y, A's corners are (4.5, 5.5), (6.5, 4.5), (5.5, 2.5) and (3.5, 3.5) and B's (6.5, 4.5), (8.5, 3.5), (7.5, 1.5) and (5.5, 2.5), each of area 5.
    // Row 2 (centre y 2.5) crosses B from x 5.5 to 8 and touches A only at its top corner (5.5, 2.5), which B takes: columns 5 to 7 are B's.
    // Row 3 (y 3.5) crosses A from x 3.5 to 6.25 and B from 6.25 to 8.5: columns 3 to 5 are A's and 6 and 7 B's.
    // Row 4 (y 4.5) crosses A from x 4 to 6.5, columns 4 and 5, and meets B only at its bottom corner (6.5, 4.5), which lies on A's right side and so in neither.
    // 10 pixels, the area of the two.
    const page = renderImagePage({
      width: 10,
      height: 7,
      content: '/Half gs q 2 1 -1 2 4.5 1.5 cm /A Do Q q 2 1 -1 2 6.5 2.5 cm /B Do Q',
      resources: RESOURCES,
      objects: PAIR,
    });
    expect([...page.rgba]).toStrictEqual(letters('..........', '..........', '.....BBB..', '...AAABB..', '....AA....', '..........', '..........'));
  });

  it('leave no seam in a grid of two by two images turned by a rotation that is not a quarter turn, meeting at a pixel centre', () => {
    // Each image is 2 1 -1 2 cm, A from (4.5, 0.5), B moved by (2, 1), C by (-1, 2) and D by (1, 3), on a page 10 by 8: together a parallelogram of area 20, every centre inside it painted by one image.
    // The four meet at the page point (5.5, 3.5), device (5.5, 4.5), the centre of row 4, column 5: A's top corner and D's bottom corner, which the row's centre line touches without crossing, C's right corner, which lies on C's right sides, and B's left corner, so B paints it.
    const page = renderImagePage({
      width: 10,
      height: 8,
      content: '/Half gs q 2 1 -1 2 4.5 0.5 cm /A Do Q q 2 1 -1 2 6.5 1.5 cm /B Do Q q 2 1 -1 2 3.5 2.5 cm /C Do Q q 2 1 -1 2 5.5 3.5 cm /D Do Q',
      resources: RESOURCES,
      objects: PAIR,
    });
    expect([...page.rgba]).toStrictEqual(
      letters('..........', '..........', '....DDD...', '..CCCDD...', '...CCBBB..', '...AAABB..', '....AA....', '..........'),
    );
  });
});
