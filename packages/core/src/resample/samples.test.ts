import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { codeOf, rowBytes, sampleAt, unpackRow } from './samples.ts';

// A sentinel in the bytes past what a call should write, so that a write past the window shows.
const SENTINEL = 0xee;

const output = (length: number): Uint8Array => new Uint8Array(length).fill(SENTINEL);

describe('rowBytes', () => {
  it.each([
    [8, 1, 1, 1],
    [9, 1, 1, 2],
    [5, 3, 4, 8],
    [3, 3, 8, 9],
    [3, 1, 16, 6],
    [3, 2, 2, 2],
  ])('gives %i samples of %i components of %i bits a row of %i whole bytes (ISO 32000-1:2008, 8.9.3)', (width, channels, bits, bytes) => {
    expect(rowBytes(width, channels, bits)).toBe(bytes);
  });
});

describe('sampleAt', () => {
  // ISO 32000-1:2008, 8.9.3: samples occupy the high-order bits first, including both bytes of a 16-bit component.
  it.each([
    [1, [0xb2, 0x69], [1, 0, 1, 1, 0, 0, 1, 0, 0, 1, 1, 0, 1, 0, 0, 1]],
    [2, [0x1b, 0xe4], [0, 1, 2, 3, 3, 2, 1, 0]],
    [4, [0x1e, 0xa3], [1, 14, 10, 3]],
    [8, [17, 203, 5, 128], [17, 203, 5, 128]],
    [16, [0x12, 0x34, 0xab, 0xcd, 0x00, 0xff], [0x12_34, 0xab_cd, 0x00_ff]],
  ])('reads every %i-bit sample across byte boundaries', (bits, bytes, expected) => {
    const row = Uint8Array.from(bytes);
    expect(expected.map((_, index) => sampleAt(row, index, bits))).toStrictEqual(expected);
  });
});

describe('codeOf', () => {
  // Each n-bit sample c maps onto the 8-bit code at the same place of the range, 255 × c / (2^n − 1), which is a whole code for 1, 2, 4 and 8 bits.
  it.each([
    [1, [0, 255]],
    [2, [0, 85, 170, 255]],
    [4, [0, 17, 34, 51, 68, 85, 102, 119, 136, 153, 170, 187, 204, 221, 238, 255]],
  ])('maps every %i-bit sample onto its 8-bit code', (bits, codes) => {
    expect(Array.from({ length: 2 ** bits }, (_, sample) => codeOf(sample, bits))).toStrictEqual(codes);
  });

  it('keeps every 8-bit sample as it is', () => {
    expect(Array.from({ length: 256 }, (_, sample) => codeOf(sample, 8))).toStrictEqual(Array.from({ length: 256 }, (_, sample) => sample));
  });

  it('maps 16-bit samples onto the nearest code, either side of each rounding boundary', () => {
    // 128 / 257 is below half a code and 129 / 257 above it; 32767 / 257 is 127.498 and 32768 / 257 is 127.502; 65534 / 257 is 254.996.
    expect([0, 1, 128, 129, 32_767, 32_768, 65_534, 65_535].map(sample => codeOf(sample, 16))).toStrictEqual([0, 0, 0, 1, 127, 128, 255, 255]);
  });

  describe('properties', () => {
    it('maps a 16-bit sample c onto c / 257 rounded to the nearest code', async () => {
      await fc.assert(
        fc.property(fc.integer({ min: 0, max: 65_535 }), sample => {
          // Rounding c / 257 half up in integers: floor((2c + 257) / 514).
          expect(codeOf(sample, 16)).toBe(Math.floor((2 * sample + 257) / 514));
        }),
      );
    });
  });
});

describe('unpackRow', () => {
  it('unpacks 1-bit samples from a window starting inside a byte', () => {
    // Bits 1011 0010 0100 0000: samples 5 to 9 are 0, 1, 0, 0 and 1.
    const row = Uint8Array.of(0b1011_0010, 0b0100_0000);
    const codes = output(6);
    const indices = output(6);
    unpackRow(row, { start: 5, end: 10 }, 1, 1, 'codes', codes);
    unpackRow(row, { start: 5, end: 10 }, 1, 1, 'indices', indices);
    expect([[...codes], [...indices]]).toStrictEqual([
      [0, 255, 0, 0, 255, SENTINEL],
      [0, 1, 0, 0, 1, SENTINEL],
    ]);
  });

  it('unpacks 2-bit samples from a window starting inside a byte', () => {
    // Samples 0, 1, 3, 2 then 3, 0, 1, 2: the window from sample 3 to 7 holds 2, 3, 0 and 1.
    const row = Uint8Array.of(0b0001_1110, 0b1100_0110);
    const codes = output(5);
    const indices = output(5);
    unpackRow(row, { start: 3, end: 7 }, 1, 2, 'codes', codes);
    unpackRow(row, { start: 3, end: 7 }, 1, 2, 'indices', indices);
    expect([[...codes], [...indices]]).toStrictEqual([
      [170, 255, 0, 85, SENTINEL],
      [2, 3, 0, 1, SENTINEL],
    ]);
  });

  it('unpacks 4-bit samples of three components from a window whose first component starts inside a byte', () => {
    // Samples (1, 2, 3), (4, 5, 6), (7, 8, 9), (10, 11, 12): the window of samples 1 and 2 starts at the low nibble of the second byte.
    const row = Uint8Array.of(0x12, 0x34, 0x56, 0x78, 0x9a, 0xbc);
    const codes = output(7);
    const indices = output(7);
    unpackRow(row, { start: 1, end: 3 }, 3, 4, 'codes', codes);
    unpackRow(row, { start: 1, end: 3 }, 3, 4, 'indices', indices);
    expect([[...codes], [...indices]]).toStrictEqual([
      [68, 85, 102, 119, 136, 153, SENTINEL],
      [4, 5, 6, 7, 8, 9, SENTINEL],
    ]);
  });

  it('copies the window of 8-bit samples of two components in either mode', () => {
    const row = Uint8Array.of(10, 20, 30, 40, 50, 60);
    const codes = output(5);
    const indices = output(5);
    unpackRow(row, { start: 1, end: 3 }, 2, 8, 'codes', codes);
    unpackRow(row, { start: 1, end: 3 }, 2, 8, 'indices', indices);
    expect([[...codes], [...indices]]).toStrictEqual([
      [30, 40, 50, 60, SENTINEL],
      [30, 40, 50, 60, SENTINEL],
    ]);
  });

  it('maps a window of 16-bit samples onto their nearest codes', () => {
    // Samples 129, 32768 and 65534, high byte first; the window holds the last two.
    const row = Uint8Array.of(0x00, 0x81, 0x80, 0x00, 0xff, 0xfe);
    const codes = output(3);
    unpackRow(row, { start: 1, end: 3 }, 1, 16, 'codes', codes);
    expect([...codes]).toStrictEqual([128, 255, SENTINEL]);
  });
});
