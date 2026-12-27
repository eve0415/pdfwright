import type { Matrix } from '../../content/matrix.ts';
import type { TileLayout } from './tile.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { tileLayout } from './tile.ts';

const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

// The layout of a cell from `left` to `right` along both axes, repeated every `step`, at `scale` pixels a unit for a paint that reaches the device pixels 0 to `reach` along both axes.
const layoutOf = (left: number, right: number, step: number, scale: number, reach: number): TileLayout => {
  const layout = tileLayout({ box: [left, left, right, right], xStep: step, yStep: step }, IDENTITY, [scale, 0, 0, scale, 0, 0], {
    left: 0,
    top: 0,
    right: reach,
    bottom: reach,
  });
  if (typeof layout === 'string') {
    throw new TypeError(layout);
  }
  return layout;
};

const sizes = ({ width, height, columns, rows }: TileLayout) => ({ width, height, columns, rows });

describe('the size of a tile', () => {
  it.each([
    // 7 × (29 / 7) and 9008.5 × (9009 / 9008.5), each a last place above the whole number in binary arithmetic.
    ['a step of 7 at 300 pixels an inch', 0, 7, 7, 300 / 72, 1000, { width: 29, height: 29, columns: 29, rows: 29 }],
    [
      'a step that is no whole number of pixels, much larger than the page',
      -25.9,
      8982.6,
      9008.5,
      1,
      100,
      { width: 100, height: 100, columns: 9009, rows: 9009 },
    ],
  ] as const)('is one period where the BBox is as wide as the step: %s', (_case, left, right, step, scale, reach, expected) => {
    expect(sizes(layoutOf(left, right, step, scale, reach))).toStrictEqual(expected);
  });

  it.each([
    ['1/512 of a pixel past a whole number, which holds no ink a byte shows', 10 + 1 / 512, 10],
    ['1/256 of a pixel past a whole number', 10 + 1 / 256, 11],
    ['less than 1/512 of a pixel wide', 1 / 1024, 1],
    ['of no width', 0, 0],
  ])('counts a pixel the BBox reaches into: a BBox %s', (_case, right, expected) => {
    expect(layoutOf(0, right, 20, 1, 100)).toMatchObject({ width: expected, height: expected });
  });
});

describe('properties', () => {
  it('never takes the copies of a cell whose BBox is as wide as its step as overlapping', async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 100_000 }),
        fc.integer({ min: -100_000, max: 100_000 }),
        fc.constantFrom(72, 96, 144, 150, 200, 300, 600),
        (tenths, offset, pixelsPerInch) => {
          const layout = layoutOf(offset / 10, (offset + tenths) / 10, tenths / 10, pixelsPerInch / 72, 1);
          expect([layout.width > layout.columns, layout.height > layout.rows]).toStrictEqual([false, false]);
        },
      ),
    );
  });
});
