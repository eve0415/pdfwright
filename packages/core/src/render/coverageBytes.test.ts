import { expect, it } from 'vitest';

import { multiplyBytes, uniteBytes } from './coverageBytes.ts';

const BYTES = Array.from({ length: 256 }, (_, value) => value);
const table = (combine: (a: number, b: number) => number): Array<number> => BYTES.flatMap(a => BYTES.map(b => combine(a, b)));

it('multiplies every pair of bytes as fractions of 255, rounded half up', () => {
  expect(table(multiplyBytes)).toStrictEqual(table((a, b) => Math.floor((a * b) / 255 + 0.5)));
});

it('unites every pair of bytes as a + b − a × b, rounded half up', () => {
  expect(table(uniteBytes)).toStrictEqual(table((a, b) => Math.floor(a + b - (a * b) / 255 + 0.5)));
});
