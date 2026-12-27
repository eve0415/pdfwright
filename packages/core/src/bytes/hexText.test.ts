import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { hexText } from './hexText.ts';

const digitsOf = (bytes: Uint8Array): string => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');

describe('hexText', () => {
  it('writes two lowercase digits a byte, a leading zero included', () => {
    expect([hexText(new Uint8Array()), hexText(Uint8Array.of(0, 9, 10, 0x7f, 0x80, 0xab, 255))]).toStrictEqual(['', '00090a7f80abff']);
  });

  it.each([4095, 4096, 4097, 8193])('writes %i bytes in order, across its chunks', length => {
    const bytes = Uint8Array.from({ length }, (_, index) => index % 251);
    expect(hexText(bytes)).toBe(digitsOf(bytes));
  });

  describe('properties', () => {
    it('agrees with the digits of each byte', async () => {
      await fc.assert(
        fc.property(fc.uint8Array({ maxLength: 64 }), bytes => {
          expect(hexText(bytes)).toBe(digitsOf(bytes));
        }),
      );
    });
  });
});
