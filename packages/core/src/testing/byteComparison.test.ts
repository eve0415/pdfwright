import { describe, expect, it } from 'vitest';

import { comparison } from './byteComparison.ts';

describe('byte comparison', () => {
  it('compares the bytes in equal views with different starting offsets', () => {
    const actual = Uint16Array.of(0xff_ff, 0x12_34, 0x56_78, 0xff_ff).subarray(1, 3);
    const expected = Uint16Array.of(0x12_34, 0x56_78, 0xff_ff).subarray(0, 2);
    expect(comparison(actual, expected)).toStrictEqual([4, -1]);
  });

  it('reports the first differing byte relative to the view', () => {
    const actual = Uint32Array.of(0xff_ff_ff_ff, 0, 0).subarray(1);
    const expected = Uint32Array.of(0, 0);
    const bytes = new Uint8Array(actual.buffer, actual.byteOffset, actual.byteLength);
    bytes[3] = 1;
    bytes[7] = 2;
    expect(comparison(actual, expected)).toStrictEqual([8, 3]);
  });

  it('reports where an otherwise identical shorter view ends in either order', () => {
    const actual = Int16Array.of(-2, 0, 4);
    const prefix = actual.slice(0, 2);
    expect([comparison(actual, prefix), comparison(prefix, actual)]).toStrictEqual([
      [6, 4],
      [4, 4],
    ]);
  });

  it('reports a differing byte before the end of the shorter view', () => {
    expect(comparison(Int16Array.of(-2, 0, 4), Int16Array.of(-2, 0x7f_ff))).toStrictEqual([6, 2]);
  });

  it('reports differing array types with identical bytes', () => {
    expect(comparison(Uint8Array.of(0, 0), Uint16Array.of(0))).toStrictEqual([2, 'array type']);
  });
});
