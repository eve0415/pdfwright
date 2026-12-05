import type { Bounds, FlatPath } from './path.ts';

import { expect, it } from 'vitest';

import { clipCoverage, rectangleClip, withClip } from './clip.ts';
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

it('intersects rectangular clips geometrically, including fractional edges', () => {
  const coverage = Uint8Array.of(255, 128, 255, 255, 128, 255);
  const memory = new RenderMemory({ maxRenderBytes: 0 });
  const outer = rectangleClip({ left: 0.25, top: 0, right: 2, bottom: 2 });
  withClip(outer, rect({ left: 0.5, top: 0, right: 3, bottom: 1.5 }), band, memory, 'accumulate', clip => {
    clipCoverage(clip, band, coverage);
  });
  expect([...coverage]).toStrictEqual([128, 128, 0, 64, 64, 0]);
});

it('intersects nested path masks with each other and with rectangle coverage', () => {
  const coverage = Uint8Array.of(255, 255, 255, 255, 255, 255);
  const memory = new RenderMemory();
  const outer = rectangleClip({ left: 0.25, top: 0, right: 3, bottom: 2 });
  withClip(outer, triangle, band, memory, 'accumulate', first => {
    withClip(first, triangle, band, memory, 'accumulate', clip => {
      clipCoverage(clip, band, coverage);
    });
  });
  expect([...coverage]).toStrictEqual([191, 64, 0, 48, 0, 0]);
});

it('uses only the mask box within the active band and leaves the parent reusable', () => {
  const coverage = Uint8Array.of(255, 255, 255);
  const row = { ...band, top: 1 };
  const memory = new RenderMemory({ maxRenderBytes: 18 });
  const outer = rectangleClip(band);
  withClip(outer, triangle, row, memory, 'accumulate', clip => {
    clipCoverage(clip, row, coverage);
  });
  expect([...coverage]).toStrictEqual([128, 0, 0]);
  clipCoverage(outer, row, coverage.fill(255));
  expect([...coverage]).toStrictEqual([255, 255, 255]);
});

it('clears coverage when the clip and band are disjoint', () => {
  const coverage = new Uint8Array(6).fill(255);
  withClip(rectangleClip(band), triangle, { ...band, top: 2, bottom: 4 }, new RenderMemory(), 'accumulate', clip => {
    clipCoverage(clip, { ...band, top: 2, bottom: 4 }, coverage);
  });
  expect([...coverage]).toStrictEqual([0, 0, 0, 0, 0, 0]);
});

