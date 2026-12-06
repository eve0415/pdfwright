import { describe, expect, it } from 'vitest';

import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { decodePng, pngToRgba8 } from '../png/decodePng.ts';

import { encodePng } from './encodePng.ts';
import { RenderMemory } from './renderMemory.ts';

// A column of pixels whose samples differ from one another, with alpha 255 when `opaque` and 254 on the first pixel otherwise.
const column = (height: number, opaque: boolean): Uint8Array<ArrayBuffer> => {
  const rgba = Uint8Array.from({ length: height * 4 }, (_, index) => (index * 37 + (index >> 8)) & 255);
  for (let pixel = 0; pixel < height; pixel++) {
    rgba[pixel * 4 + 3] = opaque || pixel > 0 ? 255 : 254;
  }
  return rgba;
};

// A page of `width` pixels by `height`, encoded at exactly the bytes reserved and refused one byte under.
const reserves = (width: number, height: number, rgba: Uint8Array<ArrayBuffer>, opaque: boolean, level: 0 | 1, bytes: number) => {
  const encode = (maxRenderBytes: number): Uint8Array => encodePng(width, height, rgba, { opaque, level, memory: new RenderMemory({ maxRenderBytes }) });
  const png = decodePng(encode(bytes));
  const under = (): Uint8Array => encode(bytes - 1);
  expect(under).toThrow(ResourceLimitError);
  expect(under).toThrow(expect.objectContaining({ reason: 'max-render-bytes' }));
  return { colorType: png.colorType, samples: pngToRgba8(png) };
};

// The encoder reserves max(C + 14B + 524,288, 2C + 180) bytes for F filtered bytes (one tag per row and three or four bytes per pixel), B = min(F, 1,048,576) and C the largest compressed size.
// At level 0, C = F + 5 × ceil(F / 65,535) + 6, and at level 1, C = ceil((9F + 10 × ceil(F / 1,048,576)) / 8) + 6.
// Each case below is a column of one to four pixels per row whose F is at a block boundary, where the compressor's term, the larger, shows how many blocks are counted.
describe('the reservation at a block boundary', () => {
  // Level 0 stores blocks of 65,535 bytes.
  describe('at level 0', () => {
    // F = 4 × 13,107 + 13,107 = 65,535 bytes in one block: C = 65,535 + 5 + 6 = 65,546, and the reservation 65,546 + 14 × 65,535 + 524,288 = 1,507,324.
    it('counts one stored block for 65,535 filtered bytes', () => {
      const rgba = column(13_107, false);
      expect(reserves(1, 13_107, rgba, false, 0, 1_507_324)).toEqual({ colorType: 'rgba', samples: rgba });
    });

    // F = 3 × 16,384 + 16,384 = 65,536 bytes in two blocks: C = 65,536 + 10 + 6 = 65,552, and the reservation 65,552 + 14 × 65,536 + 524,288 = 1,507,344.
    it('counts two stored blocks for 65,536 filtered bytes', () => {
      const rgba = column(16_384, true);
      expect(reserves(1, 16_384, rgba, true, 0, 1_507_344)).toEqual({ colorType: 'rgb', samples: rgba });
    });
  });

  // Level 1 counts a block of 1,048,576 filtered bytes for the 10 bits each adds.
  describe('at level 1', () => {
    // F = 5 × 209,715 = 1,048,575 bytes in one block: C = ceil((9 × 1,048,575 + 10) / 8) + 6 = 1,179,655, and the reservation 1,179,655 + 14 × 1,048,575 + 524,288 = 16,383,993.
    it('counts one block for 1,048,575 filtered bytes', () => {
      const rgba = column(209_715, false);
      expect(reserves(1, 209_715, rgba, false, 1, 16_383_993)).toEqual({ colorType: 'rgba', samples: rgba });
    });

    // F = 4 × 262,144 = 1,048,576 bytes in one block: C = ceil((9 × 1,048,576 + 10) / 8) + 6 = 1,179,656, and the reservation 1,179,656 + 14 × 1,048,576 + 524,288 = 16,384,008.
    it('counts one block for 1,048,576 filtered bytes', () => {
      const rgba = column(262_144, true);
      expect(reserves(1, 262_144, rgba, true, 1, 16_384_008)).toEqual({ colorType: 'rgb', samples: rgba });
    });

    // F = 4 × 4 × 61,681 + 61,681 = 1,048,577 bytes in two blocks: C = ceil((9 × 1,048,577 + 20) / 8) + 6 = 1,179,658, and B = 1,048,576, so the reservation is 1,179,658 + 14 × 1,048,576 + 524,288 = 16,384,010.
    it('counts two blocks for 1,048,577 filtered bytes', () => {
      const rgba = column(4 * 61_681, false);
      expect(reserves(4, 61_681, rgba, false, 1, 16_384_010)).toEqual({ colorType: 'rgba', samples: rgba });
    });
  });
});
