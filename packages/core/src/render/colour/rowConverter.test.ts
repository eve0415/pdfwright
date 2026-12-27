import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import displayP3Bytes from '../../../../../tests/fixtures/icc/DisplayP3-v4.icc?icc-bytes';
import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { streamBody } from '../../testing/pdfBuilder.ts';
import { converter, iccStream, rgb, row } from '../testing/paintedSpaces.ts';

import { rowCacheSlots } from './rowConverter.ts';

const C1 = '0.3 0.6 0.1 0.05';

// The slot of a row converter's cache that a key of up to four sample bytes falls in.
const slot = (key: number): number => Math.imul(key, 0x9e_37_79_b1) >>> 16;

// The pixel of entry `index` of a 16-entry lookup whose entry i is i × 17, 255 − i × 17 and 0.
const entry = (index: number): Array<number> => [index * 17, 255 - index * 17, 0, 7];

describe('sample rows', () => {
  it('maps samples through Decode before converting them', () => {
    const gray = converter('0 g 0 0 1 1 re f');
    // ISO 32000-1:2008, 8.9.5.2: 1-bit samples with Decode [1 0] are white for 0 and black for 1; 2-bit sample 1 with Decode [0 1] is 1/3, 85.
    expect([row(gray, [1, 0], 1, [0, 1]), row(gray, [0, 1], 2, [1])]).toStrictEqual([
      [
        [255, 255, 255, 7],
        [0, 0, 0, 7],
      ],
      [[85, 85, 85, 7]],
    ]);
  });

  it('maps samples through the default Decode, 0 to 2^n − 1 for an Indexed space and the component ranges otherwise', () => {
    // 8-bit samples 0, 1 and 2 are indices 0, 1 and 2, where Decode [0 hival] would map sample 2 to 2 × 2 / 255, index 0; a DeviceGray sample of 51 is 0.2.
    const indexed = converter('/I cs 0 sc 0 0 1 1 re f', '/ColorSpace<</I[/Indexed/DeviceRGB 2<ff000000ff003366cc>]>>');
    expect(row(indexed, undefined, 8, [0, 1, 2])).toStrictEqual([
      [255, 0, 0, 7],
      [0, 255, 0, 7],
      [51, 102, 204, 7],
    ]);
    expect(row(converter('0 g 0 0 1 1 re f'), undefined, 8, [51])).toStrictEqual([[51, 51, 51, 7]]);
  });

  it('maps 1, 2 and 4-bit Indexed samples through the default Decode, 0 to 2^n − 1', () => {
    // 16 entries, entry i being i × 17, 255 − i × 17 and 0; Decode [0 2^n] would map 1-bit sample 1 to index 2, 2-bit sample 2 to 3 and 4-bit sample 8 to 9.
    const lookup = Array.from(
      { length: 16 },
      (_, entry) => `${(entry * 17).toString(16).padStart(2, '0')}${(255 - entry * 17).toString(16).padStart(2, '0')}00`,
    ).join('');
    const indexed = converter('/I cs 0 sc 0 0 1 1 re f', `/ColorSpace<</I[/Indexed/DeviceRGB 15<${lookup}>]>>`);
    expect([row(indexed, undefined, 1, [0, 1]), row(indexed, undefined, 2, [1, 2, 3]), row(indexed, undefined, 4, [7, 8, 15])]).toStrictEqual([
      [entry(0), entry(1)],
      [entry(1), entry(2), entry(3)],
      [entry(7), entry(8), entry(15)],
    ]);
  });

  it('maps Indexed samples through a Decode given for them rather than the default', () => {
    // Decode [3 0] at 2 bits maps samples 0, 1 and 3 to indices 3, 2 and 0, where the default would keep them.
    const indexed = converter('/I cs 0 sc 0 0 1 1 re f', '/ColorSpace<</I[/Indexed/DeviceRGB 3<ff000000ff000000ff3366cc>]>>');
    expect(row(indexed, [3, 0], 2, [0, 1, 3])).toStrictEqual([
      [51, 102, 204, 7],
      [0, 0, 255, 7],
      [255, 0, 0, 7],
    ]);
  });

  it('reads Indexed samples as indices', () => {
    const indexed = converter('/I cs 0 sc 0 0 1 1 re f', '/ColorSpace<</I[/Indexed/DeviceRGB 2<ff000000ff003366cc>]>>');
    expect(row(indexed, [0, 3], 2, [2, 0, 3])).toStrictEqual([
      [51, 102, 204, 7],
      [255, 0, 0, 7],
      [51, 102, 204, 7],
    ]);
  });

  describe('row cache slots', () => {
    it.each([
      [undefined, 65_536],
      [0, 64],
      [32, 64],
      [33, 128],
      [64, 128],
      [65, 256],
      [32_767, 65_536],
      [32_768, 65_536],
      [1e9, 65_536],
    ])('keeps a cache of the power of two at least twice %s pixels, from 64 to 65,536 slots: %s', (pixels, slots) => {
      expect(rowCacheSlots(pixels)).toBe(slots);
    });

    it('converts alike through the smallest and the largest cache, calling beforeConversion before each colour it converts and not for a colour its cache holds', () => {
      const space = converter('1 0 0 rg 0 0 1 1 re f');
      // 200 distinct colours, each twice in a row, so that a cache of 64 slots must convert some again on the second pass while one of 65,536 need not.
      const colours = Array.from({ length: 200 }, (_, index) => [index, (index * 7) % 256, 255 - index]);
      const samples = Uint8Array.from([...colours, ...colours].flat());
      const run = (pixels: number | undefined) => {
        let conversions = 0;
        const output = new Uint8Array((samples.length / 3) * 4);
        space.rows(undefined, 8, pixels)(samples, output, samples.length / 3, () => {
          conversions++;
        });
        return { output: [...output], conversions };
      };
      const small = run(1);
      const large = run(undefined);
      expect(small.output).toStrictEqual(large.output);
      expect(large.conversions).toBeLessThan(small.conversions);
      expect(small.conversions).toBeLessThanOrEqual(400);
      const repeated = Uint8Array.from([10, 20, 30, 10, 20, 30, 10, 20, 30]);
      let once = 0;
      space.rows(undefined, 8, 1)(repeated, new Uint8Array(12), 3, () => {
        once++;
      });
      expect(once).toBe(1);
    });
  });

  it('converts CMYK samples as paints of the same colour are converted', () => {
    const cmyk = converter(`${C1} k 0 0 1 1 re f`);
    // 77 153 26 13 are 0.302 0.6 0.102 0.051; the samples repeat, so the second comes from the cache.
    const samples = [77, 153, 26, 13, 255, 0, 0, 0, 77, 153, 26, 13];
    const exact = (offset: number): Array<number> => [...rgb(cmyk.toSrgb(samples.slice(offset, offset + 4).map(sample => sample / 255))), 7];
    expect(row(cmyk, [0, 1, 0, 1, 0, 1, 0, 1], 8, samples)).toStrictEqual([exact(0), exact(4), exact(8)]);
  });

  it('converts samples that share a cache slot each as itself', () => {
    const rgbSpace = converter('0 0 0 rg 0 0 1 1 re f');
    // Two RGB colours whose keys red × 65,536 + green × 256 + blue fall in one of the 65,536 slots, found by search.
    const first = 0x12_34_56;
    let second = first + 1;
    while (slot(second) !== slot(first)) {
      second++;
    }
    const samples = [first, second, first].flatMap(key => [(key >> 16) & 0xff, (key >> 8) & 0xff, key & 0xff]);
    expect(row(rgbSpace, [0, 1, 0, 1, 0, 1], 8, samples)).toStrictEqual(
      [first, second, first].map(key => [(key >> 16) & 0xff, (key >> 8) & 0xff, key & 0xff, 7]),
    );
  });

  it('converts DeviceN samples of more than four components', () => {
    // Five tints whose function outputs the last three as RGB.
    const space = converter('/N cs 0 0 0 0 0 sc 0 0 1 1 re f', '/ColorSpace<</N[/DeviceN[/A/B/C/D/E]/DeviceRGB 100 0 R]>>', [
      { number: 100, body: streamBody('/FunctionType 4/Domain[0 1 0 1 0 1 0 1 0 1]/Range[0 1 0 1 0 1]', '{5 -2 roll pop pop}') },
    ]);
    expect(row(space, [0, 1, 0, 1, 0, 1, 0, 1, 0, 1], 8, [9, 9, 51, 102, 153])).toStrictEqual([[51, 102, 153, 7]]);
  });

  it('converts a first all-zero CMYK pixel and keys that a base of 255 would join, each as itself', () => {
    // 0 0 1 0 and 0 0 0 255 are one key in base 255 but not in base 256; a cache started at colour 0 would take the zero pixel's slot as black.
    const cmyk = converter(`${C1} k 0 0 1 1 re f`);
    const samples = [0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 255];
    const exact = [0, 4, 8].map(offset => [...rgb(cmyk.toSrgb(samples.slice(offset, offset + 4).map(sample => sample / 255))), 7]);
    expect(row(cmyk, [0, 1, 0, 1, 0, 1, 0, 1], 8, samples)).toStrictEqual(exact);
  });

  it('reads a sample above 2^n − 1 as 2^n − 1', () => {
    expect(row(converter('0 g 0 0 1 1 re f'), [0, 1], 1, [2, 3])).toStrictEqual([
      [255, 255, 255, 7],
      [255, 255, 255, 7],
    ]);
  });

  it('refuses a pixel count, bit depth or Decode it cannot use', () => {
    const gray = converter('0 g 0 0 1 1 re f');
    for (const pixels of [-1, Number.NaN, 1.5]) {
      expect(() => {
        gray.rows([0, 1], 8)(new Uint8Array(4), new Uint8Array(16), pixels);
      }).toThrow(InvalidArgumentError);
    }
    for (const [decode, bits] of [
      [[0, 1], 3],
      [[0, 1, 0, 1], 8],
      [[0, Number.NaN], 8],
    ] as const) {
      expect(() => gray.rows(decode, bits)).toThrow(InvalidArgumentError);
    }
  });

  it('refuses buffers too short for the pixels', () => {
    const gray = converter('0 g 0 0 1 1 re f');
    const convert = gray.rows([0, 1], 8);
    expect(() => {
      convert(new Uint8Array(2), new Uint8Array(12), 3);
    }).toThrow(InvalidArgumentError);
    expect(() => {
      convert(new Uint8Array(3), new Uint8Array(8), 3);
    }).toThrow(InvalidArgumentError);
  });

  describe('properties', () => {
    it('converts every CMYK and RGB sample row as the paints of its colours convert', async () => {
      const cmyk = converter(`${C1} k 0 0 1 1 re f`, '', []);
      const p3 = converter('/P cs 0 0 0 sc 0 0 1 1 re f', '/ColorSpace<</P[/ICCBased 100 0 R]>>', [iccStream(100, 3, displayP3Bytes)]);
      const byte = fc.integer({ min: 0, max: 255 });
      await fc.assert(
        fc.property(fc.array(fc.tuple(byte, byte, byte, byte), { minLength: 1, maxLength: 16 }), pixels => {
          for (const [space, width] of [
            [cmyk, 4],
            [p3, 3],
          ] as const) {
            const samples = pixels.flatMap(pixel => pixel.slice(0, width));
            const expected = pixels.map(pixel => [...rgb(space.toSrgb(pixel.slice(0, width).map(sample => sample / 255))), 7]);
            expect(row(space, Array.from({ length: width }, () => [0, 1]).flat(), 8, samples)).toStrictEqual(expected);
          }
        }),
      );
    });
  });
});
