import { describe, expect, it } from 'vitest';

import { alphaRow, colourKeyRow, unblendRow } from './samples.ts';

// A sentinel in the bytes past what a call should write, so that a write past the window shows.
const SENTINEL = 0xee;

const output = (length: number): Uint8Array => new Uint8Array(length).fill(SENTINEL);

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
