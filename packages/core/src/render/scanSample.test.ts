import type { FillRule, FlatPath, Point } from './path.ts';

import { expect, it } from 'vitest';

import { RenderMemory } from './renderMemory.ts';
import { scanCoverage } from './scan.ts';

const point = (x: number, y: number): Point => ({ x, y });
const polygon = (start: Point, ...points: ReadonlyArray<Point>): FlatPath['subpaths'][number] => ({ start, points, closed: false });

const band = { left: 0, top: 0, right: 5, bottom: 3 };

const scan = (subpaths: FlatPath['subpaths'], fillRule: FillRule): Array<number> => {
  const output = new Uint8Array(15).fill(77);
  scanCoverage({ fillRule, subpaths }, band, output, new RenderMemory(), 'overlapping');
  return [...output];
};

// Both edges of the sliver end on the first sub-scanline midpoint of row 1, y = 1 + 2^-7, and begin 2^-8 above it.
const sliver = polygon(point(1, 1 + 2 ** -8), point(2, 1 + 2 ** -7), point(1.5, 1 + 2 ** -7));
const bar = polygon(point(3.25, 0.5), point(3.75, 0.5), point(3.75, 2.5), point(3.25, 2.5));

it.each<FillRule>(['nonzero', 'even-odd'])('takes no sample at the end of an edge that begins after the sample before it under %s', fillRule => {
  expect(scan([sliver, bar], fillRule)).toStrictEqual([0, 0, 0, 64, 0, 0, 0, 0, 128, 0, 0, 0, 0, 64, 0]);
  expect(scan([bar], fillRule)).toStrictEqual(scan([sliver, bar], fillRule));
});
