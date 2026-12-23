import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { annotationFlags } from './annotationFlags.ts';

describe('annotation flags', () => {
  it('reads Hidden from bit 2, Print from bit 3 and NoView from bit 6', () => {
    const flags = [0, 2, 4, 6, 1, 5, 0xff_ff_ff_fb, 32, 16, 64, 36].map(value => annotationFlags({ kind: 'integer', value }));
    expect(flags).toStrictEqual([
      { hidden: false, print: false, noView: false, printable: false },
      { hidden: true, print: false, noView: false, printable: false },
      { hidden: false, print: true, noView: false, printable: true },
      { hidden: true, print: true, noView: false, printable: false },
      { hidden: false, print: false, noView: false, printable: false },
      { hidden: false, print: true, noView: false, printable: true },
      { hidden: true, print: false, noView: true, printable: false },
      { hidden: false, print: false, noView: true, printable: false },
      { hidden: false, print: false, noView: false, printable: false },
      { hidden: false, print: false, noView: false, printable: false },
      { hidden: false, print: true, noView: true, printable: true },
    ]);
  });

  it('reads an absent or non-integer F as no flags and a negative one as its 32-bit pattern', () => {
    expect([annotationFlags(), annotationFlags({ kind: 'real', value: 4 }), annotationFlags({ kind: 'integer', value: -3 })]).toStrictEqual([
      { hidden: false, print: false, noView: false, printable: false },
      { hidden: false, print: false, noView: false, printable: false },
      { hidden: false, print: true, noView: true, printable: true },
    ]);
  });
  // ISO 32000-1:2008, 12.5.3: the flag word is a 32-bit integer, so an integer beyond 32 bits is read by its low 32 bits.
  it.each([
    { value: 2 ** 31, hidden: false, print: false, noView: false },
    { value: 2 ** 32 - 1, hidden: true, print: true, noView: true },
    { value: 2 ** 32 + 36, hidden: false, print: true, noView: true },
    { value: -(2 ** 32) + 2, hidden: true, print: false, noView: false },
    { value: -(2 ** 32) - 4, hidden: false, print: true, noView: true },
  ])('reads $value by its low 32 bits', ({ value, hidden, print, noView }) => {
    expect(annotationFlags({ kind: 'integer', value })).toStrictEqual({ hidden, print, noView, printable: print && !hidden });
  });
});

describe('properties', () => {
  const WORD = 2n ** 32n;

  it('reads Hidden, Print and NoView from the low 32 bits of any integer', async () => {
    await fc.assert(
      fc.property(fc.integer({ min: Number.MIN_SAFE_INTEGER + 2 ** 32, max: Number.MAX_SAFE_INTEGER - 2 ** 32 }), value => {
        // An independent reading of the two's-complement word in exact integer arithmetic.
        const word = ((BigInt(value) % WORD) + WORD) % WORD;
        const hidden = (word & 2n) !== 0n;
        const print = (word & 4n) !== 0n;
        const noView = (word & 32n) !== 0n;
        const expected = { hidden, print, noView, printable: print && !hidden };
        expect([annotationFlags({ kind: 'integer', value }), annotationFlags({ kind: 'integer', value: value + 2 ** 32 })]).toStrictEqual([expected, expected]);
      }),
    );
  });
});
