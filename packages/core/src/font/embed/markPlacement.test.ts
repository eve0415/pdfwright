import { expect, it } from 'vitest';

import { markPlacer } from './markPlacement.ts';

const BASE_BOX = [0.125, -0.125, 0.625, 0.625] as const;
const MARK_BOX = [0.125, 0.375, 0.375, 0.5] as const;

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
  const upperRightBox = [0.5, 0.5, 0.625, 0.75] as const;
  expect(markPlacer(BASE_BOX, 750)(upperRightBox, 600, codePoint)).toStrictEqual({ x: 0, y: 0, width: 600 });
});
