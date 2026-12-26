import type { Clip, RectangleCoverage } from './clip.ts';
import type { Bounds } from './path.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { clipCoverage, intersectMask, stretchPageEdge } from './clip.ts';
import { intersectBounds, pixelBounds } from './path.ts';
import { thinRowMidpoint } from './scan.ts';

const band = { left: 0, top: 0, right: 3, bottom: 2 };
// `coverage` over the band after `clip` applies to it in `rectangle` mode.
const applied = (clip: Clip, rectangle: RectangleCoverage, coverage: Uint8Array): Array<number> => {
  clipCoverage(clip, band, coverage, rectangle);
  return [...coverage];
};

// A fill clipped to the rectangle geometrically has exact coverage on its fractional sides, which is not multiplied again; an unclipped one is multiplied by the rectangle's area in each pixel: half of column 0, which the rectangle x 0.5 to 2, y 0 to 1.5 covers from x 0.5, and half of row 1, which it covers to y 1.5.
it('multiplies by the area of the rectangle only a fill not clipped to it', () => {
  const clip = { rect: { left: 0.5, top: 0, right: 2, bottom: 1.5 } };
  const full = [255, 128, 255, 255, 128, 255];
  expect({ clipped: applied(clip, 'clipped', Uint8Array.from(full)), unclipped: applied(clip, 'unclipped', Uint8Array.from(full)) }).toStrictEqual({
    clipped: [255, 128, 0, 255, 128, 0],
    unclipped: [128, 128, 0, 64, 64, 0],
  });
});

// The child's mask covers pixel (0, 0) whole and (1, 0) and (0, 1) by half, 128, as does its parent's, so the two give 128 × 128 / 255 = 64 there; the rectangle's side at 0.25 multiplies column 0 by 0.75 only for an unclipped fill.
it('multiplies a child mask by its parent and the coverage by their product', () => {
  const parent = { bounds: band, coverage: Uint8Array.of(255, 128, 0, 128, 0, 0) };
  const mask = { bounds: band, coverage: Uint8Array.of(255, 128, 0, 128, 0, 0) };
  intersectMask(mask, parent);
  const covered = (rectangle: RectangleCoverage): Array<number> =>
    applied({ rect: { left: 0.25, top: 0, right: 3, bottom: 2 }, mask }, rectangle, new Uint8Array(6).fill(255));
  expect({ clipped: covered('clipped'), unclipped: covered('unclipped') }).toStrictEqual({
    clipped: [255, 64, 0, 64, 0, 0],
    unclipped: [191, 64, 0, 48, 0, 0],
  });
});

// Each pixel of the child takes its parent's byte at its own place: column 1 of row 1, whose parent byte 223 takes 128 to 111.9, rounded up to 112, and column 2, whose 32 takes it to 16.06.
it("reads a parent mask at the child mask's own pixels", () => {
  const parent = { bounds: band, coverage: Uint8Array.of(9, 9, 9, 9, 223, 32) };
  const child = { bounds: { left: 1, top: 1, right: 3, bottom: 2 }, coverage: Uint8Array.of(128, 128) };
  intersectMask(child, parent);
  expect([...child.coverage]).toStrictEqual([112, 16]);
});

it('clears every pixel outside the box of the mask', () => {
  const coverage = new Uint8Array(6).fill(255);
  clipCoverage({ rect: band, mask: { bounds: { left: 1, top: 1, right: 2, bottom: 2 }, coverage: Uint8Array.of(200) } }, band, coverage, 'clipped');
  expect([...coverage]).toStrictEqual([0, 0, 0, 0, 200, 0]);
});

it('clears coverage when the clip and band are disjoint', () => {
  const coverage = new Uint8Array(6).fill(255);
  clipCoverage({ rect: band }, { ...band, top: 2, bottom: 4 }, coverage, 'clipped');
  expect([...coverage]).toStrictEqual([0, 0, 0, 0, 0, 0]);
});

// The rectangle x -1.875 to -1.125 covers three quarters of pixel (-2, -1): 255 for a clipped fill and 191 for an unclipped one.
it('keeps the one pixel of a negative one-column rectangle and clears the rows below it', () => {
  const band = { left: -3, top: -2, right: 0, bottom: 1 };
  const covered = (rectangle: RectangleCoverage): Array<number> => {
    const coverage = new Uint8Array(9).fill(255);
    clipCoverage({ rect: { left: -1.875, top: -1, right: -1.125, bottom: 0 } }, band, coverage, rectangle);
    return [...coverage];
  };
  expect({ clipped: covered('clipped'), unclipped: covered('unclipped') }).toStrictEqual({
    clipped: [0, 0, 0, 0, 255, 0, 0, 0, 0],
    unclipped: [0, 0, 0, 0, 191, 0, 0, 0, 0],
  });
});

it.each([
  { page: { left: 0, top: 0, right: 3, bottom: 2 }, expected: [151, 150, 113, 111, 98, 97] },
  { page: { left: 0, top: 0, right: 2.875, bottom: 1.9375 }, expected: [151, 150, 129, 118, 105, 119] },
])('normalizes only pixels cut by a page edge', ({ page, expected }) => {
  const coverage = Uint8Array.of(201, 150, 151, 197, 131, 173);
  const clip = { rect: { left: 0.25, top: 0, right: 2.75, bottom: 1.75 } };
  clipCoverage(clip, band, coverage, 'unclipped', page);
  expect([...coverage]).toStrictEqual(expected);
});

// A page box 2.6 by 1.5 pixels: column 2 is 0.6 inside it, 153 of 255; row 1 is 0.5 inside it, 127.5 rounded half up to 128; and their corner 0.3, 76.5 rounded to 77.
const EDGE_PAGE = { left: 0, top: 0, right: 2.6, bottom: 1.5 };

describe('stretchPageEdge', () => {
  // ISO 32000-1:2008, 11.6.4.3: a paint's coverage of a pixel the page covers by c is rescaled to its share of that part, ⌊(255 v + ⌊c / 2⌋) / c⌋, clamped to 255.
  it('rescales the coverage of the last column, row and corner to the share of the part on the page, rounding half of c down, and leaves whole pixels and 0', () => {
    // Whole pixels keep 200 and 10; column 2, c = 153: ⌊(25,500 + 76) / 153⌋ = 167; row 1, c = 128: ⌊(765 + 64) / 128⌋ = 6, where flooring 5.98 would give 5, and 0 stays 0; the corner, c = 77: ⌊(2,040 + 38) / 77⌋ = 26, where rounding half of 77 up would give 27 and the smaller side's 128 would give 16.
    const coverage = Uint8Array.from([200, 10, 100, 3, 0, 8]);
    stretchPageEdge({ left: 0, top: 0, right: 3, bottom: 2 }, coverage, EDGE_PAGE, 'accumulate', undefined);
    expect([...coverage]).toStrictEqual([200, 10, 167, 6, 0, 26]);
  });

  it('clamps a coverage past the part on the page to 255 and finds the edge by its coordinates within a band that does not start at the origin', () => {
    // The band is column 2 of rows 0 and 1: 200 of c = 153 gives 333, clamped to 255, and 77 of the corner's 77 gives 255.
    const coverage = Uint8Array.from([200, 77]);
    stretchPageEdge({ left: 2, top: 0, right: 3, bottom: 2 }, coverage, EDGE_PAGE, 'accumulate', undefined);
    expect([...coverage]).toStrictEqual([255, 255]);
  });

  // A row 0.52 inside the page holds 33 of the overlapping scan's 64 sample midpoints, so a fill of the whole part scanned in that mode covers it by 131, where its height gives 133: each mode's own c takes 131 to 255 in overlapping mode, and to ⌊(33,405 + 66) / 133⌋ = 251 in accumulate mode.
  it('divides by the coverage the mode the paint was scanned in gives the part on the page', () => {
    const page = { left: 0, top: 0, right: 1, bottom: 1.52 };
    const overlapping = Uint8Array.from([255, 131]);
    stretchPageEdge({ left: 0, top: 0, right: 1, bottom: 2 }, overlapping, page, 'overlapping', thinRowMidpoint(page.bottom));
    const accumulate = Uint8Array.from([255, 131]);
    stretchPageEdge({ left: 0, top: 0, right: 1, bottom: 2 }, accumulate, page, 'accumulate', undefined);
    expect({ overlapping: [...overlapping], accumulate: [...accumulate] }).toStrictEqual({ overlapping: [255, 255], accumulate: [255, 251] });
  });

  // Column 4 is 0.6 inside the page, 153; row 3 is 0.52 inside it, 131 in overlapping mode; their corner 79: every pixel of the band's right edge, bottom edge and corner takes its own one of the three.
  it('rescales the right edge, bottom edge and corner of a band within the page by their overlapping references', () => {
    const page = { left: 0, top: 0, right: 4.6, bottom: 3.52 };
    const band = { left: 1, top: 1, right: 5, bottom: 4 };
    const coverage = Uint8Array.from([11, 22, 33, 30, 44, 55, 66, 90, 20, 30, 40, 70]);
    stretchPageEdge(band, coverage, page, 'overlapping', thinRowMidpoint(page.bottom));
    expect([...coverage]).toStrictEqual([11, 22, 33, 50, 44, 55, 66, 150, 39, 58, 78, 226]);
  });

  // A page 0.001 of a pixel wide covers its one pixel by 0.255 of 255, rounded to 0, in either mode: nothing can be divided by it, and the coverage stays.
  it.each(['accumulate', 'overlapping'] as const)('leaves a pixel the page box covers by 0 as it is in %s mode', mode => {
    const coverage = Uint8Array.from([77]);
    stretchPageEdge({ left: 0, top: 0, right: 1, bottom: 1 }, coverage, { left: 0, top: 0, right: 0.001, bottom: 1 }, mode, undefined);
    expect([...coverage]).toStrictEqual([77]);
  });
});

const refOverlap = (from: number, to: number, pixel: number): number => Math.min(to, pixel + 1) - Math.max(from, pixel);
const refShare = (from: number, to: number, pageFrom: number | undefined, pageTo: number | undefined, pixel: number): number => {
  if (from <= pixel && to >= pixel + 1) {
    return 1;
  }
  const part = refOverlap(from, to, pixel);
  return pageFrom !== undefined && pageTo !== undefined && (pageFrom > pixel || pageTo < pixel + 1) ? part / refOverlap(pageFrom, pageTo, pixel) : part;
};

const referenceClipCoverage = (clip: Clip, targetBand: Bounds, input: Uint8Array, rectangleMode: RectangleCoverage, page?: Bounds): Array<number> => {
  const out = input.slice();
  const { rect: clipRect, mask } = clip;
  let box = intersectBounds(targetBand, pixelBounds(clipRect));
  if (mask !== undefined) {
    box = intersectBounds(box, mask.bounds);
  }
  if (box.left === box.right || box.top === box.bottom) {
    out.fill(0);
    return [...out];
  }
  const stride = targetBand.right - targetBand.left;
  const maskStride = mask === undefined ? 0 : mask.bounds.right - mask.bounds.left;
  const lastX = box.right - 1;
  const lastY = box.bottom - 1;
  const leftShare = rectangleMode === 'clipped' ? 1 : refShare(clipRect.left, clipRect.right, page?.left, page?.right, box.left);
  const rightShare = rectangleMode === 'clipped' || box.left === lastX ? 1 : refShare(clipRect.left, clipRect.right, page?.left, page?.right, lastX);
  const topShare = rectangleMode === 'clipped' ? 1 : refShare(clipRect.top, clipRect.bottom, page?.top, page?.bottom, box.top);
  const bottomShare = rectangleMode === 'clipped' || box.top === lastY ? 1 : refShare(clipRect.top, clipRect.bottom, page?.top, page?.bottom, lastY);
  for (let y = targetBand.top; y < targetBand.bottom; y++) {
    for (let x = targetBand.left; x < targetBand.right; x++) {
      const idx = (y - targetBand.top) * stride + x - targetBand.left;
      if (x < box.left || x >= box.right || y < box.top || y >= box.bottom) {
        out[idx] = 0;
        continue;
      }
      const source = mask === undefined ? 0 : (y - mask.bounds.top) * maskStride + x - mask.bounds.left;
      const masked = mask === undefined ? (out[idx] ?? 0) : Math.floor(((out[idx] ?? 0) * (mask.coverage[source] ?? 0)) / 255 + 0.5);
      const dx = x === box.left ? leftShare : x === lastX ? rightShare : 1;
      const dy = y === box.top ? topShare : y === lastY ? bottomShare : 1;
      out[idx] = dx === 1 && dy === 1 ? masked : Math.floor(masked * (dy * dx) + 0.5);
    }
  }
  return [...out];
};

// Under a mask of 128 over a 3 by 2 band, the rectangle from x 0.5 to 1 covers half of column 0 alone and the one from x 0.5 to 1.75 half of column 0 and three quarters of column 1: each pixel takes the mask once, 128, and then its own side's share, 64 and 96.
it.each([
  { columns: 'one column', right: 1, expected: [64, 0, 0, 64, 0, 0] },
  { columns: 'two columns', right: 1.75, expected: [64, 96, 0, 64, 96, 0] },
])('multiplies an unclipped fill by a mask once and by the share of its own side, in a rectangle of $columns', ({ right, expected }) => {
  const mask = { bounds: band, coverage: new Uint8Array(6).fill(128) };
  expect(applied({ rect: { left: 0.5, top: 0, right, bottom: 2 }, mask }, 'unclipped', new Uint8Array(6).fill(255))).toStrictEqual(expected);
});

// Sides on a grid of sixteenths of a pixel: fast-check draws doubles spread over their representations, almost all of them a hair from 0.
const sixteenths = (min: number, max: number): fc.Arbitrary<number> => fc.integer({ min, max }).map(value => value / 16);

describe('properties', () => {
  it('matches per-pixel clip multiplication across fractional rectangles, masks and page bounds', async () => {
    const testBand = { left: -1, top: -1, right: 5, bottom: 4 };
    const rectangles = fc
      .tuple(sixteenths(-32, 80), sixteenths(-32, 64), sixteenths(1, 96), sixteenths(1, 96))
      .map(([left, top, width, height]) => ({ left, top, right: left + width, bottom: top + height }));
    // How far the page box reaches past each side of the rectangle it holds, often not at all.
    const beyond = fc.oneof(fc.constant(0), sixteenths(0, 32));
    const margins = fc.option(fc.tuple(beyond, beyond, beyond, beyond), { nil: undefined });
    // Mask boxes within the band, the whole of it more often than not.
    const maskBounds = fc.oneof(
      { weight: 3, arbitrary: fc.constant(testBand) },
      {
        weight: 1,
        arbitrary: fc
          .tuple(fc.integer({ min: -1, max: 4 }), fc.integer({ min: -1, max: 3 }), fc.integer({ min: 1, max: 6 }), fc.integer({ min: 1, max: 5 }))
          .map(([left, top, width, height]) => ({ left, top, right: Math.min(5, left + width), bottom: Math.min(4, top + height) })),
      },
    );
    const bytes = fc.uint8Array({ minLength: 30, maxLength: 30 });
    await fc.assert(
      fc.property(
        rectangles,
        margins,
        fc.option(maskBounds, { nil: undefined, freq: 2 }),
        fc.constantFrom<RectangleCoverage>('clipped', 'unclipped'),
        bytes,
        bytes,
        (rect, margin, masked, mode, covBytes, maskBytes) => {
          const page =
            margin === undefined
              ? undefined
              : { left: rect.left - margin[0], top: rect.top - margin[1], right: rect.right + margin[2], bottom: rect.bottom + margin[3] };
          const clip: Clip =
            masked === undefined
              ? { rect }
              : { rect, mask: { bounds: masked, coverage: maskBytes.slice(0, (masked.right - masked.left) * (masked.bottom - masked.top)) } };
          const actual = covBytes.slice();
          clipCoverage(clip, testBand, actual, mode, page);
          expect([...actual]).toStrictEqual(referenceClipCoverage(clip, testBand, covBytes, mode, page));
        },
      ),
    );
  });
});
