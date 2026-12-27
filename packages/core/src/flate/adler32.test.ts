import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { seededBytes } from '../testing/seededBytes.ts';

import { adler32, updateAdler32 } from './adler32.ts';
import { seededInput } from './testing/testData.ts';

// RFC 1950, 8.2 and 9: A is 1 plus the bytes and B the sum of each step's A, both modulo 65521, and the checksum is B * 65536 + A. Reduced after every byte, as the RFC's sample code does before its optimisation.
const reference = (data: Uint8Array, checksum = 1): number => {
  let first = checksum % 65_536;
  let second = Math.floor(checksum / 65_536);
  for (const byte of data) {
    first = (first + byte) % 65_521;
    second = (second + first) % 65_521;
  }
  return second * 65_536 + first;
};

describe('adler checksum', () => {
  it('matches known checksums and processes large buffers', () => {
    expect(adler32(new Uint8Array())).toBe(1);
    expect(adler32(new TextEncoder().encode('abc'))).toBe(0x02_4d_01_27);
    expect(adler32(new Uint8Array(100_000).fill(255))).toBe(0x14_9a_30_2c);
  });

  it('continues a checksum across pieces as if the pieces were joined', () => {
    // 3,841 bytes cross the 3,840-byte step after which the sums are reduced.
    const data = seededBytes(3841 + 300, 9);
    const first = data.subarray(0, 3841);
    const rest = data.subarray(3841);
    expect([updateAdler32(adler32(first), rest), updateAdler32(updateAdler32(1, data.subarray(0, 1)), data.subarray(1))]).toStrictEqual([
      reference(data),
      reference(data),
    ]);
  });
  // The largest sums, 65,520 each, followed by bytes of 255 reach the largest values a step of 3,840 bytes can hold, on both sides of one and two steps.
  it.each([63, 64, 65, 3839, 3840, 3841, 7680, 7681])('continues the largest checksum over %i bytes of 255 as the reference does', length => {
    const largest = 65_520 * 65_536 + 65_520;
    const data = new Uint8Array(length).fill(255);
    expect(updateAdler32(largest, data)).toBe(reference(data, largest));
  });
});

describe('properties', () => {
  it('continues a checksum over any split as the reference does over the whole', async () => {
    await fc.assert(
      fc.property(seededInput(12_000), seededInput(12_000), (first, rest) => {
        const joined = new Uint8Array([...first, ...rest]);
        expect(updateAdler32(adler32(first), rest)).toBe(reference(joined));
      }),
    );
  });
});
