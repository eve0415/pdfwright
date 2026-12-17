import { describe, expect, it } from 'vitest';

import { sampleAt } from './samples.ts';

// A row of 2^28 + 1 bytes passes 2^31 bits and the 128 MB memory limit of a Cloudflare Worker, so this runs in the node project only.
describe('sampleAt', () => {
  it('reads 1-bit samples either side of bit 2^31', () => {
    const row = new Uint8Array(2 ** 28 + 1);
    row[2 ** 28 - 1] = 0b0000_0001;
    row[2 ** 28] = 0b1000_0000;
    expect([2 ** 31 - 2, 2 ** 31 - 1, 2 ** 31, 2 ** 31 + 1].map(index => sampleAt(row, index, 1))).toStrictEqual([0, 1, 1, 0]);
  });
});
