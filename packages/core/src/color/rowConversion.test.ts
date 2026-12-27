import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { currentMeter, withOperation } from '../operation/operation.ts';
import { allocatedLengths } from '../testing/allocatedLengths.ts';
import { inOperation } from '../testing/inOperation.ts';

import { createColorTransform } from './createColorTransform.ts';
import { createRowConverters } from './rowConversion.ts';
import { iccProfile, lut8 } from './testing/iccProfiles.ts';

const inks = [37, 79, 142, 208] as const;

const rgbToCmyk = () =>
  createColorTransform(
    { kind: 'icc', profile: iccProfile() },
    iccProfile({
      header: { profileClass: 'output', colorSpace: 'CMYK' },
      pcsToDevice: { 1: lut8(3, 4, () => [...inks]) },
    }),
    { intent: 'relativeColorimetric', blackPointCompensation: false },
  );

// A reference with no cache: each pixel through the scalar transform, rounded to 8 bits.
const uncached = (convert: (input: Float64Array, output: Float64Array) => void, input: ReadonlyArray<number>): Array<number> => {
  const output: Array<number> = [];
  const scalar = new Float64Array(4);
  for (let pixel = 0; pixel < input.length / 3; pixel++) {
    convert(
      Float64Array.from(input.slice(pixel * 3, pixel * 3 + 3), value => value / 255),
      scalar,
    );
    output.push(...[...scalar].map(value => Math.round(value * 255)));
  }
  return output;
};

describe('colour row conversion', () => {
  it('allocates its cache on the first 8-bit row alone, so a transform converting single colours or 16-bit rows holds none', () => {
    const before = allocatedLengths(() => {
      const transform = rgbToCmyk();
      transform.convert(new Float64Array(3), new Float64Array(4));
      transform.convertRow16(new Uint16Array(3), new Uint16Array(4), 1);
      return transform;
    }, 'Uint32Array');
    const row = (): void => {
      before.result.convertRow8(new Uint8Array(3), new Uint8Array(4), 1);
    };
    const first = allocatedLengths(row, 'Uint32Array');
    const second = allocatedLengths(row, 'Uint32Array');
    expect([before.lengths, first.lengths, second.lengths]).toStrictEqual([[], [65_536, 65_536], []]);
  });

  it('converts each repeated RGB8 pixel once, including a cached zero CMYK value', () => {
    const { convert, inputChannels, outputChannels } = rgbToCmyk();
    let conversions = 0;
    const { convertRow8 } = createRowConverters(
      (input, output) => {
        conversions++;
        convert(input, output);
      },
      inputChannels,
      outputChannels,
    );
    const output = new Uint8Array(16);
    convertRow8(Uint8Array.of(10, 90, 50, 10, 90, 50, 255, 255, 255, 255, 255, 255), output, 4);
    expect({ conversions, output: [...output] }).toStrictEqual({ conversions: 2, output: [...inks, ...inks, 0, 0, 0, 0, 0, 0, 0, 0] });
  });

  it('preserves the first output sample after an RGB16 row', () => {
    const { convert, inputChannels, outputChannels } = rgbToCmyk();
    const { convertRow16 } = createRowConverters(convert, inputChannels, outputChannels);
    const output = new Uint16Array(9).fill(0xa5_a5);
    convertRow16(Uint16Array.of(0, 2000, 4000, 65_535, 65_535, 65_535), output, 2);
    expect([...output]).toStrictEqual([...inks.map(ink => ink * 257), 0, 0, 0, 0, 0xa5_a5]);
  });

  it('converts a pixel again after a pixel sharing its cache slot replaced it', () => {
    const { convert, inputChannels, outputChannels } = rgbToCmyk();
    let conversions = 0;
    const { convertRow8 } = createRowConverters(
      (input, output) => {
        conversions++;
        convert(input, output);
      },
      inputChannels,
      outputChannels,
    );
    // Both pixels fall in slot 64388, the top 16 bits of imul(65536 r + 256 g + b, 0x9e3779b1).
    const pixels = [100, 120, 80, 96, 114, 69, 100, 120, 80, 100, 120, 80];
    const output = new Uint8Array(16);
    convertRow8(Uint8Array.from(pixels), output, 4);
    expect({ conversions, output: [...output] }).toStrictEqual({ conversions: 3, output: [...inks, ...inks, ...inks, ...inks] });
  });

  it('keeps two pixels whose slots differ only in the lowest slot bit both cached', () => {
    const { convert, inputChannels, outputChannels } = rgbToCmyk();
    let conversions = 0;
    const { convertRow8 } = createRowConverters(
      (input, output) => {
        conversions++;
        convert(input, output);
      },
      inputChannels,
      outputChannels,
    );
    // The pixels fall in slots 58880 and 58881, which a slot of 15 bits would merge.
    const pixels = [2, 22, 10, 5, 1, 28, 2, 22, 10, 5, 1, 28];
    const output = new Uint8Array(16);
    convertRow8(Uint8Array.from(pixels), output, 4);
    expect({ conversions, output: [...output] }).toStrictEqual({ conversions: 2, output: [...inks, ...inks, ...inks, ...inks] });
  });
});

/** The components of `pixels` pixels that take the colours of `colors` in turn. */
const inTurn = (colors: ReadonlyArray<ReadonlyArray<number>>, pixels: number): Array<number> =>
  Array.from({ length: pixels }, (_, pixel) => colors[pixel % colors.length] ?? []).flat();

// Evaluating a colour through two profiles takes far longer than reading a pixel, so that is what a row is charged for, beside what reading the image is.
describe('the processed bytes that a row is charged', () => {
  const PIXELS = 10_000;
  const RED = [255, 0, 0];
  const BLUE = [0, 0, 255];
  // Two colours of one cache slot, 40503, each of which takes the other's place.
  const RIVALS = [
    [0, 0, 1],
    [0, 197, 118],
  ];

  it.each([
    { name: '8-bit pixels of two colours that the cache holds', bits: 8, colors: [RED, BLUE], evaluated: 2 },
    { name: '8-bit pixels of two colours that take each other out of the cache', bits: 8, colors: RIVALS, evaluated: PIXELS },
    { name: '16-bit pixels of one colour', bits: 16, colors: [RED], evaluated: 1 },
    { name: '16-bit pixels of two colours in turn', bits: 16, colors: [RED, BLUE], evaluated: PIXELS },
  ])('are 32 for each colour evaluated, for $name', ({ bits, colors, evaluated }) => {
    const samples = inTurn(colors, PIXELS);
    const used = inOperation(() => {
      const { convertRow8, convertRow16 } = rgbToCmyk();
      if (bits === 8) {
        convertRow8(Uint8Array.from(samples), new Uint8Array(PIXELS * 4), PIXELS);
      } else {
        convertRow16(Uint16Array.from(samples), new Uint16Array(PIXELS * 4), PIXELS);
      }
      return currentMeter().used;
    });
    expect(used).toBe(32 * evaluated);
  });

  it('are charged as a long row goes on, so that a budget stops it within a few thousand colours of its end', () => {
    const { convert, inputChannels, outputChannels } = rgbToCmyk();
    let conversions = 0;
    const { convertRow8 } = createRowConverters(
      (input, output) => {
        conversions++;
        convert(input, output);
      },
      inputChannels,
      outputChannels,
    );
    const row = Uint8Array.from(inTurn(RIVALS, PIXELS));
    const run = (): void => {
      withOperation([], { maxProcessedBytes: 32, maxImageBytes: 0 }, () => {
        convertRow8(row, new Uint8Array(PIXELS * 4), PIXELS);
      });
    };
    expect(run).toThrow(expect.objectContaining({ name: 'ResourceLimitError', reason: 'max-processed-bytes' }));
    expect(conversions).toBe(4096);
  });

  it('are none outside an operation', () => {
    const output = new Uint8Array(4);
    rgbToCmyk().convertRow8(Uint8Array.from(RED), output, 1);
    expect([...output]).toStrictEqual([...inks]);
  });
});

describe('properties', () => {
  it('converts any RGB8 rows like the scalar transform, over several rows on one converter', async () => {
    const transform = createColorTransform(
      { kind: 'calRGB', whitePoint: { x: 0.9505, y: 1, z: 1.089 }, gamma: [2.2, 1.8, 2], matrix: [0.41, 0.21, 0.02, 0.36, 0.72, 0.12, 0.18, 0.07, 0.95] },
      iccProfile({
        header: { profileClass: 'output', colorSpace: 'CMYK' },
        pcsToDevice: { 1: lut8(3, 4, ([x = 0, y = 0, z = 0]) => [255 - 200 * x, 255 - 150 * y - 50 * x, 255 - 220 * z, 40 + 100 * x * y]) },
      }),
      { intent: 'relativeColorimetric', blackPointCompensation: false },
    );
    const { convertRow8 } = createRowConverters(transform.convert, transform.inputChannels, transform.outputChannels);
    // Pixels drawn half from a small palette, so rows repeat pixels and hit the cache, and half from the whole 8-bit cube.
    const pixel = fc.oneof(fc.constantFrom([100, 120, 80], [96, 114, 69], [0, 0, 0], [255, 255, 255]), fc.tuple(fc.nat(255), fc.nat(255), fc.nat(255)));
    const row = fc.array(pixel, { maxLength: 64 }).map(pixels => pixels.flat());
    await fc.assert(
      fc.property(fc.array(row, { minLength: 1, maxLength: 4 }), rows => {
        for (const input of rows) {
          const output = new Uint8Array((input.length / 3) * 4);
          convertRow8(Uint8Array.from(input), output, input.length / 3);
          expect([...output]).toStrictEqual(uncached(transform.convert, input));
        }
      }),
    );
  });
});
