import type { RectangleCoverage } from './clip.ts';
import type { Bounds, FlatPath } from './path.ts';

import { expect, it } from 'vitest';

import { ResourceLimitError } from '../error/resourceLimitError.ts';

import { clipCoverage, pixelOverlap, rectangleClip, withClip } from './clip.ts';
import { RenderMemory } from './renderMemory.ts';

const band = { left: 0, top: 0, right: 3, bottom: 2 };
const rect = ({ left, top, right, bottom }: Bounds): FlatPath => ({
  fillRule: 'nonzero',
  subpaths: [
    {
      start: { x: left, y: top },
      points: [
        { x: right, y: top },
        { x: right, y: bottom },
        { x: left, y: bottom },
      ],
      closed: true,
    },
  ],
});
const triangle: FlatPath = {
  fillRule: 'nonzero',
  subpaths: [
    {
      start: { x: 0, y: 0 },
      points: [
        { x: 2, y: 0 },
        { x: 0, y: 2 },
      ],
      closed: true,
    },
  ],
};

// A fill clipped to the rectangle geometrically has exact coverage on its fractional sides, which is not multiplied again; an unclipped one is multiplied by the rectangle's area in each pixel: half of column 0, which the rectangle x 0.5 to 2, y 0 to 1.5 covers from x 0.5, and half of row 1, which it covers to y 1.5.
it('intersects rectangular clips as bounds, and multiplies by their area only a fill not clipped to them', () => {
  const rects: Array<Bounds> = [];
  const covered = (rectangle: RectangleCoverage): Array<number> => {
    const coverage = Uint8Array.of(255, 128, 255, 255, 128, 255);
    const outer = rectangleClip({ left: 0.25, top: 0, right: 2, bottom: 2 });
    withClip(outer, rect({ left: 0.5, top: 0, right: 3, bottom: 1.5 }), band, new RenderMemory({ maxRenderBytes: 0 }), 'accumulate', clip => {
      rects.push(clip.rect);
      clipCoverage(clip, band, coverage, rectangle);
    });
    return [...coverage];
  };
  expect({ clipped: covered('clipped'), unclipped: covered('unclipped'), rects }).toStrictEqual({
    clipped: [255, 128, 0, 255, 128, 0],
    unclipped: [128, 128, 0, 64, 64, 0],
    rects: [
      { left: 0.5, top: 0, right: 2, bottom: 1.5 },
      { left: 0.5, top: 0, right: 2, bottom: 1.5 },
    ],
  });
});

// The coverage of a full band under the triangle's mask intersected with itself, inside the rectangle x 0.25 to 3.
const maskCovered = (rectangle: RectangleCoverage): Array<number> => {
  const coverage = Uint8Array.of(255, 255, 255, 255, 255, 255);
  const memory = new RenderMemory();
  const outer = rectangleClip({ left: 0.25, top: 0, right: 3, bottom: 2 });
  withClip(outer, triangle, band, memory, 'accumulate', first => {
    withClip(first, triangle, band, memory, 'accumulate', clip => {
      clipCoverage(clip, band, coverage, rectangle);
    });
  });
  return [...coverage];
};

// The triangle's mask covers pixel (0, 0) whole and (1, 0) and (0, 1) by half, 128, so the two masks together give 128 × 128 / 255 = 64 there; the rectangle's side at 0.25 multiplies column 0 by 0.75 only for an unclipped fill.
it('intersects nested path masks with each other and multiplies the coverage by their product', () => {
  expect({ clipped: maskCovered('clipped'), unclipped: maskCovered('unclipped') }).toStrictEqual({
    clipped: [255, 64, 0, 64, 0, 0],
    unclipped: [191, 64, 0, 48, 0, 0],
  });
});

it('uses only the mask box within the active band and leaves the parent reusable', () => {
  const coverage = Uint8Array.of(255, 255, 255);
  const row = { ...band, top: 1 };
  const memory = new RenderMemory({ maxRenderBytes: 18 });
  const outer = rectangleClip(band);
  withClip(outer, triangle, row, memory, 'accumulate', clip => {
    clipCoverage(clip, row, coverage, 'clipped');
  });
  expect([...coverage]).toStrictEqual([128, 0, 0]);
  clipCoverage(outer, row, coverage.fill(255), 'clipped');
  expect([...coverage]).toStrictEqual([255, 255, 255]);
});

it('clears coverage when the clip and band are disjoint', () => {
  const coverage = new Uint8Array(6).fill(255);
  withClip(rectangleClip(band), triangle, { ...band, top: 2, bottom: 4 }, new RenderMemory(), 'accumulate', clip => {
    clipCoverage(clip, { ...band, top: 2, bottom: 4 }, coverage, 'clipped');
  });
  expect([...coverage]).toStrictEqual([0, 0, 0, 0, 0, 0]);
});

// The rectangle x -1.875 to -1.125 covers three quarters of pixel (-2, -1): 255 for a clipped fill and 191 for an unclipped one.
it('keeps the one pixel of a negative one-column rectangle and clears the rows below it', () => {
  const band = { left: -3, top: -2, right: 0, bottom: 1 };
  const covered = (rectangle: RectangleCoverage): Array<number> => {
    const coverage = new Uint8Array(9).fill(255);
    clipCoverage(rectangleClip({ left: -1.875, top: -1, right: -1.125, bottom: 0 }), band, coverage, rectangle);
    return [...coverage];
  };
  expect({ clipped: covered('clipped'), unclipped: covered('unclipped') }).toStrictEqual({
    clipped: [0, 0, 0, 0, 255, 0, 0, 0, 0],
    unclipped: [0, 0, 0, 0, 191, 0, 0, 0, 0],
  });
});

it('scans a rectangle with a displaced closing point', () => {
  const shape: FlatPath = {
    fillRule: 'nonzero',
    subpaths: [
      {
        start: { x: 0, y: 0 },
        points: [
          { x: 2, y: 0 },
          { x: 2, y: 2 },
          { x: 0, y: 2 },
          { x: 1, y: 1 },
        ],
        closed: true,
      },
    ],
  };
  const coverage = new Uint8Array(6).fill(255);
  withClip(rectangleClip(band), shape, band, new RenderMemory(), 'accumulate', clip => {
    clipCoverage(clip, band, coverage, 'clipped');
  });
  expect([...coverage]).toStrictEqual([128, 255, 0, 128, 255, 0]);
});

it('bounds scratch for a rectangle followed by a retraced edge', () => {
  const shape: FlatPath = {
    fillRule: 'nonzero',
    subpaths: [
      {
        start: { x: 0, y: 0 },
        points: [
          { x: 2, y: 0 },
          { x: 2, y: 2 },
          { x: 0, y: 2 },
          { x: 0, y: 0 },
          { x: 2.5, y: 1 },
        ],
        closed: false,
      },
    ],
  };
  const coverage = new Uint8Array(6).fill(255);
  const use = (maxRenderBytes: number): void => {
    withClip(rectangleClip(band), shape, band, new RenderMemory({ maxRenderBytes }), 'accumulate', clip => {
      clipCoverage(clip, band, coverage, 'clipped');
    });
  };
  const beyond = (): void => {
    use(53);
  };
  expect(beyond).toThrow(ResourceLimitError);
  expect(beyond).toThrow(expect.objectContaining({ reason: 'max-render-bytes' }));
  use(54);
  expect([...coverage]).toStrictEqual([255, 255, 0, 255, 255, 0]);
});

it('clears a disjoint fractional path and rectangle within the same pixel', () => {
  const shape: FlatPath = {
    fillRule: 'nonzero',
    subpaths: [
      {
        start: { x: 0, y: 0 },
        points: [
          { x: 0.5, y: 0 },
          { x: 0, y: 1 },
        ],
        closed: true,
      },
    ],
  };
  const coverage = new Uint8Array(6).fill(255);
  const outer = rectangleClip({ ...band, left: 0.75 });
  withClip(outer, shape, band, new RenderMemory({ maxRenderBytes: 0 }), 'accumulate', clip => {
    clipCoverage(clip, band, coverage, 'clipped');
  });
  expect([...coverage]).toStrictEqual([0, 0, 0, 0, 0, 0]);
});

it('rounds mask products up when their fractional part is greater than one half', () => {
  const coverage = new Uint8Array(6).fill(128);
  const shape: FlatPath = {
    fillRule: 'nonzero',
    subpaths: [
      {
        start: { x: 0, y: 0 },
        points: [
          { x: 1.5, y: 0 },
          { x: 0, y: 1.5 },
        ],
        closed: true,
      },
    ],
  };
  withClip(rectangleClip(band), shape, band, new RenderMemory(), 'accumulate', clip => {
    clipCoverage(clip, band, coverage, 'clipped');
  });
  expect([...coverage]).toStrictEqual([112, 16, 0, 16, 0, 0]);
});

it('uses the chosen fill rule on overlapping clip contours', () => {
  const shape: FlatPath = {
    fillRule: 'even-odd',
    subpaths: [
      ...rect({ left: 0.125, top: 0.25, right: 0.625, bottom: 0.75 }).subpaths,
      ...rect({ left: 0.375, top: 0.25, right: 0.875, bottom: 0.75 }).subpaths,
    ],
  };
  const coverage = new Uint8Array(6).fill(255);
  withClip(rectangleClip(band), shape, band, new RenderMemory(), 'overlapping', clip => {
    clipCoverage(clip, band, coverage, 'clipped');
  });
  expect([...coverage]).toStrictEqual([64, 0, 0, 0, 0, 0]);
});

it.each([
  { page: { left: 0, top: 0, right: 3, bottom: 2 }, expected: [151, 150, 113, 111, 98, 97], divisions: [] },
  {
    page: { left: 0, top: 0, right: 2.875, bottom: 1.9375 },
    expected: [151, 150, 129, 118, 105, 119],
    divisions: [
      [0, 2.875, 2],
      [0, 1.9375, 1],
    ],
  },
])('normalizes only pixels cut by a page edge, sharing each denominator across the band', ({ page, expected, divisions }) => {
  const coverage = Uint8Array.of(201, 150, 151, 197, 131, 173);
  const calls: Array<[number, number, number]> = [];
  const clip = rectangleClip({ left: 0.25, top: 0, right: 2.75, bottom: 1.75 });
  clipCoverage(clip, band, coverage, 'unclipped', page, (from, to, pixel) => {
    calls.push([from, to, pixel]);
    return pixelOverlap(from, to, pixel);
  });
  expect([...coverage]).toStrictEqual(expected);
  expect(calls.sort((a, b) => b[1] - a[1])).toStrictEqual(divisions);
});
