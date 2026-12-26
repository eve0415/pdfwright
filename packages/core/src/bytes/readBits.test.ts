import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { largestValue, readBits } from './readBits.ts';

// The same field read as the digits of the whole array written out in binary.
const spelled = (data: Uint8Array, position: number, bits: number): number => {
  const digits = Array.from(data, byte => byte.toString(2).padStart(8, '0')).join('');
  return Number.parseInt(digits.slice(position, position + bits).padEnd(bits, '0'), 2);
};

describe('readBits', () => {
  it('reads a field across byte boundaries, high bit first', () => {
    const data = Uint8Array.of(0x12, 0x34, 0x56, 0x78, 0x9a);
    expect([readBits(data, 0, 8), readBits(data, 4, 12), readBits(data, 7, 2), readBits(data, 4, 32)]).toStrictEqual([0x12, 0x2_34, 0b00, 0x23_45_67_89]);
  });

  it('reads the bits past the end as 0', () => {
    expect([readBits(Uint8Array.of(0xff), 4, 8), readBits(Uint8Array.of(0xff), 8, 32), readBits(new Uint8Array(), 0, 1)]).toStrictEqual([0xf0, 0, 0]);
  });

  describe('properties', () => {
    it('reads any field as the binary spelling of the bytes gives it', async () => {
      await fc.assert(
        fc.property(fc.uint8Array({ maxLength: 8 }), fc.nat({ max: 70 }), fc.integer({ min: 1, max: 32 }), (data, position, bits) => {
          expect(readBits(data, position, bits)).toBe(spelled(data, position, bits));
        }),
      );
    });
  });
});

describe('largestValue', () => {
  it('gives 2^bits − 1 from 1 to 32 bits', () => {
    expect([1, 2, 8, 12, 31, 32].map(bits => largestValue(bits))).toStrictEqual([1, 3, 255, 4095, 2_147_483_647, 4_294_967_295]);
  });
});
