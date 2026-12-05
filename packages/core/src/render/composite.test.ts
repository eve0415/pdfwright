import { expect, it } from 'vitest';

import { compositeSpan } from './composite.ts';

it('composites an sRGB span over straight alpha and leaves pixels outside the span untouched', () => {
  const rgba = Uint8ClampedArray.of(0, 0, 0, 0, 80, 180, 220, 96, 1, 2, 3, 255, 255, 255, 255, 255, 9, 9, 9, 255);
  compositeSpan(rgba, 1, Uint8Array.of(191, 0, 255), [200, 100, 20, 128]);
  expect([...rgba]).toStrictEqual([0, 0, 0, 0, 154, 131, 97, 156, 1, 2, 3, 255, 227, 177, 137, 255, 9, 9, 9, 255]);
});

it('preserves straight source colour on a transparent backdrop and rounds effective alpha', () => {
  const rgba = Uint8ClampedArray.of(25, 50, 100, 0, 0, 0, 0, 0);
  compositeSpan(rgba, 0, Uint8Array.of(191, 1), [30, 90, 210, 96]);
  expect([...rgba]).toStrictEqual([30, 90, 210, 72, 0, 0, 0, 0]);
});

it('retains one coverage level at full source alpha', () => {
  const rgba = new Uint8ClampedArray(8);
  compositeSpan(rgba, 0, Uint8Array.of(1, 0), [30, 90, 210, 255]);
  expect([...rgba]).toStrictEqual([30, 90, 210, 1, 0, 0, 0, 0]);
});
