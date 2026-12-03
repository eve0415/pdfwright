import { expect, it } from 'vitest';

import { markPlacer } from './markPlacement.ts';

const BASE_BOX = [0.125, -0.125, 0.625, 0.625] as const;
const MARK_BOX = [0.125, 0.375, 0.375, 0.5] as const;
const DAKUTEN_BOX = [0.67, 0.6, 0.93, 0.8] as const;

it('uses half the base advance when the base has no ink bounds', () => {
  expect(markPlacer('empty', 750)(MARK_BOX, 600, 0x3_01)).toStrictEqual({ x: 125, y: 0, width: 600 });
});

it('uses half the mark advance when the mark has no ink bounds', () => {
  expect(markPlacer(BASE_BOX, 750)(undefined, 600, 0x3_01)).toStrictEqual({ x: 75, y: 0, width: 600 });
});

it('places the first and last code points of a Below range below the base', () => {
  const points = [0x3_15, 0x3_16, 0x3_19, 0x3_1a];
  expect(points.map(point => markPlacer(BASE_BOX, 750)(MARK_BOX, 600, point))).toStrictEqual([
    { x: 125, y: 0, width: 600 },
    { x: 125, y: -687.5, width: 600 },
    { x: 125, y: -687.5, width: 600 },
    { x: 125, y: 0, width: 600 },
  ]);
});

it.each([0x30_99, 0x30_9a])('keeps the nominal offset of a kana voicing mark %i', codePoint => {
  expect(markPlacer(BASE_BOX, 1000)(DAKUTEN_BOX, 1000, codePoint)).toStrictEqual({ x: 0, y: 0, width: 1000 });
});

it.each([
  { name: 'proportional', advance: 870, x: -60 },
  { name: 'halfwidth', advance: 500, x: -430 },
])('fits the ink of a kana voicing mark within a $name kana advance', ({ advance, x }) => {
  expect(markPlacer(BASE_BOX, advance)(DAKUTEN_BOX, 1000, 0x30_99)).toStrictEqual({ x, y: 0, width: 1000 });
});

it('starts a zero-advance kana voicing mark at the end of its base advance', () => {
  const mark = [-0.3, 0.6, -0.1, 0.8] as const;
  expect(markPlacer(BASE_BOX, 1000)(mark, 0, 0x30_99)).toStrictEqual({ x: 1000, y: 0, width: 0 });
});
