import { describe, expect, it } from 'vitest';

import { inflateZlib } from '../flate/inflate.ts';

import { zeroRunZlib } from './zeroRunZlib.ts';

describe('zeroRunZlib', () => {
  it('inflates to its literals, a zero, and 258 zeros for each match, with a truncated trailer for the missing Adler-32', () => {
    const { data, warnings } = inflateZlib(zeroRunZlib([5, 0x58, 143], 3));
    expect(data).toStrictEqual(Uint8Array.from([5, 0x58, 143, ...new Uint8Array(1 + 3 * 258)]));
    expect(warnings.map(({ code }) => code)).toStrictEqual(['truncated-trailer']);
  });
});
