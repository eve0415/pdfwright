import type { GradientPaint, Item, Stroke } from '../model/illustratorDocument.ts';

import { describe, expect, it } from 'vitest';

import { visitPaints } from './visitPaints.ts';

const geometry = { subpaths: [] };
const process = (black: number) => ({ kind: 'process', cmyk: [0, 0, 0, black] }) as const;
const stroke: Stroke = { paint: process(0.2), width: 1 };
const gradient: GradientPaint = {
  kind: 'gradient',
  gradient: {
    shape: { kind: 'linear', start: [0, 0], end: [1, 0] },
    stops: [
      { offset: 0, color: process(0) },
      { offset: 1, color: process(1) },
    ],
  },
};
const raster = {
  kind: 'raster',
  width: 1,
  height: 1,
  bounds: { x: 0, y: 0, width: 1, height: 1 },
  color: { space: 'gray', samples: Uint8Array.of(3) },
} as const;

describe('visitPaints', () => {
  it('gives the fill, then the stroke with its stroke, then what groups and clipping groups hold, in order', () => {
    const items: ReadonlyArray<Item<Uint8Array>> = [
      { kind: 'path', geometry, fill: { paint: process(0.1) }, stroke },
      { kind: 'group', items: [{ kind: 'clipGroup', clip: geometry, items: [raster, { kind: 'path', geometry, fill: { paint: gradient } }] }] },
      { kind: 'path', geometry },
      { kind: 'path', geometry, stroke },
    ];
    const visited: Array<unknown> = [];
    visitPaints(items, {
      path: (paint, of) => visited.push([paint, of]),
      raster: color => visited.push(color),
    });
    expect(visited).toStrictEqual([[process(0.1), undefined], [stroke.paint, stroke], raster.color, [gradient, undefined], [stroke.paint, stroke]]);
  });
});
