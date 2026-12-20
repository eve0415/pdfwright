import type { Bounds } from '../geometry/bounds.ts';
import type { Item } from '../model/illustratorDocument.ts';

import { describe, expect, it } from 'vitest';

import { itemsOnPage, measureItems } from './pageItems.ts';

describe('items on a page', () => {
  // [3k 4k −4m 3m e f] is a rectangle turned so that its row edge runs from (e, f) along (3k, 4k), whose midpoint (−7088.55, −6777.1) is the top-left corner of the page below. Along the edge normal (−4k, 3k) the projections are sums of products near 1.6e7, whose binary rounding error exceeds an unscaled tolerance of 1e-9 but not 1e-9 times the normal's length 5k = 2790.5, so the raster only touches that page.
  const [k, m] = [558.1, 562.9];
  const raster: Item = {
    kind: 'raster',
    width: 3,
    height: 2,
    matrix: [3 * k, 4 * k, -4 * m, 3 * m, -7925.7, -7893.3],
    color: { space: 'cmyk', samples: new Uint8Array(24) },
    alpha: new Uint8Array(6).fill(255),
  };
  const onPage = (minX: number): ReadonlyArray<Item> => {
    const page: Bounds = { minX, minY: -6877.1, maxX: -6988.55, maxY: -6777.1 };
    return itemsOnPage(measureItems([raster], 5), { given: page, written: page, fractionDigits: 5 }).map(({ item }) => item);
  };

  it.each([
    { case: 'whose corner lies on its row edge', minX: -7088.55, items: [] },
    { case: 'whose corner lies a thousandth of a point inside its row edge', minX: -7088.551, items: [raster] },
  ])('keeps a turned raster at the scale of the canvas only on a page $case', ({ minX, items }) => {
    expect(onPage(minX)).toStrictEqual(items);
  });
});
