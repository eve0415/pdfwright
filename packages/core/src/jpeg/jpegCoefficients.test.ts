import type { Frame } from './jpegSyntax.ts';

import { describe, expect, it } from 'vitest';

import { ResourceLimitError } from '../error/resourceLimitError.ts';

import { allocateCoefficients, coefficientBytes, nonInterleavedGrid, paddedGrids } from './jpegCoefficients.ts';

// A frame of the given size whose components take the sampling factor bytes in order, as frameHeader returns it for three or four components.
const frameOf = (width: number, height: number, sampling: ReadonlyArray<number>): Frame => {
  const components = sampling.map((factors, index) => ({ id: index + 1, horizontal: Math.floor(factors / 16), vertical: factors % 16, quantization: 0 }));
  return {
    width,
    height,
    components,
    maxHorizontal: Math.max(...components.map(component => component.horizontal)),
    maxVertical: Math.max(...components.map(component => component.vertical)),
  };
};

const nonInterleaved = (frame: Frame): Array<string> =>
  frame.components.map((_, index) => {
    const grid = nonInterleavedGrid(frame, index);
    return `${String(grid.columns)}x${String(grid.rows)}`;
  });

const padded = (frame: Frame): Array<string> => paddedGrids(frame).map(grid => `${String(grid.columns)}x${String(grid.rows)}`);

// A forged frame of 2^24 × 2^25 pixels has 2^43 blocks of 64 two-byte coefficients, 2^50 bytes, past the memory any engine maps for one array (ECMA-262 16th edition (ES2025), 6.2.9.1).
const allocateTooMuch = (): void => {
  allocateCoefficients(frameOf(2 ** 24, 2 ** 25, [0x11]));
};

describe('jpeg coefficient grids', () => {
  // The non-interleaved grids are libjpeg-turbo 2.1.5's width_in_blocks × height_in_blocks for the same frames, read through jpeg_read_coefficients.
  it.each([
    { name: '25 × 17 sampled 3 × 2, 2 × 1 and 1 × 1', frame: frameOf(25, 17, [0x32, 0x21, 0x11]), grids: ['4x3', '3x2', '2x2'], whole: ['6x4', '4x2', '2x2'] },
    { name: '1 × 25 sampled 1 × 4, 1 × 3 and 1 × 1', frame: frameOf(1, 25, [0x14, 0x13, 0x11]), grids: ['1x4', '1x3', '1x1'], whole: ['1x4', '1x3', '1x1'] },
    { name: '17 × 9 sampled 2 × 2, 2 × 1 and 1 × 1', frame: frameOf(17, 9, [0x22, 0x21, 0x11]), grids: ['3x2', '3x1', '2x1'], whole: ['4x2', '4x1', '2x1'] },
  ])('gives a non-interleaved scan of $name the blocks of ⌈xi / 8⌉ × ⌈yi / 8⌉ and the buffer whole MCUs', ({ frame, grids, whole }) => {
    expect({ nonInterleaved: nonInterleaved(frame), padded: padded(frame) }).toStrictEqual({ nonInterleaved: grids, padded: whole });
  });

  it('counts 128 bytes per block of every padded grid', () => {
    // 6 × 4 + 4 × 2 + 2 × 2 blocks.
    expect(coefficientBytes(frameOf(25, 17, [0x32, 0x21, 0x11]))).toBe(36 * 128);
    // Four components sampled 3 × 3 over 65,535 × 65,535 pixels: 2,731 × 2,731 MCUs of 9 blocks each, past 2³².
    expect(coefficientBytes(frameOf(65_535, 65_535, [0x33, 0x33, 0x33, 0x33]))).toBe(34_368_127_488);
  });

  it('throws ResourceLimitError allocation-failed with the bytes of a coefficient buffer the engine cannot allocate', () => {
    expect(allocateTooMuch).toThrow(ResourceLimitError);
    expect(allocateTooMuch).toThrow(expect.objectContaining({ reason: 'allocation-failed', length: 2 ** 50 }));
  });
});
