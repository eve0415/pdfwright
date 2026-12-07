import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { alphaRow, codeOf, colourKeyRow, rowBytes, unblendRow, unpackRow } from './samples.ts';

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
    it('maps a 16-bit sample c onto c / 257 rounded to the nearest code', () => {
      fc.assert(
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

describe('colourKeyRow', () => {
  it('masks a sample whose every component lies within its range, ends included, and no sample one past either end (ISO 32000-1:2008, 8.9.6.4)', () => {
    // Ranges 10 to 20 for the first component and 100 to 100 for the second; sample 0 would be masked but lies before the window.
    const samples = [
      [15, 100],
      [10, 100],
      [20, 100],
      [9, 100],
      [21, 100],
      [15, 99],
      [15, 101],
      [15, 100],
    ];
    const alpha = output(8);
    colourKeyRow(Uint8Array.from(samples.flat()), { start: 1, end: 8 }, 2, 8, [10, 20, 100, 100], alpha);
    expect([...alpha]).toStrictEqual([0, 0, 255, 255, 255, 255, 0, SENTINEL]);
  });

  it('compares the raw packed samples, not their 8-bit codes', () => {
    // 2-bit samples 0, 1, 2, 3 against the range 1 to 2: as codes they would be 0, 85, 170 and 255.
    const alpha = output(5);
    colourKeyRow(Uint8Array.of(0b0001_1011), { start: 0, end: 4 }, 1, 2, [1, 2], alpha);
    expect([...alpha]).toStrictEqual([255, 0, 0, 255, SENTINEL]);
  });

  it('compares 16-bit samples at both ends of the range and one past', () => {
    // Samples 255, 256, 300 and 301 against 256 to 300.
    const alpha = output(4);
    colourKeyRow(Uint8Array.of(0, 255, 1, 0, 1, 44, 1, 45), { start: 0, end: 4 }, 1, 16, [256, 300], alpha);
    expect([...alpha]).toStrictEqual([255, 0, 0, 255]);
  });
});

describe('alphaRow', () => {
  const EIGHT_BIT = Uint8Array.of(9, 0, 77, 200, 255);

  it('scales samples decoded through Decode [0 1] to bytes, from the window', () => {
    const alpha = output(5);
    alphaRow(EIGHT_BIT, { start: 1, end: 5 }, 8, [0, 1], false, alpha);
    expect([...alpha]).toStrictEqual([0, 77, 200, 255, SENTINEL]);
  });

  it('inverts samples through Decode [1 0]', () => {
    const alpha = output(4);
    alphaRow(EIGHT_BIT, { start: 1, end: 5 }, 8, [1, 0], false, alpha);
    expect([...alpha]).toStrictEqual([255, 178, 55, 0]);
  });

  it('maps samples through a Decode inside the unit range (ISO 32000-1:2008, 8.9.5.2)', () => {
    // 0.2 + s × 0.5 / 255 is 51 + s / 2 in bytes: s = 0, 100 and 254 give 51, 101 and 178.
    const alpha = output(3);
    alphaRow(Uint8Array.of(0, 100, 254), { start: 0, end: 3 }, 8, [0.2, 0.7], false, alpha);
    expect([...alpha]).toStrictEqual([51, 101, 178]);
  });

  it('clamps samples decoded outside 0 to 1', () => {
    // -0.4 + s × 2 / 255 is 2s − 102 in bytes: s = 0 and 40 fall below 0, 60 and 100 give 18 and 98, and 200 is past 255.
    const alpha = output(5);
    alphaRow(Uint8Array.of(0, 40, 60, 100, 200), { start: 0, end: 5 }, 8, [-0.4, 1.6], false, alpha);
    expect([...alpha]).toStrictEqual([0, 0, 18, 98, 255]);
  });

  it('scales 16-bit samples to the nearest byte', () => {
    // 128 × 255 / 65535 is 0.498 and 129 × 255 / 65535 is 0.502; 32768 is 127.502.
    const alpha = output(4);
    alphaRow(Uint8Array.of(0, 128, 0, 129, 128, 0, 255, 255), { start: 0, end: 4 }, 16, [0, 1], false, alpha);
    expect([...alpha]).toStrictEqual([0, 1, 128, 255]);
  });

  it('scales 4-bit samples from a window starting inside a byte', () => {
    // Samples 5, 3, 12, 7: the window holds 3, 12 and 7, which are 51, 204 and 119.
    const alpha = output(4);
    alphaRow(Uint8Array.of(0x53, 0xc7), { start: 1, end: 4 }, 4, [0, 1], false, alpha);
    expect([...alpha]).toStrictEqual([51, 204, 119, SENTINEL]);
  });

  it('paints a stencil where its decoded sample is 0: under Decode [0 1] at samples 0, under [1 0] at samples 1 (ISO 32000-1:2008, 8.9.6.2)', () => {
    const row = Uint8Array.of(0b0110_0000);
    const soft = output(4);
    const stencil = output(4);
    const inverted = output(4);
    alphaRow(row, { start: 0, end: 4 }, 1, [0, 1], false, soft);
    alphaRow(row, { start: 0, end: 4 }, 1, [0, 1], true, stencil);
    alphaRow(row, { start: 0, end: 4 }, 1, [1, 0], true, inverted);
    expect([[...soft], [...stencil], [...inverted]]).toStrictEqual([
      [0, 255, 255, 0],
      [255, 0, 0, 255],
      [0, 255, 255, 0],
    ]);
  });
});

describe('unblendRow', () => {
  it('removes the Matte, c = m + (c′ − m) × 255 / α, clamped, and leaves samples of alpha 0 and 255 as they are (ISO 32000-1:2008, 11.6.5.3)', () => {
    const matte = [200, 40, 90];
    // Alpha 51 is 0.2: 200 + (150 − 200) × 5 is below 0, 40 + 30 × 5 is 190, 90 + 2 × 5 is 100.
    // Alpha 153 is 0.6: 200 + 1 × 255 / 153 is 201.67, 40 − 30 × 255 / 153 is below 0, 90 + 160 × 255 / 153 is past 255.
    const codes = Uint8Array.of(10, 20, 30, 11, 22, 33, 150, 70, 92, 201, 10, 250);
    unblendRow(codes, Uint8Array.of(0, 255, 51, 153), 3, matte);
    expect([...codes]).toStrictEqual([10, 20, 30, 11, 22, 33, 0, 190, 100, 202, 0, 255]);
  });

  it('leaves a row of alpha 0 and a row of alpha 255 as they are', () => {
    const transparent = Uint8Array.of(10, 20, 30, 40);
    const opaque = Uint8Array.of(10, 20, 30, 40);
    unblendRow(transparent, Uint8Array.of(0, 0), 2, [200, 40]);
    unblendRow(opaque, Uint8Array.of(255, 255), 2, [200, 40]);
    expect([[...transparent], [...opaque]]).toStrictEqual([
      [10, 20, 30, 40],
      [10, 20, 30, 40],
    ]);
  });
});
