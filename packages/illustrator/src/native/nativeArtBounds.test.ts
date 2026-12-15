import type { Item, Layer } from '../model/illustratorDocument.ts';
import type { NativePointFormatter } from './writePath.ts';

import { describe, expect, it } from 'vitest';

import { nativeArtBounds } from './nativeArtBounds.ts';
import { createPointFormatter } from './writePath.ts';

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

  it('formats each point through the formatter it is given and bounds the same as without one', () => {
    const layers = [{ name: 'Visible', items: [square(0), square(20.5)] }];
    const format = createPointFormatter();
    let calls = 0;
    const counting: NativePointFormatter = (point, yOffset) => {
      calls++;
      return format(point, yOffset);
    };
    expect(nativeArtBounds(layers, -50, counting)).toStrictEqual(nativeArtBounds(layers, -50));
    expect(calls).toBe(8);
  });
});
