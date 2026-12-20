import type { Item, Layer } from '../model/illustratorDocument.ts';

import { describe, expect, it } from 'vitest';

import { MATRIX_PLACEMENTS, cornerRaster } from '../testing/matrixRasters.ts';

import { nativeArtBounds } from './nativeArtBounds.ts';

const square = (left: number): Item => ({
  kind: 'path',
  geometry: {
    subpaths: [
      {
        start: [left, left],
        segments: [
          { kind: 'line', to: [left + 10, left] },
          { kind: 'line', to: [left + 10, left + 10] },
          { kind: 'line', to: [left, left + 10] },
        ],
      },
    ],
  },
  fill: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] } },
});

describe('native art bounds', () => {
  it('reads no item of a hidden layer', () => {
    let reads = 0;
    const hiddenItems = [square(50)];
    const hidden: Layer = {
      name: 'Hidden',
      visible: false,
      get items(): ReadonlyArray<Item> {
        reads++;
        return hiddenItems;
      },
    };
    expect(nativeArtBounds([{ name: 'Visible', items: [square(0)] }, hidden], 0)).toStrictEqual({ minX: 0, minY: 0, maxX: 10, maxY: 10 });
    expect(reads).toBe(0);
  });

  // The tokens [8.6602540378 5 −3 5.1961524227 40 60.3923048454] of a 3 × 2 raster give the column products 25.9807621134, 15, −6 and 10.3923048454, and corners (40, 60.3923048454), (65.9807621134, 75.3923048454), (46, 50) and (71.9807621134, 65), each at native precision.
  it('bounds a raster turned 30 degrees by the corners its stored tokens place', () => {
    expect(nativeArtBounds([{ name: 'Image', items: [cornerRaster(MATRIX_PLACEMENTS.turned30)] }], 0)).toStrictEqual({
      minX: 40,
      minY: 50,
      maxX: 71.9807621134,
      maxY: 75.3923048454,
    });
  });

  // The tokens [0.2 0.2 0 0.5 0.1 0.1] put a corner at 0.1 + 0.2 on each axis, which binary arithmetic makes 0.30000000000000004 and native precision 0.3.
  it('rounds each corner of a turned raster at native precision', () => {
    const raster: Item = {
      kind: 'raster',
      width: 1,
      height: 1,
      matrix: [0.2, 0.2, 0, 0.5, 0.1, -0.4],
      color: { space: 'cmyk', samples: new Uint8Array(4) },
      alpha: Uint8Array.of(255),
    };
    expect(nativeArtBounds([{ name: 'Image', items: [raster] }], 0)).toStrictEqual({ minX: 0.1, minY: -0.4, maxX: 0.3, maxY: 0.3 });
  });
});
